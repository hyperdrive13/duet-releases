'use strict';
// The import must never lose a file without telling the user. Files that vanished from the original while the import ran,
// and links or excluded folders inside brain/artifacts/workspace, were left out without the Settings import panel showing
// them: vanished was recorded but never displayed, and excluded was only a count by reason. Run: node test/importshowdroppedtest.js
const fs = require('fs'); const os = require('os'); const path = require('path'); const vm = require('vm');
const imp = require('../src/duetimport.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

// Pull impRender and impBanner out of the renderer script and run them against a tiny fake page.
function panel(marker) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'data-ui.js'), 'utf8');
  const grab = (name) => { const i = src.indexOf('function ' + name + '('); if (i < 0) return ''; let d = 0, j = src.indexOf('{', i);
    for (let k = j; k < src.length; k++) { if (src[k] === '{') d++; else if (src[k] === '}') { d--; if (!d) return src.slice(i, k + 1); } } return ''; };
  const els = {};
  const el = (id) => els[id] || (els[id] = { id, textContent: '', innerHTML: '', title: '', disabled: false, classList: { toggle() {} }, remove() { delete els[id]; }, setAttribute() {} });
  for (const id of ['importSummary', 'importStatus', 'importSkipped', 'importRetry', 'importRun']) el(id);
  const ctx = {
    $: (sel) => el(sel.slice(1)),
    document: { getElementById: (id) => els[id] || null, createElement: () => ({ setAttribute() {}, className: '' }), body: { appendChild(e) { els[e.id] = e; } } },
    dataPlural: (n, one, many) => n + ' ' + (n === 1 ? one : many),
    openSettings() {}, refreshImportBox() {}, api: { duetImport: { ack: async () => {} } },
  };
  vm.createContext(ctx);
  vm.runInContext([ "const impEsc = (s) => String(s).replace(/[&<>\"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;' }[c]));",
    src.slice(src.indexOf('const IMP_WORDS'), src.indexOf('function impCountsLine')), grab('impCountsLine'), grab('impRender'), grab('impBanner'),
    'impRender(st);' ].join('\n'), Object.assign(ctx, { st: { marker, sourceFound: true } }));
  return { status: els.importStatus.textContent, list: els.importSkipped.innerHTML, banner: els.importBanner ? els.importBanner.innerHTML : '' };
}

(async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'import dropped '));
  const source = path.join(root, 'Duet'), dest = path.join(root, 'Duet Matrix'), outside = path.join(root, 'elsewhere');
  fs.mkdirSync(path.join(source, 'brain', 'memories'), { recursive: true });
  fs.mkdirSync(path.join(source, 'workspace', 'cache'), { recursive: true });
  fs.mkdirSync(dest); fs.mkdirSync(outside);
  fs.writeFileSync(path.join(source, 'chats.json'), '[]');
  fs.writeFileSync(path.join(source, 'brain', 'memories', 'm1.md'), 'one');
  fs.writeFileSync(path.join(source, 'brain', 'memories', 'm2.md'), 'two');
  fs.writeFileSync(path.join(source, 'workspace', 'cache', 'c.txt'), 'cached');
  fs.mkdirSync(path.join(outside, 'folder')); fs.writeFileSync(path.join(outside, 'folder', 'f.md'), 'linked');
  let linked = true;
  try { fs.symlinkSync(path.join(outside, 'folder'), path.join(source, 'brain', 'linkeddir'), 'junction'); } catch { linked = false; }
  const real = fs.promises.readFile;
  const hook = { readFile: async (p, ...a) => { if (String(p).endsWith('m2.md') && String(p).startsWith(source) && fs.existsSync(p)) fs.rmSync(p); return real(p, ...a); } };
  const r = await imp.runImport({ source, dest, mode: 'first', fs: hook });
  ok(Array.isArray(r.vanished) && r.vanished.includes('brain/memories/m2.md'), 'a file that vanished during the import is recorded in vanished');
  const items = r.excludedItems || [];
  if (linked) ok(items.some((x) => x.rel === 'brain/linkeddir' || x.rel === 'brain/linkeddir/'), 'a linked folder is named in excludedItems');
  else console.log('note: junction not created, link check skipped');
  ok(items.some((x) => x.rel === 'workspace/cache' || x.rel === 'workspace/cache/'), 'an excluded folder is named in excludedItems');
  const marker = JSON.parse(fs.readFileSync(path.join(dest, 'import.json'), 'utf8'));
  ok((marker.excludedItems || []).length === items.length && items.length > 0, 'excludedItems is saved in import.json');

  const ui = panel(marker);
  const shown = ui.status + ' ' + ui.list + ' ' + ui.banner;
  ok(shown.includes('brain/memories/m2.md'), 'the Settings import panel shows the vanished file');
  if (linked) ok(shown.includes('brain/linkeddir'), 'the Settings import panel shows the linked folder that was left out');
  ok(shown.includes('workspace/cache'), 'the Settings import panel shows the excluded folder');
  const evil = panel({ status: 'imported', skipped: [], vanished: ['brain/<img src=x onerror=alert(1)>.md'], excludedItems: [] });
  ok(!(evil.status + evil.list + evil.banner).includes('<img'), 'vanished names are escaped in the panel');
  fs.rmSync(root, { recursive: true, force: true });
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('FAIL ' + (e && e.stack || e)); process.exit(1); });
