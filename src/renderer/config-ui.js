/* Models → Configuration: every option of the local model (sampling, response, memory and speed), Ollama's server
   settings, the cloud models' choices, and the token stats display. Fields left empty use the model's own value,
   which is shown in grey (from Ollama's /api/show). Loaded after models-ui.js. Top-level names start with "cfg". */
'use strict';

const cfgPane = document.querySelector('[data-mpane="config"]');
const cfgState = { dirty: false, info: null, infoFor: null, server: null, serverDirty: false };
// Ollama's built-in values, shown when the model sets none.
const CFG_OLLAMA_DEFAULTS = { temperature: 0.8, top_p: 0.9, top_k: 40, min_p: 0, typical_p: 1, repeat_penalty: 1.1, repeat_last_n: 64, presence_penalty: 0, frequency_penalty: 0, seed: 'random', num_predict: 'no limit', num_keep: 4, main_gpu: 0 };
const CFG_PRESETS = {
  default: {},
  precise: { temperature: 0.2, top_p: 0.9, top_k: 20, min_p: 0.05, repeat_penalty: 1.05 },
  balanced: { temperature: 0.7, top_p: 0.9, top_k: 40, min_p: 0.05, repeat_penalty: 1.05 },
  creative: { temperature: 1.0, top_p: 0.95, top_k: 64, min_p: 0.02, repeat_penalty: 1.0 },
};
const CFG_SAMPLING = ['temperature', 'top_p', 'top_k', 'min_p', 'typical_p', 'repeat_penalty', 'repeat_last_n', 'presence_penalty', 'frequency_penalty', 'seed'];
const cfgEl = (sel) => cfgPane.querySelector(sel);

/** Fills the pane from the saved settings (unless you're in the middle of editing it). */
function cfgRender() {
  const s = state.settings || {};
  const st = modelsState.status || {};
  cfgModelInfo(s.localModel, st);
  if (!cfgState.dirty) {
    const p = s.localParams || {};
    cfgPane.querySelectorAll('[data-p]').forEach((el) => {
      const k = el.dataset.p;
      if (k === 'stop') el.value = (Array.isArray(p.stop) ? p.stop : []).join('\n');
      else el.value = p[k] ?? '';
    });
    $('#localCtx').value = s.localCtx || 32768;
    $('#localKeepAlive').value = s.localKeepAlive || '30m';
    $('#localGpuLayers').value = s.localGpuLayers ?? 'auto';
    $('#localThreads').value = s.localThreads ?? 16;
    $('#localBatch').value = s.localBatch ?? 8192;
    $('#localMlock').checked = s.localMlock !== false;
    $('#localCpuMoe').value = s.localCpuMoe ?? 'auto';
    $('#localUbatch').value = s.localUbatch ?? 2048;
    $('#localThreadsBatch').value = s.localThreadsBatch ?? 0;
    $('#localFlashAttn').value = s.localFlashAttn || 'on';
    $('#localKvType').value = s.localKvType || 'f16';
    $('#localVision').checked = s.localVision !== false;
    $('#llamaExtraArgs').value = s.llamaExtraArgs || '';
    cfgPane.querySelectorAll('[data-s]').forEach((el) => {
      const v = s[el.dataset.s];
      if (el.type === 'checkbox') el.checked = el.dataset.s === 'showTokenStats' ? v !== false : !!v;
      else el.value = v ?? '';
    });
  }
  $('#speedTest').disabled = !(st.running && st.kind !== 'openai' && s.localModel);
  cfgPane.querySelectorAll('.only-llama').forEach((el) => el.classList.toggle('hidden', st.kind !== 'llamacpp'));
  cfgPane.querySelectorAll('.only-ollama').forEach((el) => el.classList.toggle('hidden', st.kind !== 'ollama'));
  if (modelsState.tab === 'config' && st.kind === 'ollama') cfgServerLoad(st);
}

