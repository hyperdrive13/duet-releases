
// integration: a good chats.json saved with a UTF-8 BOM must still be copied to chats.json.bak before a save.
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Store } = require(path.join(__dirname, '..', 'src', 'store.js'));
const origErr = console.error; console.error = () => {};
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const good = '\uFEFF[{"id":"c1","title":"keep me","turns":[{"status":"done"}]}]';
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'chats bak bom '));
fs.writeFileSync(path.join(d, 'chats.json'), good);
const s = new Store(d);
s.chats.push({ id: 'c2', title: 'new', turns: [] });
s.write(s.chatsFile, s.chats);
const bak = path.join(d, 'chats.json.bak');
ok(fs.existsSync(bak) && fs.readFileSync(bak, 'utf8') === good, 'a good chats.json with a BOM is kept as chats.json.bak before the save');
console.error = origErr; fs.rmSync(d, { recursive: true, force: true });
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
