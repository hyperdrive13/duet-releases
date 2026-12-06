/* Code panel (right side): the project's files, a highlighted editor with tabs, git changes and commit, search in
   files, and a preview of a local dev server, so building, coding and engineering all happen inside Duet.
   Files the models edit reload live (or show a banner if you have unsaved edits). Uses app.js globals
   ($, esc, api, state, currentChat, toast). Top-level names start with "cx". Loaded after artifacts-ui.js. */
'use strict';

const cx = {
  open: false, root: null, manual: false, mode: 'files',
  dirs: new Map(),          // absolute dir -> entries (cache)
  expanded: new Set(),      // absolute dirs that are open in the tree
  tabs: [], active: null,   // tab: { key, file, rel, kind: 'file'|'diff', text, saved, crlf, bom, mtime, lang, readonly, top, selS, selE }
  git: null, gitMap: new Map(),
};
const cxText = $('#cxText'), cxHl = $('#cxHl'), cxGutter = $('#cxGutter'), cxEditor = $('#cxEditor');
const cxSep = (p) => (p.includes('/') && !p.includes('\\') ? '/' : '\\');
const cxJoin = (a, b) => (a.endsWith('\\') || a.endsWith('/') ? a + b : a + cxSep(a) + b);
const cxBase = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() || p;
const cxRel = (p) => (cx.root && p.toLowerCase().startsWith(cx.root.toLowerCase()) ? p.slice(cx.root.length).replace(/^[\\/]/, '') : p);
const cxToast = (m) => { if (typeof toast === 'function') toast(m); };
const CX_LANG = { js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', py: 'python', pyw: 'python', json: 'json', jsonc: 'json', md: 'markdown', html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', vue: 'xml', css: 'css', scss: 'scss', less: 'less', ps1: 'powershell', psm1: 'powershell', psd1: 'powershell', sh: 'bash', bash: 'bash', bat: 'dos', cmd: 'dos', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', ino: 'cpp', cs: 'csharp', java: 'java', go: 'go', rs: 'rust', rb: 'ruby', php: 'php', yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', cfg: 'ini', sql: 'sql', lua: 'lua', kt: 'kotlin', swift: 'swift', r: 'r', dockerfile: 'dockerfile', makefile: 'makefile', diff: 'diff', patch: 'diff' };
function cxLangOf(file) {
  const name = cxBase(file).toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop() : name;
  const l = CX_LANG[ext] || ext;
  return typeof hljs !== 'undefined' && hljs.getLanguage(l) ? l : null;
}

// ---------- open / close ----------
function setCodeOpen(open) {
  if (open && typeof artState !== 'undefined' && artState.open) setArtOpen(false);
  cx.open = open;
  $('#codePanel').classList.toggle('hidden', !open);
  document.querySelector('.app').classList.toggle('code-open', open);
  $('#openCode').classList.toggle('active', open);
  if (open) cxSyncRoot().then(() => cxRefresh());
  if (typeof fitTerms === 'function') fitTerms();
}
// The artifact panel and this one share the right side: opening one closes the other.
if (typeof setArtOpen === 'function') {
  const cxArtOpen = setArtOpen;
  setArtOpen = function (open) { if (open && cx.open) setCodeOpen(false); return cxArtOpen(open); }; // eslint-disable-line no-func-assign
}

// One folder lookup at a time: opening the panel and clicking a file link both asked, and two overlapping switches
// restored the same tabs twice.
let cxSyncing = null;
function cxSyncRoot(force) {
  if (cx.manual && !force) return Promise.resolve();
  if (cxSyncing) return cxSyncing;
  cxSyncing = (async () => {
    const r = await api.code.root(state.currentId);
    if (!r || r === cx.root) return;
    // Unsaved edits stay: the panel keeps its folder instead of dropping them when you switch chats.
    const dirty = cx.tabs.filter((t) => t.kind === 'file' && t.text !== t.saved);
    if (dirty.length) { cxToast(`Kept ${cxBase(cx.root)} open: ${dirty.map((t) => cxBase(t.file)).join(', ')} ${dirty.length === 1 ? 'has' : 'have'} unsaved changes.`); return; }
    cxSetRoot(r, false);
  })().finally(() => { cxSyncing = null; });
  return cxSyncing;
}
function cxSetRoot(dir, manual) {
  cxSaveTabs();
  cx.gen = (cx.gen || 0) + 1; // a restore still running for the old folder stops
  cx.root = dir; cx.manual = manual;
  cx.dirs.clear(); cx.expanded = new Set([dir]);
  cx.tabs = []; cx.active = null;
  $('#cxRoot').textContent = cxBase(dir);
  $('#cxRoot').title = `${dir}\nClick to open another folder`;
  cxRestoreTabs();
}
$('#cxRoot').onclick = async () => {
  const d = await api.code.pickRoot(cx.root);
  if (d) { cxSetRoot(d, true); cxRefresh(); }
};

