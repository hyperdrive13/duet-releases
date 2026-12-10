/* Models → Control (Duet multimodel spec). Full control of the local model:
   - uncensored-only model list and the curated uncensored catalog (download straight from Hugging Face),
   - every llama-server option of the installed build (read from its own --help, so nothing is missing),
   - per-role request profiles (head = replies and agents, background = reflection, naming, titles, summaries)
     with every sampling field llama-server accepts,
   - Duet's own agent limits and memory budgets,
   - live server view (command line, /props, /slots, /metrics), apply-and-restart, tool-calling test,
   - named presets with export and import.
   Uses app.js globals ($, esc, api, state, toast) and models-ui.js (refreshModels, fmtBytes). Names start with "ctl". */
'use strict';

const ctlPane = document.querySelector('[data-mpane="control"]');
const ctl = { cat: null, flags: {}, req: { head: {}, background: {} }, tune: {}, role: 'head', filter: '', changedOnly: false, dirty: false, loaded: false };
const CTL_TUNE = [
  ['agentMaxSteps', 'Tool steps per answer', 0, 'How many tool calls the head model may make for one answer. 0 = unlimited.'],
  ['subAgentSteps', 'Tool steps per sub-agent', 0, 'Limit for each agent run (run_agent / spawn_agent). 0 = the default of 25 (a worker always has a limit).'],
  ['nameMinDays', 'Name: at least days together', 7, 'The head model chooses its own name no sooner than this many days after it starts working with you.'],
  ['nameMinReplies', 'Name: at least replies', 30, 'And not before a random reply between this and this + 20 (it must also have used its tools).'],
  ['selfCheckSteps', 'Self-check steps', 15, 'Tool steps the self-check pass may use.'],
  ['compactRatio', 'Compact at (share of context)', 0.5, 'History is summarised once it fills this share of the context (0.1–0.9).'],
  ['compactKeep', 'Messages kept when compacting', 4, 'The newest messages stay word for word.'],
  ['historyClip', 'Characters kept per message', 8000, 'Each stored message is clipped to this length.'],
  ['contextBudgetBig', 'Memory briefing (bytes)', 90000, 'How much memory text the local, Claude, ChatGPT and Grok briefings may carry.'],
  ['contextBudget', 'Gemini memory briefing (bytes)', 20000, 'Gemini\'s CLI caps rule files at 24 KB.'],
  ['localReflectEvery', 'Reflect every N replies', 5, 'How often the background reflection runs.'],
  ['llamaSlots', 'Server slots (Duet)', 2, 'Parallel slots; background jobs use the second. The --parallel flag below overrides this.'],
];
const ctlEl = (s) => ctlPane.querySelector(s);

async function ctlLoad(force) {
  if (ctl.loaded && !force) return ctlRender();
  ctlEl('#ctlFlags').innerHTML = '<p class="pane-note">Reading llama-server\'s options…</p>';
  ctl.cat = await api.control.catalog().catch((e) => ({ error: e.message }));
  ctl.loaded = true;
  ctlFromSettings();
  ctlRender();
}

function ctlFromSettings() {
  const s = state.settings || {};
  ctl.flags = { ...(s.llamaFlags || {}) };
  ctl.req = { head: { ...(s.llamaRequest?.head || {}) }, background: { ...(s.llamaRequest?.background || {}) } };
  ctl.tune = Object.fromEntries(CTL_TUNE.map(([k]) => [k, s[k] ?? '']));
  ctl.dirty = false;
}

function ctlRender() {
  const s = state.settings || {};
  ctlEl('#ctlUncensored').checked = s.uncensoredOnly !== false;
  const st = modelsState.status || {};
  ctlEl('#ctlHidden').textContent = st.hidden ? `${st.hidden} other model${st.hidden === 1 ? '' : 's'} hidden.` : '';
  ctlRenderCatalog();
  ctlRenderTune();
  ctlRenderRequest();
  ctlRenderFlags();
  ctlRenderPresets();
  ctlPreview();
  ctlLive();
  ctlMarkDirty(ctl.dirty);
}

