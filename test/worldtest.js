// The world model (directive section 11): facts with provenance and freshness; observations, assumptions and
// predictions kept apart; predictions scored against what is later observed. Run: node test/worldtest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { World } = require(S + 'world.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn) => { try { fn(); return false; } catch { return true; } };
const H = 3600 * 1000;

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'world-'));
  let t = Date.UTC(2026, 0, 1);
  let w = new World({ dir, now: () => t });

  w.assume('phone', 'android', '14', { source: 'model', why: 'most phones here run 14' });
  let g = w.get('phone', 'android');
  ok(g.value === '14' && g.kind === 'assumption' && g.source === 'model', 'with nothing observed, an assumption is the answer and is labelled as one');
  w.observe('phone', 'android', '15', { source: 'adb getprop', ttlHours: 24 * 30 });
  g = w.get('phone', 'android');
  ok(g.value === '15' && g.kind === 'observation' && g.source === 'adb getprop' && g.fresh, 'an observation outranks an assumption');
  ok(g.history.some((h) => h.kind === 'assumption' && h.value === '14'), 'the assumption stays in the history');
  ok(throws(() => w.observe('phone', 'android', '16')), 'an observation needs a source (provenance)');

  w.predict('build', 'minutes', 12, { source: 'model', basis: 'last three builds took 10-14 min', due: t + 2 * H });
  g = w.get('build', 'minutes');
  ok(g.value === undefined && g.predictions.length === 1 && g.predictions[0].status === 'pending', 'a prediction is never reported as the current value');
  t += H;
  w.observe('build', 'minutes', 13, { source: 'jobs: build finished' });
  g = w.get('build', 'minutes');
  ok(g.value === 13 && g.predictions[0].status === 'hit', 'a later observation scores the prediction (numbers within 10% → hit)');
  w.predict('build', 'minutes', 5, { source: 'model', basis: 'guess' });
  t += H;
  w.observe('build', 'minutes', 14, { source: 'jobs: build finished' });
  w.predict('phone', 'battery', 'full', { source: 'model' });
  w.observe('phone', 'battery', 'charging', { source: 'adb dumpsys battery' });
  const acc = w.accuracy();
  ok(acc.n === 3 && acc.hits === 1 && Math.abs(acc.rate - 1 / 3) < 1e-9 && acc.bySource.model.n === 3, `prediction accuracy is measured (${acc.hits}/${acc.n})`);

  // freshness
  w.observe('pc', 'freeRamGB', 20, { source: 'system tool', ttlHours: 1 });
  t += 2 * H;
  g = w.get('pc', 'freeRamGB');
  ok(g.value === 20 && g.fresh === false, 'an observation past its lifetime is reported as stale, not hidden');
  ok(w.stale().some((s) => s.subject === 'pc' && s.attribute === 'freeRamGB'), 'stale facts are listed (to be observed again)');

  // conflicts between sources
  w.observe('router', 'ip', '192.168.1.1', { source: 'ipconfig' });
  w.observe('router', 'ip', '192.168.0.1', { source: 'creator' , ttlHours: 24 * 365 });
  g = w.get('router', 'ip');
  ok(g.value === '192.168.0.1' && g.conflicts.length === 1 && g.conflicts[0].value === '192.168.1.1', 'the newest observation wins and fresh disagreeing observations are shown as conflicts');

  // the system tool's result becomes observations
  const n = w.ingestSystem({ overview: { os: 'Windows 11', cpu: 'Test CPU', ramGB: 64, freeRamGB: 30, gpu: ['Test GPU'], admin: true }, toolchains: { git: 'C:/git/git.exe', adb: 'C:/pt/adb.exe' } });
  ok(n >= 6 && w.get('pc', 'cpu').value === 'Test CPU' && w.get('toolchain:adb', 'path').value === 'C:/pt/adb.exe' && w.get('pc', 'cpu').source === 'system tool', 'the system tool result is ingested as observations');

  // views: registries answer for their own subjects, live, with their provenance
  w.view('creation', (name) => (name === 'flashlight-app' ? { status: 'installed', version: 2 } : null), 'creation registry');
  g = w.get('creation:flashlight-app', 'status');
  ok(g.value === 'installed' && g.source === 'creation registry' && g.kind === 'observation', 'a registry view answers for its subjects');
  ok(w.about('creation:flashlight-app').version.value === 2, 'about: every attribute of a subject');
  ok(w.subjects().includes('phone') && w.subjects().includes('pc'), 'subjects are listed');

  // restart
  w = new World({ dir, now: () => t });
  ok(w.get('phone', 'android').value === '15' && w.accuracy().n === 3, 'kept across a restart');

  // the model's tool
  const tool = w.provider();
  let out = await tool.run('world', { action: 'observe', subject: 'car', attribute: 'dtc', value: 'P0300', source: 'obd reader' }, {});
  ok(w.get('car', 'dtc').value === 'P0300', 'tool: observe');
  out = await tool.run('world', { action: 'observe', subject: 'car', attribute: 'vin', value: 'X' }, {});
  ok(out.exitCode === -1 && /source/.test(out.output), 'tool: an observation without a source is refused');
  out = await tool.run('world', { action: 'assume', subject: 'car', attribute: 'misfire', value: 'coil', why: 'common cause' }, {});
  out = await tool.run('world', { action: 'about', subject: 'car' }, {});
  ok(/P0300/.test(out.output) && /observation/.test(out.output) && /assumption/.test(out.output) && /obd reader/.test(out.output), 'tool: about labels each fact with its kind and source');
  out = await tool.run('world', { action: 'accuracy' }, {});
  ok(/1\/3/.test(out.output), 'tool: accuracy');

  // integration: in the toolbox, registries answer for their subjects and failures are recorded and guarded
  try {
    const { sharedOf, buildToolbox } = require(S + 'orchestrator.js');
    const bdir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'world-box-')), 'data', 'brain'); fs.mkdirSync(bdir, { recursive: true });
    const brain = { dir: bdir, saveMemory: () => {}, listMemories: () => [], isQuarantined: () => false };
    const sh = sharedOf(brain);
    const set = buildToolbox({ brain, artifacts: null }).for('head', { workspace: bdir });
    ok(set.has('world') && set.has('failure'), 'world and failure tools are in the toolbox');
    sh.creations.register({ name: 'obd-reader', kind: 'tool', objective: 'Read OBD-II codes', by: 'model' });
    const r = await set.run('world', { action: 'about', subject: 'creation:obd-reader' });
    ok(/proposed/.test(r.output) && /creation registry/.test(r.output), 'creation:<name> is answered by the registry');
    const missing = path.join(bdir, 'nope', 'missing.txt');
    await set.run('read_file', { path: missing }); await set.run('read_file', { path: missing });
    const third = await set.run('read_file', { path: missing });
    ok(third.blocked && /failed 2 times/.test(third.output) && sh.failures.list().some((f) => f.name === 'read_file' && f.category === 'environment'), 'a failing read is recorded as environment and not repeated a third time unchanged');
    ok(!(await set.run('world', { action: 'observe', subject: 'x', attribute: 'y', value: 1, source: 's' })).blocked, 'the world tool still works (governance allows it)');
  } catch (e) { ok(false, `integration: ${e.stack}`); }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
