'use strict';
// chats.json can hold entries that are not chats (null) or chats without a turns list: an import from another tool, a
// hand edit, or an older version. The store passed them to the window unchanged, and the window crashed on them:
// boot sorts by updatedAt, currentChat reads c.id, renderThread reads chat.turns.length. Run: node test/chatshapeloadtest.js
const fs = require('fs'); const os = require('os'); const path = require('path'); const vm = require('vm');
const { Store } = require('../src/store.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
console.error = () => {};
(async () => {

const d = fs.mkdtempSync(path.join(os.tmpdir(), 'chat shape load '));
const input = [null, 'text', { id: 'a', title: 'no turns', updatedAt: 3 }, { id: 'b', title: 'turns not a list', turns: { x: 1 } },
  { id: 'c', title: 'good', turns: [{ id: 't1', prompt: 'keep me', entries: [] }], updatedAt: 2 }];
fs.writeFileSync(path.join(d, 'chats.json'), JSON.stringify(input));
const store = new Store(d);
const chats = store.chats;
ok(Array.isArray(chats) && chats.length === input.length, 'entries that are not chat objects are kept in the store (storetest expects that)');
ok(chats.every((c) => !c || typeof c !== 'object' || Array.isArray(c.turns)), 'every chat has a turns list');
const good = chats.find((c) => c && c.id === 'c');
ok(good && good.turns.length === 1 && good.turns[0].prompt === 'keep me', 'a normal chat keeps its turns');
ok(chats.some((c) => c && c.id === 'a') && chats.some((c) => c && c.id === 'b'), 'chats without a usable turns list are kept, not dropped');

// The window, with the chats the store hands it.
const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');
const lines = src.split(/\r?\n/);
function grab(name) {
  const i = lines.findIndex((l) => l.startsWith('function ' + name + '(') || l.startsWith('const ' + name + ' ='));
  if (i < 0) return '// missing ' + name;
  if (lines[i].startsWith('const ') && !lines[i].trimEnd().endsWith('{')) { let k = i; while (!lines[k].trimEnd().endsWith(';')) k++; return lines.slice(i, k + 1).join('\n'); }
  let k = i; while (k < lines.length && lines[k] !== '}' && lines[k] !== '};') k++;
  return lines.slice(i, k + 1).join('\n');
}
const code = ['isSelfChat', 'currentChat', 'renderThread', 'chatOrder'].map(grab).join('\n');
const mkEl = () => ({ innerHTML: '', classList: { toggle() {}, add() {}, remove() {} }, appendChild() {}, setAttribute() {}, dataset: {} });
// The window gets its chats through preload's listChats.
const pre = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.js'), 'utf8');
const line = pre.split(/\r?\n/).find((l) => /^\s*listChats:/.test(l)) || '';
let delivered = JSON.parse(JSON.stringify(chats));
if (/async/.test(line)) {
  const body = line.slice(line.indexOf('listChats:') + 'listChats:'.length).trim().replace(/,$/, '');
  const fn = vm.runInNewContext('(' + body + ')', { ipcRenderer: { invoke: async () => JSON.parse(JSON.stringify(chats)) } });
  delivered = await fn();
}
ok(delivered.every((c) => c && typeof c === 'object'), 'the window receives no entries that are not chats');
const ctx = { console, $: mkEl, state: { chats: delivered, currentId: null, busy: new Map() }, buildTurn: mkEl, autoScroll() {} };
vm.createContext(ctx);
vm.runInContext(code, ctx);
const attempt = (label, expr) => { try { vm.runInContext(expr, ctx); ok(true, label); } catch (e) { ok(false, label + ' (' + e.message + ')'); } };
attempt('boot: picking the newest chat does not throw', "[...state.chats].filter((c) => !isSelfChat(c)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))");
attempt('boot: sorting the sidebar does not throw', "[...state.chats].sort(chatOrder)");
for (const c of ctx.state.chats.filter((c) => c && typeof c === 'object')) {
  ctx.state.currentId = c.id;
  attempt('opening chat ' + c.id + ' does not throw', 'renderThread()');
}
fs.rmSync(d, { recursive: true, force: true });
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL ' + (e && e.stack || e)); process.exit(1); });
