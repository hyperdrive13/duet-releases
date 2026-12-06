/* Usage limits for every model: windows a model reports (Claude; ChatGPT through Codex) and daily token budgets
   (set by you, or estimated from the last time a model ran out). Shown as a strip in the sidebar, meters in
   Models → Limits and hand-off, the model keys turning amber/red, a notice above the message box while a model
   you're about to use is near a limit, and a warning that stays until you close it.
   Loaded after app.js and models-ui.js. Top-level names start with "lm". */
'use strict';

let lmStatus = null;
const LM_MODELS = ['claude', 'gemini', 'chatgpt', 'grok'];
const lmDismissed = new Set(); // composer notices closed this session, by model|window|level

function lmReset(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}
function lmLevel(pct, warnAt) {
  if (pct >= 95) return 'crit';
  if (warnAt && pct >= warnAt) return 'warn';
  return '';
}
function lmMeter(label, pct, note, warnAt) {
  const p = Math.max(0, Math.min(100, pct));
  return `<div class="lm-meter ${lmLevel(p, warnAt)}"><div class="lm-top"><b>${esc(label)}</b><span>${Math.round(pct)}% used</span></div>` +
    `<div class="lm-bar" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(p)}" aria-label="${esc(label)}"><i style="width:${p}%"></i></div>` +
    (note ? `<small>${esc(note)}</small>` : '') + '</div>';
}
function lmEnabled() {
  const list = Array.isArray(state.settings?.enabledModels) ? state.settings.enabledModels : ['claude', 'gemini', 'local'];
  return LM_MODELS.filter((m) => list.includes(m));
}

/** Everything known about how close each model is: [{model, key, label, pct, resetsAt, budget?, estimated?}]. */
function lmItems() {
  const s = lmStatus;
  if (!s) return [];
  const out = [];
  for (const m of LM_MODELS) {
    for (const w of s.models?.[m]?.windows || []) out.push({ model: m, key: w.key, label: `${w.label} limit`, short: w.key === 'fiveHour' ? '5h' : w.key === 'week' ? 'week' : w.label, pct: w.pct, resetsAt: w.resetsAt });
    const b = s.budgets?.[m];
    if (b?.budget) out.push({ model: m, key: 'budget', label: b.estimated ? 'estimated daily limit' : "today's token budget", short: 'today', pct: b.pct, budget: b, estimated: b.estimated });
  }
  return out;
}
function lmItemText(i) {
  if (i.key === 'budget') {
    return i.estimated
      ? `${NAMES[i.model]} has used about ${Math.round(i.pct)}% of what it used on the day it last ran out (${i.budget.used.toLocaleString()} of ${i.budget.budget.toLocaleString()} tokens today).`
      : `${NAMES[i.model]} has used ${Math.round(i.pct)}% of today's token budget (${i.budget.used.toLocaleString()} of ${i.budget.budget.toLocaleString()} tokens).`;
  }
  return `${NAMES[i.model]} has used ${Math.round(i.pct)}% of its ${i.label}${i.resetsAt ? `; it resets ${lmReset(i.resetsAt)}` : ''}.`;
}

