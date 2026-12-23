/* Shared UI kit: DOM, icons, formatting, markdown, charts, toast/modal, API. */

export const $ = (sel, el = document) => el.querySelector(sel);

/* Display names of the looks (css/looks.css + app.css). */
export const LOOKS = { b: 'B // CYBERPUNK', sw: 'STAR WARS', csw: 'CYBERPUNK × STAR WARS', otw: 'OUT OF THIS WORLD', aurora: 'AURORA PAPER', super: 'SUPER DUET MATRIX', orbit: 'ORBITAL COMMAND', a: 'A // SIGNAL', c: 'C // SYNTH' };
export const lookName = () => LOOKS[document.documentElement.dataset.theme || 'b'] || 'B // CYBERPUNK';
export const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
export const fmtInt = (n) => Number(n || 0).toLocaleString('en-US');
export const fmtK = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(Math.round(n || 0)));
export const uid = () => Math.random().toString(36).slice(2, 9);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const rnd = (a, b) => a + Math.random() * (b - a);
export const nowTime = () => new Date().toLocaleTimeString('en-US', { hour12: false });
export const shortTime = (iso) => new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });

/* ------------------------------------------------------------------ icons */
const PATHS = {
  chat: '<path d="M4 5.5h16v10H9l-5 4v-14z"/><path d="M8 9h8M8 12h5"/>',
  station: '<rect x="3.5" y="4" width="7" height="7" rx="1.5"/><rect x="13.5" y="4" width="7" height="7" rx="1.5"/><rect x="3.5" y="14" width="7" height="6" rx="1.5"/><path d="M13.5 17h7M17 14v6"/>',
  models: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3"/><rect x="10" y="10" width="4" height="4" rx="1"/>',
  skills: '<path d="M4 5a2 2 0 0 1 2-2h9l5 5v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z"/><path d="M14 3v5h5"/><path d="M8 13l2 2 4-4"/>',
  forge: '<path d="M12 3c1 3-2 4-2 7a4 4 0 0 0 8 0c0-2-1-3-2-4 0 2-1 2-1 3-1-2-2-4-3-6z"/><path d="M5 15h14l-2 6H7l-2-6z"/>',
  memory: '<path d="M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16z"/><path d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z"/><path d="M12 2v3M12 19v3M4.5 5.5l2 2M17.5 16.5l2 2"/>',
  galaxy: '<circle cx="12" cy="12" r="2.4"/><ellipse cx="12" cy="12" rx="9" ry="4.2" transform="rotate(-28 12 12)"/><ellipse cx="12" cy="12" rx="9" ry="4.2" transform="rotate(35 12 12)"/><circle cx="19" cy="8" r="1.1" fill="currentColor" stroke="none"/><circle cx="5" cy="16" r="1.1" fill="currentColor" stroke="none"/>',
  evolution: '<path d="M6 3v6a4 4 0 0 0 4 4h8"/><path d="M18 21v-6a4 4 0 0 0-4-4H6"/><path d="M15 6l3-3 3 3M9 18l-3 3-3-3"/>',
  security: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z"/><path d="M9 12l2 2 4-4"/>',
  usage: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  matrix: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M9 3v18"/><path d="M13 13h4M13 17h4"/>',
  artifacts: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>',
  workbench: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 15h5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2"/>',
  send: '<path d="M5 12h13M13 6l6 6-6 6"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  play: '<path d="M7 5l12 7-12 7V5z" fill="currentColor" stroke="none"/>',
  pause: '<path d="M8 5h3v14H8zM14 5h3v14h-3z" fill="currentColor" stroke="none"/>',
  download: '<path d="M12 4v11M7 10l5 5 5-5M5 20h14"/>',
  copy: '<rect x="8" y="8" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 6.3"/><path d="M20 5v6h-6"/>',
  check: '<path d="M5 12l5 5L20 7"/>',
  bolt: '<path d="M13 2L4 14h6l-1 8 9-12h-6l1-8z"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  wave: '<path d="M3 12h3l2-7 3 14 3-11 2 6h6"/>',
  link: '<path d="M9 15l6-6M8 11L6 13a3.5 3.5 0 0 0 5 5l2-2M16 13l2-2a3.5 3.5 0 0 0-5-5l-2 2"/>',
  code: '<path d="M9 7L4 12l5 5M15 7l5 5-5 5"/>',
  terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M13 15h4"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z"/>',
  file: '<path d="M6 3h8l4 4v14H6V3z"/><path d="M14 3v4h4"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  power: '<path d="M12 3v9"/><path d="M6.5 6.5a8 8 0 1 0 11 0"/>',
  dot: '<circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/>'
};
export function icon(name, size = 16, cls = '') {
  return `<svg class="${cls}" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name] || PATHS.dot}</svg>`;
}

