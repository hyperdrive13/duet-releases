// Daily evaluator runs and the check after an installed self-update. Run: node test/evalschedtest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Evaluator, dailyDue, afterUpdate } = require(S + 'evaluator.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

function solve(prompt) {
  let m;
  if ((m = /Compute exactly: (.+)/.exec(prompt))) return `ANSWER: ${Function(`return (${m[1]})`)()}`;
  if ((m = /What is (\d+)\^(\d+) mod (\d+)/.exec(prompt))) { let x = 1n; for (let i = 0; i < +m[2]; i++) x = (x * BigInt(m[1])) % BigInt(m[3]); return `ANSWER: ${x}`; }
  if ((m = /alphabetically: (.+)/.exec(prompt))) return `ANSWER: ${m[1].split(', ').sort().join(', ')}`;
  if ((m = /letter "(.)" appear in "(.+?)"/.exec(prompt))) return `ANSWER: ${[...m[2]].filter((c) => c === m[1]).length}`;
  return 'ANSWER: ?';
}
const FAM = ['arithmetic', 'modpow', 'sorting', 'letters'];

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evsched-'));
  const ev = new Evaluator({ dir });
  ok(dailyDue(ev), 'with no runs yet, a daily run is due');
  const good = async (p) => solve(p);
  const base = await ev.run({ ask: good, n: 32, families: FAM, label: 'daily' });
  ok(!dailyDue(ev), 'right after a run, it is not');
  ok(dailyDue(ev, { now: Date.now() + 25 * 3600e3 }), 'a day later it is again');

  const up = async () => true, down = async () => false;
  const marker = { commit: 'abc123', baselineId: base.id };
  ok((await afterUpdate({ evaluator: ev, marker: null })).action === 'none', 'no marker: nothing to check');
  ok((await afterUpdate({ evaluator: ev, marker, result: { commit: 'old', ok: true }, ask: good, isUp: up })).action === 'wait', 'the updater has not reported this commit yet: wait');
  ok((await afterUpdate({ evaluator: ev, marker, result: { commit: 'abc123', ok: false, rolledBack: true }, ask: good, isUp: up })).action === 'clear', 'the update did not install: clear, nothing to measure');
  let calls = 0;
  ok((await afterUpdate({ evaluator: ev, marker, result: { commit: 'abc123', ok: true }, ask: async (p) => { calls++; return solve(p); }, isUp: down })).action === 'wait' && calls === 0, 'model off or Duet busy: wait, the model is not called');
  let r = await afterUpdate({ evaluator: ev, marker, result: { commit: 'abc123', ok: true }, ask: good, isUp: up, n: 32, families: FAM });
  ok(r.action === 'keep' && r.run.level === base.level && /after update abc123/.test(r.run.label), `no regression: keep (${r.why})`);
  r = await afterUpdate({ evaluator: ev, marker, result: { commit: 'abc123', ok: true }, ask: async () => 'ANSWER: 0', isUp: up, n: 32, families: FAM });
  ok(r.action === 'rollback' && /regressed/.test(r.why), `a regression after the update: roll back (${r.why})`);
  r = await afterUpdate({ evaluator: ev, marker: { commit: 'abc123', baselineId: null }, result: { commit: 'abc123', ok: true }, ask: good, isUp: up, n: 32, families: FAM });
  ok(r.action === 'keep' && /no baseline/.test(r.why), 'no baseline from before the update: keep, and this run becomes the baseline');
  // the check after an update uses the baseline's test families, so a version that added families compares like with like
  r = await afterUpdate({ evaluator: ev, marker, result: { commit: 'abc123', ok: true }, ask: good, isUp: up, n: 32 });
  ok(JSON.stringify(r.run.families.slice().sort()) === JSON.stringify(FAM.slice().sort()) && r.action === 'keep', 'after an update it is measured on the same families as its baseline');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
