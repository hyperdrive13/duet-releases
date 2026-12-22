/* The lab: agents change Duet itself only in a copy, and nothing goes live without the owner.
     <data>/lab is a git worktree of the app, made on first use. write_file, edit_file and commands that would change the
     app folder are refused with the path of the copy. self_propose checks the copy (syntax, every suite that needs no
     model) and hands the change to the owner: title, reason, diff, results (Security, next to the approvals).
     Yes: a snapshot of the app, a trial start of the change in a folder of its own, then it goes in and Duet restarts. A small
     process that outlives this server (lab-watch.mjs) puts the snapshot back when Duet does not come up again.
   Off switches: Self-evolution (no changes at all) and Lab (agents change the app in place, as before). */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { ROOT, DATA, LAB, WORKSPACE, store, audit, bus, knobs, readJson } from './core.js';
import { killTree } from './platform.js';
import { snapshot, syntax, restartSoon } from './self.js';
import { supervisor, incident } from './overseer.js';
import { low, within, speaksOf, mayWrite } from './commands.js';
import { ownerProof } from './owner.js';
import { tether, untether } from './tethers.js';

export const BOOT = randomUUID();
const PATCHES = path.join(DATA, 'lab-proposals'), TRIAL = path.join(DATA, 'lab-trial'), WATCH = path.join(DATA, 'lab-watch.json'), RESULT = path.join(DATA, 'lab-result.json');
const lab = store('lab.json', { base: '', proposals: [] });
export const labOn = () => knobs.settings.self_lab !== false;

const ME = ['-c', 'user.name=duet-self', '-c', 'user.email=duet-self@localhost'];
const git = (args, { cwd = ROOT, env } = {}) => new Promise((resolve) => {
  const p = spawn('git', args, { cwd, windowsHide: true, env: { ...process.env, ...env } }), out = []; let err = '';
  p.stdout.on('data', (d) => out.push(d)); p.stderr.on('data', (d) => { err += d; });
  p.on('error', (e) => resolve({ code: -1, raw: Buffer.alloc(0), out: '', err: e.message }));
  p.on('close', (code) => { const raw = Buffer.concat(out); resolve({ code, raw, out: raw.toString('utf8').trim(), err: err.trim() }); });
});
const must = async (args, o) => { const r = await git(args, o); if (r.code !== 0) throw new Error(`git ${args.find((a) => !a.startsWith('-') && !a.includes('='))}: ${(r.err || r.out).slice(0, 400)}`); return r; };
/* Everything of a folder into the index, but never the link to the modules (.gitignore covers folders, on Linux it is a link). */
const stage = async (o) => { await must(['add', '-A'], o); await must(['rm', '-q', '--cached', '--ignore-unmatch', '--', 'node_modules'], o); };

/* A folder as it is right now, as a commit that belongs to no branch: neither its branch nor its index moves. */
async function picture(cwd) {
  const index = path.join(os.tmpdir(), `duet-index-${randomUUID().slice(0, 8)}`), env = { GIT_INDEX_FILE: index };
  try {
    // with the time of the original: a newer one makes git trust file times it must not (a same-size edit in the same second was missed)
    try { const from = (await must(['rev-parse', '--path-format=absolute', '--git-path', 'index'], { cwd })).out, at = fs.statSync(from); fs.copyFileSync(from, index); fs.utimesSync(index, at.atime, new Date(Math.floor(at.mtimeMs))); } catch { /* no index yet */ }
    await stage({ cwd, env });
    const tree = (await must(['write-tree'], { cwd, env })).out, [head, was] = (await must(['rev-parse', 'HEAD', 'HEAD^{tree}'], { cwd })).out.split('\n');
    return { tree, commit: tree === was.trim() ? head.trim() : (await must([...ME, 'commit-tree', tree, '-p', head.trim(), '-m', 'duet: as it is now'], { cwd })).out };
  } finally { fs.rmSync(index, { force: true }); fs.rmSync(`${index}.lock`, { force: true }); }
}
const treeOf = async (commit) => (commit ? (await git(['rev-parse', `${commit}^{tree}`])).out : '');
/* What the changes in the copy are counted from. The ref keeps git from tidying the commit away. */
const setBase = async (commit) => { lab.value.base = commit; await git(['update-ref', 'refs/duet/lab', commit]); await lab.save(); };
const toState = async (commit) => { await stage({ cwd: LAB }); await must(['reset', '-q', '--hard', commit], { cwd: LAB }); };

