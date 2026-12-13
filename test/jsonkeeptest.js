// jsonstore: a damaged store that cannot be moved aside (locked by antivirus, OneDrive or an editor on Windows) must
// still be kept as a copy, so the next save cannot overwrite the only version. Run: node test/jsonkeeptest.js
const fs = require('fs'); const os = require('os'); const path = require('path');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const { loadJson } = require(path.join(__dirname, '..', 'src', 'jsonstore.js'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'json keep '));
const file = path.join(dir, 'chats.json');
const damaged = '[{"id":"c1","title":"precious chat"'; // cut off mid-save
fs.writeFileSync(file, damaged);
const realRename = fs.renameSync;
fs.renameSync = () => { const e = new Error('EBUSY: resource busy or locked'); e.code = 'EBUSY'; throw e; };
const origErr = console.error; console.error = () => {};
let v;
try { v = loadJson(file, []); } finally { fs.renameSync = realRename; console.error = origErr; }
ok(Array.isArray(v) && v.length === 0, 'a damaged store loads as the fallback');
const kept = fs.readdirSync(dir).filter((f) => f.startsWith('chats.json.corrupt-'));
ok(kept.length === 1, 'a .corrupt-<time> copy is kept even though the file could not be moved');
ok(kept.length === 1 && fs.readFileSync(path.join(dir, kept[0]), 'utf8') === damaged, 'the copy holds the damaged contents byte for byte');
// The normal case still moves it aside.
const f2 = path.join(dir, 'settings.json'); fs.writeFileSync(f2, '{bad'); console.error = () => {};
loadJson(f2, {}); console.error = origErr;
ok(!fs.existsSync(f2) && fs.readdirSync(dir).some((f) => f.startsWith('settings.json.corrupt-')), 'an unlocked damaged file is still moved aside');
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
