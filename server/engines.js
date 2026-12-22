/* One engine system. Duet has two inference engines, and everything above this file sees one:

     GPU  Duet Core 2 (engine/duet, CUDA)      the main model: replies, agents, tools, research
     CPU  duet-cpu (engine/duet-rs, Rust)      the helper model: memory, summaries, guard, reviews, stand-in

   This file knows what every model file is (it reads the GGUF header), which engine can run it, what fits, and loads it
   there. Requests go through providers.js, which asks here where a job should run:
     - replies run on the GPU; while a model is being loaded they wait for it;
     - when no GPU model is loaded or it failed, the CPU model answers, so a chat never hits a dead end;
     - small background jobs run on the CPU while the GPU is busy with a reply, instead of queueing behind it.
   The PyTorch engine (engine/host.py kind hf) stays the way in for other Hugging Face models on the GPU. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { audit } from './core.js';
import { hostStatus, loadModel, unloadModel } from './host.js';
import { cpuInfo, publicGuard, setGuard } from './guard.js';

const GPU_ARCH = new Set(['qwen35moe', 'qwen35', 'qwen4exp', 'llama', 'mistral', 'qwen2', 'qwen3', 'qwen3moe', 'qwen2moe', 'mixtral']);
const CPU_ARCH = new Set(['qwen3moe', 'qwen3', 'qwen2', 'llama', 'mistral']);

/* The header of a GGUF file: { arch, name, ctx, layers, experts, gb, split }. Reads only its first megabytes. */
const seen = new Map();
export function inspect(file) {
  const st = fs.statSync(file); const key = `${file}|${st.size}|${st.mtimeMs}`;
  if (seen.has(key)) return seen.get(key);
  const fd = fs.openSync(file, 'r'); let buf = Buffer.alloc(Math.min(st.size, 1 << 20));
  const m = {};
  try {
    fs.readSync(fd, buf, 0, buf.length, 0);
    if (buf.toString('latin1', 0, 4) !== 'GGUF') throw new Error('not a GGUF file');
    let p = 0;
    const need = (n) => { while (p + n > buf.length) { if (buf.length >= st.size || buf.length > (256 << 20)) throw new Error('GGUF header cut short'); const b = Buffer.alloc(Math.min(st.size, buf.length * 4)); fs.readSync(fd, b, 0, b.length, 0); buf = b; } };
    const u32 = () => { need(4); const v = buf.readUInt32LE(p); p += 4; return v; };
    const u64 = () => { need(8); const v = Number(buf.readBigUInt64LE(p)); p += 8; return v; };
    const str = (keep) => { const n = u64(); need(n); const v = keep ? buf.toString('utf8', p, p + n) : ''; p += n; return v; };
    const W = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };
    const val = (t, keep) => {
      if (t === 8) return str(keep);
      if (t === 9) { const et = u32(), n = u64(); if (et === 8 || et === 9) { for (let i = 0; i < n; i++) val(et, false); } else { need(W[et] * n); p += W[et] * n; } return null; }
      need(W[t]); const q = p; p += W[t];
      return { 0: () => buf.readUInt8(q), 1: () => buf.readInt8(q), 2: () => buf.readUInt16LE(q), 3: () => buf.readInt16LE(q), 4: () => buf.readUInt32LE(q), 5: () => buf.readInt32LE(q), 6: () => buf.readFloatLE(q), 7: () => buf[q] !== 0, 10: () => Number(buf.readBigUInt64LE(q)), 11: () => Number(buf.readBigInt64LE(q)), 12: () => buf.readDoubleLE(q) }[t]();
    };
    u32(); u32(); u64(); const nk = u64();
    for (let i = 0; i < nk; i++) { const k = str(true); const t = u32(); const v = val(t, true); if (v !== null) m[k] = v; if (k.startsWith('tokenizer.') && m['general.architecture'] && m[`${m['general.architecture']}.block_count`]) break; }
  } finally { fs.closeSync(fd); }
  const a = m['general.architecture'] || '';
  let gb = st.size / 2 ** 30; const sp = file.match(/^(.*)-\d{5}-of-(\d{5})\.gguf$/i);
  if (sp) { gb = 0; for (let i = 1; i <= Number(sp[2]); i++) { try { gb += fs.statSync(`${sp[1]}-${String(i).padStart(5, '0')}-of-${sp[2]}.gguf`).size / 2 ** 30; } catch { /* a part is missing */ } } }
  const r = { arch: a, name: m['general.name'] || path.basename(file, '.gguf'), ctx: m[`${a}.context_length`] || 0, layers: m[`${a}.block_count`] || 0, experts: m[`${a}.expert_count`] || 0, gb: +gb.toFixed(1), split: Boolean(sp) };
  seen.set(key, r);
  return r;
}

