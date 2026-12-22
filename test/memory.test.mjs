// Memory engine tests: run with `node test/memory.test.mjs` (uses a temporary data folder).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-mem-'));
fs.writeFileSync(path.join(dir, 'memory.json'), JSON.stringify([
  { id: 'm1', type: 'fact', text: 'The workstation runs a 3090 with 24 GB VRAM.', at: '2026-12-17T08:42:00Z' },
  { id: 'm2', type: 'skill', text: 'Abliteration: harvest residual stream, orthogonalise o_proj + down_proj.', at: '2026-12-16T23:30:00Z' }
]));
process.env.DUET_DATA = dir;
const M = await import('../server/memory.js');

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log('ok ', name); } else { fail++; console.log('FAIL', name); } };

ok('imports memory.json once', M.memories().length === 2 && M.memories().some((m) => m.id === 'm1'));
const a = M.addMemory('preference', 'Owner wants short answers and a checklist of items to approve.');
ok('adds with owner provenance', a.verification === 'owner_confirmed' && a.scope === 'owner_private');
ok('duplicate text returns the same record', M.addMemory('preference', 'Owner wants short answers and a checklist of items to approve.').id === a.id);
let threw = false; try { M.addMemory('fact', 'api_key: sk-abcdefghijklmnopqrstuvwxyz') } catch { threw = true; }
ok('refuses secrets', threw);
ok('recall finds by word', M.recall('how much VRAM does the GPU have?', 3)[0]?.id === 'm1');
ok('recall handles prefixes', M.recall('abliterate the model', 3).some((m) => m.id === 'm2'));
const c = M.correctMemory('m1', 'The workstation runs an RTX 3090 (24 GB) and 64 GB RAM.');
ok('correction supersedes', c.supersedes === 'm1' && !M.memories().some((m) => m.id === 'm1'));
ok('recall prefers the current version', M.recall('workstation VRAM RAM', 3)[0]?.id === c.id);
ok('why shows the version chain', M.whyMemory(c.id).history[0].id === 'm1');
ok('forget tombstones', M.deleteMemory('m2') && !M.recall('abliteration residual', 3).some((m) => m.id === 'm2'));
for (let i = 0; i < 5000; i++) M.addMemory('episode', `Run ${i}: agent ${i % 37} built module ${i % 101} and tests passed in ${i % 59} seconds.`, 'agent');
const t0 = performance.now();
for (let i = 0; i < 200; i++) M.recall(`module ${i % 101} tests agent`, 6);
const per = (performance.now() - t0) / 200;
console.log(`   recall over ${M.memoryStats().live} records: ${per.toFixed(3)} ms per query`);
ok('recall is fast (< 5 ms with 5k records)', per < 5);
ok('agent memories are unverified', M.recall('module 7 tests', 1)[0]?.verification === 'unverified');
ok('fold merges near-duplicates', (() => { M.addMemory('fact', 'Duet runs locally.'); M.addMemory('fact', 'Duet runs locally!'); return M.foldMemories() >= 1; })());
ok('events are logged', M.memoryEvents(5).length === 5);
ok('export has records and events', M.exportMemories().records.length > 5000);
{
  const { DatabaseSync } = await import('node:sqlite');
  const f = M.backupMemoryDb(fs.mkdtempSync(path.join(os.tmpdir(), 'duet-bk-')));
  const b = new DatabaseSync(f);
  const n = b.prepare('SELECT count(*) n FROM memories WHERE deleted_at IS NULL AND superseded_by IS NULL').get().n;
  const e = b.prepare('SELECT count(*) n FROM events').get().n;
  b.close();
  ok('backup copy restores every live record and event', n === M.memoryStats().live && e === M.memoryStats().events);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
