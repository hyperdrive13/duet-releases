// Health check of the chosen engine (Models → Connection → Test connection) and the wiring that shows it.
// Mock HTTP on ephemeral ports only. Run: node test/enginehealthtest.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const { LocalModel } = require('../src/local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const src = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', f), 'utf8');

function build(settings, { psUp = false, psUrl = '', psScript = 'run-x.bat', llamaUrl = '', llamaRunning = false } = {}) {
  const calls = [];
  const ps = { url: psUrl, health: async () => psUp, ensure: async () => { calls.push('ps.ensure'); }, installed: () => true, ready: () => true, script: () => psScript, starting: null, displayName: () => 'PS' };
  const llama = { url: llamaUrl, running: () => llamaRunning, manual: () => false, ensure: async () => { calls.push('llama.ensure'); } };
  return { lm: new LocalModel(() => settings, { llama, ps }), calls };
}

(async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }] }));
    if (req.url === '/health') return res.end('{"status":"ok"}');
    res.statusCode = 404; res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const up = 'http://127.0.0.1:' + srv.address().port;
  const dead = await new Promise((r) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const u = 'http://127.0.0.1:' + s.address().port; s.close(() => r(u)); }); });

  let b = build({ localKind: 'openai', localUrl: up, localModel: 'a' });
  let h = await b.lm.engineHealth();
  ok(h.ok && h.kind === 'openai' && h.url === up && h.models.length === 2 && !h.managed, 'OpenAI-compatible server answering: ok, its URL and models');

  b = build({ localKind: 'openai', localUrl: dead, localModel: 'a' });
  h = await b.lm.engineHealth();
  ok(!h.ok && /Nothing is answering/.test(h.error) && h.fallback === 'polystrata', 'not answering: why, and that PolyStrata would answer instead');
  b = build({ localKind: 'openai', localUrl: dead, localModel: 'a', localFallback: false });
  ok((await b.lm.engineHealth()).fallback === null, 'fallback off: none shown');

  b = build({ localKind: 'polystrata' }, { psUp: true, psUrl: up });
  h = await b.lm.engineHealth();
  ok(h.ok && h.kind === 'polystrata' && h.managed && h.fallback === null && h.url === up, 'PolyStrata running: ok');
  b = build({ localKind: 'polystrata' }, { psUp: false });
  h = await b.lm.engineHealth();
  ok(!h.ok && /not running/.test(h.error) && b.calls.length === 0, 'PolyStrata not running: says so and does not start it');

  b = build({ localKind: 'llamacpp', localModel: 'm.gguf' }, { llamaUrl: up, llamaRunning: true });
  ok((await b.lm.engineHealth()).ok, 'llama.cpp running: probed on /health');
  b = build({ localKind: 'llamacpp', localModel: 'm.gguf' });
  h = await b.lm.engineHealth();
  ok(!h.ok && b.calls.length === 0, 'llama.cpp not running: not ok, nothing started');
  srv.close();

  // wiring
  ok(/ipcMain\.handle\('local:health', \(\) => local\.engineHealth\(\)\)/.test(src('main.js')), 'main: local:health IPC');
  ok(/health: \(\) => ipcRenderer\.invoke\('local:health'\)/.test(src('preload.js')) && /presets: \(\) => ipcRenderer\.invoke\('local:presets'\)/.test(src('preload.js')), 'preload: local.health and local.presets');
  const html = src('renderer/index.html');
  ok(['testConn', 'localFallback', 'localPreset'].every((id) => html.includes('id="' + id + '"')), 'Models → Connection has Test connection, the fallback switch and presets');
  ok(/localFallback: true/.test(src('store.js')), 'fallback is on by default');

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
