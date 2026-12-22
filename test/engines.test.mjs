// One engine system: `node test/engines.test.mjs` (temporary data folder; model files only when they are on this PC).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir = process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-engines-'));
const E = await import('../server/engines.js');
const G = await import('../server/guard.js');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('ok ', name); } else { fail++; console.log('FAIL', name, extra); } };

// small GGUF headers written here
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; }, u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const str = (s) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
const gguf = (file, kv) => { const ks = Object.entries(kv); fs.writeFileSync(path.join(dir, file), Buffer.concat([Buffer.from('GGUF'), u32(3), u64(0), u64(ks.length), ...ks.flatMap(([k, v]) => [str(k), ...(typeof v === 'string' ? [u32(8), str(v)] : Array.isArray(v) ? [u32(9), u32(8), u64(v.length), ...v.map(str)] : [u32(4), u32(v)])])])); return path.join(dir, file); };
const moe = gguf('moe.gguf', { 'general.architecture': 'qwen3moe', 'general.tags': ['a', 'bb'], 'qwen3moe.context_length': 262144, 'qwen3moe.block_count': 48, 'qwen3moe.expert_count': 128 });
const next = gguf('next.gguf', { 'general.architecture': 'qwen35moe', 'qwen35moe.block_count': 41, 'qwen35moe.context_length': 262144 });
const odd = gguf('odd.gguf', { 'general.architecture': 'gemma4' });
const eye = gguf('x-mmproj-BF16.gguf', { 'general.architecture': 'clip' });
const i = E.inspect(moe);
ok('the header tells what a model is', i.arch === 'qwen3moe' && i.ctx === 262144 && i.layers === 48 && i.experts === 128, JSON.stringify(i));
const f = E.fit(moe, { freeRam: 40 });
ok('a model both engines know goes to the GPU first', f.gpu && f.cpu && f.best === 'gpu');
ok('a model only the GPU engine knows', E.fit(next, { freeRam: 40 }).gpu && !E.fit(next, { freeRam: 40 }).cpu);
ok('an unknown model says why', E.fit(odd).best === null && /gemma4/.test(E.fit(odd).why));
ok('the vision part of a model is recognised', E.fit(eye).best === null && /vision/.test(E.fit(eye).why));
ok('no room in RAM: not on the CPU', E.fit(moe, { freeRam: 5 }).cpu === false);
let err = ''; try { await E.placeModel({ model: odd }); } catch (e) { err = e.message; }
ok('loading an unknown model is refused with the reason', /gemma4/.test(err));
fs.writeFileSync(path.join(dir, 'not.gguf'), 'hello world'); err = ''; try { E.inspect(path.join(dir, 'not.gguf')); } catch (e) { err = e.message; }
ok('a file that is not a model is refused', /not a GGUF/.test(err));

// where jobs go (no GPU model is loaded in this test)
ok('no GPU model and no CPU model: nothing to stand in', E.standIn() === false && E.whereTo({}) === 'gpu');
await G.setGuard({ model: moe, helper: true, enabled: true });
ok('no GPU model: the CPU model stands in', E.standIn() && E.whereTo({}) === 'cpu');
await G.setGuard({ enabled: false });
ok('switched off: it does not', E.whereTo({}) === 'gpu');
const long = 'x'.repeat(30000);
const c = E.forCpu([{ role: 'system', content: `# Tools\nAvailable tools\n${long}` }, { role: 'user', content: `${long} Task: what is 2+2?` }]);
ok('the CPU model gets a short prompt with the question in it', c.reduce((a, m) => a + m.content.length, 0) < 8000 && c.at(-1).content.endsWith('what is 2+2?') && !c[0].content.includes('xxx'));

const real = 'D:\\Models\\cpu\\Huihui-Qwen3-30B-A3B-Instruct-2507-abliterated\\Huihui-Qwen3-30B-A3B-Instruct-2507-abliterated.Q4_K_M.gguf';
if (fs.existsSync(real)) { const t = performance.now(); const r = E.inspect(real); ok(`a real 17 GB file is read in ${Math.round(performance.now() - t)} ms`, r.arch === 'qwen3moe' && r.experts === 128 && performance.now() - t < 800); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