// ---------- uncensored catalog ----------
function ctlRenderCatalog() {
  const list = ctl.cat?.models || [];
  const roles = { head: 'Head', worker: 'Worker / background', embedding: 'Memory embeddings' };
  ctlEl('#ctlCatalog').innerHTML = Object.entries(roles).map(([role, title]) => {
    const rows = list.filter((m) => m.role === role);
    return `<div class="ctl-cat-group"><b>${title}</b>${rows.map((m) => `
      <div class="ctl-cat" data-repo="${esc(m.repo)}">
        <div class="grow"><span class="ctl-cat-name">${esc(m.label)}</span>
          <small>${esc(m.repo)} · ${esc(m.method)}${m.sizeGB ? ` · ${m.quant} ≈ ${m.sizeGB} GB` : ''}${m.vision ? ' · vision' : ''}${m.mtp ? ' · MTP draft' : ''}${m.moe ? ' · MoE' : ''}</small>
          <small class="muted">${esc(m.notes)}</small>
          <div class="ctl-files hidden"></div></div>
        <button class="small" data-act="files">Files</button>
      </div>`).join('')}</div>`;
  }).join('');
}
ctlPane.addEventListener('click', async (e) => {
  const b = e.target.closest('button[data-act]');
  if (!b) return;
  const row = b.closest('.ctl-cat');
  if (b.dataset.act === 'files') {
    const box = row.querySelector('.ctl-files');
    if (!box.classList.toggle('hidden')) {
      box.innerHTML = '<small>Listing files…</small>';
      try {
        const r = await api.llama.hfFiles(row.dataset.repo);
        box.innerHTML = r.files.filter((f) => !f.mmproj).map((f) => `<div class="ctl-file"><span>${esc(f.file)}</span><small>${esc(f.quant || '')} · ${fmtBytes(f.size)}</small><button class="small" data-act="dl" data-file="${esc(f.file)}">Download</button></div>`).join('') || '<small>No GGUF files in this repo.</small>';
      } catch (err) { box.innerHTML = `<small class="err">${esc(cleanErr(err))}</small>`; }
    }
  }
  if (b.dataset.act === 'dl') {
    b.disabled = true;
    api.llama.download({ repo: row.dataset.repo, file: b.dataset.file }).then(() => { toast(`Downloaded ${b.dataset.file}`); refreshModels(); }).catch((err) => toast(cleanErr(err)));
    toast(`Downloading ${b.dataset.file}: progress shows in Local models. The vision file comes with it when the repo has one.`);
  }
});
ctlEl('#ctlUncensored').onchange = async (e) => { state.settings = await api.setSettings({ uncensoredOnly: e.target.checked }); refreshModels(); };

// ---------- Duet tunables ----------
function ctlRenderTune() {
  ctlEl('#ctlTune').innerHTML = CTL_TUNE.map(([k, label, def, hint]) =>
    `<label>${esc(label)}<input type="number" step="any" data-tune="${k}" value="${esc(ctl.tune[k] ?? '')}" placeholder="${def}" /><small>${esc(hint)}</small></label>`).join('');
}

// ---------- request profiles ----------
function ctlRenderRequest() {
  ctlPane.querySelectorAll('[data-role]').forEach((b) => b.classList.toggle('active', b.dataset.role === ctl.role));
  const prof = ctl.req[ctl.role] || {};
  const groups = new Map();
  for (const [g, k, t, hint] of ctl.cat?.request || []) (groups.get(g) || groups.set(g, []).get(g)).push({ k, t, hint });
  ctlEl('#ctlRequest').innerHTML = [...groups].map(([g, fields]) => `<div class="ctl-group"><h5>${esc(g)}</h5><div class="three-col">${fields.map(({ k, t, hint }) => {
    const v = prof[k] ?? '';
    const input = t === 'bool'
      ? `<select data-req="${k}"><option value="">Default</option><option value="true"${v === true || v === 'true' ? ' selected' : ''}>On</option><option value="false"${v === false || v === 'false' ? ' selected' : ''}>Off</option></select>`
      : t === 'json' || t === 'text'
        ? `<textarea rows="${k === 'grammar' || k === 'json_schema' ? 3 : 1}" data-req="${k}" spellcheck="false">${esc(typeof v === 'string' ? v : JSON.stringify(v))}</textarea>`
        : `<input type="number" step="any" data-req="${k}" value="${esc(v)}" />`;
    return `<label><code>${esc(k)}</code>${input}<small>${esc(hint)}</small></label>`;
  }).join('')}</div></div>`).join('');
}
ctlPane.querySelectorAll('[data-role]').forEach((b) => (b.onclick = () => { ctlCollect(); ctl.role = b.dataset.role; ctlRenderRequest(); }));
ctlEl('#ctlCopyRole').onclick = () => {
  ctlCollect();
  const other = ctl.role === 'head' ? 'background' : 'head';
  ctl.req[other] = { ...ctl.req[ctl.role] };
  ctlMarkDirty(true);
  toast(`Copied the ${ctl.role} profile to ${other}.`);
};

