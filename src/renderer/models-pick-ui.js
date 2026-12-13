/* Which models Duet uses: the picker (first launch, and Settings → Choose models), hiding models that are off,
   and ChatGPT / Grok setup (subscription app or API key). Loaded after app.js and shell-ui.js.
   Top-level names start with "mp" so they can't clash with other scripts. */
'use strict';

const MP_ALL = ['claude', 'gemini', 'chatgpt', 'grok', 'local'];
let mpProviders = [];  // static info from main (name, maker, setup text, key links)
let mpKeys = {};       // which API keys are saved: { chatgpt: { set, tail } }
let mpCheck = null;    // last app check for the picker
let mpDraft = null;    // picker state while it is open

const mpEnabled = () => {
  const list = Array.isArray(state.settings?.enabledModels) ? state.settings.enabledModels : ['claude', 'gemini', 'local'];
  const on = MP_ALL.filter((m) => list.includes(m));
  return on.length ? on : ['claude', 'gemini', 'local'];
};
const mpVia = (id, s = state.settings) => (id === 'chatgpt' || id === 'grok' ? (s?.[`${id}Via`] === 'api' ? 'api' : 'cli') : id === 'local' ? 'local' : 'cli');
const mpInfo = (id) => mpProviders.find((p) => p.id === id) || { id, name: NAMES[id], maker: '', setup: '', via: ['cli'] };
const mpNames = (ids) => { const n = ids.map((m) => NAMES[m]); return n.length <= 1 ? n.join('') : n.slice(0, -1).join(', ') + ' and ' + n[n.length - 1]; };
const mpClean = (e) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

/** Hides every key, pill, channel and option of a model that is off, and keeps the selection valid. */
function mpApplyEnabled() {
  const on = mpEnabled();
  document.querySelectorAll('[data-model]').forEach((el) => el.classList.toggle('model-off', !on.includes(el.dataset.model)));
  document.querySelectorAll('select[name="who"] option').forEach((o) => { if (MP_ALL.includes(o.value)) o.hidden = !on.includes(o.value); });
  // The participants and the current mode may only use models that are on.
  const usable = (m) => on.includes(m) && (m !== 'local' || state.localReady);
  let parts = state.participants.filter((m) => on.includes(m));
  if (parts.length < 2) parts = on.filter((m) => m !== 'local').slice(0, 2);
  if (parts.length < 2) parts = on.slice(0, 2);
  const partsChanged = parts.join() !== state.participants.join();
  state.participants = parts;
  if (state.mode !== 'collaborate' && !on.includes(state.mode)) setMode(on.find(usable) || on[0]);
  else if (state.mode === 'collaborate' && on.length < 2) setMode(on[0]);
  else setMode(state.mode);
  renderParts();
  if (partsChanged && parts.length >= 2) api.setSettings({ collabParticipants: parts }).then((s) => { state.settings = s; });
  const sum = $('#modelsSummary');
  if (sum) sum.textContent = mpNames(on);
  mpPills();
}

/** Sidebar pills for ChatGPT and Grok on an API key: green when a key is saved. */
function mpPills() {
  for (const id of ['chatgpt', 'grok']) {
    if (mpVia(id) !== 'api') continue;
    const pill = document.querySelector(`.cli-pill[data-cli="${id}"]`);
    if (!pill) continue;
    const ok = !!mpKeys[id]?.set;
    pill.classList.toggle('ok', ok);
    pill.classList.toggle('bad', !ok);
    pill.title = ok ? `${NAMES[id]} with your API key (…${mpKeys[id].tail})${state.settings[`${id}Model`] ? `\nModel: ${state.settings[`${id}Model`]}` : ''}` : `No API key for ${NAMES[id]}. Add one in Settings → Choose models.`;
  }
}

