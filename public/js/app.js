import { $, $$, icon, esc, toast, streamChat, api, uid, modal, lookName } from './lib.js';
import { NAV, SAMPLE_THREAD, DEFAULT_SETTINGS } from './seed.js';
import { mountHud } from './hud.js';
import * as chat from './views/chat.js';
import * as duet from './views/duet.js';
import * as station from './views/station.js';
import * as models from './views/models.js';
import * as forge from './views/forge.js';
import * as memory from './views/memory.js';
import * as galaxy from './views/galaxy.js';
import * as evolution from './views/evolution.js';
import * as security from './views/security.js';
import * as usage from './views/usage.js';
import * as matrix from './views/matrix.js';
import * as artifacts from './views/artifacts.js';
import * as skills from './views/skills.js';
import * as workbench from './views/workbench.js';
import * as settings from './views/settings.js';
import * as seravex from './views/seravex.js';
import * as hardware from './views/hardware.js';
import { maybeWelcome } from './welcome.js';
import { openQuickLoad } from './quickload.js';

const VIEWS = { chat, duet, seravex, hardware, station, models, forge, skills, memory, galaxy, evolution, security, usage, matrix, artifacts, workbench, settings };

const state = {
  view: 'chat',
  config: null,
  health: null,
  models: [],
  settings: (() => {
    try { return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('duet.settings') || '{}') }; } catch { return { ...DEFAULT_SETTINGS }; }
  })(),
  chat: {
    thread: [],
    lanes: {
      A: { on: true, model: 'qwen3.8-flash-next', label: 'Qwen3.6', color: 'var(--cyan)' },
      B: { on: true, model: 'glm-5.3-flash', label: 'GLM 5.3 Flash', color: 'var(--magenta)' }
    },
    params: { temperature: 0.6, top_p: 0.95, max_tokens: 768 },
    busy: { A: false, B: false },
    abort: { A: null, B: null }
  },
  stats: { latency: 12, tps: 0, tokens: 0, refusals: 0, context: 0 },
  cleanup: []
};

let currentCleanup = [];

const ctx = {
  state,
  go,
  api,
  icon,
  toast,
  saveConfig,
  refreshHealth,
  quickLoad: () => openQuickLoad(ctx),
  stream: streamChat,
  saveSettings: () => { localStorage.setItem('duet.settings', JSON.stringify(state.settings)); applyUi(); }
};

/* ------------------------------------------------------------------- boot */
function buildNav() {
  const nav = $('#nav');
  const groups = [...new Set(NAV.map((n) => n.group || 'More'))];
  const shut = (() => { try { return JSON.parse(localStorage.getItem('duet.navShut') || '["Advanced"]'); } catch { return []; } })();
  nav.innerHTML = groups.map((g) => `
    <div class="nav-group ${shut.includes(g) ? 'shut' : ''}" data-group="${esc(g)}">
      <button class="nav-gh" data-toggle-group="${esc(g)}">${esc(g)}<i>›</i></button>
      <div class="nav-gb">${NAV.filter((n) => (n.group || 'More') === g).map((n) => ({ ...n, label: n.id === 'seravex' ? (state.settings?.agent_name || 'SERAVEX') : n.label })).map((n) => `
        <button class="nav-item" data-go="${n.id}" title="${esc(n.label)} · ${esc(n.hint)} (key ${NAV.indexOf(n) + 1})">
          ${icon(n.icon, 17)}<span class="nl"><span>${esc(n.label)}</span><small>${esc(n.hint)}</small></span>
        </button>`).join('')}</div>
    </div>`).join('');
  nav.onclick = (e) => {
    const t = e.target.closest('[data-toggle-group]');
    if (t) {
      const box = t.parentElement;
      box.classList.toggle('shut');
      const now = $$('.nav-group.shut', nav).map((x) => x.dataset.group);
      try { localStorage.setItem('duet.navShut', JSON.stringify(now)); } catch {}
      return;
    }
    const b = e.target.closest('[data-go]');
    if (b) go(b.dataset.go);
  };
}

