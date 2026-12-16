/* Models panel: local models (Ollama / OpenAI-compatible), capacity hand-off and access. Uses app.js globals. */
'use strict';

const modelsDlg = $('#models');
const modelsState = { tab: 'local', status: null, capacity: null };
const SUGGESTED = ['gpt-oss:20b', 'qwen3:14b', 'qwen3:32b', 'qwen3-coder:30b', 'llama3.1:8b', 'mistral-small3.2', 'gemma3:27b', 'deepseek-r1:14b'];
const fmtBytes = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n >= 1e6 ? Math.round(n / 1e6) + ' MB' : (n || 0) + ' B');

async function openModels(tab) {
  if (tab) modelsState.tab = tab;
  if (!modelsDlg.open) modelsDlg.showModal();
  await refreshModels();
}
$('#openModels').onclick = () => openModels();
$('#closeModels').onclick = () => modelsDlg.close();
modelsDlg.addEventListener('click', (e) => { if (e.target === modelsDlg) modelsDlg.close(); });
document.querySelectorAll('#modelTabs button').forEach((b) => (b.onclick = () => { modelsState.tab = b.dataset.tab; renderModels(); }));

/** Refreshes local-model status everywhere (sidebar pill, participants, open panel). */
async function refreshModels() {
  try {
    const [status, cap] = await Promise.all([api.local.status(), api.capacity.status()]);
    // Settings are read after the slow status calls, so a change saved meanwhile (a new folder, say) isn't replaced by
    // an older copy, which the next save would then write back.
    const settings = await api.getSettings();
    modelsState.status = status;
    modelsState.capacity = cap;
    state.settings = settings;
    // First model installed (e.g. pulled with `ollama run` in a terminal): select it automatically.
    if (status.running && !settings.localModel && status.models.length === 1) {
      state.settings = await api.local.use(status.models[0].name);
      toast(`Local model ready: ${shortModel(status.models[0].name)}`);
    }
    const s0 = state.settings;
    const installed = status.models.some((m) => m.name === s0.localModel || m.name === s0.localModel + ":latest");
    // PolyStrata: ready when its run script is set up (it starts when you turn the model on, like llama.cpp).
    state.localReady = status.kind === 'polystrata' ? !!status.installed : !!s0.localModel && status.running && (installed || status.kind === 'openai');
    state.localName = effModel(s0, status);
    const pill = document.querySelector('.cli-pill[data-cli="local"]');
    pill.classList.toggle('ok', state.localReady);
    pill.classList.toggle('bad', !state.localReady);
    pill.title = state.localReady ? `${state.localName} on ${status.url}`
      : !status.running ? `Local server not running (${status.url})` : s0.localModel ? `${s0.localModel} is not installed` : 'No local model selected: open Models';
    renderPower(status, s0);
    $("#localModelName").textContent = shortModel(state.localName);
    $("#localModelName").title = state.localName || '';
    renderParts();
    if (modelsDlg.open) renderModels();
  } catch (e) { console.error(e); }
}
// Every 20 s while the model is off; every 10 s (below) while it is loaded, for its live speed. One or the other, not both.
const modelLive = () => !!(modelsState.status?.serverUp || (modelsState.status?.kind !== "llamacpp" && modelsState.status?.running));
setInterval(() => { if (!document.hidden && !modelLive()) refreshModels(); }, 20000);
refreshModels();

