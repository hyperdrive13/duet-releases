const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { validate, contractFor } = require(S + 'contracts.js');
const { Toolbox } = require(S + 'toolbox.js');
const { Galaxy } = require(S + 'galaxy.js');
const { Sandbox } = require(S + 'sandbox.js');
const { coreProvider, TOOL_DEFS } = require(S + 'local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  // validate: independent of the model
  const sch = { type: 'object', properties: { n: { type: 'integer' }, on: { type: 'boolean' }, mode: { type: 'string', enum: ['a', 'b'] }, o: { type: 'object' }, l: { type: 'array' } }, required: ['n'] };
  ok(!validate(sch, {}).ok && /n is required/.test(validate(sch, {}).errors[0]), 'missing required field rejected');
  let v = validate(sch, { n: '5', on: 'true', o: '{"x":1}', l: '[1,2]' });
  ok(v.ok && v.args.n === 5 && v.args.on === true && v.args.o.x === 1 && v.args.l.length === 2, 'safe coercion of model habits');
  ok(!validate(sch, { n: 1.5 }).ok, 'integer means integer');
  ok(!validate(sch, { n: 1, mode: 'c' }).ok, 'enum enforced');
  ok(!validate(sch, { n: 'five' }).ok, 'a non-number is rejected');
  ok(validate(sch, { n: 1, extra: 'kept' }).args.extra === 'kept', 'unknown fields pass through');
  ok(!validate(sch, '[1]').ok && validate(sch, '{"n":2}').args.n === 2, 'JSON-string arguments parsed, arrays refused');

  // Toolbox applies it before any provider runs
  let called = 0;
  const box = new Toolbox().add({ id: 'p', defs: () => [{ name: 'needs_n', parameters: sch }], run: (n, a) => { called++; return { output: `n=${a.n}` }; } });
  const set = box.for('head');
  let r = await set.run('needs_n', {});
  ok(r.invalid && called === 0, 'invalid call never reaches the tool');
  r = await set.run('needs_n', { n: '7' });
  ok(r.output === 'n=7' && called === 1, 'valid (coerced) call runs');

  // contracts
  const wc = contractFor({ def: TOOL_DEFS.find((d) => d.name === 'write_file'), provider: 'core', stats: { uses: 10, fails: 1 }, kind: 'write' });
  ok(wc.sideEffects === 'local-write' && wc.reliability.successRate === 90 && wc.permissions === 'write' && /git/.test(wc.recovery), 'built-in contract: side effects, reliability, permissions, recovery');

  // forged tools: tests run in the sandbox; failing tools are not used
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contract-'));
  const sb = new Sandbox({ dir: path.join(dir, 'sandbox') });
  const g = new Galaxy({ dir: path.join(dir, 'galaxy'), sandbox: sb });
  const gbox = new Toolbox().add(coreProvider()); g.attach(gbox);
  const gs = () => gbox.for('head', { workspace: dir });
  r = await gs().run('galaxy', { action: 'forge', name: 'double_it', description: 'Doubles the number n.', language: 'node', parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
    code: 'const a = JSON.parse(process.env.DUET_ARGS); console.log("result=" + a.n * 2)', tests: [{ args: { n: 4 }, expect: 'result=8' }, { args: { n: -1 }, expect: '/result=-2$/m' }] });
  ok(/Tests: passing \(2\/2\)/.test(r.output), 'forge runs its tests in the sandbox: passing');
  r = await gs().run('galaxy', { action: 'use', tool: 'double_it', args: {} });
  ok(r.invalid, 'forged tool arguments are validated against its own schema');
  r = await gs().run('galaxy', { action: 'use', tool: 'double_it', args: { n: '21' } });
  ok(/result=42/.test(r.output), 'and it runs with valid arguments');
  r = await gs().run('galaxy', { action: 'forge', name: 'broken_tool', description: 'Should print ok but does not.', language: 'powershell', code: "Write-Output 'nope'", tests: [{ args: {}, expect: 'ok' }] });
  ok(/Tests: failing/.test(r.output) && /will not be used/.test(r.output), 'a failing tool is reported');
  r = await gs().run('galaxy', { action: 'use', tool: 'broken_tool', args: {} });
  ok(r.exitCode === -1 && /fails its own tests/.test(r.output), 'and refused when used');
  r = await gs().run('galaxy', { action: 'forge', name: 'broken_tool', description: 'Prints ok (fixed).', language: 'powershell', code: "Write-Output 'ok'", tests: [{ args: {}, expect: 'ok' }] });
  ok(/Tests: passing/.test(r.output) && (await gs().run('galaxy', { action: 'use', tool: 'broken_tool', args: {} })).output.trim() === 'ok', 'reforging with a fix makes it usable');
  r = await gs().run('galaxy', { action: 'inspect', tool: 'double_it' });
  ok(/contract: permissions exec; side effects sandboxed/.test(r.output) && /tests passing/.test(r.output) && /pass \{"n":4\}/.test(r.output), 'inspect shows the contract and test results');
  const snap = g.snapshot(gbox);
  const c = snap.stars.find((s) => s.name === 'double_it').contract;
  ok(c.id === 'forged:double_it' && c.version === 1 && c.tests.status === 'passing' && /forged by self/.test(c.source), 'snapshot carries every contract');
  ok(snap.stars.find((s) => s.name === 'run_command').contract.sideEffects === 'exec', 'built-in contracts in the snapshot');
  r = await gs().run('galaxy', { action: 'forge', name: 'no_tests', description: 'Prints hi with no tests.', language: 'powershell', code: "'hi'" });
  ok(/untested/.test(r.output) && (await gs().run('galaxy', { action: 'use', tool: 'no_tests', args: {} })).output.trim() === 'hi', 'untested tools work but are flagged');

  // measured reliability: a rolling window of real calls
  // 10 old slow calls (5 failed), then 50 recent fast ones taking 100..149 ms (1 failed)
  for (let i = 0; i < 10; i++) g.record({ name: 'read_file', ok: i % 2 === 1, ms: 4000 });
  for (let i = 0; i < 50; i++) g.record({ name: 'read_file', ok: i !== 25, ms: 100 + i });
  const rc = g.contract(TOOL_DEFS.find((d) => d.name === 'read_file'), 'core').reliability;
  ok(rc.uses === 60 && rc.recent.n === 50 && rc.recent.successRate === 98 && rc.recent.p50 === 125 && rc.recent.p95 === 147, `recent window: last 50 calls, success and p50/p95 latency (${JSON.stringify(rc.recent)})`);
  ok(rc.successRate === 90, 'lifetime success rate kept alongside (54/60)');
  ok(/measured/.test(g.contract(TOOL_DEFS.find((d) => d.name === 'read_file'), 'core').cost), 'cost reports the measured latency');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
