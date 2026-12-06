// The living blueprint: an incrementally indexed map of Duet's own source (directive section 13).
// Run: node test/blueprinttest.js (indexes this repository; facts below are about its real files)
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Blueprint } = require(S + 'blueprint.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  const root = path.join(__dirname, '..');
  const cache = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-')), 'blueprint.json');
  const bp = new Blueprint({ root, cacheFile: cache });
  const t0 = Date.now();
  const st = bp.index();
  ok(st.files > 20 && st.parsed === st.files, `first index parses every source and test file (${st.files} files, ${Date.now() - t0} ms)`);
  const again = bp.index();
  ok(again.parsed === 0 && again.files === st.files, 'a second index reuses the cache (incremental: nothing changed, nothing parsed)');

  const gov = bp.file('src/governance.js');
  ok(gov && gov.exports.includes('Governance') && gov.classes.includes('Governance') && gov.functions.includes('kindOf'), 'a module: its exports, classes and functions');
  ok(bp.file('src/orchestrator.js').requires.includes('src/governance.js'), 'dependencies: orchestrator requires governance (lazy requires included)');
  ok(bp.file('src/main.js').ipc.includes('governance:status') && bp.file('src/preload.js').ipc.includes('governance:status'), 'IPC channels on both sides');
  ok(bp.file('src/strand.js').settings.includes('memoryRecallPasses'), 'settings keys a module reads');

  const imp = bp.impact(['src/immune.js']);
  ok(imp.dependents.includes('src/brain.js') && imp.dependents.includes('src/strand.js'), `impact: who depends on immune.js, directly or through others (${imp.dependents.slice(0, 6).join(', ')})`);
  ok(imp.tests.includes('test/immunetest.js') && imp.tests.includes('test/recalltest.js'), `impact: the tests that cover it (${imp.tests.join(', ')})`);
  ok(/immune\.js/.test(bp.impactText(['src/immune.js'])) && /tests/.test(bp.impactText(['src/immune.js'])), 'impact as text for a build report');

  ok(bp.search('quarantine').some((h) => h.file === 'src/brain.js'), 'search finds symbols (brain.quarantine)');
  const map = bp.summary();
  ok(/src\/main\.js/.test(map) && /lines/.test(map), 'a compact map of the modules');

  // incremental: a changed file is re-parsed alone
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-src-'));
  fs.mkdirSync(path.join(tmp, 'src')); fs.mkdirSync(path.join(tmp, 'test'));
  fs.writeFileSync(path.join(tmp, 'src', 'a.js'), "const b = require('./b');\nfunction one() {}\nmodule.exports = { one };\n");
  fs.writeFileSync(path.join(tmp, 'src', 'b.js'), 'function two() {}\nmodule.exports = { two };\n');
  fs.writeFileSync(path.join(tmp, 'test', 'atest.js'), "require('../src/a.js');\n");
  const bp2 = new Blueprint({ root: tmp, cacheFile: path.join(tmp, 'bp.json') });
  bp2.index();
  ok(bp2.impact(['src/b.js']).dependents.includes('src/a.js') && bp2.impact(['src/b.js']).tests.includes('test/atest.js'), 'transitive: a test of a covers b through a');
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(path.join(tmp, 'src', 'b.js'), 'function two() {}\nfunction three() {}\nmodule.exports = { two, three };\n');
  const s2 = bp2.index();
  ok(s2.parsed === 1 && bp2.file('src/b.js').functions.includes('three'), 'only the changed file is parsed again');
  fs.rmSync(path.join(tmp, 'src', 'b.js'));
  ok(bp2.index().files === 2 && !bp2.file('src/b.js'), 'a deleted file leaves the map');

  // the model's tool
  const t = bp.provider();
  let out = await t.run('blueprint', { action: 'impact', files: ['src/immune.js'] });
  ok(/brain\.js/.test(out.output) && /immunetest/.test(out.output), 'tool: impact');
  out = await t.run('blueprint', { action: 'file', file: 'src/governance.js' });
  ok(/Governance/.test(out.output) && /requires/.test(out.output), 'tool: file');

  // integration: the model gets the tool where Duet's source folder exists
  try {
    const su = require(S + 'selfupdate.js');
    if (su.appDir()) {
      const { buildToolbox } = require(S + 'orchestrator.js');
      const bdir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-box-')), 'data', 'brain'); fs.mkdirSync(bdir, { recursive: true });
      const brain = { dir: bdir, saveMemory: () => {}, listMemories: () => [], isQuarantined: () => false };
      const set = buildToolbox({ brain, artifacts: null }).for('head', { workspace: bdir });
      const all = await set.run('galaxy', { action: 'search', query: 'architecture impact of changing source files' });
      ok(/blueprint/.test(all.output || ''), 'the blueprint tool is in the toolbox (found through the galaxy)');
    } else ok(true, 'no source folder here: the tool is left out');
  } catch (e) { ok(false, `integration: ${e.stack}`); }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
