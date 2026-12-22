import { nextFrame, cancelFrame } from './lib.js';
/* The memory core drawn from its real graph (GET /api/memory/graph), in the owner's two forms:
   MOBIUS — two strands on a twisted, inverted Moebius band: CONTINUITY (memories, chats, the owner) and EVOLUTION
   (agents, tasks, tools, skills). One trip round the band swaps the strands: knowledge becomes action and action
   becomes knowledge. Every link (informed, ran, used, learned, consolidated, supersedes) is a rung between them.
   GALAXY — the owner nucleus in the middle, memories on the spiral arms they settled into, the agents, tasks and
   tools that used them in the halo. Hover names a node; clicking a memory opens why the core remembers it. */
const REL = { informed: '#46e8ff', used: '#8b6cff', learned: '#ff2e9a', ran: '#4dffb0', wrote: '#ff2e9a', consolidated: '#ffd24a',
  supersedes: '#ff5470', recorded: '#46e8ff', delegated: '#4dffb0', in: 'rgba(255,255,255,.08)', arm: 'rgba(255,210,74,.35)' };
const KIND = { memory: '#46e8ff', owner: '#ffd24a', chat: '#7fd8ff', branch: '#ffd24a', evidence: '#557', agent: '#4dffb0', task: '#8b6cff',
  tool: '#c9a6ff', skill: '#ff2e9a', experiment: '#ff9f43', model: '#ff9f43', node: '#ff9f43' };
const VER = { owner_confirmed: 1.6, tool_verified: 1.4, corroborated: 1.2, unverified: 1, disputed: 0.7 };