// ---------- llama-server flags ----------
function ctlRenderFlags() {
  const box = ctlEl('#ctlFlags');
  if (ctl.cat?.error || !ctl.cat?.flags) {
    box.innerHTML = `<p class="pane-note">${ctl.cat?.installed === false ? 'Install llama.cpp in Local models first: this list is read from llama-server itself.' : `Couldn't read llama-server's options.${ctl.cat?.error ? ' ' + esc(ctl.cat.error) : ''}`}</p>`;
    return;
  }
  ctlEl('#ctlVersion').textContent = ctl.cat.version ? `llama-server ${ctl.cat.version} · ${ctl.cat.flags.length} options` : '';
  const q = ctl.filter.toLowerCase();
  const sections = new Map();
  for (const f of ctl.cat.flags) {
    if (f.removed || f.managed) continue;
    const set = ctl.flags[f.key] !== undefined && ctl.flags[f.key] !== '';
    if (ctl.changedOnly && !set) continue;
    if (q && !`${f.aliases.join(' ')} ${f.desc} ${f.env || ''}`.toLowerCase().includes(q)) continue;
    (sections.get(f.section) || sections.set(f.section, []).get(f.section)).push(f);
  }
  const title = { common: 'Model, memory and hardware', sampling: 'Sampling (server defaults)', speculative: 'Speculative decoding', 'example-specific': 'Server, chat, reasoning and embeddings' };
  box.innerHTML = [...sections].map(([sec, list]) => `<details class="ctl-sec" ${q || ctl.changedOnly ? 'open' : ''}><summary>${esc(title[sec] || sec)} <small>${list.length}</small></summary>${list.map(ctlFlagRow).join('')}</details>`).join('')
    || '<p class="pane-note">No option matches.</p>';
}
function ctlFlagRow(f) {
  const v = ctl.flags[f.key];
  let input;
  if (!f.arg) {
    input = `<select data-flag="${esc(f.key)}"><option value="">Default${f.def ? ` (${esc(f.def)})` : ''}</option><option value="true"${v === true ? ' selected' : ''}>On (${esc(f.key)})</option>${f.negatable ? `<option value="false"${v === false ? ' selected' : ''}>Off (${esc(f.aliases.find((a) => a.startsWith('--no-')))})</option>` : ''}</select>`;
  } else if (f.choices && !f.multi) {
    input = `<select data-flag="${esc(f.key)}"><option value="">Default${f.def ? ` (${esc(f.def)})` : ''}</option>${f.choices.map((c) => `<option${String(v) === c ? ' selected' : ''}>${esc(c)}</option>`).join('')}</select>`;
  } else {
    input = `<input type="text" data-flag="${esc(f.key)}" value="${esc(v ?? '')}" placeholder="${esc(f.def || f.arg)}" spellcheck="false"${f.multi ? ` list="ctl-dl-${esc(f.key.slice(2))}"` : ''} />` +
      (f.multi ? `<datalist id="ctl-dl-${esc(f.key.slice(2))}">${f.choices.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>` : '');
  }
  const set = v !== undefined && v !== '';
  return `<div class="ctl-flag${set ? ' set' : ''}"><div class="ctl-flag-name"><code>${esc(f.aliases.join(', '))}</code>${f.arg ? ` <i>${esc(f.arg.length > 40 ? 'LIST' : f.arg)}</i>` : ''}<small>${esc(f.desc)}</small></div><div class="ctl-flag-in">${input}</div></div>`;
}
ctlEl('#ctlSearch').oninput = (e) => { ctlCollect(); ctl.filter = e.target.value.trim(); ctlRenderFlags(); };
ctlEl('#ctlChanged').onchange = (e) => { ctlCollect(); ctl.changedOnly = e.target.checked; ctlRenderFlags(); };

