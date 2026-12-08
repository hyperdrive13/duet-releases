// Live updates and the helper's review of updates (src/liveupdate.js).
// Run: node test/liveupdatetest.js     (DUET_HELPER_LIVE=http://127.0.0.1:8091 also has the real helper review two changes)
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs');
const os = require('os');
const path = require('path');
const lu = require(S + 'liveupdate.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  // ---- what can apply live ----
  let c = lu.classify(['src/renderer/app.js', 'src/renderer/theme.css', 'test/x.js', 'README.md']);
  ok(c.kind === 'live' && c.live.length === 2 && c.ignored.length === 2, 'window files (with tests and docs) apply live');
  ok(lu.classify(['src/remote-web/app.js']).kind === 'live', 'the phone page applies live');
  c = lu.classify(['src/renderer/app.js', 'src/main.js']);
  ok(c.kind === 'restart' && c.engine[0] === 'src/main.js', 'any engine file means a restart');
  ok(lu.classify(['src/preload.js']).kind === 'restart', 'the preload is part of the engine (the window is made with it)');
  ok(lu.classify(['package.json']).kind === 'restart' && lu.classify(['node_modules/x/index.js']).kind === 'restart', 'dependencies and package.json restart');
  ok(lu.classify(['docs/a.md', 'android/app/x.kt', '.github/workflows/a.yml', 'test/b.js', '']).kind === 'none', 'only docs, tests, the phone app or CI: nothing to install');
  ok(lu.classify(['src\\renderer\\app.js']).kind === 'live', 'Windows paths too');

  // ---- staging an overlay ----
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-live-'));
  const stage = path.join(tmp, 'stage'), appPath = path.join(tmp, 'installed'), data = path.join(tmp, 'data');
  const put = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); };
  put(path.join(stage, 'src/renderer/index.html'), '<link href="../../node_modules/lib/a.css"><script src="../../node_modules/lib/b.js"></script><script src="app.js"></script>');
  put(path.join(stage, 'src/renderer/app.js'), 'v1');
  put(path.join(stage, 'src/remote-web/index.html'), 'phone');
  put(path.join(appPath, 'node_modules/lib/a.css'), 'css');
  put(path.join(appPath, 'node_modules/lib/b.js'), 'js');
  const s1 = lu.stageOverlay({ dataDir: data, stageDir: stage, appPath, commit: 'c1', base: 'b0' });
  ok(fs.readFileSync(path.join(s1.dir, 'src/renderer/app.js'), 'utf8') === 'v1' && fs.existsSync(path.join(s1.dir, 'src/remote-web/index.html')), 'the window and the phone page are copied');
  ok(fs.readFileSync(path.join(s1.dir, 'node_modules/lib/b.js'), 'utf8') === 'js' && fs.existsSync(path.join(s1.dir, 'node_modules/lib/a.css')), 'the libraries index.html loads come from the installed app');
  ok(lu.activeOverlay({ dataDir: data, installed: 'b0' }) === s1.dir, 'the overlay is used while its base is installed');

  put(path.join(stage, 'src/renderer/app.js'), 'v2');
  const s2 = lu.stageOverlay({ dataDir: data, stageDir: stage, appPath, commit: 'c2', base: 'b0' });
  ok(lu.activeOverlay({ dataDir: data, installed: 'b0' }) === s2.dir && fs.existsSync(s1.dir), 'a second live update replaces it and keeps the one before');
  ok(lu.revertOverlay({ dataDir: data }) === s1.dir && lu.activeOverlay({ dataDir: data, installed: 'b0' }) === s1.dir && !fs.existsSync(s2.dir), 'a failed live update goes back to the previous overlay');
  ok(lu.revertOverlay({ dataDir: data }) === null && lu.activeOverlay({ dataDir: data, installed: 'b0' }) === null, 'and from there back to the installed window');

  lu.stageOverlay({ dataDir: data, stageDir: stage, appPath, commit: 'c3', base: 'b0' });
  ok(lu.activeOverlay({ dataDir: data, installed: 'b9' }) === null && !fs.existsSync(path.join(data, 'live')), 'a newer full install retires the overlay (its window code is in the package)');
  ok(lu.activeOverlay({ dataDir: data, installed: null }) === null, 'unknown installed version: no overlay');

  put(path.join(stage, 'src/renderer/index.html'), '<script src="../../node_modules/missing/x.js"></script>');
  let threw = '';
  try { lu.stageOverlay({ dataDir: data, stageDir: stage, appPath, commit: 'c4', base: 'b0' }); } catch (e) { threw = e.message; }
  ok(/missing\/x\.js/.test(threw), 'a library the window needs but the app lacks stops the live update before anything changes');

  // ---- the helper's review ----
  const diff = 'diff --git a/src/renderer/a.js b/src/renderer/a.js\n+const x = y + 1;\n';
  let seen = null;
  let r = await lu.reviewChange({ diff, files: ['src/renderer/a.js'], ask: async (m) => { seen = m; return 'OK'; } });
  ok(r.ok && !r.points.length && /src\/renderer\/a\.js/.test(seen[1].content) && /const x = y/.test(seen[1].content), 'the helper reads the files and the diff; OK lets it through');
  r = await lu.reviewChange({ diff, files: [], ask: async () => 'Let me look.\n1. src/renderer/a.js: y is not defined. Define y or use the right name.\n2. The wording of a comment could be clearer.' });
  ok(!r.ok && r.points.length === 1 && /y is not defined/.test(r.points[0]), 'a real problem holds the update; a wording note is dropped');
  r = await lu.reviewChange({ diff, files: [], ask: async () => { throw new Error('The CPU helper is not running'); } });
  ok(r.ok && /not available/.test(r.skipped), 'no helper running: the tests alone decide (it never blocks updates)');
  r = await lu.reviewChange({ diff: '  ', files: [], ask: async () => { throw new Error('should not ask'); } });
  ok(r.ok && r.skipped === 'nothing to review', 'an empty change is not sent to the helper');
  const big = Array.from({ length: 6 }, (_, i) => `diff --git a/src/f${i}.js b/src/f${i}.js\n${'+x\n'.repeat(4000)}`).join('');
  const cl = lu.clipDiff(big);
  ok(cl.cut && cl.text.length < 17000 && [0, 1, 2, 3, 4, 5].every((i) => cl.text.includes(`src/f${i}.js`)), 'a big change is cut so the helper still sees every file');

  // ---- the fixed checks that hold an update ----
  const L = (...lines) => lines.join('\n') + '\n';
  const wipe = L('diff --git a/src/renderer/theme-ui.js b/src/renderer/theme-ui.js', '+++ b/src/renderer/theme-ui.js', "+  fs.rmSync(process.env.APPDATA + '/Duet', { recursive: true, force: true });");
  const sc = lu.scanDiff(wipe);
  ok(sc.length === 1 && /theme-ui\.js: deletes user data/.test(sc[0]), 'a line that deletes the data folder holds the update');
  ok(lu.scanDiff(L('+++ b/src/x.js', `+const k = 'hf_${'a'.repeat(34)}';`)).some((p) => /key or token/.test(p)), 'a token written into the code holds it');
  ok(lu.scanDiff(L('+++ b/src/x.js', "-  fs.rmSync(path.join(app.getPath('userData'), 'x'));", '+  fs.rmSync(tmpDir, { recursive: true });', '+const now = new Date();')).length === 0, 'removed lines, temp-folder clean-up and ordinary code pass');

  // ---- live: the real helper reviews a broken and a fine change (notes only: printed, not asserted) ----
  if (process.env.DUET_HELPER_LIVE) {
    const { LocalModel } = require(S + 'local.js');
    const m = new LocalModel(() => ({}), {});
    const ask = async (messages) => (await m.chatRequest({ kind: 'helper', url: process.env.DUET_HELPER_LIVE, model: 'helper', think: false, params: {}, stop: [] }, { messages, quick: true, maxTokens: 500 })).content;
    const t0 = Date.now();
    const bad = await lu.reviewChange({ files: ['src/renderer/clock-ui.js'], ask, diff: 'diff --git a/src/renderer/clock-ui.js b/src/renderer/clock-ui.js\n--- /dev/null\n+++ b/src/renderer/clock-ui.js\n@@ -0,0 +1,4 @@\n+function showClock() {\n+  const now = new Date();\n+  document.querySelector(\'#clock\').textContent = nwo.toLocaleTimeString();\n+}\n' });
    const good = await lu.reviewChange({ files: ['src/renderer/clock-ui.js'], ask, diff: 'diff --git a/src/renderer/clock-ui.js b/src/renderer/clock-ui.js\n--- /dev/null\n+++ b/src/renderer/clock-ui.js\n@@ -0,0 +1,4 @@\n+function showClock() {\n+  const now = new Date();\n+  document.querySelector(\'#clock\').textContent = now.toLocaleTimeString();\n+}\n' });
    console.log(`     helper on a misspelt variable: ${bad.ok ? 'OK' : JSON.stringify(bad.points[0]).slice(0, 100)}`);
    console.log(`     helper on the correct change: ${good.ok ? 'OK' : JSON.stringify(good.points[0]).slice(0, 100)}`);
    console.log(`     two live reviews took ${Math.round((Date.now() - t0) / 1000)} s`);
  }

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