export function initMobiusGraph(canvas, { load, onPick, onStats }) {
  const g = canvas.getContext('2d');
  let W = 0, H = 0, stop = false, raf = 0, t = 0, mode = 'mobius', data = { nodes: [], edges: [] }, idx = new Map(), hover = null, mouse = null;
  const size = () => {
    const r = canvas.getBoundingClientRect(), dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.max(1, r.width * dpr); canvas.height = Math.max(1, r.height * dpr); g.setTransform(dpr, 0, 0, dpr, 0, 0);
    W = r.width; H = r.height;
  };
  size();
  window.addEventListener('resize', size);

  function layout() {
    const cont = data.nodes.filter((n) => n.strand === 'continuity' && n.kind !== 'branch'), evo = data.nodes.filter((n) => n.strand !== 'continuity' && n.kind !== 'branch');
    const byTime = (a, b) => String(a.at || '').localeCompare(String(b.at || ''));
    cont.sort(byTime); evo.sort(byTime);
    cont.forEach((n, i) => { n.u = (i + 0.5) / Math.max(1, cont.length) * Math.PI * 2; n.v = 1; });
    evo.forEach((n, i) => { n.u = (i + 0.5) / Math.max(1, evo.length) * Math.PI * 2; n.v = -1; });
    // galaxy: arms from the 'in' links, members along their arm, the rest of the knowledge near the core, actors in the halo
    const arms = data.nodes.filter((n) => n.kind === 'branch');
    const armOf = new Map();
    for (const e of data.edges) if (e.rel === 'in') armOf.set(e.a, e.b);
    arms.forEach((a, i) => { a.th = i / Math.max(1, arms.length) * Math.PI * 2; a.k = 0; });
    const armBy = new Map(arms.map((a) => [a.kind + ':' + a.id, a]));
    for (const n of cont) {
      const a = armBy.get(armOf.get(n.kind + ':' + n.id));
      if (a) { a.k++; n.gr = 0.22 + a.k * 0.045; n.gth = a.th + n.gr * 2.4; }
      else { n.gr = 0.1 + Math.random() * 0.14; n.gth = Math.random() * Math.PI * 2; }
    }
    evo.forEach((n, i) => { n.gr = 0.86 + (i % 3) * 0.05; n.gth = i / Math.max(1, evo.length) * Math.PI * 2; });
    arms.forEach((a) => { a.gr = 0.2; a.gth = a.th; });
  }

  function place(n) {
    const R = Math.min(W, H) * 0.34, cx = W / 2, cy = H / 2;
    if (mode === 'galaxy') {
      const r = (n.kind === 'owner' ? 0 : n.gr || 0.5) * R * 1.25, th = (n.gth || 0) + t * 0.15 / (0.4 + (n.gr || 0.5));
      return [cx + r * Math.cos(th), cy + r * Math.sin(th) * 0.62, 1];
    }
    if (n.kind === 'owner' || n.kind === 'branch') return [cx, cy, 0.6];
    // Moebius band: half a twist per trip; strands at v = +-1 trade places after one loop
    const u = n.u + t * 0.12, w = 0.3 * R, x0 = (R + n.v * w * Math.cos(u / 2)) * Math.cos(u), y0 = (R + n.v * w * Math.cos(u / 2)) * Math.sin(u), z0 = n.v * w * Math.sin(u / 2);
    const yaw = t * 0.05, tilt = 0.95;
    const x = x0 * Math.cos(yaw) - y0 * Math.sin(yaw), y1 = x0 * Math.sin(yaw) + y0 * Math.cos(yaw);
    const y = y1 * Math.cos(tilt) - z0 * Math.sin(tilt), z = y1 * Math.sin(tilt) + z0 * Math.cos(tilt);
    const p = 1 / (1 + z / (R * 3.5));
    return [cx + x * p, cy + y * p, p];
  }

  function draw() {
    if (stop) return;
    raf = nextFrame(draw);
    if (document.hidden) return;
    t += 0.016;
    g.clearRect(0, 0, W, H);
    if (mode === 'mobius') {   // the band itself: both edges, faint
      const R = Math.min(W, H) * 0.34;
      for (const v of [1, -1]) {
        g.beginPath();
        for (let i = 0; i <= 160; i++) { const [x, y] = place({ u: (i / 160) * Math.PI * 4 - t * 0.12, v }); i ? g.lineTo(x, y) : g.moveTo(x, y); }
        g.strokeStyle = v > 0 ? 'rgba(70,232,255,.16)' : 'rgba(139,108,255,.16)'; g.lineWidth = 1; g.stroke();
      }
      void R;
    }
    for (const n of data.nodes) n.p = place(n);
    for (const e of data.edges) {
      const a = idx.get(e.a), b = idx.get(e.b);
      if (!a || !b || (mode === 'mobius' && (e.rel === 'in' || e.rel === 'arm'))) continue;
      g.beginPath(); g.moveTo(a.p[0], a.p[1]);
      const mx = (a.p[0] + b.p[0]) / 2, my = (a.p[1] + b.p[1]) / 2 - 10;
      g.quadraticCurveTo(mx, my, b.p[0], b.p[1]);
      g.strokeStyle = REL[e.rel] || 'rgba(255,255,255,.15)'; g.globalAlpha = hover && (hover === a || hover === b) ? 0.95 : 0.35;
      g.lineWidth = Math.min(3, 0.6 + Math.log2(1 + (e.n || 1)) * 0.5); g.stroke(); g.globalAlpha = 1;
    }
    hover = null;
    let best = 14;
    for (const n of data.nodes) {
      const [x, y, p] = n.p;
      const r = (n.kind === 'owner' ? 7 : n.kind === 'branch' ? 4 : 2.2 + Math.min(4, Math.log2(1 + (n.uses || 0)))) * (VER[n.verification] || 1) * p;
      g.beginPath(); g.arc(x, y, Math.max(1.2, r), 0, Math.PI * 2);
      g.fillStyle = KIND[n.kind] || '#fff'; g.shadowColor = g.fillStyle; g.shadowBlur = n.kind === 'owner' ? 18 : 6; g.fill(); g.shadowBlur = 0;
      if (mouse) { const d = Math.hypot(mouse[0] - x, mouse[1] - y); if (d < best) { best = d; hover = n; } }
    }
    if (hover) {
      const [x, y] = hover.p, txt = `${hover.kind}${hover.type ? ' · ' + hover.type : ''} · ${String(hover.label || hover.id).slice(0, 70)}`;
      g.font = '11px ui-monospace, monospace'; const w = g.measureText(txt).width + 12;
      const bx = Math.min(W - w - 4, Math.max(4, x + 10)), by = Math.max(4, y - 26);
      g.fillStyle = 'rgba(8,10,24,.88)'; g.fillRect(bx, by, w, 20); g.strokeStyle = KIND[hover.kind] || '#fff'; g.strokeRect(bx, by, w, 20);
      g.fillStyle = '#e6f6ff'; g.fillText(txt, bx + 6, by + 14);
    }
    canvas.style.cursor = hover && hover.kind === 'memory' ? 'pointer' : 'default';
  }

  canvas.addEventListener('mousemove', (e) => { const r = canvas.getBoundingClientRect(); mouse = [e.clientX - r.left, e.clientY - r.top]; });
  canvas.addEventListener('mouseleave', () => { mouse = null; });
  canvas.addEventListener('click', () => { if (hover && onPick) onPick(hover); });

  async function refresh() {
    try {
      data = await load();
      idx = new Map(data.nodes.map((n) => [n.kind + ':' + n.id, n]));
      layout();
      onStats?.(data.stats || {});
    } catch { /* keeps the last picture */ }
  }
  refresh();
  const timer = setInterval(refresh, 20000);
  draw();
  return {
    stop() { stop = true; cancelFrame(raf); clearInterval(timer); window.removeEventListener('resize', size); },
    mode(m) { mode = m; },
    refresh
  };
}