// Tabs you had open are remembered per folder on this PC.
function cxSaveTabs() {
  if (!cx.root) return;
  try { localStorage.setItem('duet.code.' + cx.root.toLowerCase(), JSON.stringify({ files: cx.tabs.filter((t) => t.kind === 'file').map((t) => t.file).slice(0, 20), active: cx.active })); } catch { /* storage off */ }
}
async function cxRestoreTabs() {
  let s = null;
  try { s = JSON.parse(localStorage.getItem('duet.code.' + cx.root.toLowerCase()) || 'null'); } catch { /* none */ }
  if (!s?.files?.length) { cxRenderTabs(); cxShowEditor(); return; }
  const gen = cx.gen;
  for (const f of s.files) {
    if (cx.gen !== gen) return; // another folder was opened meanwhile
    try { await cxOpenFile(f, { quiet: true, noActivate: true }); } catch { /* gone */ }
  }
  if (cx.gen !== gen) return;
  const want = cx.tabs.find((t) => t.key === s.active) || cx.tabs[0];
  if (want) cxActivate(want.key); else { cxRenderTabs(); cxShowEditor(); }
}

async function cxRefresh() {
  if (!cx.root) return;
  const keep = [...cx.expanded];
  cx.dirs.clear();
  await Promise.all(keep.map((d) => cxLoadDir(d).catch(() => cx.expanded.delete(d))));
  cxRenderTree();
  cxGitRefresh();
}

// ---------- modes ----------
function cxSetMode(m) {
  cx.mode = m;
  document.querySelectorAll('#cxModes button').forEach((b) => b.classList.toggle('active', b.dataset.m === m));
  $('#cxFiles').classList.toggle('hidden', m !== 'files');
  $('#cxChanges').classList.toggle('hidden', m !== 'changes');
  $('#cxSearch').classList.toggle('hidden', m !== 'search');
  $('#cxBody').classList.toggle('preview', m === 'preview');
  $('#cxPreview').classList.toggle('hidden', m !== 'preview');
  if (m === 'changes') cxGitRefresh();
  if (m === 'search') setTimeout(() => $('#cxGrep').focus(), 0);
  if (m === 'preview' && !$('#cxFrame').src) { try { $('#cxUrl').value = localStorage.getItem('duet.code.preview') || ''; } catch { /* storage off */ } }
}
document.querySelectorAll('#cxModes button').forEach((b) => { b.onclick = () => cxSetMode(b.dataset.m); });

// ---------- file tree ----------
async function cxLoadDir(dir) {
  const ents = await api.code.list(dir);
  cx.dirs.set(dir, ents);
  return ents;
}
function cxRenderTree() {
  const box = $('#cxTree');
  if ($('#cxQuick').value.trim()) return; // quick-open results are showing
  const frag = document.createDocumentFragment();
  const activeFile = cx.tabs.find((t) => t.key === cx.active)?.file?.toLowerCase();
  const walk = (dir, depth) => {
    const ents = cx.dirs.get(dir);
    if (!ents) return;
    for (const e of ents) {
      const p = cxJoin(dir, e.name);
      const b = document.createElement('button');
      b.className = `cx-item${e.skip || e.hidden ? ' dim' : ''}${!e.dir && p.toLowerCase() === activeFile ? ' on' : ''}`;
      b.style.paddingLeft = `${6 + depth * 12}px`;
      const open = e.dir && cx.expanded.has(p);
      const st = !e.dir && cx.gitMap.get(p.toLowerCase());
      b.innerHTML = `<span class="tw">${e.dir ? (open ? '▾' : '▸') : ''}</span><span class="nm">${esc(e.name)}</span>${st ? `<span class="st ${st}">${st}</span>` : ''}`;
      b.title = p;
      b.onclick = async () => {
        if (!e.dir) return cxOpenFile(p);
        if (open) cx.expanded.delete(p);
        else { cx.expanded.add(p); if (!cx.dirs.has(p)) { try { await cxLoadDir(p); } catch (err) { cxToast(err.message); } } }
        cxRenderTree();
      };
      frag.appendChild(b);
      if (open) walk(p, depth + 1);
    }
  };
  walk(cx.root, 0);
  box.replaceChildren(frag);
  if (!box.children.length) box.innerHTML = '<div class="cx-branch">Empty folder.</div>';
}

