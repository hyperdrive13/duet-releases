// Parity snapshot for the local-engine layer: the request each engine kind sends, the answer it parses, its status
// shape, and cancel. Written before the engine abstraction so the refactor can be shown to change nothing.
// Mock HTTP on an ephemeral port only. Run: node test/enginesparitytest.js
const http = require('http');
const S = require('path').join(__dirname, '..', 'src') + '/';
const { LocalModel } = require(S + 'local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const same = (a, b, n) => { const x = JSON.stringify(a), y = JSON.stringify(b); ok(x === y, n + (x === y ? '' : '\n  got  ' + x + '\n  want ' + y)); };

function mock({ slow = false } = {}) {
  const reqs = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d));
    req.on('end', () => {
      reqs.push({ m: req.method, u: req.url, auth: req.headers.authorization || null, ct: req.headers['content-type'] || null, b: b ? JSON.parse(b) : null });
      if (req.url === '/api/version') return res.end(JSON.stringify({ version: '0.1' }));
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'm1', size: 5, details: { family: 'q' } }] }));
      if (req.url === '/v1/models') return res.end(JSON.stringify({ data: [{ id: 'm1' }] }));
      if (req.url === '/api/chat') { res.write(JSON.stringify({ message: { content: 'Hi' } }) + '\n'); return res.end(JSON.stringify({ done: true, done_reason: 'stop', prompt_eval_count: 3, eval_count: 2 }) + '\n'); }
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'Hi' } }] }) + '\n\n');
      if (slow) { req.on('close', () => { srv.closedEarly = true; }); return; } // never finishes: for the cancel test
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{"a":' } }] } }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }) + '\n\n');
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, reqs, url: 'http://127.0.0.1:' + srv.address().port })));
}

function build(kind, url, extra = {}) {
  const settings = { localKind: kind, localUrl: url, localModel: 'm1', localParams: { temperature: 0.5 }, ...extra };
  const ps = { url, health: async () => true, ensure: async () => url, displayName: () => 'PS', installed: () => true, ours: () => false, starting: null };
  const llama = { url, manual: () => false, armed: true, ensure: async () => {}, begin() {}, end() {}, touch() {}, installed: () => true, running: () => true, models: () => [{ name: 'm1', size: 1, path: 'm1.gguf' }], modelsDir: () => 'x', version: () => null, exe: () => 'e', port: 1 };
  return new LocalModel(() => settings, { llama, ps });
}

const BASE = { messages: [{ role: 'user', content: 'hi' }], stream: true };
const OA = { ...BASE, model: 'm1', stream_options: { include_usage: true }, temperature: 0.5 };
const TOOLS = [{ name: 'f', description: 'd', parameters: { type: 'object', properties: {} } }];

