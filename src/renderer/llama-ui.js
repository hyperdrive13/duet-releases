/* llama.cpp run by Duet (Models → Local models with "llama.cpp" as the server type): install/update, the server's
   state, every model it can run (Duet's folder and Ollama's downloads), Hugging Face downloads, and Auto-tune in
   Models → Configuration. Loaded after models-ui.js and config-ui.js. Top-level names start with "ll". */
'use strict';

const llState = { latest: null, latestAsked: false, files: null, repo: '', showLog: false };
const LL_SUGGEST = ['huihui-ai/Huihui-Qwen3.6-35B-A3B-abliterated-MTP-GGUF', 'unsloth/Qwen3-30B-A3B-GGUF', 'unsloth/gpt-oss-20b-GGUF', 'unsloth/gemma-3-27b-it-GGUF'];

/** Shows the parts of the Local models pane that belong to the chosen server type. */
function llamaKindView(kind) {
  const ll = kind === 'llamacpp';
  $('#ollamaPull').classList.toggle('hidden', kind !== 'ollama');
  $('#llamaPull').classList.toggle('hidden', !ll);
  $('#localUrlRow').classList.toggle('hidden', ll);
  $('#llamaConn').classList.toggle('hidden', !ll);
}

function llamaRenderLocal(st, s) {
  llamaKindView(document.activeElement === $('#localKind') ? $('#localKind').value : st.kind);
  if (st.kind !== 'llamacpp') return;
  if (!document.activeElement?.closest('#llamaConn')) {
    $('#llamaPath').value = s.llamaPath || '';
    $('#llamaModelsDir').value = s.llamaModelsDir || '';
    $('#llamaModelsDir').placeholder = st.modelsDir || "Duet's models folder";
    $('#llamaUseOllamaModels').checked = s.llamaUseOllamaModels !== false;
    $('#llamaPort').value = s.llamaPort || '';
  }
  // The program and its server.
  if (!llState.latestAsked && st.installed && !st.custom) {
    llState.latestAsked = true;
    api.llama.latest().then((r) => { llState.latest = r?.error ? null : r; if (modelsDlg.open) renderModels(); }).catch(() => {});
  }
  const lm = (st.loadedModels || [])[0];
  const update = llState.latest && st.version && llState.latest.build !== st.version ? llState.latest : null;
  const row = $('#serverRow');
  if (!st.installed) {
    row.innerHTML = `<span class="st bad"></span><div class="grow"><b>llama.cpp isn't installed yet</b><small>${st.custom ? `Nothing at ${esc(st.exe)}. Fix the path below, or empty it to use Duet's own copy.` : "Duet downloads the official build for your graphics card from GitHub (ggml-org/llama.cpp) and keeps it in its own folder. Ollama isn't needed."}</small></div>` +
      (st.custom ? '' : '<button class="small primary" id="llInstall">Install llama.cpp</button>');
  } else {
    row.innerHTML = `<span class="st ${st.serverUp ? 'ok' : ''}"></span><div class="grow"><b>${st.version ? `llama.cpp ${esc(st.version)}${st.backend ? ` (${esc(st.backend)})` : ''}` : st.custom ? 'Your llama-server' : 'llama.cpp'} ${st.serverUp ? `is running${lm ? ` ${esc(shortModel(lm.name))}` : ''}` : 'is ready'}</b>` +
      `<small>${st.serverUp ? `On port ${st.port}. ` : 'It starts when the local model is needed and stops when you release it. '}${st.models.length} model${st.models.length === 1 ? '' : 's'} available${update ? ` · ${esc(update.build)} is available` : ''}</small></div>` +
      (update ? '<button class="small" id="llInstall">Update</button>' : '') +
      (st.serverUp ? '<button class="small" id="llStop">Stop</button>' : '') +
      `<button class="small" id="llLog">${llState.showLog ? 'Hide log' : 'Log'}</button>`;
  }
  $('#llInstall')?.addEventListener('click', llInstall);
  $('#llStop')?.addEventListener('click', async () => { await api.llama.stop(); refreshModels(); });
  $('#llLog')?.addEventListener('click', async () => { llState.showLog = !llState.showLog; renderModels(); });
  let log = $('#llLogBox');
  if (llState.showLog && st.installed) {
    if (!log) { log = document.createElement('pre'); log.id = 'llLogBox'; log.className = 'll-log'; row.after(log); }
    api.llama.log().then((t) => { log.textContent = t || '(empty)'; log.scrollTop = log.scrollHeight; });
  } else log?.remove();

  // Models it can run.
  const list = $('#modelList');
  if (!st.models.length) {
    list.innerHTML = `<div class="empty-note">No models yet. Download one from Hugging Face below${s.llamaUseOllamaModels === false ? ', or switch on "Also use models downloaded with Ollama"' : ''}.</div>`;
  } else {
    list.innerHTML = '';
    for (const m of st.models) {
      const active = m.name === s.localModel;
      const el = document.createElement('div');
      el.className = 'model-item' + (active ? ' active' : '');
      el.innerHTML = `<i class="dot local"></i><span class="mn" title="${esc(m.name)}">${esc(m.name)}</span>` +
        `<span class="mm">${[m.quant, m.size ? fmtBytes(m.size) : '', m.vision ? 'vision' : '', m.source === 'ollama' ? "from Ollama's folder" : 'Duet'].filter(Boolean).map(esc).join(' · ')}</span>` +
        (active ? '<span class="badge use">in use</span>' : '<button class="small" data-use>Use</button>') +
        (m.source === 'duet' ? '<button class="small danger" data-del>Delete</button>' : '');
      el.querySelector('[data-use]')?.addEventListener('click', async () => { await api.local.use(m.name); toast(`Local model set to ${shortModel(m.name)}`); refreshModels(); });
      el.querySelector('[data-del]')?.addEventListener('click', async () => {
        if (!confirm(`Delete ${m.name} (${fmtBytes(m.size)}) from this PC? You can download it again later.`)) return;
        try { await api.local.remove(m.name); toast(`Deleted ${m.name}`); } catch (err) { toast(cleanErr(err)); }
        refreshModels();
      });
      list.appendChild(el);
    }
  }
  $('#hfSuggest').innerHTML = LL_SUGGEST.map((n) => `<button data-n="${esc(n)}">${esc(n)}</button>`).join('');
  $('#hfSuggest').querySelectorAll('button').forEach((b) => (b.onclick = () => { $('#hfRepo').value = b.dataset.n; llFind(); }));
  $('#hfFind').disabled = !st.installed && !st.custom ? false : false;
}

