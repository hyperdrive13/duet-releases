'use strict';
/**
 * Picks a local model and quantisation that fit this PC, from what llama:system reports (GPU name, VRAM, RAM).
 * Plain data in, plain data out: never throws, so first run works on any PC, with or without a GPU or models.
 * Shared by the renderer (window.DuetHwFit, models-pick-ui.js) and the tests (require).
 */
(function (root) {
  const GB = 1024; // MiB per GiB
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);

  /** sys: { gpu, vramMiB, ramMiB, threads } (any field may be missing). */
  function recommend(sys) {
    const s = sys && typeof sys === 'object' ? sys : {};
    const vram = num(s.vramMiB), ram = num(s.ramMiB);
    const threads = Math.max(1, Math.min(10, Math.floor(num(s.threads) || 4) - 2 || 1));
    const gpu = typeof s.gpu === 'string' && s.gpu.trim() ? s.gpu.trim().slice(0, 80) : null;
    const base = { gpu, vramGB: Math.round(vram / GB), ramGB: Math.round(ram / GB), threads, quant: 'Q4_K_M' };
    if (vram >= 22 * GB && ram >= 32 * GB) return { ...base, tier: 'dual', mode: 'gpu', model: 'Qwen3.5-35B-A3B', approxGB: 21, gpuLayers: 'auto', helper: true,
      search: 'Qwen3.5-35B-A3B GGUF',
      message: 'This PC can run the full Duet setup: the 35B model on the GPU (Q4_K_M, about 21 GB) and the 4B helper on the processor.' };
    if (vram >= 11 * GB && ram >= 32 * GB) return { ...base, tier: 'moe-split', mode: 'gpu+cpu', model: 'Qwen3.5-35B-A3B', approxGB: 21, gpuLayers: 'auto', helper: false,
      search: 'Qwen3.5-35B-A3B GGUF',
      message: 'This PC can run the 35B model (Q4_K_M) with part of it on the GPU and the rest in RAM. It will be slower than on a 24 GB card; the helper stays off.' };
    if (vram >= 7 * GB) return { ...base, tier: 'gpu-mid', mode: 'gpu', model: 'an 8-9B model', approxGB: 6, gpuLayers: 'auto', helper: false,
      search: 'Qwen3.5-9B GGUF',
      message: 'Your GPU fits an 8-9B model at Q4_K_M (about 6 GB). The 35B model needs about 22 GB of GPU memory.' };
    if (vram >= 4 * GB) return { ...base, tier: 'gpu-small', mode: 'gpu', model: 'Qwen3.5-4B', approxGB: 3, gpuLayers: 'auto', helper: false,
      search: 'Qwen3.5-4B GGUF',
      message: 'Your GPU fits the 4B model at Q4_K_M (about 3 GB).' };
    if (ram >= 8 * GB) return { ...base, tier: 'cpu', mode: 'cpu', model: 'Qwen3.5-4B', approxGB: 3, gpuLayers: 0, helper: false,
      search: 'Qwen3.5-4B GGUF',
      message: (gpu ? 'No GPU with enough memory was found' : 'No supported GPU was found') + ', so the local model runs on the processor: the 4B model at Q4_K_M (about 3 GB). Answers will be slower.' };
    return { ...base, tier: 'none', mode: 'none', model: null, approxGB: 0, gpuLayers: 0, helper: false, search: 'Qwen3.5-0.8B GGUF',
      message: ram ? 'This PC has under 8 GB of RAM, so a local model would be very slow. Use Claude, Gemini, ChatGPT or Grok, or try a tiny model.'
        : "Duet couldn't read this PC's hardware. Pick a model in Models; the list shows which files fit." };
  }

  /** One-line first-run text: what fits and what to do next. Models are never bundled; nothing downloads without a click. */
  function firstRunText(r) {
    const x = r && r.message ? r : recommend(null);
    const next = x.model ? ' No model is installed yet: open Models → Local models and download ' + x.model + ' (' + x.quant + '), or choose a GGUF file you already have.' : '';
    return x.message + next;
  }

  const api = { recommend, firstRunText };
  if (typeof module === 'object' && module.exports) module.exports = api; else root.DuetHwFit = api;
})(typeof window !== 'undefined' ? window : globalThis);
