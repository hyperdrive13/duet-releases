// Fallback: a server the user runs (OpenAI-compatible) can't be reached, so the request goes to PolyStrata once,
// only when PolyStrata is set up and the fallback is on, never after a cancel, never for engines Duet starts.
// Mock HTTP on ephemeral ports only. Run: node test/enginefallbacktest.js
const http = require('http');
const { LocalModel } = require('../src/local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

function mock() {
  const reqs = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d));
    req.on('end', () => {
      reqs.push({ u: req.url, b: b ? JSON.parse(b) : null });
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'From PS' }, finish_reason: 'stop' }] }) + '\n\n');
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, reqs, url: 'http://127.0.0.1:' + srv.address().port })));
}
const deadUrl = () => new Promise((r) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const u = 'http://127.0.0.1:' + s.address().port; s.close(() => r(u)); }); });

function build(settings, { psUrl, psScript = 'C:/ps/terminal/run-x.bat', psReady = true, llamaUrl } = {}) {
  let ensured = 0;
  const ps = { url: psUrl, health: async () => true, ensure: async () => { ensured++; return psUrl; }, displayName: () => 'PS', installed: () => true, ready: () => psReady, script: () => psScript, ours: () => true, stop() {}, starting: null };
  const llama = { url: llamaUrl, manual: () => false, armed: true, ensure: async () => {}, begin() {}, end() {}, touch() {}, installed: () => true, running: () => false, models: () => [], modelsDir: () => 'x', version: () => null, exe: () => 'e', port: 1, stop: async () => {}, loaded: () => [] };
  const lm = new LocalModel(() => settings, { llama, ps });
  return { lm, ensured: () => ensured };
}
const msg = [{ role: 'user', content: 'hi' }];

(async () => {
  const ps = await mock();
  const dead = await deadUrl();

  // 1. fallback on
  let b = build({ localKind: 'openai', localUrl: dead, localModel: 'm1' }, { psUrl: ps.url });
  let seen = null;
  let r = await b.lm.chatOnce({ messages: msg, tools: null, onFallback: (f) => { seen = f; } });
  ok(r.content === 'From PS', 'unreachable OpenAI-compatible server: the answer comes from PolyStrata');
  ok(r.fallback && r.fallback.from === 'openai' && r.fallback.to === 'polystrata' && /Can't reach/.test(r.fallback.reason), 'the result says it fell back, from where and why');
  ok(seen && seen.to === 'polystrata', 'onFallback is told before the PolyStrata request');
  ok(b.ensured() === 1 && ps.reqs.length === 1 && ps.reqs[0].u === '/v1/chat/completions' && ps.reqs[0].b.model === 'strata', 'PolyStrata was started once and asked once, as itself');

  // 2. fallback off
  b = build({ localKind: 'openai', localUrl: dead, localModel: 'm1', localFallback: false }, { psUrl: ps.url });
  let err = null; try { await b.lm.chatOnce({ messages: msg, tools: null }); } catch (e) { err = e; }
  ok(err && err.code === 'unreachable' && /Can't reach/.test(err.message) && b.ensured() === 0, 'fallback off: the original "Can\'t reach" error, PolyStrata untouched');

  // 3. PolyStrata not set up
  b = build({ localKind: 'openai', localUrl: dead, localModel: 'm1' }, { psUrl: ps.url, psScript: null });
  err = null; try { await b.lm.chatOnce({ messages: msg, tools: null }); } catch (e) { err = e; }
  ok(err && err.code === 'unreachable' && b.ensured() === 0, 'PolyStrata not set up: no fallback, the original error');
  b = build({ localKind: 'openai', localUrl: dead, localModel: 'm1' }, { psUrl: ps.url, psReady: false });
  err = null; try { await b.lm.chatOnce({ messages: msg, tools: null }); } catch (e) { err = e; }
  ok(err && b.ensured() === 0, 'PolyStrata installed but not ready for a model: no fallback');

  // 4. cancelled
  b = build({ localKind: 'openai', localUrl: dead, localModel: 'm1' }, { psUrl: ps.url });
  const ac = new AbortController(); ac.abort();
  err = null; try { await b.lm.chatOnce({ messages: msg, tools: null, signal: ac.signal }); } catch (e) { err = e; }
  ok(err && b.ensured() === 0, 'a cancelled request never falls back');

  // 5. engines Duet starts don't fall back
  b = build({ localKind: 'llamacpp', localModel: 'm1' }, { psUrl: ps.url, llamaUrl: dead });
  err = null; try { await b.lm.chatOnce({ messages: msg, tools: null }); } catch (e) { err = e; }
  ok(err && err.code === 'unreachable' && b.ensured() === 0, 'llama.cpp (run by Duet) unreachable: its own error, no fallback');

  // 6. other errors don't fall back
  const bad = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.statusCode = 400; res.end('bad request'); }); });
  await new Promise((rr) => bad.listen(0, '127.0.0.1', rr));
  b = build({ localKind: 'openai', localUrl: 'http://127.0.0.1:' + bad.address().port, localModel: 'm1' }, { psUrl: ps.url });
  err = null; try { await b.lm.chatOnce({ messages: msg, tools: null }); } catch (e) { err = e; }
  ok(err && err.code !== 'unreachable' && b.ensured() === 0, 'a server that answers with an error is not "unreachable": no fallback');
  bad.close();

  // 7. the unreachable hint names the engine
  b = build({ localKind: 'openai', localUrl: dead, localModel: 'm1', localFallback: false }, { psUrl: ps.url });
  err = null; try { await b.lm.chatOnce({ messages: msg, tools: null }); } catch (e) { err = e; }
  ok(err && err.hint === 'Start your local server and try again.', 'OpenAI-compatible: the hint is unchanged');

  ps.srv.close();
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
