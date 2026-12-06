/* Duet as one workspace:
   - what the models ask for through duetctl (open a panel or a file, show a notice) happens here;
   - every live UI change by any model shows who made it, with Undo;
   - a command palette (Ctrl+Shift+P) reaches every panel, chat, file and patch from the keyboard.
   Uses app.js globals and the panel functions of code-ui.js, artifacts-ui.js and terminal-ui.js. Names start with "du". */
'use strict';

const DU_NAMES = { claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok', local: 'The local model', user: 'You' };
const DU_RAIL = { memory: '#openBrain', models: '#openModels', matrix: '#openMatrix', evolution: '#openEvolve', handoff: '#openHandoff', usage: '#openUsage', settings: '#openSettings' };

function duPanel(name, close = false) {
  if (name === 'code') return setCodeOpen(!close);
  if (name === 'artifacts') return setArtOpen(!close);
  if (name === 'terminal') return typeof setTermOpen === 'function' && setTermOpen(!close);
  if (!close && DU_RAIL[name]) $(DU_RAIL[name])?.click();
}

// A notice with buttons that stays a little longer than a plain toast.
function duNotice(text, actions = [], ms = 9000) {
  const el = document.createElement('div');
  el.className = 'toast du-toast';
  el.innerHTML = `<span>${esc(text)}</span>`;
  for (const [label, fn] of actions) {
    const b = document.createElement('button');
    b.className = 'cx-btn'; b.textContent = label;
    b.onclick = (e) => { e.stopPropagation(); fn(); el.remove(); };
    el.appendChild(b);
  }
  el.onclick = () => el.remove();
  $('#toasts').appendChild(el);
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 400);
}

api.onTurnEvent(async (ev) => {
  if (ev.type === 'duet-open') {
    if (ev.what === 'panel') duPanel(ev.name, ev.close);
    else if (ev.what === 'code-file') { setCodeOpen(true); cxSetMode('files'); await cxSyncRoot(); try { await cxOpenFile(ev.file, { line: ev.line || 0 }); } catch { /* shown */ } }
    else if (ev.what === 'code-folder') { setCodeOpen(true); cxSetRoot(ev.dir, true); cxRefresh(); }
  } else if (ev.type === 'duet-toast') {
    duNotice(`${DU_NAMES[ev.by] || ev.by}: ${ev.text}`, [], 7000);
  } else if (ev.type === 'live-ui-by') {
    const who = DU_NAMES[ev.by] || ev.by;
    const what = { css: 'changed Duet\'s look', js: 'added to Duet\'s window', enable: 'switched on', disable: 'switched off', remove: 'removed' }[ev.action] || ev.action;
    const undo = ['css', 'js', 'enable'].includes(ev.action)
      ? [['Undo', async () => { const r = await api.liveUi.set(ev.name, false); if (r?.ok === false && r.error) toast(r.error); else toast(`Switched off "${ev.name}".`); }]] : [];
    duNotice(`${who} ${what}: ${ev.name}`, undo);
  }
});

// ---------- command palette ----------
const duPal = document.createElement('div');
duPal.className = 'du-pal hidden';
duPal.innerHTML = '<div class="du-pal-box" role="dialog" aria-label="Commands"><input class="du-pal-in" placeholder="Type a command, a chat or a file…" spellcheck="false" /><div class="du-pal-list"></div><div class="du-pal-foot">↑↓ choose · Enter run · Esc close · start with <b>&gt;</b> for commands only, <b>#</b> chats, <b>@</b> files</div></div>';
document.body.appendChild(duPal);
const duIn = duPal.querySelector('.du-pal-in'), duList = duPal.querySelector('.du-pal-list');
let duItems = [], duSel = 0, duFileT = null;

function duCommands() {
  const c = [
    ['New chat', 'Ctrl+N', () => $('#newChat').click()],
    ['New folder for chats', '', () => $('#newFolder')?.click()],
    ['Code: files and editor', 'Ctrl+Shift+E', () => { setCodeOpen(true); cxSetMode('files'); }],
    ['Code: go to file', 'Ctrl+P', () => { setCodeOpen(true); cxSetMode('files'); setTimeout(() => $('#cxQuick').focus(), 0); }],
    ['Code: search in files', 'Ctrl+Shift+F', () => { setCodeOpen(true); cxSetMode('search'); }],
    ['Code: git changes and commit', '', () => { setCodeOpen(true); cxSetMode('changes'); }],
    ['Code: preview a local dev server', '', () => { setCodeOpen(true); cxSetMode('preview'); }],
    ['Code: open another folder', '', () => { setCodeOpen(true); $('#cxRoot').click(); }],
    ['Artifacts', 'Ctrl+Shift+A', () => setArtOpen(true)],
    ['Terminal', 'Ctrl+`', () => duPanel('terminal')],
    ['Memory, agents and skills', '', () => duPanel('memory')],
    ['Models', '', () => duPanel('models')],
    ['Matrix: every setting', '', () => duPanel('matrix')],
    ['Evolution', '', () => duPanel('evolution')],
    ['Hand-off', '', () => duPanel('handoff')],
    ['Usage', '', () => duPanel('usage')],
    ['Settings', '', () => duPanel('settings')],
    ['Load or unload the local model', '', () => $('#modelPower')?.click()],
    ['Search chats', 'Ctrl+K', () => { const s = $('#chatSearch') || $('.search input'); s?.focus(); }],
    ['Live UI: switch every patch off', 'Ctrl+Shift+Alt+U', () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'U', code: 'KeyU', ctrlKey: true, shiftKey: true, altKey: true }))],
  ];
  return c.map(([label, key, run]) => ({ kind: 'cmd', label, key, run }));
}