// Quick open (Ctrl+P): type parts of a path.
let cxQuickT = null;
$('#cxQuick').addEventListener('input', () => {
  clearTimeout(cxQuickT);
  const q = $('#cxQuick').value.trim();
  if (!q) { cxRenderTree(); return; }
  cxQuickT = setTimeout(async () => {
    const res = await api.code.find(cx.root, q).catch(() => []);
    if ($('#cxQuick').value.trim() !== q) return;
    const box = $('#cxTree');
    box.innerHTML = res.length ? '' : '<div class="cx-branch">No file matches.</div>';
    res.forEach((rel, i) => {
      const b = document.createElement('button');
      b.className = `cx-item${i === 0 ? ' on' : ''}`;
      b.innerHTML = `<span class="nm">${esc(cxBase(rel))}</span><span class="sub">${esc(rel)}</span>`;
      b.onclick = () => { cxOpenFile(cxJoin(cx.root, rel)); $('#cxQuick').value = ''; cxRenderTree(); };
      box.appendChild(b);
    });
  }, 110);
});
$('#cxQuick').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('#cxTree .cx-item')?.click(); }
  if (e.key === 'Escape') { $('#cxQuick').value = ''; cxRenderTree(); cxText.focus(); }
});

// ---------- tabs and editor ----------
// Windows paths: one spelling per file (backslashes, any case), so a link to an open file reuses its tab.
const cxNorm = (p) => (/^[A-Za-z]:/.test(p) || p.startsWith('\\\\') ? p.replace(/\//g, '\\') : p);
function cxTab(key) { const k = String(key).toLowerCase(); return cx.tabs.find((t) => t.key.toLowerCase() === k); }
async function cxOpenFile(file, { line = 0, quiet = false, noActivate = false } = {}) {
  file = cxNorm(file);
  let t = cxTab(file);
  if (!t) {
    let r;
    try { r = await api.code.read(file); } catch (e) { if (!quiet) cxToast(e.message); throw e; }
    if (r.binary || r.tooBig) {
      if (!quiet) {
        if (confirm(`${cxBase(file)} is ${r.binary ? 'not a text file' : 'over 3 MB'}. Open it in its own program?`)) api.code.openExternal(file);
      }
      return null;
    }
    // Opened meanwhile (two clicks while the first read was on its way): use that tab, not a second one.
    t = cxTab(file);
    if (!t) {
      t = { key: file, file, rel: cxRel(file), kind: 'file', text: r.text, saved: r.text, crlf: r.crlf, bom: r.bom, mtime: r.mtime, lang: cxLangOf(file), readonly: false, top: 0, selS: 0, selE: 0 };
      cx.tabs.push(t);
      cxWatch();
    }
  }
  if (!noActivate) cxActivate(t.key, line);
  return t;
}
async function cxOpenDiff(file) {
  file = cxNorm(file);
  const key = 'diff:' + file;
  let t = cxTab(key);
  const text = await api.code.gitDiff(cx.root, file).catch((e) => `Could not read the diff: ${e.message}`);
  if (!t) { t = { key, file, rel: cxRel(file) + ' (changes)', kind: 'diff', readonly: true, lang: 'diff', top: 0, selS: 0, selE: 0 }; cx.tabs.push(t); }
  t.text = t.saved = text || 'No changes.';
  cxActivate(key);
}
function cxCur() { return cxTab(cx.active); }
function cxKeepView() {
  const t = cxCur();
  if (t) { t.top = cxEditor.scrollTop; t.left = cxEditor.scrollLeft; t.selS = cxText.selectionStart; t.selE = cxText.selectionEnd; }
}
function cxActivate(key, line = 0) {
  if (cx.active !== key) cxKeepView();
  cx.active = key;
  const t = cxCur();
  cxRenderTabs();
  cxShowEditor();
  if (!t) return;
  cxText.value = t.text;
  cxText.readOnly = !!t.readonly;
  cxHighlight(true);
  cxInfo();
  $('#cxPath').textContent = t.kind === 'diff' ? `Changes in ${cxRel(t.file)}` : cxRel(t.file);
  $('#cxPath').title = t.file;
  $('#cxSave').classList.toggle('hidden', t.kind !== 'file');
  cxBannerFor(t);
  if (line) cxGoto(line);
  else { cxEditor.scrollTop = t.top || 0; cxEditor.scrollLeft = t.left || 0; try { cxText.setSelectionRange(t.selS || 0, t.selE || 0); } catch { /* range */ } }
  cxRenderTree();
  cxSaveTabs();
}
function cxShowEditor() {
  const has = !!cxCur();
  cxEditor.classList.toggle('hidden', !has);
  $('#cxBar').classList.toggle('hidden', !has);
  $('#cxEmpty').classList.toggle('hidden', has);
  if (!has) $('#cxBanner').classList.add('hidden');
}
function cxRenderTabs() {
  const box = $('#cxTabs');
  box.innerHTML = '';
  for (const t of cx.tabs) {
    const b = document.createElement('div');
    b.className = `cx-tab${t.key === cx.active ? ' on' : ''}${t.kind === 'file' && t.text !== t.saved ? ' dirty' : ''}`;
    b.title = t.file;
    b.innerHTML = `<span>${esc(t.kind === 'diff' ? `Δ ${cxBase(t.file)}` : cxBase(t.file))}</span><span class="x" title="Close"></span>`;
    b.onclick = (e) => { if (e.target.classList.contains('x')) cxClose(t.key); else cxActivate(t.key); };
    b.onauxclick = (e) => { if (e.button === 1) cxClose(t.key); };
    box.appendChild(b);
  }
  box.querySelector('.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
function cxClose(key) {
  const i = cx.tabs.findIndex((t) => t.key === key);
  if (i < 0) return;
  const t = cx.tabs[i];
  if (t.kind === 'file' && t.text !== t.saved && !confirm(`${cxBase(t.file)} has unsaved changes. Close it anyway?`)) return;
  cx.tabs.splice(i, 1);
  if (cx.active === key) { cx.active = null; const n = cx.tabs[Math.min(i, cx.tabs.length - 1)]; if (n) cxActivate(n.key); else { cxRenderTabs(); cxShowEditor(); cxRenderTree(); } } else cxRenderTabs();
  cxWatch();
  cxSaveTabs();
}
function cxWatch() { api.code.watch([...new Set(cx.tabs.filter((t) => t.kind === 'file').map((t) => t.file))]); }

// Highlighting: the textarea (transparent text, real caret and selection) sits on a highlighted copy of the text.
let cxHlT = null, cxLines = -1;
function cxHighlight(now) {
  clearTimeout(cxHlT);
  const t = cxCur();
  if (!t) return;
  const run = () => {
    const text = cxText.value;
    const big = text.length > 400000;
    cxText.classList.toggle('plain', big);
    if (big) cxHl.textContent = '';
    else if (t.kind === 'diff') {
      cxHl.innerHTML = text.split('\n').map((l) => {
        const c = /^(\+\+\+|---|diff |index |new file)/.test(l) ? 'ln-meta' : l[0] === '+' ? 'ln-add' : l[0] === '-' ? 'ln-del' : l.startsWith('@@') ? 'ln-hunk' : '';
        return c ? `<span class="${c}">${esc(l)}</span>` : esc(l);
      }).join('\n') + '\n';
    } else if (t.lang) {
      try { cxHl.innerHTML = hljs.highlight(text, { language: t.lang, ignoreIllegals: true }).value + '\n'; } catch { cxHl.textContent = text + '\n'; }
    } else cxHl.textContent = text + '\n';
    const n = (text.match(/\n/g) || []).length + 1;
    if (n !== cxLines) { cxLines = n; let s = ''; for (let i = 1; i <= n; i++) s += i + '\n'; cxGutter.textContent = s; }
  };
  if (now) run(); else cxHlT = setTimeout(run, cxText.value.length > 60000 ? 180 : 40);
}
function cxInfo() {
  const t = cxCur();
  if (!t) return;
  const v = cxText.value;
  const before = v.slice(0, cxText.selectionStart);
  const ln = (before.match(/\n/g) || []).length + 1;
  const col = cxText.selectionStart - before.lastIndexOf('\n');
  const sel = Math.abs(cxText.selectionEnd - cxText.selectionStart);
  $('#cxInfo').textContent = `Ln ${ln}, Col ${col}${sel ? ` (${sel} selected)` : ''}${t.lang ? ` · ${t.lang}` : ''}${t.crlf ? ' · CRLF' : ''}`;
}
function cxGoto(line) {
  const lines = cxText.value.split('\n');
  let off = 0;
  for (let i = 0; i < Math.min(line - 1, lines.length); i++) off += lines[i].length + 1;
  cxText.focus();
  cxText.setSelectionRange(off, off + (lines[line - 1] || '').length);
  cxEditor.scrollTop = Math.max(0, (line - 1) * 19 - cxEditor.clientHeight / 3);
  cxEditor.scrollLeft = 0;
  cxInfo();
}

cxText.addEventListener('input', () => {
  const t = cxCur();
  if (!t || t.readonly) return;
  const wasDirty = t.text !== t.saved;
  t.text = cxText.value;
  if (wasDirty !== (t.text !== t.saved)) cxRenderTabs();
  cxHighlight();
  cxInfo();
});
['keyup', 'click', 'select'].forEach((ev) => cxText.addEventListener(ev, cxInfo));

// Editing keys: Tab / Shift+Tab indent, Enter keeps the indent, Ctrl+S saves, Ctrl+G goes to a line,
// Ctrl+/ toggles a line comment. execCommand keeps Ctrl+Z working.
function cxIndentUnit() {
  const t = cxCur();
  const m = (t?.text || '').match(/^(\t| {2,8})\S/m);
  if (m?.[1] === '\t') return '\t';
  return m && m[1].length === 4 ? '    ' : '  ';
}
const CX_COMMENT = { javascript: '//', typescript: '//', c: '//', cpp: '//', csharp: '//', java: '//', go: '//', rust: '//', kotlin: '//', swift: '//', scss: '//', less: '//', php: '//', python: '#', bash: '#', powershell: '#', ruby: '#', yaml: '#', r: '#', ini: ';', sql: '--', lua: '--', dos: 'REM' };
function cxReplaceLines(fn) {
  const v = cxText.value;
  const s = v.lastIndexOf('\n', cxText.selectionStart - 1) + 1;
  let e = v.indexOf('\n', cxText.selectionEnd - (cxText.selectionEnd > cxText.selectionStart && v[cxText.selectionEnd - 1] === '\n' ? 1 : 0));
  if (e < 0) e = v.length;
  const out = fn(v.slice(s, e).split('\n')).join('\n');
  cxText.setSelectionRange(s, e);
  document.execCommand('insertText', false, out);
  cxText.setSelectionRange(s, s + out.length);
}
cxText.addEventListener('keydown', (e) => {
  const t = cxCur();
  if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 's') { e.preventDefault(); cxSave(); return; }
  if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'g') {
    e.preventDefault();
    const bar = $('#cxInfo');
    const inp = document.createElement('input');
    inp.className = 'cx-input'; inp.style.width = '90px'; inp.placeholder = 'Line';
    bar.replaceChildren(inp); inp.focus();
    inp.onkeydown = (k) => { if (k.key === 'Enter') { const n = parseInt(inp.value, 10); if (n > 0) cxGoto(n); else cxInfo(); } if (k.key === 'Escape') { cxInfo(); cxText.focus(); } };
    inp.onblur = () => setTimeout(cxInfo, 100);
    return;
  }
  if (!t || t.readonly) return;
  if (e.key === 'Tab') {
    e.preventDefault();
    const unit = cxIndentUnit();
    const multi = cxText.value.slice(cxText.selectionStart, cxText.selectionEnd).includes('\n');
    if (e.shiftKey) cxReplaceLines((ls) => ls.map((l) => (l.startsWith(unit) ? l.slice(unit.length) : l.replace(/^[ \t]{1,4}/, ''))));
    else if (multi) cxReplaceLines((ls) => ls.map((l) => (l ? unit + l : l)));
    else document.execCommand('insertText', false, unit);
  } else if (e.key === 'Enter' && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    const v = cxText.value;
    const ls = v.lastIndexOf('\n', cxText.selectionStart - 1) + 1;
    const cur = v.slice(ls, cxText.selectionStart);
    let ind = cur.match(/^[ \t]*/)[0];
    if (/[{[(:]\s*$/.test(cur)) ind += cxIndentUnit();
    document.execCommand('insertText', false, '\n' + ind);
  } else if (e.ctrlKey && e.key === '/') {
    e.preventDefault();
    const c = CX_COMMENT[t.lang];
    if (!c) return;
    cxReplaceLines((ls) => {
      const all = ls.filter((l) => l.trim()).every((l) => l.trimStart().startsWith(c));
      return ls.map((l) => (!l.trim() ? l : all ? l.replace(new RegExp(`^(\\s*)${c.replace(/[/-]/g, '\\$&')} ?`), '$1') : l.replace(/^(\s*)/, `$1${c} `)));
    });
  }
});

async function cxSave(force = false) {
  const t = cxCur();
  if (!t || t.kind !== 'file') return;
  t.text = cxText.value;
  const r = await api.code.write(t.file, t.text, { crlf: t.crlf, bom: t.bom, mtime: force ? null : t.mtime, force }).catch((e) => ({ error: e.message }));
  if (r.error) { cxToast(`Not saved: ${r.error}`); return; }
  if (r.conflict) { t.conflict = true; cxBannerFor(t); return; }
  t.saved = t.text; t.mtime = r.mtime; t.conflict = false; t.changedOnDisk = false;
  cxRenderTabs(); cxBannerFor(t);
  cxGitRefresh();
}
$('#cxSave').onclick = () => cxSave();
$('#cxReveal').onclick = () => { const t = cxCur(); if (t) api.code.reveal(t.file); };

function cxBannerFor(t) {
  const b = $('#cxBanner');
  if (!t || !(t.conflict || t.changedOnDisk)) { b.classList.add('hidden'); return; }
  b.classList.remove('hidden');
  b.innerHTML = `<span>${t.conflict ? 'This file changed on disk since you opened it (maybe a model edited it).' : 'This file changed on disk while you had unsaved edits.'}</span><button class="cx-btn" data-a="reload">Load theirs</button><button class="cx-btn" data-a="keep">${t.conflict ? 'Overwrite with mine' : 'Keep mine'}</button>`;
  b.querySelector('[data-a=reload]').onclick = () => cxReload(t, true);
  b.querySelector('[data-a=keep]').onclick = () => { if (t.conflict) cxSave(true); else { t.changedOnDisk = false; cxBannerFor(t); } };
}
async function cxReload(t, discard) {
  if (!t || t.kind !== 'file') return;
  const dirty = t.text !== t.saved;
  if (dirty && !discard) { t.changedOnDisk = true; if (t.key === cx.active) cxBannerFor(t); return; }
  let r;
  try { r = await api.code.read(t.file); } catch { return; }
  if (r.binary || r.tooBig) return;
  Object.assign(t, { text: r.text, saved: r.text, mtime: r.mtime, crlf: r.crlf, bom: r.bom, conflict: false, changedOnDisk: false });
  if (t.key === cx.active) {
    const top = cxEditor.scrollTop, left = cxEditor.scrollLeft, s = cxText.selectionStart, e = cxText.selectionEnd;
    cxText.value = t.text;
    cxHighlight(true);
    cxEditor.scrollTop = top; cxEditor.scrollLeft = left;
    try { cxText.setSelectionRange(Math.min(s, t.text.length), Math.min(e, t.text.length)); } catch { /* range */ }
    cxBannerFor(t); cxInfo();
  }
  cxRenderTabs();
}

// Ask: the selection (or the whole file) goes into your message with its path and lines.
function cxAsk() {
  const t = cxCur();
  if (!t) return;
  const v = cxText.value;
  let a = cxText.selectionStart, b = cxText.selectionEnd;
  let body = v.slice(a, b);
  let where;
  if (!body.trim()) { body = v; where = `\`${t.file}\``; a = 0; } else {
    const l1 = (v.slice(0, a).match(/\n/g) || []).length + 1;
    const l2 = l1 + (body.replace(/\n$/, '').match(/\n/g) || []).length;
    where = `\`${t.file}\` (line${l1 === l2 ? ` ${l1}` : `s ${l1}-${l2}`})`;
  }
  if (body.length > 24000) body = body.slice(0, 24000) + '\n… (cut; read the file for the rest)';
  const fence = body.includes('```') ? '````' : '```';
  const inp = $('#input');
  const add = `${t.kind === 'diff' ? 'These changes in' : 'In'} ${where}:\n${fence}${t.lang || ''}\n${body.replace(/\n$/, '')}\n${fence}\n\n`;
  inp.value = (inp.value && !inp.value.endsWith('\n') ? inp.value + '\n\n' : inp.value) + add;
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  inp.focus();
  inp.setSelectionRange(inp.value.length, inp.value.length);
}
$('#cxAsk').onclick = cxAsk;

// ---------- git ----------
let cxGitT = null;
function cxGitRefresh() {
  clearTimeout(cxGitT);
  cxGitT = setTimeout(async () => {
    if (!cx.root) return;
    const g = await api.code.gitStatus(cx.root).catch(() => ({ repo: false }));
    cx.git = g;
    cx.gitMap = new Map((g.files || []).map((f) => [f.file.toLowerCase(), f.x === '?' ? 'U' : (f.y !== ' ' ? f.y : f.x)]));
    const n = g.files?.length || 0;
    $('#cxChangeCount').textContent = n ? (n > 99 ? '99+' : n) : '';
    $('#codeCount').textContent = n ? (n > 99 ? '99+' : n) : '';
    cxRenderChanges();
    if (cx.mode === 'files') cxRenderTree();
  }, 200);
}
function cxRenderChanges() {
  const g = cx.git;
  const box = $('#cxChangeList');
  $('#cxBranch').textContent = !g ? '' : g.repo ? `On ${g.branch || '?'} · ${g.files.length} changed` : 'This folder is not a git repository.';
  $('#cxCommit').disabled = !g?.repo || !g.files.length;
  $('#cxAskCommit').disabled = !g?.repo || !g.files.length;
  box.innerHTML = '';
  for (const f of g?.files || []) {
    const st = f.x === '?' ? 'U' : (f.y !== ' ' ? f.y : f.x);
    const b = document.createElement('button');
    b.className = 'cx-item';
    b.title = `${f.rel}\nClick: see the changes · Double-click: open the file`;
    b.innerHTML = `<span class="nm">${esc(cxBase(f.rel))}</span><span class="sub">${esc(f.rel.split(/[\\/]/).slice(0, -1).join('/'))}</span><span class="st ${st}">${st}</span>`;
    b.onclick = () => cxOpenDiff(f.file);
    b.ondblclick = () => cxOpenFile(f.file);
    box.appendChild(b);
  }
}
$('#cxCommit').onclick = async () => {
  const msg = $('#cxCommitMsg').value.trim();
  if (!msg) { $('#cxCommitMsg').focus(); cxToast('Write a commit message first.'); return; }
  const unsaved = cx.tabs.filter((t) => t.kind === 'file' && t.text !== t.saved);
  if (unsaved.length && !confirm(`${unsaved.length} open file(s) have unsaved edits that won't be in this commit. Commit anyway?`)) return;
  try {
    const r = await api.code.gitCommit(cx.root, msg);
    $('#cxCommitMsg').value = '';
    cxToast(`Committed: ${r}`);
    cx.tabs = cx.tabs.filter((t) => t.kind !== 'diff' || t.key === cx.active);
    cxGitRefresh(); cxRenderTabs();
  } catch (e) { cxToast(`Commit failed: ${String(e.message || e).replace(/^Error invoking remote method[^:]*: (Error: )?/, '')}`); }
};
$('#cxAskCommit').onclick = () => {
  const inp = $('#input');
  inp.value = `Review my uncommitted changes in ${cx.git?.top || cx.root} (run git diff and git status there). Look for bugs, missing edge cases and anything that breaks existing behaviour, and suggest a commit message.`;
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  inp.focus();
};

// ---------- search in files ----------
async function cxGrep() {
  const q = $('#cxGrep').value;
  const box = $('#cxGrepList');
  if (!q.trim()) { box.innerHTML = ''; return; }
  box.innerHTML = '<div class="cx-branch">Searching…</div>';
  let hits;
  try { hits = await api.code.grep(cx.root, q, $('#cxRegex').checked); } catch (e) { box.innerHTML = `<div class="cx-branch">${esc(String(e.message).replace(/^Error invoking remote method[^:]*: (Error: )?/, ''))}</div>`; return; }
  box.innerHTML = hits.length ? `<div class="cx-branch">${hits.length}${hits.length >= 200 ? '+' : ''} matches</div>` : '<div class="cx-branch">No matches.</div>';
  for (const h of hits) {
    const b = document.createElement('button');
    b.className = 'cx-item cx-hit';
    b.innerHTML = `<span class="sub">${esc(h.rel)}:${h.line}</span><code>${esc(h.text)}</code>`;
    b.onclick = () => cxOpenFile(cxJoin(cx.root, h.rel), { line: h.line });
    box.appendChild(b);
  }
}
$('#cxGrep').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); cxGrep(); } });
$('#cxRegex').onchange = cxGrep;

// ---------- preview ----------
function cxPreview() {
  let u = $('#cxUrl').value.trim();
  if (!u) return;
  if (/^\d+$/.test(u)) u = `http://localhost:${u}`;
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
  if (!/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i.test(u)) { window.open(u); cxToast('Only local dev servers show here; that one opened in your browser.'); return; }
  u = u.replace(/^(https?:\/\/)\[::1\]/i, '$1localhost'); // the page's security policy can't name [::1]; localhost reaches it
  $('#cxUrl').value = u;
  $('#cxFrame').src = u;
  try { localStorage.setItem('duet.code.preview', u); } catch { /* storage off */ }
}
$('#cxGo').onclick = cxPreview;
$('#cxUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') cxPreview(); });
$('#cxPrevReload').onclick = () => { const f = $('#cxFrame'); if (f.src) f.src = f.src; };