// ---------- the picker ----------
function mpStatus(id) {
  const d = mpDraft;
  if (id === 'local') return state.localReady ? { ok: true, text: 'Ready' } : { ok: false, text: 'Set up in Models' };
  if (d.via[id] === 'api') return d.keys[id]?.set || d.keyInput[id] ? { ok: true, text: d.keyInput[id] && !d.keys[id]?.set ? 'Key typed, not saved yet' : 'Key saved' } : { ok: false, text: 'Needs an API key' };
  const r = mpCheck?.[{ claude: 'claude', gemini: 'agy', chatgpt: 'codex', grok: 'grok' }[id]];
  if (!mpCheck) return { ok: null, text: 'Checking…' };
  if (!r) return { ok: null, text: '' };
  return r.ok ? { ok: true, text: r.note ? 'Installed' : 'Ready' } : { ok: false, text: r.path ? 'Not signed in' : 'Not installed' };
}

function mpCard(id) {
  const p = mpInfo(id);
  const d = mpDraft;
  const on = d.on.includes(id);
  const card = document.createElement('div');
  card.className = 'mp-card' + (on ? ' on' : '');
  card.dataset.id = id;
  const st = mpStatus(id);
  card.innerHTML = `<label class="mp-top"><input type="checkbox" ${on ? 'checked' : ''} aria-label="Use ${esc(p.name)}" /><i class="dot ${id}"></i><b>${esc(id === 'local' ? NAMES.local : p.name)}</b>` +
    `<span class="mp-maker">${id === 'local' ? 'runs on this PC' : `by ${esc(p.maker)}`}</span><span class="mp-state ${st.ok === true ? 'ok' : st.ok === false ? 'bad' : ''}">${esc(st.text)}</span></label>`;
  $('input', card).onchange = (e) => {
    d.on = e.target.checked ? MP_ALL.filter((m) => d.on.includes(m) || m === id) : d.on.filter((m) => m !== id);
    mpRender();
    if (e.target.checked && d.via[id] !== 'api' && id !== 'local') mpRunCheck(); // it may have been installed meanwhile
  };
  if (p.via.length > 1) {
    const seg = document.createElement('div');
    seg.className = 'seg mp-via';
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', `How ${p.name} connects`);
    seg.innerHTML = `<button type="button" data-via="cli" role="radio">Subscription app</button><button type="button" data-via="api" role="radio">API key</button>`;
    seg.querySelectorAll('button').forEach((b) => {
      const act = d.via[id] === b.dataset.via;
      b.classList.toggle('active', act);
      b.setAttribute('aria-checked', String(act));
      b.onclick = () => { d.via[id] = b.dataset.via; mpRender(); if (b.dataset.via === 'cli') mpRunCheck(); };
    });
    card.appendChild(seg);
  }
  const det = document.createElement('div');
  det.className = 'mp-detail';
  if (d.via[id] === 'api') {
    const k = d.keys[id];
    det.innerHTML =
      `<div>Pay per use with your own key from ${esc(p.maker)}. <a href="${esc(p.keysUrl)}" target="_blank">Get a key</a>. Duet keeps it encrypted on this PC and sends it only to ${esc(p.maker)}.</div>` +
      `<div class="mp-row"><input type="password" class="mp-key" autocomplete="off" spellcheck="false" placeholder="${k?.set ? `Saved key …${esc(k.tail)} (type a new one to replace it)` : `Paste your ${esc(p.name)} API key (${esc(p.keyPrefix)}…)`}" />` +
      `<button type="button" class="small-btn mp-test">Check key</button>${k?.set ? '<button type="button" class="small-btn mp-forget">Remove</button>' : ''}</div>` +
      `<div class="mp-row"><label>Model<input class="mp-model" list="mp-models-${id}" placeholder="newest main model" value="${esc(d.model[id] || '')}" spellcheck="false" /></label><datalist id="mp-models-${id}">${(d.lists[id] || []).map((m) => `<option value="${esc(m)}">`).join('')}</datalist></div>` +
      `<div class="mp-note ${d.note[id]?.cls || ''}">${esc(d.note[id]?.text || 'Leave the model blank to use the newest main model your key can use.')}</div>`;
    const keyIn = $('.mp-key', det);
    keyIn.value = d.keyInput[id] || '';
    keyIn.oninput = () => { d.keyInput[id] = keyIn.value.trim(); const s = mpStatus(id); const el = $('.mp-state', card); el.textContent = s.text; el.className = `mp-state ${s.ok ? 'ok' : 'bad'}`; };
    $('.mp-model', det).oninput = (e) => { d.model[id] = e.target.value.trim(); };
    $('.mp-test', det).onclick = async (e) => {
      e.target.disabled = true;
      d.note[id] = { text: 'Checking the key…' };
      $('.mp-note', det).textContent = d.note[id].text;
      try {
        const ids = await api.models.apiList(id, d.keyInput[id] || '');
        d.lists[id] = ids;
        d.note[id] = { cls: 'ok', text: `The key works. ${ids.length} models available${d.model[id] ? '' : `; Duet will use ${ids.length ? 'the newest main one' : 'the default'}`}.` };
      } catch (err) { d.note[id] = { cls: 'bad', text: mpClean(err) }; }
      mpRender();
    };
    const forget = $('.mp-forget', det);
    if (forget) forget.onclick = async () => { d.keys = await api.models.setKey(id, ''); d.keyInput[id] = ''; mpRender(); };
  } else if (id === 'local') {
    det.innerHTML = state.localReady ? `<div>Using ${esc(state.settings.localModel || 'your local model')}. Change it in Models.</div>`
      : '<div>Runs privately on this PC. Duet runs it with llama.cpp itself (nothing else to install), or uses Ollama or LM Studio if you have them. <button type="button" class="small-btn mp-local">Set up in Models</button></div><div class="mp-note mp-hw">Checking what this PC can run…</div>';
    const b = $('.mp-local', det);
    if (b) b.onclick = () => { $('#modelPicker').close(); openModels(); };
    const hw = $('.mp-hw', det);
    if (hw) mpHardware().then((t) => { hw.textContent = t; }); // textContent: nothing from the system is parsed as HTML
  } else {
    const r = mpCheck?.[{ claude: 'claude', gemini: 'agy', chatgpt: 'codex', grok: 'grok' }[id]];
    det.innerHTML = `<div>${inlineCode(p.setup)}</div>` +
      (r?.ok ? `<div class="mp-note ok">Found${r.version ? ` (${esc(String(r.version).split('\n')[0].slice(0, 60))})` : ''}${r.note ? `. ${inlineCode(r.note)}` : ''}</div>` : r?.problem ? `<div class="mp-note bad">${inlineCode(r.problem)}</div>` : '') +
      (id === 'chatgpt' || id === 'grok' ? `<div class="mp-row"><label>Model<input class="mp-model" placeholder="the app's default" value="${esc(d.model[id] || '')}" spellcheck="false" /></label></div>` : '');
    const mi = $('.mp-model', det);
    if (mi) mi.oninput = (e) => { d.model[id] = e.target.value.trim(); };
  }
  card.appendChild(det);
  return card;
}

