import { frameOk , nextFrame, cancelFrame } from './lib.js';
/* Canvas set-pieces: neon city hero, Möbius memory core, tool galaxy.
   Each returns a stop() function so views can cancel their frame loop. */

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SIGNS = [
  ['NEON', '#ff2e9a'], ['雨', '#46e8ff'], ['酒', '#efe94a'], ['NIGHT', '#ff2e9a'], ['CYBER', '#46e8ff'],
  ['電気', '#efe94a'], ['MOTEL', '#ff5c8a'], ['DUET', '#46e8ff'], ['未来', '#ff2e9a'], ['GRID', '#efe94a'],
  ['BAR', '#46e8ff'], ['24H', '#ff2e9a'], ['夢', '#efe94a'], ['LOOP', '#46e8ff']
];

export function initCity(canvas, { animate = true } = {}) {
  const ctx = canvas.getContext('2d');
  let stop = false;
  let raf = 0;
  let W = 0, H = 0, dpr = 1;
  const rand = mulberry32(1337);
  let buildings = [];
  let signs = [];
  let rain = [];

  function build() {
    const rect = canvas.getBoundingClientRect();
    W = Math.max(320, rect.width);
    H = Math.max(120, rect.height);
    dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const r = mulberry32(90210);
    buildings = [];
    const layers = [
      { n: 26, base: H * 0.52, hMin: H * 0.12, hMax: H * 0.36, col: '#1b1728', lit: 0.05, w: 0.06 },
      { n: 18, base: H * 0.72, hMin: H * 0.18, hMax: H * 0.5, col: '#151220', lit: 0.09, w: 0.075 },
      { n: 12, base: H, hMin: H * 0.28, hMax: H * 0.62, col: '#0d0b14', lit: 0.14, w: 0.1 }
    ];
    layers.forEach((L, li) => {
      let x = -40;
      for (let i = 0; i < L.n; i++) {
        const w = (W + 80) * L.w * (0.55 + r() * 0.9);
        const h = L.hMin + r() * (L.hMax - L.hMin);
        buildings.push({ x, y: L.base - h, w, h, base: L.base, col: L.col, lit: L.lit, layer: li, seed: r() * 1e6 });
        x += w + 4 + r() * 16;
        if (x > W + 40) break;
      }
    });
    signs = [];
    for (let i = 0; i < 9; i++) {
      const b = buildings[Math.floor(r() * buildings.length)];
      if (!b || b.w < 26) continue;
      const [text, color] = SIGNS[Math.floor(r() * SIGNS.length)];
      signs.push({
        x: b.x + 4 + r() * Math.max(2, b.w - 34),
        y: b.y + 18 + r() * Math.max(4, b.h * 0.35),
        text, color,
        vertical: r() > 0.66,
        size: 9 + Math.floor(r() * 7),
        flicker: r() * 6
      });
    }
    rain = Array.from({ length: 90 }, () => ({ x: r() * W, y: r() * H, len: 6 + r() * 16, sp: 220 + r() * 380, o: 0.05 + r() * 0.18 }));
  }

  function drawStatic(t) {
    const sky = ctx.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0, '#231a38');
    sky.addColorStop(0.55, '#171326');
    sky.addColorStop(1, '#0b0912');
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, W, H);

    const glow = ctx.createRadialGradient(W * 0.72, H * 0.62, 10, W * 0.72, H * 0.62, W * 0.55);
    glow.addColorStop(0, 'rgba(255,46,154,.16)');
    glow.addColorStop(0.5, 'rgba(139,108,255,.06)');
    glow.addColorStop(1, 'transparent');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, H);

    // moon
    ctx.beginPath();
    ctx.arc(W * 0.8, H * 0.2, 24, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255, 216, 238, .75)';
    ctx.shadowColor = 'rgba(255, 90, 180, .8)';
    ctx.shadowBlur = 50;
    ctx.fill();
    ctx.shadowBlur = 0;

    buildings.forEach((b) => {
      const g = ctx.createLinearGradient(0, b.y, 0, b.base);
      g.addColorStop(0, b.col);
      g.addColorStop(1, '#08070d');
      ctx.fillStyle = g;
      ctx.fillRect(b.x, b.y, b.w, b.h);

      // roof marks
      if (b.layer > 0) {
        ctx.strokeStyle = 'rgba(70,232,255,.18)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(b.x + 2, b.y + 4);
        ctx.lineTo(b.x + b.w - 2, b.y + 4);
        ctx.stroke();
      }

      // windows
      const rr = mulberry32(b.seed);
      const cols = Math.max(2, Math.floor(b.w / 8));
      const rows = Math.max(3, Math.floor(b.h / 10));
      for (let cx = 0; cx < cols; cx++) {
        for (let cy = 0; cy < rows; cy++) {
          if (rr() < b.lit * (1 + b.layer * 0.35)) {
            const warm = rr() > 0.65;
            ctx.fillStyle = warm ? 'rgba(255,224,120,.62)' : 'rgba(120,232,255,.5)';
            ctx.fillRect(b.x + 4 + cx * (b.w - 8) / cols, b.y + 8 + cy * (b.h - 12) / rows, 3, 3);
          }
        }
      }
    });

    // signs
    signs.forEach((s) => {
      const flick = Math.sin(t / 380 + s.flicker) > -0.85;
      if (!flick) return;
      ctx.save();
      // plate
      ctx.fillStyle = 'rgba(8,6,14,.55)';
      ctx.fillRect(s.x - 3, s.y - s.size, s.vertical ? s.size + 8 : s.text.length * s.size * 0.68 + 6, s.vertical ? s.text.length * (s.size + 3) + 4 : s.size + 5);
      ctx.shadowColor = s.color;
      ctx.shadowBlur = 22;
      ctx.fillStyle = s.color;
      ctx.globalAlpha = 0.95;
      ctx.font = `700 ${s.size}px "JetBrains Mono", monospace`;
      if (s.vertical) {
        [...s.text].forEach((ch, i) => ctx.fillText(ch, s.x, s.y + i * (s.size + 3)));
      } else {
        ctx.fillText(s.text, s.x, s.y);
      }
      ctx.restore();
    });

    // street band
    const street = ctx.createLinearGradient(0, H * 0.86, 0, H);
    street.addColorStop(0, 'rgba(70,232,255,.05)');
    street.addColorStop(1, 'rgba(255,46,154,.12)');
    ctx.fillStyle = street;
    ctx.fillRect(0, H * 0.86, W, H * 0.14);

    // reflections
    ctx.globalAlpha = 0.12;
    signs.forEach((s) => {
      const g = ctx.createLinearGradient(0, H * 0.88, 0, H);
      g.addColorStop(0, s.color);
      g.addColorStop(1, 'transparent');
      ctx.fillStyle = g;
      ctx.fillRect(s.x - 2, H * 0.86, 3, H * 0.14);
    });
    ctx.globalAlpha = 1;
  }

  function frame(t) {
    if (stop) return;
    if (!frameOk()) { raf = nextFrame(frame); return; }
    drawStatic(t);
    ctx.lineWidth = 1;
    rain.forEach((d) => {
      d.y += d.sp * 0.016;
      if (d.y > H) { d.y = -10; d.x = rand() * W; }
      ctx.strokeStyle = `rgba(160,220,255,${d.o})`;
      ctx.beginPath();
      ctx.moveTo(d.x, d.y);
      ctx.lineTo(d.x - 2, d.y + d.len);
      ctx.stroke();
    });
    raf = nextFrame(frame);
  }

  build();
  if (animate) raf = nextFrame(frame);
  else drawStatic(0);

  const onResize = () => { build(); if (!animate) drawStatic(0); };
  window.addEventListener('resize', onResize);
  return () => { stop = true; cancelFrame(raf); window.removeEventListener('resize', onResize); };
}

