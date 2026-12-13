/* App shell: channel keys (who answers) and the signal strip (what each model is doing right now).
   Loaded last; uses globals from app.js / brain-ui.js / models-ui.js. */
'use strict';

const CH = ['claude', 'gemini', 'chatgpt', 'grok', 'local'];

// ---------- channel keys: one lit = that model alone, two or three lit = they collaborate ----------
function selectedKeys() {
  return state.mode === 'collaborate' ? state.participants.filter((m) => m !== 'local' || state.localReady) : [state.mode];
}
function renderKeys() {
  const sel = selectedKeys();
  document.querySelectorAll('#keys .key').forEach((k) => {
    const m = k.dataset.k;
    const off = m === 'local' && !state.localReady;
    k.classList.toggle('lit', sel.includes(m) && !off);
    k.setAttribute('aria-pressed', String(sel.includes(m) && !off));
    k.disabled = off;
    k.title = off ? 'Set up your local model in Models first'
      : sel.includes(m) ? (sel.length > 1 ? `Leave ${NAMES[m]} out` : `${NAMES[m]} answers alone`) : `Add ${NAMES[m]}`;
    if (k.dataset.lm && !off) k.title += `\n${k.dataset.lm}`; // near a usage limit (limits-ui.js)
  });
  $('#composer').dataset.count = sel.length;
}
document.querySelectorAll('#keys .key').forEach((k) => (k.onclick = async () => {
  const m = k.dataset.k;
  let sel = selectedKeys();
  sel = sel.includes(m) ? sel.filter((x) => x !== m) : [...sel, m];
  if (!sel.length) return; // keep at least one channel lit
  sel = CH.filter((x) => sel.includes(x));
  if (sel.length === 1) {
    setMode(sel[0]);
  } else {
    state.participants = sel;
    renderParts();
    setMode('collaborate');
    state.settings = await api.setSettings({ collabParticipants: sel });
  }
  input.focus();
}));

// Keep the keys in sync with everything else that changes the mode, participants or local availability.
const _setMode = setMode;
setMode = function (mode) { _setMode(mode); renderKeys(); };
const _renderParts = renderParts;
renderParts = function () { _renderParts(); renderKeys(); };
renderKeys();

// ---------- signal strip ----------
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const chState = Object.fromEntries(CH.map((m) => [m, { active: false, amp: 0, label: '' }]));
const shapes = {
  claude: (x, t) => Math.sin(x * 0.11 + t * 3.2) * 0.75 + Math.sin(x * 0.29 - t * 5.1) * 0.25,           // smooth sine
  gemini: (x, t) => (Math.sin(x * 0.14 + t * 4.0) > 0.15 ? 0.8 : -0.8) * (0.85 + 0.15 * Math.sin(t * 7)), // pulse train
  chatgpt: (x, t) => (Math.abs(((x * 0.04 + t * 1.3) % 2) - 1) * 2 - 1) * 0.8,                            // triangle
  grok: (x, t) => (Math.sin(x * 0.07 + t * 2.4) * Math.sin(x * 0.31 + t * 6.3)) * 0.95,                     // beating
  local: (x, t) => (((x * 0.05 + t * 1.6) % 1) * 2 - 1) * 0.85,                                           // sawtooth
};

function chIdleLabel(m) {
  if (m !== 'local') return 'idle';
  const st = modelsState.status;
  if (!state.settings?.localModel) return 'not set up';
  if (!st?.running) return 'server off';
  if (st.loading) return 'loading';
  const lm = (st.loadedModels || []).find((x) => x.name === state.settings.localModel || x.name === state.settings.localModel + ':latest');
  return lm ? 'ready' : 'off';
}

function tracePath(m, t, amp) {
  const pts = [];
  for (let x = 0; x <= 160; x += 2) {
    const y = 13 - shapes[m](x, t) * amp * 10;
    pts.push(`${x === 0 ? 'M' : 'L'}${x} ${y.toFixed(2)}`);
  }
  return pts.join('');
}

let lastFrame = 0;
// The waves animate only while a model is working (or settling to a flat line); when everything is idle the loop
// stops, so an idle Duet draws nothing (it used to redraw 60 times a second forever). Activity wakes it again.
let scopeOn = false;
function scopeLabels(m, el) {
  const s = chState[m];
  const st = s.active ? s.label : chIdleLabel(m);
  const lab = el.querySelector('.ch-state');
  if (lab.textContent !== st) { lab.textContent = st; el.title = `${el.querySelector('.ch-name').textContent}: ${st}`; }
  // Loaded and waiting: the panel shows it as armed (a slow glow, cyber.css).
  el.classList.toggle('ready', !s.active && st === 'ready');
}
function drawScope(now) {
  const t = now / 1000;
  let moving = false;
  const labels = now - lastFrame > 500;
  for (const m of CH) {
    const s = chState[m];
    const target = s.active ? 1 : 0;
    s.amp += (target - s.amp) * (reduceMotion ? 1 : 0.08);
    if (s.active || s.amp >= 0.01) moving = true;
    const el = document.querySelector(`.ch[data-ch="${m}"]`);
    if (!el) continue;
    el.classList.toggle('on', s.active);
    el.querySelector('path').setAttribute('d', s.amp < 0.01 ? 'M0 13H160' : tracePath(m, reduceMotion ? 0.4 : t, s.amp));
    if (labels) scopeLabels(m, el);
  }
  if (labels) lastFrame = now;
  if (moving) requestAnimationFrame(drawScope);
  else { scopeOn = false; for (const m of CH) { const el = document.querySelector(`.ch[data-ch="${m}"]`); if (el) scopeLabels(m, el); } }
}
function scopeWake() { if (!scopeOn) { scopeOn = true; requestAnimationFrame(drawScope); } }
scopeWake();
// Idle labels ("server off", "ready") follow the local model's state without the animation running.
setInterval(() => {
  if (scopeOn || document.hidden) return;
  for (const m of CH) { const el = document.querySelector(`.ch[data-ch="${m}"]`); if (el && el.offsetParent) scopeLabels(m, el); }
}, 3000);

// Activity events drive the channels.
const _renderActivity = renderActivity;
renderActivity = function (list) {
  _renderActivity(list);
  for (const m of CH) {
    const acts = (list || []).filter((a) => a.model === m);
    chState[m].active = acts.length > 0;
    const l = acts[acts.length - 1]?.label || '';
    // "Claude is writing a first answer" -> "writing a first answer"
    if (chState[m].active) scopeWake();
    chState[m].label = l.replace(new RegExp(`^(${NAMES[m].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|Local \\([^)]*\\)|Agent [^ ]+|The local model) (is )?`, 'i'), '') || 'working';
  }
};
// Work already running when the window loaded (brain-ui.js drew it before this wrapper existed).
if (typeof activityList !== 'undefined' && activityList.length) renderActivity(activityList);
