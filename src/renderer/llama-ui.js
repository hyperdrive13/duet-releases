/* llama.cpp run by Duet (Models → Local models with "llama.cpp" as the server type): install/update, the server's
   state, every model it can run (Duet's folder and Ollama's downloads), Hugging Face downloads, and Auto-tune in
   Models → Configuration. Loaded after models-ui.js and config-ui.js. Top-level names start with "ll". */
'use strict';

const llState = { latest: null, latestAsked: false, files: null, repo: '', showLog: false, search: null, sys: null, optsSet: false };
// Quick searches (the "Uncensored only" box decides whether they find abliterated builds or everything).
const LL_SUGGEST = ['qwen3.6 27b', 'qwen3.8 27b', '35b-a3b', 'gemma 4', 'hermes', 'llama', 'mistral', 'embedding'];

/** Shows the parts of the Local models pane that belong to the chosen server type. */
function llamaKindView(kind) {
  const ll = kind === 'llamacpp';
  $('#ollamaPull').classList.toggle('hidden', kind !== 'ollama');
  $('#llamaPull').classList.toggle('hidden', !ll);
  $('#localUrlRow').classList.toggle('hidden', ll || kind === 'polystrata' || kind === 'strata');
  $('#strataPathRow')?.classList.toggle('hidden', kind !== 'strata');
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
  $('#hfSuggest').querySelectorAll('button').forEach((b) => (b.onclick = () => { $('#hfRepo').value = b.dataset.n; llGo(); }));
  if (!llState.optsSet) {
    llState.optsSet = true;
    $('#hfUncensored').checked = s.uncensoredOnly !== false;
    $('#hfSort').value = s.hfSort || 'downloads';
    $('#hfToken').value = s.hfToken || '';
    $('#hfTokenBtn').textContent = s.hfToken ? 'Hugging Face token ✓' : 'Hugging Face token';
  }
}

async function llInstall() {
  try {
    await api.llama.install();
    llState.latestAsked = false;
    toast('llama.cpp is installed.');
  } catch (e) { toast(cleanErr(e)); }
  refreshModels();
}

// ---------- Hugging Face: search, pick a file, install ----------
const llIsRepo = (s) => /huggingface\.co\/|hf\.co\//i.test(s) || /^[\w.-]+\/[\w.-]+$/.test(s.trim());
const llNum = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n || 0));
const llAgo = (iso) => {
  if (!iso) return '';
  const d = (Date.now() - new Date(iso).getTime()) / 864e5;
  return d < 1 ? 'today' : d < 30 ? `${Math.floor(d)}d ago` : d < 365 ? `${Math.floor(d / 30)}mo ago` : `${Math.floor(d / 365)}y ago`;
};
async function llSys() {
  if (!llState.sys) llState.sys = await api.llama.system().catch(() => ({ vramMiB: 0, ramMiB: 0, ctx: 32768 }));
  return llState.sys;
}
/**
 * Will this file run well here? Measured on an RTX 3090: a 16.0 GB Q4_K_M took 19.2 GB with its vision file, a 32K
 * context over 2 slots and MTP, so about 3.2 GB on top of the weights (more for a longer context). Windows and other
 * apps keep about 1.5 GB of the card.
 */
function llFit(size, sys) {
  const GB = 2 ** 30;
  const need = size + (3.2 + Math.max(0, (sys.ctx || 32768) - 32768) / 32768 * 1.5) * GB;
  const vram = Math.max(0, (sys.vramMiB || 0) * 2 ** 20 - 1.5 * GB), ram = (sys.ramMiB || 0) * 2 ** 20;
  if (!sys.vramMiB) return need < ram * 0.7 ? ['mix', 'runs on CPU'] : ['big', 'too big for this PC'];
  if (need <= vram * 0.95) return ['gpu', 'fits on GPU'];
  if (need <= vram) return ['mix', 'tight on GPU'];
  if (need <= vram + ram * 0.6) return ['mix', 'GPU + RAM (slower)'];
  return ['big', 'too big for this PC'];
}
function llTags(m) {
  return [m.uncensored && '<span class="hf-tag unc">uncensored</span>', m.vision && '<span class="hf-tag vis">vision</span>',
    m.gated && '<span class="hf-tag gate">gated</span>', m.gguf === false && '<span class="hf-tag orig">original</span>',
    m.params && `<span class="hf-tag">${esc(m.params)}B</span>`].filter(Boolean).join('');
}

