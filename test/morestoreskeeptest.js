'use strict';
// Stores that read their JSON directly: a damaged file (power cut mid-save) or one saved with a UTF-8 BOM was read as
// empty, and the next save wrote over it with no copy. Each damaged or BOM file must now survive the next save, either
// loaded or kept aside as <file>.corrupt-<time>. Run: node test/morestoreskeeptest.js
const fs = require('fs'); const os = require('os'); const path = require('path');
const S = '../src/';
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
console.error = () => {};
const cases = [
  ['galaxy.json', (d) => { const g = new (require(S + 'galaxy.js').Galaxy)({ dir: d }); g.save(); }, '{"stars":{"keepme":{"uses":9}},"pinned":{"keepme":true}}'],
  ['evolution.json', (d) => { const e = new (require(S + 'evolve.js').Evolution)({ dir: d, getSettings: () => ({}), saveSettings: () => {} }); e.save(); }, '{"rules":[{"text":"keepme"}]}'],
  ['handoffs.json', (d) => { const h = new (require(S + 'handoff.js').Handoff)({ dataDir: d, getSettings: () => ({}), brainDir: d, emit: () => {} }); h.log.push({ x: 1 }); fs.writeFileSync(h.logFile, JSON.stringify(h.log)); }, '[{"note":"keepme"}]'],
  ['chat-memory-queue.json', (d) => { const c = new (require(S + 'chat-memory.js').ChatMemory)({ dir: d, brain: {}, ask: async () => '', getSettings: () => ({}) }); c.save(); }, '[{"text":"keepme"}]'],
  ['skill-registry.json', (d) => { const r = new (require(S + 'skillreg.js').SkillRegistry)({ file: path.join(d, 'skill-registry.json'), list: () => [] }); r.save(); }, '{"reviews":{"keepme":{"ok":true}},"activations":[],"counts":{}}'],
  ['patches.json', (d) => { const l = new (require(S + 'live-ui.js').LiveUI)({ dir: d, getWin: () => null, getSettings: () => ({}), onChange: () => {} }); l.save(); }, '{"keepme":{"css":"x"}}'],
];
for (const [name, run, good] of cases) {
  for (const [label, body] of [['damaged', good.slice(0, -1)], ['with a UTF-8 BOM', '\uFEFF' + good]]) {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stores keep '));
    fs.writeFileSync(path.join(d, name), body);
    run(d);
    const survives = fs.readdirSync(d).some((n) => (n === name || n.startsWith(name + '.corrupt-')) && fs.readFileSync(path.join(d, n), 'utf8').includes('keepme'));
    ok(survives, name + ' ' + label + ' survives the next save (loaded or kept aside)');
    fs.rmSync(d, { recursive: true, force: true });
  }
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'stores ok '));
  fs.writeFileSync(path.join(d, name), good);
  run(d);
  ok(fs.readFileSync(path.join(d, name), 'utf8').includes('keepme'), name + ' normal file still loads and is kept on save');
  fs.rmSync(d, { recursive: true, force: true });
}
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