async function llInstall() {
  try {
    await api.llama.install();
    llState.latestAsked = false;
    toast('llama.cpp is installed.');
  } catch (e) { toast(cleanErr(e)); }
  refreshModels();
}

// ---------- Hugging Face ----------
async function llFind() {
  const repo = $('#hfRepo').value.trim();
  if (!repo) return;
  const box = $('#hfFiles');
  box.innerHTML = '<div class="empty-note"><span class="spinner"></span> Looking…</div>';
  try {
    const r = await api.llama.hfFiles(repo);
    llState.files = r; llState.repo = r.repo;
    const models = r.files.filter((f) => !f.mmproj);
    if (!models.length) { box.innerHTML = '<div class="empty-note">No GGUF model files in that repo.</div>'; return; }
    const have = new Set((modelsState.status?.models || []).map((m) => m.name.split('/').pop()));
    box.innerHTML = `<div class="hf-head">${esc(r.repo)}${r.files.some((f) => f.mmproj) ? ' · has a vision file' : ''}</div>` + models.map((f, i) =>
      `<div class="hf-row"><span class="mn" title="${esc(f.file)}">${esc(f.file)}</span><span class="mm">${[f.quant, fmtBytes(f.size), f.parts.length > 1 ? `${f.parts.length} parts` : ''].filter(Boolean).map(esc).join(' · ')}</span>` +
      (have.has(f.parts[0].split('/').pop()) ? '<span class="badge use">downloaded</span>' : `<button class="small" data-i="${i}">Download</button>`) + '</div>').join('');
    box.querySelectorAll('button[data-i]').forEach((b) => (b.onclick = async () => {
      const f = models[Number(b.dataset.i)];
      if (!confirm(`Download ${f.file} (${fmtBytes(f.size)}) from Hugging Face?`)) return;
      box.querySelectorAll('button[data-i]').forEach((x) => (x.disabled = true));
      try { const res = await api.llama.download({ repo: r.repo, file: f.file }); toast(`Downloaded ${res.name}`); } catch (e) { toast(cleanErr(e)); }
      refreshModels();
      llFind();
    }));
  } catch (e) { box.innerHTML = `<div class="empty-note">${esc(cleanErr(e))}</div>`; }
}
$('#hfFind').onclick = llFind;
$('#hfRepo').addEventListener('keydown', (e) => { if (e.key === 'Enter') llFind(); });