// ---------- panel controls, resizing, keys, live updates ----------
$('#openCode').onclick = () => setCodeOpen(!cx.open);
$('#cxClose').onclick = () => setCodeOpen(false);
$('#cxRefresh').onclick = () => { cxSyncRoot(); cxRefresh(); const t = cxCur(); if (t?.kind === 'diff') cxOpenDiff(t.file); else if (t) cxReload(t, false); };

(() => {
  const app = document.querySelector('.app');
  try { const w = localStorage.getItem('duet.codeWidth'); if (w) app.style.setProperty('--code-w', w); const s = localStorage.getItem('duet.codeSide'); if (s) $('#cxBody').style.setProperty('--cx-side', s); } catch { /* storage off */ }
  const drag = (handle, onMove, onEnd) => handle.addEventListener('pointerdown', (e) => {
    handle.setPointerCapture(e.pointerId);
    $('#cxFrame').style.pointerEvents = 'none';
    const up = () => { handle.removeEventListener('pointermove', onMove); $('#cxFrame').style.pointerEvents = ''; onEnd(); if (typeof fitTerms === 'function') fitTerms(); };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', up, { once: true });
  });
  drag($('#codeResize'), (ev) => app.style.setProperty('--code-w', Math.min(Math.max(window.innerWidth - ev.clientX, 420), window.innerWidth - 72 - 236 - 360) + 'px'),
    () => { try { localStorage.setItem('duet.codeWidth', app.style.getPropertyValue('--code-w')); } catch { /* storage off */ } });
  drag($('#cxSplit'), (ev) => { const r = $('#cxBody').getBoundingClientRect(); $('#cxBody').style.setProperty('--cx-side', Math.min(Math.max(ev.clientX - r.left, 140), r.width - 240) + 'px'); },
    () => { try { localStorage.setItem('duet.codeSide', $('#cxBody').style.getPropertyValue('--cx-side')); } catch { /* storage off */ } });
})();

