// The local model router (src/router.js), with stub models (no engine needed). The live run is
// docs/directive/gate-b/gate-b.js against the real helper and main model.
const { Router, jsonValidator } = require('../src/router.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const sleep = (ms, signal) => new Promise((res, rej) => { const t = setTimeout(res, ms); signal?.addEventListener('abort', () => { clearTimeout(t); rej(new Error('aborted')); }, { once: true }); });
const model = (reply, ms = 0) => ({ calls: 0, usable: () => true, fits: () => true, async ask(messages, { signal } = {}) { this.calls++; await sleep(ms, signal); return typeof reply === 'function' ? reply(messages) : reply; } });
const msg = (t) => [{ role: 'user', content: t }];

(async () => {
  // ---- routing decisions, with reasons ----
  let r = new Router({ helper: model('x'), main: model('y') });
  ok(r.route({ kind: 'classify', messages: msg('a') }).model === 'helper', 'light work goes to the helper');
  let d = r.route({ kind: 'code', messages: msg('a') });
  ok(d.model === 'main' && /complex/.test(d.reasons[0]), 'code goes to the main model, with the reason');
  ok(/tools/.test(r.route({ kind: 'classify', tools: [{}], messages: msg('a') }).reasons.join()), 'needing tools means the main model');
  ok(r.route({ kind: 'summarize', risk: 'high', messages: msg('a') }).model === 'main', 'high risk means the main model');
  r = new Router({ helper: { ...model('x'), usable: () => false }, main: model('y') });
  ok(/not running/.test(r.route({ kind: 'classify', messages: msg('a') }).reasons.join()), 'helper off: main model');
  r = new Router({ helper: { ...model('x'), fits: () => false }, main: model('y') });
  ok(/too long/.test(r.route({ kind: 'classify', messages: msg('a') }).reasons.join()), 'too long for the helper: main model');

  // ---- escalation ----
  const v = jsonValidator((j) => (['a', 'b'].includes(j.label) ? null : `unknown label ${j.label}`));
  let helper = model('{"label":"a","confidence":0.9}'), main = model('{"label":"b","confidence":0.95}');
  r = new Router({ helper, main });
  let out = await r.run({ kind: 'classify', messages: msg('x'), validate: v });
  ok(out.ok && out.via === 'helper' && !out.escalated && main.calls === 0, 'a valid helper answer is used, the main model is not asked');
  helper = model('{"label":"zz"}'); main = model('{"label":"b","confidence":0.95}');
  r = new Router({ helper, main });
  out = await r.run({ kind: 'classify', messages: msg('x'), validate: v });
  ok(out.ok && out.via === 'main' && /unknown label/.test(out.escalated.reason), 'an invalid helper answer escalates, with the reason');
  out = await new Router({ helper: model('{"label":"a","confidence":0.4}'), main: model('{"label":"a","confidence":0.9}') }).run({ kind: 'classify', messages: msg('x'), validate: v });
  ok(out.via === 'main' && /confidence 0.4/.test(out.escalated.reason), 'low confidence escalates');
  out = await new Router({ helper: model('UNSURE: could be either'), main: model('fine') }).run({ kind: 'summarize', messages: msg('x') });
  ok(out.via === 'main' && /unsure/.test(out.escalated.reason), 'UNSURE escalates');
  out = await new Router({ helper: { ...model(''), ask: async () => { throw new Error('helper crashed'); } }, main: model('fine') }).run({ kind: 'summarize', messages: msg('x') });
  ok(out.ok && out.via === 'main' && /crashed/.test(out.escalated.reason), 'a helper error escalates');

  // ---- learning from outcomes ----
  r = new Router({ helper: model('{"label":"zz"}'), main: model('{"label":"a","confidence":1}'), minSamples: 3 });
  for (let i = 0; i < 3; i++) await r.run({ kind: 'classify', messages: msg('x'), validate: v });
  d = r.route({ kind: 'classify', messages: msg('x') });
  ok(d.model === 'main' && /succeeded on 0%/.test(d.reasons.join()), 'after repeated helper failures on a kind, it goes straight to the main model');

  // ---- cancellation ----
  main = model('late', 5000);
  r = new Router({ helper: model('x'), main });
  let ac = new AbortController();
  let t0 = Date.now();
  setTimeout(() => ac.abort(), 50);
  out = await r.run({ kind: 'code', messages: msg('x') }, { signal: ac.signal });
  ok(out.cancelled && Date.now() - t0 < 1000 && r.running === 0, 'stopping a main-model task ends it at once and frees its slot');
  helper = model('slow', 5000); main = model('should not run');
  r = new Router({ helper, main });
  ac = new AbortController(); setTimeout(() => ac.abort(), 50);
  out = await r.run({ kind: 'classify', messages: msg('x') }, { signal: ac.signal });
  ok(out.cancelled && main.calls === 0, 'stopping a helper task does not escalate it');

  // ---- bounded queue and backpressure ----
  main = model('ok', 200);
  r = new Router({ helper: model('x'), main, mainLimit: 1, queueLimit: 2 });
  const five = await Promise.all([1, 2, 3, 4, 5].map(() => r.run({ kind: 'code', messages: msg('x') })));
  ok(five.filter((x) => x.ok).length === 3 && five.filter((x) => x.refused).length === 2, 'one runs, two wait, the rest are refused at once');
  ok(five.filter((x) => x.refused).every((x) => x.ms < 50), 'refusals are immediate (no waiting in line)');
  ac = new AbortController();
  main = model('ok', 300);
  r = new Router({ helper: model('x'), main, mainLimit: 1, queueLimit: 3 });
  const first = r.run({ kind: 'code', messages: msg('x') });
  const queued = r.run({ kind: 'code', messages: msg('x') }, { signal: ac.signal });
  ac.abort();
  ok((await queued).cancelled && r.waiting.length === 0 && (await first).ok, 'a waiting task can be stopped and leaves the line');

  // ---- resource admission for background work ----
  r = new Router({ helper: model('x'), main: model('y'), admit: async () => ({ ok: false, reason: 'GPU at 86 C' }) });
  out = await r.run({ kind: 'summarize', background: true, messages: msg('x') });
  ok(out.deferred && /86/.test(out.error), 'background work the resource budget refuses is deferred, with the reason');
  out = await r.run({ kind: 'summarize', messages: msg('x') });
  ok(out.ok, 'interactive work is not held by the background budget');

  ok(r.status().decisions.length >= 2 && r.status().decisions.every((x) => x.reasons.length), 'every decision is recorded with its reasons');
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
