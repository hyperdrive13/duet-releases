/* Self-evolution: agents may change Duet Matrix itself (UI, server, engines) when the owner allows it.
   Every change starts from a git snapshot of the app folder, is checked, and can be rolled back.
   Admin commands go through the Windows UAC prompt: the owner approves each one there. */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, LAB, audit, knobs } from './core.js';
import { linuxAdmin } from './platform.js';

const git = (args, cwd = ROOT) => new Promise((resolve) => {
  const p = spawn('git', args, { cwd, windowsHide: true });
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { out += d; });
  p.on('error', (e) => resolve({ code: -1, out: e.message }));
  p.on('close', (code) => resolve({ code, out: out.trim() }));
});
const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  const p = spawn(cmd, args, { cwd: ROOT, windowsHide: true, ...opts });
  let out = '';
  p.stdout?.on('data', (d) => { out += d; });
  p.stderr?.on('data', (d) => { out += d; });
  p.on('error', (e) => resolve({ code: -1, out: e.message }));
  p.on('close', (code) => resolve({ code, out: out.trim() }));
});

export const insideApp = (p) => { const r = path.resolve(p); return r === ROOT || r.startsWith(ROOT + path.sep); };

async function ensureRepo() {
  if (!fs.existsSync(path.join(ROOT, '.git'))) {
    await git(['init', '-q']);
    const gi = path.join(ROOT, '.gitignore');
    const need = ['node_modules/', 'data/', '__pycache__/', '*.pyc', 'engine/duet/*.lib', 'engine/duet/*.exp', 'engine/duet/*.obj'];
    const have = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
    fs.writeFileSync(gi, have + need.filter((l) => !have.includes(l)).map((l) => l + '\n').join(''));
  }
}
export async function snapshot(note = 'before self-edit', root = ROOT) {      // root: the app, or its copy in the lab
  if (root === ROOT) await ensureRepo();
  await git(['add', '-A'], root);
  const c = await git(['-c', 'user.name=duet-self', '-c', 'user.email=duet-self@localhost', 'commit', '-q', '--allow-empty', '-m', `self-evolve: ${String(note).slice(0, 120)}`], root);
  const h = await git(['rev-parse', '--short', 'HEAD'], root);
  audit('agent', 'self snapshot', `${h.out} · ${note}`);
  return c.code === 0 || /nothing to commit/.test(c.out) ? h.out : `snapshot failed: ${c.out.slice(0, 300)}`;
}
const snapped = new WeakSet();
export async function autoSnapshot(task, why) {
  if (!task || snapped.has(task)) return;
  snapped.add(task);
  await snapshot(`${why} · task ${task.id || ''}`);
}
export async function changes() {
  await ensureRepo();
  const st = await git(['status', '--short']);
  const log = await git(['log', '--oneline', '-n', '8']);
  return `uncommitted:\n${st.out || '(none)'}\n\nrecent snapshots:\n${log.out}`;
}
export async function rollback(ref) {
  await ensureRepo();
  const target = ref && /^[0-9a-f]{4,40}$/i.test(ref) ? ref : 'HEAD';
  const r = await git(['reset', '--hard', target]);
  audit('agent', 'self rollback', `${target} · ${r.code}`);
  return r.code === 0 ? `rolled back to ${target} · restart Duet (self_restart) to load the restored code` : `rollback failed: ${r.out}`;
}
/* The syntax of every file of the app (or of its copy). */
export async function syntax(ROOT_ = ROOT) {
  const ROOT = ROOT_, lines = [];
  const js = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (!['node_modules', 'vendor', 'data', '.git'].includes(e.name)) walk(p); } else if (/\.(m?js|cjs)$/.test(e.name)) js.push(p); } };
  for (const d of ['server', 'public/js', 'electron']) if (fs.existsSync(path.join(ROOT, d))) walk(path.join(ROOT, d));
  let bad = 0;
  for (const f of js) { const r = await run(process.execPath, ['--check', f], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }); if (r.code !== 0) { bad++; lines.push(`JS  ${path.relative(ROOT, f)}: ${r.out.split('\n').slice(0, 4).join(' ')}`); } }
  const py = [];
  for (const d of ['engine', 'abliterate']) if (fs.existsSync(path.join(ROOT, d))) for (const e of fs.readdirSync(path.join(ROOT, d), { recursive: true })) if (String(e).endsWith('.py')) py.push(path.join(ROOT, d, String(e)));
  if (py.length) { const r = await run(process.platform === 'win32' ? 'python' : process.env.DUET_PYTHON || 'python3', ['-m', 'py_compile', ...py]); if (r.code !== 0) { bad++; lines.push(`PY  ${r.out.slice(0, 600)}`); } }
  return { bad, lines, js: js.length, py: py.length };
}
export async function check() {
  const s = await syntax(), lines = s.lines; let bad = s.bad;
  const tests = path.join(ROOT, 'test');
  if (fs.existsSync(tests)) for (const t of fs.readdirSync(tests).filter((f) => f.endsWith('.test.mjs'))) { const r = await run(process.execPath, [path.join(tests, t)], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DUET_HOST_PORT: '4998' } }); lines.push(`TEST ${t}: ${r.out.split('\n').pop()}`); if (r.code !== 0) bad++; }
  return `${bad ? 'FAILED' : 'OK'} · ${s.js} JS files, ${s.py} Python files checked\n${lines.join('\n')}`;
}
export async function rebuildEngine(ROOT_ = ROOT) {
  const ROOT = ROOT_;
  if (process.platform !== 'win32') {   // Duet Core 2 compiles its GPU kernels itself; the CPU engine is what needs a build
    const r = await run('bash', [path.join(ROOT, 'scripts', 'linux.sh'), 'build']);
    audit('agent', 'engine rebuilt', `exit ${r.code}`);
    return `exit ${r.code}\n${r.out.slice(-1500)}\n(unload the model first: a loaded engine keeps its old library)`;
  }
  const ps = path.join(ROOT, 'engine', 'duet', 'build.ps1');
  if (!fs.existsSync(ps)) return 'no engine build script';
  const r = await run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps, '-fast'], { cwd: path.dirname(ps) });
  audit('agent', 'engine rebuilt', `exit ${r.code}`);
  return `exit ${r.code}\n${r.out.split('\n').filter((l) => /error|warning|built/i.test(l)).slice(-15).join('\n') || r.out.slice(-800)}\n(unload the model before rebuilding: a loaded engine locks the DLL)`;
}
export function restartSoon() {
  audit('agent', 'self restart', 'server restarting to load its new code');
  setTimeout(() => process.exit(75), 600);
  return 'restarting the Duet server in a moment; the window reloads by itself';
}
/* Admin: runs one PowerShell command elevated. Windows shows its UAC prompt; nothing runs unless the owner clicks Yes there.
   Linux: one sh command, through the desktop's polkit prompt (platform.js). */
