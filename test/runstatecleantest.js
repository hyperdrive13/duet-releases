// run-state.json after a clean quit: QA saw {"armed":true,"clean":true}. Does the next launch, or a later crash
// restart, switch the model on because of that leftover "armed"? Replays main.js's startup decision
// (main.js: restoreArmed, then watchdog.begin, then "if (last.crashed && last.armed) llama.arm()") with the real
// Watchdog and LlamaCpp classes. Temp folder only (DUET_USER_DATA), no engine, no model, no watcher process.
// Run: node test/runstatecleantest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Watchdog } = require(S + 'watchdog.js');
const { LlamaCpp } = require(S + 'llamacpp.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'runstate-clean-'));
process.env.DUET_USER_DATA = root;
let pid = 1000;
const state = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'run-state.json'), 'utf8'));
const fresh = (name) => { const d = path.join(root, name); fs.mkdirSync(d); return d; };

/** One Duet launch, as main.js does it. act(llama, wd) is what happens during the run; end: 'clean' | 'crash'. */
function launch(dir, act, end) {
  const llama = new LlamaCpp({ dir, getSettings: () => ({ localManualStart: true }) });
  const onFile = path.join(dir, 'update-model-on.json');
  llama.restoreArmed(onFile);                         // main.js: only an update restart leaves this note
  const wd = new Watchdog({ dir, pid: ++pid });
  const last = wd.begin();
  const rearmed = last.crashed && last.armed && !llama.armed;
  if (rearmed) llama.arm();                           // main.js: back on after a crash
  wd.setArmed(llama.armed);
  const a1 = llama.arm.bind(llama); llama.arm = () => { a1(); wd.setArmed(true); };
  const d1 = llama.disarm.bind(llama); llama.disarm = () => { d1(); wd.setArmed(false); };
  act?.(llama, wd);
  if (end === 'clean') wd.markClean();                // before-quit / exit 0
  return { last, rearmed: !!rearmed, armedAfterStart: llama.armed, state: state(dir) };
}

// 1. QA's state, exactly as found: clean quit while the model was on.
{
  const d = fresh('qa');
  fs.writeFileSync(path.join(d, 'run-state.json'), '{"armed":true,"clean":true,"pid":28792,"started":1797384010493}');
  const next = launch(d, null, 'clean');
  ok(next.last.crashed === false && next.last.armed === true, 'next launch after the clean quit reads clean (not a crash) and the leftover armed');
  ok(!next.rearmed && !next.armedAfterStart, 'next launch after the clean quit does not switch the model on');
  ok(next.state.armed === false, 'that launch starts with armed:false in run-state.json (the leftover is cleared)');
}

// 2. A full life cycle: model on, clean quit, next launch, then that launch crashes before the model is touched.
{
  const d = fresh('cycle');
  const run1 = launch(d, (llama) => llama.arm(), 'clean');
  ok(run1.state.armed === true && run1.state.clean === true, 'clean quit with the model on leaves armed:true, clean:true (what QA saw)');
  const run2 = launch(d, null, 'crash');
  ok(!run2.armedAfterStart && run2.state.armed === false && run2.state.clean === false, 'the next launch stays off and crashes with armed:false');
  const run3 = launch(d, null, 'clean');
  ok(run3.last.crashed === true && !run3.rearmed && !run3.armedAfterStart, 'the crash restart of that launch does not switch the model on either');
}

// 3. Control: a crash while the model was on does bring it back on (the feature still works).
{
  const d = fresh('crash');
  launch(d, (llama) => llama.arm(), 'crash');
  const back = launch(d, null, 'clean');
  ok(back.last.crashed && back.rearmed && back.armedAfterStart, 'crash while the model was on: the restart switches it on again');
}

// 4. Control: a crash while the model was off stays off.
{
  const d = fresh('crash-off');
  launch(d, (llama) => { llama.arm(); llama.disarm(); }, 'crash');
  const back = launch(d, null, 'clean');
  ok(back.last.crashed && !back.armedAfterStart, 'crash while the model was off: the restart leaves it off');
}

// 5. The other way the model comes back on: the self-update note. A clean quit does not write it.
{
  const d = fresh('update');
  launch(d, (llama) => llama.arm(), 'clean');
  ok(!fs.existsSync(path.join(d, 'update-model-on.json')), 'a clean quit leaves no update note');
}

fs.rmSync(root, { recursive: true, force: true });
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
