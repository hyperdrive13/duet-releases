// Main log: the size limit counts bytes, so non-ASCII text cannot push the file past it. Run: node test/mainlogtest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { install } = require(S + 'mainlog.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mainlog-'));
const file = path.join(dir, 'duet-main.log');
const target = { log() {}, info() {}, warn() {}, error() {} };
const maxBytes = 400;
install(file, { maxBytes, target });
let biggest = 0;
for (let i = 0; i < 40; i++) { target.log('é'.repeat(40) + ' ' + i); biggest = Math.max(biggest, fs.statSync(file).size); }
ok(biggest <= maxBytes, `the log never grows past maxBytes (largest ${biggest} of ${maxBytes})`);
ok(fs.existsSync(path.join(dir, 'duet-main.1.log')), 'it rotates to duet-main.1.log');
ok(fs.readFileSync(file, 'utf8').includes(' 39'), 'the newest line is in the current log');
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
