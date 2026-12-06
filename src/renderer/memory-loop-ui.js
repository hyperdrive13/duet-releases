/* The Memory panel's two views of the memory loop (src/memory-loop.js):
     The loop   every memory on one Möbius strip, flowing through captured → linked → recalled → refined. Each model
                has a lane; lanes carry across the twist, the way a memory that keeps proving useful crosses over to
                every model. Replies light up the memories they drew on; a feed says what happened, step by step.
     Library    memories and skills by model and agent, with tags (add, remove, filter) and merge suggestions.
   "All memories" is the original panel (editing, sources). Loaded after brain-ui.js. Top-level names start with "ml". */
'use strict';

const ml = {
  view: 'live', data: null, raf: 0, last: 0, rot: 0.6, phase: 0, pts: [], byName: new Map(), fx: [], feed: [], hover: null,
  tag: null, show: 'both', search: '', colors: {}, size: { w: 0, h: 0, dpr: 1 }, badges: {}, proj: [], reduce: false, dirty: true,
};
const ML_STAGES = ['captured', 'linked', 'recalled', 'refined'];
const ML_STAGE = {
  captured: ['Captured', 'Saved in a chat, imported or reflected on, in the last three days.'],
  linked: ['Linked', 'Resting on the strip, tied to related memories by shared words and tags.'],
  recalled: ['Recalled', 'A reply drew on it in the last three days.'],
  refined: ['Refined', 'Edited, corrected, merged or crossed over in the last three days.'],
};
const ML_LANE = { claude: -0.8, gemini: -0.5, chatgpt: -0.2, grok: 0.1, local: 0.4, user: 0.72, duet: 0.88 };
const ML_OWNERS = ['claude', 'gemini', 'chatgpt', 'grok', 'local', 'user', 'duet'];
const mlName = (o) => (o === 'local' ? NAMES.local : o === 'user' ? 'You' : o === 'duet' ? 'Duet' : NAMES[o] || o);
const mlHash = (s) => { let h = 2166136261; for (const c of String(s)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return ((h >>> 0) % 10000) / 10000; };
const mlAgo = (iso) => { const s = Math.round((Date.now() - Date.parse(iso)) / 1000); return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : fmtDate(iso); };

function mlReadColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n, d) => (cs.getPropertyValue(n).trim() || d);
  ml.colors = {
    claude: v('--claude-hi', '#e5a640'), gemini: v('--gemini-hi', '#55c3ec'), chatgpt: v('--chatgpt-hi', '#62c98f'), grok: v('--grok-hi', '#ac95f2'),
    local: v('--local-hi', '#f07ba3'), user: v('--text', '#e8ebee'), duet: v('--text-2', '#b0b9c3'), muted: v('--muted', '#78828d'), text: v('--text', '#e8ebee'),
  };
}

// ---------- switching views ----------
async function mlSetView(v, { save = true } = {}) {
  ml.view = v;
  brainDlg.dataset.view = v;
  document.querySelectorAll('#memViews button').forEach((b) => { b.classList.toggle('on', b.dataset.view === v); b.setAttribute('aria-selected', String(b.dataset.view === v)); });
  if (v === 'classic') { mlStop(); await loadBrainTab(); }
  else {
    brainDlg.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== v));
    await mlLoad();
    if (v === 'live') mlStart(); else { mlStop(); mlRenderLibrary(); }
  }
  if (save) api.setSettings({ memoryView: v }).then((s) => (state.settings = s)).catch(() => {});
}
document.querySelectorAll('#memViews button').forEach((b) => (b.onclick = () => mlSetView(b.dataset.view)));
// Opening the panel shows the view you used last; a memory opened from a note goes to "All memories".
const mlOpenClassic = openBrain;
openBrain = async function (tab = 'all', focusMem = null) {
  if (focusMem || (tab && tab !== 'all')) {
    brainDlg.dataset.view = 'classic';
    document.querySelectorAll('#memViews button').forEach((b) => b.classList.toggle('on', b.dataset.view === 'classic'));
    mlStop();
    return mlOpenClassic(tab, focusMem);
  }
  if (!brainDlg.open) brainDlg.showModal();
  return mlSetView(state.settings?.memoryView || 'live', { save: false });
};
$('#openBrain').onclick = () => openBrain('all');
brainDlg.addEventListener('close', mlStop);

/** A memory changed: refresh the Memory panel's current view (The loop and Library keep showing). */
function refreshBrainView() {
  if (ml.view === 'classic' || brainDlg.dataset.view === 'classic') return loadBrainTab();
  mlReloadSoon();
}

async function mlLoad() {
  try { ml.data = await api.brain.loop(); } catch (e) { console.error(e); return; }
  if (!ml.feed.length) ml.feed = ml.data.activity.slice(-60).reverse();
  if (!ml.colors.claude) mlReadColors();
  mlLayout();
  mlRenderSide();
}