function lmRender() {
  const s = lmStatus;
  if (!s) return;
  const warnAt = s.warnAt;
  const items = lmItems();
  // Sidebar strip: every limit or budget known.
  const strip = $('#limitStrip');
  if (!items.length) strip.classList.add('hidden');
  else {
    const worst = Math.max(...items.map((i) => i.pct));
    strip.className = `limit-strip ${lmLevel(worst, warnAt)}`;
    let last = null;
    strip.innerHTML = items.map((i) => {
      const dot = i.model !== last ? `<i class="dot ${i.model}"></i>` : '';
      last = i.model;
      return `<span class="lm-chip ${lmLevel(i.pct, warnAt)}">${dot}${esc(i.short)}<i class="lm-mini"><i style="width:${Math.min(100, i.pct)}%"></i></i>${Math.round(i.pct)}%</span>`;
    }).join('');
    strip.title = items.map(lmItemText).concat('Click for details').join('\n');
  }
  // Each model's key turns amber/red near a limit.
  for (const m of LM_MODELS) {
    const worstM = Math.max(0, ...items.filter((i) => i.model === m).map((i) => i.pct));
    const lvl = lmLevel(worstM, warnAt);
    document.querySelectorAll(`.key[data-k="${m}"], #modes button[data-mode="${m}"]`).forEach((key) => {
      key.classList.toggle('lm-warn', lvl === 'warn');
      key.classList.toggle('lm-crit', lvl === 'crit');
      // Added to the key's own tooltip by renderKeys (shell-ui.js), which keeps what the key does and its shortcut.
      key.dataset.lm = lvl ? `${NAMES[m]} has used ${Math.round(worstM)}% of a usage limit` : '';
    });
  }
  if (typeof renderKeys === 'function') renderKeys();
  lmNotice();
  // Models → Limits and hand-off: meters.
  const box = $('#limitMeters');
  if (!box) return;
  const html = [];
  for (const m of lmEnabled()) {
    const r = s.models?.[m];
    const mine = items.filter((i) => i.model === m);
    const ago = r?.at ? Math.round((Date.now() - r.at) / 60000) : null;
    const seen = ago == null ? '' : ago < 1 ? ' Last reported just now.' : ago < 60 ? ` Last reported ${ago} min ago.` : ` Last reported ${Math.round(ago / 60)} h ago.`;
    mine.forEach((i, n) => {
      const note = i.key === 'budget'
        ? `${i.budget.used.toLocaleString()} of ${i.budget.budget.toLocaleString()} tokens today.${i.estimated ? ' Estimated from the last time it ran out; set a budget below to choose your own.' : ''}`
        : `Resets ${lmReset(i.resetsAt)}.${n === 0 ? seen : ''}`;
      html.push(lmMeter(`${NAMES[m]}, ${i.label}`, i.pct, note, warnAt));
    });
    if (!mine.some((i) => i.key !== 'budget')) {
      const via = m === 'chatgpt' || m === 'grok' ? state.settings?.[`${m}Via`] : 'cli';
      const why = m === 'claude' ? (r ? "Claude's last reported limits have reset." : "Claude's limits appear after its next reply.")
        : m === 'chatgpt' && via !== 'api' ? (r ? "ChatGPT's last reported limits have reset." : "ChatGPT's 5-hour and weekly limits appear after its next reply.")
        : mine.length ? '' : `${NAMES[m]} doesn't report its limits${via === 'api' ? ' (API key)' : ''}. Duet learns an estimate the first time it runs out, or set a daily budget below.`;
      if (why) html.push(`<div class="lm-empty">${esc(why)}</div>`);
    }
  }
  box.innerHTML = html.join('');
}

/** A notice above the message box while a model you're about to use is at or past the warning level. */
function lmNotice() {
  const el = $('#limitNotice');
  if (!el || !lmStatus) return;
  const warnAt = lmStatus.warnAt;
  const who = state.mode === 'collaborate' ? state.participants : [state.mode];
  const hot = lmItems().filter((i) => who.includes(i.model) && lmLevel(i.pct, warnAt))
    .map((i) => ({ ...i, id: `${i.model}|${i.key}|${lmLevel(i.pct, warnAt)}` }))
    .filter((i) => !lmDismissed.has(i.id))
    .sort((a, b) => b.pct - a.pct);
  if (!warnAt || !hot.length) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  const top = hot[0];
  const lvl = lmLevel(top.pct, warnAt);
  el.className = `limit-notice ${lvl}`;
  const more = hot.length > 1 ? ` (+${hot.length - 1} more)` : '';
  const handoff = lvl === 'crit' && state.settings?.failover !== false ? ' When it runs out, the local model takes over.' : '';
  el.innerHTML = `<i class="dot ${top.model}"></i><span>${esc(lmItemText(top) + more + handoff)}</span>` +
    `<button class="lm-link" data-act="details">Details</button><button class="lm-x" data-act="close" aria-label="Hide this notice">×</button>`;
  el.querySelector('[data-act="details"]').onclick = () => openModels('handoff');
  el.querySelector('[data-act="close"]').onclick = () => { hot.forEach((i) => lmDismissed.add(i.id)); lmNotice(); };
}

/** A limit warning stays on screen until you close it (a newer one for the same model replaces it). */
function lmToast(w) {
  const stack = toastStack();
  stack.querySelector(`.lm-toast[data-model="${w.model}"]`)?.remove();
  const el = document.createElement('div');
  el.className = `toast lm-toast ${w.pct >= 95 ? 'crit' : 'warn'}`;
  el.dataset.model = w.model;
  el.setAttribute('role', 'alert');
  el.innerHTML = `<svg viewBox="0 0 20 20" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3l8 14H2z"/><path d="M10 8v4M10 14.5v.5"/></svg>` +
    `<span>${esc(w.text)}</span><button class="lm-link">Details</button><button class="lm-x" aria-label="Close">×</button>`;
  el.querySelector('.lm-link').onclick = (e) => { e.stopPropagation(); el.remove(); openModels('handoff'); };
  el.querySelector('.lm-x').onclick = (e) => { e.stopPropagation(); el.remove(); };
  stack.appendChild(el);
}

async function lmRefresh() {
  try { lmStatus = await api.limits.status(); lmRender(); } catch { /* older main process */ }
}

$('#limitStrip').onclick = () => openModels('handoff');
$('#openModels')?.addEventListener('click', lmRefresh);
api.onTurnEvent((ev) => {
  if (ev.type === 'limits-changed' || ev.type === 'usage-changed') lmRefresh();
  if (ev.type === 'limit-warning' && ev.warning) lmToast(ev.warning);
});
lmRefresh();
setInterval(lmRefresh, 5 * 60000); // windows that have reset drop off
