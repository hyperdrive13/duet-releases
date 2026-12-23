/* Work care: what keeps a long agent run honest and recoverable.
   - a tool result too long for the window is saved whole; the model gets its start, its end and where the rest is
   - a conversation that outgrows the window is folded: old results shrink, the task and the latest turns stay whole
   - the plan of a task is kept beside the conversation, so shortening the conversation does not lose it
   - a call that keeps failing the same way is noticed
   - an edited file is checked right away, so a syntax error comes back in the same turn
   - every file an agent overwrites is kept first, so its work can be undone (self.js does this for the app's own code) */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { DATA, store, audit, bus } from './core.js';
import { changedLine } from './tethers.js';

const OUT_DIR = path.join(DATA, 'tool-output'), UNDO_DIR = path.join(DATA, 'undo');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const sweep = (dir, days) => {
  try {
    for (const f of fs.readdirSync(dir)) { const p = path.join(dir, f); if (Date.now() - fs.statSync(p).mtimeMs > days * 86_400_000) fs.rmSync(p, { force: true }); }
  } catch { /* nothing yet */ }
};

/* "tests\new.js" written with single backslashes in JSON arrives with a tab and a line break in it. No Windows path can
   hold those, so what was meant is clear. */
const ESCAPED = { '\t': '\\t', '\n': '\\n', '\r': '\\r', '\b': '\\b', '\f': '\\f' };
export const plainPath = (p) => (process.platform === 'win32' ? String(p).trim().replace(/[\t\n\r\b\f]/g, (c) => ESCAPED[c]) : String(p));

/* ------------------------------------------------------------------ long results */
export function fitResult(name, content, max = 12000) {
  const s = String(content);
  if (s.length <= max) return s;
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, `${String(name).replace(/\W+/g, '_')}-${sha(s).slice(0, 12)}.txt`);
  if (!fs.existsSync(file)) { sweep(OUT_DIR, 7); fs.writeFileSync(file, s); }
  const room = max - 600, head = Math.floor(room * 0.65), tail = room - head;
  const line = s.slice(0, head).split('\n').length;
  return `${s.slice(0, head)}\n\n[... ${s.length - head - tail} of ${s.length} characters are not shown. The whole result is in ${file} : read_file with from=${line} continues here, search_files finds text in it ...]\n\n${s.slice(-tail)}`;
}

/* Lines from .. from+lines of a text, cut at whole lines to fit the model, with the way to go on. */
export function page(text, from = 1, lines = 0, max = 11000) {
  const all = text.split('\n'), start = Math.max(1, Math.floor(Number(from) || 1));
  if (start > all.length) return `the file has ${all.length} lines`;
  const want = lines > 0 ? Math.min(all.length, start - 1 + Math.floor(lines)) : all.length;
  let end = start - 1, n = 0;
  while (end < want && (end === start - 1 || n + all[end].length + 1 <= max)) n += all[end++].length + 1;
  let body = all.slice(start - 1, end).join('\n');
  if (body.length > max) body = `${body.slice(0, max)}\n[line ${start} is ${body.length} characters long and is cut here]`;
  if (start === 1 && end === all.length) return body;
  return `[lines ${start} to ${end} of ${all.length}${end < all.length ? ` · go on with from=${end + 1}` : ' · end of file'}]\n${body}`;
}

/* ------------------------------------------------------------------ folding a long conversation */
const size = (msgs) => msgs.reduce((a, m) => a + m.content.length, 0);
const trim = (s, a, b) => (s.length > a + b + 160
  ? `${s.slice(0, a)}\n[... shortened: ${s.length - a - b} characters from earlier in this run; call the tool again if you need them ...]\n${s.slice(-b)}` : s);