function mpRender() {
  const list = $('#mpList');
  const scroll = list.scrollTop;
  list.innerHTML = '';
  for (const id of MP_ALL) list.appendChild(mpCard(id));
  list.scrollTop = scroll;
  $('#mpMsg').textContent = mpDraft.on.length ? '' : 'Pick at least one model.';
  $('#mpSave').disabled = !mpDraft.on.length;
}

async function mpRunCheck() {
  const d = mpDraft;
  try {
    mpCheck = await api.checkClis({ enabledModels: MP_ALL, chatgptVia: 'cli', grokVia: 'cli' });
  } catch { mpCheck = {}; }
  if ($('#modelPicker').open && mpDraft === d) mpRender();
}

async function openModelPicker({ first = false } = {}) {
  state.settings = await api.getSettings();
  mpKeys = await api.models.keyStatus();
  const s = state.settings;
  mpDraft = {
    on: first && !s.modelsChosen ? ['claude', 'gemini', ...(state.localReady ? ['local'] : [])] : mpEnabled(),
    via: { chatgpt: mpVia('chatgpt', s), grok: mpVia('grok', s) },
    model: { chatgpt: s.chatgptModel || '', grok: s.grokModel || '' },
    keys: { ...mpKeys }, keyInput: {}, lists: {}, note: {},
  };
  mpCheck = null;
  $('#mpTitle').textContent = first ? 'Welcome to Duet' : 'Choose your models';
  $('#mpIntro').textContent = first
    ? 'Pick the AI models you want to use. Each one you turn on gets a key in the message box: light one to ask it alone, or two or more to have them work it out together. You can change this any time in Settings.'
    : 'Turn models on or off. ChatGPT and Grok can use your subscription app or an API key.';
  $('#mpCancel').textContent = first ? 'Later' : 'Cancel';
  mpRender();
  $('#modelPicker').showModal();
  mpRunCheck();
}