/* Which engines can run a model, and which one it belongs on. */
export function fit(model, { freeRam = os.freemem() / 2 ** 30 } = {}) {
  const m = String(model || '');
  if (!m.toLowerCase().endsWith('.gguf')) return { gpu: true, cpu: false, best: 'gpu', why: 'Hugging Face model: GPU engine or PyTorch', info: null };
  const info = inspect(m);
  if (info.arch === 'clip' || /mmproj/i.test(path.basename(m))) return { gpu: false, cpu: false, best: null, why: 'this is the vision part of a model, not a language model', info };
  const gpu = GPU_ARCH.has(info.arch);
  const cpuOk = CPU_ARCH.has(info.arch) && !info.split;
  const room = freeRam - info.gb > 6;
  const cpu = cpuOk && room;
  const why = [gpu ? '' : `the GPU engine does not know "${info.arch || 'this'}" models`, cpuOk ? (room ? '' : `the CPU engine needs ${info.gb} GB of free RAM plus 6 GB to spare`) : info.split && CPU_ARCH.has(info.arch) ? 'the CPU engine needs a single file' : `the CPU engine does not know "${info.arch || 'this'}" models`].filter(Boolean).join(' · ');
  return { gpu, cpu, best: gpu ? 'gpu' : cpu ? 'cpu' : null, why, info };
}

/* Load a model where it runs: place = auto | gpu | cpu. auto: the GPU, except when the GPU engine cannot run it. */
export async function placeModel({ model, place = 'auto', ...rest } = {}) {
  const f = fit(model);
  const to = place === 'auto' ? f.best : place;
  if (!to || !f[to]) throw new Error(f.why || 'no engine can run this model');
  audit('owner', 'engine load', `${path.basename(String(model))} -> ${to}`);
  if (to === 'cpu') { const g = await setGuard({ model, enabled: true, helper: true }); return { place: 'cpu', state: g.running ? 'ready' : 'loading', model }; }
  return { place: 'gpu', ...(await loadModel({ model, ...rest })) };
}
export const unloadPlace = async (place) => (place === 'cpu' ? setGuard({ enabled: false }) : unloadModel());

/* Both engines at a glance. */
export async function engineStatus() {
  const h = hostStatus(), c = cpuInfo(), g = publicGuard();
  let core = null;
  if (h.state === 'ready') { try { core = (await (await fetch(`http://127.0.0.1:${h.port}/health`, { signal: AbortSignal.timeout(1500) })).json()).core; } catch { /* busy */ } }
  const of = (m) => { try { return m && fs.existsSync(m) && fs.statSync(m).isFile() ? inspect(m) : null; } catch { return null; } };
  return {
    engines: [
      { id: 'gpu', name: 'Duet Core 2', device: 'GPU', state: h.state, model: h.model || null, info: of(h.model), ctx: core?.ctx || null, vram_gb: core?.vram_used_gb || null, experts: core ? `${core.expert_slots}/${core.experts_total}` : null, last: core?.last ? { prompt_tps: core.last.prompt_tps, decode_tps: core.last.decode_tps } : null, why: h.why || '' },
      { id: 'cpu', name: 'duet-cpu', device: 'CPU', state: !g.enabled ? 'off' : c.ready ? 'ready' : 'starts when needed', model: c.model || null, info: of(c.model), last: g.last || null, why: g.error || '' }
    ],
    stand_in: standIn() ? 'the CPU model answers when no GPU model is loaded' : 'none: no CPU model is set'
  };
}

/* ------------------------------------------------------------ where a job runs (used by providers.js) */
export const standIn = () => { const c = cpuInfo(); return Boolean(c.big && c.model && publicGuard().enabled); };
/* The CPU model reads about 45 tokens a second: it gets the instructions in short and the end of the conversation
   (where the question is), not the agent's whole tool list. */
export function forCpu(messages, chars = 7000) {
  const sys = messages.filter((m) => m.role === 'system').map((m) => String(m.content)).join('\n');
  const rest = messages.filter((m) => m.role !== 'system');
  const out = []; let left = chars;
  for (const m of [...rest].reverse()) { if (left <= 0) break; const t = String(m.content); out.unshift({ role: m.role === 'assistant' ? 'assistant' : 'user', content: t.length > left ? t.slice(-left) : t }); left -= t.length; }
  const tools = /<tool_call>|Available tools/.test(sys);
  return [{ role: 'system', content: tools ? 'You are Duet, the owner\'s assistant on their own PC. The main model is not loaded, so you answer in its place. You have no tools right now: answer from what you know, say when you are not sure, and keep it short.' : sys.slice(0, 1500) || 'You are a helpful assistant.' }, ...out];
}
export function whereTo({ background = false, anyEngine = false, busy = false, chars = 0 }) {
  const h = hostStatus().state;
  if (h === 'ready' || h === 'loading') return background && anyEngine && busy && chars < 6000 && standIn() ? 'cpu' : 'gpu';
  return standIn() ? 'cpu' : 'gpu';
}
