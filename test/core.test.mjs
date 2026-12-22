/* Core tests for the Duet Matrix build.
   Runs the real server on a spare port with an isolated data folder:
   state, simulation chat, Forge job, build registration, first-run marker. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import assert from 'node:assert/strict';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORT = 4199;
const DATA = path.join(ROOT, 'data', 'test-run');
fs.rmSync(DATA, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });

let passed = 0;
const ok = (name, cond) => { assert.ok(cond, name); passed++; console.log('ok  ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, ['server/index.js'], {
  cwd: ROOT,
  env: { ...process.env, PORT: String(PORT), DUET_DATA: DATA },
  stdio: ['ignore', 'pipe', 'pipe']
});
let log = '';
server.stdout.on('data', (d) => { log += d; });
server.stderr.on('data', (d) => { log += d; });

async function waitFor(url, ms = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const r = await fetch(url); if (r.ok) return; } catch {}
    await sleep(150);
  }
  throw new Error('server did not start: ' + log);
}

try {
  await waitFor(`http://127.0.0.1:${PORT}/api/state`);
  ok('server starts with isolated data folder', true);

  const state = await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json();
  ok('state exposes lanes and datasets', state.state.lanes.A && Array.isArray(state.datasets) && state.datasets.length >= 2);
  ok('first run is pending on a fresh data folder', state.firstRun === true);

  const boot = await (await fetch(`http://127.0.0.1:${PORT}/api/bootstrap`)).json();
  ok('bootstrap returns discovery + environment', Array.isArray(boot.discovered) && 'torch' in boot.python && boot.hardware.ramGb > 0);

  const chatRes = await fetch(`http://127.0.0.1:${PORT}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'qwen3.8-flash-next', messages: [{ role: 'user', content: 'hello grid' }], prompt: 'hello grid', lane: 'A' })
  });
  const sse = await chatRes.text();
  ok('simulated chat streams SSE deltas and a done usage frame', sse.includes('"type":"delta"') && sse.includes('"type":"done"'));

  const start = await (await fetch(`http://127.0.0.1:${PORT}/api/abliterate/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ firstRun: true, config: { model: 'test-model', dataset: 'core', simulate: true, scale: 1 } })
  })).json();
  ok('forge accepts a first-run job', start.job?.id?.startsWith('ab_'));

  let job;
  for (let i = 0; i < 80; i++) {
    job = await (await fetch(`http://127.0.0.1:${PORT}/api/abliterate/job/${start.job.id}`)).json();
    if (job.status !== 'running') break;
    await sleep(200);
  }
  ok('forge job finishes', job.status === 'done');
  ok('report has refusal before/after and layer scores', job.report.refusal_before > job.report.refusal_after && job.report.layers.length === 28);
  ok('build is registered as a self-built model', fs.existsSync(path.join(DATA, 'jobs', start.job.id, 'model-card.json')) && fs.existsSync(path.join(DATA, 'jobs', start.job.id, 'BUILD.md')));
  ok('first-run marker is written', fs.existsSync(path.join(DATA, 'first-run.json')));

  const after = await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json();
  ok('state lists the built model', after.builtModels.some((b) => b.id === start.job.id));
  ok('first run no longer pending', after.firstRun === false);

  const evil = await fetch(`http://127.0.0.1:${PORT}/api/config`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ baseUrl: 'http://evil.example/v1' })
  });
  ok('another web origin cannot call the API', evil.status === 403 && !evil.headers.get('access-control-allow-origin'));

  const rebind = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: PORT, path: '/api/state', headers: { host: 'attacker.example' } }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject);
  });
  ok('a non-loopback Host header is refused (DNS rebinding)', rebind === 403);

  const badUrl = await fetch(`http://127.0.0.1:${PORT}/api/config`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseUrl: 'not a url' })
  });
  ok('config rejects a base URL that is not http(s)', badUrl.status === 400);

  const junk = await (await fetch(`http://127.0.0.1:${PORT}/api/config`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ builtModels: [], params: { temperature: 0.3 } })
  })).json();
  ok('config ignores unknown keys and keeps builds', junk.state.builtModels.length >= 1 && junk.state.params.temperature === 0.3);

  const j2 = await (await fetch(`http://127.0.0.1:${PORT}/api/abliterate/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ config: { model: 'cancel-me', simulate: true } })
  })).json();
  const busy = await fetch(`http://127.0.0.1:${PORT}/api/abliterate/start`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ config: { model: 'x', simulate: true } })
  });
  ok('a second job is refused while one runs', busy.status === 409);
  await fetch(`http://127.0.0.1:${PORT}/api/abliterate/job/${j2.job.id}`, { method: 'DELETE' });
  await sleep(1500);
  const j2s = await (await fetch(`http://127.0.0.1:${PORT}/api/abliterate/job/${j2.job.id}`)).json();
  ok('a cancelled job stays cancelled', j2s.status === 'cancelled');

  const missing = await fetch(`http://127.0.0.1:${PORT}/js/does-not-exist.js`);
  ok('a missing script is a 404, not index.html', missing.status === 404);

  console.log(`\n${passed} passed, 0 failed`);
} finally {
  server.kill();
  await sleep(200);
}
