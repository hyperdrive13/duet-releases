// Background model requests are limited so a slot stays free for interactive turns (acceptance test L).
// Run: node test/slotgatetest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const { SlotGate } = require(S + 'slotgate.js');
const { LocalModel } = require(S + 'local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const tick = () => new Promise((r) => setImmediate(r));

(async () => {
  // ---- the gate ----
  let limit = 1;
  const g = new SlotGate({ limit: () => limit });
  const r1 = await g.acquire();
  let got2 = false, got3 = false;
  const p2 = g.acquire().then((r) => { got2 = true; return r; });
  const p3 = g.acquire().then((r) => { got3 = true; return r; });
  await tick();
  ok(g.status().active === 1 && g.status().waiting === 2 && !got2, 'with a limit of one, the second request waits');
  r1();
  const r2 = await p2; await tick();
  ok(got2 && !got3, 'first come, first served');
  r1();
  ok(g.status().active === 1, 'releasing twice frees only one permit');
  r2(); (await p3)();
  ok(g.status().active === 0 && g.status().waiting === 0, 'all permits come back');

  const ctl = new AbortController();
  const hold = await g.acquire();
  const pa = g.acquire(ctl.signal).then(() => 'got', (e) => e.hint);
  ctl.abort();
  ok((await pa) === 'aborted' && g.status().waiting === 0, 'a waiting request that is stopped leaves the queue');
  hold();

  limit = 2;
  const a = await g.acquire(), b = await g.acquire();
  ok(g.status().active === 2, 'the limit is read each time (a setting change applies at once)');
  a(); b();
  limit = 0;
  const many = await Promise.all([g.acquire(), g.acquire(), g.acquire()]);
  ok(g.status().active === 3, 'zero means no limit');
  many.forEach((r) => r());

  // ---- LocalModel: background requests take a permit, interactive ones never wait ----
  const settings = { backgroundModelSlots: 1 };
  const m = new LocalModel(() => settings, {});
  let live = 0, peak = 0;
  const gates = [];
  m.chatOnceRaw = async (opts) => {
    live++; peak = Math.max(peak, live);
    await new Promise((r) => gates.push(r));
    live--;
    return { content: opts.role || (opts.quick ? 'quick' : 'head') };
  };
  const bg1 = m.chatOnce({ messages: [], role: 'background' });
  const bg2 = m.chatOnce({ messages: [], role: 'background' });
  const qk = m.chatOnce({ messages: [], quick: true });
  await tick();
  ok(live === 1 && gates.length === 1, 'only one background request reaches the engine at a time');
  const head = m.chatOnce({ messages: [], role: 'head' });
  await tick();
  ok(live === 2 && gates.length === 2, 'an interactive request starts at once beside it');
  gates[1](); ok((await head).content === 'head', 'and finishes');
  gates[0](); await bg1; await tick();
  ok(live === 1 && gates.length === 3, 'when a background request finishes the next one starts');
  gates[2](); await bg2; await tick();
  gates[3](); await qk;
  ok(peak <= 2 && live === 0, 'quick background jobs (chat titles) are limited too');

  const failing = new LocalModel(() => settings, {});
  failing.chatOnceRaw = async () => { throw Object.assign(new Error('boom'), {}); };
  try { await failing.chatOnce({ messages: [], role: 'background' }); } catch { /* expected */ }
  failing.chatOnceRaw = async () => ({ content: 'ok' });
  ok((await failing.chatOnce({ messages: [], role: 'background' })).content === 'ok', 'a failed background request gives its permit back');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