/* ------------------------------------------------------------------ Möbius */
export function initMobius(canvas) {
  const ctx = canvas.getContext('2d');
  let stop = false;
  let t = 0;
  let raf = 0;
  function size() {
    const r = canvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = r.width * dpr;
    canvas.height = r.height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return [r.width, r.height];
  }
  let [W, H] = size();
  const onResize = () => { [W, H] = size(); };
  window.addEventListener('resize', onResize);

  function draw() {
    if (stop) return;
    if (!frameOk()) { raf = nextFrame(draw); return; }
    ctx.clearRect(0, 0, W, H);
    const cx = W / 2, cy = H / 2;
    const R = Math.min(W, H) * 0.32;
    t += 0.008;

    ctx.save();
    ctx.translate(cx, cy);
    // ribbon
    for (let k = 0; k < 3; k++) {
      ctx.beginPath();
      for (let i = 0; i <= 140; i++) {
        const u = (i / 140) * Math.PI * 2;
        const v = (k - 1) * 0.5;
        const rr = R + v * 18 * Math.cos(u * 2 + t);
        const x = rr * Math.cos(u + t * (1 + k * 0.12));
        const y = rr * Math.sin(u + t) * 0.42 + v * 14 * Math.sin(u * 2 + t);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      const grad = ctx.createLinearGradient(-R, 0, R, 0);
      grad.addColorStop(0, k === 1 ? 'rgba(255,46,154,.75)' : 'rgba(70,232,255,.55)');
      grad.addColorStop(1, k === 1 ? 'rgba(139,108,255,.6)' : 'rgba(255,46,154,.4)');
      ctx.strokeStyle = grad;
      ctx.lineWidth = k === 1 ? 2.2 : 1;
      ctx.shadowColor = k === 1 ? 'rgba(255,46,154,.5)' : 'rgba(70,232,255,.5)';
      ctx.shadowBlur = 14;
      ctx.stroke();
    }
    ctx.restore();

    // core
    const g = ctx.createRadialGradient(cx, cy, 2, cx, cy, 54);
    g.addColorStop(0, 'rgba(255,255,255,.95)');
    g.addColorStop(0.25, 'rgba(70,232,255,.8)');
    g.addColorStop(0.6, 'rgba(255,46,154,.35)');
    g.addColorStop(1, 'transparent');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, 56, 0, Math.PI * 2);
    ctx.fill();

    // orbit sparks
    ctx.fillStyle = 'rgba(70,232,255,.9)';
    for (let i = 0; i < 5; i++) {
      const a = t * 2 + (i / 5) * Math.PI * 2;
      ctx.beginPath();
      ctx.arc(cx + Math.cos(a) * R * 1.35, cy + Math.sin(a) * R * 0.55, 1.6, 0, Math.PI * 2);
      ctx.fill();
    }
    raf = nextFrame(draw);
  }
  draw();
  return () => { stop = true; cancelFrame(raf); window.removeEventListener('resize', onResize); };
}