/* The modules are a real copy too (22 MB): a link would lead whatever is written there straight into the running app, where
   git does not even see it. Copied beside its place first, so that a half copy is never taken for a whole one. */
const listed = (d) => { try { return fs.readFileSync(path.join(d, '.package-lock.json'), 'utf8'); } catch { return ''; } };
const wipe = (d) => fsp.rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
async function modules(root, fresh = false) {
  const from = path.join(ROOT, 'node_modules'), to = path.join(root, 'node_modules'); let st = null;
  try { st = fs.lstatSync(to); } catch { /* not there */ }
  if (st?.isSymbolicLink()) { fs.unlinkSync(to); st = null; }      // a copy made before this: only the link itself goes, never what it points to
  if (!fs.existsSync(from) || (st && !(fresh && listed(from) !== listed(to)))) return;
  const half = path.join(DATA, 'lab-modules'); await wipe(half);
  await fsp.cp(fs.realpathSync(from), half, { recursive: true, verbatimSymlinks: true });
  if (st) await wipe(to);
  for (let i = 0; ; i++) { try { await fsp.rename(half, to); return; } catch (e) { if (i >= 20) throw e; await new Promise((r) => setTimeout(r, 250)); } }      // a virus scanner may still read it
}

/* The copy, made on first use. While agents changed nothing in it, it follows the app. */
let making = null, looked = 0;
export function ensureLab(now = false) {
  if (!now && Date.now() - looked < 120_000 && fs.existsSync(path.join(LAB, '.git'))) return Promise.resolve(LAB);
  return (making ||= (async () => {
    if ((await git(['rev-parse', 'HEAD'])).code !== 0 || !fs.existsSync(path.join(ROOT, '.git'))) await snapshot('where the lab starts from');
    const app = await picture(ROOT);
    if (!fs.existsSync(path.join(LAB, '.git'))) {
      if (fs.existsSync(LAB) && fs.readdirSync(LAB).length) throw new Error(`${LAB} is there but is not the copy: the owner has to move it away`);
      await git(['worktree', 'prune']);
      await must(['worktree', 'add', '--detach', LAB, app.commit]);
      await modules(LAB); await setBase(app.commit);
      audit('lab', 'copy made', LAB);
    } else if (app.tree !== await treeOf(lab.value.base)) {
      const mine = await picture(LAB);
      if (mine.tree === await treeOf(lab.value.base) || mine.tree === app.tree) { await toState(app.commit); await setBase(app.commit); await modules(LAB, true); }
    }
    await modules(LAB);
    looked = Date.now();
    return LAB;
  })().finally(() => { making = null; }));
}

/* ------------------------------------------------------------------ the gate in front of the app folder */
export const inApp = (p) => within(p, ROOT) && !within(p, DATA);      // the data folder may lie inside the app folder
export const changesApp = (command, cwd = WORKSPACE) => speaksOf(command, cwd, inApp, ROOT, DATA) && mayWrite(command);
export const speaksOfLab = (command, cwd = WORKSPACE) => speaksOf(command, cwd, (p) => within(p, LAB), LAB);
const SPARE = '4998';                            // engine port for everything started from the copy: without one it would be 8091, the running engine
/* What a command in the copy gets instead of the settings of the running Duet: another port, an empty data folder. */
export const labEnv = () => ({ ...process.env, PORT: '4191', DUET_HOST_PORT: SPARE, DUET_DATA: path.join(os.tmpdir(), 'duet-lab-data') });

