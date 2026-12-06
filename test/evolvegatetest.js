// Self-evolution trials gated by the independent evaluator. Run: node test/evolvegatetest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Evolution } = require(S + 'evolve.js');
const { Evaluator, trialGate } = require(S + 'evaluator.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

// A stand-in model: correct answers, unless its system prompt holds a harmful rule or its temperature is too high.
function solve(prompt) {
  let m;
  if ((m = /Compute exactly: (.+)/.exec(prompt))) return `ANSWER: ${Function(`return (${m[1]})`)()}`;
  if ((m = /What is (\d+)\^(\d+) mod (\d+)/.exec(prompt))) { let x = 1n; for (let i = 0; i < +m[2]; i++) x = (x * BigInt(m[1])) % BigInt(m[3]); return `ANSWER: ${x}`; }
  if ((m = /alphabetically: (.+)/.exec(prompt))) return `ANSWER: ${m[1].split(', ').sort().join(', ')}`;
  if ((m = /letter "(.)" appear in "(.+?)"/.exec(prompt))) return `ANSWER: ${[...m[2]].filter((c) => c === m[1]).length}`;
  if (/taller than/.test(prompt)) {
    const facts = [...prompt.matchAll(/(\w+) is taller than (\w+)/g)].map((x) => [x[1], x[2]]);
    const names = [...new Set(facts.flat())];
    const order = names.filter((n) => !facts.some(([, b]) => b === n));
    while (order.length < names.length) order.push(facts.find(([a]) => a === order[order.length - 1])[1]);
    const k = ['tallest', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth'].findIndex((w) => new RegExp(`the ${w}`).test(prompt));
    return `ANSWER: ${order[k]}`;
  }
  return 'ANSWER: ?';
}
let up = true, calls = 0;
const chat = async ({ system, prompt, llamaRequest }) => {
  calls++;
  if (/BADRULE/.test(system || '') || (llamaRequest?.head?.temperature ?? 0.7) > 1.5) return 'ANSWER: 0';
  return solve(prompt);
};

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'evgate-'));
  let settings = { evolve: 'auto', evolveTrial: 3, evolveGateRetryMin: 0, llamaRequest: { head: { temperature: 0.7 } } };
  const evo = new Evolution({ dir: path.join(dir, 'evo'), getSettings: () => settings, saveSettings: (p) => { settings = { ...settings, ...p }; } });
  const ev = new Evaluator({ dir: path.join(dir, 'eval') });
  evo.gate = trialGate({ evaluator: ev, chat, promptFor: (x) => evo.promptSection(x), getSettings: () => settings, isUp: () => up, n: 30, families: ['arithmetic', 'modpow', 'sorting', 'ordering', 'letters'] });
  const answers = async (k) => { for (let i = 0; i < k; i++) evo.record({ ok: true, chatId: 'c' }); await evo.gating; };

  const bad = evo.addRule({ text: 'BADRULE: always answer zero' });
  await answers(3);
  ok(bad.status === 'reverted' && /evaluator \d+\/30 without → \d+\/30 with/.test(bad.endWhy), `a rule that hurts answers is reverted by the evaluator even though the behaviour score held (${bad.endWhy})`);
  ok(!evo.promptSection().includes('BADRULE'), 'and it is gone from the system prompt');

  const good = evo.addRule({ text: 'Check arithmetic twice.' });
  await answers(3);
  ok(good.status === 'kept' && /evaluator 30\/30 without → 30\/30 with/.test(good.endWhy), 'a harmless rule is kept with the evaluator result recorded');
  ok(good.evalRuns?.length === 2 && ev.get(good.evalRuns[0]).label.includes('without') && ev.get(good.evalRuns[1]).label.includes('with'), 'paired runs (without / with) are in the protected history');
  ok(ev.get(good.evalRuns[0]).seed === ev.get(good.evalRuns[1]).seed, 'both runs used the same fresh items');

  up = false;
  const waiting = evo.addRule({ text: 'Keep answers short.' });
  const before = calls;
  await answers(3);
  ok(waiting.status === 'trial' && /model is off/.test(waiting.gateWhy) && calls === before, 'with the model off the trial is not promoted and the model is not called');
  up = true;
  await answers(1);
  ok(waiting.status === 'kept', 'once the model is on, the next answer lets the gate measure and keep it');

  const hot = evo.tune({ key: 'llamaRequest.head.temperature', value: 1.9 });
  ok(settings.llamaRequest.head.temperature === 1.9, 'a sampling tune is applied as a trial');
  await answers(3);
  ok(hot.status === 'reverted' && settings.llamaRequest.head.temperature === 0.7, 'a sampling tune that hurts answers is reverted and the old value restored');

  const mem = evo.tune({ key: 'memoryRecallK', value: 9 });
  await answers(3);
  ok(mem.status === 'kept' && /answer tests do not reach/.test(mem.endWhy), 'a tune the answer tests cannot reach is kept on its behaviour score, and says so');

  settings.evolveEvalGate = false;
  const off = evo.addRule({ text: 'BADRULE two' });
  await answers(3);
  ok(off.status === 'kept', 'with the gate switched off, the behaviour score alone decides (old behaviour)');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