/** The model card, and the model's own values as placeholders. */
async function cfgModelInfo(name, st) {
  const card = $('#cfgModel');
  if (!name) { card.innerHTML = '<b>No local model selected</b><small>Pick one in Local models.</small>'; return; }
  if (cfgState.infoFor !== name && st.kind !== 'openai' && st.running) {
    cfgState.infoFor = name;
    cfgState.info = await api.local.show(name).catch(() => null);
  }
  const i = cfgState.info && cfgState.infoFor === name ? cfgState.info : null;
  const caps = (i?.capabilities || []).filter((c) => c !== 'completion');
  card.innerHTML = `<div class="grow"><b title="${esc(name)}">${esc(shortModel(name))}</b>` +
    `<small>${[i?.params, i?.quant, i?.family, i?.maxCtx ? `up to ${i.maxCtx.toLocaleString()} tokens of context` : '', i?.layers ? `${i.layers} layers` : '', i?.experts ? `${i.experts} experts` : '', i?.source === 'ollama' ? "file from Ollama's folder" : ''].filter(Boolean).map(esc).join(' · ') || (st.kind === 'openai' ? 'OpenAI-compatible server: options it doesn\'t support are ignored.' : '')}</small></div>` +
    (caps.length ? `<div class="cfg-caps">${caps.map((c) => `<span>${esc(c)}</span>`).join('')}</div>` : '');
  const d = i?.defaults || {};
  cfgPane.querySelectorAll('input[data-p]').forEach((el) => {
    const k = el.dataset.p;
    const v = d[k] ?? CFG_OLLAMA_DEFAULTS[k];
    el.placeholder = v == null ? '' : String(v);
    el.title = d[k] != null ? `This model's own value: ${d[k]}` : v != null ? `Ollama's default: ${v}` : '';
  });
  $('#cp_stop').placeholder = d.stop?.length ? d.stop.join('\n') : 'one per line';
  const thinks = caps.includes('thinking');
  const think = $('#cp_think');
  [...think.options].forEach((o) => { o.disabled = !!i && !thinks && o.value !== '' && o.value !== 'off'; });
  $('#cpThinkNote').textContent = i && !thinks ? "This model doesn't think before answering, so there's nothing to switch."
    : 'Off answers faster but less carefully; Low, Medium and High are for models like gpt-oss.';
  $('#cpCtxNote').textContent = `How much of the conversation it can read at once. Bigger uses more GPU memory.${i?.maxCtx ? ` This model handles up to ${i.maxCtx.toLocaleString()}.` : ''}`;
  if (i?.layers) $('#cpGpuNote').textContent = `"auto" (recommended) fills the GPU and overflows to RAM. A number forces that many of its ${i.layers} layers onto the GPU.`;
}

/** Reads the pane into settings. Empty boxes are left out, so the model's own value applies. */
function cfgCollect() {
  const localParams = {};
  cfgPane.querySelectorAll('[data-p]').forEach((el) => {
    const k = el.dataset.p;
    const v = el.value.trim();
    if (v === '') return;
    if (k === 'stop') localParams.stop = v.split('\n').map((x) => x.replace(/\r$/, '')).filter(Boolean);
    else if (k === 'think' || k === 'use_mmap') localParams[k] = v;
    else if (Number.isFinite(Number(v))) localParams[k] = Number(v);
  });
  const out = {
    localParams,
    localCtx: Math.max(2048, Number($('#localCtx').value) || 32768),
    localKeepAlive: $('#localKeepAlive').value,
    localGpuLayers: $('#localGpuLayers').value.trim() || 'auto',
    localThreads: Math.max(0, Number($('#localThreads').value) || 0),
    localBatch: Math.max(0, Number($('#localBatch').value) || 0),
    localMlock: $('#localMlock').checked,
    localCpuMoe: /^\d+$/.test($('#localCpuMoe').value.trim()) ? Number($('#localCpuMoe').value.trim()) : 'auto',
    localUbatch: Math.max(0, Number($('#localUbatch').value) || 0),
    localThreadsBatch: Math.max(0, Number($('#localThreadsBatch').value) || 0),
    localFlashAttn: $('#localFlashAttn').value,
    localKvType: $('#localKvType').value,
    localVision: $('#localVision').checked,
    llamaExtraArgs: $('#llamaExtraArgs').value.trim(),
  };
  cfgPane.querySelectorAll('[data-s]').forEach((el) => {
    const k = el.dataset.s;
    out[k] = el.type === 'checkbox' ? el.checked : k === 'timeoutMin' ? Math.min(120, Math.max(1, Number(el.value) || 10)) : el.value.trim();
  });
  return out;
}