/* ------------------------------------------------------------------ galaxy */
export function initGalaxy(canvas, tools, tipEl) {
  const ctx = canvas.getContext('2d');
  let stop = false;
  let t = 0;
  let raf = 0;
  let hovered = null;
  let [W, H] = [0, 0];
  let dpr = 1;

  function size() {
    const r = canvas.getBoundingClientRect();
    dpr = Math.min(2, window.devicePixelRatio || 1);
    W = r.width; H = r.height;
    canvas.width = W * dpr;
    canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  size();
  const onResize = size;
  window.addEventListener('resize', onResize);

  const cats = [
    ['files', 'rgba(70,232,255,'], ['system', 'rgba(92,242,166,'], ['web', 'rgba(255,46,154,'],
    ['memory', 'rgba(255,92,138,'], ['agents', 'rgba(239,233,74,'], ['self', 'rgba(139,108,255,']
  ];

  const cssVar = getComputedStyle(document.documentElement);
  const colorOf = (c) => (c && c.startsWith('var(') ? cssVar.getPropertyValue(c.slice(4, -1)).trim() : c);

  function positions() {
    const cx = W * 0.5, cy = H * 0.5;
    const R = Math.min(W, H) * 0.44;
    return tools.map((tool) => {
      const a = (tool.a * Math.PI) / 180 + t * 0.05;
      const r = R * (0.42 + tool.r * 0.75);
      return { ...tool, x: cx + Math.cos(a) * r * 1.18, y: cy + Math.sin(a) * r * 0.72 };
    });
  }

  function draw() {
    if (stop) return;
    if (!frameOk()) { raf = nextFrame(draw); return; }
    t += 0.016;
    ctx.clearRect(0, 0, W, H);
    const cx = W / 2, cy = H / 2;

    // starfield
    ctx.fillStyle = 'rgba(255,255,255,.35)';
    for (let i = 0; i < 60; i++) {
      const x = ((i * 97) % W), y = ((i * 53) % H);
      ctx.globalAlpha = 0.06 + (i % 5) * 0.03;
      ctx.fillRect(x, y, 1, 1);
    }
    ctx.globalAlpha = 1;

    // orbit rings
    [0.34, 0.52, 0.72, 0.92].forEach((r, i) => {
      ctx.beginPath();
      ctx.ellipse(cx, cy, Math.min(W, H) * 0.44 * r * 1.18, Math.min(W, H) * 0.44 * r * 0.72, 0, 0, Math.PI * 2);
      ctx.strokeStyle = `rgba(139,108,255,${0.1 - i * 0.015})`;
      ctx.lineWidth = 1;
      ctx.stroke();
    });

    // core
    const g = ctx.createRadialGradient(cx, cy, 2, cx, cy, 70);
    g.addColorStop(0, 'rgba(255,255,255,.9)');
    g.addColorStop(0.18, 'rgba(70,232,255,.65)');
    g.addColorStop(0.45, 'rgba(255,46,154,.28)');
    g.addColorStop(1, 'transparent');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, 72, 0, Math.PI * 2);
    ctx.fill();

    // double helix threads around the core
    for (let s = 0; s < 2; s++) {
      ctx.beginPath();
      for (let i = 0; i <= 100; i++) {
        const u = (i / 100) * Math.PI * 4;
        const r = 78 + Math.sin(u * 2 + t * 1.4 + s * Math.PI) * 22;
        const x = cx + Math.cos(u + t * 0.4 + s * Math.PI) * r;
        const y = cy + Math.sin(u + t * 0.4 + s * Math.PI) * r * 0.62;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = s ? 'rgba(255,46,154,.25)' : 'rgba(70,232,255,.25)';
      ctx.lineWidth = 1;
      ctx.stroke();
    }

    const pts = positions();
    pts.forEach((p) => {
      const active = hovered?.id === p.id;
      const col = colorOf(p.color);
      ctx.beginPath();
      ctx.arc(p.x, p.y, active ? 4.5 : 3.2, 0, Math.PI * 2);
      ctx.fillStyle = col;
      ctx.shadowColor = col;
      ctx.shadowBlur = active ? 20 : 10;
      ctx.globalAlpha = active ? 1 : 0.85;
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.globalAlpha = active ? 1 : 0.5;
      ctx.font = '7px "JetBrains Mono", monospace';
      ctx.fillStyle = active ? 'rgba(255,255,255,.92)' : col;
      if (p.x > W / 2) {
        ctx.textAlign = 'right';
        ctx.fillText(p.id, p.x - 6, p.y + 2.5);
        ctx.textAlign = 'start';
      } else {
        ctx.fillText(p.id, p.x + 6, p.y + 2.5);
      }
      ctx.globalAlpha = 1;
      if (active) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 10, 0, Math.PI * 2);
        ctx.strokeStyle = col;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    });

    // core label
    ctx.font = '10px "JetBrains Mono", monospace';
    ctx.fillStyle = 'rgba(255,255,255,.55)';
    ctx.textAlign = 'center';
    ctx.fillText('LOCAL CORE', cx, cy + 100);
    ctx.font = '7px "JetBrains Mono", monospace';
    ctx.fillStyle = 'rgba(255,255,255,.28)';
    ctx.fillText('memory · plan · identity', cx, cy + 112);
    ctx.textAlign = 'start';

    // core label handled in DOM
    raf = nextFrame(draw);
  }

  const onMove = (e) => {
    const r = canvas.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    const pts = positions();
    const hit = pts.find((p) => (p.x - mx) ** 2 + (p.y - my) ** 2 < 100);
    hovered = hit || null;
    if (hit && tipEl) {
      tipEl.textContent = `${hit.id} · ${hit.cat}`;
      tipEl.style.left = hit.x + 'px';
      tipEl.style.top = hit.y + 'px';
      tipEl.style.opacity = '1';
    } else if (tipEl) tipEl.style.opacity = '0';
  };
  canvas.addEventListener('mousemove', onMove);

  draw();
  return () => {
    stop = true; cancelFrame(raf);
    window.removeEventListener('resize', onResize);
    canvas.removeEventListener('mousemove', onMove);
  };
}
