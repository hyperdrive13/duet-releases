// The CPU helper model: starts and stops with the main model, takes background work without tools, steps aside
// for interactive answers, falls back to the main model, and never measures in place of it (evaluator pinMain).
// Run: node test/helpertest.js        (DUET_HELPER_LIVE=http://127.0.0.1:8091 also sends one real request)
const S = require('path').join(__dirname, '..', 'src') + '/';
const { Helper } = require(S + 'helper.js');
const { LocalModel } = require(S + 'local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function fakeProc() { const p = { pid: 0, exitCode: null, killed: false, kill() { this.killed = true; this.exitCode = 1; } }; return p; }

(async () => {
  const settings = { helperEnabled: true, helperModel: 'small.gguf', helperThreads: 4, helperYieldSec: 5 };
  const llama = { resolve: (n) => (n === 'small.gguf' ? { path: 'C:/m/small.gguf' } : null), exe: () => 'llama-server' };
  let spawned = [], healthy = true;
  const mk = (over = {}) => new Helper({
    llama, getSettings: () => settings, logFile: require('os').tmpdir() + '/duet-helpertest.log',
    spawnFn: (exe, args) => { const p = fakeProc(); spawned.push({ exe, args, p }); return p; },
    fetchFn: async () => ({ ok: healthy }), portFn: async (p) => p, ...over,
  });

  // ---- start / stop ----
  const h = mk();
  ok(!h.usable(), 'off until started');
  ok((await h.start()) === true && h.usable(), 'starts and becomes usable once healthy');
  const a = spawned[0].args;
  ok(a.includes('--device') && a[a.indexOf('-ngl') + 1] === '0' && a[a.indexOf('-t') + 1] === '4' && a.includes('--prio'), 'runs on the processor only, with the set threads and low priority');
  ok((await h.start()) === true && spawned.length === 1, 'starting again reuses the running helper');
  h.stop();
  ok(!h.usable(), 'stopped with the main model');
  settings.helperModel = 'missing.gguf';
  ok((await mk().start()) === false, 'a model that is not downloaded leaves it off (no error thrown)');
  settings.helperModel = 'small.gguf';
  settings.helperEnabled = false;
  ok((await mk().start()) === false && spawned.length === 1, 'switched off in the Matrix: never starts');
  settings.helperEnabled = true;

  // ---- yields to interactive answers ----
  let busy = 1;
  const y = mk({ busy: () => busy });
  await y.start();
  let ran = false;
  const pr = y.run(async (c) => { ran = true; return c.kind; });
  await tick(300);
  ok(!ran, 'waits while an interactive answer is being generated');
  busy = 0;
  ok((await pr) === 'helper' && ran, 'then runs with the helper config');

  // ---- three failures in a row take it out of use ----
  const f = mk();
  await f.start();
  for (let i = 0; i < 3; i++) { try { await f.run(async () => { throw new Error('500'); }); } catch { /* expected */ } }
  ok(!f.usable(), 'three failures in a row stop it');

  // ---- LocalModel routing ----
  const routed = [];
  const m = new LocalModel(() => ({ backgroundModelSlots: 1 }), {});
  const hp = mk(); await hp.start(); m.helper = hp;
  m.chatRequest = async (c) => { routed.push(c.kind); return { content: c.kind, toolCalls: [], usage: {} }; };
  m.chatOnceRaw = async () => { routed.push('main'); return { content: 'main', toolCalls: [], usage: {} }; };
  ok((await m.chatOnce({ messages: [], role: 'background' })).via === 'helper', 'background work goes to the helper');
  ok((await m.chatOnce({ messages: [], quick: true })).content === 'helper', 'quick jobs (chat titles) too');
  ok((await m.chatOnce({ messages: [], role: 'background', pinMain: true })).content === 'main', 'the evaluator (pinMain) always measures the main model');
  ok((await m.chatOnce({ messages: [], role: 'background', tools: [{ name: 'x' }] })).content === 'main', 'background work with tools stays on the main model');
  ok((await m.chatOnce({ messages: [], role: 'head' })).content === 'main', 'interactive answers stay on the main model');
  m.chatRequest = async () => { throw new Error('context exceeded (400)'); };
  ok((await m.chatOnce({ messages: [], role: 'background' })).content === 'main', 'a helper failure falls back to the main model');
  m.chatRequest = async (c, o) => { o.onDelta?.('par'); throw new Error('dropped'); };
  let threw = false;
  try { await m.chatOnce({ messages: [], role: 'background', onDelta: () => {} }); } catch { threw = true; }
  ok(threw, 'but not after text was already shown (no repeated text)');

  // ---- interactive answers make the helper wait (fgInflight) ----
  const m2 = new LocalModel(() => ({}), {});
  let release;
  m2.chatOnceRaw = () => new Promise((r) => { release = r; });
  const head = m2.chatOnce({ messages: [], role: 'head' });
  await tick();
  ok(m2.fgInflight === 1, 'an interactive answer is counted while it runs');
  release({ content: 'x' }); await head;
  ok(m2.fgInflight === 0, 'and uncounted after');

  // ---- live: one real request through the real request builder ----
  if (process.env.DUET_HELPER_LIVE) {
    const live = new LocalModel(() => ({}), {});
    const r = await live.chatRequest({ kind: 'helper', url: process.env.DUET_HELPER_LIVE, model: 'helper', think: false, params: {}, stop: [] },
      { messages: [{ role: 'user', content: 'Reply with exactly the word: pong' }], quick: true, maxTokens: 32 });
    ok(/pong/i.test(r.content) && !/<think>/.test(r.content), `live helper answers directly (${JSON.stringify(r.content.slice(0, 40))})`);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
