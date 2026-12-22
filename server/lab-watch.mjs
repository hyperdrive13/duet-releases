/* Outlives the server while it restarts with a change to itself (lab.js). The new server removes the watch file when it
   has been up for a few seconds. Still there after the waiting time: the change goes out again, and Duet is started if
   nobody else does it (the window starts it itself: only it can hand over the owner's proof). A watch file left by a
   switched-off PC is taken up again by the window. Uses nothing of the app: it has to work when the app does not.
   node lab-watch.mjs <watch file> */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
const file = process.argv[2], w = JSON.parse(fs.readFileSync(file, 'utf8')), wait = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (...a) => { const r = spawnSync('git', a, { cwd: w.root, encoding: 'utf8', windowsHide: true }); return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: String(r.error?.message || r.stderr || '').trim() }; };
// Duet itself, not just anything that took its port
const answers = () => new Promise((r) => {
  const q = http.get({ host: '127.0.0.1', port: w.port, path: '/api/state', timeout: 1500 }, (s) => { let b = ''; s.on('data', (d) => { b += d; }); s.on('error', () => r(false)); s.on('end', () => { try { const j = JSON.parse(b); r(s.statusCode === 200 && Boolean(j.state) && (!w.data || j.dataDir === w.data)); } catch { r(false); } }); });
  q.on('timeout', () => q.destroy()); q.on('error', () => r(false));
});
fs.rmSync(process.argv[1], { force: true });     // this copy of the script is only for now
for (const t0 = Date.now(); Date.now() - t0 < w.wait;) { if (!fs.existsSync(file)) process.exit(0); await wait(300); }
const why = `Duet did not come up again within ${Math.round(w.wait / 1000)} s after the restart`;
// somebody went on working in between: only this change goes out
const back = git('rev-parse', 'HEAD').out === w.applied && git('status', '--porcelain', '--untracked-files=no').out === '' ? git('reset', '--hard', w.snapshot) : git('apply', '-R', '--whitespace=nowarn', w.patch);
fs.writeFileSync(w.result, JSON.stringify(back.ok ? { id: w.id, why } : { id: w.id, stuck: true, why: `${why}, and the change could not be taken out again: ${back.err.slice(0, 200)}` }));
if (back.ok) fs.rmSync(file, { force: true });      // not out: the file stays, so the next start of the window tries again
if (w.window) process.exit(0);
for (let i = 0; i < 16; i++) { if (await answers()) process.exit(0); await wait(500); }
const env = { ...process.env, PORT: String(w.port) };
spawn(process.execPath, [path.join('server', 'index.js')], { cwd: w.root, env, detached: true, stdio: 'ignore', windowsHide: true }).unref();
