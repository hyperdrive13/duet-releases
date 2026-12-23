// Brain upgrade regression tests: claim-without-tool-call guard, mobiusBlock scope/agent isolation, and crew atWork accounting.
// Run: DUET_DATA=$(mktemp -d) node test/brain-upgrades.test.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.DUET_DATA) process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-brain-'));
const MEM = await import('../server/memory.js');
const A = await import('../server/agents.js');
const S = await import('../server/seravex.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('ok ', name); }
  else { fail++; console.log('FAIL', name, extra); }
};

// 1. unbackedClaims: catches silent claim-without-tool-call failures
const avail = ['propose_belief', 'save_memory', 'seravex_journal', 'write_file', 'edit_file'];
ok('catches unbacked belief save claim', A.unbackedClaims("I've saved that belief for you.", [], avail).some((m) => m.tools.includes('propose_belief')));
ok('allows belief claim when propose_belief succeeded', A.unbackedClaims("I've saved that belief for you.", ['propose_belief'], avail).length === 0);
ok('ignores negated belief statement', A.unbackedClaims("I did not save that belief because you asked me to wait.", [], avail).length === 0);
ok('catches unbacked memory save claim', A.unbackedClaims("I have saved your preference to memory.", [], avail).some((m) => m.tools.includes('save_memory')));
ok('allows memory claim when save_memory succeeded', A.unbackedClaims("I have saved your preference to memory.", ['save_memory'], avail).length === 0);
ok('catches unbacked journal claim', A.unbackedClaims("I logged this benchmark in the journal.", [], avail).some((m) => m.tools.includes('seravex_journal')));
ok('catches unbacked file edit claim', A.unbackedClaims("I updated server/agents.js with the fix.", [], avail).some((m) => m.tools.includes('write_file')));
ok('allows file edit claim when edit_file succeeded', A.unbackedClaims("I updated server/agents.js with the fix.", ['edit_file'], avail).length === 0);
ok('a lead whose crew wrote the file is not told off', A.unbackedClaims('I updated server/agents.js with the fix.', ['crew_run'], avail).length === 0 && A.unbackedClaims('I have saved your preference to memory.', ['crew_run'], avail).length === 1);
ok('skips claim when tool is not offered to the agent', A.unbackedClaims("I've saved that belief for you.", [], ['read_file']).length === 0);

// 2. mobiusBlock scope & agent_private isolation (3-arg and 4-arg calls)
MEM.addMemory('fact', 'Quantumflux shared architecture note for verification', 'builder', { scope: 'shared' });
MEM.addMemory('fact', 'Quantumflux secret builder scratchpad alpha', 'builder', { scope: 'agent_private' });
MEM.addMemory('fact', 'Quantumflux secret researcher scratchpad beta', 'researcher', { scope: 'agent_private' });
MEM.addMemory('fact', 'Quantumflux ephemeral session token gamma', 'builder', { scope: 'session' });

const builder3 = MEM.mobiusBlock('Quantumflux', 10, { agent: 'builder', scopes: ['shared', 'agent_private'] });
ok('mobiusBlock 3-arg keeps shared memory', builder3.includes('shared architecture note'), builder3);
ok('mobiusBlock 3-arg keeps own agent_private memory', builder3.includes('builder scratchpad alpha'), builder3);
ok('mobiusBlock 3-arg blocks other agent_private memory', !builder3.includes('researcher scratchpad beta'), builder3);
ok('mobiusBlock 3-arg blocks excluded session scope', !builder3.includes('ephemeral session token gamma'), builder3);

const researcher4 = MEM.mobiusBlock('Quantumflux', 10, undefined, { agent: 'researcher', scopes: ['shared', 'agent_private'] });
ok('mobiusBlock 4-arg keeps own agent_private memory', researcher4.includes('researcher scratchpad beta'), researcher4);
ok('mobiusBlock 4-arg blocks other agent_private memory', !researcher4.includes('builder scratchpad alpha'), researcher4);

// 3. atWork() excludes seravex coordinator so max_pods is not starved or deadlocked
S.ensureSeravex();
const seravexPod = A.pods.value.items.find((p) => p.id === 'seravex');
const builderPod = A.pods.value.items.find((p) => p.id === 'builder');
seravexPod.working = 1;
if (builderPod) builderPod.working = 0;
ok('atWork() is 0 when only seravex coordinator is working', A.atWork() === 0, `got ${A.atWork()}`);
if (builderPod) {
  builderPod.working = 2;
  ok('atWork() counts active crew workers without seravex', A.atWork() === 2, `got ${A.atWork()}`);
  builderPod.working = 0;
}
seravexPod.working = 0;

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
