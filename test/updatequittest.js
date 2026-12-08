// After an update is applied, Duet closes by itself: at once when no answer is running, after the answer when one
// is, and always before the updater would end it by force (it waits 300 s). Run: node test/updatequittest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const su = require(S + 'selfupdate.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  let quits = 0, busy = false;
  su.setup({ quit: () => { quits++; }, busy: () => busy });

  su.scheduleQuit();
  await sleep(500);
  ok(quits === 0, 'not in the same instant (the reply to the apply call goes out first)');
  await sleep(2200);
  ok(quits === 1, 'with no answer running, Duet closes within seconds (no 5-minute wait and force-kill)');

  busy = true; quits = 0;
  su.scheduleQuit();
  await sleep(4500);
  ok(quits === 0, 'while an answer is running it waits');
  su.onTurnDone();
  await sleep(1800);
  ok(quits === 1, 'and closes right after the answer ends');

  quits = 0;
  let clock = 0;
  su.scheduleQuit(() => clock);
  clock = 271e3; // a turn that never ends
  await sleep(2300);
  ok(quits === 1, 'an answer that runs on is not waited for past 270 s (the updater would force-kill at 300 s)');
  await sleep(2300);
  ok(quits === 1, 'it closes once, not repeatedly');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