function renderModels() {
  document.querySelectorAll('#modelTabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === modelsState.tab));
  document.querySelectorAll('[data-mpane]').forEach((p) => p.classList.toggle('hidden', p.dataset.mpane !== modelsState.tab));
  const st = modelsState.status, s = state.settings;
  if (!st) return;

  // --- local models tab ---
  const row = $('#serverRow');
  row.innerHTML = `<span class="st ${st.running ? 'ok' : 'bad'}"></span><div class="grow"><b>${st.kind === 'ollama' ? 'Ollama' : 'OpenAI-compatible server'} ${st.running ? `is running${st.version ? ` (v${esc(st.version)})` : ''}` : 'is not running'}</b>` +
    `<small>${esc(st.url)}${st.running ? ` · ${st.models.length} model${st.models.length === 1 ? '' : 's'} installed` : st.kind === 'ollama' && st.installed === false ? ' · Ollama is not installed' : ''}</small></div>` +
    (!st.running && st.kind === 'ollama' && st.installed !== false ? '<button class="small primary" id="startServer">Start Ollama</button>' : '');
  $('#startServer')?.addEventListener('click', async (e) => {
    e.target.disabled = true; e.target.textContent = 'Starting…';
    try { await api.local.start(); } catch (err) { toast(cleanErr(err)); }
    refreshModels();
  });

  const list = $('#modelList');
  if (!st.running) list.innerHTML = '<div class="empty-note">Start the server to see your models.</div>';
  else if (!st.models.length) list.innerHTML = '<div class="empty-note">No models yet. Download one below, for example <code>gpt-oss:20b</code>.</div>';
  else {
    list.innerHTML = '';
    for (const m of st.models) {
      const active = m.name === s.localModel || m.name === s.localModel + ':latest';
      const el = document.createElement('div');
      el.className = 'model-item' + (active ? ' active' : '');
      el.innerHTML = `<i class="dot local"></i><span class="mn">${esc(m.name)}</span>` +
        `<span class="mm">${[m.params, m.quant, m.size ? fmtBytes(m.size) : '', m.family].filter(Boolean).map(esc).join(' · ')}</span>` +
        (active ? '<span class="badge use">in use</span>' : '<button class="small" data-use>Use</button>') +
        (st.kind === 'ollama' ? '<button class="small danger" data-del>Delete</button>' : '');
      el.querySelector('[data-use]')?.addEventListener('click', async () => { await api.local.use(m.name); toast(`Local model set to ${m.name}`); refreshModels(); });
      el.querySelector('[data-del]')?.addEventListener('click', async () => {
        if (!confirm(`Delete ${m.name} from this PC? You can download it again later.`)) return;
        try { await api.local.remove(m.name); toast(`Deleted ${m.name}`); } catch (err) { toast(cleanErr(err)); }
        refreshModels();
      });
      list.appendChild(el);
    }
  }
  $('#pullSuggest').innerHTML = SUGGESTED.map((n) => `<button data-n="${n}">${n}</button>`).join('');
  $('#pullSuggest').querySelectorAll('button').forEach((b) => (b.onclick = () => { $('#pullName').value = b.dataset.n; $('#pullName').focus(); }));
  $('#pullBtn').disabled = st.kind !== 'ollama';
  if (st.pulling) onPullProgress({ name: st.pulling.name, ...st.pulling.progress });

  if (document.activeElement?.closest('[data-mpane="local"] .two-col') == null) {
    $('#localKind').value = s.localKind || 'ollama';
    $('#localUrl').value = s.localUrl || '';
    if ($('#localFallback')) $('#localFallback').checked = s.localFallback !== false;
    showPresets(s.localKind);
    $('#localUrl').placeholder = s.localKind === 'openai' ? 'http://127.0.0.1:1234' : 'http://127.0.0.1:11434';
    $('#localModelInput').value = s.localModel || '';
    if ($('#strataPath') && document.activeElement !== $('#strataPath')) $('#strataPath').value = s.strataPath || '';
  }

  // memory (loaded in GPU/RAM?)
  const name = effModel(s, st);
  const lm = (st.loadedModels || []).find((m) => m.name === name || m.name === name + ':latest');
  const mem = $('#memRow');
  if (st.kind === 'openai' || !name) mem.style.display = 'none';
  else {
    mem.style.display = '';
    const gpu = lm ? Math.round((lm.vram / Math.max(1, lm.size)) * 100) : 0;
    mem.innerHTML = `<span class="st ${lm ? 'ok' : ''}"></span><div class="grow"><b title="${esc(name)}">${esc(shortModel(name))} is ${st.loading ? 'loading…' : lm ? 'loaded in memory' : 'not loaded'}</b>` +
      `<small>${lm ? `${fmtBytes(lm.size)} · ${gpu}% on the GPU${gpu < 100 ? `, ${100 - gpu}% in system RAM` : ''} · ${lm.expires && new Date(lm.expires).getFullYear() < 2100 ? `releases itself at ${new Date(lm.expires).toLocaleTimeString()}` : 'stays loaded until you release it'}` : 'Loading puts it in GPU/RAM and primes it with your memories and tools. Messages load it automatically too.'}</small></div>` +
      (lm ? '<button class="small" id="memRelease">Release</button>' : `<button class="small primary" id="memLoad" ${st.loading ? 'disabled' : ''}>${st.loading ? 'Loading…' : 'Load now'}</button>`);
    $('#memLoad')?.addEventListener('click', () => toggleModelPower(true));
    $('#memRelease')?.addEventListener('click', () => toggleModelPower(false));
  }
  $('#speedTest').disabled = !(st.running && st.kind === 'ollama' && s.localModel);
  if (!$('#releaseOnQuit').dataset.dirty) $('#releaseOnQuit').checked = s.releaseOnQuit !== false;

  if (typeof llamaRenderLocal === 'function') llamaRenderLocal(st, s);
  if (typeof cfgRender === 'function') cfgRender();

  // --- capacity tab ---
  $('#failover').checked = s.failover !== false;
  if (!$('#limitWarnings').dataset.dirty) $('#limitWarnings').checked = s.limitWarnings !== false;
  for (const k of ['claudeDailyBudget', 'geminiDailyBudget', 'chatgptDailyBudget', 'grokDailyBudget', 'capacityCooldownMin', 'compactChars', 'limitWarnPct', 'claudeHandoffPct']) {
    if (document.activeElement !== $('#' + k)) $('#' + k).value = s[k] ?? '';
  }
  const cap = modelsState.capacity || {};
  const capModels = ['claude', 'gemini', 'chatgpt', 'grok'].filter((m) => (Array.isArray(s.enabledModels) ? s.enabledModels : ['claude', 'gemini']).includes(m));
  $('#capStatus').innerHTML = capModels.map((m) => {
    const c = cap[m] || {};
    return `<div class="cap-card ${c.over ? 'over' : ''}"><b><i class="dot ${m}"></i>${NAMES[m]}: ${c.over ? 'handing off to Local' : 'available'}</b>` +
      `<small>${c.over ? esc(c.reason) : `${(c.usedToday || 0).toLocaleString()} tokens today${c.budget ? ` of ${c.budget.toLocaleString()} budget` : ' (no daily budget)'}`}</small>` +
      (c.until && c.until > Date.now() ? `<button class="small" data-reset="${m}">Try ${NAMES[m]} again now</button>` : '') + '</div>';
  }).join('');
  $('#capStatus').querySelectorAll('[data-reset]').forEach((b) => (b.onclick = async () => { modelsState.capacity = await api.capacity.reset(b.dataset.reset); renderModels(); }));

  // --- access tab ---
  document.querySelectorAll('input[name="localTools"]').forEach((r) => { r.checked = r.value === (s.localTools || 'full'); });
  $('#accessStatus').innerHTML =
    `<div class="cap-card"><b>${st.elevated ? 'Running as Administrator' : 'Running as your user'}</b><small>${st.elevated ? 'Commands the local model runs have full Administrator rights.' : 'Commands run with your normal rights. Use the "Duet (Administrator)" shortcut for elevated rights.'}</small></div>` +
    `<div class="cap-card"><b>Tool access: ${{ full: 'full', ask: 'ask first', off: 'off' }[s.localTools || 'full']}</b><small>${state.localReady ? `Model: ${esc(s.localModel)}` : 'No local model ready yet.'}</small></div>`;
  // Already elevated: the "how to get admin rights" note has nothing to add.
  $('#adminNote')?.classList.toggle('hidden', !!st.elevated);
}

// Download
$('#pullBtn').onclick = async () => {
  const name = $('#pullName').value.trim();
  if (!name) { $('#pullName').focus(); return; }
  onPullProgress({ name, status: 'starting' });
  try {
    await api.local.pull(name);
    toast(`Downloaded ${name}`);
    $('#pullName').value = '';
  } catch (err) {
    toast(`Download failed: ${cleanErr(err)}`);
  }
  $('#pullProgress').classList.add('hidden');
  refreshModels();
};
$('#pullCancel').onclick = () => api.local.cancelPull();
function onPullProgress(p) {
  $('#pullCancel').onclick = () => api.local.cancelPull();
  const box = $('#pullProgress');
  if (p.status === 'done') { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const pct = p.total ? Math.floor(((p.completed || 0) / p.total) * 100) : null;
  $('#ppLabel').textContent = `${p.name}: ${p.status || ''}${pct != null ? ` · ${pct}% of ${fmtBytes(p.total)}` : ''}`;
  $('#ppBar').style.width = (pct ?? (p.status === 'success' ? 100 : 3)) + '%';
}

// Save connection / capacity / access
// OpenAI-compatible presets (LM Studio, a llama-server you run, Jan, vLLM): choosing one fills in the URL.
var presetList = null; // var: refreshModels may run before this line
async function showPresets(kind) {
  const row = $('#localPresetRow');
  if (!row) return;
  row.classList.toggle('hidden', kind !== 'openai');
  if (presetList || !api.local.presets) return;
  presetList = await api.local.presets().catch(() => []);
  for (const p of presetList) { const o = document.createElement('option'); o.value = p.url; o.textContent = p.label + ' (' + p.url + ')'; $('#localPreset').appendChild(o); }
}
if ($('#localPreset')) $('#localPreset').onchange = (e) => { if (e.target.value) $('#localUrl').value = e.target.value; e.target.value = ''; };
if ($('#testConn')) $('#testConn').onclick = async () => {
  $('#connMsg').textContent = 'Checking…';
  const h = await api.local.health().catch((err) => ({ ok: false, error: err.message }));
  const fb = h.fallback ? ' Requests will be answered by ' + (h.fallback === 'polystrata' ? 'PolyStrata' : h.fallback) + ' meanwhile.' : '';
  $('#connMsg').textContent = h.ok
    ? (h.label || 'The server') + ' is answering' + (h.url ? ' at ' + h.url : '') + ' (' + h.ms + ' ms)' + (h.models ? ', ' + h.models.length + ' model' + (h.models.length === 1 ? '' : 's') : '') + '.'
    : (h.label || 'The server') + ': ' + (h.error || 'not answering') + fb;
};
$('#localKind').onchange = (e) => { showPresets(e.target.value); $('#localUrl').placeholder = e.target.value === 'openai' ? 'http://127.0.0.1:1234' : 'http://127.0.0.1:11434'; if (typeof llamaKindView === 'function') llamaKindView(e.target.value); };
$('#saveConn').onclick = async () => {
  state.settings = await api.setSettings({
    localKind: $('#localKind').value, localUrl: $('#localUrl').value.trim(),
    localModel: $('#localModelInput').value.trim(), releaseOnQuit: $('#releaseOnQuit').checked,
    ...($('#localFallback') ? { localFallback: $('#localFallback').checked } : {}),
    ...($('#strataPath') ? { strataPath: $('#strataPath').value.trim() } : {}),
    llamaPath: $('#llamaPath').value.trim(), llamaModelsDir: $('#llamaModelsDir').value.trim(),
    llamaUseOllamaModels: $('#llamaUseOllamaModels').checked, llamaPort: Math.max(0, Math.min(65535, Number($('#llamaPort').value) || 0)),
  });
  $('#connMsg').textContent = 'Saved.';
  setTimeout(() => ($('#connMsg').textContent = ''), 1500);
  refreshModels();
};
$('#saveCap').onclick = async () => {
  state.settings = await api.setSettings({
    failover: $('#failover').checked,
    claudeDailyBudget: Math.max(0, Number($('#claudeDailyBudget').value) || 0),
    geminiDailyBudget: Math.max(0, Number($('#geminiDailyBudget').value) || 0),
    chatgptDailyBudget: Math.max(0, Number($('#chatgptDailyBudget').value) || 0),
    grokDailyBudget: Math.max(0, Number($('#grokDailyBudget').value) || 0),
    capacityCooldownMin: Math.max(1, Number($('#capacityCooldownMin').value) || 60),
    compactChars: Math.max(1000, Number($('#compactChars').value) || 12000),
    limitWarnings: $('#limitWarnings').checked,
    limitWarnPct: Math.min(99, Math.max(1, Number($('#limitWarnPct').value) || 80)),
    claudeHandoffPct: Math.min(100, Math.max(0, Number($('#claudeHandoffPct').value) || 0)),
  });
  if (typeof lmRefresh === 'function') lmRefresh();
  $('#capMsg').textContent = 'Saved.';
  setTimeout(() => ($('#capMsg').textContent = ''), 1500);
  refreshModels();
};
$('#failover').onchange = () => $('#saveCap').click();
document.querySelectorAll('input[name="localTools"]').forEach((r) => (r.onchange = async () => {
  state.settings = await api.setSettings({ localTools: r.value });
  toast(`Local model tool access: ${{ full: 'full access', ask: 'ask before each command', off: 'no tools' }[r.value]}`);
  refreshModels();
}));


// ---------- power button: load / release the local model ----------
/** The local model's name as the window shows it: PolyStrata's own model, else the selected GGUF/Ollama model. */
function effModel(s, st) { return st?.kind === 'polystrata' ? (st.model || 'PolyStrata') : s?.localModel || ''; }
function renderPower(st, s) {
  const btn = $('#modelPower');
  const name = effModel(s, st);
  const lm = (st.loadedModels || []).find((m) => m.name === name || m.name === name + ':latest');
  // llama.cpp and PolyStrata: Duet starts the server on load, so a set-up model is enough (stock Duet only allowed Ollama here).
  const usable = st.kind === 'polystrata' ? !!st.installed : !!s.localModel && (st.kind === 'llamacpp' || (st.kind === 'ollama' && st.running));
  btn.classList.toggle('on', !!lm);
  btn.classList.toggle('loading', !!st.loading);
  btn.disabled = !usable && !lm;
  btn.dataset.loaded = lm ? '1' : '';
  btn.title = !usable ? 'No local model to load (set one up in Models)'
    : st.loading ? `Loading ${name}…`
    : lm ? `${shortModel(name)} is loaded (${fmtBytes(lm.size)}). Click to release it and free GPU/RAM.`
    : `Load ${name} into memory, primed with your memories and tools`;
}
async function toggleModelPower(load) {
  const btn = $('#modelPower');
  const wantLoad = load ?? !btn.dataset.loaded;
  btn.classList.add('loading');
  try {
    if (wantLoad) {
      const n = shortModel(state.localName || state.settings.localModel);
      toast(`Loading ${n}… large models can take a minute.`);
      await api.local.load();
      toast(`${n} is loaded, with your memories and tools.`);
    } else {
      await api.local.release();
      toast('Local model released: GPU and RAM are free.');
    }
  } catch (err) {
    toast((wantLoad ? 'Load failed: ' : 'Release failed: ') + cleanErr(err));
  }
  refreshModels();
}
$('#modelPower').onclick = () => toggleModelPower();
setInterval(() => { if (!document.hidden && modelLive()) refreshModels(); }, 10000);


// ---------- the local model's own name ----------
let identity = {};
/** Uses the model's chosen name everywhere "Local" appeared. */
function applyIdentity(id, announce) {
  const had = identity.name;
  identity = id || {};
  const name = identity.name || 'Local';
  NAMES.local = name;
  MODE_LABEL.local = name;
  document.querySelectorAll('.local-name').forEach((el) => (el.textContent = name));
  setMode(state.mode);
  renderParts();
  renderThread();
  if (modelsDlg.open) renderIdentity();
  if (announce && identity.name && identity.name !== had) {
    const t = document.createElement('div');
    t.className = 'name-announce';
    t.innerHTML = `<div class="na-dot"><i class="dot local"></i></div><div><b>Your local model chose a name: ${esc(identity.name)}</b>` +
      `${identity.reason ? `<p>"${esc(identity.reason)}"</p>` : ''}<small>It will use this name from now on, and Claude and Gemini know it too.</small></div><button class="icon-btn">×</button>`;
    t.querySelector('button').onclick = () => t.remove();
    document.querySelector('.main').appendChild(t);
    setTimeout(() => t.remove(), 20000);
  }
}
api.identity.get().then((id) => applyIdentity(id, false)).catch(() => {});

function renderIdentity() {
  const card = $('#identityCard');
  if (!card) return;
  if (card.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return; // you're typing a name
  const named = !!identity.name;
  card.innerHTML = `<div class="grow"><b>${named ? `Name: ${esc(identity.name)}` : 'No name yet'}</b><small>${named
      ? (identity.chosenBy === 'model' ? `It chose this itself on ${new Date(identity.chosenAt).toLocaleDateString()}${identity.reason ? `: "${esc(identity.reason)}"` : ''}` : 'You named it.')
      : 'Once it has learned more about you and what it can do, it will choose its own name at some point.'}</small></div>` +
    `<button class="small" id="idRename">Rename</button>${named ? '<button class="small" id="idAgain">Let it choose again</button>' : ''}`;
  $('#idRename').onclick = () => {
    const box = document.createElement('div');
    box.className = 'field-row';
    box.innerHTML = '<input id="idInput" placeholder="New name" /><button class="small primary" id="idSave">Save</button>';
    card.appendChild(box);
    $('#idInput').value = identity.name || '';
    $('#idInput').focus();
    $('#idSave').onclick = async () => { const v = $('#idInput').value.trim(); if (v) applyIdentity(await api.identity.set(v), false); };
  };
  $('#idAgain')?.addEventListener('click', async () => {
    if (!confirm(`Forget the name "${identity.name}"? Your local model will choose a new one after its next reply.`)) return;
    applyIdentity(await api.identity.reset(true), false);
    toast('It will choose a new name after its next reply.');
  });
}
const _renderModels = renderModels;
renderModels = function () { _renderModels(); renderIdentity(); };


// ---------- speed test ----------
$('#speedTest').onclick = async (e) => {
  e.target.disabled = true;
  e.target.textContent = 'Testing…';
  $('#speedRow').innerHTML = '<span class="spinner"></span> Loading the model if needed, reading your memories and writing a test answer…';
  try {
    const r = await api.local.speedTest();
    const gpuPct = r.totalGB ? Math.round((r.gpuGB / r.totalGB) * 100) : 0;
    $('#speedRow').innerHTML = `<div class="sp"><b>${r.generate.toFixed(1)}</b><small>tokens/s writing</small></div>` +
      `<div class="sp"><b>${Math.round(r.prompt).toLocaleString()}</b><small>tokens/s reading (${r.promptTokens.toLocaleString()}-token prompt)</small></div>` +
      `<div class="sp"><b>${r.gpuGB.toFixed(1)} GB</b><small>on GPU (${gpuPct}%), ${(r.totalGB - r.gpuGB).toFixed(1)} GB in RAM</small></div>`;
  } catch (err) {
    $('#speedRow').textContent = cleanErr(err);
  }
  e.target.disabled = false;
  e.target.textContent = 'Speed test';
};

/** Short label for a model name: drops the hf.co/org/ prefix, -GGUF and :latest. */
/** A model's name as the window shows it: "Qwen3.6-35B-A3B-uncensored-heretic-Native-MTP-Preserved-Q4_K_M.gguf" → "Qwen3.6-35B-A3B Heretic Q4_K_M". */
function shortModel(n) {
  if (!n) return '';
  let t = String(n).split(/[\/\\]/).pop().replace(/\.gguf$/i, '').replace(/-0000\d-of-0000\d$/i, '').replace(/:latest$/, '').replace(/-GGUF/i, '');
  t = t.replace(/[-_.]?Native-MTP-Preserved/i, '').replace(/[-_]uncensored/i, '').replace(/[-_]abliterated/i, '');
  t = t.replace(/[-_]heretic(?=[-_]|$)/i, ' Heretic').replace(/[-_]((?:I?Q\d|F16|BF16|F32)[\w]*)$/i, ' $1');
  return t.replace(/\s+/g, ' ').trim();
}

// Unsaved ticks survive the 20-second refresh until you save.
for (const id of ['releaseOnQuit', 'limitWarnings']) $('#' + id)?.addEventListener('change', (e) => (e.target.dataset.dirty = '1'));
$('#saveConn')?.addEventListener('click', () => delete $('#releaseOnQuit').dataset.dirty);
$('#saveCap')?.addEventListener('click', () => delete $('#limitWarnings').dataset.dirty);
