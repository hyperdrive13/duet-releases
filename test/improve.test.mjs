// Engine improvement loop rules: `node test/improve.test.mjs` (temporary data folder, no model needed).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-improve-'));
const I = await import('../server/improve.js');
const M = await import('../server/mind.js');
const T = await import('../server/seravex-tools.js');
const S = await import('../server/skills.js');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('ok ', name); } else { fail++; console.log('FAIL', name, extra); } };

const base = { answers: ['a', 'b', 'c'], decode: [200, 180, 190], prompt: [2000] };
const like = (f, o = {}) => ({ ...base, decode: base.decode.map((v) => v * f), ...o });
ok('faster with identical answers is kept', I.judge(base, like(1.1)).keep);
ok('faster with one changed answer is put back', !I.judge(base, like(1.5, { answers: ['a', 'x', 'c'] })).keep);
ok('a gain inside the noise is put back', !I.judge(base, like(1.02)).keep);
ok('one lucky prompt does not decide', !I.judge(base, { ...base, decode: [400, 180, 190] }).keep);
ok('a gain the old setting also shows afterwards is drift', !I.judge(base, like(1.3), like(1.29)).keep);
ok('a gain over the old setting before and after is kept', I.judge(base, like(1.2), like(1.03)).keep);
ok('faster replies that cost much prompt speed are put back', !I.judge(base, like(1.1, { prompt: [1500] })).keep);
ok('faster prompts at the same reply speed are kept', I.judge(base, like(1, { prompt: [2300] })).keep);
ok('nothing measured is put back', !I.judge({ answers: [], decode: [], prompt: [] }, { answers: [], decode: [9], prompt: [9] }).keep);

ok('the VRAM reserve can not be tuned', !('vram_reserve_gb' in I.KNOBS));
const cur = M.settings();
const opts = I.untried('x.gguf', cur);
ok('the current values are not proposed again', !opts.some((o) => String(cur[o.setting]) === String(o.value)));
ok('a listed proposal is accepted', I.parseProposal('Sure: {"setting":"core_chunk","value":4096,"why":"bigger"}', opts)?.value === 4096);
ok('an invented value is refused', I.parseProposal('{"setting":"core_chunk","value":99999}', opts) === null);
ok('an invented setting is refused', I.parseProposal('{"setting":"vram_reserve_gb","value":0.5}', opts) === null);
ok('text without JSON is refused', I.parseProposal('raise everything', opts) === null);

const r = await T.engineTune('{"vram_reserve_gb": 1}');
ok('the agent can not lower the VRAM reserve under the limit', r.isError && Number(M.settings().vram_reserve_gb) >= I.MIN_VRAM_RESERVE, JSON.stringify(r));
ok('without a model a cycle does nothing', Boolean((await I.improveOnce()).skipped));

const names = (q) => S.relevantSkills(q, null, 3).map((s) => s.slug || s.name);
ok('a question about the system finds the system map', names('How does Duet Matrix work from the back end to the front end?').includes('duet-system-map'), names('How does Duet Matrix work from the back end to the front end?').join());
ok('a security question finds the security map', names('How does the network guard block attacks on my friend site?').includes('duet-security-map'), names('How does the network guard block attacks on my friend site?').join());
ok('an engine speed request finds the engine skill', names('Make the Duet inference engine faster, improve tokens per second decode').includes('duet-engine-improve'), names('Make the Duet inference engine faster, improve tokens per second decode').join());
ok('a plain question finds none of them', !names('What is the capital of Australia?').some((n) => n.startsWith('duet-')));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