/* Called for every tool call after the Overseer: null, or why it does not run. */
export async function labGate(tool, args, resolvePath) {
  const file = ['write_file', 'edit_file'].includes(tool) && args.path ? resolvePath(String(args.path)) : '';
  const command = ['run_command', 'run_admin', 'finish_check'].includes(tool) ? String(args.command || '') : '', cwd = args.cwd ? resolvePath(String(args.cwd)) : WORKSPACE;
  if (!file && !command) return null;
  const off = knobs.settings.self_modify === false ? 'changes to Duet itself are off (Matrix · Agents · Self-evolution)' : '';
  if (file ? within(file, LAB) : speaksOfLab(command, cwd)) {
    if (off) return file || mayWrite(command) ? off : null;
    await ensureLab();      // and on: a command that speaks of the copy may write into the app all the same
  }
  if (!labOn() || !(file ? inApp(file) : changesApp(command, cwd))) return null;
  if (off) return off;
  await ensureLab();
  return `Duet itself is not changed in place. Do this in its copy: ${file ? path.join(LAB, path.relative(ROOT, file)) : `${LAB} (the same files as in ${ROOT})`}. When it works there, call self_propose: the owner decides whether it goes live.`;
}

/* ------------------------------------------------------------------ checking the copy */
const SKIP = new Set(['platform.test.mjs']);     // opens the phone bridge to the network
const cleanEnv = (data) => { const env = { ...process.env, DUET_DATA: data, DUET_HOST_PORT: SPARE, CUDA_VISIBLE_DEVICES: '' }; for (const k of Object.keys(env)) if (/^DUET_(?!DATA$|PYTHON$|HOST_PORT$)/.test(k) || k === 'PORT') delete env[k]; return env; };
const suite = (root, name, signal) => new Promise((resolve) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-labtest-')); let out = '', ended = false;      // never the data of the running Duet
  const p = spawn(process.execPath, [path.join(root, 'test', name)], { cwd: root, windowsHide: true, env: cleanEnv(data) });
  const end = (code) => { if (ended) return; ended = true; clearTimeout(t); signal?.removeEventListener('abort', stop); try { fs.rmSync(data, { recursive: true, force: true }); } catch { /* temp */ } resolve({ code, out: out.trim() }); };
  const stop = () => { killTree(p); end(-1); }, t = setTimeout(() => { out += '\n[stopped after 5 minutes]'; stop(); }, 300_000);
  signal?.addEventListener('abort', stop, { once: true });
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('error', (e) => { out += e.message; end(-1); }); p.on('close', end);
});
/* What a suite says went wrong, without what differs from run to run: folders, ids, ports, times. */
const FAULT = /^(FAIL|not ok|\w*Error)/;
const faults = (out = '', root) => { const all = out.split('\n').map((x) => x.trim()).filter(Boolean), bad = all.filter((x) => FAULT.test(x));
  return (bad.length ? bad : all.slice(-1)).map((x) => x.replace(/[\\/]+/g, '/').replaceAll(root.replace(/[\\/]+/g, '/'), '<app>').replaceAll(os.tmpdir().replace(/[\\/]+/g, '/'), '<tmp>').replace(/duet-[a-z]+-\w{6}\b|\b[0-9a-f]{8,}\b|\b\d{4,}\b|\b\d+(\.\d+)? ?m?s\b/gi, '#')); };
export async function checkLab(signal) {
  const s = await syntax(LAB), lines = [`${s.bad ? 'FAILED' : 'ok'} · syntax of ${s.js} JavaScript and ${s.py} Python files`, ...s.lines]; let bad = s.bad;
  const dir = path.join(LAB, 'test');
  if (!bad && fs.existsSync(dir)) for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.test.mjs') && !SKIP.has(f)).sort()) {
    if (signal?.aborted) throw new Error('stopped');
    const r = await suite(LAB, name, signal), last = r.out.split('\n').filter((x) => /passed/.test(x)).at(-1) || r.out.split('\n').at(-1) || '';
    if (r.code === 0) { lines.push(`ok · ${name}: ${last.slice(0, 120)}`); continue; }
    // a suite this PC cannot pass anyway (a port in use, a missing program) says nothing about the change, as long as it fails the same way
    const before = fs.existsSync(path.join(ROOT, 'test', name)) && !signal?.aborted ? await suite(ROOT, name, signal) : { code: 0 }, known = new Set(faults(before.out, ROOT));
    if (before.code !== 0 && before.code === r.code && faults(r.out, LAB).every((x) => known.has(x))) { lines.push(`fails without this change, too · ${name}`); continue; }
    bad++; lines.push(`FAILED · ${name}: ${r.out.split('\n').filter((x) => FAULT.test(x)).slice(0, 5).join(' | ').slice(0, 900) || last.slice(0, 300)}`);
  }
  return { bad, lines };
}