async function go(id) {
  if (!VIEWS[id]) id = 'chat';
  state.view = id;
  document.documentElement.dataset.view = id;
  window.__duetView = id;
  location.hash = id;
  try { localStorage.setItem('duet.view', id); } catch {}
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.go === id));
  document.querySelector(`.nav-item[data-go="${id}"]`)?.closest('.nav-group')?.classList.remove('shut');
  const nav = NAV.find((n) => n.id === id);
  $('#crumb').innerHTML = `SESSION <b>//</b> ${esc((nav?.label || id).toUpperCase())}`;
  $('#rail').classList.remove('open');
  currentCleanup.forEach((fn) => { try { fn(); } catch {} });
  currentCleanup = [];
  // a new element every time: the handlers a page put on the old one go with it (else one click acts once per visit)
  const old = $('#view'), el = old.cloneNode(false); old.replaceWith(el);
  const mod = VIEWS[id];
  let body;
  try { body = mod.render(ctx); } catch (err) {
    console.error(err);
    body = `<div class="card" style="padding:24px"><h2>This screen hit an error</h2><p class="mono">${esc(err.message)}</p><button class="btn" onclick="location.hash='chat';location.reload()">Reload</button></div>`;
  }
  el.innerHTML = `<div class="shell">${body}</div>`;
  el.querySelectorAll('.page-head h1 br').forEach((b) => b.replaceWith(' '));   // two-line poster titles read as one line
  try { mod.mount?.(el, ctx); } catch (err) { console.error(err); toast(err.message, { title: 'view failed', err: true }); }
  currentCleanup = state.cleanup.splice(0);
  el.scrollTop = 0;
}

async function refreshHealth() {
  try {
    const h = await api.health();
    state.health = h;
    const pill = $('#linkPill');
    const txt = $('#linkText');
    pilly();
    if (state.config?.provider === 'sim') {
      txt.textContent = 'SIM GRID · LOCAL';
      pill.classList.remove('off');
    } else if (state.config?.provider === 'host') {
      txt.textContent = h.ok ? `DUET HOST · ${String(h.engine || '').toUpperCase()}` : `DUET HOST · ${String(h.state || 'idle').toUpperCase()}`;
      pill.classList.toggle('off', !h.ok);
    } else if (h.ok) {
      let host = String(state.config?.baseUrl || '');
      try { host = new URL(host).host; } catch {} // a bad URL used to read as OFFLINE
      txt.textContent = `${host.replace(':8080', '')} · ${h.ms}ms`;
      pill.classList.remove('off');
    } else {
      txt.textContent = 'LINK DOWN';
      pill.classList.add('off');
    }
  } catch {
    $('#linkText').textContent = 'OFFLINE';
    $('#linkPill').classList.add('off');
  }
}
function pilly() { /* reserved for pulse state */ }

/* Rail profile: the data folder size against the free disk. */
async function refreshProfile() {
  try {
    const p = await api.get('/api/profile');
    const gb = (b) => (b / 1e9).toFixed(b >= 1e10 ? 0 : 1);
    const used = p.size && p.free != null ? p.size - p.free : null;
    const pct = used != null ? Math.round((used / p.size) * 100) : 0;
    const meter = document.querySelector('.profile .meter i');
    if (meter) meter.style.width = `${pct}%`;
    const em = document.querySelector('.profile-txt em');
    if (em) em.textContent = `DATA ${gb(p.bytes)} GB · DISK ${pct}%`;
  } catch {}
}

/* Owner approvals: risky agent actions wait here, whichever view is open. */
const seenApprovals = new Set();
function watchApprovals() {
  const tick = async () => {
    try {
      const g = await api.get('/api/governance');
      const fresh = (g.approvals || []).filter((a) => !seenApprovals.has(a.id));
      if (fresh.length && $('#modal').hidden) {
        const a = fresh[0];
        seenApprovals.add(a.id);
        modal(`<div class="kicker">// OWNER APPROVAL · ${esc(String(a.risk || g.mode).toUpperCase())}</div>
          <h2 style="margin-top:4px">${esc(a.actor)} wants to run ${esc(a.tool)}</h2>
          <pre class="code-view" style="max-height:200px;white-space:pre-wrap">${esc(a.detail)}</pre>
          <p>Nothing runs until you choose. Unanswered requests are declined after 10 minutes.</p>
          <div class="m-actions"><button class="btn ghost" id="apDeny">DENY</button><button class="btn magenta" id="apOk">APPROVE ONCE</button></div>`, {
          onMount(card, close) {
            $('#apOk', card).onclick = async () => { await api.post(`/api/approvals/${a.id}`, { ok: true }).catch(() => {}); close(); toast(`${a.tool} approved once`, { title: 'GOVERNANCE' }); };
            $('#apDeny', card).onclick = async () => { await api.post(`/api/approvals/${a.id}`, { ok: false }).catch(() => {}); close(); toast(`${a.tool} denied`, { title: 'GOVERNANCE' }); };
          }
        });
      }
    } catch {}
    setTimeout(tick, 2500);
  };
  tick();
}

/* Interface preferences (Settings → Appearance, Matrix → Interface). */
function applyUi() {
  let ui = {};
  try { ui = JSON.parse(localStorage.getItem('duet.ui') || '{}'); } catch {}
  const s = state.settings || {};
  state.ui = {
    motion: ui.motion ?? s.motion ?? true,
    sound: ui.sound ?? s.sound ?? false,
    clock24: ui.clock24 ?? s.clock_24h ?? true,
    dense: ui.dense ?? true,
    density: s.density || 'comfortable',
    city: s.hero_city ?? true
  };
  const root = document.documentElement;
  root.classList.toggle('no-motion', !state.ui.motion);
  root.classList.toggle('no-dense', !state.ui.dense);
  root.dataset.density = state.ui.density;
}
window.addEventListener('duet-ui', applyUi);
// a hidden or minimised window stops every CSS animation (they kept the GPU busy in the background)
const markHidden = () => document.documentElement.classList.toggle('app-hidden', document.hidden);
document.addEventListener('visibilitychange', markHidden);
markHidden();
applyUi();

