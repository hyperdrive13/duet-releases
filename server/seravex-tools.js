/* SERAVEX's measuring and control tools: system status, a fixed engine benchmark, engine settings with a reload,
   compute nodes (list, load a model remotely), and the journal. */
import { spawn } from 'node:child_process';
import { audit, MIN_VRAM_RESERVE } from './core.js';
import { hostStatus, loadModel } from './host.js';
import { saveSettings, settings as mindSettings } from './mind.js';
import { nodeLinks, resolvePeer } from './network.js';
import { streamChat, localLoad } from './providers.js';
import { addEntry } from './seravex.js';
import { DMX_HEADER } from './dmx.js';
import { computeCaps } from './compute.js';

const TUNABLE = /^(core_\w+|vram_reserve_gb|gpu_limit_pct|node_offload)$/;

function gpus() {
  return new Promise((resolve) => {
    const p = spawn('nvidia-smi', ['--query-gpu=index,name,driver_version,memory.used,memory.total,utilization.gpu,temperature.gpu', '--format=csv,noheader'], { windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => resolve('nvidia-smi not available'));
    p.on('close', () => resolve(out.trim() || 'no NVIDIA GPU found'));
  });
}

async function engineHealth() {
  const st = hostStatus();
  if (st.state !== 'ready') return { state: st.state, model: st.model || null };
  try {
    const r = await fetch(`http://127.0.0.1:${st.port}/health`, { signal: AbortSignal.timeout(1500) });
    const h = await r.json();
    return { state: 'ready', model: st.model, engine: h.engine, core: h.core || null };
  } catch { return { state: st.state, model: st.model }; }
}

export async function systemStatus() {
  const s = mindSettings();
  const tune = Object.fromEntries(Object.entries(s).filter(([k]) => TUNABLE.test(k)));
  const eng = await engineHealth();
  const c = eng.core;
  return [
    `engine: ${eng.state}${eng.model ? ` · ${eng.model}` : ''}${c ? ` · ${c.engine || ''} · experts in VRAM ${c.expert_slots}/${c.experts_total} · VRAM ${c.vram_used_gb}/${c.vram_total_gb} GB · ${c.notes || ''}` : ''}`,
    c?.last ? `last reply: prompt ${c.last.prompt_tokens} tok at ${Math.round(c.last.prompt_tps)} tok/s, reply ${c.last.out_tokens} tok at ${Math.round(c.last.decode_tps)} tok/s, draft accept ${c.last.draft_accept ?? '-'}` : 'last reply: none yet',
    c?.cpu_experts ? `CPU expert tier: on · ${c.cpu_experts.threads} threads · share ${c.cpu_experts.share} · ${c.cpu_experts.experts} expert runs in ${c.cpu_experts.calls} layer calls · ${c.cpu_experts.us_per_call} us per call (settings core_cpu_experts / core_cpu_threads / core_cpu_share)` : 'CPU expert tier: off (auto turns it on when 10%+ of experts spill out of VRAM)',
    `this PC: ${JSON.stringify(computeCaps())}`,
    `jobs running on this PC: ${localLoad()}`,
    `GPUs:\n${await gpus()}`,
    `compute nodes: ${JSON.stringify(nodeLinks().map((n) => ({ id: n.id, name: n.name, online: n.online, paths: n.paths, status: n.status })))}`,
    `engine settings: ${JSON.stringify(tune)}`
  ].join('\n');
}

/* A fixed benchmark on the loaded model: one ~2,500-token prompt (prompt speed) and one 256-token reply (decode speed).
   A random tag at the start keeps the state cache from reusing an earlier run. */
export async function engineBench(signal) {
  const st = hostStatus();
  if (st.state !== 'ready') return { isError: true, content: 'no model is loaded in the Duet engine host · load one first (Models → Load a model)' };
  const tag = Math.random().toString(36).slice(2, 8);
  const run = async (prompt, max) => {
    let text = '';
    for await (const ev of streamChat({ source: 'host', lane: 'chat', messages: [{ role: 'user', content: prompt }], params: { temperature: 0, max_tokens: max }, signal })) if (ev.delta) text += ev.delta;
    const h = await engineHealth();
    return { text, last: h.core?.last || {} };
  };
  await run(`[${tag}] Say ready.`, 8);   // warm-up
  const lines = Array.from({ length: 140 }, (_, i) => `Log ${i + 1} (${tag}): unit ${['A', 'B', 'C', 'D'][i % 4]}${i % 13} read ${(i * 37) % 900} at step ${i * 7}.`);
  const long = await run(`${lines.join('\n')}\n\nWhich unit read ${(41 * 37) % 900} at step ${41 * 7}? One short sentence.`, 24);
  const dec = await run(`[${tag}] Write a detailed, well structured explanation of how a refrigerator works, in about 220 words.`, 256);
  const r = {
    prompt_tps: Math.round(long.last.prompt_tps || 0), prompt_tokens: long.last.prompt_tokens || 0,
    decode_tps: Math.round(dec.last.decode_tps || 0), decode_tokens: dec.last.out_tokens || 0,
    draft_accept: dec.last.draft_accept ?? null, recall_answer: long.text.trim().slice(0, 120), model: st.model
  };
  addEntry({ kind: 'bench', metric: 'decode_tps', value: r.decode_tps, note: `prompt ${r.prompt_tps} tok/s · decode ${r.decode_tps} tok/s · ${String(st.model).split(/[\\/]/).pop()}` });
  audit('seravex', 'engine bench', JSON.stringify(r));
  return { content: JSON.stringify(r, null, 1) };
}

async function waitReady(maxS = 900) {
  const t0 = Date.now();
  for (;;) {
    await new Promise((r) => setTimeout(r, 1500));
    const s = hostStatus();
    if (s.state === 'ready') return true;
    if (s.state === 'failed' || s.state === 'idle') return false;
    if (Date.now() - t0 > maxS * 1000) return false;
  }
}

/* settings: JSON object of engine settings to change (core_*, vram_reserve_gb, gpu_limit_pct, node_offload).
   The loaded model is reloaded so the change takes effect (an empty object just reloads). */
export async function engineTune(settingsJson) {
  let patch = {};
  try { patch = settingsJson ? JSON.parse(settingsJson) : {}; } catch { return { isError: true, content: 'settings must be a JSON object, e.g. {"core_chunk": 1024}' }; }
  const bad = Object.keys(patch).filter((k) => !TUNABLE.test(k));
  if (bad.length) return { isError: true, content: `not tunable here: ${bad.join(', ')} · allowed: core_*, vram_reserve_gb, gpu_limit_pct, node_offload` };
  if (patch.vram_reserve_gb !== undefined && !(Number(patch.vram_reserve_gb) >= MIN_VRAM_RESERVE)) return { isError: true, content: `vram_reserve_gb must stay at ${MIN_VRAM_RESERVE} or more (the owner's rule: below it the desktop and games run out of card memory and everything crawls)` };
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, mindSettings()[k]]));
  if (Object.keys(patch).length) saveSettings(patch);
  audit('seravex', 'engine tune', JSON.stringify(patch));
  const st = hostStatus();
  if (st.state !== 'ready' || !st.model) return { content: `saved ${JSON.stringify(patch)} (was ${JSON.stringify(before)}) · no model loaded, so nothing to reload` };
  await loadModel({ model: st.model, kind: st.kind || 'auto' });
  const ok = await waitReady();
  addEntry({ kind: 'tune', note: `settings ${JSON.stringify(patch)} (was ${JSON.stringify(before)}) · reload ${ok ? 'ok' : 'FAILED'}` });
  return ok ? { content: `saved ${JSON.stringify(patch)} (was ${JSON.stringify(before)}) · model reloaded` }
    : { isError: true, content: `saved ${JSON.stringify(patch)} but the model did not come back: ${hostStatus().why || hostStatus().state} · set the old values back with engine_tune` };
}

