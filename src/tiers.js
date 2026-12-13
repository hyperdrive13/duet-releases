// Tiered defaults: what this PC can carry becomes Duet's default for the engine, memory and agent settings.
//   tierDefaults(hw)        → { key: value } for every TIER_KEYS key (src/hardware.js gives hw)
//   applyToStore(store, hw) → puts them in store.defaults (so the Matrix's "Back to default" returns to them) and,
//                             for every key you have not set yourself, in store.settings. Never writes the file.
// Tiers (src/hardware.js tierOf; Windows shows 64 GB as ~63.9, so the RAM line is 60 GB):
//   high  GPU >= 22 GB and RAM >= 60 GB  the creator's tuned values (RTX 3090 24 GB, 64 GB RAM)
//   mid   GPU >= 8 GB                     32K context (16K under 12 GB), moderate batches, everything on the GPU it fits
//   low   GPU >= 4 GB                     8K context, small batches
//   cpu   no GPU, or under 4 GB           4K context, GPU layers 0 (CPU only), threads from the CPU
'use strict';
const { tierOf } = require('./hardware');

// The creator's tuned values (different from Duet's stock defaults), applied only on high-tier PCs.
const CREATOR = {
  localCtx: 65536, localBatch: 2048, localUbatch: 1024, localThreads: 0, localKeepAlive: '-1',
  agentMaxSteps: 50, subAgentSteps: 25, historyClip: 6000, memoryMode: 'full',
  polystrataThreads: 8, polystrataPromptBatch: 1024, helperThreads: 2,
  llamaRequest: {
    head: { temperature: 0.6, top_p: 0.95, top_k: 20, min_p: 0, presence_penalty: 0, repeat_penalty: 1 },
    background: { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5, repeat_penalty: 1 },
  },
  llamaFlags: { '--spec-type': 'draft-mtp', '--spec-draft-n-max': 5, '--kv-unified': true, '--mmproj-offload': false },
};
const TIER_KEYS = [...Object.keys(CREATOR), 'localGpuLayers', 'localMlock'];

function tierDefaults(hw) {
  const ramGB = Number(hw?.ramGB) || 0;
  const vram = Number(hw?.bestVramGB ?? hw?.vramGB) || 0;
  const tier = hw?.tier && ['high', 'mid', 'low', 'cpu'].includes(hw.tier) && hw.tier === tierOf(ramGB, vram) ? hw.tier : tierOf(ramGB, vram);
  const cores = Math.max(1, Number(hw?.cpuCores) || 1);
  const half = Math.max(1, Math.floor(cores / 2));
  if (tier === 'high') return { tier, values: { ...clone(CREATOR), localGpuLayers: 'auto', localMlock: true } };
  // Stock behaviour for the agent and memory settings; engine sizes scaled to the GPU and RAM.
  const base = {
    localThreads: half, localKeepAlive: '30m', agentMaxSteps: 0, subAgentSteps: 0, historyClip: 8000, memoryMode: 'recall',
    polystrataThreads: Math.min(8, half), helperThreads: Math.max(1, Math.min(4, Math.floor(cores / 4))),
    llamaRequest: { head: {}, background: {} }, llamaFlags: {}, localMlock: false,
  };
  if (tier === 'mid') return { tier, values: { ...base, localCtx: vram >= 12 ? 32768 : 16384, localBatch: ramGB >= 32 ? 1024 : 512, localUbatch: 512, polystrataPromptBatch: 1024, localGpuLayers: 'auto' } };
  if (tier === 'low') return { tier, values: { ...base, localCtx: 8192, localBatch: 512, localUbatch: 256, polystrataPromptBatch: 512, localGpuLayers: 'auto' } };
  return { tier: 'cpu', values: { ...base, localCtx: 4096, localBatch: 256, localUbatch: 256, polystrataPromptBatch: 256, localGpuLayers: 0, helperThreads: Math.max(1, Math.min(2, Math.floor(cores / 4))) } };
}

/** Tiered values become the store's defaults; a value you set yourself (store.userSet) always wins. */
function applyToStore(store, hw) {
  try {
    if (!store || !hw) return null;
    const { tier, values } = tierDefaults(hw);
    for (const [k, v] of Object.entries(values)) {
      store.defaults[k] = clone(v);
      if (!store.isUserSet || !store.isUserSet(k)) store.settings[k] = clone(v);
    }
    store.hardwareTier = tier;
    return { tier, values };
  } catch (e) { console.error('hardware tiers not applied:', e.message); return null; }
}
const clone = (x) => JSON.parse(JSON.stringify(x));

module.exports = { tierDefaults, applyToStore, TIER_KEYS, CREATOR };