async function duBuild(q) {
  const raw = q.trim();
  const mode = raw[0] === '>' ? 'cmd' : raw[0] === '#' ? 'chat' : raw[0] === '@' ? 'file' : 'all';
  const words = (mode === 'all' ? raw : raw.slice(1)).toLowerCase().split(/\s+/).filter(Boolean);
  const hit = (s) => words.every((w) => s.toLowerCase().includes(w));
  let items = [];
  if (mode === 'all' || mode === 'cmd') items.push(...duCommands().filter((c) => hit(c.label)));
  if (mode === 'all' || mode === 'cmd') {
    const patches = await api.liveUi.list().catch(() => []);
    for (const p of patches) {
      const label = `Live UI: ${p.on ? 'switch off' : 'switch on'} "${p.name}"${p.note ? ` (${p.note})` : ''}`;
      if (hit(label)) items.push({ kind: 'cmd', label, key: p.by ? `by ${DU_NAMES[p.by] || p.by}` : '', run: () => api.liveUi.set(p.name, !p.on).then((r) => toast(r?.ok === false ? `It threw, so it stays off.` : `"${p.name}" is ${p.on ? 'off' : 'on'}.`)) });
    }
  }
  if (mode === 'all' || mode === 'chat') {
    const chats = state.chats.filter((c) => hit(c.title || '')).slice(0, mode === 'chat' ? 40 : 8);
    items.push(...chats.map((c) => ({ kind: 'chat', label: c.title || 'Untitled', key: 'chat', run: () => selectChat(c.id) })));
  }
  duItems = items.slice(0, 60);
  duSel = 0;
  duRender();
  // Files come from the project folder (Code panel's root), asked for a moment after typing stops.
  clearTimeout(duFileT);
  if ((mode === 'all' && words.length && words.join('').length > 1) || (mode === 'file' && words.length)) {
    duFileT = setTimeout(async () => {
      if (!cx.root) await cxSyncRoot(true).catch(() => {});
      if (!cx.root) return;
      const files = await api.code.find(cx.root, words.join(' ')).catch(() => []);
      if (duIn.value !== q) return;
      duItems = duItems.concat(files.slice(0, mode === 'file' ? 40 : 10).map((rel) => ({ kind: 'file', label: rel, key: 'file', run: () => { setCodeOpen(true); cxSetMode('files'); cxOpenFile(cxJoin(cx.root, rel)); } })));
      duRender();
    }, 140);
  }
}
function duRender() {
  duList.innerHTML = duItems.length ? '' : '<div class="du-pal-empty">Nothing matches.</div>';
  duItems.forEach((it, i) => {
    const b = document.createElement('button');
    b.className = `du-pal-item${i === duSel ? ' on' : ''}`;
    b.innerHTML = `<span class="du-k ${it.kind}">${{ cmd: '›', chat: '#', file: '@' }[it.kind]}</span><span class="du-l">${esc(it.label)}</span>${it.key ? `<kbd>${esc(it.key)}</kbd>` : ''}`;
    b.onmousemove = () => { if (duSel !== i) { duSel = i; duList.querySelectorAll('.du-pal-item').forEach((x, j) => x.classList.toggle('on', j === i)); } };
    b.onclick = () => duRun(i);
    duList.appendChild(b);
  });
}
function duRun(i) { const it = duItems[i]; duClose(); if (it) setTimeout(() => it.run(), 0); }
function duOpen(prefix = '') { duPal.classList.remove('hidden'); duIn.value = prefix; duBuild(prefix); duIn.focus(); }
function duClose() { duPal.classList.add('hidden'); }
duIn.addEventListener('input', () => duBuild(duIn.value));
duIn.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    duSel = (duSel + (e.key === 'ArrowDown' ? 1 : -1) + duItems.length) % Math.max(1, duItems.length);
    duList.querySelectorAll('.du-pal-item').forEach((x, j) => x.classList.toggle('on', j === duSel));
    duList.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') { e.preventDefault(); duRun(duSel); } else if (e.key === 'Escape') { e.preventDefault(); duClose(); }
});
duPal.addEventListener('mousedown', (e) => { if (e.target === duPal) duClose(); });
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') { e.preventDefault(); if (duPal.classList.contains('hidden')) duOpen(); else duClose(); }
  else if (e.key === 'F1') { e.preventDefault(); duOpen('>'); }
});