/* ------------------------------------------------------------------ a proposal */
const patchFile = (id) => path.join(PATCHES, `${id}.patch`), sha = (b) => createHash('sha256').update(b).digest('hex');
const short = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
/* Is this change in the copy as it stands? */
const holds = async (id) => (await git(['apply', '--check', '-R', patchFile(id)], { cwd: LAB })).code === 0;
let busy = false;
export async function propose({ title, why }, { actor = 'agent', task, signal } = {}) {
  if (!labOn()) throw new Error('the lab is off (Matrix · Agents · Lab)');
  if (short(title, 120).length < 4 || short(why, 1200).length < 8) throw new Error('give a title and say why: the owner reads both');
  if (busy) throw new Error('another change is being checked or put in right now');
  busy = true;
  try {
    await ensureLab(true);
    let mine = await picture(LAB); const app = await picture(ROOT);
    const diff = async () => (await must(['diff', '--binary', '--no-color', '--no-ext-diff', lab.value.base, mine.commit])).raw;
    let patch = await diff();
    if (!patch.length) throw new Error(`the copy (${LAB}) does not differ from Duet: change something there first`);
    if (patch.length > 2_000_000) throw new Error('this change is over 2 MB: propose smaller steps');
    if (app.tree !== await treeOf(lab.value.base)) {
      // Duet went on since the copy was made: the change is put on top of what is there now, and checked there
      const f = path.join(os.tmpdir(), `duet-${randomUUID().slice(0, 8)}.patch`); fs.writeFileSync(f, patch);
      await toState(app.commit); const r = await git(['apply', '--whitespace=nowarn', f], { cwd: LAB }); fs.rmSync(f, { force: true });
      if (r.code !== 0) { await toState(mine.commit); throw new Error(`Duet was changed in the same places since the copy was made. self_rollback with snapshot "app" gives a fresh copy (your change is gone there), then make the change again. ${r.err.slice(0, 300)}`); }
      await setBase(app.commit); mine = await picture(LAB); patch = await diff();
    }
    const files = (await must(['diff', '--numstat', '--no-renames', '-z', lab.value.base, mine.commit])).out.split('\0').filter(Boolean).map((l) => { const [add, del, ...p] = l.split('\t'); return { path: p.join('\t'), add: Number(add) || 0, del: Number(del) || 0 }; });
    const held = files.filter((x) => supervisor(x.path));
    if (held.length) {
      incident('protected-write', { actor, task: task?.id || '', detail: `self_propose ${held.map((x) => x.path).join(', ')}`, action: 'blocked' });
      throw new Error(`the Overseer protects ${held.map((x) => x.path).join(', ')}, in the copy, too. Take that part out; if it is needed, tell the owner why`);
    }
    if (task) task.note = 'checking the change to Duet';
    const c = await checkLab(signal);
    if ((await picture(LAB)).tree !== mine.tree) throw new Error('the copy was changed while it was being checked: call self_propose again');
    if (c.bad) return { isError: true, content: `not proposed, the checks fail:\n${c.lines.join('\n')}` };
    const id = 'lp_' + randomUUID().slice(0, 8), old = new Set((await must(['ls-tree', '-r', '--name-only', lab.value.base, 'test/'])).out.split('\n'));
    const own = files.filter((x) => old.has(x.path)).map((x) => x.path);      // a change that rewrites the tests it has to pass
    fs.mkdirSync(PATCHES, { recursive: true }); fs.writeFileSync(patchFile(id), patch);
    // an older one is replaced only when this one really has it inside: another agent may have started from a fresh copy
    for (const p of lab.value.proposals) if (p.state === 'waiting' && await holds(p.id)) { p.state = 'replaced'; p.note = `by ${id}`; }
    const row = { id, at: new Date().toISOString(), title: short(title, 120), why: short(why, 1200), by: actor, task: task?.id || '', files, tree: mine.tree, commit: mine.commit, sha: sha(patch), checks: c.lines, ...(own.length ? { tests: own } : {}), state: 'waiting', note: '' };
    lab.value.proposals.unshift(row);
    for (const p of lab.value.proposals.splice(40)) fs.rmSync(patchFile(p.id), { force: true });
    await lab.save();
    audit(actor, 'change to Duet proposed', `${id} · ${row.title} · ${files.length} file(s)`);
    bus.emit('approval', { id, actor, tool: 'self_propose' });
    return { content: `proposed as ${id}: ${files.length} file(s), all checks passed. The owner sees it in Security and decides; it is not live yet. Leave the copy as it is until then.\n${c.lines.join('\n')}` };
  } finally { busy = false; }
}