let audioCtx = null;
document.addEventListener('click', (e) => {
  if (!state.ui?.sound || !e.target.closest('button')) return;
  try {
    audioCtx ||= new AudioContext();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = 880; g.gain.value = 0.03;
    o.connect(g); g.connect(audioCtx.destination);
    o.start(); g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.06); o.stop(audioCtx.currentTime + 0.07);
  } catch {}
}, true);

async function saveConfig(patch) {
  try {
    const r = await api.config(patch);
    state.config = r.state;
    refreshHealth();
    toast('configuration written to the grid', { title: 'saved' });
  } catch (err) {
    toast(err.message, { title: 'save failed', err: true });
  }
}

/* ---------------------------------------------------------------- palette */
const PALETTE_ACTIONS = [
  { id: 'load-model', label: 'Load a model', key: 'engine', run: () => openQuickLoad(ctx) },
  { id: 'setup', label: 'Run setup again (scan, models, agent, role)', key: 'welcome', run: () => maybeWelcome(ctx, true) },
  { id: 'new-chat', label: 'New chat', key: 'chat', run: () => { state.chat.thread = []; go('chat'); } },
  { id: 'run-matrix', label: 'Run prompt matrix', key: 'matrix', run: () => chat.openPromptMatrix(ctx) },
  { id: 'every-setting', label: 'Open every setting (Matrix)', key: 'settings', run: () => go('matrix') },
  { id: 'ablate', label: 'Open abliteration lab', key: 'forge', run: () => go('forge') },
  { id: 'export', label: 'Export settings', key: 'json', run: () => import('./lib.js').then(({ download }) => download('duet-matrix.json', JSON.stringify(state.settings, null, 2))) }
];

function openPalette() {
  const p = $('#palette');
  p.hidden = false;
  const input = $('#paletteInput');
  input.value = '';
  input.focus();
  paintPalette('');
}
function paintPalette(q) {
  const term = q.toLowerCase();
  const navItems = NAV.filter((n) => (n.label + n.hint).toLowerCase().includes(term)).map((n) => ({ id: n.id, label: n.label, key: n.hint, run: () => go(n.id) }));
  const acts = PALETTE_ACTIONS.filter((a) => a.label.toLowerCase().includes(term));
  const items = [...navItems, ...acts].slice(0, 9);
  $('#paletteList').innerHTML = items.map((i, idx) => `<div class="pal-item ${idx === 0 ? 'on' : ''}" data-i="${idx}">${icon('arrow', 13)} ${esc(i.label)}<span class="pk">${esc(i.key)}</span></div>`).join('') || `<div class="empty">no matches</div>`;
  $('#paletteList').onclick = (e) => {
    const row = e.target.closest('[data-i]');
    if (row) { pclose(); items[+row.dataset.i].run(); }
  };
  window.__paletteItems = items;
}
function pclose() { $('#palette').hidden = true; }

/* ------------------------------------------------------------------- init */
setTimeout(() => $('#boot')?.classList.add('done'), 320);
$('#boot')?.addEventListener('click', () => $('#boot').classList.add('done'));

buildNav();
// 3D backdrop behind the whole UI: off by default (the Station page has its own live 3D station).
// Matrix · Interface · 3D backdrop turns it on.
if (localStorage.getItem('duet.deck3d') === 'on') {
  document.documentElement.classList.add('ui3d');
  import('./deck3d.js').then((m) => m.mountDeck3D(api)).then((d) => { window.__duetDeck = d; }).catch((e) => console.warn('deck3d', e));
}
{ const bt = document.querySelector('.boot-theme'); if (bt) bt.textContent = `LOOK // ${lookName()}`; }
// frameless desktop window: the top bar's ✕ ▢ — are the real window controls
if (window.duetWindow) {
  document.body.classList.add('is-desktop');
  $('#winMin').onclick = () => window.duetWindow.minimize();
  $('#winMax').onclick = () => window.duetWindow.toggleMaximize();
  $('#winClose').onclick = () => window.duetWindow.close();
  $('.topbar').addEventListener('dblclick', (e) => { if (!e.target.closest('button, .winbtns')) window.duetWindow.toggleMaximize(); });
}
$$('.mobile-nav').forEach((b) => b.addEventListener('click', () => $('#rail').classList.toggle('open')));
$('#linkPill').onclick = () => (state.config?.provider === 'host' ? openQuickLoad(ctx) : go('models'));
$('#cmdBtn').onclick = openPalette;
$('#profileBtn').onclick = () => go('settings');
window.addEventListener('hashchange', () => {
  const id = location.hash.replace('#', '');
  if (VIEWS[id] && id !== state.view) go(id);
});
$('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') $('#modal').hidden = true; });