export async function runAdmin(command, timeoutS = 300) {
  if (process.platform !== 'win32') {
    const r = await linuxAdmin(command, timeoutS);
    audit('agent', 'admin command', `${r.ran ? `exit ${r.code}` : 'not run'} · ${String(command).slice(0, 160)}`);
    return r.text;
  }
  const tmp = path.join(process.env.TEMP || ROOT, `duet-admin-${Date.now()}.txt`);
  const inner = `$ErrorActionPreference='Continue'; & { ${command} } *> '${tmp}'; exit $LASTEXITCODE`;
  const enc = Buffer.from(inner, 'utf16le').toString('base64');
  const outer = `$p = Start-Process powershell -Verb RunAs -WindowStyle Hidden -PassThru -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${enc}'; exit $p.ExitCode`;
  const r = await run('powershell', ['-NoProfile', '-Command', outer], { timeout: timeoutS * 1000 });
  let out = '';
  try { out = fs.readFileSync(tmp, 'utf16le'); if (!/[\x20-\x7e]/.test(out.slice(0, 20))) out = fs.readFileSync(tmp, 'utf8'); fs.unlinkSync(tmp); } catch { /* none */ }
  audit('agent', 'admin command', `exit ${r.code} · ${String(command).slice(0, 160)}`);
  if (/canceled by the user|operation was canceled/i.test(r.out)) return 'the owner declined the Windows admin prompt';
  return `exit ${r.code}\n${(out || r.out || '(no output)').trim().slice(0, 12000)}`;
}
export const selfBrief = () => (knobs.settings.self_lab !== false ? `Duet Matrix, the app you run in, lives at ${ROOT}. Agents change it only in a copy: ${LAB} (made when you first use it, the same files). When the commander asks for a change to Duet, or you find a real improvement: load the duet-self-evolve skill, change the files in the copy, look at the result with self_changes and self_check, then call self_propose with a title and the reason. The commander sees the change in Security and decides; after their yes Duet restarts with it. Writing to ${ROOT} itself is refused.` : `Duet Matrix lives at ${ROOT}. You may change any part of it when the commander asks: UI (public/), server (server/), engines (engine/ · Duet Core CUDA in engine/duet/core.cu, rebuilt with self_rebuild_engine), Forge (abliterate/, engine/duet/ablate.py, bake.py). Load the duet-self-evolve skill before changing it. Every self-edit is snapshotted first; run self_check after, self_rollback if it fails, then self_restart to load server changes.`);
