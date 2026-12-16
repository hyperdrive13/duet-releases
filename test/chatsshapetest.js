// store: a chats.json that is valid JSON but not a list of chats (e.g. {"chats":[...]}) is kept aside as damaged,
// but unlike a syntactically damaged file it did not fall back to the last-good chats.json.bak: the chats started
// empty and the next save wrote []. Run: node test/chatsshapetest.js
const fs = require('fs'); const os = require('os'); const path = require('path');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const { Store } = require(path.join(__dirname, '..', 'src', 'store.js'));
const origErr = console.error; console.error = () => {};
const good = '[{"id":"c1","title":"keep me","turns":[{"status":"done"}]}]';

const d = fs.mkdtempSync(path.join(os.tmpdir(), 'chats shape '));
fs.writeFileSync(path.join(d, 'chats.json'), '{"chats":[{"id":"c1"}]}');
fs.writeFileSync(path.join(d, 'chats.json.bak'), good);
const s = new Store(d);
ok(s.chats.length === 1 && s.chats[0].title === 'keep me', 'chats.json that is not a list: the chats are restored from chats.json.bak');
ok(fs.readdirSync(d).some((f) => f.startsWith('chats.json.corrupt-')), 'the not-a-list file is still kept aside for recovery');
s.flush();
ok(JSON.parse(fs.readFileSync(path.join(d, 'chats.json'), 'utf8')).length === 1, 'saving afterwards keeps the restored chats');

// Without a .bak it still starts empty, as before.
const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'chats shape nobak '));
fs.writeFileSync(path.join(d2, 'chats.json'), '{"chats":[]}');
ok(new Store(d2).chats.length === 0, 'not a list and no .bak: starts empty');
// A damaged .bak is not used.
const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'chats shape badbak '));
fs.writeFileSync(path.join(d3, 'chats.json'), 'null');
fs.writeFileSync(path.join(d3, 'chats.json.bak'), '[{"id":');
ok(new Store(d3).chats.length === 0, 'not a list and a damaged .bak: starts empty');
console.error = origErr;
for (const x of [d, d2, d3]) fs.rmSync(x, { recursive: true, force: true });
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