/** The search box: a repo or link opens its files; anything else searches Hugging Face. */
function llGo() {
  const v = $('#hfRepo').value.trim();
  if (v && llIsRepo(v)) llFind(v); else llSearch(v);
}

async function llSearch(query) {
  const res = $('#hfResults'), files = $('#hfFiles');
  files.innerHTML = '';
  res.innerHTML = '<div class="empty-note small"><span class="spinner"></span> Searching Hugging Face…</div>';
  const uncensored = $('#hfUncensored').checked, sort = $('#hfSort').value;
  try {
    const r = await api.llama.hfSearch({ query, sort, uncensored, limit: 40 });
    llState.search = r;
    if (!r.results.length) {
      res.innerHTML = `<div class="empty-note small">Nothing found${query ? ` for "${esc(query)}"` : ''}${uncensored ? '. Untick "Uncensored only" to search every model.' : '.'}</div>`;
      return;
    }
    res.innerHTML = (r.gguf ? '' : '<div class="hf-head">No GGUF repos matched, so these are original models: open one to see its GGUF versions.</div>') +
      r.results.map((m, i) => `<div class="hf-row hf-pick" data-i="${i}"><span class="mn" title="${esc(m.id)}">${esc(m.id)}</span><span class="hf-tags">${llTags(m)}</span>` +
        `<span class="mm">↓ ${llNum(m.downloads)} · ♥ ${llNum(m.likes)}${m.updated ? ` · ${llAgo(m.updated)}` : ''}</span><button class="small" data-i="${i}">${m.gguf === false ? 'GGUF versions' : 'Files'}</button></div>`).join('') +
      (r.results.length >= 40 ? '<div class="hf-more">Showing the top 40. Add words to narrow it down.</div>' : '');
    res.querySelectorAll('.hf-pick').forEach((row) => (row.onclick = () => llFind(r.results[Number(row.dataset.i)].id, true)));
  } catch (e) { res.innerHTML = `<div class="empty-note small">${esc(cleanErr(e))}</div>`; }
}

