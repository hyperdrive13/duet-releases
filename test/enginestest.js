// Engine registry: kinds, presets, health probe and fallback choice. Mock HTTP on an ephemeral port only.
// Run: node test/enginestest.js
const http = require('http');
const engines = require('../src/engines');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  ok(['polystrata', 'llamacpp', 'strata', 'ollama', 'openai'].every((k) => engines.has(k)), 'every localKind Duet knows is registered');
  ok(engines.get('nope').id === 'ollama', 'an unknown kind reads as Ollama (as cfg() always did)');
  ok(engines.get('polystrata').managed && engines.get('llamacpp').managed && engines.get('strata').managed, 'PolyStrata, llama.cpp and Strata are started by Duet');
  ok(!engines.get('ollama').managed && !engines.get('openai').managed, 'Ollama and OpenAI-compatible servers are the user\'s');
  ok(engines.get('ollama').wire === 'ollama' && engines.list().filter((e) => e.wire === 'ollama').length === 1, 'only Ollama speaks /api/chat');
  ok(engines.get('llamacpp').stall && !engines.get('openai').stall, 'the stall watchdog is llama.cpp\'s');
  ok(engines.userUrl('ollama', {}) === 'http://127.0.0.1:11434' && engines.userUrl('openai', {}) === 'http://127.0.0.1:1234', 'default addresses unchanged');
  ok(engines.userUrl('openai', { localUrl: ' http://h:9/// ' }) === 'http://h:9', 'the URL setting wins, trimmed');
  const lm = engines.PRESETS.find((p) => p.id === 'lmstudio');
  ok(lm && lm.kind === 'openai' && lm.url === 'http://127.0.0.1:1234', 'LM Studio preset is an OpenAI-compatible server on 1234');
  ok(engines.PRESETS.every((p) => p.kind === 'openai' && !/:8080\b|:819[0-5]\b/.test(p.url)), 'presets never point at 8080 or the reserved 8190-8195');

  // health probe
  const srv = http.createServer((req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.9' }));
    if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'qwen' }] }));
    if (req.url === '/slow/v1/models') return; // never answers
    res.statusCode = 404; res.end('no');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + srv.address().port;
  let p = await engines.probe('ollama', base);
  ok(p.ok && p.version === '0.9' && p.kind === 'ollama' && typeof p.ms === 'number', 'Ollama up: ok with its version');
  p = await engines.probe('openai', base + '/');
  ok(p.ok && p.models[0] === 'qwen' && p.url === base, 'OpenAI-compatible up: ok with its models');
  p = await engines.probe('polystrata', base);
  ok(!p.ok && p.status === 404 && /404/.test(p.error), 'a server answering an error is not healthy');
  p = await engines.probe('openai', base + '/slow', { timeoutMs: 200 });
  ok(!p.ok && /200 ms/.test(p.error), 'a hung server times out');
  srv.close();
  const dead = await new Promise((r) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const u = 'http://127.0.0.1:' + s.address().port; s.close(() => r(u)); }); });
  p = await engines.probe('openai', dead);
  ok(!p.ok && /Nothing is answering/.test(p.error), 'nothing listening: not ok, never throws');
  ok(!(await engines.probe('openai', '')).ok && !(await engines.probe('openai', 'ftp://x')).ok, 'no address or a bad scheme is not ok');

  // fallback choice
  ok(engines.fallbackFor('openai', { polystrataReady: true }) === 'polystrata', 'an unreachable server the user runs falls back to PolyStrata');
  ok(engines.fallbackFor('ollama', { polystrataReady: true }) === 'polystrata', '... Ollama too');
  ok(engines.fallbackFor('openai', { polystrataReady: false }) === null, 'no fallback when PolyStrata is not set up');
  ok(engines.fallbackFor('openai', { enabled: false, polystrataReady: true }) === null, 'no fallback when it is turned off');
  ok(['polystrata', 'llamacpp', 'strata'].every((k) => engines.fallbackFor(k, { polystrataReady: true }) === null), 'engines Duet starts never fall back (their own errors explain)');

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