export function fold(msgs, limit, keepLast = 6) {
  if (size(msgs) <= limit) return null;
  const goal = limit * 0.6;                       // well below: every fold makes the engine read the text again
  const first = msgs.findIndex((m) => m.role === 'user') + 1;
  const out = msgs.map((m) => ({ ...m })), last = Math.max(first, out.length - keepLast);
  for (const [a, b] of [[700, 300], [250, 100]]) {
    for (let i = first; i < last && size(out) > goal; i++) {
      out[i].content = out[i].content.includes('<tool_response>')
        ? out[i].content.replace(/<tool_response>\n([\s\S]*?)\n<\/tool_response>/g, (_, t) => `<tool_response>\n${trim(t, a, b)}\n</tool_response>`)
        : trim(out[i].content, a, b);
    }
  }
  if (size(out) > goal && last > first) {         // still too long: the middle becomes a list of what was done
    const did = [];
    for (const m of msgs.slice(first, last)) {
      if (m.role !== 'assistant') continue;
      for (const c of m.content.matchAll(/"name"\s*:\s*"([\w.-]+)"[\s\S]{0,40}?"arguments"\s*:\s*(\{[\s\S]{0,140})/g)) did.push(`- ${c[1]} ${c[2].replace(/\s+/g, ' ')}`);
    }
    let end = last;
    while (end < out.length && out[end].role !== 'assistant') end++;   // roles keep alternating
    out[first - 1].content += `\n\n[Earlier steps of this run, shortened:]\n${did.slice(-60).join('\n') || '(no tool calls)'}`;
    out.splice(first, end - first);
  }
  for (let i = first; i < out.length && size(out) > limit; i++) out[i].content = trim(out[i].content, 2500, 1500);
  return out;
}

/* ------------------------------------------------------------------ the plan of a task */
/* Kept on the task (or the crew member's record), not in the conversation: shown again after a fold and now and then. */
export function setPlan(rec, { steps, done } = {}) {
  if (!rec) throw new Error('only inside a task');
  let list = steps;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = list.split('\n'); } }
  if (Array.isArray(list) && list.length) {
    const lines = list.map((s) => String(s?.text ?? s).replace(/\s+/g, ' ').replace(/^\s*(?:\d+[.)]|[-*])\s*(?:\[.\]\s*)?/, '').trim().slice(0, 160)).filter(Boolean);
    if (lines.length > 12) throw new Error(`${lines.length} steps are too many: at most 12, put small ones together`);
    const was = new Set((rec.plan || []).filter((s) => s.done).map((s) => s.text));
    rec.plan = lines.map((text) => ({ text, done: was.has(text) }));
  }
  if (!rec.plan?.length) throw new Error('there is no plan yet: give steps');
  const ticks = (Array.isArray(done) ? done : String(done ?? '').split(/[^\d]+/)).map(Number).filter((n) => n > 0);
  const wrong = ticks.filter((n) => !rec.plan[n - 1]);
  for (const n of ticks) if (rec.plan[n - 1]) rec.plan[n - 1].done = true;
  return `${planText(rec.plan)}${wrong.length ? `\nthere is no step ${wrong.join(', ')}` : ''}`;
}
export const planText = (plan) => (plan?.length ? `Your plan for this task (the plan tool marks steps as done):\n${plan.map((s, i) => `${i + 1}. [${s.done ? 'x' : ' '}] ${s.text}`).join('\n')}` : '');