async function llFind(repo, fromSearch) {
  repo = repo || $('#hfRepo').value.trim();
  if (!repo) return;
  const box = $('#hfFiles');
  if (fromSearch) $('#hfResults').classList.add('hidden'); else { $('#hfResults').innerHTML = ''; $('#hfResults').classList.remove('hidden'); }
  const back = llState.search && fromSearch ? '<button class="hf-back" id="hfBack">← Back to results</button>' : '';
  box.innerHTML = back + '<div class="empty-note small"><span class="spinner"></span> Reading the repo…</div>';
  const bindBack = () => $('#hfBack')?.addEventListener('click', () => { box.innerHTML = ''; $('#hfResults').classList.remove('hidden'); });
  bindBack();
  try {
    const [r, sys] = await Promise.all([api.llama.hfFiles(repo), llSys()]);
    llState.files = r; llState.repo = r.repo;
    const head = `<div class="hf-head"><b>${esc(r.repo)}</b>${r.gated ? ' · <span class="hf-tag gate">gated</span>' : ''}${r.files.some((f) => f.mmproj) ? ' · has a vision file' : ''}` +
      `${sys.vramMiB ? ` · your GPU: ${(sys.vramMiB / 1024).toFixed(0)} GB` : ''}</div>`;
    const models = r.files.filter((f) => !f.mmproj);
    if (!models.length) {
      const qz = r.quantized || [];
      box.innerHTML = back + head + (qz.length
        ? `<div class="hf-head">This is an original model; llama.cpp needs a GGUF version. Pick one:</div>` + qz.map((m, i) =>
          `<div class="hf-row hf-pick" data-q="${i}"><span class="mn" title="${esc(m.id)}">${esc(m.id)}</span><span class="hf-tags">${m.uncensored ? '<span class="hf-tag unc">uncensored</span>' : ''}</span>` +
          `<span class="mm">↓ ${llNum(m.downloads)} · ♥ ${llNum(m.likes)}${m.updated ? ` · ${llAgo(m.updated)}` : ''}</span><button class="small">Files</button></div>`).join('')
        : '<div class="empty-note small">No GGUF files here, and nobody has published a GGUF version of it yet.</div>');
      bindBack();
      box.querySelectorAll('[data-q]').forEach((row) => (row.onclick = () => llFind(qz[Number(row.dataset.q)].id, fromSearch)));
      return;
    }
    const have = new Set((modelsState.status?.models || []).map((m) => m.name.split('/').pop()));
    box.innerHTML = back + head + models.map((f, i) => {
      const [cls, label] = llFit(f.size, sys);
      const got = have.has(f.parts[0].split('/').pop());
      return `<div class="hf-row"><span class="mn" title="${esc(f.file)}">${esc(f.file)}</span><span class="mm">${[f.quant, fmtBytes(f.size), f.parts.length > 1 ? `${f.parts.length} parts` : ''].filter(Boolean).map(esc).join(' · ')}</span>` +
        `<span class="hf-fit ${cls}">${esc(label)}</span>` +
        (got ? '<span class="badge use">installed</span>' : `<button class="small" data-i="${i}">Install</button><button class="small primary" data-i="${i}" data-use="1">Install &amp; use</button>`) + '</div>';
    }).join('');
    bindBack();
    box.querySelectorAll('button[data-i]').forEach((b) => (b.onclick = async () => {
      const f = models[Number(b.dataset.i)];
      const use = !!b.dataset.use;
      const [cls] = llFit(f.size, sys);
      const warn = cls === 'big' ? '\n\nThis file is bigger than your GPU and RAM can run well.' : cls === 'mix' ? '\n\nIt is bigger than your GPU, so part of it runs from system RAM (slower).' : '';
      if (!confirm(`Install ${f.file} (${fmtBytes(f.size)}) from ${r.repo}?${use ? '\n\nDuet switches to it when the download finishes.' : ''}${warn}`)) return;
      box.querySelectorAll('button[data-i]').forEach((x) => (x.disabled = true));
      try {
        const res = await api.llama.download({ repo: r.repo, file: f.file, use });
        state.settings = await api.getSettings();
        toast(res.used ? `Installed ${shortModel(res.name)} and switched to it. Click the power button to load it.` : `Installed ${shortModel(res.name)}. Pick "Use" in Installed models to switch to it.`);
      } catch (e) { toast(cleanErr(e)); }
      refreshModels();
      llFind(r.repo, fromSearch);
    }));
  } catch (e) { box.innerHTML = back + `<div class="empty-note small">${esc(cleanErr(e))}</div>`; bindBack(); }
}
$('#hfFind').onclick = llGo;
$('#hfRepo').addEventListener('keydown', (e) => { if (e.key === 'Enter') llGo(); });
$('#hfUncensored').onchange = () => { if (llState.search) llSearch(llState.search.query); };
$('#hfSort').onchange = async (e) => { state.settings = await api.setSettings({ hfSort: e.target.value }); if (llState.search) llSearch(llState.search.query); };
$('#hfTokenBtn').onclick = () => $('#hfTokenRow').classList.toggle('hidden');
$('#hfTokenSave').onclick = async () => {
  const t = $('#hfToken').value.trim();
  state.settings = await api.setSettings({ hfToken: t });
  $('#hfTokenBtn').textContent = t ? 'Hugging Face token ✓' : 'Hugging Face token';
  $('#hfTokenRow').classList.add('hidden');
  toast(t ? 'Hugging Face token saved.' : 'Hugging Face token removed.');
};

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
