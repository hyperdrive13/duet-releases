// Crash restart and run state (src/watchdog.js), the main-process log (src/mainlog.js).
// The real watcher script runs against a stand-in process: a crash restarts, a clean quit does not, the loop limit
// holds. Windows only for the watcher part. Run: node test/watchdogtest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'), path = require('path'), os = require('os');
const { spawn } = require('child_process');
const { Watchdog } = require(S + 'watchdog.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'duet-wd-'));

(async () => {
  // ---- run state ----
  const d = tmp();
  let w = new Watchdog({ dir: d, pid: 111 });
  ok(w.begin().crashed === false, 'first run: nothing crashed');
  w.setArmed(true);
  w = new Watchdog({ dir: d, pid: 222 });
  let last = w.begin();
  ok(last.crashed && last.armed && last.prevPid === 111, 'a run that ended without a clean quit while the model was on is reported as such');
  w.setArmed(false); w.markClean();
  last = new Watchdog({ dir: d, pid: 333 }).begin();
  ok(!last.crashed, 'a clean quit is not a crash');
  fs.writeFileSync(path.join(d, 'run-state.json'), '{damaged');
  ok(new Watchdog({ dir: d }).begin().crashed === false, 'a damaged state file is treated as a first run');

  // ---- main log ----
  const logFile = path.join(d, 'duet-main.log');
  const fake = { log() {}, info() {}, warn() {}, error() {} };
  require(S + 'mainlog.js').install(logFile, { target: fake, maxBytes: 600 });
  fake.error('boom', { a: 1 });
  ok(/error boom \{ a: 1 \}/.test(fs.readFileSync(logFile, 'utf8')), 'console output reaches the log file with its level');
  for (let i = 0; i < 20; i++) fake.log(`line ${i} ${'x'.repeat(40)}`);
  ok(fs.existsSync(logFile.replace(/\.log$/, '.1.log')) && fs.statSync(logFile).size <= 600, 'a full log moves to .1.log');

  if (process.platform !== 'win32') { console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); }

  // ---- the watcher script, for real ----
  const launch = async (cmd) => { const c = spawn(cmd, { shell: true, windowsHide: true, stdio: 'ignore' }); return c.pid; };
  const restarted = path.join(d, 'restarted.txt');
  const stand = () => spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 600000)'], { stdio: 'ignore' });
  const cmd = process.env.ComSpec || 'cmd.exe';
  const watcher = (pid) => new Watchdog({ dir: d, pid, exe: cmd, args: ['/c', `echo x>>"${restarted}"`], launch, name: 'no-such-duet-process' });

  // crash: the stand-in is killed without a clean marker
  let p = stand();
  let wd = watcher(p.pid); wd.begin();
  let wpid = await wd.watch();
  ok(wpid > 0, 'the watcher starts');
  await sleep(2500); p.kill();
  for (let i = 0; i < 40 && !fs.existsSync(restarted); i++) await sleep(500);
  ok(fs.existsSync(restarted), 'after a crash it starts Duet again');

  // clean quit: no restart
  fs.rmSync(restarted, { force: true });
  p = stand(); wd = watcher(p.pid); wd.begin(); await wd.watch();
  await sleep(2500); wd.markClean(); p.kill();
  await sleep(9000);
  ok(!fs.existsSync(restarted), 'after a clean quit it does not');

  // loop limit: 3 restarts in 10 minutes, then it gives up
  fs.writeFileSync(path.join(d, 'watchdog-restarts.txt'), `${Math.floor(Date.now() / 1000) - 10}
${Math.floor(Date.now() / 1000) - 5}
`);
  p = stand(); wd = watcher(p.pid); wd.begin(); await wd.watch(); await sleep(2500); p.kill();
  for (let i = 0; i < 40 && !fs.existsSync(restarted); i++) await sleep(500);
  ok(fs.existsSync(restarted), 'the third restart in 10 minutes still happens');
  fs.rmSync(restarted, { force: true });
  p = stand(); wd = watcher(p.pid); wd.begin(); await wd.watch(); await sleep(2500); p.kill();
  await sleep(9000);
  ok(!fs.existsSync(restarted) && /giving up/.test(fs.readFileSync(path.join(d, 'watchdog.log'), 'utf8')), 'a fourth does not (no restart loop), and the log says why');

  try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* in use */ }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
