// Attachments: two files with the same name saved in the same millisecond both survive. Run: node test/attachmentstest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Attachments } = require(S + 'attachments.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'att-'));
const a = new Attachments(ws);
const realNow = Date.now; Date.now = () => 1700000000000; // every save lands in the same millisecond
const one = a.saveBytes('chat1', 'shot.png', Buffer.from('first'));
const two = a.saveBytes('chat1', 'shot.png', Buffer.from('second'));
const src = path.join(ws, 'shot.png'); fs.writeFileSync(src, 'third');
const three = a.saveFile('chat1', src);
Date.now = realNow;
ok(one.file !== two.file && two.file !== three.file && one.file !== three.file, 'each save gets its own file');
ok(fs.readFileSync(one.path, 'utf8') === 'first' && fs.readFileSync(two.path, 'utf8') === 'second' && fs.readFileSync(three.path, 'utf8') === 'third', 'no save overwrites an earlier one');
ok(one.name === 'shot.png' && two.name === 'shot.png' && three.name === 'shot.png', 'the shown name is still the original name');
ok(a.resolve('chat1', two.file) === two.path, 'each one resolves for duet-attach://');
ok((() => { try { a.saveBytes('../x', 'a.txt', Buffer.from('x')); return false; } catch { return true; } })(), 'a bad chat id is refused');
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