/* ------------------------------------------------------------------ calls that keep failing */
/* Two failures are the same when they differ in numbers only (times, ports, line numbers). */
export const sameError = (s) => String(s).slice(0, 6000).replace(/0x[0-9a-f]+|\d+/gi, '#').replace(/\s+/g, ' ').trim();
/* A command that only looks changes nothing, so a call that failed before it fails after it, too. */
const LOOKS = /^(get-[\w-]+|select-(string|object)|sort-object|measure-object|where-object|format-(table|list|wide)|out-string|test-path|resolve-path|convertfrom-json|dir|ls|gci|cat|type|gc|echo|write-(output|host)|pwd|cd|findstr|where(\.exe)?|whoami|hostname|tasklist|netstat|git\s+(status|log|diff|show|blame|ls-files|rev-parse)|head|tail|wc|grep|rg|stat|(node|python3?|npm)\s+(--version|-v)$)(\s|$)/i;
export function onlyLooks(command) {
  const s = String(command).replace(/"[^"]*"|'[^']*'/g, '""').replace(/\d?>\s*(\$null|nul|\/dev\/null|&\d)/gi, '');
  return !/>|\$\(/.test(s) && s.split(/[;\n|&]+/).map((x) => x.trim()).filter(Boolean).every((x) => LOOKS.test(x));
}

/* ------------------------------------------------------------------ checking an edited file */
const run = (cmd, args) => new Promise((res) => {
  let out = '';
  const c = spawn(cmd, args, { windowsHide: true });
  const t = setTimeout(() => c.kill(), 15000);
  c.stdout.on('data', (d) => { out += d; });
  c.stderr.on('data', (d) => { out += d; });
  c.on('error', () => { clearTimeout(t); res(null); });
  c.on('close', (code) => { clearTimeout(t); res({ code, out }); });
});
const PY = 'import ast,sys; ast.parse(open(sys.argv[1],encoding="utf-8-sig").read(), sys.argv[1])';
export async function checkFile(p) {
  const ext = path.extname(p).toLowerCase();
  let r = null;
  if (ext === '.json') {
    try { JSON.parse((await fsp.readFile(p, 'utf8')).replace(/^\ufeff/, '')); return '\nchecked: valid JSON'; }
    catch (e) { return `\nPROBLEM: this file is not valid JSON now: ${e.message}`; }
  }
  if (['.js', '.mjs', '.cjs'].includes(ext)) r = await run(process.execPath, ['--check', p]);
  else if (ext === '.py') r = await run(process.platform === 'win32' ? 'python' : 'python3', ['-I', '-c', PY, p]);
  if (!r || r.code === null) return '';            // no checker here: say nothing rather than guess
  return r.code === 0 ? '\nchecked: syntax ok' : `\nPROBLEM: the file has a syntax error now. Fix it before going on:\n${r.out.trim().slice(0, 900)}`;
}

/* ------------------------------------------------------------------ several agents, one file */
/* Agents work side by side. Reading, changing and saving one file is one step (nobody gets in between), and an agent
   that would overwrite a whole file that another one changed since it last looked is told so instead. `run` is one
   agent's run: { id, at: when it started }. */
const fileKey = (p) => { const q = path.resolve(p); return process.platform === 'win32' ? q.toLowerCase() : q; };
const turns = new Map(), writers = new Map(), looks = new Map();
export async function withFile(p, fn) {
  const k = fileKey(p), before = turns.get(k) || Promise.resolve();
  const mine = before.catch(() => {}).then(fn);
  const tail = mine.catch(() => {});
  turns.set(k, tail);
  try { return await mine; } finally { if (turns.get(k) === tail) turns.delete(k); }
}
let clock = 0;
const tick = () => { clock = Math.max(clock + 0.001, Date.now()); return clock; };     // two events never share a moment
export function noteLook(p, run) {
  if (!run) return;
  looks.set(`${run.id}|${fileKey(p)}`, tick());
  if (looks.size > 5000) for (const k of [...looks.keys()].slice(0, 1000)) looks.delete(k);
}
/* Null when this run knows the file as it is now, else who changed it since. */
export function changedByOther(p, run) {
  if (!run) return null;
  const seen = Math.max(run.at, looks.get(`${run.id}|${fileKey(p)}`) || 0);
  for (const [id, w] of writers.get(fileKey(p)) || []) if (id !== run.id && w.at > seen) return w.actor;
  return null;
}
export function noteWrite(p, run, actor) {
  if (!run) return;
  const k = fileKey(p), knew = !changedByOther(p, run), all = writers.get(k) || new Map();
  for (const [id, w] of all) if (Date.now() - w.at > 6 * 3_600_000) all.delete(id);
  all.set(run.id, { actor, at: tick() }); writers.set(k, all);
  if (knew) noteLook(p, run);                                  // an edit fits into what is there, it is not a look at the rest
  if (writers.size > 5000) for (const q of [...writers.keys()].slice(0, 1000)) writers.delete(q);
}

/* ------------------------------------------------------------------ undo */
const undo = store('undo.json', { items: [] });
export async function keepCopy(p, { task = '', actor = 'agent' } = {}) {
  let was = null;
  try { was = await fsp.readFile(p); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`could not keep a copy first: ${e.message}`); }
  const row = { id: 'un_' + randomUUID().slice(0, 8), at: new Date().toISOString(), path: p, task, actor, copy: null };
  if (was) {
    fs.mkdirSync(UNDO_DIR, { recursive: true });
    row.copy = path.join(UNDO_DIR, `${row.id}-${path.basename(p)}`);
    row.sha = sha(was);
    await fsp.writeFile(row.copy, was);
  }
  undo.value.items.unshift(row);
  for (const old of undo.value.items.splice(1000)) if (old.copy) fs.rmSync(old.copy, { force: true });
  undo.save();
  return row;
}
/* What a task changed and nobody put back: [{ path, line }], the line being the first one the change brought in. */
export const changesOf = (task) => {
  const first = new Map();
  for (const r of undo.value.items) if (r.task === task && !r.undone) first.set(r.path, r);      // newest first: the oldest copy stays
  return [...first.values()].map((r) => { const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } }; return { path: r.path, line: changedLine(r.copy ? read(r.copy) : '', read(r.path)) }; });
};
/* The text a file had before this task first touched it ('' for a new file). */
export const textBefore = (task, p) => {
  const r = undo.value.items.filter((x) => x.task === task && !x.undone && x.path === p).at(-1);
  try { return r?.copy ? fs.readFileSync(r.copy, 'utf8') : ''; } catch { return ''; }
};
export const undoList = (n = 20, task = '') => undo.value.items.filter((r) => !task || r.task === task).slice(0, n);

