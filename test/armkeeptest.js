// A self-update restart keeps the model's on switch as it was: on before the update, on after it. Duet still never
// turns it on by itself (only a creator's earlier choice is restored, once, within 30 minutes). Run: node test/armkeeptest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { LlamaCpp } = require(S + 'llamacpp.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'armkeep-'));
const file = path.join(dir, 'update-model-on.json');
const mk = () => new LlamaCpp({ dir, getSettings: () => ({}) });

let a = mk(); a.arm(); a.rememberArmed(file);
let b = mk();
ok(!b.armed, 'a fresh start is off (manual start)');
ok(b.restoreArmed(file) === true && b.armed, 'after an update restart it is on again if it was on before');
ok(!fs.existsSync(file), 'the note is used once');
let c = mk(); c.restoreArmed(file);
ok(!c.armed, 'a later ordinary restart stays off');

a = mk(); a.rememberArmed(file);
b = mk(); b.restoreArmed(file);
ok(!b.armed, 'off before the update stays off after it');

a = mk(); a.arm(); a.rememberArmed(file);
b = mk(); b.restoreArmed(file, { now: Date.now() + 31 * 60e3 });
ok(!b.armed, 'a note older than 30 minutes is ignored (not an update restart)');

fs.writeFileSync(file, '{broken');
b = mk();
ok(b.restoreArmed(file) === false && !b.armed && !fs.existsSync(file), 'a damaged note is ignored and removed');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
