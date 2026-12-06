// Graceful degradation (acceptance test S): essential functionality survives a nonessential subsystem failure; an
// essential safety subsystem fails closed. Failure injection through orchestrator.setFaults. Run: node test/degradetest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const orch = require(S + 'orchestrator.js');
const { Toolbox } = require(S + 'toolbox.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

const freshBrain = () => {
  const bdir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'degrade-')), 'data', 'brain'); fs.mkdirSync(bdir, { recursive: true });
  return { dir: bdir, saveMemory: () => {}, listMemories: () => [], isQuarantined: () => false };
};

(async () => {
  // 1. Optional subsystems that fail to start are isolated: the rest of the tools work.
  orch.setFaults({ world: 'injected: world store unreadable', failures: 'injected', strategies: 'injected', creations: 'injected', blueprint: 'injected' });
  let brain = freshBrain();
  let sh, set;
  try {
    sh = orch.sharedOf(brain);
    set = orch.buildToolbox({ brain, artifacts: null }).for('head', { workspace: brain.dir });
    ok(true, 'Duet starts with five subsystems failing');
  } catch (e) { ok(false, `start failed: ${e.stack}`); process.exit(1); }
  ok(sh.health.world.ok === false && /unreadable/.test(sh.health.world.error) && sh.health.jobs.ok === true, 'health records which subsystems failed and why');
  fs.writeFileSync(path.join(brain.dir, 'note.txt'), 'hello');
  const r = await set.run('read_file', { path: path.join(brain.dir, 'note.txt') });
  ok(/hello/.test(r.output) && !r.exitCode, 'essential tools still work (read_file)');
  ok(!set.has('world') && !set.has('strategy') && !set.has('creation'), 'the failed subsystems\' tools are simply absent');
  ok(set.has('objective') && set.has('job') && set.has('galaxy'), 'healthy subsystems keep their tools');
  const missing = await set.run('read_file', { path: path.join(brain.dir, 'none.txt') });
  ok(missing.exitCode && !missing.blocked, 'a failing call still returns normally without failure intelligence');
  ok(Array.isArray(sh.world.subjects()) && sh.world.subjects().length === 0 && sh.failures.list().length === 0, 'a failed subsystem answers callers harmlessly (empty), never throws');

  // 2. Governance failing to start fails closed: tools refuse, nothing runs unchecked.
  orch.setFaults({ governance: 'injected: audit log unreadable' });
  brain = freshBrain();
  sh = orch.sharedOf(brain);
  set = orch.buildToolbox({ brain, artifacts: null }).for('head', { workspace: brain.dir });
  ok(sh.health.governance.ok === false, 'governance failure is recorded');
  const g = await set.run('read_file', { path: path.join(brain.dir) });
  ok(g.blocked && /governance/i.test(g.output), `every tool call is refused while governance is down (${g.output.slice(0, 90)})`);
  orch.setFaults({});

  // 3. A guard that throws: optional guards fail open, governance fails closed.
  const box = new Toolbox();
  box.add({ id: 'x', defs: () => [{ name: 't', parameters: { type: 'object', properties: {} } }], run: () => ({ output: 'ran' }) });
  box.addGuard(() => { throw new Error('optional guard bug'); });
  ok((await box.for('head').run('t', {})).output === 'ran', 'an optional guard that crashes does not stop the call');
  const box2 = new Toolbox();
  box2.add({ id: 'x', defs: () => [{ name: 't', parameters: { type: 'object', properties: {} } }], run: () => ({ output: 'ran' }) });
  box2.addGuard(() => { throw new Error('policy bug'); }, { essential: true });
  const e2 = await box2.for('head').run('t', {});
  ok(e2.blocked && /policy bug/.test(e2.output), 'an essential guard that crashes blocks the call (fail closed)');

  // 4. An observer that crashes never breaks a call, and a provider whose defs throw only loses its own tools.
  const box3 = new Toolbox();
  box3.add({ id: 'bad', defs: () => { throw new Error('defs bug'); }, run: () => ({}) });
  box3.add({ id: 'good', defs: () => [{ name: 'g', parameters: { type: 'object', properties: {} } }], run: () => ({ output: 'fine' }) });
  box3.observe(() => { throw new Error('observer bug'); });
  const s3 = box3.for('head');
  ok(s3.has('g') && (await s3.run('g', {})).output === 'fine', 'a provider with broken defs and a crashing observer do not affect other tools');

  // 5. Corrupt stores on disk: subsystems start empty instead of failing.
  brain = freshBrain();
  for (const [d, f] of [['world', 'world.json'], ['failures', 'failures.json'], ['strategies', 'strategies.json'], ['creations', 'creations.json'], ['objectives', 'objectives.json']]) {
    fs.mkdirSync(path.join(brain.dir, d), { recursive: true }); fs.writeFileSync(path.join(brain.dir, d, f), '{ this is not json');
  }
  sh = orch.sharedOf(brain);
  ok(['world', 'failures', 'strategies', 'creations', 'objectives'].every((k) => sh.health[k].ok), 'corrupt store files do not stop their subsystems (they start empty)');
  ok(['world', 'failures', 'strategies', 'creations', 'objectives'].every((d) => fs.readdirSync(path.join(brain.dir, d)).some((f) => /\.corrupt-/.test(f) && fs.readFileSync(path.join(brain.dir, d, f), 'utf8') === '{ this is not json')), 'the damaged files are kept beside them, never overwritten');
  const set5 = orch.buildToolbox({ brain, artifacts: null }).for('head', { workspace: brain.dir });
  const w = await set5.run('world', { action: 'observe', subject: 'a', attribute: 'b', value: 1, source: 'test' });
  ok(!w.exitCode && sh.world.get('a', 'b').value === 1, 'and work normally afterwards');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