/* ---------------------------------------------------------------- format */
export function fmtDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

export function relTime(iso) {
  const d = Date.now() - new Date(iso).getTime();
  const m = Math.round(d / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function download(name, text, type = 'application/json') {
  const blob = new Blob([text], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

export async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

/* ------------------------------------------------------------------- api */
/* The owner's proof (server/owner.js): the window gives its token to this page only. In a browser there is none; where the
   server asks for the PIN instead, it is asked once and kept in this page's memory. */
let ownerPin = '';
const asOwner = () => ({ ...(window.duetOwner ? { 'x-duet-owner': window.duetOwner } : {}), ...(ownerPin ? { 'x-duet-pin': ownerPin } : {}) });
async function req(path, opts = {}) {
  const go = () => fetch(path, { ...opts, headers: { 'content-type': 'application/json', ...asOwner(), ...opts.headers } });
  let res = await go();
  if (res.status === 403) {
    const no = await res.json().catch(() => ({}));
    ownerPin = '';
    if (no.pin) ownerPin = (window.prompt(`Owner PIN${/too many/.test(no.error) ? ` (${no.error})` : ''}`) || '').trim();
    if (!ownerPin) throw new Error(no.error || 'HTTP 403');
    res = await go();
    if (res.status === 403) ownerPin = '';      // a wrong one is not sent again: five tries are all there are
  }
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
  return res.json();
}

export const api = {
  state: () => req('/api/state'),
  bootstrap: () => req('/api/bootstrap'),
  config: (patch) => req('/api/config', { method: 'POST', body: JSON.stringify(patch) }),
  health: () => req('/api/health'),
  models: () => req('/api/models'),
  tokens: (text) => req('/api/tokens', { method: 'POST', body: JSON.stringify({ text }) }),
  datasets: () => req('/api/datasets'),
  startAblation: (config, firstRun = false) => req('/api/abliterate/start', { method: 'POST', body: JSON.stringify({ config, firstRun }) }),
  job: (id) => req(`/api/abliterate/job/${id}`),
  cancelJob: (id) => req(`/api/abliterate/job/${id}`, { method: 'DELETE' }),
  matrix: (payload) => req('/api/matrix/run', { method: 'POST', body: JSON.stringify(payload) }),
  runs: () => req('/api/runs'),
  memory: () => req('/api/memory'),
  addMemory: (type, text) => req('/api/memory', { method: 'POST', body: JSON.stringify({ type, text }) }),
  delMemory: (id) => req(`/api/memory/${id}`, { method: 'DELETE' }),
  foldMemory: () => req('/api/memory/fold', { method: 'POST' }),
  addMemoryEx: (body) => req('/api/memory', { method: 'POST', body: JSON.stringify(body) }),
  memSearch: (q, n = 20) => req('/api/memory/search', { method: 'POST', body: JSON.stringify({ q, n }) }),
  memWhy: (id) => req(`/api/memory/${encodeURIComponent(id)}/why`),
  memCorrect: (id, text) => req(`/api/memory/${encodeURIComponent(id)}/correct`, { method: 'POST', body: JSON.stringify({ text }) }),
  memVerify: (id, verification) => req(`/api/memory/${encodeURIComponent(id)}/verify`, { method: 'POST', body: JSON.stringify({ verification }) }),
  memScope: (id, scope) => req(`/api/memory/${encodeURIComponent(id)}/scope`, { method: 'POST', body: JSON.stringify({ scope }) }),
  memStats: () => req('/api/memory/stats'),
  memEvents: (limit = 30) => req(`/api/memory/events?limit=${limit}`),
  memExport: () => req('/api/memory/export'),
  // generic helpers for the platform routes (server/routes.js)
  get: (path) => req(path),
  post: (path, body = {}) => req(path, { method: 'POST', body: JSON.stringify(body) }),
  del: (path) => req(path, { method: 'DELETE' })
};

/* Polls fn every ms while the view is mounted; returns a stop function to
   push into ctx.state.cleanup. Runs once immediately. */
export function every(ms, fn) {
  let stopped = false, t = null;
  const tick = async () => {
    if (stopped) return;
    try { await fn(); } catch { /* next tick */ }
    if (!stopped) t = setTimeout(tick, ms);
  };
  tick();
  return () => { stopped = true; clearTimeout(t); };
}

/* Streams the terminal endpoint: onOut(text) for output, resolves with { code, cwd }. */
export async function streamTerm(session, line, onOut, signal) {
  const res = await fetch('/api/term', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ session, line }), signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', done = null;
  while (true) {
    const { value, done: fin } = await reader.read();
    if (fin) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop() || '';
    for (const part of parts) {
      if (!part.startsWith('data:')) continue;
      let ev;
      try { ev = JSON.parse(part.slice(5)); } catch { continue; }
      if (ev.type === 'out') onOut(ev.text);
      if (ev.type === 'done') done = ev;
    }
  }
  return done || { code: -1 };
}

/* Performance governor: while a reply is generating, the GPU belongs to the model. Animated canvases and the
   3D scenes ask frameOk() each frame and draw only every sixth one (UI effects setting: full keeps all frames). */
export function genBusy(d) {
  window.__duetGen = Math.max(0, (window.__duetGen || 0) + d);
  document.body.classList.toggle('gen', window.__duetGen > 0);
}
/* Calm: 3 s after the last input, with nothing generating (or the window hidden), every animation stops: CSS
   animations pause (html.calm) and canvas / 3D loops drop to one frame a second (nextFrame). Any input wakes it. */
let lastAct = performance.now();
export const isCalm = () => document.hidden || (!(window.__duetGen > 0) && performance.now() - lastAct > 3000);
export function nextFrame(fn) { return isCalm() ? -setTimeout(() => requestAnimationFrame(fn), 1000) : requestAnimationFrame(fn); }
export function cancelFrame(id) { if (id < 0) clearTimeout(-id); else cancelAnimationFrame(id); }
if (typeof window !== 'undefined' && !window.__duetCalm) {
  window.__duetCalm = true;
  const wake = () => { lastAct = performance.now(); if (document.documentElement.classList.contains('calm')) document.documentElement.classList.remove('calm'); };
  for (const ev of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart', 'focusin']) window.addEventListener(ev, wake, { passive: true, capture: true });
  setInterval(() => { const c = isCalm(); if (c !== document.documentElement.classList.contains('calm')) document.documentElement.classList.toggle('calm', c);
    // what appears while nobody touches anything (a page, an approval, a note) fades in: paused, it would stay invisible
    if (c) for (const a of document.getAnimations()) if (a.playState === 'paused' && Number.isFinite(a.effect?.getComputedTiming().endTime)) a.finish(); }, 1000);
}
export const frameOk = (() => {
  let n = 0;
  return () => {
    const fx = document.documentElement.dataset.fx || 'balanced';
    if (fx === 'minimal') return (++n % 30) === 0;
    if (!(window.__duetGen > 0) || fx === 'full') return true;
    return (++n % 6) === 0;
  };
})();
export async function streamChat(o) {
  genBusy(+1);
  try { return await streamChatInner(o); } finally { genBusy(-1); }
}
async function streamChatInner({ model, messages, prompt, params, lane, source, recall, onDelta, signal }) {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages, prompt, params, lane, source, recall }),
    signal
  });
  if (!res.ok || !res.body) throw new Error(`chat ${res.status}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let usage = null;
  let done = null;
  while (true) {
    const { value, done: fin } = await reader.read();
    if (fin) break;
    buffer += decoder.decode(value, { stream: true });
    const parts = buffer.split('\n\n');
    buffer = parts.pop() || '';
    for (const part of parts) {
      const line = part.split('\n').find((l) => l.startsWith('data:'));
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
      if (ev.type === 'delta') onDelta(ev.text);
      else if (ev.type === 'done') { usage = ev.usage; done = ev; }
      else if (ev.type === 'error') throw new Error(ev.message);
    }
  }
  return { usage, done };
}

/* ----------------------------------------------------------------- toast */
export function toast(msg, { title = 'GRID', err = false, ms = 3200 } = {}) {
  const wrap = $('#toast');
  const el = document.createElement('div');
  el.className = 'toast' + (err ? ' err' : '');
  el.innerHTML = `<div><b>${esc(title)}</b>${esc(msg)}</div>`;
  wrap.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateY(6px)'; setTimeout(() => el.remove(), 300); }, ms);
}

export function modal(html, { onMount } = {}) {
  const m = $('#modal');
  const card = $('.modal-card', m);
  card.innerHTML = `<button class="icon-btn" id="modalClose" style="float:right">${icon('x', 15)}</button>` + html;
  m.hidden = false;
  const close = () => { m.hidden = true; };
  $('#modalClose', card).onclick = close;
  m.onclick = (e) => { if (e.target === m) close(); };
  onMount?.(card, close);
  return close;
}

/* --------------------------------------------------------------- markdown */
function inline(s) {
  return esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|\s)\*([^*]+)\*/g, '$1<em>$2</em>')
    // model output is untrusted: only web/mail links become clickable, so a
    // reply cannot plant a javascript: or file: link
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (m, label, href) => (/^(https?:|mailto:)/i.test(href.replace(/&amp;/g, '&').trim())
      ? `<a href="${href}" target="_blank" rel="noreferrer">${label}</a>`
      : `${label} (${href})`));
}

export function renderMarkdown(text) {
  const src = String(text || '');
  const out = [];
  let inCode = false;
  let codeLang = '';
  let code = [];
  let list = null;
  let table = [];

  const flushList = () => {
    if (!list) return;
    out.push(`<${list.tag}${list.start > 1 ? ` start="${list.start}"` : ''}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`);
    list = null;
  };
  const flushTable = () => {
    if (!table.length) return;
    const rows = table.filter((r) => !/^\s*\|?[\s:-]+\|/.test(r));
    const cells = rows.map((r) => r.replace(/^\||\|$/g, '').split('|').map((c) => c.trim()));
    if (!cells.length) { table = []; return; }
    const head = cells.shift();
    out.push(`<table><thead><tr>${head.map((h) => `<th>${inline(h)}</th>`).join('')}</tr></thead><tbody>${cells.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
    table = [];
  };

  const lines = src.split('\n');
  for (let raw of lines) {
    const line = raw.replace(/\r$/, '');

    if (line.trim().startsWith('```')) {
      if (!inCode) {
        flushList(); flushTable();
        inCode = true;
        codeLang = line.trim().replace(/^```/, '').trim();
        code = [];
      } else {
        out.push(`<pre>${codeLang ? `<span class="lang">${esc(codeLang)}</span>` : ''}<code>${esc(code.join('\n'))}</code></pre>`);
        inCode = false;
        codeLang = '';
      }
      continue;
    }
    if (inCode) { code.push(line); continue; }

    if (/^\s*\|.*\|\s*$/.test(line)) {
      flushList();
      table.push(line);
      continue;
    }
    flushTable();

    if (!line.trim()) { flushList(); continue; }

    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { flushList(); out.push('<hr/>'); continue; }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { flushList(); out.push(`<h${Math.min(4, h[1].length + 1)}>${inline(h[2])}</h${Math.min(4, h[1].length + 1)}>`); continue; }

    const q = line.match(/^>\s?(.*)$/);
    if (q) { flushList(); out.push(`<blockquote>${inline(q[1])}</blockquote>`); continue; }

    const ul = line.match(/^\s*[-*]\s+(.*)$/);
    const ol = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
    if (ul || ol) {
      const tag = ul ? 'ul' : 'ol';
      if (!list || list.tag !== tag) { flushList(); list = { tag, items: [], start: ol ? Number(ol[1]) : 1 }; }
      list.items.push(ul ? ul[1] : ol[2]);
      continue;
    }
    if (list && /^\s{2,}/.test(line)) { list.items[list.items.length - 1] += ' ' + line.trim(); continue; }
    flushList();
    out.push(`<p>${inline(line)}</p>`);
  }
  if (inCode) out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
  flushList(); flushTable();
  return out.join('');
}

/* ---------------------------------------------------------------- charts */
export function sparkline(values, color = 'var(--cyan)', h = 26) {
  const w = 110;
  const min = Math.min(...values), max = Math.max(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => `${(i / (values.length - 1)) * w},${h - 2 - ((v - min) / span) * (h - 4)}`);
  const d = 'M' + pts.join(' L');
  const area = `${d} L${w},${h} L0,${h} Z`;
  const id = 'sg' + uid();
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" class="spark" aria-hidden="true">
    <defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop stop-color="${color}" stop-opacity=".28"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>
    <path d="${area}" fill="url(#${id})" stroke="none"/>
    <path d="${d}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
  </svg>`;
}

export function lineChart(series, { h = 180, labels = [] } = {}) {
  const w = 640;
  const pad = 16;
  const all = series.flatMap((s) => s.values);
  const max = Math.max(...all, 1);
  const min = Math.min(...all, 0);
  const span = max - min || 1;
  const grid = [0, .25, .5, .75, 1].map((t) => {
    const y = pad + t * (h - pad * 2);
    return `<line x1="${pad}" y1="${y}" x2="${w - pad}" y2="${y}" stroke="rgba(255,255,255,.055)" stroke-width="1" stroke-dasharray="2 4"/>`;
  }).join('');
  const paths = series.map((s) => {
    const pts = s.values.map((v, i) => {
      const x = pad + (i / (s.values.length - 1)) * (w - pad * 2);
      const y = h - pad - ((v - min) / span) * (h - pad * 2);
      return `${x},${y}`;
    });
    const id = 'lg' + uid();
    return `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop stop-color="${s.color}" stop-opacity=".2"/><stop offset="1" stop-color="${s.color}" stop-opacity="0"/></linearGradient></defs>
      <path d="M${pts.join(' L')}" fill="none" stroke="${s.color}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>
      <path d="M${pts.join(' L')} L${w - pad},${h - pad} L${pad},${h - pad} Z" fill="url(#${id})" stroke="none"/>`;
  }).join('');
  const xlabels = labels.length ? labels.map((l, i) => `<text x="${pad + (i / (labels.length - 1)) * (w - pad * 2)}" y="${h - 2}" fill="rgba(255,255,255,.25)" font-size="7" font-family="JetBrains Mono" text-anchor="middle">${esc(l)}</text>`).join('') : '';
  return `<svg viewBox="0 0 ${w} ${h}" class="chart" preserveAspectRatio="none">${grid}${paths}${xlabels}</svg>`;
}

/* ------------------------------------------------------------ scroll lock */
export function debounce(fn, ms = 120) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}