// ---------- the strip ----------
/** A point on the Möbius strip: u around the loop (0..2π), v across it (-1..1). */
function mlStrip(u, v) {
  const w = 0.36 * v, c = Math.cos(u / 2);
  return [(1 + w * c) * Math.cos(u), (1 + w * c) * Math.sin(u), w * Math.sin(u / 2)];
}
function mlProject([x, y, z]) {
  // Turn around the vertical axis, tilt towards the viewer, then perspective.
  const cr = Math.cos(ml.rot), sr = Math.sin(ml.rot);
  let X = x * cr - y * sr, Y = x * sr + y * cr, Z = z;
  const tilt = 1.02, ct = Math.cos(tilt), st = Math.sin(tilt);
  const Y2 = Y * ct - Z * st, Z2 = Y * st + Z * ct;
  const f = 3.2, s = f / (f + Y2);
  const { w, h } = ml.size;
  const scale = Math.min(w * 0.34, h * 0.4);
  return { x: w / 2 + X * scale * s, y: h * 0.48 - Z2 * scale * s, depth: Y2, s };
}
function mlLayout() {
  // Highlights carry over when the strip is rebuilt (a reply's memories keep glowing).
  const glow = new Map(ml.pts.map((p) => [p.m.name, p.glow]));
  ml.pts = [];
  ml.byName.clear();
  const per = {};
  for (const m of ml.data.memories) {
    const owner = ML_OWNERS.includes(fromOf(m)) ? fromOf(m) : 'duet';
    const si = Math.max(0, ML_STAGES.indexOf(m.stage));
    const band = (Math.PI * 2) / 4;
    const p = {
      m, owner, color: ml.colors[owner] || ml.colors.duet || '#b0b9c3',
      u: band * (si + 0.1 + 0.8 * mlHash(m.name)),
      v: Math.max(-0.95, Math.min(0.95, (ML_LANE[owner] ?? 0.88) + (mlHash(m.name + '#') - 0.5) * 0.18)),
      r: 2.4 + Math.min(4.5, Math.sqrt(m.use?.count || 0) * 1.2), glow: glow.get(m.name) || 0, born: 0,
    };
    per[m.stage] = (per[m.stage] || 0) + 1;
    ml.pts.push(p);
    ml.byName.set(m.name, p);
  }
  ml.counts = per;
}

function mlResize(cv) {
  const r = cv.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  if (r.width === ml.size.w && r.height === ml.size.h && dpr === ml.size.dpr) return;
  ml.size = { w: r.width, h: r.height, dpr };
  cv.width = Math.round(r.width * dpr); cv.height = Math.round(r.height * dpr);
  const { w, h } = ml.size;
  // Where each model sits around the strip (recalled memories fly to it).
  ml.badges = { claude: [w * 0.1, h * 0.12], gemini: [w * 0.9, h * 0.12], chatgpt: [w * 0.08, h * 0.88], grok: [w * 0.92, h * 0.88], local: [w * 0.5, h * 0.95], user: [w * 0.5, h * 0.06], duet: [w * 0.5, h * 0.06] };
}

function mlStart() {
  mlReadColors();
  ml.reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  cancelAnimationFrame(ml.raf);
  ml.last = performance.now();
  const loop = (now) => {
    if (ml.view !== 'live' || !brainDlg.open) return;
    const dt = Math.min(0.05, (now - ml.last) / 1000);
    ml.last = now;
    if (!ml.reduce) { ml.rot += dt * 0.11; ml.phase += dt * 0.035; }
    mlDraw(dt);
    ml.raf = requestAnimationFrame(loop);
  };
  ml.raf = requestAnimationFrame(loop);
}
function mlStop() { cancelAnimationFrame(ml.raf); ml.raf = 0; }

