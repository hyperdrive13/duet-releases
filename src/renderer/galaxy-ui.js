// The Galaxy: how the local model sees itself and works, in one living view.
//   centre       the model
//   Möbius band  this chat's folded tasks (the inverted twist: each finished task folds back into the next prompt)
//   double helix the memory strand (cyan) and the episode strand (magenta), cross-linked by base pairs
//   core orbit   the tools declared to the model on every request
//   spiral arms  the rest of its tool galaxy, one arm per constellation; forged tools glow yellow
// A tool call sends a pulse from the centre to its star. Click anything for details; settings live in the Matrix.
(() => {
  const RM = window.matchMedia('(prefers-reduced-motion: reduce)');
  const dlg = document.createElement('dialog');
  dlg.className = 'modal brain-modal galaxy-modal';
  dlg.id = 'galaxyDlg';
  dlg.innerHTML = `
    <div class="brain-wrap gx-wrap">
      <header class="brain-head">
        <h2>Galaxy</h2>
        <p class="brain-sub">How your model sees and works. At the heart, its memory: the Möbius fold of this chat and the double helix of memories and episodes. Around it, its tool galaxy: the core orbit it always has, and the spiral arms it reaches through the galaxy and grows by itself.</p>
        <button class="icon-btn brain-close" id="closeGalaxy" title="Close">×</button>
      </header>
      <div class="gx-body">
        <div class="gx-stage"><canvas id="gxCanvas" aria-label="Galaxy map of the model's memory and tools"></canvas>
          <div class="gx-legend">
            <span><i class="gx-dot core"></i>core orbit</span><span><i class="gx-dot outer"></i>outer star</span><span><i class="gx-dot forged"></i>forged</span>
            <span><i class="gx-dot mem"></i>memory</span><span><i class="gx-dot ep"></i>episode</span><span><i class="gx-dot fold"></i>fold</span>
          </div>
          <div class="gx-tip" id="gxTip" hidden></div>
        </div>
        <aside class="gx-side" id="gxSide"></aside>
      </div>
    </div>`;
  document.body.appendChild(dlg);
  const cv = dlg.querySelector('#gxCanvas');
  const side = dlg.querySelector('#gxSide');
  const tip = dlg.querySelector('#gxTip');
  const ctx = cv.getContext('2d');
  const escH = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const C = { neon: '#00f0ff', pink: '#ff2a6d', yellow: '#fcee0a', green: '#39ff9c', text: '#e8f3ff', muted: '#7482a6', red: '#ff4d6d', violet: '#9d6bff' };

  let snap = null, sel = null, hover = null, raf = 0, t0 = performance.now(), poll = 0, gov = null, auditCheck = null, evst = null, evBusy = false, objs = null, cogLast = null, fx = null, rs = null, au = null, pinMode = null, cu = null, exps = null, idst = null, nt = null, sy = null, syc = null, pairCode = null;
  // With sign-in on, the signed-in owner acts; otherwise the owner chosen here.
  const actor = () => (au?.required ? au.signedIn : null) || localStorage.getItem('duetActor') || 'creator-a';
  let nodes = [];             // hit targets of the last frame: { x, y, r, kind, ref }
  const pulses = [];          // { tool, start, ok }
  const flash = new Map();    // tool -> time

  async function load() {
    try { gov = await api.governance.status(); } catch { gov = null; }
    try { evst = await api.evaluator?.status(); } catch { evst = null; }
    try { objs = await api.objectives?.list(); } catch { objs = null; }
    try { cogLast = await api.evaluator?.cognitionLast(); } catch { cogLast = null; }
    try { fx = await api.failures?.summary(); } catch { fx = null; }
    try { rs = await api.resources?.status(); } catch { rs = null; }
    try { au = await api.auth?.status(); } catch { au = null; }
    try { cu = await api.curiosity?.status(); } catch { cu = null; }
    try { exps = await api.experiments?.list(); } catch { exps = null; }
    try { idst = await api.identity?.status(); } catch { idst = null; }
    try { nt = await api.notifications?.recent(); } catch { nt = null; }
    try { sy = await api.sync?.status(); syc = sy?.conflicts ? await api.sync.conflicts() : []; } catch { sy = null; syc = null; }
    try { snap = await api.galaxy.snapshot(typeof currentChat === 'function' ? currentChat()?.id : null); } catch (e) { snap = snap || null; side.innerHTML = `<p class="ho-muted">${escH(e.message || e)}</p>`; return; }
    if (sel && sel.kind === 'star') sel.ref = snap.stars.find((s) => s.name === sel.ref.name) || null;
    if (sel && !sel.ref) sel = null;
    renderSide();
  }

  async function open() {
    if (!dlg.open) dlg.showModal();
    await load();
    resize();
    if (!raf) raf = requestAnimationFrame(frame);
    clearInterval(poll);
    poll = setInterval(() => { if (dlg.open && !pinMode && !pairCode && document.activeElement?.id !== 'gxSyncCode') load(); }, 5000); // not while a PIN is being typed
  }
  function close() { dlg.close(); }
  dlg.addEventListener('close', () => { cancelAnimationFrame(raf); raf = 0; clearInterval(poll); });
  dlg.querySelector('#closeGalaxy').onclick = close;
  window.openGalaxy = open;
  document.getElementById('openGalaxy')?.addEventListener('click', open);

  function resize() {
    const r = cv.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.max(200, Math.floor(r.width * dpr));
    cv.height = Math.max(200, Math.floor(r.height * dpr));
    cv.style.width = `${r.width}px`;
    cv.style.height = `${r.height}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  window.addEventListener('resize', () => { if (dlg.open) resize(); });

  // ---------- drawing ----------
  function frame(now) {
    raf = requestAnimationFrame(frame);
    if (!snap) return;
    const t = RM.matches ? 0 : (now - t0) / 1000;
    const W = cv.clientWidth, H = cv.clientHeight, cx = W / 2, cy = H / 2, M = Math.min(W, H);
    ctx.clearRect(0, 0, W, H);
    nodes = [];
    const bg = ctx.createRadialGradient(cx, cy, 0, cx, cy, M * 0.55);
    bg.addColorStop(0, 'rgba(255,42,109,0.10)'); bg.addColorStop(0.45, 'rgba(0,240,255,0.04)'); bg.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
    drawDust(W, H, t);
    const starPos = drawTools(cx, cy, M, t, now);
    drawHelix(cx, cy, M, t);
    drawMobius(cx, cy, M, t);
    drawCore(cx, cy, M, t);
    drawPulses(cx, cy, starPos, now);
  }

  const dust = Array.from({ length: 140 }, (_, i) => ({ x: (Math.sin(i * 12.9898) * 43758.5453) % 1, y: (Math.sin(i * 78.233) * 12345.678) % 1, s: (i % 7) / 7 }));
  function drawDust(W, H, t) {
    for (const d of dust) {
      const a = 0.15 + 0.25 * Math.abs(Math.sin(t * 0.6 + d.s * 9));
      ctx.fillStyle = `rgba(169,186,219,${a})`;
      ctx.fillRect(Math.abs(d.x) * W, Math.abs(d.y) * H, 1, 1);
    }
  }

  function drawCore(cx, cy, M, t) {
    const r = M * 0.055;
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, r * 2.2);
    g.addColorStop(0, 'rgba(255,255,255,0.95)'); g.addColorStop(0.25, 'rgba(255,42,109,0.85)'); g.addColorStop(0.6, 'rgba(255,42,109,0.18)'); g.addColorStop(1, 'rgba(255,42,109,0)');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(cx, cy, r * (2.2 + 0.08 * Math.sin(t * 2)), 0, Math.PI * 2); ctx.fill();
    ctx.font = '600 13px Bahnschrift, "Segoe UI", sans-serif';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = '#07080f';
    ctx.fillText(snap.model || 'Local', cx, cy);
    nodes.push({ x: cx, y: cy, r: r * 1.2, kind: 'core', ref: null });
  }

  // The Möbius band: a strip with a half twist, tilted towards the viewer, turning slowly. Its colour runs
  // cyan → magenta and comes back inverted after one lap (the twist). Folded tasks ride its centre line.
  function drawMobius(cx, cy, M, t) {
    const R = M * 0.12, w = M * 0.045, tilt = 0.82, spin = t * 0.25;
    const N = 120, quads = [];
    const P = (u, v) => {
      const x = (R + v * Math.cos(u / 2)) * Math.cos(u), y = (R + v * Math.cos(u / 2)) * Math.sin(u), z = v * Math.sin(u / 2);
      const xr = x * Math.cos(spin) - y * Math.sin(spin), yr = x * Math.sin(spin) + y * Math.cos(spin);
      const y2 = yr * Math.cos(tilt) - z * Math.sin(tilt), z2 = yr * Math.sin(tilt) + z * Math.cos(tilt);
      return { x: cx + xr, y: cy + y2, z: z2 };
    };
    for (let i = 0; i < N; i++) {
      const u0 = (i / N) * Math.PI * 2, u1 = ((i + 1) / N) * Math.PI * 2;
      const a = P(u0, -w), b = P(u1, -w), c = P(u1, w), d = P(u0, w);
      quads.push({ pts: [a, b, c, d], z: (a.z + b.z + c.z + d.z) / 4, k: i / N });
    }
    quads.sort((p, q) => p.z - q.z);
    for (const q of quads) {
      const m = 0.5 - 0.5 * Math.cos(q.k * Math.PI * 2);
      const r = Math.round(0 + m * 255), gr = Math.round(240 - m * 198), bl = Math.round(255 - m * 146);
      const shade = 0.35 + 0.65 * ((q.z + w) / (2 * w + 0.001) * 0.5 + 0.5);
      ctx.fillStyle = `rgba(${r},${gr},${bl},${0.22 + 0.4 * Math.max(0, Math.min(1, shade))})`;
      ctx.beginPath(); ctx.moveTo(q.pts[0].x, q.pts[0].y); for (const p of q.pts.slice(1)) ctx.lineTo(p.x, p.y); ctx.closePath(); ctx.fill();
    }
    const folds = (snap.folds || []).slice(-40);
    folds.forEach((f, i) => {
      const u = ((i + 0.5) / Math.max(folds.length, 1)) * Math.PI * 2 + t * 0.15;
      const p = P(u, 0);
      const newest = i === folds.length - 1;
      ctx.fillStyle = newest ? C.yellow : 'rgba(252,238,10,0.75)';
      ctx.beginPath(); ctx.arc(p.x, p.y, newest ? 4 : 2.6, 0, Math.PI * 2); ctx.fill();
      nodes.push({ x: p.x, y: p.y, r: 6, kind: 'fold', ref: f });
    });
    nodes.push({ x: cx + R, y: cy, r: 0, kind: 'mobius' });
  }

  // The double helix as a ring: two strands that wind around each other, memories on one, episodes on the other.
  function drawHelix(cx, cy, M, t) {
    const R = M * 0.215, A = M * 0.028, k = 9, rot = t * 0.05;
    const mems = snap.helix?.memories || [], eps = snap.helix?.episodes || [];
    const strandPt = (th, s) => { const r = R + s * A * Math.sin(k * th + t * 0.8); return { x: cx + r * Math.cos(th + rot), y: cy + r * Math.sin(th + rot), d: Math.cos(k * th + t * 0.8) * s }; };
    for (const s of [1, -1]) {
      ctx.strokeStyle = s > 0 ? 'rgba(0,240,255,0.55)' : 'rgba(255,42,109,0.55)';
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      for (let i = 0; i <= 360; i++) { const p = strandPt((i / 360) * Math.PI * 2, s); i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y); }
      ctx.stroke();
    }
    const memPos = new Map(), epPos = new Map();
    mems.forEach((m, i) => { const th = (i / Math.max(mems.length, 1)) * Math.PI * 2; memPos.set(m.name, strandPt(th, 1)); });
    eps.forEach((e, i) => { const th = (i / Math.max(eps.length, 1)) * Math.PI * 2 + 0.05; epPos.set(e.id, strandPt(th, -1)); });
    // base pairs: the rungs that cross-link the strands
    ctx.lineWidth = 0.8;
    for (const p of snap.helix?.pairs || []) {
      const a = epPos.get(p.ep), b = memPos.get(p.mem);
      if (!a || !b) continue;
      ctx.strokeStyle = `rgba(157,107,255,${Math.min(0.55, 0.12 + p.w * 0.08)})`;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.quadraticCurveTo(cx + (a.x + b.x - 2 * cx) * 0.35, cy + (a.y + b.y - 2 * cy) * 0.35, b.x, b.y); ctx.stroke();
    }
    for (const m of mems) {
      const p = memPos.get(m.name);
      ctx.fillStyle = m.quarantine ? C.red : C.neon; ctx.globalAlpha = 0.55 + 0.45 * (p.d > 0 ? 1 : 0.4);
      ctx.beginPath(); ctx.arc(p.x, p.y, 2 + Math.min(3, (m.links || 0) * 0.5), 0, Math.PI * 2); ctx.fill();
      nodes.push({ x: p.x, y: p.y, r: 6, kind: 'memory', ref: m });
    }
    for (const e of eps) {
      const p = epPos.get(e.id);
      ctx.fillStyle = C.pink; ctx.globalAlpha = 0.55 + 0.45 * (p.d > 0 ? 1 : 0.4);
      ctx.beginPath(); ctx.arc(p.x, p.y, 2.4, 0, Math.PI * 2); ctx.fill();
      nodes.push({ x: p.x, y: p.y, r: 6, kind: 'episode', ref: e });
    }
    ctx.globalAlpha = 1;
  }

  // Tools: the core orbit on a ring, the outer stars on spiral arms (one per constellation).
  function drawTools(cx, cy, M, t, now) {
    const pos = new Map();
    const stars = snap.stars || [];
    const core = stars.filter((s) => s.declared && s.name !== 'galaxy');
    const outer = stars.filter((s) => !s.declared);
    const Rc = M * 0.31, rot = t * 0.02;
    ctx.strokeStyle = 'rgba(0,240,255,0.16)'; ctx.lineWidth = 1; ctx.setLineDash([2, 6]);
    ctx.beginPath(); ctx.arc(cx, cy, Rc, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
    core.forEach((s, i) => {
      const th = (i / Math.max(core.length, 1)) * Math.PI * 2 + rot;
      pos.set(s.name, { x: cx + Rc * Math.cos(th), y: cy + Rc * Math.sin(th), th });
    });
    const groups = new Map();
    for (const s of outer) groups.set(s.constellation, [...(groups.get(s.constellation) || []), s]);
    const arms = [...groups];
    const sx = Math.max(1, Math.min(1.45, (cv.clientWidth / Math.max(1, cv.clientHeight)) * 0.95));
    const R1 = Math.max(M * 0.4, Math.min(M * 0.47, (cv.clientWidth / 2 - 120) / sx, cv.clientHeight / 2 - 28)), R0 = Math.min(M * 0.37, R1 - M * 0.06);
    const at = (r, th) => ({ x: cx + r * sx * Math.cos(th), y: cy + r * Math.sin(th) });
    arms.forEach(([name, list], ai) => {
      const base = (ai / Math.max(arms.length, 1)) * Math.PI * 2 - rot * 0.6;
      ctx.strokeStyle = 'rgba(157,107,255,0.12)'; ctx.lineWidth = 10;
      ctx.beginPath();
      for (let j = 0; j <= 30; j++) { const f = j / 30, p = at(R0 + (R1 - R0) * f, base + f * 0.9); j ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y); }
      ctx.stroke();
      list.forEach((s, j) => {
        const f = list.length > 1 ? j / (list.length - 1) : 0.4;
        const th = base + f * 0.9 + (j % 2 ? 0.04 : -0.04), p = at(R0 + (R1 - R0) * (0.1 + f * 0.85), th);
        pos.set(s.name, { ...p, th });
      });
      const end = { th: base + 1.06 }, ep = at(R1 + 22, end.th);
      ctx.font = '600 11px Bahnschrift, "Segoe UI", sans-serif'; ctx.fillStyle = 'rgba(194,163,255,0.85)';
      ctx.textAlign = Math.cos(end.th) < 0 ? 'right' : 'left';
      ctx.fillText(name.toUpperCase(), ep.x, ep.y);
    });
    for (const s of stars) {
      if (s.name === 'galaxy') continue;
      const p = pos.get(s.name);
      if (!p) continue;
      const fl = flash.get(s.name);
      const hot = fl && now - fl < 900 ? 1 - (now - fl) / 900 : 0;
      const col = s.forged ? C.yellow : s.declared ? C.neon : 'rgba(194,163,255,0.9)';
      const r = 2.2 + Math.min(5, Math.sqrt(s.uses || 0) * 0.9) + hot * 4;
      if (s.declared || hot) { ctx.strokeStyle = `rgba(0,240,255,${0.05 + hot * 0.5})`; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(p.x, p.y); ctx.stroke(); }
      const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r * 3);
      g.addColorStop(0, col); g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(p.x, p.y, r * 3, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = s.fails && s.fails / Math.max(1, s.uses) > 0.4 ? C.red : col;
      ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, Math.PI * 2); ctx.fill();
      if (sel?.kind === 'star' && sel.ref?.name === s.name) { ctx.strokeStyle = C.text; ctx.lineWidth = 1.2; ctx.beginPath(); ctx.arc(p.x, p.y, r + 5, 0, Math.PI * 2); ctx.stroke(); }
      if ((M >= 440 && (s.declared || outer.length <= 30)) || hover?.ref === s || hot || (sel?.ref === s)) {
        ctx.font = '11px "Cascadia Code", Consolas, monospace'; ctx.fillStyle = s.declared ? 'rgba(232,243,255,0.8)' : s.forged ? 'rgba(252,238,10,0.85)' : 'rgba(194,163,255,0.9)';
        ctx.textAlign = Math.cos(p.th) < 0 ? 'right' : 'left'; ctx.textBaseline = 'middle';
        ctx.fillText(s.name, p.x + (Math.cos(p.th) < 0 ? -(r + 5) : r + 5), p.y);
      }
      nodes.push({ x: p.x, y: p.y, r: Math.max(7, r + 3), kind: 'star', ref: s });
    }
    return pos;
  }

  function drawPulses(cx, cy, pos, now) {
    for (let i = pulses.length - 1; i >= 0; i--) {
      const p = pulses[i];
      const f = (now - p.start) / 700;
      const to = pos.get(p.tool);
      if (f >= 1 || !to) { if (to) flash.set(p.tool, now); pulses.splice(i, 1); continue; }
      const x = cx + (to.x - cx) * f, y = cy + (to.y - cy) * f;
      ctx.fillStyle = p.ok ? C.green : C.red;
      ctx.beginPath(); ctx.arc(x, y, 3.2, 0, Math.PI * 2); ctx.fill();
    }
  }

  // ---------- interaction ----------
  const hit = (e) => {
    const r = cv.getBoundingClientRect(); const x = e.clientX - r.left, y = e.clientY - r.top;
    let best = null, bd = Infinity;
    for (const n of nodes) { if (!n.r) continue; const d = Math.hypot(n.x - x, n.y - y); if (d <= n.r && d < bd) { best = n; bd = d; } }
    return { n: best, x, y };
  };
  const label = (n) => n.kind === 'star' ? `${n.ref.name} · ${n.ref.constellation}${n.ref.declared ? ' · core orbit' : ''}${n.ref.uses ? ` · used ${n.ref.uses}x` : ''}`
    : n.kind === 'memory' ? `memory · ${n.ref.name}` : n.kind === 'episode' ? `episode · ${n.ref.prompt}` : n.kind === 'fold' ? `fold · ${n.ref}` : `${snap?.model || 'Local'}: the model`;
  cv.addEventListener('mousemove', (e) => {
    const { n, x, y } = hit(e);
    hover = n;
    cv.style.cursor = n ? 'pointer' : 'default';
    if (!n) { tip.hidden = true; return; }
    tip.hidden = false; tip.textContent = label(n).slice(0, 160);
    tip.style.left = `${Math.min(x + 14, cv.clientWidth - 260)}px`; tip.style.top = `${y + 12}px`;
  });
  cv.addEventListener('mouseleave', () => { hover = null; tip.hidden = true; });
  cv.addEventListener('click', (e) => { const { n } = hit(e); sel = n && n.kind !== 'core' ? { kind: n.kind, ref: n.ref } : null; renderSide(); });

  // ---------- side panel ----------
  const when = (iso) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
  function renderSide() {
    if (!snap) return;
    if (sel?.kind === 'star') return sideStar(sel.ref);
    if (sel?.kind === 'memory') {
      const m = sel.ref, q = m.quarantine;
      side.innerHTML = `<h3>Memory</h3><p class="gx-name">${escH(m.name)}</p><p>${escH(m.description || '')}</p><p class="ho-muted">${escH(m.type || '')} · ${m.links} links</p>
        ${m.confidence != null ? `<p class="ho-muted">Confidence <b>${Math.round(m.confidence * 100)}%</b> · ${escH(m.basis || '')}</p>` : ''}
        ${q ? `<p class="gx-stopped">Quarantined: ${escH((q.reasons || []).join('; '))}</p><p class="ho-muted">No model reads it until an owner releases it. The text and its history are kept.</p>` : ''}
        <div class="gx-actions">${q ? `<button type="button" data-gx="memrelease" data-name="${escH(m.name)}">Release (as ${escH(ownerName(actor()))})</button>` : ''}<button type="button" data-gx="back">Back</button> <button type="button" data-gx="brain">Open in Memory</button></div>`;
      return;
    }
    if (sel?.kind === 'episode') { side.innerHTML = `<h3>Episode</h3><p class="ho-muted">${escH(when(sel.ref.at))} · ${escH(sel.ref.chat || 'a chat')}</p><p>${escH(sel.ref.prompt)}</p><button type="button" data-gx="back">Back</button>`; return; }
    if (sel?.kind === 'fold') { side.innerHTML = `<h3>Folded task</h3><p>${escH(sel.ref)}</p><p class="ho-muted">A finished task, folded back into the start of the next message (the inverted Möbius twist), so the chat never runs out of room.</p><button type="button" data-gx="back">Back</button>`; return; }
    const stars = snap.stars || [];
    const core = stars.filter((s) => s.declared).length, forged = stars.filter((s) => s.forged).length;
    const h = snap.helix?.stats;
    side.innerHTML = `
      <h3>${escH(snap.model)}</h3>
      <div class="gx-stats">
        <div><b>${stars.length}</b><span>tools</span></div><div><b>${core}</b><span>core orbit</span></div><div><b>${forged}</b><span>forged</span></div>
        <div><b>${snap.helix?.memories?.length || 0}</b><span>memories</span></div><div><b>${h?.episodes ?? 0}</b><span>episodes</span></div><div><b>${(snap.folds || []).length}</b><span>folds here</span></div>
      </div>
      <p class="ho-muted">Tools: ${snap.mode === 'flat' ? 'flat (every tool declared)' : 'galaxy (core orbit + the galaxy tool)'} · growth check in ${Math.max(0, (state?.settings?.galaxyGrowEvery || 6) - (snap.sinceGrow || 0))} answers · last grew ${escH(when(snap.lastGrow))}</p>
      <div class="gx-actions"><button type="button" data-gx="grow" title="Ask the model now whether one new tool would make it better">Grow now</button><button type="button" data-gx="matrix">Matrix: Tool galaxy</button></div>
      ${govHtml()}
      ${identityHtml()}
      ${objectivesHtml()}
      ${immuneHtml()}
      ${evalHtml()}
      ${failuresHtml()}
      ${curiosityHtml()}
      ${experimentsHtml()}
      ${notifyHtml()}
      ${syncHtml()}
      ${resourcesHtml()}
      ${snap.patterns?.length ? `<h4>Steps it keeps repeating</h4><ul class="gx-list">${snap.patterns.map((p) => `<li><code>${escH(p.seq)}</code> ×${p.n}</li>`).join('')}</ul>` : ''}
      ${snap.failures?.length ? `<h4>Recent failed calls</h4><ul class="gx-list">${snap.failures.slice(0, 5).map((f) => `<li><code>${escH(f.tool)}</code> ${escH(f.error.slice(0, 90))}</li>`).join('')}</ul>` : ''}
      <h4>How the galaxy changed</h4>
      <ul class="gx-list gx-events">${(snap.events || []).slice(0, 14).map((e) => `<li><span class="ho-muted">${escH(when(e.at))}</span> <b>${escH(e.kind)}</b> <code>${escH(e.tool ?? e.query ?? '')}</code>${e.by ? ` <span class="ho-muted">by ${escH(e.by)}</span>` : ''}${e.why ? `<br><span class="ho-muted">${escH(e.why)}</span>` : ''}</li>`).join('') || '<li class="ho-muted">Nothing yet. Tools move in and out as the model uses them, and new ones appear when it forges them.</li>'}</ul>`;
  }
  function sideStar(s) {
    if (!s) { sel = null; return renderSide(); }
    side.innerHTML = `
      <h3>Tool</h3><p class="gx-name">${escH(s.name)}</p>
      <p class="ho-muted">${escH(s.constellation)} · ${s.declared ? 'core orbit (declared every request)' : 'outer star (reached with galaxy use)'}${s.pinned ? ` · pinned by ${escH(s.pinned)}` : ''}</p>
      <div class="gx-stats"><div><b>${s.uses}</b><span>calls</span></div><div><b>${s.fails}</b><span>failed</span></div><div><b>${s.gravity}</b><span>gravity</span></div></div>
      <p>${escH(s.description)}</p>
      ${s.params.length ? `<p class="ho-muted">Arguments: <code>${escH(s.params.join(', '))}</code></p>` : ''}
      ${s.forged ? `<p class="ho-muted"><b>${s.forged.trust === 'host' ? 'Runs with full rights (an owner allowed it)' : 'Runs in the sandbox: no admin rights, no access to Duet private data'}</b></p>` : ''}
      ${s.forged ? `<p class="ho-muted">Forged by ${escH(s.forged.by)} · v${s.forged.version} · ${escH(s.forged.language)} · ${escH(when(s.forged.created))}${s.forged.why ? `<br>${escH(s.forged.why)}` : ''}</p><p class="ho-muted"><code>${escH(s.forged.file)}</code></p>` : ''}
      <p class="ho-muted">Last used ${escH(when(s.last))}${s.ms ? ` · about ${s.ms < 1000 ? `${s.ms} ms` : `${(s.ms / 1000).toFixed(1)} s`}` : ''}</p>
      <div class="gx-actions">
        ${s.base ? '' : s.pinned ? '<button type="button" data-gx="unpin">Release to outer galaxy</button>' : '<button type="button" data-gx="pin">Pull into core orbit</button>'}
        ${s.forged ? (s.forged.trust === 'host' ? '<button type="button" data-gx="sandbox">Back to the sandbox</button>' : '<button type="button" data-gx="host" title="Owner decision: it then runs with your full rights">Allow full rights</button>') : ''}
        ${s.forged ? '<button type="button" class="danger" data-gx="retire">Retire</button>' : ''}
        <button type="button" data-gx="back">Back</button>
      </div>`;
  }
  side.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-gx]');
    if (!b) return;
    const a = b.dataset.gx;
    try {
      if (a === 'back') { sel = null; renderSide(); return; }
      if (a === 'matrix') { close(); window.openMatrixAt?.('Tool galaxy'); return; }
      if (a === 'brain') { close(); document.getElementById('openBrain')?.click(); return; }
      if (a === 'pin' || a === 'unpin') { await api.galaxy.pin(sel.ref.name, a === 'pin'); await load(); return; }
      if (a === 'retire') { if (!confirm(`Retire ${sel.ref.name}? It moves to brain\\galaxy\\retired.`)) return; await api.galaxy.retire(sel.ref.name); sel = null; await load(); return; }
      if (a === 'host' || a === 'sandbox') {
        if (a === 'host' && !confirm(`Let ${sel.ref.name} run with full rights (admin, all your files)? Only do this after checking its code.`)) return;
        await api.galaxy.trust(sel.ref.name, a, actor()); await load(); return;
      }
      if (a === 'estop') { const why = prompt('Emergency stop: every tool call is refused, running answers and jobs stop. Reason (optional):', ''); if (why === null) return; await api.governance.stop(actor(), why); await load(); return; }
      if (a === 'resume') { await api.governance.resume(actor()); await load(); return; }
      if (a === 'external') { await api.governance.external(actor(), !gov.external); await load(); return; }
      if (a === 'revoke') { await api.governance.revoke(actor(), b.dataset.id); await load(); return; }
      if (a === 'dismiss') { await api.governance.dismiss(actor(), b.dataset.id); await load(); return; }
      if (a === 'grant') {
        const p = b.dataset.id ? gov.pending.find((x) => x.id === b.dataset.id) : null;
        const cats = prompt('Risk categories this grant covers (comma-separated): privileged, destructive, external, credential, permission, install, probe, outside', p ? p.cats.join(', ') : 'privileged');
        if (cats === null) return;
        const match = prompt('Only commands or paths matching this pattern (a regular expression; empty = any). Example: ^(adb|fastboot)\\b', '');
        if (match === null) return;
        const dir = prompt('Only inside this folder (empty = anywhere):', '');
        if (dir === null) return;
        const days = prompt('For how many days (empty = until revoked):', '30');
        if (days === null) return;
        const until = Number(days) > 0 ? new Date(Date.now() + Number(days) * 864e5).toISOString() : null;
        await api.governance.grant(actor(), { cats: cats.split(/[\s,]+/).filter(Boolean), match: match || null, dir: dir || null, until });
        if (p) await api.governance.dismiss(actor(), p.id);
        await load(); return;
      }
      if (a === 'hold') { await api.governance.hold(actor(), b.dataset.kind, ''); await load(); return; }
      if (a === 'release') { const done = await api.governance.release(actor(), b.dataset.kind); if (!done && typeof toast === 'function') toast('Your agreement is recorded; the owner who placed the hold lifts it.'); await load(); return; }
      if (a === 'memrelease') {
        const n = b.dataset.name;
        if (!confirm(`Release ${n} from quarantine? Every model can read it again.`)) return;
        await api.immune.release(n, actor()); if (sel?.kind === 'memory') sel = null; await load(); return;
      }
      if (a === 'obj') {
        if (b.dataset.act === 'cancel' && !confirm('Cancel this objective? It cannot be resumed.')) return;
        await api.objectives.act(actor(), b.dataset.id, b.dataset.act); await load(); return;
      }
      if (a === 'objnew') {
        const title = prompt('Objective (what should it achieve?):', ''); if (!title) return;
        const success = prompt('Done when (how will it know it succeeded?):', '') || '';
        const ms = prompt('Milestones, separated by ; (optional):', '') || '';
        await api.objectives.create(actor(), { title, success, milestones: ms.split(';').map((x) => x.trim()).filter(Boolean) }); await load(); return;
      }
      if (a === 'evrun') {
        evBusy = true; renderSide();
        try { const r = await api.evaluator.run(actor(), { n: 30 }); if (typeof toast === 'function') toast(`Evaluator: ${r.passed}/${r.n} at level ${r.level}.`); }
        finally { evBusy = false; await load(); }
        return;
      }
      if (a === 'cogrun') {
        evBusy = true; renderSide();
        try { const m = await api.evaluator.cognitionMeasure(actor()); if (typeof toast === 'function') toast(`Möbius cycle: ${m.verdict}. ${m.advice}`); }
        finally { evBusy = false; await load(); }
        return;
      }
      if (a === 'evstop') { await api.evaluator.stop(); return; }
      if (a === 'idack' || a === 'iddecline') { await api.identity.act(actor(), a === 'idack' ? 'acknowledge' : 'decline', 'declined by an owner'); if (typeof toast === 'function') toast(a === 'idack' ? 'Name acknowledged.' : 'Declined; it will choose again later.'); await load(); return; }
      if (a === 'ntdigest') { await api.notifications.digest(); await load(); return; }
      if (a === 'sypair') { pairCode = await api.sync.pair(actor()); renderSide(); return; }
      if (a === 'sydone') { pairCode = null; await load(); return; }
      if (a === 'syjoin') { const code = side.querySelector('#gxSyncCode')?.value || ''; const r = await api.sync.join(actor(), code); if (typeof toast === 'function') toast(`Paired (key ${r.fingerprint}).`); await load(); return; }
      if (a === 'syunpair') { await api.sync.unpair(actor()); await load(); return; }
      if (a === 'syexport') { const r = await api.sync.exportBundle(actor()); if (r && typeof toast === 'function') toast(`Saved ${r.items} change(s) for the other computer.`); await load(); return; }
      if (a === 'syimport') { const r = await api.sync.importBundle(actor()); if (r && typeof toast === 'function') toast(r.duplicate ? 'That bundle was already imported.' : `Applied ${r.applied} change(s)${r.conflicts ? `, ${r.conflicts} to choose` : ''}.`); await load(); return; }
      if (a === 'syres') { await api.sync.resolve(actor(), b.dataset.id, b.dataset.take); await load(); return; }
      if (a === 'cuinv' || a === 'cudis') { await api.curiosity.act(actor(), b.dataset.id, a === 'cuinv' ? 'investigate' : 'dismiss', 'dismissed by an owner'); if (typeof toast === 'function') toast(a === 'cuinv' ? 'Now an objective.' : 'Dismissed.'); await load(); return; }
      if (a === 'expact') { await api.experiments.act(actor(), b.dataset.id, b.dataset.act, b.dataset.act === 'evaluate' ? true : b.dataset.arg); await load(); return; }
      if (a === 'memscan') { const r = await api.immune.pass(); if (typeof toast === 'function') toast(`Scanned ${r.scanned} memories.`); await load(); return; }
      if (a === 'verify') { auditCheck = await api.governance.verify(); renderSide(); return; }
      if (a === 'setpin') { pinMode = { kind: 'set', owner: actor() }; renderSide(); setTimeout(() => side.querySelector('#gxPin')?.focus(), 0); return; }
      if (a === 'pincancel') { pinMode = null; renderSide(); return; }
      if (a === 'lock') { await api.auth.lock(); await load(); return; }
      if (a === 'pinok') {
        const pin = side.querySelector('#gxPin')?.value || '', cur = side.querySelector('#gxPinCur')?.value;
        const m = pinMode; if (!m) return;
        if (m.kind === 'unlock') {
          const r = await api.auth.unlock(m.owner, pin);
          if (!r.ok) { if (typeof toast === 'function') toast(`Not signed in: ${r.reason}.`); return; }
          localStorage.setItem('duetActor', m.owner);
        } else { await api.auth.setPin(m.owner, pin, cur ?? null); if (typeof toast === 'function') toast('PIN saved. Sign-in is now required to act as an owner.'); }
        pinMode = null; await load(); return;
      }
      if (a === 'rename') { const o = gov.owners.find((x) => x.id === b.dataset.id); const n = prompt('Name for this owner:', o?.name || ''); if (n) { await api.governance.renameOwner(actor(), b.dataset.id, n); await load(); } return; }
      if (a === 'grow') {
        b.disabled = true; b.textContent = 'Growing…';
        const r = await api.galaxy.growNow();
        if (typeof toast === 'function') toast(r.forged ? `Your model forged a new tool: ${r.forged}.` : `No new tool: ${r.note}.`);
        await load();
      }
    } catch (err) { if (typeof toast === 'function') toast(String(err.message || err)); else alert(err.message || err); }
  });

  side.addEventListener('change', async (e) => {
    if (e.target.id === 'gxMode') {
      try { await api.governance.mode(actor(), e.target.value); await load(); }
      catch (err) { if (typeof toast === 'function') toast(String(err.message || err)); else alert(err.message || err); await load(); }
      return;
    }
    if (e.target.id !== 'gxActor') return;
    if (au?.required && e.target.value !== au.signedIn) { pinMode = { kind: 'unlock', owner: e.target.value }; renderSide(); setTimeout(() => side.querySelector('#gxPin')?.focus(), 0); return; }
    localStorage.setItem('duetActor', e.target.value); renderSide();
  });

  const MODES = [['chat', 'Chat'], ['assisted', 'Assisted'], ['agent', 'Agent'], ['autonomous', 'Autonomous'], ['development', 'Development']];
  const MODE_HELP = {
    chat: 'Conversation only: no tools except reading memory.',
    assisted: 'Reads freely; every change, command or network call asks first.',
    agent: 'Works inside the project folders; risky or outside actions ask; Duet starts no work by itself.',
    autonomous: 'As Agent, and objectives and self-evolution continue while you are away; risky steps then wait for an owner.',
    development: 'As Autonomous, plus changing Duet itself and writing outside the project folders.',
  };
  const KIND_LABEL = { exec: 'Commands', write: 'File writes', network: 'Network', self: 'Self-update', forge: 'Forging', agents: 'Agents' };
  const ownerName = (id) => gov?.owners.find((o) => o.id === id)?.name || id;
  function objectivesHtml() {
    if (!objs) return '';
    const live = objs.filter((o) => !['done', 'cancelled'].includes(o.state)).sort((a, b) => b.priority - a.priority);
    const finished = objs.filter((o) => ['done', 'cancelled'].includes(o.state)).slice(-4).reverse();
    const btn = (o, act, label, cls = '') => `<button type="button" class="ghost-link ${cls}" data-gx="obj" data-act="${act}" data-id="${escH(o.id)}">${label}</button>`;
    const acts = (o) => [
      o.state === 'proposed' && btn(o, 'approve', 'approve'),
      o.state === 'queued' && btn(o, 'run', 'run now'),
      ['queued', 'running'].includes(o.state) && btn(o, 'pause', 'pause'),
      o.state === 'paused' && btn(o, 'resume', 'resume'),
      ['blocked', 'failed'].includes(o.state) && btn(o, 'retry', 'retry'),
      o.state === 'blocked' && /budget/.test(o.blockedWhy || '') && btn(o, 'more', 'more budget'),
      btn(o, 'cancel', 'cancel'),
    ].filter(Boolean).join(' ');
    const row = (o) => `<li><b>${escH(o.title)}</b> <span class="ho-muted">[${escH(o.state)}] p${o.priority} · ${o.milestones.filter((m) => m.done).length}/${o.milestones.length} milestones · ${o.sessions} sessions${o.by && !/^creator/.test(o.by) ? ` · by ${escH(o.by)}` : ''}</span>${o.blockedWhy ? `<br><span class="ho-muted">${escH(o.blockedWhy)}</span>` : ''}${o.checkpoints?.length ? `<br><span class="ho-muted">last: ${escH(o.checkpoints.at(-1).note.slice(0, 140))}</span>` : ''}<br>${acts(o)}</li>`;
    return `<h4>Objectives</h4>
      <p class="ho-muted">Goals that survive restarts. They get a working session while the model is on and Duet is idle; checkpoints and side effects are kept, so nothing is lost or done twice. <button type="button" class="ghost-link" data-gx="objnew">New objective</button></p>
      ${live.length ? `<ul class="gx-list">${live.map(row).join('')}</ul>` : '<p class="ho-muted">None open.</p>'}
      ${finished.length ? `<p class="ho-muted">Finished: ${finished.map((o) => `${escH(o.title)} (${o.state})`).join(' · ')}</p>` : ''}`;
  }
  function evalHtml() {
    if (!evst) return '';
    const h = evst.history || [];
    const pct = (x) => `${Math.round(x * 100)}%`;
    return `<h4>Independent evaluator</h4>
      <p class="ho-muted">Fresh tests every run (math, logic, sorting, letters, code with hidden tests, finding facts in long context, picking the right tool, planning in order), scored by code, never by a model. The model cannot read them. Next level ${evst.nextLevel}. History ${evst.verify?.ok ? '<b class="gx-ok">intact</b>' : '<b class="gx-bad">broken</b>'}.</p>
      <div class="gx-actions">${evBusy || evst.running ? '<button type="button" data-gx="evstop">Stop evaluation</button>' : '<button type="button" data-gx="evrun" title="Uses the local model; it must already be on">Run 30 tests</button><button type="button" data-gx="cogrun" title="Same fresh tests answered directly and with the inverted Möbius cycle; shows the score and the cost of each">Compare Möbius cycle vs direct</button>'}</div>
      ${cogLast ? `<p class="ho-muted">Möbius cycle (${escH(when(cogLast.at))}): <b>${escH(cogLast.verdict)}</b>, ${escH(cogLast.why)}. Cost per item: ${cogLast.cost.callsPerItem.direct} vs ${cogLast.cost.callsPerItem.cycle} calls. ${escH(cogLast.advice)} Cycle is ${escH(String(state?.settings?.cognitionCycle === true ? 'on' : state?.settings?.cognitionCycle || 'off'))} (Matrix → Evolution).</p>` : ''}
      ${h.length ? `<ul class="gx-list">${h.slice(0, 6).map((r) => `<li><span class="ho-muted">${escH(when(r.at))}</span> level ${r.level}: <b>${pct(r.rate)}</b> (${r.passed}/${r.n}, 95% ${pct(r.ci[0])}–${pct(r.ci[1])}) <span class="ho-muted">${Object.entries(r.byFamily || {}).map(([f, x]) => `${f} ${x.passed}/${x.n}`).join(' · ')}</span></li>`).join('')}</ul>` : '<p class="ho-muted">No runs yet.</p>'}`;
  }
  function resourcesHtml() {
    if (!rs) return '';
    const pct = (x) => `${Math.round((x || 0) * 100)}%`;
    const s = rs.sample || {};
    const w = rs.workers;
    return `<h4>Resources and workers</h4>
      <p class="ho-muted">${rs.active ? 'You are using Duet' : 'Idle'}: background work ran ${pct(rs.duty)} of the last 10 minutes (budget ${pct(rs.target)}).${rs.running.length ? ` Running: ${escH(rs.running.join(', '))}.` : ''} ${Number.isFinite(s.freeRamGB) ? `RAM ${s.freeRamGB.toFixed(1)} of ${s.totalRamGB.toFixed(0)} GB free · CPU ${pct(s.cpu)}` : ''}${Number.isFinite(s.gpuTempC) ? ` · GPU ${Math.round(s.gpuTempC)} °C` : ''}${rs.lastAdmit && !rs.lastAdmit.ok ? `<br>Last background job held back: ${escH(rs.lastAdmit.reason)}.` : ''}</p>
      <p class="ho-muted">Sub-agents: ${w.running.length} running, ${w.queued} waiting (Matrix → Resources sets the limits).${Object.keys(w.stats).length ? ` By role: ${Object.entries(w.stats).slice(0, 5).map(([r, x]) => `${escH(r.slice(0, 30))} ${x.ok}/${x.n}`).join(' · ')}.` : ''}</p>
      ${rs.strategies.length ? `<p class="ho-muted">What has worked:</p><ul class="gx-list">${rs.strategies.map((x) => `<li>${escH(x.slice(0, 220))}</li>`).join('')}</ul>` : ''}`;
  }
  function identityHtml() {
    if (!idst) return '';
    const nm = idst.name, m = idst.maturity || {};
    const tr = idst.traits || {};
    const lvl = (k) => (tr[k] ? `${Math.round(tr[k].value * 100)}%${tr[k].consistency != null ? ` (steady ${Math.round(tr[k].consistency * 100)}%)` : ''}` : '–');
    return `<h4>Identity</h4>
      <p class="ho-muted">Measured from its own replies, kept outside any model, so it survives restarts and engine changes. ${nm?.status === 'acknowledged' ? `Name: <b>${escH(nm.name)}</b>${nm.reason ? ` (“${escH(nm.reason.slice(0, 140))}”)` : ''}.` : nm?.status === 'proposed' ? '' : 'No name yet; it chooses one itself and explains why.'} Maturity: ${m.mature ? '<b class="gx-ok">mature</b>' : escH(m.why || '')}${idst.engines?.length ? ` · engines: ${idst.engines.length}` : ''}.</p>
      ${nm?.status === 'proposed' ? `<p>It proposes the name <b>${escH(nm.name)}</b>: “${escH(nm.reason)}”<br><button type="button" class="ghost-link" data-gx="idack">Acknowledge</button> <button type="button" class="ghost-link" data-gx="iddecline">Decline</button></p>` : ''}
      <p class="ho-muted">Says when unsure ${lvl('uncertainty')} · disagrees ${lvl('disagreement')} · asks ${lvl('questions')} · humour ${lvl('humor')}${idst.stances?.disagreed ? ` · disagreed with an owner ${idst.stances.disagreed}×` : ''}${idst.stances?.['corrected-self'] ? ` · corrected itself ${idst.stances['corrected-self']}×` : ''}${idst.interests?.length ? `<br>Works on most: ${escH(idst.interests.slice(0, 5).map((x) => x.topic).join(', '))}` : ''}</p>`;
  }
  function notifyHtml() {
    if (!nt) return '';
    return `<h4>Notifications</h4>
      <p class="ho-muted">Background news shows right away only if it matters enough (Matrix → Notifications); the rest waits for a digest.${nt.quiet ? ' Quiet hours now.' : ''} ${nt.pending ? `${nt.pending} waiting. <button type="button" class="ghost-link" data-gx="ntdigest">Show digest now</button>` : 'Nothing waiting.'}</p>
      ${nt.recent?.length ? `<ul class="gx-list">${nt.recent.slice(0, 6).map((x) => `<li><span class="ho-muted">${escH(when(new Date(x.at).toISOString()))} · ${escH(x.decision)}</span> ${escH(x.title)}</li>`).join('')}</ul>` : ''}`;
  }
  function syncHtml() {
    if (!sy) return '';
    return `<h4>Sync with the other creator's computer</h4>
      <p class="ho-muted">Shared memories travel as an encrypted file (USB stick, shared folder): no server, no network. Private memories never leave. If both computers changed the same memory, this one keeps its version and the other waits for you to choose.</p>
      ${pairCode ? `<p>Type this code on the other computer (Galaxy → Sync → Join), then close this: <b><code>${escH(pairCode)}</code></b> <button type="button" class="ghost-link" data-gx="sydone">Done</button></p>` : ''}
      ${sy.paired ? `<p class="ho-muted">Paired (key ${escH(sy.fingerprint || '')}).${sy.log?.length ? ` Last: ${escH(sy.log[0].kind)} ${sy.log[0].n} item(s) ${escH(when(new Date(sy.log[0].at).toISOString()))}.` : ''}</p>
        <div class="gx-actions"><button type="button" data-gx="syexport">Save a bundle</button><button type="button" data-gx="syimport">Open a bundle</button><button type="button" data-gx="syunpair">Unpair</button></div>`
      : `<div class="gx-actions"><button type="button" data-gx="sypair">Pair: make a code</button><input type="text" id="gxSyncCode" autocomplete="off" spellcheck="false" placeholder="or type the other computer's code"><button type="button" data-gx="syjoin">Join</button></div>`}
      ${syc?.length ? `<p class="ho-muted">Both computers changed these; choose a version:</p><ul class="gx-list">${syc.map((c) => `<li><code>${escH(c.key)}</code> here: ${escH(c.local.slice(0, 80))} · other: ${escH(c.remote.slice(0, 80))}<br><button type="button" class="ghost-link" data-gx="syres" data-id="${escH(c.id)}" data-take="local">keep this one</button> <button type="button" class="ghost-link" data-gx="syres" data-id="${escH(c.id)}" data-take="remote">take the other</button></li>`).join('')}</ul>` : ''}`;
  }
  function curiosityHtml() {
    if (!cu) return '';
    const mode = state?.settings?.curiosityAuto || 'propose';
    return `<h4>Curiosity</h4>
      <p class="ho-muted">Gaps found in its own records (failures without a lesson, contradicting memories, stale facts, wrong predictions, tools it looked for and lacked, failing strategies, unreliable tools, failed objectives), ranked by usefulness, novelty, feasibility, cost and what you asked for. ${mode === 'propose' ? 'It turns the best one into an objective at most once a day.' : 'Proposals are off (Matrix → Evolution).'} ${cu.investigating} being investigated · ${cu.dismissed} dismissed.${Object.keys(cu.errors || {}).length ? ` Sources unavailable: ${escH(Object.keys(cu.errors).join(', '))}.` : ''}</p>
      ${cu.top?.length ? `<ul class="gx-list">${cu.top.map((c) => `<li><b>${escH(c.title)}</b> <span class="ho-muted">score ${c.score}${c.priority ? ' · matches your goals' : ''}<br>${escH(c.why.slice(0, 160))}</span><br><button type="button" class="ghost-link" data-gx="cuinv" data-id="${escH(c.key)}">investigate</button> <button type="button" class="ghost-link" data-gx="cudis" data-id="${escH(c.key)}">dismiss</button></li>`).join('')}</ul>` : '<p class="ho-muted">No open gaps right now.</p>'}`;
  }
  function experimentsHtml() {
    if (!exps) return '';
    const open = exps.filter((e) => e.state === 'open'), done = exps.filter((e) => e.state !== 'open');
    const chk = (e) => ['security', 'integrity', 'critical'].map((k) => `${k} ${e.checks[k] ? (e.checks[k].pass ? '✓' : '✗') : '–'}`).join(' · ');
    const row = (e) => `<li><b>${escH(e.problem.slice(0, 90))}</b> <span class="ho-muted">[${escH(e.stage)}]${e.flag ? ` flag ${escH(e.flag)}` : ''} · ${e.stats.ok}/${e.stats.n} measured · ${chk(e)} · evaluation ${e.evaluation ? (e.evaluation.pass ? '✓' : '✗') : '–'}${e.preauthorized ? ' · preauthorized' : ''}${e.gate ? `<br>${e.gate.ok ? `ready for ${escH(e.gate.to)}` : `next (${escH(e.gate.to)}): ${escH(e.gate.why)}`}` : ''}</span><br>` +
      `${e.gate?.to === 'stable' && !e.backup?.verified ? `<button type="button" class="ghost-link" data-gx="expact" data-id="${escH(e.id)}" data-act="backup" title="Back up Duet's data now and check every file">verified backup</button> ` : ''}${e.gate ? `<button type="button" class="ghost-link" data-gx="expact" data-id="${escH(e.id)}" data-act="promote" data-arg="${escH(e.gate.to)}">promote to ${escH(e.gate.to)}</button> ` : ''}${!e.preauthorized ? `<button type="button" class="ghost-link" data-gx="expact" data-id="${escH(e.id)}" data-act="preauthorize">preauthorize</button> ` : ''}<button type="button" class="ghost-link" data-gx="expact" data-id="${escH(e.id)}" data-act="evaluate">mark evaluated</button> ${e.stage !== 'experimental' ? `<button type="button" class="ghost-link" data-gx="expact" data-id="${escH(e.id)}" data-act="rollback">roll back</button> ` : ''}<button type="button" class="ghost-link" data-gx="expact" data-id="${escH(e.id)}" data-act="conclude" data-arg="negative">conclude</button></li>`;
    return `<h4>Experiments</h4>
      <p class="ho-muted">Each change is an experiment with a hypothesis and measured runs. Promotion (experimental → beta → stable) needs ${escH(String(state?.settings?.experimentThreshold ?? 97))}% success over 30+ runs measured in the sandbox, the security, integrity and critical checks, an independent evaluation and, unless you preauthorized it, an owner. Stable also needs a verified backup. Release channel: ${escH(state?.settings?.releaseChannel || 'stable')}.</p>
      ${open.length ? `<ul class="gx-list">${open.map(row).join('')}</ul>` : '<p class="ho-muted">None open.</p>'}
      ${done.length ? `<p class="ho-muted">Concluded: ${done.slice(0, 6).map((e) => `${escH(e.problem.slice(0, 50))} (${escH(e.outcome)})`).join(' · ')}</p>` : ''}`;
  }
  function failuresHtml() {
    if (!fx) return '';
    const a = fx.world.accuracy || {};
    return `${fx.health?.length ? `<h4>Running degraded</h4><p class="ho-muted">These parts of Duet could not start; everything else works without them${fx.health.some((h) => h.name === 'governance') ? ', except that every model tool is switched off while governance is down' : ''}:</p><ul class="gx-list">${fx.health.map((h) => `<li><code>${escH(h.name)}</code> ${escH(h.error)}</li>`).join('')}</ul>` : ''}<h4>Failure lessons and world model</h4>
      <p class="ho-muted">${fx.total ? `${fx.total} failures recorded, ${fx.openCount ? `${fx.openCount} without a known cause` : "all with a known cause"}.` : "No failures recorded yet."} The same failing call is not repeated unchanged; recurring failures become memory notes. World model: ${fx.world.subjects} subjects, ${fx.world.stale} stale facts, predictions ${a.n ? `${a.hits}/${a.n} came true` : 'not scored yet'}.</p>
      ${fx.patterns.length ? `<ul class="gx-list">${fx.patterns.map((p) => `<li><code>${escH(p.name)}</code> ${escH(p.category)} ×${p.count}${p.lessons.length ? ` <span class="ho-muted">lesson: ${escH(p.lessons.at(-1).slice(0, 100))}</span>` : ' <span class="ho-muted">no lesson yet</span>'}</li>`).join('')}</ul>` : ''}`;
  }
  function immuneHtml() {
    const im = snap.immune;
    if (!im) return '';
    const q = im.quarantine || [], c = im.contradictions || [];
    return `<h4>Memory immune system</h4>
      <p class="ho-muted">Last scan ${escH(when(im.at))} · ${im.scanned} memories · ${q.length} quarantined · ${c.length} possible contradictions <button type="button" class="ghost-link" data-gx="memscan">Scan now</button></p>
      ${q.length ? `<ul class="gx-list">${q.map((x) => `<li><code>${escH(x.name)}</code> ${escH((x.reasons || []).join('; ').slice(0, 120))} <button type="button" class="ghost-link" data-gx="memrelease" data-name="${escH(x.name)}">release</button></li>`).join('')}</ul>` : ''}
      ${c.length ? `<p class="ho-muted">These pairs give one thing two values. Fix the wrong one in Memory:</p><ul class="gx-list">${c.map((x) => `<li><code>${escH(x.a)}</code> says ${escH(x.term)} ${escH(x.valueA)}, <code>${escH(x.b)}</code> says ${escH(x.valueB)}</li>`).join('')}</ul>` : ''}`;
  }
  function authHtml(me) {
    if (!au) return '';
    const has = (id) => au.owners?.some((o) => o.id === id && o.pin);
    if (pinMode) {
      const who = escH(ownerName(pinMode.owner));
      return `<div class="gx-actions"><input type="password" id="gxPin" autocomplete="off" placeholder="${pinMode.kind === 'unlock' ? `PIN for ${who}` : `New PIN for ${who} (4+ characters)`}">${pinMode.kind === 'set' && has(pinMode.owner) ? '<input type="password" id="gxPinCur" autocomplete="off" placeholder="Current PIN">' : ''}<button type="button" data-gx="pinok">${pinMode.kind === 'unlock' ? 'Sign in' : 'Save PIN'}</button><button type="button" data-gx="pincancel">Cancel</button></div>`;
    }
    const state = au.required
      ? (au.signedIn ? `Signed in as <b>${escH(ownerName(au.signedIn))}</b>. <button type="button" class="ghost-link" data-gx="lock">Sign out</button>` : 'Sign-in is on and nobody is signed in: owner actions and private memory wait until someone signs in (the emergency stop always works).')
      : 'No PINs yet: anyone at this PC can act as either owner. Set a PIN to require sign-in.';
    const canSet = !au.required || au.signedIn === me;
    return `<p class="ho-muted">${state}${canSet ? ` <button type="button" class="ghost-link" data-gx="setpin">${has(me) ? 'Change' : 'Set'} PIN for ${escH(ownerName(me))}</button>` : ''}</p>`;
  }
  function govHtml() {
    if (!gov) return '';
    const me = actor();
    const st = gov.stopped;
    const holds = ['exec', 'write', 'network', 'forge', 'self', 'agents'].map((k) => {
      const h = gov.holds?.[k]?.[0];
      return h ? `<button type="button" class="gx-hold on" data-gx="release" data-kind="${k}" title="On hold by ${escH(ownerName(h.by))}. Click to release.">${KIND_LABEL[k]}: held</button>`
        : `<button type="button" class="gx-hold" data-gx="hold" data-kind="${k}" title="Pause this kind of action until you release it">${KIND_LABEL[k]}</button>`;
    }).join('');
    const check = auditCheck ? (auditCheck.ok ? '<b class="gx-ok">intact</b>' : `<b class="gx-bad">broken: ${escH(auditCheck.brokenAt?.why || '')}</b>`) : '';
    return `<h4>Governance</h4>
      <p class="ho-muted">Owners are equal. Acting as <select id="gxActor">${gov.owners.map((o) => `<option value="${escH(o.id)}" ${o.id === me ? 'selected' : ''}>${escH(o.name)}</option>`).join('')}</select>
        <button type="button" class="ghost-link" data-gx="rename" data-id="${escH(me)}">rename</button></p>
      ${authHtml(me)}
      ${st ? `<p class="gx-stopped">Stopped by ${escH(ownerName(st.by))}${st.reason ? `: ${escH(st.reason)}` : ''}</p><div class="gx-actions"><button type="button" data-gx="resume">Resume</button></div>`
        : '<div class="gx-actions"><button type="button" class="danger gx-estop" data-gx="estop" title="Refuse every tool call, stop running answers and jobs">Emergency stop</button></div>'}
      <p class="ho-muted">Autonomy mode: <select id="gxMode">${MODES.map(([k, label]) => `<option value="${k}" ${gov.mode === k ? 'selected' : ''}>${label}</option>`).join('')}</select>${gov.modeSet ? '' : ' <i>(from the old tool switch until an owner picks one)</i>'}</p>
      <p class="ho-muted">${escH(MODE_HELP[gov.mode] || '')} Risky actions (flashing, admin changes, recursive deletes, pushing or sending, credentials, permissions, system installs) always need an owner: a yes in the chat, or a grant.</p>
      <p class="ho-muted">Cloud models (Claude, Gemini, ChatGPT, Grok): <b>${gov.external ? 'allowed' : 'off'}</b> <button type="button" class="ghost-link" data-gx="external">${gov.external ? 'Switch off' : 'Allow'}</button>${gov.external ? '' : ' · everything runs on the local models; nothing is sent to a cloud model.'}</p>
      <p class="ho-muted">Grants: ${(gov.grants || []).length ? '' : 'none. '}<button type="button" class="ghost-link" data-gx="grant">Add a grant</button></p>
      ${(gov.grants || []).length ? `<ul class="gx-list">${gov.grants.map((g) => `<li>${escH(g.cats.join(', ') || g.tool)}${g.match ? ` matching <code>${escH(g.match)}</code>` : ''}${g.dir ? ` in <code>${escH(g.dir)}</code>` : ''}${g.until ? ` until ${escH(g.until.slice(0, 10))}` : ''} · by ${escH(ownerName(g.by))} <button type="button" class="ghost-link" data-gx="revoke" data-id="${escH(g.id)}">revoke</button></li>`).join('')}</ul>` : ''}
      ${(gov.pending || []).length ? `<p class="ho-muted">Waiting for an owner (refused while nobody was here):</p><ul class="gx-list">${gov.pending.map((p) => `<li><code>${escH(p.tool)}</code> ${escH(p.brief)} · ${escH(p.reason)}${p.count > 1 ? ` (×${p.count})` : ''} <button type="button" class="ghost-link" data-gx="grant" data-id="${escH(p.id)}">grant like this</button> <button type="button" class="ghost-link" data-gx="dismiss" data-id="${escH(p.id)}">dismiss</button></li>`).join('')}</ul>` : ''}
      <p class="ho-muted">Hold a kind of action:</p><div class="gx-holds">${holds}</div>
      <p class="ho-muted">Audit log: ${gov.audit.entries} entries, hash-chained. <button type="button" class="ghost-link" data-gx="verify">Verify</button> ${check}</p>
      <p class="ho-muted">Forged tools: ${gov.sandbox ? 'sandboxed (Low integrity, no admin, Duet private data unreadable)' : 'sandbox not available on this system'}.</p>`;
  }

  // App-wide banner while an emergency stop is on.
  const banner = document.createElement('div');
  banner.className = 'gov-banner';
  banner.hidden = true;
  document.body.appendChild(banner);
  async function syncBanner() {
    try {
      const g = await api.governance.status();
      gov = g;
      banner.hidden = !g.stopped;
      if (g.stopped) banner.innerHTML = `Emergency stop: the model's tools are off (${escH(ownerName(g.stopped.by))}${g.stopped.reason ? `: ${escH(g.stopped.reason)}` : ''}). <button type="button">Open Galaxy</button>`;
    } catch { banner.hidden = true; }
  }
  banner.addEventListener('click', (e) => { if (e.target.closest('button')) open(); });
  syncBanner();

  api.onTurnEvent((ev) => {
    if (ev.type === 'objectives-changed' && dlg.open) load();
    if (ev.type === 'governance-changed') { syncBanner(); if (dlg.open) load(); }
    if (ev.type === 'galaxy-pulse') { if (dlg.open && !RM.matches) pulses.push({ tool: ev.tool, ok: ev.ok, start: performance.now() }); else if (dlg.open) flash.set(ev.tool, performance.now()); }
    if (ev.type === 'galaxy-changed') {
      if (dlg.open) load();
      if (ev.event?.kind === 'forged' && ev.event.by !== 'you' && typeof toast === 'function') toast(`Your model forged a new tool: ${ev.event.tool}.`, open);
    }
    if ((ev.type === 'turn-done' || ev.type === 'brain-changed') && dlg.open) load();
  });
})();