// ---------- progress (install, download, auto-tune) ----------
function llProgress(p) {
  if (p.job === 'tune') { llTuneProgress(p); return; }
  const box = $('#pullProgress');
  if (p.status === 'done') { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const pct = p.total ? Math.floor(((p.completed || 0) / p.total) * 100) : null;
  $('#ppLabel').textContent = `${p.status === 'success' ? 'Done' : p.status || p.label || ''}${pct != null ? ` · ${pct}% of ${fmtBytes(p.total)}` : ''}`;
  $('#ppBar').style.width = (pct ?? (p.status === 'success' ? 100 : 3)) + '%';
  $('#pullCancel').onclick = () => api.llama.cancel();
}
api.onTurnEvent((ev) => {
  if (ev.type === 'llama-progress') llProgress(ev);
  if (ev.type === 'local-changed' && modelsDlg.open) refreshModels();
});

// ---------- Auto-tune ----------
const llTune = { rows: [], running: false };
function llTuneRender(extra = '') {
  const out = $('#tuneOut');
  out.innerHTML = (llTune.rows.length ? `<table class="tune-table"><thead><tr><th>Setting</th><th>Writing</th><th>Reading</th></tr></thead><tbody>${llTune.rows.map((r) =>
    `<tr class="${r.best ? 'best' : ''}"><td>${esc(String(r.value))}</td><td>${r.failed ? "didn't fit" : `${r.writeTps} tok/s`}</td><td>${r.failed ? '' : `${Number(r.readTps).toLocaleString()} tok/s`}</td></tr>`).join('')}</tbody></table>` : '') + extra;
}
function llTuneProgress(p) {
  if (p.status === 'done') { llTune.running = false; $('#tuneBtn').textContent = 'Auto-tune'; return; }
  llTune.running = true;
  $('#tuneBtn').textContent = 'Stop';
  if (p.row) llTune.rows.push(p.row);
  llTuneRender(`<div class="tune-status"><span class="spinner"></span> ${esc(p.status || 'Working…')}</div>`);
}
$('#tuneBtn').onclick = async () => {
  if (llTune.running) { api.llama.cancel(); return; }
  const s = state.settings || {};
  if (!s.localModel) { toast('Pick a local model first.'); return; }
  if (cfgState.dirty) { toast('Save your changes first, so Auto-tune uses them.'); return; }
  if (!confirm(`Auto-tune ${shortModel(s.localModel)} at a context of ${(s.localCtx || 32768).toLocaleString()} tokens? It loads the model several times and takes a few minutes.`)) return;
  llTune.rows = [];
  llTuneRender('<div class="tune-status"><span class="spinner"></span> Starting…</div>');
  try {
    const r = await api.llama.autotune();
    llTune.rows = r.results.map((x) => ({ ...x, best: x.value === r.value }));
    const what = r.setting === 'localCpuMoe' ? `${r.value} layers' experts in system RAM` : `${r.value} layers on the GPU`;
    llTuneRender(`<div class="tune-status ok">Saved: ${esc(what)}, writing ${r.best.writeTps} tok/s and reading ${Number(r.best.readTps).toLocaleString()} tok/s${r.results.some((x) => !x.failed && x.writeTps > r.best.writeTps) ? ". It's one layer back from where the GPU is full, so other apps using a little GPU memory can't slow it down" : ''}.</div>`);
    cfgState.dirty = false;
    state.settings = await api.getSettings();
    refreshModels();
  } catch (e) {
    llTuneRender(`<div class="tune-status">${esc(e?.message?.includes('Stopped') ? 'Stopped. Your settings are unchanged.' : cleanErr(e))}</div>`);
  }
};

// A job that was running when the panel opened again.
$('#openModels')?.addEventListener('click', async () => { const j = await api.llama.job().catch(() => null); if (j) { const { row, ...rest } = j; llProgress({ job: j.kind, ...rest }); } });
