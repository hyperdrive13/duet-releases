// The bounded Möbius cognition cycle (directive section 10). Run: node test/cognitiontest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const cog = require(S + 'cognition.js');
const { Evaluator } = require(S + 'evaluator.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  // adaptive depth, decided by code
  ok(cog.classify('hi there') === 'fast' && cog.classify('What is 2+2?') === 'fast', 'small talk and short questions: fast');
  ok(cog.classify('Write a PowerShell script that builds the Android app, signs the APK and installs it on my phone over adb, then verify it launches.') === 'deep', 'multi-step build work: deep');
  ok(cog.classify('Delete the old partitions and flash the new firmware to the board') === 'critical', 'irreversible actions (flash, delete partitions): critical');
  ok(cog.classify('Why does my engine misfire only when cold? It throws P0301 after a minute, then clears.') === 'deep', 'diagnosis with evidence: deep');

  // forward pass parsing is tolerant
  const fw = cog.parseForward('Sure.\n```json\n{"facts":["port 8080"],"unknowns":["firewall"],"goal":"serve","options":["a","b"],"plan":["start"],"prediction":"page loads","verify":["curl it"]}\n```');
  ok(fw && fw.facts[0] === 'port 8080' && fw.prediction === 'page loads', 'forward pass JSON is read from a fenced block');
  ok(cog.parseForward('no json at all') === null, 'unreadable forward pass: null (the cycle carries on without it)');
  const block = cog.forwardBlock(fw);
  ok(/Facts: port 8080/.test(block) && /Prediction: page loads/.test(block) && /Verify: curl it/.test(block), 'forward block for the turn lists facts, prediction and checks');
  const inv = cog.invertedPrompt('serve the page', 'draft text', fw, 'run_command ok');
  ok(/opposite/i.test(inv) && /contradict/i.test(inv) && /failure/i.test(inv) && /simpler/i.test(inv) && /specialist/i.test(inv) && /page loads/.test(inv) && /<final>/.test(inv), 'inverted pass: opposing assumptions, contradictions, failures, simpler path, specialists, prediction vs outcome, same output format');

  // the cycle on its own (ask only; used for measurement)
  let calls = [];
  const ask = (script) => async (system, user) => { calls.push(user.slice(0, 40)); return script(system, user, calls.length); };
  calls = [];
  let r = await cog.cycle({ ask: ask(() => 'ANSWER: 4'), prompt: 'What is 2+2?', depth: 'fast' });
  ok(r.answer === 'ANSWER: 4' && r.calls === 1 && calls.length === 1, 'fast: one call, the direct answer');
  calls = [];
  r = await cog.cycle({ ask: ask((s, u, n) => (n === 1 ? '{"facts":[],"prediction":"ANSWER: 12"}' : n === 2 ? 'ANSWER: 11' : '<self_check>11 is wrong: 3*4 is 12</self_check><final>ANSWER: 12</final>')), prompt: 'Compute exactly: 3 * 4', depth: 'deep' });
  ok(r.answer === 'ANSWER: 12' && r.calls === 3 && r.trace.map((t) => t.pass).join(',') === 'forward,draft,inverted', 'deep: forward, draft, inverted pass corrects the draft');
  calls = [];
  r = await cog.cycle({ ask: ask((s, u, n) => (n === 1 ? '{"prediction":"x"}' : n === 2 ? 'ANSWER: 7' : '<self_check>looks right</self_check><final>ANSWER: 7</final>')), prompt: 'Delete the old partitions and flash it', depth: 'critical' });
  ok(r.calls === 3 && /no progress/.test(r.stop), 'critical: a second inversion is skipped when the first changed nothing (no progress)');
  calls = [];
  r = await cog.cycle({ ask: ask((s, u, n) => (n === 1 ? '{}' : n === 2 ? 'ANSWER: 1' : n === 3 ? '<final>ANSWER: 2</final>' : '<final>ANSWER: 3</final>')), prompt: 'flash firmware and erase partitions', depth: 'critical' });
  ok(r.calls === 4 && r.answer === 'ANSWER: 3', 'critical: up to two inversions while each one still changes the answer');
  calls = [];
  r = await cog.cycle({ ask: ask((s, u, n) => (n === 1 ? '{}' : 'ANSWER: 5')), prompt: 'Compute exactly: 2 + 3', depth: 'deep', maxCalls: 2 });
  ok(r.calls === 2 && r.answer === 'ANSWER: 5' && /budget/.test(r.stop), 'the call budget is enforced: no inversion past it');
  calls = [];
  r = await cog.cycle({ ask: ask((s, u, n) => (n === 1 ? '{}' : n === 2 ? 'ANSWER: 9' : 'I think it is fine.')), prompt: 'Compute exactly: 4 + 5', depth: 'deep' });
  ok(r.answer === 'ANSWER: 9', 'an inverted pass that ignores the format keeps the draft');

  // measured against direct answers with the independent evaluator
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cog-'));
  const ev = new Evaluator({ dir });
  const solveArith = (u) => { const m = /Compute exactly: (.+)/.exec(u); return m ? Function(`return (${m[1].split('\n')[0]})`)() : 0; };
  // a model that slips on arithmetic when answering straight away, and catches it when it questions its own draft
  const model = async (system, user) => {
    if (/forward pass/i.test(system)) return '{"facts":[],"prediction":"exact integer"}';
    if (/inverted pass/i.test(system)) { const m = /Compute exactly: (.+)/.exec(user); return `<self_check>recomputed</self_check><final>ANSWER: ${m ? solveArith(user) : '?'}</final>`; }
    return `ANSWER: ${solveArith(user) + 1}`;
  };
  const m = await cog.measure({ evaluator: ev, ask: model, n: 30, families: ['arithmetic'], depth: 'deep' });
  ok(m.verdict === 'improved' && m.direct.passed === 0 && m.cycle.passed === 30, `measure: same fresh items, direct vs cycle, scored by code (${m.why})`);
  ok(m.cost.callsPerItem.direct === 1 && m.cost.callsPerItem.cycle === 3 && typeof m.cost.msPerItem.cycle === 'number', 'and the cost is reported (calls and time per item): more passes are not assumed better');
  const same = await cog.measure({ evaluator: ev, ask: async (s, u) => (/forward/i.test(s) ? '{}' : /inverted/i.test(s) ? `<final>ANSWER: ${solveArith(u)}</final>` : `ANSWER: ${solveArith(u)}`), n: 30, families: ['arithmetic'], depth: 'deep' });
  ok(same.verdict === 'same' && /costs/.test(same.advice), 'when the cycle does not help, the advice says it only costs more');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