// ---------- collect, save, presets ----------
function ctlCollect() {
  ctlPane.querySelectorAll('[data-flag]').forEach((el) => {
    const v = el.value.trim();
    if (v === '') delete ctl.flags[el.dataset.flag];
    else ctl.flags[el.dataset.flag] = v === 'true' ? true : v === 'false' ? false : v;
  });
  const prof = ctl.req[ctl.role] ||= {};
  ctlPane.querySelectorAll('[data-req]').forEach((el) => { const v = el.value.trim(); if (v === '') delete prof[el.dataset.req]; else prof[el.dataset.req] = v; });
  ctlPane.querySelectorAll('[data-tune]').forEach((el) => { ctl.tune[el.dataset.tune] = el.value.trim(); });
}
function ctlPatch() {
  ctlCollect();
  const tune = {};
  for (const [k, , def] of CTL_TUNE) { const n = Number(ctl.tune[k]); tune[k] = ctl.tune[k] === '' || !Number.isFinite(n) ? def : n; }
  return { llamaFlags: { ...ctl.flags }, llamaRequest: { head: { ...ctl.req.head }, background: { ...ctl.req.background } }, ...tune };
}
function ctlMarkDirty(on) { ctl.dirty = on; ctlEl('#ctlSave').classList.toggle('primary', on); ctlEl('#ctlDirty').textContent = on ? 'Unsaved changes' : ''; }
ctlPane.addEventListener('input', (e) => { if (e.target.closest('[data-flag],[data-req],[data-tune]')) ctlMarkDirty(true); });
ctlPane.addEventListener('change', (e) => { if (e.target.closest('[data-flag],[data-req],[data-tune]')) ctlMarkDirty(true); });

async function ctlSave(restart) {
  state.settings = await api.setSettings(ctlPatch());
  ctlMarkDirty(false);
  await ctlPreview();
  if (restart) {
    const eng = ctlEngine();
    ctlEl('#ctlLive').innerHTML = `<small>Restarting ${eng} with the new options…</small>`;
    try { const r = await api.control.restart(); toast(r?.note || `${eng} restarted with your options.`); } catch (e) { toast(cleanErr(e)); }
    ctlLive();
  } else toast('Saved. Request profiles apply to the next reply; server options when the model next loads (or Apply and restart).');
}
ctlEl('#ctlSave').onclick = () => ctlSave(false);
ctlEl('#ctlApply').onclick = () => ctlSave(true);
ctlEl('#ctlRevert').onclick = () => { ctlFromSettings(); ctlRender(); };
ctlEl('#ctlClearFlags').onclick = () => { if (confirm('Clear every llama-server option you set? Duet\'s own values apply again.')) { ctl.flags = {}; ctlRenderFlags(); ctlMarkDirty(true); } };