async function mpSave() {
  const d = mpDraft;
  const btn = $('#mpSave');
  btn.disabled = true;
  try {
    for (const id of ['chatgpt', 'grok']) {
      if (d.keyInput[id]) d.keys = await api.models.setKey(id, d.keyInput[id]);
    }
    mpKeys = d.keys;
    const missing = d.on.filter((id) => d.via[id] === 'api' && !d.keys[id]?.set);
    state.settings = await api.setSettings({
      enabledModels: d.on, modelsChosen: true, announceModels: false,
      chatgptVia: d.via.chatgpt, grokVia: d.via.grok,
      chatgptModel: d.model.chatgpt || '', grokModel: d.model.grok || '',
    });
    $('#modelPicker').close();
    mpApplyEnabled();
    runCheck(false);
    if (missing.length) toast(`${mpNames(missing)} still ${missing.length > 1 ? 'need' : 'needs'} an API key before ${missing.length > 1 ? 'they can' : 'it can'} answer.`, () => openModelPicker());
    else toast(`Using ${mpNames(d.on)}.`);
  } catch (err) {
    $('#mpMsg').textContent = mpClean(err);
  } finally { btn.disabled = false; }
}

$('#mpSave').onclick = mpSave;
$('#mpCancel').onclick = async () => {
  if (!state.settings.modelsChosen) state.settings = await api.setSettings({ modelsChosen: true });
  $('#modelPicker').close();
};
$('#openModelPicker').onclick = () => openModelPicker();

// Picking a model automatically (API key, no model chosen) or other settings changes in the main process.
api.onTurnEvent((ev) => {
  if (ev.type === 'settings-changed') api.getSettings().then((s) => { state.settings = { ...state.settings, ...s }; mpPills(); });
});

// ---------- start-up ----------
(async function mpBoot() {
  try { mpProviders = await api.models.providers(); } catch { mpProviders = []; }
  try { mpKeys = await api.models.keyStatus(); } catch { mpKeys = {}; }
  state.settings = { ...state.settings, ...(await api.getSettings()) };
  mpApplyEnabled();
  if (!state.settings.modelsChosen) setTimeout(() => openModelPicker({ first: true }), 400);
  else if (state.settings.announceModels) {
    toast('New: ChatGPT and Grok can join your chats. Click to choose your models.', () => openModelPicker());
    state.settings = await api.setSettings({ announceModels: false });
  }
})();

// First run with no local model: say which model and quantisation fit this PC, or that it runs on the processor (hwfit.js).
// Models are never bundled and nothing downloads without a click. Never throws.
let mpHw = null;
function mpHardware() {
  if (!mpHw) mpHw = (async () => {
    const fit = window.DuetHwFit;
    try { const sys = await api.llama.system(); return fit.firstRunText(fit.recommend({ ...sys, threads: navigator.hardwareConcurrency })); }
    catch { try { return fit.firstRunText(null); } catch { return 'Pick a model in Models → Local models.'; } }
  })();
  return mpHw;
}