document.addEventListener('keydown', (e) => {
  const meta = e.ctrlKey || e.metaKey;
  if (meta && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); return; }
  if (meta && e.key.toLowerCase() === 'n') { e.preventDefault(); window.__duetNewChat(); return; }
  if (e.key === 'Escape') {
    // closing an overlay must not also stop a running chat stream
    if (!$('#palette').hidden || !$('#modal').hidden) e.preventDefault();
    pclose();
    if (!$('#modal').hidden) $('#modal').hidden = true;
    return;
  }
  // "1 – 9 · jump to view" (listed under Settings → Keyboard) was never wired
  const typing = e.target.closest?.('input, textarea, select, [contenteditable="true"]');
  if (!meta && !e.altKey && !typing && /^[1-9]$/.test(e.key) && $('#palette').hidden && $('#modal').hidden && !$('#firstrun')) {
    const target = NAV[Number(e.key) - 1];
    if (target && VIEWS[target.id]) { e.preventDefault(); go(target.id); }
  }
  if (e.key === 'Enter') {
    const p = $('#palette');
    if (!p.hidden && window.__paletteItems?.length) {
      const first = $('#paletteList .pal-item.on') || $('#paletteList .pal-item');
      first?.click();
      e.preventDefault();
    }
  }
});
$('#palette').addEventListener('click', (e) => { if (e.target.id === 'palette') pclose(); });
$('#paletteInput').addEventListener('input', (e) => paintPalette(e.target.value));

// used by the desktop menu (File → New chat) and the emergency stop
window.__duetCtx = ctx;
window.__duetNewChat = () => { ['A', 'B'].forEach((k) => state.chat.abort[k]?.abort()); state.chat.thread = []; go('chat'); };

(async () => {
  try {
    const boot = await api.state();
    state.config = boot.state;
    state.models = boot.models || [];
    state.datasets = boot.datasets || [];
    state.builtModels = boot.builtModels || [];
    state.memories = boot.memories || [];
    if (boot.state.lanes) {
      for (const k of ['A', 'B']) {
        const lane = boot.state.lanes[k];
        if (lane) { state.chat.lanes[k].model = lane.model; if (lane.label) state.chat.lanes[k].label = lane.label; }
      }
    }
    if (boot.state.params) state.chat.params = { ...state.chat.params, ...boot.state.params };
    try {
      const srcs = JSON.parse(localStorage.getItem('duet.laneSources') || '{}');
      for (const k of ['A', 'B']) if (srcs[k]) state.chat.lanes[k].source = srcs[k];
    } catch {}
    // a lane source saved as an object broke the whole chat view
    for (const k of ['A', 'B']) {
      const s = state.chat.lanes[k].source;
      if (s != null && typeof s !== 'string') state.chat.lanes[k].source = String(s.id || s.source || 'main');
    }
  } catch (err) {
    console.warn('state unavailable', err);
  }
  // the Matrix lives on the server: it drives every model Duet runs
  try {
    const m = await api.get('/api/mind');
    state.settings = { ...state.settings, ...m.settings };
    localStorage.setItem('duet.settings', JSON.stringify(state.settings));
    buildNav();   // the head agent's chosen name
  } catch {}
  const savedTheme = localStorage.getItem('duet.theme') || state.settings?.theme;
  if (savedTheme) document.documentElement.dataset.theme = savedTheme;
  const bootTheme = document.querySelector('.boot-theme');
  if (bootTheme) bootTheme.textContent = `LOOK // ${lookName()}`;
  const hash = location.hash.replace('#', '');
  go(VIEWS[hash] ? hash : (localStorage.getItem('duet.view') || 'chat'));
  refreshHealth();
  setInterval(refreshHealth, 20000);
  try { mountHud(api); } catch (err) { console.error('hud', err); }
  refreshProfile();
  setInterval(refreshProfile, 60000);
  watchApprovals();
  setTimeout(() => $('#boot').classList.add('done'), 320);
  setTimeout(() => maybeWelcome(ctx), 520);
ctx.api.get('/api/governance').then((g) => document.body.classList.toggle('hazard', Boolean(g.hazard))).catch(() => {});
})();

export { state, ctx };

// the head agent was renamed (welcome / Matrix): refresh the menu
window.addEventListener('duet-agent-name', async () => {
  try { const m = await api.get('/api/mind'); state.settings = { ...state.settings, ...m.settings }; buildNav(); $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.go === state.view)); } catch {}
});
