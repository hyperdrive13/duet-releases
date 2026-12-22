/* The Moebius-DNA memory: two strands (continuity = memories, evolution = agents/tasks/tools/skills) linked by
   typed relations, the crossing from knowledge to the capabilities that used it, galaxy branches around the owner
   nucleus, scope rules for agents and the consolidation queue. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-mobius-'));
const M = await import('../server/memory.js');
let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('ok -', name); };

const facts = [
  'The 3090 runs the abliterated Qwen4 model at 183 tokens per second with MTP drafts.',
  'Qwen4 uses sigmoid DeltaNet gates instead of silu gates.',
  'Qwen4 hyper-connections keep four residual streams per token.',
  'The Qwen4 draft head mixes the four streams with its own head mixer.',
  'The owner prefers short answers with accurate numbers.',
  'The node PCs will run Debian with ConnectX network cards.',
  'Debian 12 ships Node 18, the Duet node needs Node 20.',
  'Ventoy holds the Debian installer with the Duet node auto-install.'
];
const ids = facts.map((f) => M.addMemory('fact', f, 'owner').id);

await t('links record knowledge informing action and action producing knowledge', async () => {
  M.graphNode('task', 'tk1', 'speed up Qwen4'); M.graphNode('agent', 'seravex', 'SERAVEX'); M.graphNode('tool', 'engine_bench', 'engine_bench');
  M.graphLink('memory', ids[0], 'informed', 'task', 'tk1', 'seravex');
  M.graphLink('agent', 'seravex', 'ran', 'task', 'tk1', 'seravex');
  M.graphLink('task', 'tk1', 'used', 'tool', 'engine_bench', 'seravex');
  M.graphLink('task', 'tk1', 'used', 'tool', 'engine_bench', 'seravex');   // repeated use counts up, no duplicate link
  const learned = M.addMemory('skill', 'Measure Qwen4 with engine_bench before and after every kernel change.', 'seravex');
  M.graphLink('task', 'tk1', 'learned', 'memory', learned.id, 'seravex');
  const g = M.memoryGraph();
  assert.ok(g.nodes.some((n) => n.kind === 'task' && n.strand === 'evolution'));
  assert.ok(g.nodes.some((n) => n.kind === 'memory' && n.strand === 'continuity'));
  assert.ok(g.edges.some((e) => e.rel === 'informed') && g.edges.some((e) => e.rel === 'learned'));
  assert.equal(g.edges.filter((e) => e.rel === 'used').length, 1);
});

await t('the crossing: a recalled memory brings the tools and agents that worked with it', async () => {
  const caps = M.capabilitiesFor([ids[0]]);
  assert.ok(caps.some((c) => c.kind === 'tool' && c.id === 'engine_bench'));
  assert.ok(caps.some((c) => c.kind === 'agent' && c.id === 'seravex'));
  const block = M.mobiusBlock('how fast does the abliterated Qwen4 run on the 3090', 4);
  assert.match(block, /183 tokens/);
  assert.match(block, /What has worked with this knowledge before: .*engine_bench/);
});

await t('galaxy: memories settle into arms around the owner nucleus; recall brings arm-mates', async () => {
  const placed = M.growBranches();
  assert.ok(placed >= 3, `placed ${placed}`);
  const arm = M.branchOf(ids[1]);
  assert.ok(arm, 'a Qwen4 memory joined an arm');
  assert.ok(M.branchMates(arm, 5).length >= 2);
  const g = M.memoryGraph();
  assert.ok(g.edges.some((e) => e.rel === 'arm' && e.a === 'owner:nucleus'));
});

await t('agents never see another agent private memory', async () => {
  M.addMemory('fact', 'Builder private scratch: the Qwen4 kernel trick is in progress.', 'builder', { scope: 'agent_private' });
  const own = M.recall('Qwen4 kernel trick scratch', 5, { agent: 'builder' }).map((m) => m.text).join(' ');
  const other = M.recall('Qwen4 kernel trick scratch', 5, { agent: 'tester' }).map((m) => m.text).join(' ');
  assert.match(own, /scratch/);
  assert.doesNotMatch(other, /scratch/);
});

await t('inversion: episodes wait for consolidation, then link to the knowledge made from them', async () => {
  const e1 = M.addMemory('episode', 'Owner and agent tuned the Qwen4 engine to 183 tok/s.', 'mind').id;
  assert.ok(M.unconsolidated(10).some((e) => e.id === e1));
  const fact = M.addMemory('semantic', 'Qwen4 decodes at 183 tok/s on this PC.', 'consolidator').id;
  M.markConsolidated([e1], [fact]);
  assert.ok(!M.unconsolidated(10).some((e) => e.id === e1));
  // the episode now travels with its fact in recall (one hop along the graph)
  const hits = M.recall('Qwen4 decodes tok/s on this PC', 3).map((m) => m.id);
  assert.ok(hits.includes(fact));
});

console.log(`\n${passed} passed, 0 failed`);
process.exit(0);
