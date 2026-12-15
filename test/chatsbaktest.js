// store: when chats.json is damaged AND cannot be moved aside (locked by antivirus, OneDrive or an editor), the chats
// come back from chats.json.bak, but the next save copied the damaged chats.json over that .bak. If the save then
// fails too (the file is still locked), the last good copy is gone. Run: node test/chatsbaktest.js
const fs = require('fs'); const os = require('os'); const path = require('path');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const { Store } = require(path.join(__dirname, '..', 'src', 'store.js'));
const origErr = console.error; console.error = () => {};
const good = '[{"id":"c1","title":"keep me","turns":[{"status":"done"}]}]';
const damaged = '[{"id":"c1","title":"keep me","tur';

// 1. Damaged chats.json that stays in place (rename fails), and the save fails too.
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'chats bak '));
const cf = path.join(d, 'chats.json');
fs.writeFileSync(cf, damaged); fs.writeFileSync(cf + '.bak', good);
const realRename = fs.renameSync;
fs.renameSync = (a, b) => { if (path.resolve(a) === path.resolve(cf) || path.resolve(b) === path.resolve(cf)) { const e = new Error('EBUSY: locked'); e.code = 'EBUSY'; throw e; } return realRename(a, b); };
try {
  const s = new Store(d);
  ok(s.chats.length === 1 && s.chats[0].title === 'keep me', 'damaged chats.json: the chats are restored from chats.json.bak');
  try { s.write(s.chatsFile, s.chats); } catch { /* locked: save fails */ }
} finally { fs.renameSync = realRename; }
ok(fs.readFileSync(cf + '.bak', 'utf8') === good, 'a save does not copy the damaged chats.json over the last good chats.json.bak');

// 2. Normal case: a good chats.json is still copied to chats.json.bak before it is replaced.
const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'chats bak ok '));
fs.writeFileSync(path.join(d2, 'chats.json'), good);
const s2 = new Store(d2);
s2.chats.push({ id: 'c2', title: 'new', turns: [] });
s2.write(s2.chatsFile, s2.chats);
ok(fs.existsSync(path.join(d2, 'chats.json.bak')) && fs.readFileSync(path.join(d2, 'chats.json.bak'), 'utf8') === good, 'a good chats.json is still kept as chats.json.bak before the save');
console.error = origErr;
fs.rmSync(d, { recursive: true, force: true }); fs.rmSync(d2, { recursive: true, force: true });
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