/* Puts files back as they were: one change by id, or everything a task changed. What is there now is kept too. */
export async function undoFiles({ id = '', task = '', actor = 'agent', why = '', allowed = () => true } = {}) {
  const rows = undo.value.items.filter((r) => !r.undone && (id ? r.id === id : task && r.task === task));
  const byPath = new Map();                       // rows run newest first, so the last one seen is the oldest state
  for (const r of rows) byPath.set(r.path, [...(byPath.get(r.path) || []), r]);
  const done = [];
  for (const [p, all] of byPath) {
    const row = all.at(-1);
    if (!allowed(p)) { done.push(`${p}: protected, left as it is`); continue; }
    const back = row.copy ? await fsp.readFile(row.copy).catch(() => null) : null;
    if (row.copy && (!back || sha(back) !== row.sha)) { done.push(`${p}: the kept copy is damaged or gone, left as it is`); continue; }
    const now = await fsp.readFile(p, 'utf8').catch(() => ''), was = back ? back.toString('utf8') : '', back2 = row.task.startsWith('undo ');
    bus.emit('undone', { path: p, task: row.task, again: back2, line: back2 ? changedLine(now, was) : changedLine(was, now), actor, why });
    await keepCopy(p, { task: `undo ${row.id}`, actor });      // so the undo can be undone, a new file included
    if (back) await fsp.writeFile(p, back); else await fsp.rm(p, { force: true });
    for (const r of all) r.undone = new Date().toISOString();
    done.push(`${p}: ${back ? 'put back' : 'removed again (it did not exist before; a copy is kept)'}`);
  }
  undo.save();
  audit(actor, 'undo files', `${done.length} file(s) ${id || task}`);
  return done;
}