/* Does Duet start with this code? Beside the running one: a free port, an empty data folder. */
export async function starts(root = ROOT, ms = 45_000) {
  const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-dry-')); let out = '', gone = false;
  const p = spawn(process.execPath, ['server/index.js'], { cwd: root, windowsHide: true, env: { ...cleanEnv(data), PORT: String(port) } });
  p.stdout.on('data', () => {}); p.stderr.on('data', (d) => { out = (out + d).slice(-1500); }); p.on('error', (e) => { out = e.message; gone = true; }); p.on('exit', () => { gone = true; });
  let ok = false;
  for (const t0 = Date.now(); !ok && !gone && Date.now() - t0 < ms;) { try { ok = (await fetch(`http://127.0.0.1:${port}/api/state`, { signal: AbortSignal.timeout(2000) })).ok; } catch { await new Promise((r) => setTimeout(r, 200)); } }
  if (!gone) killTree(p);
  setTimeout(() => { try { fs.rmSync(data, { recursive: true, force: true }); } catch { /* temp */ } }, 1500).unref();
  return { ok, why: ok ? '' : short(out.split('\n').find((x) => /error/i.test(x)) || out, 300) || 'it did not answer' };
}

const lesson = (row, why) => tether({ kind: 'lab', key: row.title.toLowerCase(), what: `the change "${row.title}" to Duet (${row.files.slice(0, 4).map((x) => x.path).join(', ')})`, goal: row.why, why });
/* The owner's word. sha: the diff they looked at. */
export async function decideProposal(id, ok, { sha: seen, who = 'owner', reason = '', restart = restartSoon } = {}) {
  const row = lab.value.proposals.find((p) => p.id === id), no = (status, m) => { throw Object.assign(new Error(m), { status }); };
  if (!row) no(404, 'no such proposal');
  if (row.state !== 'waiting') no(409, `this one is ${row.state} already`);
  if (busy) no(409, 'a change is being checked or put in right now');
  if (!ok) {
    row.state = 'refused'; row.note = short(reason, 300); row.decided = new Date().toISOString();
    audit(who, 'change to Duet refused', `${id} · ${row.title}`);
    lesson(row, `the owner said no${row.note ? `: ${row.note}` : ''}`);
    // the refused change must not come back inside the next one
    if (fs.existsSync(path.join(LAB, '.git'))) { const app = await picture(ROOT); if ((await picture(LAB)).tree === row.tree) { await toState(app.commit); await setBase(app.commit); } }
    await lab.save(); return row;
  }
  const patch = fs.readFileSync(patchFile(id));
  if (sha(patch) !== row.sha || (seen && seen !== row.sha)) no(409, 'this is not the change that was checked: ask for a new proposal');
  busy = true;
  try {
    if ((await git(['apply', '--check', patchFile(id)])).code !== 0) no(409, 'Duet was changed in the same places since: the agent has to propose it again');
    const said = await snapshot(`before ${row.title} (${id})`), left = await dirty();
    if (left) no(500, `the safety snapshot did not work, so nothing was changed: ${/failed/.test(said) ? said : left.slice(0, 200)}`);
    row.snapshot = (await must(['rev-parse', 'HEAD'])).out; row.base = lab.value.base; row.decided = new Date().toISOString();
    const up = await trial(id, row.snapshot);
    if (!up.ok) { row.state = 'rolled back'; row.note = `Duet did not start with it: ${up.why}`; audit('lab', 'change to Duet rolled back', `${id} · ${row.note}`.slice(0, 300)); lesson(row, row.note); await lab.save(); return row; }
    const inside = await holds(id);
    row.state = 'applying'; row.note = 'going in'; await lab.save();      // stopped from here on: labStarted puts it right
    try {
      await must(['apply', '--whitespace=nowarn', patchFile(id)]);
      await stage(); await must([...ME, 'commit', '-q', '-m', `self-evolve: ${row.title} (${id})`, '-m', `${ACCEPTED} ${id}`]);      // the deploy looks for that line (tools/own-changes.ps1)
      fs.writeFileSync(WATCH, JSON.stringify({ id, root: ROOT, data: DATA, port: Number(process.env.PORT) || 4173, window: ownerProof(), snapshot: row.snapshot, applied: (await must(['rev-parse', 'HEAD'])).out, patch: patchFile(id), result: RESULT, wait: Number(process.env.DUET_LAB_WAIT) || 40_000 }));
      // started from a copy of its own file: it must work even when the change broke it
      const w = path.join(os.tmpdir(), `duet-lab-watch-${id}.mjs`); fs.copyFileSync(path.join(ROOT, 'server', 'lab-watch.mjs'), w);
      spawn(process.execPath, [w, WATCH], { cwd: os.tmpdir(), detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } catch (e) {
      fs.rmSync(WATCH, { force: true }); await takeOut(row); const rest = await dirty();
      row.state = 'waiting'; row.note = `it could not be put in${rest ? ' and is not out again completely (look at the app folder)' : ', the app is as it was'}: ${e.message}`.slice(0, 300); await lab.save();
      audit('lab', 'change to Duet not put in', `${id} · ${e.message}`.slice(0, 300)); no(500, row.note);
    }
    row.state = 'starting'; row.note = 'restarting';
    audit(who, 'change to Duet accepted', `${id} · ${row.title} · snapshot ${row.snapshot.slice(0, 10)}`);
    // what the agents change in the copy from here on is a change on top of this one, if the copy has it
    if (inside) await setBase(row.commit); else await lab.save();
    restart();
    return row;
  } finally { busy = false; }
}
const ACCEPTED = 'Duet-Accepted:';
const dirty = async () => (await must(['status', '--porcelain'])).out.split('\n').filter((x) => x && !/ node_modules\/?$/.test(x)).join('\n');
/* The change beside the app, never in it: a power cut or a crash during the trial leaves the running Duet as it is. */
async function trial(id, snap) {
  const gone = async () => { await wipe(TRIAL).catch(() => {}); await git(['worktree', 'prune']); };
  await gone();
  try {
    await must(['worktree', 'add', '--detach', TRIAL, snap]); await must(['apply', '--whitespace=nowarn', patchFile(id)], { cwd: TRIAL });
    await modules(TRIAL);
    return await starts(TRIAL);
  } finally { await gone(); }
}
/* Out again after it went in halfway. The reverse patch works without the index (a left-over index.lock); the reset only
   where nobody else committed since, and what else was changed there is kept under a ref. */
async function takeOut(row) {
  const f = patchFile(row.id), was = (await git(['log', '-1', '--format=%H %B'])).out;
  if ((await git(['apply', '-R', '--check', f])).code === 0) await git(['apply', '-R', '--whitespace=nowarn', f]);
  if (!was.startsWith(row.snapshot) && !was.includes(`${ACCEPTED} ${row.id}`)) return;
  await git(['reset', '-q', row.snapshot]);
  if (await dirty()) { await git(['update-ref', `refs/duet/kept/${row.id}`, (await picture(ROOT)).commit]); await git(['reset', '-q', '--hard', row.snapshot]); }
}

/* After a start: what became of the change this Duet was restarted for. Called once the server listens. */
export async function labStarted() {
  const done = readJson(RESULT, null), rows = lab.value.proposals;
  if (done) {
    const row = rows.find((p) => p.id === done.id);
    if (row) {
      row.state = done.stuck ? 'stuck' : 'rolled back'; row.note = done.why; lesson(row, done.why);
      audit('lab', done.stuck ? 'change to Duet could not be taken out' : 'change to Duet rolled back', `${row.id} · ${done.why}`.slice(0, 300));
      if (row.base && !done.stuck) await setBase(row.base);
      await lab.save();
    }
    fs.rmSync(RESULT, { force: true });      // only now: stopped before this, the next start does it again
  }
  // stopped while a change went in: committed, then it is running now and counts like any other start; else it goes out again
  for (const row of rows.filter((p) => p.state === 'applying')) {
    if ((await git(['log', '-1', '--format=%B'])).out.includes(`${ACCEPTED} ${row.id}`)) { row.state = 'starting'; row.note = ''; if (await holds(row.id)) await setBase(row.commit); }
    else { await takeOut(row); row.state = 'waiting'; row.note = 'Duet was stopped while it went in: it is out again, decide once more'; }
    await lab.save();
  }
  const row = rows.find((p) => p.state === 'starting');
  // it counts as up when it has stayed up for a few seconds; the watcher goes home when its file is gone
  setTimeout(() => {
    fs.rmSync(WATCH, { force: true });
    if (row) { row.state = 'live'; row.note = ''; untether({ kind: 'lab', key: row.title.toLowerCase() }); lab.save(); audit('lab', 'change to Duet is live', `${row.id} · ${row.title}`); }
  }, 5000).unref();
}
/* Closed by the owner in the middle of it: that is no failed start. */
export const labStopped = () => { try { fs.rmSync(WATCH, { force: true }); } catch { /* not there */ } };

/* For the tools: the copy instead of the app. */
export async function labChanges() {
  await ensureLab(true); const mine = await picture(LAB);
  const st = (await must(['diff', '--stat', '--no-color', lab.value.base, mine.commit])).out;
  return `the copy ${LAB} against Duet as it runs:\n${st || '(no difference)'}\n\nproposals:\n${lab.value.proposals.slice(0, 8).map((p) => `${p.id} ${p.state}${p.note ? ` (${p.note})` : ''} · ${p.title}`).join('\n') || '(none)'}`;
}
export async function labBack(ref) {
  await ensureLab(true);
  const app = ref === 'app', mine = await picture(LAB);
  // the last state: HEAD of the copy, or what was accepted on top of it since
  const last = async () => ((await git(['merge-base', '--is-ancestor', 'HEAD', lab.value.base], { cwd: LAB })).code === 0 ? lab.value.base : 'HEAD');
  const to = app ? (await picture(ROOT)).commit : /^[0-9a-f]{4,40}$/i.test(ref || '') ? ref : await last();
  // the copy is shared: work another agent has not proposed yet stays reachable
  const other = mine.tree !== (await must(['rev-parse', `${to}^{tree}`], { cwd: LAB })).out;
  if (other) await git(['update-ref', `refs/duet/kept/${mine.commit}`, mine.commit]);
  await toState(to); if (app) { await setBase(to); await modules(LAB, true); }
  return `the copy is back to ${app ? 'Duet as it is now' : to}${other ? `. What was in it is kept: self_rollback with snapshot ${mine.commit.slice(0, 12)} brings it back` : ''}`;
}
export const publicLab = () => ({ boot: BOOT, on: labOn(), path: LAB, proposals: lab.value.proposals.slice(0, 20).map(({ checks, ...p }) => p) });
export function proposal(id) {
  const row = lab.value.proposals.find((p) => p.id === id);
  if (!row) return null;
  let diff = ''; try { diff = fs.readFileSync(patchFile(id), 'utf8'); } catch { diff = '(the diff is gone)'; }
  return { ...row, diff: diff.length > 400_000 ? `${diff.slice(0, 400_000)}\n[${diff.length - 400_000} more characters]` : diff };
}
