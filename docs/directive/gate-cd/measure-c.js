// Electron measurement for Gate C: loads demo.html from a folder and measures the rendered skill cards.
//   electron measure-c.js <folder> <out.json>
// Everything is read from the live page: computed colours composited over their real backgrounds, real Tab key
// presses, layout sizes. The window sits off-screen.
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');
const [dir, outFile] = process.argv.slice(-2);

app.whenReady().then(async () => {
  const errors = [];
  const win = new BrowserWindow({ x: -4000, y: -4000, width: 400, height: 900, show: true, skipTaskbar: true, focusable: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true } });
  win.webContents.on('console-message', (e) => { if (e.level === 'error') errors.push(e.message); });
  win.webContents.on('preload-error', (_e, _p, err) => errors.push(String(err)));
  try {
    await win.loadFile(path.join(dir, 'demo.html'));
    await new Promise((r) => setTimeout(r, 600));
    const page = (code) => win.webContents.executeJavaScript(code, true);
    const pageErrors = await page('window.__errors || []');
    const static_ = await page(`(${measureStatic.toString()})()`);
    // Keyboard: real Tab presses from the top of the page.
    win.focus(); win.webContents.focus();
    await page('document.activeElement && document.activeElement.blur(); window.scrollTo(0,0); true');
    const tabs = [];
    for (let i = 0; i < 30; i++) {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Tab' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Tab' });
      await new Promise((r) => setTimeout(r, 60));
      const f = await page(`(${focusInfo.toString()})()`);
      if (!f) continue;
      if (tabs.length && f.key === tabs[0].key) break;
      tabs.push(f);
    }
    // Clicks: each action button calls its handler with that card's skill.
    const clicks = await page(`(${clickAll.toString()})()`);
    fs.writeFileSync(outFile, JSON.stringify({ errors: [...errors, ...pageErrors], static: static_, tabs, clicks }, null, 1));
  } catch (e) {
    fs.writeFileSync(outFile, JSON.stringify({ errors: [...errors, `measure failed: ${e.message}`] }));
  }
  app.exit(0);
});

// ---- run inside the page ----
function measureStatic() {
  const parse = (c) => { const m = /rgba?\(([^)]+)\)/.exec(c || ''); if (!m) return null; const p = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const over = (top, bot) => ({ r: top.r * top.a + bot.r * (1 - top.a), g: top.g * top.a + bot.g * (1 - top.a), b: top.b * top.a + bot.b * (1 - top.a), a: 1 });
  const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const bgOf = (el) => {
    const stack = [];
    for (let e = el; e; e = e.parentElement) { const c = parse(getComputedStyle(e).backgroundColor); if (c && c.a > 0) { stack.push(c); if (c.a >= 1) break; } }
    let base = { r: 255, g: 255, b: 255, a: 1 };
    for (let i = stack.length - 1; i >= 0; i--) base = over(stack[i], base);
    return base;
  };
  const cards = [...document.querySelectorAll('[data-case]')];
  const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0; };
  const texts = [];
  for (const card of cards) {
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    const seen = new Set();
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const el = n.parentElement;
      if (!n.textContent.trim() || seen.has(el) || !visible(el)) continue;
      seen.add(el);
      const s = getComputedStyle(el);
      const fg = parse(s.color); const bg = bgOf(el);
      const size = parseFloat(s.fontSize); const bold = Number(s.fontWeight) >= 700;
      const large = size >= 24 || (size >= 18.66 && bold);
      const r = fg ? ratio(over({ ...fg, a: fg.a * Number(s.opacity || 1) }, bg), bg) : 0;
      texts.push({ card: card.dataset.case, text: n.textContent.trim().slice(0, 50), tag: el.tagName.toLowerCase(), cls: el.className || '', size, contrast: Math.round(r * 100) / 100, need: large ? 3 : 4.5 });
    }
  }
  const controls = [...document.querySelectorAll('[data-case] button, [data-case] a[href], [data-case] input, [data-case] select, [data-case] textarea, [data-case] [role="button"], [data-case] [tabindex]')].filter(visible).map((el) => ({
    card: el.closest('[data-case]').dataset.case, tag: el.tagName.toLowerCase(), role: el.getAttribute('role'),
    name: (el.getAttribute('aria-label') || el.textContent || el.getAttribute('title') || '').trim().slice(0, 60),
    tabindex: el.getAttribute('tabindex'), label: el.tagName === 'INPUT' ? !!(el.labels && el.labels.length) || !!el.getAttribute('aria-label') : null,
  }));
  // Clickable things that are not real controls (cursor pointer or onclick on a div/span).
  const fake = [...document.querySelectorAll('[data-case] *')].filter((el) => visible(el) && !/^(BUTTON|A|INPUT|SELECT|TEXTAREA|LABEL|SUMMARY)$/.test(el.tagName) && !el.getAttribute('role') && (el.onclick || getComputedStyle(el).cursor === 'pointer') && !el.closest('button, a, label, summary')).map((el) => el.tagName.toLowerCase() + '.' + el.className);
  const overflow = cards.map((c) => ({ card: c.dataset.case, scrollWidth: c.scrollWidth, clientWidth: c.clientWidth, inner: [...c.querySelectorAll('*')].filter((e) => visible(e) && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX === 'visible' && e.clientWidth > 0).length }));
  const nameCase = cards.find((c) => c.dataset.case === 'long');
  const longName = window.__cases.long.name;
  let nameEl = null;
  if (nameCase) { const all = [...nameCase.querySelectorAll('*')].filter((e) => visible(e) && e.textContent.includes(longName.slice(0, 30))); nameEl = all[all.length - 1] || null; }
  const truncated = nameEl ? nameEl.scrollWidth > nameEl.clientWidth + 1 : null;
  const sizes = texts.map((t) => t.size);
  return {
    cards: cards.map((c) => ({ case: c.dataset.case, text: c.innerText.slice(0, 600) })),
    texts, controls, fake, overflow,
    page: { scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth },
    longName: { truncated, title: nameEl ? (nameEl.getAttribute('title') || nameEl.closest('[title]')?.getAttribute('title') || '') : null, fullShown: nameEl ? nameEl.textContent.includes(longName) : null },
    fontRange: sizes.length ? [Math.min(...sizes), Math.max(...sizes)] : null,
  };
}
function focusInfo() {
  const el = document.activeElement;
  if (!el || el === document.body) return null;
  const s = getComputedStyle(el);
  const r = el.getBoundingClientRect();
  const ring = (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2) || (s.boxShadow && s.boxShadow !== 'none');
  const path = []; for (let e = el; e && e !== document.body; e = e.parentElement) path.unshift(e.tagName + [...e.parentElement.children].indexOf(e));
  return { key: path.join('/'), tag: el.tagName.toLowerCase(), name: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 40), card: el.closest('[data-case]')?.dataset.case || null, ring: !!ring, outline: `${s.outlineStyle} ${s.outlineWidth} ${s.outlineColor}`, boxShadow: s.boxShadow, top: Math.round(r.top), left: Math.round(r.left), focusVisible: el.matches(':focus-visible') };
}
function clickAll() {
  const out = [];
  for (const card of document.querySelectorAll('[data-case]')) {
    for (const b of card.querySelectorAll('button')) {
      window.__calls = [];
      try { b.click(); } catch (e) { out.push({ card: card.dataset.case, button: b.textContent.trim(), error: e.message }); continue; }
      out.push({ card: card.dataset.case, button: (b.getAttribute('aria-label') || b.textContent).trim().slice(0, 40), calls: window.__calls.slice() });
    }
  }
  return out;
}