document.addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  if (e.ctrlKey && e.shiftKey && !e.altKey && k === 'e') { e.preventDefault(); if (cx.open && cx.mode === 'files') setCodeOpen(false); else { if (!cx.open) setCodeOpen(true); cxSetMode('files'); } }
  else if (e.ctrlKey && e.shiftKey && !e.altKey && k === 'f') { e.preventDefault(); if (!cx.open) setCodeOpen(true); cxSetMode('search'); const sel = cxText.value.slice(cxText.selectionStart, cxText.selectionEnd); if (sel && !sel.includes('\n')) $('#cxGrep').value = sel; $('#cxGrep').focus(); $('#cxGrep').select(); }
  else if (e.ctrlKey && !e.shiftKey && !e.altKey && k === 'p' && cx.open) { e.preventDefault(); cxSetMode('files'); $('#cxQuick').focus(); $('#cxQuick').select(); }
  else if (e.ctrlKey && e.shiftKey && !e.altKey && k === 'l' && cx.open && cxCur()) { e.preventDefault(); cxAsk(); }
  else if (e.ctrlKey && !e.shiftKey && k === 'w' && cx.open && document.activeElement === cxText && cx.active) { e.preventDefault(); cxClose(cx.active); }
});

// Files the models change reload live; after each answer the tree and git changes refresh.
let cxTurnT = null;
api.onTurnEvent((ev) => {
  if (ev.type === 'code-file-changed') {
    for (const t of cx.tabs.filter((x) => x.kind === 'file' && x.file.toLowerCase() === String(ev.file).toLowerCase())) cxReload(t, false);
    if (cx.open) cxGitRefresh();
  } else if (cx.open && (ev.type === 'turn-done' || (ev.type === 'tool' && /write|edit|run_command/.test(ev.tool?.name || '') && ev.tool?.status !== 'running'))) {
    clearTimeout(cxTurnT);
    cxTurnT = setTimeout(() => cxRefresh(), ev.type === 'turn-done' ? 50 : 800);
  }
});
// Switching chats follows that chat's project folder (unless you opened another folder by hand).
if (typeof selectChat === 'function') {
  const cxSelectChat = selectChat;
  selectChat = function (...args) { const r = cxSelectChat.apply(this, args); if (cx.open && !cx.manual) Promise.resolve(r).then(() => cxSyncRoot()).then(() => cxRefresh()); return r; }; // eslint-disable-line no-func-assign
}
window.addEventListener('beforeunload', cxSaveTabs);
cxShowEditor();

// File paths in replies (inline code) open here; "file:42" jumps to the line. Relative paths are taken from the
// chat's project folder.
document.addEventListener('click', async (e) => {
  const c = e.target.closest?.('code.cx-link');
  if (!c) return;
  e.preventDefault();
  const m = c.textContent.trim().match(/^(.*?)(?::(\d+))?$/);
  if (!cx.open) setCodeOpen(true);
  await cxSyncRoot();
  if (!cx.root) return;
  const p = /^[A-Za-z]:[\/]|^[\/]{2}/.test(m[1]) ? m[1] : cxJoin(cx.root, m[1].replace(/^\.[\/]/, ''));
  cxSetMode('files');
  try { await cxOpenFile(p, { line: Number(m[2]) || 0, quiet: true }); } catch {
    const hits = await api.code.find(cx.root, m[1].replace(/^\.[\/]/, '')).catch(() => []);
    if (hits.length) cxOpenFile(cxJoin(cx.root, hits[0]), { line: Number(m[2]) || 0 });
    else cxToast(`${m[1]} isn't in ${cx.root}.`);
  }
});