const ML_TINT = { captured: [70, 200, 190], linked: [140, 160, 185], recalled: [235, 180, 70], refined: [170, 140, 240] };
function mlDraw(dt) {
  const cv = $('#loopCanvas');
  if (!cv || !ml.data) return;
  mlResize(cv);
  const ctx = cv.getContext('2d');
  const { w, h, dpr } = ml.size;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const N = 150, M = 5;
  const items = [];
  // The strip, in quads; each gets the tint of the stage region it's in (the regions flow round with the phase).
  for (let i = 0; i < N; i++) {
    const u0 = (i / N) * Math.PI * 2, u1 = ((i + 1) / N) * Math.PI * 2;
    const stageAt = ML_STAGES[Math.floor((((u0 - ml.phase) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) / (Math.PI / 2)) % 4];
    for (let j = 0; j < M; j++) {
      const v0 = -1 + (2 * j) / M, v1 = -1 + (2 * (j + 1)) / M;
      const q = [mlProject(mlStrip(u0, v0)), mlProject(mlStrip(u1, v0)), mlProject(mlStrip(u1, v1)), mlProject(mlStrip(u0, v1))];
      items.push({ kind: 'q', q, depth: (q[0].depth + q[2].depth) / 2, stage: stageAt, edge: j === 0 || j === M - 1 });
    }
  }
  // Memories ride the strip with the flow.
  for (const p of ml.pts) {
    const pr = mlProject(mlStrip(p.u + ml.phase, p.v));
    p.sx = pr.x; p.sy = pr.y; p.ss = pr.s;
    items.push({ kind: 'p', p, depth: pr.depth - 0.001 });
  }
  items.sort((a, b) => b.depth - a.depth);
  for (const it of items) {
    if (it.kind === 'q') {
      const [a, b, c, d] = it.q;
      const shade = 0.35 + 0.65 * Math.max(0, Math.min(1, (1.2 - it.depth) / 2.4));
      const t = ML_TINT[it.stage];
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.lineTo(c.x, c.y); ctx.lineTo(d.x, d.y); ctx.closePath();
      ctx.fillStyle = `rgba(${Math.round(t[0] * shade * 0.5 + 20)},${Math.round(t[1] * shade * 0.5 + 24)},${Math.round(t[2] * shade * 0.5 + 30)},0.55)`;
      ctx.fill();
      if (it.edge) { ctx.strokeStyle = `rgba(${t[0]},${t[1]},${t[2]},${0.25 + 0.35 * shade})`; ctx.lineWidth = 1; ctx.stroke(); }
    } else {
      const p = it.p;
      p.glow = Math.max(0, p.glow - dt * 0.35);
      const r = p.r * (0.7 + 0.5 * p.ss) * (1 + p.glow * 0.8);
      if (p.glow > 0.02 || ml.hover === p) {
        const g = ctx.createRadialGradient(p.sx, p.sy, 0, p.sx, p.sy, r * 5);
        g.addColorStop(0, p.color + 'cc'); g.addColorStop(1, p.color + '00');
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(p.sx, p.sy, r * 5, 0, Math.PI * 2); ctx.fill();
      }
      ctx.fillStyle = p.color;
      ctx.globalAlpha = 0.55 + 0.45 * Math.min(1, p.ss);
      ctx.beginPath(); ctx.arc(p.sx, p.sy, r, 0, Math.PI * 2); ctx.fill();
      ctx.globalAlpha = 1;
      if (ml.card === p.m.name) { ctx.strokeStyle = ml.colors.text; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.arc(p.sx, p.sy, r + 4, 0, Math.PI * 2); ctx.stroke(); }
    }
  }
  // Stage names ride the strip with their region.
  ctx.font = '600 11px Bahnschrift, Segoe UI, sans-serif';
  ctx.textAlign = 'center';
  ML_STAGES.forEach((s, i) => {
    const pr = mlProject(mlStrip(ml.phase + (i + 0.5) * (Math.PI / 2), 0));
    const label = `${ML_STAGE[s][0]} ${ml.counts?.[s] || 0}`;
    const tw = ctx.measureText(label).width + 12;
    ctx.fillStyle = 'rgba(16,18,21,0.72)'; ctx.fillRect(pr.x - tw / 2, pr.y - 9, tw, 18);
    const t = ML_TINT[s]; ctx.fillStyle = `rgb(${t[0]},${t[1]},${t[2]})`; ctx.fillText(label, pr.x, pr.y + 4);
  });
  // Models around the edge.
  for (const o of ['claude', 'gemini', 'chatgpt', 'grok', 'local']) {
    const [bx, by] = ml.badges[o];
    const active = ml.fx.some((f) => f.to === o);
    ctx.fillStyle = active ? ml.colors[o] : 'rgba(16,18,21,0.8)';
    const label = mlName(o);
    const tw = ctx.measureText(label).width + 22;
    ctx.beginPath(); ctx.roundRect?.(bx - tw / 2, by - 11, tw, 22, 11); if (!ctx.roundRect) ctx.rect(bx - tw / 2, by - 11, tw, 22); ctx.fill();
    ctx.strokeStyle = ml.colors[o]; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = active ? '#15181b' : ml.colors[o]; ctx.fillText(label, bx, by + 4);
  }
  // Effects: recalled memories fly to the model; new ones drop in; ripples.
  ml.fx = ml.fx.filter((f) => (f.t += dt / f.dur) < 1);
  for (const f of ml.fx) {
    if (f.p?.m) f.p = ml.byName.get(f.p.m.name) || f.p; // the point as it is now, after a rebuild
    if (f.t < 0) continue;
    const e = 1 - (1 - f.t) ** 3;
    if (f.kind === 'fly' && f.p && ml.badges[f.to]) {
      const [tx, ty] = ml.badges[f.to];
      const x = f.p.sx + (tx - f.p.sx) * e, y = f.p.sy + (ty - f.p.sy) * e - Math.sin(e * Math.PI) * 40;
      ctx.fillStyle = f.p.color; ctx.globalAlpha = 1 - f.t * 0.6;
      ctx.beginPath(); ctx.arc(x, y, 3.2, 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = 1;
    } else if (f.kind === 'ripple' && f.p) {
      ctx.strokeStyle = f.color || f.p.color; ctx.globalAlpha = 1 - f.t; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(f.p.sx, f.p.sy, 6 + e * 34, 0, Math.PI * 2); ctx.stroke(); ctx.globalAlpha = 1;
    } else if (f.kind === 'drop' && f.p) {
      const y = f.p.sy - (1 - e) * 120;
      ctx.fillStyle = f.p.color; ctx.globalAlpha = Math.min(1, f.t * 3);
      ctx.beginPath(); ctx.arc(f.p.sx, y, 4, 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = 1;
    } else if (f.kind === 'wave' && ml.badges[f.to]) {
      const [bx, by] = ml.badges[f.to];
      ctx.strokeStyle = ml.colors[f.to]; ctx.globalAlpha = (1 - f.t) * 0.7; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(bx, by, 14 + e * 60, 0, Math.PI * 2); ctx.stroke(); ctx.globalAlpha = 1;
    }
  }
}

// ---------- hover and the memory card ----------
function mlPointAt(x, y) {
  let best = null, bd = 12 * 12;
  for (const p of ml.pts) { const d = (p.sx - x) ** 2 + (p.sy - y) ** 2; if (d < bd) { bd = d; best = p; } }
  return best;
}
$('#loopCanvas').addEventListener('mousemove', (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  const p = mlPointAt(e.clientX - r.left, e.clientY - r.top);
  ml.hover = p;
  const tip = $('#loopTip');
  e.currentTarget.style.cursor = p ? 'pointer' : 'default';
  if (!p) { tip.classList.add('hidden'); return; }
  tip.classList.remove('hidden');
  tip.style.left = `${Math.min(r.width - 260, e.clientX - r.left + 14)}px`;
  tip.style.top = `${e.clientY - r.top + 14}px`;
  tip.innerHTML = `<b>${esc(p.m.name)}</b><span>${esc(p.m.description)}</span><small>${ML_STAGE[p.m.stage][0]} · from ${esc(mlName(p.owner))}${p.m.use?.count ? ` · used ${p.m.use.count}×` : ''}</small>`;
});
$('#loopCanvas').addEventListener('mouseleave', () => { ml.hover = null; $('#loopTip').classList.add('hidden'); });
$('#loopCanvas').addEventListener('click', (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  const p = mlPointAt(e.clientX - r.left, e.clientY - r.top);
  mlShowCard(p ? p.m.name : null);
});
function mlShowCard(name) {
  const card = $('#loopCard');
  ml.card = name;
  const m = name && ml.data.memories.find((x) => x.name === name);
  if (!m) { card.classList.add('hidden'); return; }
  const crossed = ml.data.crossed?.[m.name];
  card.classList.remove('hidden');
  card.innerHTML = `<button class="lc-x" aria-label="Close">×</button><b>${esc(m.name)}</b><p>${esc(m.description)}</p>` +
    `<div class="lc-meta"><span class="ml-stage ${m.stage}">${ML_STAGE[m.stage][0]}</span> ${readerDots(m.scope)} <span>from ${esc(mlName(fromOf(m)))}</span>${m.use?.count ? `<span>used ${m.use.count}× · ${mlAgo(m.use.last)}</span>` : ''}${m.use?.laps ? `<span>${m.use.laps} lap${m.use.laps === 1 ? '' : 's'}</span>` : ''}</div>` +
    (m.tags?.length ? `<div class="lc-tags">${m.tags.map((t) => `<span class="ml-tag">#${esc(t)}</span>`).join('')}</div>` : '') +
    (m.aliases?.length ? `<div class="lc-links">Also called ${m.aliases.map((a) => esc(a)).join(', ')}</div>` : '') +
    (m.outlinks?.length ? `<div class="lc-links">Links to ${m.outlinks.map((n) => `<button class="lc-link" data-n="${esc(n)}">${esc(n)}</button>`).join(' ')}</div>` : '') +
    (m.backlinks?.length ? `<div class="lc-links">Linked from ${m.backlinks.map((n) => `<button class="lc-link" data-n="${esc(n)}">${esc(n)}</button>`).join(' ')}</div>` : '') +
    (m.links?.length ? `<div class="lc-links">Related ${m.links.map((l) => `<button class="lc-link" data-n="${esc(l.name)}">${esc(l.name)}</button>`).join(' ')}</div>` : '') +
    (crossed && !crossed.kept ? `<div class="lc-cross">Crossed over to every model ${mlAgo(crossed.at)}, after it kept proving useful.</div>` : '') +
    `<div class="lc-actions"><button class="small" data-open>Open</button>${crossed && !crossed.kept ? '<button class="small" data-keep>Keep it private</button>' : ''}</div>`;
  card.querySelector('.lc-x').onclick = () => mlShowCard(null);
  card.querySelectorAll('.lc-link').forEach((b) => (b.onclick = () => { const p = ml.byName.get(b.dataset.n); if (p) { p.glow = 1; ml.fx.push({ kind: 'ripple', p, t: 0, dur: 1.2 }); } mlShowCard(b.dataset.n); }));
  card.querySelector('[data-open]').onclick = () => mlOpenMemory(m.name);
  card.querySelector('[data-keep]')?.addEventListener('click', async () => { await api.brain.keepPrivate(m.name); await mlLoad(); mlShowCard(m.name); });
}
async function mlOpenMemory(name) {
  const m = ml.data.memories.find((x) => x.name === name);
  brainState.openMem = name;
  brainState.tab = m ? tabForMemory(m) : 'all';
  brainDlg.dataset.view = 'classic';
  document.querySelectorAll('#memViews button').forEach((b) => b.classList.toggle('on', b.dataset.view === 'classic'));
  mlStop();
  ml.view = 'classic';
  await loadBrainTab();
}

// ---------- the side panel: numbers, merges, the feed ----------
function mlRenderSide() {
  const d = ml.data;
  if (!d) return;
  const today = new Date().toISOString().slice(0, 10);
  const recalledToday = d.memories.filter((m) => m.use?.last?.startsWith(today)).length;
  const crossed = Object.values(d.crossed || {}).filter((c) => !c.kept).length;
  $('#loopStats').innerHTML = `<div class="ls-grid">${ML_STAGES.map((s) => `<div class="ls-cell" title="${esc(ML_STAGE[s][1])}"><b>${ml.counts?.[s] || 0}</b><span class="ml-stage ${s}">${ML_STAGE[s][0]}</span></div>`).join('')}</div>` +
    `<p class="ls-line">${d.memories.length} memories on the strip · ${recalledToday} recalled today · ${crossed} crossed over</p><p class="ls-line ls-helix" id="mlHelix"></p>` +
    `<label class="ls-cross"><span><input type="checkbox" id="mlCrossing" ${d.crossing ? 'checked' : ''}/> Let memories cross over</span><small>A memory only some models read becomes readable by every model once it has been recalled 3 times on 2 different days.</small></label>`;
  api.strand.stats().then((st) => { const h = st?.helix, el = document.getElementById('mlHelix'); if (!el || !h) return; const set = state.settings || {};
    el.innerHTML = `<span class="hx" aria-hidden="true"></span>${h.on === false ? 'Double helix off' : `<b>${h.episodes}</b> episodes · <b>${h.pairs}</b> base pairs`} · Möbius fold ${set.memoryMobius === false ? 'off' : 'on'}`;
    el.title = 'Episodic strand: every finished turn, paired with the memories it recalled, used or wrote. Recall walks both strands. The Möbius fold keeps each finished local task as one compact entry in the cached prefix.'; }).catch(() => {});
  $('#mlCrossing').onchange = async (e) => { state.settings = await api.setSettings({ memoryCrossing: e.target.checked }); ml.data.crossing = e.target.checked; };
  const mergesHtml = mlMergesHtml(d.merges) + mlLinksHtml(d);
  $('#loopMerges').innerHTML = mergesHtml;
  mlWireMerges($('#loopMerges'));
  $('#loopLegend').innerHTML = ['claude', 'gemini', 'chatgpt', 'grok', 'local', 'user'].filter((o) => d.memories.some((m) => fromOf(m) === o)).map((o) => `<span><i style="background:${ml.colors[o]}"></i>${esc(mlName(o))}</span>`).join('') + '<span class="ll-note">Size: how often it\'s used</span>';
  mlRenderFeed();
}
function mlMergesHtml(list) {
  if (!list?.length) return '';
  return `<div class="mg-box"><b>${list.length === 1 ? 'Two memories look the same' : `${list.length} pairs look the same`}</b>${list.slice(0, 4).map((p) =>
    `<div class="mg-row"><span title="${esc(p.b)} would fold into ${esc(p.a)}">${esc(p.a)} ⟵ ${esc(p.b)}</span><button class="small" data-merge="${esc(p.a)}|${esc(p.b)}">Merge</button><button class="small" data-keep2="${esc(p.a)}|${esc(p.b)}">Not the same</button></div>`).join('')}</div>`;
}
/** Unlinked mentions the loop found (memory A names memory B without linking it), and links that point at nothing. */
function mlLinksHtml(d) {
  const list = d.linkSuggestions || [];
  const broken = d.brokenLinks || [];
  if (!list.length && !broken.length) return '';
  return `<div class="mg-box lk"><b>${list.length ? `${list.length} suggested link${list.length === 1 ? '' : 's'}` : 'Links'}</b>` +
    list.slice(0, 5).map((p) => `<div class="mg-row"><span title="&quot;${esc(p.from)}&quot; mentions &quot;${esc(p.phrase)}&quot;">${esc(p.from)} → ${esc(p.to)}</span><button class="small" data-lkaccept="${esc(p.from)}|${esc(p.to)}|${esc(p.phrase)}">Link</button><button class="small" data-lkno="${esc(p.from)}|${esc(p.to)}">No</button></div>`).join('') +
    (broken.length ? `<div class="mg-note">${broken.length} broken link${broken.length === 1 ? '' : 's'}: ${broken.slice(0, 3).map((b) => `${esc(b.from)} → [[${esc(b.target)}]]`).join(', ')}${broken.length > 3 ? '…' : ''}</div>` : '') + '</div>';
}

function mlWireMerges(box) {
  box.querySelectorAll('[data-lkaccept]').forEach((b) => (b.onclick = async () => {
    const [from, to, phrase] = b.dataset.lkaccept.split('|');
    await api.brain.acceptLink({ from, to, phrase }); await mlLoad(); if (ml.view === 'library') mlRenderLibrary();
  }));
  box.querySelectorAll('[data-lkno]').forEach((b) => (b.onclick = async () => {
    const [from, to] = b.dataset.lkno.split('|');
    await api.brain.dismissLink({ from, to }); await mlLoad(); if (ml.view === 'library') mlRenderLibrary();
  }));
  box.querySelectorAll('[data-merge]').forEach((b) => (b.onclick = async () => {
    const [a, c] = b.dataset.merge.split('|');
    if (!confirm(`Fold "${c}" into "${a}"? Both texts are kept in "${a}", and "${c}" is removed.`)) return;
    await api.brain.merge({ a, b: c }); await mlLoad(); if (ml.view === 'library') mlRenderLibrary();
  }));
  box.querySelectorAll('[data-keep2]').forEach((b) => (b.onclick = async () => {
    const [a, c] = b.dataset.keep2.split('|');
    await api.brain.dismissMerge({ a, b: c }); await mlLoad(); if (ml.view === 'library') mlRenderLibrary();
  }));
}

/** One line in plain words for each memory event. */
function mlEventText(e) {
  const who = (m) => mlName(m);
  switch (e.type) {
    case 'context': return `${who(e.model)} read ${e.count ?? ''} memories (${(e.tokens || 0).toLocaleString()} tokens)${e.cached ? `, ready from cache in ${e.ms} ms` : `, written in ${e.ms} ms`}`;
    case 'recalled': return `${who(e.model)} drew on ${e.items.length} memor${e.items.length === 1 ? 'y' : 'ies'}: ${e.items.slice(0, 4).map((i) => `${i.name} (${Math.round(i.score * 100)}%)`).join(', ')}${e.items.length > 4 ? '…' : ''}`;
    case 'captured': return `${who(e.by)} captured a new memory: ${e.name}`;
    case 'refined': return `${e.name} was refined (${e.how || 'edited'})`;
    case 'tagged': return e.skill ? `Skill ${e.skill.split(':').pop()} tagged ${(e.tags || []).map((t) => '#' + t).join(' ') || '(no tags)'}` : `${e.name} got new tags`;
    case 'crossed': return `${e.name} crossed over: every model can read it now`;
    case 'kept': return `${e.name} moved back: kept private`;
    case 'merged': return `${e.from} merged into ${e.name}`;
    case 'merge-suggested': return `${e.b} looks like ${e.a}: merge?`;
    case 'forgot': return `${e.name} was forgotten`;
    case 'renamed': return `${e.from} was renamed ${e.name}`;
    case 'relinked': return e.to ? `Links to ${e.name} now point at ${e.to} (${(e.items || []).length} memor${(e.items || []).length === 1 ? 'y' : 'ies'})` : `Links to ${e.name} were unlinked in ${(e.items || []).length} memor${(e.items || []).length === 1 ? 'y' : 'ies'}`;
    case 'linked': return `${e.name} now links to ${e.to}`;
    case 'link-suggested': return `${e.from} mentions ${e.to}: link them?`;
    default: return e.type;
  }
}
function mlEventColor(e) {
  const o = e.model || e.by || (e.type === 'crossed' ? 'local' : null);
  return ml.colors[o] || ml.colors.muted;
}
function mlRenderFeed() {
  const ol = $('#loopFeed');
  if (!ol) return;
  ol.innerHTML = ml.feed.slice(0, 60).map((e) => `<li class="lf-${esc(e.type)}"><i style="background:${mlEventColor(e)}"></i><span>${esc(mlEventText(e))}</span><time>${esc(mlAgo(e.at))}</time></li>`).join('') || '<li class="lf-empty"><span>Nothing yet. Send a message and watch the memories it uses light up.</span></li>';
}

// ---------- live events ----------
let mlReloadTimer = 0;
function mlReloadSoon() { clearTimeout(mlReloadTimer); mlReloadTimer = setTimeout(async () => { if (!brainDlg.open || ml.view === 'classic') return; const before = new Set(ml.pts.map((p) => p.m.name)); await mlLoad(); for (const p of ml.pts) if (!before.has(p.m.name)) { ml.fx.push({ kind: 'drop', p, t: 0, dur: 1.4 }, { kind: 'ripple', p, t: -0.6, dur: 1.6 }); p.glow = 1; } if (ml.view === 'library') mlRenderLibrary(); }, 350); }
api.onTurnEvent((ev) => {
  if (ev.type !== 'memory-activity' || !ev.event) return;
  const e = ev.event;
  ml.feed.unshift(e);
  if (ml.feed.length > 120) ml.feed.length = 120;
  if (!brainDlg.open || ml.view === 'classic') return;
  if (e.type === 'recalled') {
    for (const it of e.items) { const p = ml.byName.get(it.name); if (p) { p.glow = 1; ml.fx.push({ kind: 'fly', p, to: e.model, t: -Math.random() * 0.4, dur: 1.6 }, { kind: 'ripple', p, t: 0, dur: 1.2 }); } }
    mlReloadSoon();
  } else if (e.type === 'context') {
    ml.fx.push({ kind: 'wave', to: e.model, t: 0, dur: 1.4 });
    for (const p of ml.pts) if (p.m.scope?.includes(e.model) || !['claude', 'gemini', 'local'].includes(e.model)) p.glow = Math.max(p.glow, 0.25);
  } else {
    const p = ml.byName.get(e.name);
    if (p) { p.glow = 1; ml.fx.push({ kind: 'ripple', p, t: 0, dur: 1.4, color: e.type === 'crossed' ? ml.colors.text : null }); }
    mlReloadSoon();
  }
  mlRenderFeed();
});
setInterval(() => { if (brainDlg.open && ml.view === 'live') mlRenderFeed(); }, 30000); // "2 min ago" stays true

// ---------- Library: by model and agent, with tags ----------
document.querySelectorAll('.lib-show button').forEach((b) => (b.onclick = () => { ml.show = b.dataset.show; document.querySelectorAll('.lib-show button').forEach((x) => x.classList.toggle('on', x === b)); mlRenderLibrary(); }));
$('#libSearch').addEventListener('input', (e) => { ml.search = e.target.value.trim().toLowerCase(); mlRenderLibrary(); });

function mlRenderLibrary() {
  const d = ml.data;
  if (!d) return;
  const q = ml.search;
  const match = (txt, tags) => (!q || txt.toLowerCase().includes(q)) && (!ml.tag || (tags || []).includes(ml.tag));
  // Tag bar: every tag in use, with how many memories and skills carry it.
  const tagCount = new Map();
  for (const m of d.memories) for (const t of m.tags || []) tagCount.set(t, (tagCount.get(t) || 0) + 1);
  for (const s of d.skills) for (const t of s.tags || []) tagCount.set(t, (tagCount.get(t) || 0) + 1);
  $('#libTags').innerHTML = tagCount.size
    ? `<span class="lt-label">Tags</span>${[...tagCount].sort((a, b) => b[1] - a[1]).map(([t, n]) => `<button class="ml-tag ${ml.tag === t ? 'on' : ''}" data-t="${esc(t)}">#${esc(t)} <small>${n}</small></button>`).join('')}${ml.tag ? '<button class="lt-clear" data-t="">Clear</button>' : ''}`
    : '<span class="lt-label">No tags yet. Add some below with “+ tag”.</span>';
  $('#libTags').querySelectorAll('[data-t]').forEach((b) => (b.onclick = () => { ml.tag = b.dataset.t && ml.tag !== b.dataset.t ? b.dataset.t : null; mlRenderLibrary(); }));
  $('#libMerges').innerHTML = mlMergesHtml(d.merges) + mlLinksHtml(d);
  mlWireMerges($('#libMerges'));

  const groups = [
    { key: 'claude', title: 'Claude', skills: (s) => s.source === 'claude' },
    { key: 'gemini', title: 'Gemini', skills: (s) => s.source === 'gemini' },
    { key: 'chatgpt', title: 'ChatGPT', skills: (s) => s.source === 'chatgpt' },
    { key: 'grok', title: 'Grok', skills: () => false },
    { key: 'local', title: d.identity?.name ? `${d.identity.name} (local model)` : NAMES.local, skills: () => false, agents: true },
    { key: 'user', title: 'You', skills: () => false },
    { key: 'duet', title: 'Duet (shared skills)', skills: (s) => s.source === 'duet' },
  ];
  const box = $('#libGroups');
  box.innerHTML = '';
  for (const g of groups) {
    const mems = ml.show === 'skills' ? [] : d.memories.filter((m) => (ML_OWNERS.includes(fromOf(m)) ? fromOf(m) : 'duet') === g.key && match(`${m.name} ${m.description} ${m.body}`, m.tags));
    const skills = ml.show === 'memories' ? [] : d.skills.filter((s) => g.skills(s) && match(`${s.name} ${s.description}`, s.tags));
    const agents = g.agents && ml.show !== 'skills' ? (d.agents || []).filter((a) => !q || `${a.name} ${a.role}`.toLowerCase().includes(q)) : [];
    if (!mems.length && !skills.length && !agents.length) continue;
    const sec = document.createElement('section');
    sec.className = 'lib-group';
    sec.innerHTML = `<header><i class="dot" style="background:${ml.colors[g.key] || ml.colors.duet}"></i><h3>${esc(g.title)}</h3><span>${[mems.length && `${mems.length} memor${mems.length === 1 ? 'y' : 'ies'}`, skills.length && `${skills.length} skill${skills.length === 1 ? '' : 's'}`, agents.length && `${agents.length} agent${agents.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ')}</span></header>`;
    if (mems.length) {
      const list = document.createElement('div');
      list.className = 'lib-list';
      for (const m of mems) list.appendChild(mlItem('memory', m.name, m.name, m.description, m.tags, m.suggested, `<span class="ml-stage ${m.stage}">${ML_STAGE[m.stage][0]}</span>${readerDots(m.scope)}${m.use?.count ? `<span class="li-use">used ${m.use.count}×</span>` : ''}`));
      sec.appendChild(Object.assign(document.createElement('h4'), { className: 'lib-sub', textContent: 'Memories' }));
      sec.appendChild(list);
    }
    if (agents.length) {
      sec.appendChild(Object.assign(document.createElement('h4'), { className: 'lib-sub', textContent: 'Agents it made' }));
      const list = document.createElement('div');
      list.className = 'lib-list';
      for (const a of agents) {
        const el = document.createElement('div');
        el.className = 'lib-item agent';
        el.innerHTML = `<div class="li-main"><b>${esc(a.name)}</b><span>${esc(a.role || '')}</span></div><div class="li-meta">${(a.tools || []).map((t) => `<span class="li-tool">${esc(t)}</span>`).join('')}${a.runs ? `<span class="li-use">${a.runs} run${a.runs === 1 ? '' : 's'}</span>` : ''}</div>`;
        list.appendChild(el);
      }
      sec.appendChild(list);
    }
    if (skills.length) {
      sec.appendChild(Object.assign(document.createElement('h4'), { className: 'lib-sub', textContent: 'Skills' }));
      const list = document.createElement('div');
      list.className = 'lib-list';
      for (const s of skills) list.appendChild(mlItem('skill', s.id, s.name, s.description, s.tags, [], s.hostBound ? '<span class="li-note">only in its own app</span>' : ''));
      sec.appendChild(list);
    }
    box.appendChild(sec);
  }
  if (!box.children.length) box.innerHTML = `<div class="empty-note">Nothing matches${ml.tag ? ` #${esc(ml.tag)}` : ''}${q ? ` “${esc(q)}”` : ''}.</div>`;
}

/** A memory or skill row: name, description, meta, tags (remove with ×, add with + tag and suggestions). */
function mlItem(kind, id, name, desc, tags = [], suggested = [], meta = '') {
  const el = document.createElement('div');
  el.className = `lib-item ${kind}`;
  el.innerHTML = `<div class="li-main"><button class="li-name" title="${kind === 'memory' ? 'Open this memory' : esc(name)}">${esc(name)}</button><span title="${esc(String(desc || '').slice(0, 600))}">${esc(String(desc || '').slice(0, 600))}</span></div>` +
    `<div class="li-meta">${meta}</div>` +
    `<div class="li-tags">${(tags || []).map((t) => `<span class="ml-tag">#${esc(t)}<button aria-label="Remove tag ${esc(t)}" data-rm="${esc(t)}">×</button></span>`).join('')}<button class="li-add">+ tag</button></div>`;
  const save = async (next) => {
    const r = await api.brain.setTags({ kind, id, tags: next });
    const list = kind === 'skill' ? ml.data.skills : ml.data.memories;
    const item = list.find((x) => (kind === 'skill' ? x.id : x.name) === id);
    if (item) item.tags = kind === 'skill' ? r : r.tags;
    mlRenderLibrary();
  };
  if (kind === 'memory') el.querySelector('.li-name').onclick = () => mlOpenMemory(id);
  el.querySelectorAll('[data-rm]').forEach((b) => (b.onclick = () => save(tags.filter((t) => t !== b.dataset.rm))));
  el.querySelector('.li-add').onclick = () => {
    const wrap = el.querySelector('.li-tags');
    wrap.querySelector('.li-add').remove();
    const form = document.createElement('span');
    form.className = 'li-tagform';
    form.innerHTML = `<input placeholder="tag, another tag" aria-label="New tags" />${(suggested || []).slice(0, 5).map((s) => `<button class="ml-tag sug" data-s="${esc(s)}">+ ${esc(s)}</button>`).join('')}`;
    wrap.appendChild(form);
    const inp = form.querySelector('input');
    inp.focus();
    const add = (extra) => { const more = String(extra).split(',').map((x) => x.trim()).filter(Boolean); if (more.length) save([...tags, ...more]); else mlRenderLibrary(); };
    inp.onkeydown = (e) => { if (e.key === 'Enter') add(inp.value); if (e.key === 'Escape') mlRenderLibrary(); };
    form.querySelectorAll('[data-s]').forEach((b) => (b.onclick = () => add(b.dataset.s)));
  };
  return el;
}
