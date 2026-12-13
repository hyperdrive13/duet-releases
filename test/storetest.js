// Store: settings and chats survive odd or damaged files without stopping Duet from starting. Run: node test/storetest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Store } = require(S + 'store.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'store-'));
const make = (dir) => { try { return new Store(dir); } catch (e) { return e; } };

let dir = tmp();
let s = make(dir);
ok(s instanceof Store && Array.isArray(s.chats) && s.chats.length === 0, 'a fresh folder starts with no chats');
ok(s.settings.defaultMode === 'collaborate', 'defaults are filled in');

dir = tmp();
fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([
  { id: 'a', turns: [{ status: 'running', entries: [{ status: 'running' }, { status: 'done' }] }, { status: 'done', entries: [] }] },
]));
s = make(dir);
ok(s instanceof Store && s.chats[0].turns[0].status === 'stopped' && s.chats[0].turns[0].entries[0].status === 'stopped' && s.chats[0].turns[0].entries[1].status === 'done', 'turns running at the last close are marked stopped');

dir = tmp();
fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify([{ id: 'no-turns' }, null, { id: 'b', turns: [{ status: 'running' }] }]));
s = make(dir);
ok(s instanceof Store, 'a chat without turns, a null chat, or a turn without entries does not stop Duet starting');
ok(s instanceof Store && s.chats.length === 3 && s.chats[2].turns[0].status === 'stopped', 'the other chats are kept and still cleaned up');

dir = tmp();
fs.writeFileSync(path.join(dir, 'chats.json'), JSON.stringify({ not: 'a list' }));
s = make(dir);
ok(s instanceof Store && Array.isArray(s.chats) && s.chats.length === 0, 'chats.json that is not a list starts with no chats');
ok(fs.readdirSync(dir).some((f) => f.startsWith('chats.json.damaged-')), 'and the odd file is kept beside it, so the next save cannot lose it');

dir = tmp();
fs.writeFileSync(path.join(dir, 'settings.json'), 'null');
s = make(dir);
ok(s instanceof Store && s.settings.defaultMode === 'collaborate', 'settings.json holding null falls back to the defaults');

dir = tmp();
fs.writeFileSync(path.join(dir, 'chats.json'), '{broken');
s = make(dir);
ok(s instanceof Store && s.chats.length === 0 && fs.readdirSync(dir).some((f) => f.startsWith('chats.json.damaged-')), 'a damaged chats.json is kept as a copy and Duet starts empty');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
