'use strict';
// A10: "nothing overflows sideways at 360 px". Gate C failed because a grid card kept min-width: auto and grew to
// its white-space: nowrap name, so the page scrolled sideways while the card's own scrollWidth looked fine.
// This test reproduces that in a real Chromium (Electron, hidden window) when one is available, checks that the
// min-width: 0 fix removes it, and checks the design skill teaches the fix and the page-level check.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const root = path.join(__dirname, '..');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };

const rules = fs.readFileSync(path.join(root, 'skills', 'duet-design-taste', 'references', 'rules.md'), 'utf8');
const skill = fs.readFileSync(path.join(root, 'skills', 'duet-design-taste', 'SKILL.md'), 'utf8');
ok(/min-width: 0/.test(rules) && /every flex\/grid item above it/.test(rules), 'rules: truncation in flex/grid needs min-width: 0 up the tree');
ok(/document\.documentElement\.scrollWidth <= innerWidth/.test(rules), 'rules: the overflow check is page-level');
ok(!/^- \*\*Overflow\*\*: at the narrowest supported width, \x60el\.scrollWidth <= el\.clientWidth\x60 for the panel\.$/m.test(rules), 'rules: the panel-only check is gone');
ok(/360 px/.test(skill) && /min-width: 0/.test(skill), 'skill summary names 360 px and min-width: 0');

const NAME = 'Llama-3.3-70B-Instruct-abliterated-uncensored-Q4_K_M-imatrix-calibrated-extended-context-131072.gguf';
const page = (fix) => '<!doctype html><meta charset="utf-8"><style>' +
  'body{margin:8px;font:14px system-ui}.panel{max-width:360px;display:grid;gap:8px}' +
  '.card{display:flex;gap:8px;align-items:center;padding:8px;border:1px solid #888' + (fix ? ';min-width:0;max-width:100%' : '') + '}' +
  '.name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis' + (fix ? ';min-width:0' : '') + '}' +
  '</style><div class="panel"><div class="card" data-case><span class="name" title="' + NAME + '">' + NAME + '</span><span>12&nbsp;GB</span></div></div>';

function findElectron() {
  const c = [process.env.DUET_TEST_ELECTRON, path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe'),
    path.join(os.homedir(), 'Documents', 'Duet-build', 'node_modules', 'electron', 'dist', 'electron.exe')];
  try { c.push(require('electron')); } catch { /* not installed */ }
  return c.find((p) => typeof p === 'string' && p && fs.existsSync(p)) || null;
}

const electron = findElectron();
if (!electron) { console.log('(no Electron binary: the browser reproduction was skipped; set DUET_TEST_ELECTRON to run it)'); done(); }
else {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'taste360-'));
  fs.writeFileSync(path.join(dir, 'bad.html'), page(false));
  fs.writeFileSync(path.join(dir, 'good.html'), page(true));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'taste360', main: 'main.js' }));
  fs.writeFileSync(path.join(dir, 'main.js'), [
    "const { app, BrowserWindow } = require('electron'); const path = require('path'); const fs = require('fs');",
    "app.setPath('userData', path.join(__dirname, 'ud'));",
    "app.disableHardwareAcceleration();",
    "const measure = \"(() => { const ov = [...document.querySelectorAll('*')].filter((e) => e.getBoundingClientRect().right > innerWidth + 0.5).length; const c = document.querySelector('[data-case]'); return { page: document.documentElement.scrollWidth, inner: innerWidth, ov, card: { sw: c.scrollWidth, cw: c.clientWidth } }; })()\";",
    "app.whenReady().then(async () => { const out = {}; try { const w = new BrowserWindow({ show: false, width: 376, height: 600, useContentSize: true, webPreferences: { offscreen: true } }); for (const f of ['bad', 'good']) { await w.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(fs.readFileSync(path.join(__dirname, f + '.html'), 'utf8'))); out[f] = await w.webContents.executeJavaScript(measure); } w.destroy(); } catch (e) { out.error = String(e && e.stack || e); } fs.writeFileSync(path.join(__dirname, 'out.json'), JSON.stringify(out)); app.quit(); });",
  ].join('\n'));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(electron, [dir], { windowsHide: true, timeout: 60000, env, encoding: 'utf8' });
  let m = null;
  try { m = JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8')); } catch { /* no result */ }
  ok(!!m, 'Electron measured both pages (exit ' + r.status + ' ' + String((r.stderr || '') + (r.stdout || '') + (r.error ? r.error.message : '')).slice(-300) + ')');
  if (m && m.error) { ok(false, 'Electron error: ' + m.error.slice(0, 300)); m = null; }
  if (m) {
    ok(m.bad.inner <= 376 && m.bad.inner >= 340, 'viewport is about 360 px (' + m.bad.inner + ')');
    ok(m.bad.page > m.bad.inner, 'reproduced: nowrap name in a grid card without min-width: 0 scrolls the page sideways (' + m.bad.page + ' > ' + m.bad.inner + ')');
    ok(m.bad.card.sw <= m.bad.card.cw + 1, 'and a card-level scrollWidth check misses it (' + m.bad.card.sw + ' vs ' + m.bad.card.cw + ')');
    ok(m.good.page <= m.good.inner && m.good.ov === 0, 'fixed: min-width: 0 up the tree keeps the page within 360 px (' + m.good.page + ' <= ' + m.good.inner + ')');
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* electron may hold files briefly */ }
  done();
}
function done() { console.log(pass + ' passed, ' + fail + ' failed'); process.exitCode = fail ? 1 : 0; }
