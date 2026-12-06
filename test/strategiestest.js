// Metacognition (directive section 11): learn which strategies produce measured results, choose by evidence, know
// when to stop. Run: node test/strategiestest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Strategies } = require(S + 'strategies.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strategies-'));
  let s = new Strategies({ dir });

  let c = s.choose('answer', ['direct', 'cycle'], { fallback: 'cycle' });
  ok(c.pick === 'cycle' && /not enough/.test(c.why), 'without evidence: the fallback, saying so');

  // evaluator runs on fresh (unseen) items: direct 18/30, cycle 26/30
  s.recordMany('answer', 'direct', { n: 30, ok: 18, ms: 30 * 2000, calls: 30, unseen: true });
  s.recordMany('answer', 'cycle', { n: 30, ok: 26, ms: 30 * 7000, calls: 90, unseen: true });
  const st = s.stats('answer');
  ok(st.direct.n === 30 && st.direct.ok === 18 && st.cycle.rate > st.direct.rate && st.cycle.lo < st.cycle.rate && st.cycle.hi > st.cycle.rate && st.cycle.unseen === 30, 'stats: rate with a 95% interval, cost, and how much was tested on unseen items');
  c = s.choose('answer', ['direct', 'cycle'], { fallback: 'direct' });
  ok(c.pick === 'cycle' && /better/.test(c.why), `clearly better by measurement: chosen (${c.why})`);

  // equal quality: the cheaper strategy wins
  s.recordMany('route', 'agents', { n: 40, ok: 30, ms: 40 * 60000, calls: 200 });
  s.recordMany('route', 'solo', { n: 40, ok: 29, ms: 40 * 20000, calls: 60 });
  c = s.choose('route', ['agents', 'solo'], { fallback: 'agents' });
  ok(c.pick === 'solo' && /cheaper/.test(c.why), `no measurable difference: the cheaper one (${c.why})`);

  // clearly worse is never chosen, even as the fallback
  s.recordMany('answer:code', 'cycle', { n: 30, ok: 9 });
  s.recordMany('answer:code', 'direct', { n: 30, ok: 24 });
  c = s.choose('answer:code', ['direct', 'cycle'], { fallback: 'cycle' });
  ok(c.pick === 'direct', 'a strategy measured worse is not picked even if it is the fallback');

  // single outcomes accumulate
  for (let i = 0; i < 6; i++) s.record('worker:research', 'spawn_agent', { ok: i < 1, ms: 1000 });
  const stop = s.shouldStop('worker:research', 'spawn_agent');
  ok(stop.stop && /1\/6/.test(stop.why), `a strategy that keeps failing is flagged to stop or defer (${stop.why})`);
  ok(!s.shouldStop('answer', 'cycle').stop, 'a working one is not');

  // persistence and advice text
  s = new Strategies({ dir });
  ok(s.stats('answer').cycle.ok === 26, 'kept across a restart');
  ok(/cycle/.test(s.advice('answer')) && /26\/30/.test(s.advice('answer')), 'advice in words, with the numbers');
  ok(s.domains().includes('route') && s.domains().includes('worker:research'), 'domains listed');

  // the model's tool
  const t = s.provider();
  let out = await t.run('strategy', { action: 'stats', domain: 'route' }, {});
  ok(/solo/.test(out.output) && /agents/.test(out.output), 'tool: stats');
  out = await t.run('strategy', { action: 'choose', domain: 'answer', candidates: ['direct', 'cycle'] }, {});
  ok(/cycle/.test(out.output), 'tool: choose');
  out = await t.run('strategy', { action: 'record', domain: 'flash', strategy: 'esptool', ok: true, ms: 9000 }, {});
  ok(s.stats('flash').esptool.n === 1 && s.stats('flash').esptool.by === 'model', 'tool: record (attributed to the model, so owners can tell measured from self-reported)');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
