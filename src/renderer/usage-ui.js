/* Usage panel. Loaded after app.js; uses its globals ($, esc, api, NAMES). */
'use strict';

const usageDlg = $('#usage');
const usageState = { range: '30d', scope: 'all', metric: 'total', table: false, data: null };
// The models shown: the ones switched on, plus any others that were used in this range.
let SERIES = ['claude', 'gemini', 'local'];
const APP_LABEL = { duet: 'Duet', 'claude-code': 'Claude Code', antigravity: 'Antigravity', 'agy-cli': 'agy CLI' };
const MODE_LABEL_U = { claude: 'Claude only', gemini: 'Gemini only', chatgpt: 'ChatGPT only', grok: 'Grok only', local: 'Local only', collaborate: 'Collaborate', brain: 'Brain (learning history)', other: 'Other' };
const METRIC_LABEL = { total: 'Total tokens per day', output: 'Output tokens per day', calls: 'Responses per day' };
const swatch = (m) => `<i style="background:var(--viz-${m})"></i>`;

const compact = (n) => {
  n = Number(n) || 0;
  const a = Math.abs(n);
  if (a >= 1e9) return (n / 1e9).toFixed(a >= 1e10 ? 0 : 1).replace(/\.0$/, '') + 'B';
  if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M';
  if (a >= 1e3) return (n / 1e3).toFixed(a >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'K';
  return String(Math.round(n));
};
const full = (n) => (Number(n) || 0).toLocaleString();
const dayLabel = (d, opts = { month: 'short', day: 'numeric' }) => new Date(d + 'T12:00:00').toLocaleDateString(undefined, opts);
const metricOf = (t) => (usageState.metric === 'calls' ? t.calls : usageState.metric === 'output' ? t.output : t.total);

async function openUsage() {
  if (!usageDlg.open) usageDlg.showModal();
  await loadUsage();
}
$('#openUsage').onclick = openUsage;
$('#closeUsage').onclick = () => usageDlg.close();
usageDlg.addEventListener('click', (e) => { if (e.target === usageDlg) usageDlg.close(); });
for (const [id, key] of [['#usageRange', 'range'], ['#usageScope', 'scope']]) {
  document.querySelectorAll(`${id} button`).forEach((b) => (b.onclick = () => {
    usageState[key] = b.dataset.v;
    document.querySelectorAll(`${id} button`).forEach((x) => x.classList.toggle('active', x === b));
    loadUsage();
  }));
}
$('#usageMetric').onchange = (e) => { usageState.metric = e.target.value; renderUsage(); };
window.addEventListener('resize', () => { if (usageDlg.open && usageState.data) renderChart(); });

let usageTimer = null;
function usageChanged() {
  // Called when a reply finishes; refresh the open panel (debounced).
  if (!usageDlg.open) return;
  clearTimeout(usageTimer);
  usageTimer = setTimeout(loadUsage, 600);
}

async function loadUsage() {
  usageState.data = await api.usage({ range: usageState.range, scope: usageState.scope });
  renderUsage();
}

function renderUsage() {
  const d = usageState.data;
  const on = typeof mpEnabled === 'function' ? mpEnabled() : ['claude', 'gemini', 'local'];
  SERIES = PART_ORDER.filter((m) => d.models[m] && (on.includes(m) || d.models[m].calls));
  const body = $('#usageBody');
  const card = (m) => {
    const x = d.models[m];
    return `<div class="u-card"><div class="who">${swatch(m)}${esc(NAMES[m])}</div>
      <div class="big">${compact(x.total)}<small>tokens</small></div>
      <div class="sub">${full(x.calls)} model responses · ${full(x.sessions)} ${m === 'claude' ? 'sessions' : m === 'gemini' ? 'conversations' : 'chats'}</div>
      <div class="u-grid"><div>Input<b>${compact(x.input)}</b></div><div>Output<b>${compact(x.output)}</b></div>
      <div>${m === 'local' ? 'Runs on' : 'Cache read'}<b>${m === 'local' ? 'this PC' : compact(x.cacheRead)}</b></div><div>${m === 'claude' ? 'Cache write' : 'Per response'}<b>${compact(m === 'claude' ? x.cacheWrite : (x.calls ? x.total / x.calls : 0))}</b></div></div></div>`;
  };
  const maxApp = Math.max(1, ...d.byApp.map((a) => a.total));
  const maxModel = Math.max(1, ...d.byModelName.map((a) => a.total));
  const appRows = d.byApp.map((a) => `<tr><td><span class="k">${swatch(a.model)}${esc(APP_LABEL[a.app] || a.app)}</span></td><td>${esc(NAMES[a.model])}</td>
    <td class="n">${full(a.calls)}</td><td class="n">${compact(a.total)}<div class="u-bar" style="color:var(--viz-${a.model});width:${(a.total / maxApp) * 100}%;margin-left:auto"></div></td></tr>`).join('');
  const modelRows = d.byModelName.map((a) => `<tr><td><span class="k">${swatch(a.model)}${esc(a.modelName === 'gemini' ? 'Gemini (agy CLI default)' : a.modelName)}</span></td>
    <td class="n">${full(a.calls)}</td><td class="n">${compact(a.output)}</td><td class="n">${compact(a.total)}<div class="u-bar" style="color:var(--viz-${a.model});width:${(a.total / maxModel) * 100}%;margin-left:auto"></div></td></tr>`).join('');
  const modeRows = d.duet.byMode.map((m) => `<tr><td>${esc(MODE_LABEL_U[m.mode] || m.mode)}</td><td class="n">${full(m.replies)}</td>
    <td class="n">${SERIES.map((x) => full(m[x] || 0)).join(' / ')}</td><td class="n">${compact(m.tokens)}</td>
    <td class="n">${m.avgMs != null ? (m.avgMs / 1000).toFixed(1) + 's' : '–'}</td><td class="n">${m.costUsd ? '$' + m.costUsd.toFixed(2) : '–'}</td></tr>`).join('');
  const rangeText = usageState.range === 'today' ? 'today' : usageState.range === 'all' ? `since ${dayLabel(d.from, { month: 'short', day: 'numeric', year: 'numeric' })}` : `${dayLabel(d.from)} – ${dayLabel(d.to)}`;
  const nothing = !SERIES.some((m) => d.models[m].calls);

  body.innerHTML = `
    <div class="u-cards three" style="grid-template-columns:repeat(${Math.min(SERIES.length, 3)}, 1fr)">${SERIES.map(card).join('')}</div>
    <div class="u-panel">
      <div class="u-panel-head"><h3>${METRIC_LABEL[usageState.metric]} <span class="u-note">· ${esc(rangeText)}${usageState.scope === 'duet' ? ' · Duet only' : ''}</span></h3>
        <div class="u-legend">${SERIES.map((m) => `<span>${swatch(m)}${esc(NAMES[m])}</span>`).join('')}</div>
        <button class="u-toggle" id="usageTableToggle">${usageState.table ? 'Chart' : 'Table'}</button></div>
      <div class="u-chart" id="usageChart">${nothing ? '<div class="u-empty">No usage in this range.</div>' : ''}</div>
      <div class="u-tip" id="usageTip"></div>
    </div>
    <div class="u-two">
      <div class="u-panel"><div class="u-panel-head"><h3>By app</h3></div>
        ${appRows ? `<table class="u-table"><thead><tr><th>App</th><th>Model</th><th class="n">Responses</th><th class="n">Tokens</th></tr></thead><tbody>${appRows}</tbody></table>` : '<div class="u-empty">Nothing yet.</div>'}</div>
      <div class="u-panel"><div class="u-panel-head"><h3>By model</h3></div>
        ${modelRows ? `<table class="u-table"><thead><tr><th>Model</th><th class="n">Responses</th><th class="n">Output</th><th class="n">Tokens</th></tr></thead><tbody>${modelRows}</tbody></table>` : '<div class="u-empty">Nothing yet.</div>'}</div>
    </div>
    <div class="u-panel"><div class="u-panel-head"><h3>Duet replies by mode</h3>
      <span class="u-note">${full(d.duet.replies)} replies${d.duet.costUsd ? ` · Claude API-equivalent cost $${d.duet.costUsd.toFixed(2)}` : ''}</span></div>
      ${modeRows ? `<table class="u-table"><thead><tr><th>Mode</th><th class="n">Replies</th><th class="n">${SERIES.map((m) => esc(NAMES[m])).join(' / ')}</th><th class="n">Tokens</th><th class="n">Avg reply</th><th class="n">API-equiv. cost</th></tr></thead><tbody>${modeRows}</tbody></table>`
        : '<div class="u-empty">Duet starts logging replies from now on. Send a message and it shows up here.</div>'}
    </div>
    <p class="u-note">Totals include tokens read from the prompt cache, which is most of Claude Code's input. Cost is what Claude Code reports at API list prices; on a Claude subscription you aren't billed per token. Gemini's CLI doesn't report a cost. How close each model is to its plan limits is under Models → Limits and hand-off.</p>`;

  $('#usageTableToggle').onclick = () => { usageState.table = !usageState.table; renderUsage(); };
  if (!nothing) renderChart();
}

// Stacked bars per day: Claude at the base, Gemini on top, 2px surface gap, rounded data-end, hover tooltip per day.
function renderChart() {
  const box = $('#usageChart');
  const tip = $('#usageTip');
  const days = usageState.data.daily;
  if (!box) return;
  if (usageState.table) {
    const rows = days.filter((d) => SERIES.some((m) => d[m].calls)).reverse()
      .map((d) => `<tr><td>${dayLabel(d.day, { weekday: 'short', month: 'short', day: 'numeric' })}</td>${SERIES.map((m) => `<td class="n">${full(metricOf(d[m]))}</td>`).join('')}<td class="n">${full(SERIES.reduce((n, m) => n + metricOf(d[m]), 0))}</td></tr>`).join('');
    box.innerHTML = `<table class="u-table"><thead><tr><th>Day</th>${SERIES.map((m) => `<th class="n">${esc(NAMES[m])}</th>`).join('')}<th class="n">Total</th></tr></thead><tbody>${rows}</tbody></table>`;
    return;
  }
  const W = Math.max(320, box.clientWidth), H = 220, padL = 44, padB = 22, padT = 8;
  const plotW = W - padL - 4, plotH = H - padB - padT;
  const max = Math.max(1, ...days.map((d) => SERIES.reduce((n, m) => n + metricOf(d[m]), 0)));
  const step = niceStep(max / 4);
  const top = Math.ceil(max / step) * step;
  const y = (v) => padT + plotH - (v / top) * plotH;
  const slot = plotW / days.length;
  const bw = Math.max(2, Math.min(28, slot * 0.7));
  const r = Math.min(4, bw / 2);
  const roundTop = (x, y0, w, h) => (h <= 0 ? '' : h < r
    ? `M${x},${y0 + h}V${y0}H${x + w}V${y0 + h}Z`
    : `M${x},${y0 + h}V${y0 + r}Q${x},${y0} ${x + r},${y0}H${x + w - r}Q${x + w},${y0} ${x + w},${y0 + r}V${y0 + h}Z`);

  let grid = '', axis = '', cols = '';
  for (let v = 0; v <= top + 1e-9; v += step) {
    grid += `<line x1="${padL}" x2="${W - 4}" y1="${y(v)}" y2="${y(v)}"/>`;
    axis += `<text x="${padL - 8}" y="${y(v) + 4}" text-anchor="end">${usageState.metric === 'calls' ? full(v) : compact(v)}</text>`;
  }
  const every = Math.max(1, Math.ceil(days.length / Math.floor(plotW / 70)));
  days.forEach((d, i) => {
    const x = padL + i * slot + (slot - bw) / 2;
    // Stack Claude, Gemini, Local from the baseline; 2px surface gap between segments; only the top one is rounded.
    const vals = SERIES.map((m) => ({ m, v: metricOf(d[m]) })).filter((s) => s.v > 0);
    let yTop = padT + plotH;
    let segs = '';
    vals.forEach((sv, k) => {
      const h = (sv.v / top) * plotH;
      const yy = yTop - h - (k ? 2 : 0);
      segs += k === vals.length - 1
        ? `<path class="seg" d="${roundTop(x, yy, bw, h)}" fill="var(--viz-${sv.m})"/>`
        : `<rect class="seg" x="${x}" y="${yy}" width="${bw}" height="${h}" fill="var(--viz-${sv.m})"/>`;
      yTop = yy;
    });
    cols += `<g class="col" data-i="${i}">${segs}<rect x="${padL + i * slot}" y="${padT}" width="${slot}" height="${plotH}" fill="transparent"/></g>`;
    if (i % every === 0 || i === days.length - 1 && days.length < 10) {
      axis += `<text x="${padL + i * slot + slot / 2}" y="${H - 6}" text-anchor="middle">${dayLabel(d.day)}</text>`;
    }
  });
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${esc(METRIC_LABEL[usageState.metric])}, Claude, Gemini and Local stacked by day">
    <g class="grid">${grid}</g><g class="axis">${axis}</g>${cols}</svg>`;

  box.querySelectorAll('.col').forEach((g) => {
    g.addEventListener('mouseenter', () => {
      const d = days[Number(g.dataset.i)];
      box.classList.add('hovering');
      g.classList.add('hot');
      const v = Object.fromEntries(SERIES.map((m) => [m, metricOf(d[m])]));
      tip.innerHTML = `<div class="d">${dayLabel(d.day, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' })}</div>` +
        SERIES.map((m) => `<div class="r">${swatch(m)}${esc(NAMES[m])}<b>${full(v[m])}</b></div>`).join('') +
        `<div class="r" style="color:var(--muted)">Total<b style="color:var(--text)">${full(SERIES.reduce((n, m) => n + v[m], 0))}</b></div>`;
      tip.style.display = 'block';
    });
    g.addEventListener('mousemove', (e) => {
      const host = box.parentElement.getBoundingClientRect();
      let left = e.clientX - host.left + 14;
      if (left + tip.offsetWidth > host.width - 8) left = e.clientX - host.left - tip.offsetWidth - 14;
      tip.style.left = left + 'px';
      tip.style.top = Math.max(8, e.clientY - host.top - tip.offsetHeight / 2) + 'px';
    });
    g.addEventListener('mouseleave', () => { box.classList.remove('hovering'); g.classList.remove('hot'); tip.style.display = 'none'; });
  });
}

function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-9))));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}
