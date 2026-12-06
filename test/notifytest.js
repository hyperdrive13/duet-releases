// Notification policy (directive section 23): report what matters without unnecessary interruption. Run: node test/notifytest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Notifier } = require(S + 'notify.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notify-'));
let t = Date.parse('2026-12-06T14:00:00'); // local time
const shown = [];
let settings = { notifyLevel: 'normal', notifyQuietStart: '22:00', notifyQuietEnd: '07:00', notifyMaxPerHour: 3, notifyDigestMin: 120 };
let n = new Notifier({ dir, now: () => t, getSettings: () => settings, deliver: (x) => shown.push(x) });

// ---- importance ----
ok(n.notify({ kind: 'objective', importance: 'low', title: 'Checkpoint saved', key: 'o1-cp' }).decision === 'digest', 'low importance waits for the digest');
ok(n.notify({ kind: 'objective', importance: 'normal', title: 'Objective done: flashlight app', key: 'o1-done' }).decision === 'now' && shown.length === 1, 'at or above the level it is shown now');
ok(shown[0].title.includes('flashlight') && shown[0].kind === 'objective', 'delivered with its title and kind');

// ---- duplicates ----
ok(n.notify({ kind: 'objective', importance: 'normal', title: 'Objective done: flashlight app', key: 'o1-done' }).decision === 'duplicate' && shown.length === 1, 'the same key within 30 minutes is not shown twice');
t += 31 * 60e3;
ok(n.notify({ kind: 'objective', importance: 'normal', title: 'again', key: 'o1-done' }).decision === 'now', 'after 30 minutes it may show again');

// ---- rate limit ----
n.notify({ kind: 'x', importance: 'normal', title: 'a', key: 'a' });
ok(shown.length === 3, 'up to the hourly limit (3 in the last hour) are shown');
ok(n.notify({ kind: 'x', importance: 'normal', title: 'b', key: 'b' }).decision === 'digest', 'past the hourly limit they wait for the digest');
ok(n.notify({ kind: 'governance', importance: 'critical', title: 'Emergency stop', key: 'stop' }).decision === 'now', 'critical is always shown');

// ---- quiet hours ----
t = Date.parse('2026-12-06T23:30:00');
ok(n.notify({ kind: 'experiment', importance: 'high', title: 'Promoted to beta', key: 'e1' }).decision === 'digest', 'quiet hours hold even high importance');
ok(n.notify({ kind: 'governance', importance: 'critical', title: 'Rolled back an update', key: 'rb' }).decision === 'now', 'critical breaks quiet hours');
t = Date.parse('2026-12-07T06:59:00');
ok(n.inQuiet(), 'quiet hours wrap past midnight');
t = Date.parse('2026-12-07T07:01:00');
ok(!n.inQuiet(), 'and end at the end time');

// ---- digest ----
const before = shown.length;
const d1 = n.digest();
ok(d1 && shown.length === before + 1 && /3|4/.test(shown.at(-1).title) && shown.at(-1).body.includes('Checkpoint saved') && shown.at(-1).body.includes('Promoted to beta'), 'the digest is one notification listing what waited');
ok(n.digest() === null, 'nothing waiting: no digest');
n.notify({ kind: 'x', importance: 'low', title: 'small', key: 'small' });
ok(n.digestDue() === false, 'the digest waits for its interval');
t += 121 * 60e3;
ok(n.digestDue() === true, 'and is due after it');

// ---- settings ----
settings = { ...settings, notifyLevel: 'off' };
ok(n.notify({ kind: 'x', importance: 'high', title: 'h', key: 'h' }).decision === 'logged', 'off: only logged (critical still shown)');
ok(n.notify({ kind: 'governance', importance: 'critical', title: 'stop2', key: 'stop2' }).decision === 'now', 'critical is shown even when off');
settings = { ...settings, notifyLevel: 'high' };
ok(n.notify({ kind: 'x', importance: 'normal', title: 'n', key: 'n2' }).decision === 'digest', 'level high: normal waits');

// ---- log and restart ----
ok(n.recent(50).length >= 12 && n.recent(1)[0].decision, 'every notification is logged with its decision');
n = new Notifier({ dir, now: () => t, getSettings: () => settings, deliver: (x) => shown.push(x) });
ok(n.recent(50).length >= 12 && n.pending().length >= 1, 'the log and waiting items survive a restart');
const bad = new Notifier({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'notify-')), now: () => t, getSettings: () => settings, deliver: () => { throw new Error('no display'); } });
ok(bad.notify({ kind: 'governance', importance: 'critical', title: 'x', key: 'x' }).decision === 'failed', 'a delivery error is recorded, not thrown');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
