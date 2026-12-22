/* run_script: the model writes one short JavaScript program that calls tools, instead of one tool a turn. Only what it
   prints comes back, so twenty file reads cost one turn and a few lines.
   The program runs in its own Node process with every permission off (no files, no network, no other programs): all it
   can do is compute and call tool(name, args), and each of those calls goes through runTool like any other, so
   governance, the Overseer and the audit log see every one.
   project_map: the files of a project with what each defines, the most used ones first. */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const CHILD = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const wait = new Map(); let n = 0;
const show = (a) => a.map((x) => typeof x === 'string' ? x : (() => { try { return JSON.stringify(x, null, 1); } catch { return String(x); } })()).join(' ');
globalThis.console = { log: (...a) => send({ log: show(a) }), error: (...a) => send({ log: show(a) }), warn: (...a) => send({ log: show(a) }), info: (...a) => send({ log: show(a) }) };
const tool = (name, args = {}) => new Promise((ok, no) => { const id = ++n; wait.set(id, [ok, no]); send({ id, name, args }); });
rl.on('line', async (l) => {
  const m = JSON.parse(l);
  if (m.code !== undefined) {
    try { const F = Object.getPrototypeOf(async function () {}).constructor; const r = await new F('tool', 'print', m.code)(tool, console.log); if (r !== undefined) console.log(r); send({ end: true }); }
    catch (e) { send({ end: true, error: String(e && e.stack || e).split('\\n').slice(0, 4).join('\\n') }); }
    return process.exit(0);
  }
  const w = wait.get(m.id); wait.delete(m.id); if (w) m.error ? w[1](new Error(m.error)) : w[0](m.text);
});`;
// tools that start agents, change Duet itself, need a person or leave this PC are asked for one at a time
const NOT_HERE = /^(run_script|spawn_|summon_|self_|run_admin|ask_|finish_check|crew_|engine_|node_load|hardware_|send_message|propose_|write_skill)/;

export function runScript(code, { call, allowed, signal, timeoutMs = 180_000, maxCalls = 80 } = {}) {
  return new Promise((resolve) => {
    const env = {}; for (const k of ['SystemRoot', 'PATH', 'TEMP', 'TMP']) if (process.env[k]) env[k] = process.env[k];
    const c = spawn(process.execPath, ['--permission', '--max-old-space-size=256', '-e', CHILD], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '', buf = '', calls = 0, finished = false;
    const done = (r) => { if (finished) return; finished = true; clearTimeout(timer); signal?.removeEventListener('abort', stop); c.kill(); resolve({ calls, ...r }); };
    const timer = setTimeout(() => done({ ok: false, out: `${out}\n[stopped after ${timeoutMs / 1000} s]` }), timeoutMs);
    const stop = () => done({ ok: false, out: `${out}\n[stopped]` });
    signal?.addEventListener('abort', stop, { once: true });
    const reply = (o) => { if (!finished) c.stdin.write(JSON.stringify(o) + '\n'); };
    c.stdin.on('error', () => {});
    c.stderr.on('data', (d) => { err = (err + d).slice(-1500); });
    c.on('error', (e) => done({ ok: false, out: e.message }));
    c.on('close', () => done({ ok: false, out: `${out}\n${err || 'the script ended early'}`.trim() }));
    c.stdout.setEncoding('utf8');
    c.stdout.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(l); } catch { continue; }
        if (m.log !== undefined) { if (out.length < 200_000) out += `${m.log}\n`; continue; }
        if (m.end) { done({ ok: !m.error, out: `${out}${m.error ? `\n${m.error}` : ''}`.trim() || '(the script printed nothing: use print(...))' }); return; }
        if (!m.id) continue;
        if (NOT_HERE.test(m.name) || (allowed && !allowed.includes(m.name))) { reply({ id: m.id, error: `${m.name} cannot be used in a script` }); continue; }
        if (++calls > maxCalls) { reply({ id: m.id, error: `more than ${maxCalls} tool calls in one script` }); continue; }
        call(m.name, m.args || {}).then((r) => reply(r.isError ? { id: m.id, error: String(r.content).slice(0, 4000) } : { id: m.id, text: String(r.content) }), (e) => reply({ id: m.id, error: e.message }));
      }
    });
    c.stdin.write(JSON.stringify({ code: String(code) }) + '\n');
  });
}

/* ------------------------------------------------------------------ project map */
const DEF = {
  js: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|interface|type|enum)\s+([A-Za-z_$][\w$]*)(\s*\([^)]{0,80}\))?/,
  py: /^(?:async\s+)?(?:def|class)\s+(\w+)(\([^)]{0,80}\))?/, rs: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?(?:async\s+)?(?:fn|struct|enum|trait|mod)\s+(\w+)(\([^)]{0,80}\))?/,
  go: /^(?:func(?:\s+\([^)]*\))?|type)\s+(\w+)(\([^)]{0,80}\))?/, c: /^[\w:<>,*&\s]{3,60}?\b(\w+)(\([^;{]{0,80}\))\s*\{?\s*$/, java: /^\s*(?:public|private|protected|static|final|abstract|\s)*(?:class|interface|enum|record)\s+(\w+)()/
};
const LANG = { '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.ts': 'js', '.tsx': 'js', '.jsx': 'js', '.py': 'py', '.rs': 'rs', '.go': 'go', '.c': 'c', '.h': 'c', '.cpp': 'c', '.cu': 'c', '.cc': 'c', '.java': 'java', '.kt': 'java', '.cs': 'java' };
const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'target', '__pycache__', '.venv', 'venv', 'vendor', 'cache', 'coverage', 'data']);
export function projectMap(root, { focus = '', max = 10000 } = {}) {
  const files = [];
  const walk = (d, depth) => {
    if (depth > 8 || files.length >= 1500) return;
    let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (e.isDirectory()) { if (!SKIP.has(e.name) && !e.name.startsWith('.')) walk(path.join(d, e.name), depth + 1); continue; }
      const lang = LANG[path.extname(e.name).toLowerCase()], p = path.join(d, e.name);
      if (!lang || /\.min\./.test(e.name)) continue;
      try { if (fs.statSync(p).size < 600_000) files.push({ p, rel: path.relative(root, p).replace(/\\/g, '/'), lang, text: fs.readFileSync(p, 'utf8') }); } catch { /* locked */ }
    }
  };
  walk(root, 0);
  if (!files.length) return 'no source files here';
  const where = new Map();
  for (const f of files) {
    f.defs = []; const top = f.lang === 'js' ? /^\S/ : null;
    f.text.split('\n').forEach((l, i) => { if (top && !top.test(l)) return; const m = DEF[f.lang].exec(l); if (m && m[1].length > 2 && !/^(if|for|while|switch|return|else)$/.test(m[1])) { f.defs.push({ name: m[1], sig: (m[2] || '').replace(/\s+/g, ' '), line: i + 1, uses: 0 }); if (!where.has(m[1])) where.set(m[1], []); where.get(m[1]).push(f.defs.at(-1)); } });
  }
  // how many other files use a name: what the project leans on comes first
  for (const f of files) for (const w of new Set(f.text.match(/[A-Za-z_$][\w$]{2,}/g) || [])) for (const d of where.get(w) || []) if (!f.defs.includes(d)) d.uses++;
  const want = String(focus).toLowerCase().split(/[^a-z0-9_]+/).filter((w) => w.length > 2);
  for (const f of files) f.score = f.defs.reduce((a, d) => a + Math.min(20, d.uses), 0) + want.reduce((a, w) => a + (f.rel.toLowerCase().includes(w) ? 200 : 0) + (f.defs.some((d) => d.name.toLowerCase().includes(w)) ? 80 : 0), 0);
  files.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  let out = `${root}\n${files.length} source files, ${files.reduce((a, f) => a + f.defs.length, 0)} definitions. Most used first; line numbers for read_file from=.\n`, listed = 0;
  for (const f of files) {
    const ds = [...f.defs].sort((a, b) => b.uses - a.uses).slice(0, 14).sort((a, b) => a.line - b.line);
    const block = `\n${f.rel} (${f.text.split('\n').length} lines)\n${ds.map((d) => `  ${d.line}: ${d.name}${d.sig}`).join('\n')}${f.defs.length > ds.length ? `\n  and ${f.defs.length - ds.length} more` : ''}`;
    if (out.length + block.length > max) break;
    out += block; listed++;
  }
  const rest = files.slice(listed).map((f) => f.rel);
  return rest.length ? `${out}\n\nNot shown in detail: ${rest.join(', ')}`.slice(0, max + 1500) : out;
}
