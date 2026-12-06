// Experiments, release stages and promotion gates (directive section 18). Run: node test/experimentstest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Experiments, STAGES } = require(S + 'experiments.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re ? re.test(e.message) : true; } };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'experiments-'));
  const notes = [];
  const isOwner = (by) => by === 'creator-a' || by === 'creator-b';
  let ex = new Experiments({ dir, isOwner, remember: (m) => notes.push(m) });
  const spec = { problem: 'Recall misses paraphrases', memory: ['recall-notes'], hypothesis: 'Adding stemming raises recall hits', method: 'Stem query and memory words before BM25', budget: { minutes: 60, runs: 40 }, expected: 'hit rate from 80% to 97%', termination: 'stop after 40 runs or 60 minutes', recovery: 'turn the flag off', flag: 'recall-stemming', reversible: true, preauthorized: true, by: 'creator-a' };

  // ---- record ----
  ok(throws(() => ex.create({ problem: 'x', by: 'model' }), /hypothesis|method|expected|termination|recovery/), 'an experiment needs problem, hypothesis, method, expected outcome, termination and recovery');
  const e = ex.create(spec);
  ok(e.id && e.stage === 'experimental' && e.state === 'open' && e.memory[0] === 'recall-notes' && e.budget.runs === 40, 'create records the experiment at the experimental stage');
  ok(STAGES.join() === 'experimental,beta,stable', 'stages: experimental, beta, stable');
  ok(ex.create({ ...spec, flag: 'by-model', by: 'model' }).preauthorized === false, 'the model cannot preauthorize its own experiment');
  ok(throws(() => ex.create({ ...spec }), /flag/i), 'one experiment per feature flag at a time');

  ex.step(e.id, 'design', { ok: true, note: 'stemmer chosen', by: 'model' });
  ex.step(e.id, 'build', { ok: true, note: 'sandbox build ok', by: 'model' });
  ok(ex.get(e.id).steps.length === 2 && ex.get(e.id).steps[1].step === 'build', 'pipeline steps are recorded in order');
  ok(throws(() => ex.step(e.id, 'deploy', { ok: true, by: 'model' }), /authoriz|stage/), 'deploying is not a step the model records (it is promotion)');
  ok(throws(() => ex.step(e.id, 'nonsense', { ok: true })), 'only known pipeline steps');

  // ---- measured runs ----
  for (let i = 0; i < 20; i++) ex.result(e.id, { ok: true, by: 'sandbox', note: `run ${i}` });
  let g = ex.canPromote(e.id, 'beta', { by: 'duet' });
  ok(!g.ok && /30/.test(g.why), 'promotion needs at least 30 measured runs');
  for (let i = 0; i < 10; i++) ex.result(e.id, { ok: true, by: 'sandbox' });
  ex.result(e.id, { ok: true, by: 'model', note: 'I think it worked' });
  ok(ex.stats(e.id).n === 30 && ex.stats(e.id).selfReported === 1, 'self-reported results are kept apart from measured ones');
  g = ex.canPromote(e.id, 'beta', { by: 'duet' });
  ok(!g.ok && /security|integrity|critical/.test(g.why), 'promotion needs every mandatory check');
  ex.check(e.id, 'security', { pass: true, by: 'sandbox', detail: 'no new permissions' });
  ex.check(e.id, 'integrity', { pass: true, by: 'sandbox' });
  ok(throws(() => ex.check(e.id, 'critical', { pass: true, by: 'model' }), /measured|model/), 'the model cannot mark a mandatory check passed itself');
  ex.check(e.id, 'critical', { pass: true, by: 'sandbox' });
  g = ex.canPromote(e.id, 'beta', { by: 'duet' });
  ok(!g.ok && /evaluat/.test(g.why), 'promotion needs an independent evaluation');
  ok(throws(() => ex.evaluate(e.id, { pass: true, by: 'model' }), /evaluator|owner/), 'only the evaluator or an owner records the evaluation');
  ex.evaluate(e.id, { pass: true, by: 'evaluator', detail: 'paired 30 items, no regression' });
  g = ex.canPromote(e.id, 'beta', { by: 'duet' });
  ok(g.ok, 'all gates passed: preauthorized and reversible, so it promotes to beta automatically');
  ex.promote(e.id, 'beta', { by: 'duet' });
  ok(ex.get(e.id).stage === 'beta', 'promoted to beta');
  ok(throws(() => ex.promote(e.id, 'experimental', { by: 'duet' }), /rollback/), 'going back is a rollback, not a promotion');

  // ---- threshold ----
  const e2 = ex.create({ ...spec, flag: 'cheap-plan', preauthorized: true });
  for (let i = 0; i < 30; i++) ex.result(e2.id, { ok: i !== 3, by: 'sandbox' }); // 29/30 = 96.7%
  for (const k of ['security', 'integrity', 'critical']) ex.check(e2.id, k, { pass: true, by: 'sandbox' });
  ex.evaluate(e2.id, { pass: true, by: 'evaluator' });
  g = ex.canPromote(e2.id, 'beta', { by: 'duet' });
  ok(!g.ok && /97/.test(g.why), 'below the 97% success threshold it is refused (29 of 30)');
  ok(new Experiments({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ex-')), isOwner, threshold: 0.95 }).threshold === 0.95, 'the threshold is configurable');
  ex.check(e2.id, 'security', { pass: false, by: 'sandbox', detail: 'opens a port' });
  for (let i = 0; i < 70; i++) ex.result(e2.id, { ok: true, by: 'sandbox' }); // 99/100
  g = ex.canPromote(e2.id, 'beta', { by: 'duet' });
  ok(!g.ok && /security/.test(g.why), 'a failed security check refuses promotion whatever the success rate');

  // ---- authorization ----
  const e3 = ex.create({ ...spec, flag: 'new-planner', preauthorized: false });
  for (let i = 0; i < 30; i++) ex.result(e3.id, { ok: true, by: 'sandbox' });
  for (const k of ['security', 'integrity', 'critical']) ex.check(e3.id, k, { pass: true, by: 'sandbox' });
  ex.evaluate(e3.id, { pass: true, by: 'evaluator' });
  g = ex.canPromote(e3.id, 'beta', { by: 'duet' });
  ok(!g.ok && /owner/.test(g.why), 'not preauthorized: an owner must authorize');
  ok(ex.canPromote(e3.id, 'beta', { by: 'creator-b' }).ok, 'an owner can authorize it');
  ok((() => { try { ex.preauthorize(e3.id, { by: 'model' }); return false; } catch { return true; } })(), 'only an owner can preauthorize');
  const e3b = ex.create({ ...spec, flag: 'later-auth', by: 'model' });
  ex.preauthorize(e3b.id, { by: 'creator-a' });
  ok(ex.get(e3b.id).preauthorized && ex.get(e3b.id).preauthorizedBy === 'creator-a', 'an owner can preauthorize a model experiment so it may promote by itself once the gates pass');
  const e4 = ex.create({ ...spec, flag: 'gov-change', preauthorized: true, impact: 'high' });
  for (let i = 0; i < 30; i++) ex.result(e4.id, { ok: true, by: 'sandbox' });
  for (const k of ['security', 'integrity', 'critical']) ex.check(e4.id, k, { pass: true, by: 'sandbox' });
  ex.evaluate(e4.id, { pass: true, by: 'evaluator' });
  ok(!ex.canPromote(e4.id, 'beta', { by: 'duet' }).ok, 'high-impact changes need an owner even when preauthorized');
  const e5 = ex.create({ ...spec, flag: 'irreversible', preauthorized: true, reversible: false });
  for (let i = 0; i < 30; i++) ex.result(e5.id, { ok: true, by: 'sandbox' });
  for (const k of ['security', 'integrity', 'critical']) ex.check(e5.id, k, { pass: true, by: 'sandbox' });
  ex.evaluate(e5.id, { pass: true, by: 'evaluator' });
  ok(/owner/.test(ex.canPromote(e5.id, 'beta', { by: 'duet' }).why), 'irreversible changes need an owner');

  // ---- stable needs a verified backup and rollback ----
  g = ex.canPromote(e.id, 'stable', { by: 'duet' });
  ok(!g.ok && /backup/.test(g.why), 'stable needs a verified backup');
  ex.setBackup(e.id, { ref: 'backup-2026-12-06.zip', verified: false });
  ok(/backup/.test(ex.canPromote(e.id, 'stable', { by: 'duet' }).why), 'an unverified backup does not count');
  ex.setBackup(e.id, { ref: 'backup-2026-12-06.zip', verified: true });
  ok(ex.canPromote(e.id, 'stable', { by: 'duet' }).ok, 'with a verified backup and a recovery plan it can go stable');
  ex.promote(e.id, 'stable', { by: 'duet' });

  // ---- flags by channel ----
  ok(ex.flag('recall-stemming', 'stable').enabled && ex.flag('recall-stemming', 'stable').stage === 'stable', 'a stable feature is on in every channel');
  ok(ex.flag('new-planner', 'stable').enabled === false && ex.flag('new-planner', 'experimental').enabled === true, 'an experimental feature is on only in the experimental channel');
  ex.promote(e3.id, 'beta', { by: 'creator-b' });
  ok(ex.flag('new-planner', 'beta').enabled && !ex.flag('new-planner', 'stable').enabled, 'a beta feature is on in beta and experimental channels');
  ok(ex.flag('unknown', 'stable').enabled === false, 'an unknown flag is off');

  // ---- rollback and negative results ----
  ex.rollback(e3.id, { by: 'duet', why: 'latency doubled in monitoring' });
  ok(ex.get(e3.id).stage === 'experimental' && ex.get(e3.id).rollbacks[0].why.includes('latency'), 'rollback returns it to the previous stage with a reason');
  ex.conclude(e2.id, { outcome: 'negative', lesson: 'the cheap planner fails one run in thirty', by: 'model' });
  ok(ex.get(e2.id).state === 'concluded' && ex.get(e2.id).outcome === 'negative' && ex.list({ outcome: 'negative' }).length === 1, 'negative results are kept');
  ok(notes.some((n) => /cheap planner/.test(n.body) && /negative/.test(n.body)), 'a concluded experiment leaves a memory note');
  ok(!ex.flag('cheap-plan', 'experimental').enabled, 'a concluded negative experiment turns its flag off');
  ok(ex.create({ ...spec, flag: 'cheap-plan' }).id, 'and frees the flag for a new experiment');

  // ---- restart ----
  ex = new Experiments({ dir, isOwner });
  ok(ex.get(e.id).stage === 'stable' && ex.stats(e.id).n === 30 && ex.get(e2.id).outcome === 'negative', 'everything survives a restart');

  // ---- the model's tool ----
  const runs = [];
  const sandbox = { run: async ({ command }) => { runs.push(command); return { output: 'ok', exitCode: runs.length === 2 ? 1 : 0, sandboxed: true }; } };
  ex = new Experiments({ dir, isOwner, sandbox });
  const p = ex.provider();
  ok(p.defs('head').some((d) => d.name === 'experiment') && !p.defs('sub').length, 'experiment is a head-model tool');
  const c = await p.run('experiment', { action: 'create', problem: 'p', hypothesis: 'h', method: 'm', expected: 'x', termination: 't', recovery: 'r', flag: 'tool-flag' }, {});
  const id = (c.output.match(/exp-[a-z0-9-]+/) || [])[0];
  ok(id && ex.get(id).by === 'model' && ex.get(id).preauthorized === false, 'the model can create one; it is never preauthorized by the model');
  const m = await p.run('experiment', { action: 'measure', id, command: 'node t.js', files: { 't.js': 'process.exit(0)' }, runs: 3 }, {});
  ok(runs.length === 3 && ex.stats(id).n === 3 && ex.stats(id).ok === 2 && /2 of 3/.test(m.output), 'measure runs a command in the sandbox and records exit codes as measured results');
  await p.run('experiment', { action: 'check', id, kind: 'security', command: 'node s.js', files: { 's.js': '' } }, {});
  ok(ex.get(id).checks.security?.by === 'sandbox', 'a check run by Duet in the sandbox counts as measured');
  const pr = await p.run('experiment', { action: 'promote', id, to: 'beta' }, {});
  ok(pr.exitCode === -1 && ex.get(id).stage === 'experimental', 'the model cannot push past the gates');
  const noBox = new Experiments({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ex-')), isOwner }).provider();
  const nb = await noBox.run('experiment', { action: 'measure', id: 'exp-x', command: 'x' }, {});
  ok(nb.exitCode === -1 && /sandbox/i.test(nb.output), 'without a sandbox nothing is measured');

  // ---- the evaluator scores experiments by itself (paired: same fresh items without and with the change) ----
  {
    const { Evaluator } = require(S + 'evaluator.js');
    const ev = new Evaluator({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ex-ev-')), minSamples: 30 });
    const solve = (p) => { const m = /Compute exactly: (.+)/.exec(p); return m ? `ANSWER: ${Function(`return (${m[1]})`)()}` : 'ANSWER: ?'; };
    const exE = new Experiments({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ex-')), isOwner });
    ok(throws(() => exE.create({ ...spec, flag: 'v0', variant: { kind: 'shell', cmd: 'x' } }), /variant/), 'a variant is a setting or a prompt rule');
    const good = exE.create({ ...spec, flag: 'v1', variant: { kind: 'setting', key: 'llamaRequest.head.temperature', value: 0.4 } });
    ok(exE.get(good.id).variant.kind === 'setting', 'an experiment can carry the change itself (a setting or a prompt rule), so it can be measured');
    let calls = 0;
    const askFor = (on) => async (p) => { calls++; return on ? solve(p) : (Math.random() < 0.5 ? solve(p) : 'ANSWER: 0'); };
    const r1 = await exE.autoEvaluate(good.id, { evaluator: ev, askFor, n: 40, families: ['arithmetic'] });
    ok(r1.pass && exE.get(good.id).evaluation?.by === 'evaluator' && exE.get(good.id).evaluation.runs.length === 2 && calls === 80, 'a clear improvement is recorded as a passing evaluation by the evaluator');
    const worse = exE.create({ ...spec, flag: 'v2', variant: { kind: 'prompt', text: 'Answer in one word.' } });
    const r2 = await exE.autoEvaluate(worse.id, { evaluator: ev, askFor: (on) => askFor(!on), n: 40, families: ['arithmetic'] });
    ok(!r2.pass && exE.get(worse.id).evaluation?.pass === false && /regress/.test(exE.get(worse.id).evaluation.detail), 'a regression is recorded as a failing evaluation');
    const few = exE.create({ ...spec, flag: 'v3', variant: { kind: 'prompt', text: 'Be brief.' } });
    const r3 = await exE.autoEvaluate(few.id, { evaluator: ev, askFor, n: 10, families: ['arithmetic'] });
    ok(r3.pending && !exE.get(few.id).evaluation, 'too few items: nothing is recorded (not measured well enough)');
    const novar = exE.create({ ...spec, flag: 'v4' });
    ok((await exE.autoEvaluate(novar.id, { evaluator: ev, askFor, n: 40 })).pending, 'without a variant the evaluator cannot measure it (an owner records the evaluation)');
    ok(exE.dueForEvaluation().map((e) => e.id).includes(novar.id) === false && exE.dueForEvaluation().map((e) => e.id).includes(few.id), 'due for evaluation: open experiments with a variant and no evaluation yet');
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