export async function nodeList() {
  const nodes = nodeLinks();
  const out = await Promise.all(nodes.map(async (n) => {
    let engines = [];
    const p = resolvePeer(n.id);
    if (p && n.online) {
      try {
        const r = await fetch(`${p.baseUrl}/dmx/1/engines`, { headers: { [DMX_HEADER]: p.token }, signal: AbortSignal.timeout(3000) });
        engines = ((await r.json()).engines || []).map((e) => e.engine);
      } catch {}
    }
    return { ...n, engines };
  }));
  return out.length ? JSON.stringify(out, null, 1) : 'no compute node is paired · the owner pairs one in Settings → Phone bridge (see Models → Compute nodes)';
}

/* Asks a paired node to load a model file that is on that node's own disk (the node owner must allow it). */
export async function nodeLoad(id, model) {
  const p = resolvePeer(id);
  if (!p) return { isError: true, content: `no paired node ${id} · node_list shows the ids` };
  const r = await fetch(`${p.baseUrl}/dmx/1/load`, { method: 'POST', headers: { 'content-type': 'application/json', [DMX_HEADER]: p.token }, body: JSON.stringify({ model }), signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  audit('seravex', 'node load', `${p.name} · ${model} · ${r.status}`);
  if (!r.ok) return { isError: true, content: j.why || j.error || `node answered ${r.status}` };
  addEntry({ kind: 'node', note: `asked ${p.name} to load ${model}` });
  return { content: `${p.name} is loading ${model} (state ${j.state || 'loading'}) · node_list shows when it is ready` };
}

export function journalWrite(args) {
  const e = addEntry({ kind: String(args.kind || 'note').slice(0, 20), note: String(args.note || '').slice(0, 600), metric: args.metric || undefined,
    value: args.value !== undefined && args.value !== null && args.value !== '' ? Number(args.value) : undefined, outcome: args.outcome || undefined });
  return { content: `journal entry saved (${e.kind})` };
}

/* Hands a task to the head agent of a paired Duet PC and waits for its answer (up to 30 minutes). */
export async function askPeerAgent(nodeId, task, signal, from = 'SERAVEX') {
  const nodes = nodeLinks();
  const n = nodes.find((x) => x.id === nodeId || x.name.toLowerCase() === String(nodeId || '').toLowerCase()) || (nodeId ? null : nodes[0]);
  if (!n) return { isError: true, content: `no paired Duet ${nodeId || ''} · node_list shows them` };
  const p = resolvePeer(n.id);
  const r = await fetch(`${p.baseUrl}/dmx/1/agent`, { method: 'POST', headers: { 'content-type': 'application/json', [DMX_HEADER]: p.token }, body: JSON.stringify({ task, from }), signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) return { isError: true, content: j.why || `${n.name} answered ${r.status}` };
  addEntry({ kind: 'note', note: `asked ${n.name}'s agent: ${String(task).slice(0, 160)}` });
  const t0 = Date.now();
  for (;;) {
    if (signal?.aborted) return { isError: true, content: 'stopped' };
    await new Promise((res) => setTimeout(res, 3000));
    const q = resolvePeer(n.id);
    try {
      const s = await (await fetch(`${q.baseUrl}/dmx/1/agent/${encodeURIComponent(j.id)}`, { headers: { [DMX_HEADER]: q.token }, signal: AbortSignal.timeout(10000) })).json();
      if (s.status === 'unfinished') return { content: `${n.name}'s agent did not finish. It answered:\n${s.output}` };
      if (s.status && s.status !== 'running') return s.status === 'done' ? { content: `${n.name}'s agent answered:\n${s.output}` } : { isError: true, content: `${n.name}'s agent ${s.status}: ${s.error || s.output}` };
    } catch { /* a path dropped: try again on the next probe */ }
    if (Date.now() - t0 > 30 * 60_000) return { isError: true, content: `${n.name}'s agent is still working after 30 minutes (task ${j.id})` };
  }
}