(async () => {
  const wanted = {
    openai: { path: '/v1/chat/completions', body: { model: 'm1', messages: BASE.messages, stream: true, stream_options: { include_usage: true }, temperature: 0.5 } },
    polystrata: { path: '/v1/chat/completions', body: { model: 'strata', messages: BASE.messages, stream: true, stream_options: { include_usage: true }, temperature: 0.5 } },
    llamacpp: { path: '/v1/chat/completions', body: { model: 'm1', messages: BASE.messages, stream: true, stream_options: { include_usage: true }, temperature: 0.5, cache_prompt: true } },
    ollama: { path: '/api/chat', body: { model: 'm1', messages: BASE.messages, stream: true, keep_alive: '30m', options: { num_ctx: 32768, use_mlock: true, temperature: 0.5 } } },
  };
  for (const kind of Object.keys(wanted)) {
    const mk = await mock();
    const lm = build(kind, mk.url);
    const cfg = lm.cfg();
    ok(cfg.kind === kind && cfg.url === mk.url, kind + ': cfg().kind and url');
    const st = await lm.status();
    ok(st.kind === kind && st.running === true, kind + ': status() reports the kind and running');
    const got = [];
    const r = await lm.chatOnce({ messages: BASE.messages, tools: null, onDelta: (d) => got.push(d) });
    const post = mk.reqs.filter((q) => q.m === 'POST');
    same({ u: post[0].u, b: post[0].b, ct: post[0].ct, auth: post[0].auth }, { u: wanted[kind].path, b: wanted[kind].body, ct: 'application/json', auth: null }, kind + ': request url and body');
    ok(r.content === 'Hi' && got.join('') === 'Hi' && r.finish === (kind === 'ollama' ? 'stop' : 'tool_calls'), kind + ': streamed text and finish reason');
    ok(r.usage.input === 3 && r.usage.output === 2, kind + ': usage parsed');
    mk.srv.close();
  }

  // Thinking off ("quick" background jobs): each kind has its own switch.
  const think = {
    openai: (b) => b.chat_template_kwargs === undefined && b.reasoning_effort === undefined,
    polystrata: (b) => b.reasoning_effort === 'none',
    llamacpp: (b) => b.chat_template_kwargs && b.chat_template_kwargs.enable_thinking === false,
    ollama: (b) => b.think === false,
  };
  for (const kind of Object.keys(think)) {
    const mk = await mock(); const lm = build(kind, mk.url);
    await lm.chatOnce({ messages: BASE.messages, tools: null, quick: true, maxTokens: 50 });
    const b = mk.reqs.find((q) => q.m === 'POST').b;
    ok(think[kind](b), kind + ': quick request switches thinking off the kind-specific way');
    ok(kind === 'ollama' ? b.options.num_predict === 50 : b.max_tokens === 50, kind + ': maxTokens becomes ' + (kind === 'ollama' ? 'num_predict' : 'max_tokens'));
    mk.srv.close();
  }

  // Tool calls assemble from OpenAI deltas (the mock streams them in pieces).
  { const mk = await mock(); const lm = build('openai', mk.url);
    const r = await lm.chatOnce({ messages: BASE.messages, tools: TOOLS });
    same(r.toolCalls, [{ id: 'c1', name: 'f', args: { a: 1 } }], 'openai: tool-call deltas are assembled');
    same(mk.reqs.find((q) => q.m === 'POST').b.tools, [{ type: 'function', function: TOOLS[0] }], 'openai: tools are sent as functions');
    mk.srv.close(); }

  // Role profile (Matrix) is applied on top for OpenAI-style kinds only.
  { const mk = await mock(); const lm = build('llamacpp', mk.url, { llamaRequest: { head: { temperature: 0.2, top_k: 20 } } });
    await lm.chatOnce({ messages: BASE.messages, tools: null, role: 'head' });
    const b = mk.reqs.find((q) => q.m === 'POST').b;
    ok(b.temperature === 0.2 && b.top_k === 20, 'llamacpp: the Matrix request profile overrides sampling');
    mk.srv.close(); }

  // Cancel: aborting the signal drops the SSE connection and surfaces "Stopped."
  { const mk = await mock({ slow: true }); const lm = build('openai', mk.url);
    const ctl = new AbortController(); let err = null;
    const p = lm.chatOnce({ messages: BASE.messages, tools: null, signal: ctl.signal, onDelta: () => ctl.abort() }).catch((e) => { err = e; });
    await p; await new Promise((r) => setTimeout(r, 100));
    ok(err && /Stopped/.test(err.message) && err.hint === 'aborted', 'cancel: aborting the signal throws Stopped (hint aborted)');
    ok(mk.srv.closedEarly === true, 'cancel: the server sees the request connection closed');
    mk.srv.close(); mk.srv.closeAllConnections?.(); }

  // Stall watchdog applies to llamacpp only (and the helper), not the others.
  { const mk = await mock({ slow: true }); const lm = build('llamacpp', mk.url, { localStallSec: 1 });
    const t0 = Date.now(); let err = null;
    await lm.chatRequest({ ...lm.cfg() }, { messages: BASE.messages, tools: null }).catch((e) => { err = e; });
    ok(err && err.hint === 'stalled' && Date.now() - t0 < 5000 + 1000, 'llamacpp: a stalled stream (no data after the first) ends with hint "stalled"');
    mk.srv.close(); mk.srv.closeAllConnections?.(); }

  // Error mapping: an unreachable server is a LocalError that says so.
  { const lm = build('openai', 'http://127.0.0.1:9'); let err = null;
    await lm.chatOnce({ messages: BASE.messages, tools: null }).catch((e) => { err = e; });
    ok(err && /Can't reach the local model server/.test(err.message), 'an unreachable server gives the "Can\'t reach" error'); }

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