function ctlRenderPresets() {
  const p = state.settings?.controlPresets || {};
  const sel = ctlEl('#ctlPresetList');
  sel.innerHTML = '<option value="">Presets…</option>' + Object.keys(p).sort().map((n) => `<option>${esc(n)}</option>`).join('');
}
ctlEl('#ctlPresetSave').onclick = async () => {
  const name = (await askText('Name this preset (saves every Control setting):', '', { ok: 'Save' }))?.trim();
  if (!name) return;
  const presets = { ...(state.settings.controlPresets || {}), [name]: ctlPatch() };
  state.settings = await api.setSettings({ controlPresets: presets });
  ctlRenderPresets();
  toast(`Preset "${name}" saved.`);
};
ctlEl('#ctlPresetList').onchange = (e) => {
  const p = state.settings.controlPresets?.[e.target.value];
  if (!p) return;
  ctl.flags = { ...(p.llamaFlags || {}) };
  ctl.req = { head: { ...(p.llamaRequest?.head || {}) }, background: { ...(p.llamaRequest?.background || {}) } };
  ctl.tune = Object.fromEntries(CTL_TUNE.map(([k]) => [k, p[k] ?? '']));
  ctlRenderTune(); ctlRenderRequest(); ctlRenderFlags();
  ctlMarkDirty(true);
  toast(`Loaded "${e.target.value}". Save or Apply to use it.`);
};
ctlEl('#ctlPresetDelete').onclick = async () => {
  const name = ctlEl('#ctlPresetList').value;
  if (!name || !confirm(`Delete preset "${name}"?`)) return;
  const presets = { ...(state.settings.controlPresets || {}) };
  delete presets[name];
  state.settings = await api.setSettings({ controlPresets: presets });
  ctlRenderPresets();
};
ctlEl('#ctlExport').onclick = () => {
  const blob = new Blob([JSON.stringify({ duetControl: 1, ...ctlPatch() }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'duet-control.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};
ctlEl('#ctlImport').onclick = () => ctlEl('#ctlImportFile').click();
ctlEl('#ctlImportFile').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const p = JSON.parse(await file.text());
    if (!p.duetControl) throw new Error('Not a Duet Control file.');
    ctl.flags = { ...(p.llamaFlags || {}) };
    ctl.req = { head: { ...(p.llamaRequest?.head || {}) }, background: { ...(p.llamaRequest?.background || {}) } };
    ctl.tune = Object.fromEntries(CTL_TUNE.map(([k]) => [k, p[k] ?? '']));
    ctlRenderTune(); ctlRenderRequest(); ctlRenderFlags();
    ctlMarkDirty(true);
    toast('Imported. Save or Apply to use it.');
  } catch (err) { toast(cleanErr(err)); }
  e.target.value = '';
};

// ---------- live view ----------
async function ctlPreview() {
  const line = await api.control.preview().catch(() => null);
  ctlEl('#ctlCmd').textContent = line || 'Pick a local model to see the command line.';
}
const ctlEngine = () => ((state.settings || {}).localKind === 'polystrata' ? 'PolyStrata' : 'llama-server');
const ctlPct = (x) => (x == null ? '?' : `${Math.round(x * 100)}%`);
const ctlBar = (x) => `<i class="ctl-meter"><i style="width:${Math.max(0, Math.min(100, Math.round((x || 0) * 100)))}%"></i></i>`;
/** PolyStrata's live view: what it is running, how fast, how much of each prompt comes from its cache, the hardware. */
function ctlLivePs(box, r) {
  if (!r?.running) { box.innerHTML = `<small>${r?.starting ? 'PolyStrata is loading the model…' : 'PolyStrata is not running. Turn the local model on (power button), or Apply and restart.'}</small>`; return; }
  const g = r.gpu || {};
  box.innerHTML = `<div class="ctl-live-grid">
    <span>Engine</span><b>PolyStrata ${esc(r.version || '')}${r.ours ? '' : ' <small class="muted">(started outside Duet)</small>'}</b>
    <span>Model</span><b>${esc(shortModel(r.model || ''))}${r.images ? ' · vision' : ''}</b>
    <span>Context</span><b>${r.ctx ? r.ctx.toLocaleString() : '?'} tokens · ${r.slots || '?'} slots (${r.busy} busy)</b>
    <span>Now</span><b>${esc(r.phase || 'idle')}</b>
    <span>Writing</span><b>${r.tokS != null ? `${r.tokS.toFixed(0)} tok/s` : '–'}${r.tokSMean != null ? ` <small class="muted">avg ${r.tokSMean.toFixed(0)}</small>` : ''}</b>
    <span>Reading</span><b>${r.prefillMean != null ? `${Math.round(r.prefillMean).toLocaleString()} tok/s` : '–'}</b>
    <span>Prompt cache reuse</span><b>${ctlBar(r.reuse)} ${ctlPct(r.reuse)} <small class="muted">of ${r.requests} requests' prompt tokens</small></b>
    <span>MTP drafts kept</span><b>${r.drafts == null ? '–' : `${ctlBar(r.drafts)} ${ctlPct(r.drafts)}`}</b>
    <span>Conversation cache</span><b>${fmtBytes(r.cacheMiB * 2 ** 20)} of ${fmtBytes(r.cacheBudgetMiB * 2 ** 20)}</b>
    <span>GPU</span><b>${ctlBar(g.total ? g.used / g.total : 0)} ${fmtBytes(g.used)} / ${fmtBytes(g.total)}${g.util != null ? ` · ${g.util}% busy` : ''}${g.temp != null ? ` · ${g.temp}°C` : ''}</b>
    <span>System RAM</span><b>${ctlBar(r.ram?.total ? r.ram.used / r.ram.total : 0)} ${fmtBytes(r.ram?.used || 0)} / ${fmtBytes(r.ram?.total || 0)}${r.cpu != null ? ` · CPU ${Math.round(r.cpu)}%` : ''}</b>
  </div>${r.note ? `<small>${esc(r.note)}</small>` : ''}`;
}
async function ctlLive() {
  const box = ctlEl('#ctlLive');
  const r = await api.control.live().catch(() => null);
  if (r?.kind === 'polystrata') return ctlLivePs(box, r);
  if (!r?.running) { box.innerHTML = '<small>llama-server is not running. It starts with the next local reply, or with Apply and restart.</small>'; return; }
  const p = r.props || {};
  const slots = Array.isArray(r.slots) ? r.slots : [];
  const m = /llamacpp:predicted_tokens_seconds\s+([\d.]+)/.exec(r.metrics || '');
  const pr = /llamacpp:prompt_tokens_seconds\s+([\d.]+)/.exec(r.metrics || '');
  const gen = p.default_generation_settings || {};
  box.innerHTML = `<div class="ctl-live-grid">
    <span>Model</span><b>${esc(shortModel(r.model || ''))}</b>
    <span>Context</span><b>${(gen.n_ctx || p.n_ctx || '?').toLocaleString?.() ?? esc(gen.n_ctx)} tokens${p.total_slots ? ` · ${p.total_slots} slots` : ''}</b>
    <span>Slots busy</span><b>${slots.filter((x) => x.is_processing).length} / ${slots.length || p.total_slots || '?'}</b>
    <span>GPU memory used</span><b>${r.vram ? fmtBytes(r.vram) : '?'}</b>
    ${m ? `<span>Writing</span><b>${Number(m[1]).toFixed(1)} tok/s</b>` : ''}${pr ? `<span>Reading</span><b>${Number(pr[1]).toFixed(0)} tok/s</b>` : ''}
    <span>Chat template</span><b>${p.chat_template ? (/tool/i.test(p.chat_template) ? 'has tools' : 'no tools: Duet uses its text tool format') : '?'}</b>
  </div>${m ? '' : '<small class="muted">Speeds need --metrics (set it under Server below).</small>'}`;
}
ctlEl('#ctlRefresh').onclick = () => { ctlPreview(); ctlLive(); };
// Live while you look at it: every 3 s while the Control pane is on screen and the window is visible.
setInterval(() => { if (!document.hidden && ctlPane.offsetParent && ctl.loaded && !ctlLive.busy) { ctlLive.busy = true; ctlLive().finally(() => { ctlLive.busy = false; }); } }, 3000);
ctlEl('#ctlTest').onclick = async () => {
  const out = ctlEl('#ctlTestOut');
  out.textContent = 'Asking the model to call a test tool…';
  const r = await api.control.testTools().catch((e) => ({ ok: false, error: e.message }));
  out.innerHTML = r.ok
    ? `<b class="ok-text">Tool calling works</b> · clean call in ${(r.ms / 1000).toFixed(1)} s: <code>${esc(JSON.stringify(r.call))}</code>`
    : r.error ? `<b class="err">Test failed:</b> ${esc(r.error)}${r.hint ? ` <small>${esc(r.hint)}</small>` : ''}`
      : r.viaText ? '<b>Works through Duet\'s text format</b> (the model wrote &lt;tool_call&gt; tags instead of a native call). Duet handles this, but native calls are faster: try --jinja or a chat template file.'
        : `<b class="err">No clean tool call.</b> ${r.call ? `It called <code>${esc(JSON.stringify(r.call))}</code>.` : `It answered: <code>${esc(r.content || '(nothing)')}</code>`} Try another build, a chat template file (--chat-template-file), or turn off thinking for this test.`;
  ctlLive();
};

// Load when the tab opens.
document.querySelector('#modelTabs button[data-tab="control"]').addEventListener('click', () => ctlLoad());

// ---------- memory: the Möbius strand ----------
const STRAND_FIELDS = [
  ['memoryMode', 'Briefing mode', 'select:recall|full', 'recall: core memories briefed, the rest recalled per message (fast, tight context). full: every memory briefed (stock Duet).'],
  ['memoryRecallK', 'Memories recalled per message', 'number', ''],
  ['memoryRecallBytes', 'Recall budget (bytes)', 'number', 'Most recalled text per message.'],
  ['memoryEmbedModel', 'Embedding model', 'model', 'For meaning search. Blank = keyword search only. Qwen3 Embedding is in the catalog above.'],
  ['memoryEmbedGpuLayers', 'Embedding GPU layers', 'number', '0 keeps it on the CPU so the head model has the GPU.'],
  ['memoryEmbedCtx', 'Embedding context', 'number', ''],
  ['memoryEmbedPooling', 'Embedding pooling', 'select:last|mean|cls|none', 'Qwen3 Embedding uses last.'],
  ['memoryWeightKeyword', 'Weight: keywords', 'number', ''],
  ['memoryWeightVector', 'Weight: meaning', 'number', ''],
  ['memoryWeightStrength', 'Weight: use strength', 'number', 'Memories used often and recently rank higher.'],
  ['memoryHalfLifeDays', 'Strength half-life (days)', 'number', ''],
  ['memoryFollowLinks', 'Follow links', 'bool', 'Recall pulls in [[linked]] memories and rare shared tags.'],
  ['memoryLoop', 'Background loop pass', 'bool', 'Distill skills, fold weak memories, commit the brain.'],
  ['memoryLoopEvery', 'Loop pass every N replies', 'number', ''],
  ['memoryDistill', 'Distill skills', 'bool', 'Repeated procedures that worked become skills.'],
  ['memoryGit', 'Git history of the brain', 'bool', 'Every change is a commit (needs git).'],
  ['memoryCap', 'Memory cap', 'number', 'Above this, the weakest non-core memories are tagged #fading.'],
  ['memoryMobius', 'Inverted Möbius fold', 'bool', 'Each finished local task folds into one compact entry at the end of the cached prefix, so the next message only reads the new fold.'],
  ['memoryFoldChars', 'Fold size (characters)', 'number', 'Most characters of an answer a fold keeps.'],
  ['memoryHelix', 'Double helix (episodes)', 'bool', 'Every turn becomes an episode, base-paired with the memories it recalled, used or wrote.'],
  ['memoryHelixEpisodesK', 'Episodes recalled per message', 'number', ''],
  ['memoryHelixConsolidate', 'Consolidate episodes', 'bool', 'The loop pass turns unpaired episodes into memories.'],
  ['memoryHelixCap', 'Episode cap', 'number', 'Oldest episodes past this are pruned.'],
];
async function strandRender() {
  const s = state.settings || {};
  const st = await api.strand.stats().catch(() => null);
  const models = (modelsState.status?.models || []).map((m) => m.name);
  ctlEl('#strandFields').innerHTML = STRAND_FIELDS.map(([k, label, type, hint]) => {
    const v = s[k];
    let input;
    if (type.startsWith('select:')) input = `<select data-strand="${k}">${type.slice(7).split('|').map((o) => `<option${String(v) === o ? ' selected' : ''}>${o}</option>`).join('')}</select>`;
    else if (type === 'bool') input = `<select data-strand="${k}"><option value="true"${v !== false ? ' selected' : ''}>On</option><option value="false"${v === false ? ' selected' : ''}>Off</option></select>`;
    else if (type === 'model') input = `<select data-strand="${k}"><option value="">None (keywords only)</option>${models.map((n) => `<option${n === v ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>`;
    else input = `<input type="number" step="any" data-strand="${k}" value="${esc(v ?? '')}" />`;
    return `<label>${esc(label)}${input}${hint ? `<small>${esc(hint)}</small>` : ''}</label>`;
  }).join('');
  if (!st) return;
  ctlEl('#strandStats').innerHTML = `<div class="ctl-live-grid">
    <span>Mode</span><b>${esc(st.mode)}</b>
    <span>Memories</span><b>${st.memories} (${st.core} core)</b>
    <span>Meaning index</span><b>${st.embedModel ? `${st.vectors} vectors · ${st.embedRunning ? 'server running' : 'starts on first recall'}` : 'off (keywords only)'}${st.embedError ? ` · <span class="err">${esc(st.embedError)}</span>` : ''}</b>
    <span>Agents known</span><b>${st.agents} · ${st.messages} messages in the mailbox</b>
    <span>Loop passes</span><b>${st.passes}${st.lastPass ? ` · last ${esc(st.lastPass.slice(0, 16).replace('T', ' '))}` : ''}</b>
    <span>Double helix</span><b>${st.helix?.on === false ? 'off' : `${st.helix?.episodes || 0} episodes · ${st.helix?.pairs || 0} base pairs${st.helix?.episodes ? ` · ${Math.round(100 * (st.helix.pairedEpisodes || 0) / st.helix.episodes)}% paired` : ''}`}</b>
    <span>Möbius fold</span><b>${s.memoryMobius === false ? 'off (raw history)' : `on · up to ${(Number(s.memoryFoldChars) || 3000).toLocaleString()} characters a fold`}</b></div>`;
  if (document.activeElement !== ctlEl('#strandCreator')) ctlEl('#strandCreator').value = st.creator;
  ctlEl('#strandRegistry').innerHTML = st.registry.length ? st.registry.map((a) => `<div class="ctl-file"><span><b>${esc(a.name)}</b> · ${esc(a.role || '')}${a.parent ? ` · by ${esc(a.parent)}` : ''}</span><small>${esc(a.status || '')}${a.task ? ` · ${esc(String(a.task).slice(0, 80))}` : ''}</small></div>`).join('') : '<small>No agents have run yet.</small>';
  const h = await api.strand.history().catch(() => []);
  ctlEl('#strandHistory').innerHTML = h.length ? h.map((c) => `<div class="ctl-file"><code>${esc(c.hash)}</code><span>${esc(c.message)}</span><small>${esc(c.at.slice(0, 16))}</small></div>`).join('') : '<small>No commits yet (needs git on the PATH).</small>';
}
function strandCollect() {
  const out = {};
  ctlPane.querySelectorAll('[data-strand]').forEach((el) => {
    const k = el.dataset.strand, v = el.value;
    const f = STRAND_FIELDS.find((x) => x[0] === k);
    out[k] = f[2] === 'bool' ? v === 'true' : f[2] === 'number' ? (v === '' ? undefined : Number(v)) : v;
    if (out[k] === undefined) delete out[k];
  });
  return out;
}
ctlPane.addEventListener('change', (e) => { if (e.target.closest('[data-strand]')) ctlMarkDirty(true); });
const ctlPatchBase = ctlPatch;
ctlPatch = function () { return { ...ctlPatchBase(), ...strandCollect() }; }; // eslint-disable-line no-func-assign
ctlEl('#strandCreatorSave').onclick = async () => { await api.strand.setCreator(ctlEl('#strandCreator').value); toast('Creator anchor saved: every local agent gets it from its next message.'); strandRender(); };
ctlEl('#strandClearMail').onclick = async () => { await api.strand.clearMail(); strandRender(); };
ctlEl('#strandRecall').onclick = async () => {
  const out = ctlEl('#strandRecallOut');
  out.textContent = 'Recalling…';
  const r = await api.strand.recall(ctlEl('#strandQuery').value).catch((e) => ({ error: e.message }));
  out.innerHTML = r.error ? `<span class="err">${esc(r.error)}</span>` : r.length ? r.map((h) => `<div><b>${esc(h.name)}</b> <small>${h.score.toFixed(2)}${h.via ? ` via ${esc(h.via)}` : ''}</small> · ${esc(h.description)}</div>`).join('') : 'Nothing recalled.';
};
const ctlRenderBase = ctlRender;
ctlRender = function () { ctlRenderBase(); strandRender(); }; // eslint-disable-line no-func-assign
