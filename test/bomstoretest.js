// jsonstore: a UTF-8 byte-order mark (Notepad, Windows PowerShell 5.1 Set-Content -Encoding utf8) before otherwise
// valid JSON is not damage: the store must load, not be moved aside as corrupt. Run: node test/bomstoretest.js
const fs = require('fs'); const os = require('os'); const path = require('path');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const { loadJson } = require(path.join(__dirname, '..', 'src', 'jsonstore.js'));
const { Store } = require(path.join(__dirname, '..', 'src', 'store.js'));
const origErr = console.error; console.error = () => {};
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bom store '));
const f = path.join(dir, 'prompts.json');
fs.writeFileSync(f, '\uFEFF[{"id":"p1"}]');
const v = loadJson(f, null);
ok(Array.isArray(v) && v[0]?.id === 'p1', 'loadJson reads JSON that starts with a UTF-8 BOM');
ok(fs.existsSync(f) && !fs.readdirSync(dir).some((n) => n.includes('.corrupt-')), 'a BOM file is not moved aside as damaged');
// chats.json and settings.json saved with a BOM (e.g. edited in Notepad) keep their content on the next start.
const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'bom chats '));
fs.writeFileSync(path.join(d2, 'chats.json'), '\uFEFF[{"id":"c1","title":"keep me","turns":[{"status":"done"}]}]');
fs.writeFileSync(path.join(d2, 'settings.json'), '\uFEFF{"zoom":1.5}');
const s = new Store(d2);
ok(s.chats.length === 1 && s.chats[0].title === 'keep me', 'chats.json with a BOM loads its chats (not an empty list)');
ok(s.settings.zoom === 1.5, 'settings.json with a BOM keeps its settings');
s.flush();
ok(JSON.parse(fs.readFileSync(path.join(d2, 'chats.json'), 'utf8').replace(/^\uFEFF/, '')).length === 1, 'saving afterwards keeps the chats');
// Still damaged: a BOM followed by broken JSON is kept aside as before.
const f3 = path.join(dir, 'broken.json'); fs.writeFileSync(f3, '\uFEFF[{"id":');
ok(loadJson(f3, 'fallback') === 'fallback' && !fs.existsSync(f3), 'a BOM plus broken JSON is still treated as damaged');
console.error = origErr;
fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(d2, { recursive: true, force: true });
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);