/* SERAVEX tests: the head agent is on the crew with its tools, takes missions and improvement cycles, keeps a
   journal; a compute node refuses remote model loads until its owner allows them. Two throwaway servers, sim models. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';

const ROOT = path.resolve(import.meta.dirname, '..');
const A = 4277, B = 4278, B_LAN = 4279;   // away from the live app (4173 to 4179)
const mk = (lanPort) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-sx-')); fs.writeFileSync(path.join(d, 'network.json'), JSON.stringify({ lan: { enabled: false, port: lanPort } })); return d; };
const DA = mk(4276), DB = mk(B_LAN);
let passed = 0;
const ok = (name, cond, extra = '') => { assert.ok(cond, `${name} ${extra}`); passed++; console.log('ok  ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const j = async (port, p, opts = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers: { 'content-type': 'application/json', ...(opts.headers || {}) }, method: opts.method, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
};
const start = (port, data) => spawn(process.execPath, ['server/index.js'], { cwd: ROOT, env: { ...process.env, PORT: String(port), DUET_DATA: data }, stdio: ['ignore', 'pipe', 'pipe'] });
const sa = start(A, DA), sb = start(B, DB);
let log = '';
for (const s of [sa, sb]) { s.stdout.on('data', (d) => { log += d; }); s.stderr.on('data', (d) => { log += d; }); }

try {
  for (const port of [A, B]) for (let i = 0; i < 80; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/api/state`)).ok) break; } catch {} await sleep(150); }

  const sx = await j(A, '/api/seravex');
  ok('SERAVEX is on the crew as the head agent', sx.pod?.id === 'seravex' && sx.pod.class === 'commander');
  ok('it has the measuring and node tools', ['system_status', 'engine_bench', 'engine_tune', 'node_list', 'node_load', 'seravex_journal', 'spawn_agent'].every((t) => sx.pod.tools.includes(t)));

  const ask = await j(A, '/api/seravex/ask', { method: 'POST', body: { text: 'Say hello to the crew.' } });
  ok('a mission starts a SERAVEX task', ask.task?.pod === 'seravex' && ask.task.status === 'running');
  let t;
  for (let i = 0; i < 60; i++) { t = (await j(A, `/api/tasks/${ask.task.id}`)).task; if (t.status !== 'running') break; await sleep(250); }
  ok('the mission finishes', t.status === 'done', t.status + ' ' + (t.error || ''));

  const cyc = await j(A, '/api/seravex/cycle', { method: 'POST', body: { goal: 'faster prompt reading' } });
  ok('an improvement cycle carries the goal and the method', /IMPROVEMENT CYCLE/.test(cyc.task.text) && /faster prompt reading/.test(cyc.task.text) && /engine_bench/.test(cyc.task.text));
  await j(A, `/api/tasks/${cyc.task.id}/stop`, { method: 'POST', body: {} });

  // node B: LAN on, A pairs with it
  const net = await j(B, '/api/network/lan', { method: 'POST', body: { enabled: true } });
  const pair = await j(A, '/api/peers/pair', { method: 'POST', body: { host: '127.0.0.1', port: B_LAN, code: net.code } });
  ok('the main PC pairs with the node', Boolean(pair.peer?.id), JSON.stringify(pair));
  let token;
  for (let i = 0; i < 40 && !token; i++) { try { token = JSON.parse(fs.readFileSync(path.join(DA, 'network.json'), 'utf8')).peers?.[0]?.token; } catch {} if (!token) await sleep(150); }
  const tryLoad = () => fetch(`http://127.0.0.1:${B_LAN}/dmx/1/load`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dmx-session': token }, body: JSON.stringify({ model: 'Z:\\no\\such\\model.gguf' }) });
  const denied = await tryLoad();
  ok('a node refuses remote loads by default', denied.status === 403);
  await j(B, '/api/mind', { method: 'POST', body: { settings: { node_remote_load: true } } });
  const allowed = await tryLoad();
  const why = (await allowed.json()).why || '';
  ok('once allowed, the node tries the load (and reports a missing file)', allowed.status === 400 && /not found/.test(why), `${allowed.status} ${why}`);
  const noTok = await fetch(`http://127.0.0.1:${B_LAN}/dmx/1/load`, { method: 'POST', body: '{}' });
  ok('an unpaired caller cannot load anything', noTok.status === 401);

  const sx2 = await j(A, '/api/seravex');
  ok('SERAVEX holds every tool (hardware, crew, self-modification, admin)', ['hardware_scan', 'hardware_apply', 'hardware_revert', 'link_test', 'crew_update', 'self_snapshot', 'self_check', 'run_admin', 'engine_tune'].every((t) => sx2.pod.tools.includes(t)), sx2.pod.tools.join(','));
  const lt = await j(A, '/api/hardware/linktest', { method: 'POST', body: { mb: 32 } });
  ok('a link test measures the path to the node', lt.ok && lt.results?.[0]?.mbps > 0, JSON.stringify(lt.results || lt));
  // welcome / setup on the node: scan, recommendations, a renamed agent, node role, agents allowed to work together
  const info = await j(B, '/api/setup');
  ok('setup scans the PC and ranks models', info.machine && Array.isArray(info.recommend) && info.recommend.length >= 3 && info.recommend.every((m) => m.fit?.label));
  const fin = await j(B, '/api/setup/finish', { method: 'POST', body: { agentName: 'ORION', role: 'node', agentTasks: true } });
  ok('setup as a node gives a pairing code', fin.agentName === 'ORION' && /^\d{6}$/.test(fin.code || ''), JSON.stringify(fin));
  ok('the head agent takes the chosen name', (await j(B, '/api/seravex')).name === 'ORION');
  const give = await fetch(`http://127.0.0.1:${B_LAN}/dmx/1/agent`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-dmx-session': token }, body: JSON.stringify({ task: 'Say hello to SERAVEX.', from: 'SERAVEX' }) });
  const gj = await give.json();
  ok('a paired agent can hand ORION a task', give.ok && gj.id, JSON.stringify(gj));
  let st;
  for (let i = 0; i < 80; i++) { st = await (await fetch(`http://127.0.0.1:${B_LAN}/dmx/1/agent/${gj.id}`, { headers: { 'x-dmx-session': token } })).json(); if (st.status !== 'running') break; await sleep(250); }
  ok('ORION finishes it and the answer comes back', st.status === 'done' && st.output.length > 0, JSON.stringify(st).slice(0, 200));

  const hwr = await j(A, '/api/hardware');
  ok('the hardware scan lists this PC and its tuning options', Array.isArray(hwr.options) && (hwr.scan === null || typeof hwr.scan === 'object'));
} catch (err) {
  console.error(err.message);
  console.error(log.slice(-2000));
  process.exitCode = 1;
} finally {
  sa.kill(); sb.kill();
  await sleep(400);
  for (const d of [DA, DB]) fs.rmSync(d, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${process.exitCode ? 1 : 0} failed`);
}
