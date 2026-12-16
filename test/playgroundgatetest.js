// Self-edit playground (src/playground.js): the promotion gate, the self-edit branch and worktree, refusing the original
// Duet's source, failures staying in the playground, change log and undo. Uses temp git repos; never the real app.
// Run: node test/playgroundgatetest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path'); const { execFileSync } = require('child_process');
const pg = require(S + 'playground.js');
const su = require(S + 'selfupdate.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const git = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8', windowsHide: true }).trim();
const read = (f) => fs.readFileSync(f, 'utf8').replace(/\r/g, '');
const rejects = async (p, re) => { try { await p; return false; } catch (e) { return re ? re.test(e.message) : true; } };

(async () => {
  // gate (pure)
  ok(!pg.gate({}, 't1').allow, 'gate: nothing ran -> refused');
  ok(!pg.gate({ tests: { tree: 't1', ok: true } }, 't1').allow, 'gate: tests only -> refused');
  ok(!pg.gate({ tests: { tree: 't1', ok: false }, live: { tree: 't1', ok: true } }, 't1').allow, 'gate: failed tests -> refused');
  ok(!pg.gate({ tests: { tree: 't1', ok: true }, live: { tree: 't1', ok: false } }, 't1').allow, 'gate: failed live checks -> refused');
  ok(/changed since/.test(pg.gate({ tests: { tree: 't0', ok: true }, live: { tree: 't1', ok: true } }, 't1').why), 'gate: results for older files -> refused');
  ok(pg.gate({ tests: { tree: 't1', ok: true }, live: { tree: 't1', ok: true } }, 't1').allow, 'gate: both passed for these files -> allowed');

  // A temp "Duet Matrix" source repo and an original-Duet one.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pgtest-'));
  const app = path.join(root, 'app');
  fs.mkdirSync(path.join(app, 'src'), { recursive: true }); fs.mkdirSync(path.join(app, 'test')); fs.mkdirSync(path.join(app, 'node_modules'));
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ name: 'duet-chat', productName: 'Duet Matrix' }));
  fs.writeFileSync(path.join(app, '.gitignore'), 'node_modules\n');
  fs.writeFileSync(path.join(app, 'src', 'a.js'), "module.exports = 1;\n");
  fs.writeFileSync(path.join(app, 'test', 'oktest.js'), "process.exit(require('../src/a.js') === 1 || require('../src/a.js') === 2 ? 0 : 1);\n");
  git(root, 'init', '-q', app); git(app, 'add', '-A'); git(app, 'commit', '-q', '-m', 'base');
  const base = git(app, 'rev-parse', 'HEAD');

  const old = fs.mkdtempSync(path.join(os.tmpdir(), 'pgold-'));
  fs.mkdirSync(path.join(old, 'app')); fs.writeFileSync(path.join(old, 'app', 'package.json'), JSON.stringify({ productName: 'Duet' }));
  git(old, 'init', '-q', path.join(old, 'app'));
  let settings = { duetSourceDir: old };
  const calls = [];
  pg.setup({ settings: () => settings, runTests: su.runTests, syntaxCheck: su.syntaxCheck,
    build: async (o) => { calls.push(['build', git(app, 'rev-parse', 'HEAD'), o.message]); return buildResult; },
    apply: async () => { calls.push(['apply']); return applyResult; },
    rollback: async () => { calls.push(['rollback']); return { output: 'rolled back' }; } });
  let buildResult = { output: 'built' }, applyResult = { output: 'applied' };
  ok(await rejects(pg.prepare({ installedCommit: null }), /not Duet Matrix/), "the original Duet's source is refused");
  ok(!su.syntaxCheck || pg.isMatrixSource(app) && !pg.isMatrixSource(path.join(old, 'app')), 'isMatrixSource tells them apart');

  settings = { duetSourceDir: root };
  ok(await rejects(pg.promote({ message: 'x' }), /prepare/), 'promote before prepare -> refused');
  const p = await pg.prepare({ installedCommit: base });
  ok(git(app, 'rev-parse', '--abbrev-ref', 'HEAD') === 'self-edit', 'prepare: self-edit branch at the installed commit');
  ok(fs.existsSync(path.join(root, 'playground', '.git')) && git(path.join(root, 'playground'), 'rev-parse', '--abbrev-ref', 'HEAD') === 'playground', 'prepare: playground worktree on branch playground');
  ok(fs.existsSync(path.join(root, 'playground', 'node_modules')), 'prepare: playground shares node_modules (junction)');
  ok(/playground_test/.test(p.output), 'prepare says what comes next');

  // A change in the playground never touches the self-edit repo; failing tests keep it there.
  const pa = path.join(root, 'playground', 'src', 'a.js');
  fs.writeFileSync(pa, 'module.exports = 3;\n');
  let t = await pg.test();
  ok(t.exitCode === 1 && /FAILED/.test(t.output), 'a change that breaks a test fails playground_test');
  let r = await pg.promote({ message: 'broken' });
  ok(r.exitCode === 1 && /Not promoted/.test(r.output) && git(app, 'rev-parse', 'HEAD') === base, 'failed tests: not promoted, self-edit unchanged');
  ok(read(path.join(app, 'src', 'a.js')) === 'module.exports = 1;\n', 'the self-edit repo files are untouched by playground edits');
  ok(calls.length === 0, 'nothing was built or applied');

  fs.writeFileSync(pa, 'module.exports = 2;\n');
  t = await pg.test();
  ok(t.exitCode === 0, 'the fixed change passes playground_test');
  r = await pg.promote({ message: 'tests only' });
  ok(r.exitCode === 1 && /live checks has not run/.test(r.output), 'tests passed but no live run: not promoted');

  // A live result recorded for these files (playground_live itself needs Electron; covered by the live run on beast).
  const tree = await pg.fingerprint();
  const sf = path.join(root, 'playground-state.json');
  const st = JSON.parse(fs.readFileSync(sf, 'utf8'));
  st.live = { tree, ok: true, checks: [{ name: 'starts', ok: true }], at: Date.now() };
  fs.writeFileSync(sf, JSON.stringify(st));
  fs.writeFileSync(path.join(root, 'playground', 'src', 'b.js'), '// experiment\n');
  r = await pg.promote({ message: 'edited after testing' });
  ok(r.exitCode === 1 && /changed since/.test(r.output), 'an edit after the checks invalidates them');
  fs.rmSync(path.join(root, 'playground', 'src', 'b.js'));

  // Build fails -> self-edit goes back, logged.
  buildResult = { output: 'tests failed', exitCode: 1 };
  r = await pg.promote({ message: 'build will fail' });
  ok(r.exitCode === 1 && git(app, 'rev-parse', 'HEAD') === base, 'a failed build puts self-edit back');
  ok(pg.changeLog().entries[0].status === 'build failed', 'the failed promotion is in the change log');

  // Both passed for these files -> promoted: committed, built at the new commit, applied, logged.
  buildResult = { output: 'built' };
  // the playground already committed on the failed try; record results for the current tree again
  const tree2 = await pg.fingerprint();
  fs.writeFileSync(sf, JSON.stringify({ tests: { tree: tree2, ok: true, files: [{ file: 'oktest.js', ok: true }] }, live: { tree: tree2, ok: true, checks: [{ name: 'starts', ok: true }] } }));
  calls.length = 0;
  r = await pg.promote({ message: 'a is 2' });
  const head = git(app, 'rev-parse', 'HEAD');
  ok(r.exitCode !== 1 && head !== base && read(path.join(app, 'src', 'a.js')) === 'module.exports = 2;\n', 'promoted: self-edit has the change');
  ok(calls[0][0] === 'build' && calls[0][1] === head && calls[1][0] === 'apply', 'promote builds the new commit, then applies it');
  const log = pg.changeLog();
  ok(log.entries[0].status === 'promoted' && log.entries[0].files.includes('src/a.js') && log.canUndo, 'change log entry with files, undo available');

  // One-click undo: revert commit on self-edit, previous version restored.
  calls.length = 0;
  r = await pg.undo();
  ok(read(path.join(app, 'src', 'a.js')) === 'module.exports = 1;\n' && /Revert/.test(git(app, 'log', '-1', '--format=%s')), 'undo reverts the change on self-edit');
  ok(calls[0][0] === 'rollback' && pg.changeLog().entries[0].status === 'undone' && !pg.changeLog().canUndo, 'undo restores the previous version and logs it');
  ok(git(app, 'rev-parse', '--abbrev-ref', 'HEAD') === 'self-edit', 'still on self-edit');

  // Tool surface: build/apply only through the playground.
  ok(su.TOOL_DEF.parameters.properties.action.enum.includes('playground_live') && !su.TOOL_DEF.parameters.properties.action.enum.includes('apply'), 'the model tool offers the playground flow, not raw apply');
  const blocked = await su.run({ action: 'apply' });
  ok(blocked.exitCode === 1 && /playground/.test(blocked.output), 'a direct apply is refused');
  ok(pg.PLAYGROUND_SETTINGS.localAutoLoad === false && pg.PLAYGROUND_SETTINGS.remoteEnabled === false && pg.PLAYGROUND_SETTINGS.helperEnabled === false, 'the playground app loads no engine, no helper, no phone server');
  const orch = fs.readFileSync(S + 'orchestrator.js', 'utf8');
  ok(/You may change Duet, down to its source code/.test(orch) && /playground_live/.test(orch), 'the model is told it may change Duet down to its source, through the playground');
  const main = fs.readFileSync(S + 'main.js', 'utf8');
  ok(/DUET_PLAYGROUND\) \{ win\.show = /.test(main) && /!process\.env\.DUET_PLAYGROUND\) try \{ await duetImport\.firstRun/.test(main), 'the playground copy never shows a window and never imports the user\'s data');

  try { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(old, { recursive: true, force: true }); } catch { /* temp */ }
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL crashed: ' + e.stack); process.exit(1); });