function cfgFlash(id, text) { const m = $(id); m.textContent = text; clearTimeout(m._t); m._t = setTimeout(() => (m.textContent = ''), 2500); }

cfgPane.addEventListener('input', (e) => { if (!e.target.closest('#cfgServerFields')) cfgState.dirty = true; else cfgState.serverDirty = true; });
cfgPane.addEventListener('change', (e) => { if (!e.target.closest('#cfgServerFields')) cfgState.dirty = true; else cfgState.serverDirty = true; });
$('#cfgSave').onclick = async () => {
  state.settings = await api.setSettings(cfgCollect());
  cfgState.dirty = false;
  if (typeof renderThread === 'function') renderThread(); // shows or hides the token stats
  cfgFlash('#cfgMsg', 'Saved. Sampling applies to the next reply; memory and speed when the model next loads.');
  refreshModels();
};
$('#cfgReset').onclick = () => {
  cfgPane.querySelectorAll('[data-p]').forEach((el) => (el.value = ''));
  cfgState.dirty = true;
  cfgFlash('#cfgMsg', "Cleared: the model's own values apply once you save.");
};
cfgPane.querySelectorAll('[data-preset]').forEach((b) => (b.onclick = () => {
  const p = CFG_PRESETS[b.dataset.preset];
  for (const k of CFG_SAMPLING) $(`#cp_${k}`).value = k === 'seed' ? $(`#cp_${k}`).value : p[k] ?? '';
  cfgState.dirty = true;
  cfgFlash('#cfgMsg', `${b.textContent} filled in. Save to use it.`);
}));
cfgPane.querySelectorAll('.cfg-jump a').forEach((a) => (a.onclick = (e) => {
  e.preventDefault();
  cfgPane.querySelector(a.getAttribute('href'))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}));

// ---------- Ollama server settings ----------
async function cfgServerLoad(st) {
  if (cfgState.serverDirty) return;
  const r = await api.local.serverSettings().catch(() => null);
  if (!r) return;
  cfgState.server = r;
  const usable = r.kind === 'ollama' && r.installed;
  cfgPane.querySelectorAll('[data-env]').forEach((el) => {
    const v = r.values[el.dataset.env] || '';
    el.value = el.hasAttribute('data-mb') && v ? String(Math.round(Number(v) / 2 ** 20)) : v;
    el.disabled = !usable;
  });
  $('#cfgServerSave').disabled = $('#cfgServerRestart').disabled = !usable;
  if (!usable) $('#cfgServerMsg').textContent = r.kind !== 'ollama' ? 'Only for Ollama.' : 'Ollama is not installed.';
}
function cfgServerValues() {
  const values = {};
  cfgPane.querySelectorAll('[data-env]').forEach((el) => {
    const v = el.value.trim();
    values[el.dataset.env] = el.hasAttribute('data-mb') && v !== '' ? String(Math.round(Number(v) * 2 ** 20)) : v;
  });
  return values;
}
async function cfgServerApply(restart) {
  if (restart && !confirm('Restart Ollama now? This unloads the model; your next message loads it again with the new settings.')) return;
  const btns = [$('#cfgServerSave'), $('#cfgServerRestart')];
  btns.forEach((b) => (b.disabled = true));
  $('#cfgServerMsg').textContent = restart ? 'Restarting Ollama…' : 'Saving…';
  try {
    const r = await api.local.applyServerSettings({ values: cfgServerValues(), restart });
    cfgState.serverDirty = false;
    $('#cfgServerMsg').textContent = !restart ? 'Saved. Ollama uses these the next time it starts.'
      : r.running ? `Ollama restarted with the new settings${r.version ? ` (v${r.version})` : ''}.` : "Saved, but Ollama didn't come back yet. Start it from the Start menu.";
  } catch (e) {
    $('#cfgServerMsg').textContent = cleanErr(e);
  } finally {
    btns.forEach((b) => (b.disabled = false));
    refreshModels();
  }
}
$('#cfgServerSave').onclick = () => cfgServerApply(false);
$('#cfgServerRestart').onclick = () => cfgServerApply(true);
