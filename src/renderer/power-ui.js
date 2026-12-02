/* Power features: each chat's project folder (header button), the local model's live speed, and loading it at start-up.
   Loaded after app.js. Top-level names start with "pw" so they can't clash with other scripts. */
'use strict';

// ---------- project folder per chat ----------
const pwBase = (p) => String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop();
/** The folder this chat uses: its own, or the default from Settings ('' = none). */
function pwFolderOf(chat) {
  if (chat && chat.projectDir != null) return { dir: chat.projectDir, own: true };
  return { dir: state.settings?.projectDir || '', own: false };
}
function pwRenderFolder() {
  const chat = currentChat();
  const f = pwFolderOf(chat);
  const btn = $('#folderBtn');
  $('#folderName').textContent = f.dir ? pwBase(f.dir) : 'No folder';
  btn.classList.toggle('set', !!f.dir);
  btn.title = f.dir ? `${f.own ? "This chat's" : 'Default'} project folder: ${f.dir}\nThe models can read and work on files here.` : 'Give this chat a project folder the models can work in';
}
let pwMenu = null;
const pwCloseMenu = () => { pwMenu?.remove(); pwMenu = null; };
$('#folderBtn').onclick = async (e) => {
  if (pwMenu) { pwCloseMenu(); return; }
  const anchor = e.currentTarget;
  const chat = currentChat();
  const f = pwFolderOf(chat);
  const def = state.settings?.projectDir || '';
  const items = [
    { act: 'pick', label: f.dir ? 'Choose another folder…' : 'Choose a folder…' },
    ...(f.dir ? [{ act: 'open', label: 'Open in File Explorer' }] : []),
    ...(chat?.projectDir != null && def ? [{ act: 'default', label: `Use the default (${pwBase(def)})` }] : []),
    ...(f.dir ? [{ act: 'none', label: 'No folder for this chat' }] : []),
  ];
  pwMenu = document.createElement('div');
  pwMenu.className = 'retry-menu';
  pwMenu.setAttribute('role', 'menu');
  pwMenu.innerHTML = (f.dir ? `<div class="retry-note" title="${esc(f.dir)}">${esc(f.dir)}</div>` : '<div class="retry-note">Claude, Gemini and your local model can read and work on files in this chat\'s folder.</div>') +
    items.map((it) => `<button role="menuitem" data-act="${it.act}">${esc(it.label)}</button>`).join('');
  document.body.appendChild(pwMenu);
  const r = anchor.getBoundingClientRect();
  pwMenu.style.maxWidth = '360px';
  pwMenu.style.left = `${Math.min(r.left, window.innerWidth - pwMenu.offsetWidth - 8)}px`;
  pwMenu.style.top = `${r.bottom + 6}px`;
  pwMenu.querySelectorAll('button').forEach((b) => (b.onclick = async () => {
    const act = b.dataset.act;
    pwCloseMenu();
    if (act === 'open') { api.openFolder(f.dir); return; }
    const c = chat || await ensureChat();
    const res = await api.chatFolder(c.id, act);
    if (res) { c.projectDir = res.projectDir; pwRenderFolder(); if (act === 'pick' && res.projectDir) toast(`This chat now works in ${pwBase(res.projectDir)}.`); }
  }));
};
document.addEventListener('mousedown', (e) => { if (pwMenu && !pwMenu.contains(e.target) && !e.target.closest('#folderBtn')) pwCloseMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && pwMenu) pwCloseMenu(); });
const _renderTitleForFolder = renderTitle;
renderTitle = function () { _renderTitleForFolder(); pwRenderFolder(); };
api.getSettings().then((s) => { state.settings = { ...state.settings, ...s }; pwRenderFolder(); });

// ---------- local model speed ----------
// Live: "reading" until the first word, then words per second while it writes; the final speed stays on the reply.
function pwSpeedText(s) {
  if (!s) return '';
  if (s.phase === 'reading') return `reading ${Math.round(s.elapsed / 1000)}s`;
  if (s.phase === 'loading') return `loading model ${Math.round(s.elapsed / 1000)}s`;
  if (s.phase === 'writing') return `${s.tps.toFixed(0)} tok/s`;
  if (s.phase === 'done') return s.tps ? `${s.tps.toFixed(0)} tok/s` : '';
  return '';
}
// Tokens in and out under a local reply: live while it answers, exact once Ollama reports them.
const pwN = (n) => Math.round(n || 0).toLocaleString();
const pwRate = (r) => (r >= 100 ? Math.round(r).toLocaleString() : r.toFixed(1));
function pwStatsHtml(s) {
  const cells = [];
  const live = s.phase !== 'done';
  const inTok = `${s.inputExact ? '' : '≈'}${pwN(s.input)}`;
  if (s.phase === 'loading' || s.phase === 'reading') {
    cells.push(`<span class="ts-cell ts-now"><i class="ts-dot"></i>${s.phase === 'loading' ? 'Loading the model' : 'Reading'} · ${Math.round((s.elapsed || 0) / 1000)}s</span>`);
    if (s.input) cells.push(`<span class="ts-cell"><b>In</b> ${inTok} tok</span>`);
  } else {
    cells.push(`<span class="ts-cell ts-out">${live ? '<i class="ts-dot"></i>' : ''}<b>Out</b> ${pwN(s.tokens)} tok · <b class="ts-rate">${pwRate(s.tps || 0)}</b> tok/s${s.thinking ? ` <em>(${pwN(s.thinking)} thinking)</em>` : ''}</span>`);
    cells.push(`<span class="ts-cell"><b>In</b> ${inTok} tok${s.promptTps ? ` · read ${pwRate(s.promptTps)} tok/s` : ''}</span>`);
    if (s.firstTokenMs) cells.push(`<span class="ts-cell"><b>First word</b> ${(s.firstTokenMs / 1000).toFixed(1)}s${s.totalMs ? ` · total ${(s.totalMs / 1000).toFixed(1)}s` : ''}</span>`);
  }
  // Only once Ollama has reported the exact count: an estimate could look fuller (or emptier) than it is.
  if (s.ctx && s.ctxUsed && s.inputExact) {
    const pct = Math.min(100, (s.ctxUsed / s.ctx) * 100);
    cells.push(`<span class="ts-cell ts-ctx ${pct >= 90 ? 'full' : pct >= 75 ? 'high' : ''}" title="${s.inputExact ? '' : 'Estimated: '}${pwN(s.ctxUsed)} of ${pwN(s.ctx)} tokens of context in use"><b>Context</b> <i class="ts-bar"><i style="width:${pct}%"></i></i> ${Math.round(pct)}%</span>`);
  }
  return cells.join('');
}
function pwRenderStats(entry, el) {
  let bar = el.querySelector(':scope > .tok-stats');
  const s = entry.speed;
  if (!s || state.settings?.showTokenStats === false || !s.phase) { bar?.remove(); return; }
  if (!bar) {
    bar = document.createElement('div');
    bar.className = 'tok-stats';
    bar.setAttribute('aria-label', 'Local model tokens and speed');
    el.appendChild(bar);
  }
  bar.classList.toggle('live', s.phase !== 'done');
  bar.innerHTML = pwStatsHtml(s);
}
function pwRenderSpeed(entry, el) {
  pwRenderStats(entry, el);
  let tag = el.querySelector('.speed');
  const text = pwSpeedText(entry.speed);
  if (!text) { tag?.remove(); return; }
  if (!tag) {
    tag = document.createElement('span');
    tag.className = 'speed';
    el.querySelector('.msg-head .time')?.before(tag);
  }
  tag.textContent = text;
  const s = entry.speed;
  tag.title = s.phase === 'done'
    ? `${s.tokens} tokens written at ${s.tps.toFixed(1)} tokens/second${s.promptTps ? `; read your message at ${Math.round(s.promptTps)} tokens/second` : ''}${s.firstTokenMs ? `; first word after ${(s.firstTokenMs / 1000).toFixed(1)}s` : ''}`
    : s.phase === 'reading' ? 'Reading your message, memories and tools before writing'
    : s.phase === 'loading' ? 'Loading the model into GPU and RAM, then reading your message (Models → "Load the model when Duet starts" avoids this wait)'
    : `${s.tokens} tokens so far`;
  tag.classList.toggle('live', s.phase !== 'done');
}
api.onTurnEvent((ev) => {
  if (ev.type !== 'entry-speed') return;
  const turn = findTurn(ev.chatId, ev.turnId);
  const entry = turn?.entries.find((e) => e.id === ev.entryId);
  if (!entry) return;
  entry.speed = ev.speed;
  const el = entryEl(entry.id);
  if (el) pwRenderSpeed(entry, el);
  if (typeof chState !== 'undefined' && ev.speed.phase === 'writing') chState.local.label = `writing ${ev.speed.tps.toFixed(0)} tok/s`;
});
// Keep the speed visible when replies are redrawn.
const _renderEntryHeadForSpeed = renderEntryHead;
renderEntryHead = function (turn, entry, el) { _renderEntryHeadForSpeed(turn, entry, el); if (entry.speed) pwRenderSpeed(entry, el); };

api.onTurnEvent((ev) => { if (ev.type === 'toast' && ev.text) toast(ev.text); });

// ---------- chats started from the quick-ask box ----------
api.onTurnEvent((ev) => {
  if (ev.type !== 'chat-added' || state.chats.some((c) => c.id === ev.chat.id)) return;
  state.chats.unshift(ev.chat);
  renderSidebar();
});

// ---------- quick-ask shortcut and tray (Settings) ----------
const pwPretty = (acc) => String(acc || '').replace(/Control/g, 'Ctrl').replace(/\+/g, ' + ');
async function pwRenderQuick() {
  const s = await api.quick.status();
  $('#quickAsk').checked = s.on;
  $('#quickKey').value = pwPretty(s.key);
  $('#quickKey').disabled = !s.on;
  $('#keepInTray').checked = s.keepInTray;
  $('#quickKeyNote').textContent = s.on ? (s.registered ? 'Works even when Duet is in the background.' : 'Another app is using this shortcut; pick another.') : '';
}
$('#openSettings').addEventListener('click', pwRenderQuick);
$('#cliStatus').addEventListener('click', pwRenderQuick);
$('#quickAsk').onchange = async (e) => { await api.quick.setKey(null, e.target.checked); pwRenderQuick(); };
$('#keepInTray').onchange = (e) => api.quick.setTray(e.target.checked);
const pwKeyName = (e) => {
  if (/^(Control|Shift|Alt|Meta)$/.test(e.key)) return null;
  if (e.code.startsWith('Key')) return e.code.slice(3);
  if (e.code.startsWith('Digit')) return e.code.slice(5);
  if (/^F\d{1,2}$/.test(e.key)) return e.key;
  return { ' ': 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right' }[e.key] || null;
};
$('#quickKey').addEventListener('focus', () => { $('#quickKey').value = 'Press the new shortcut…'; });
$('#quickKey').addEventListener('blur', () => pwRenderQuick());
$('#quickKey').addEventListener('keydown', async (e) => {
  e.preventDefault();
  e.stopPropagation();
  if (e.key === 'Escape') { $('#quickKey').blur(); return; }
  const k = pwKeyName(e);
  const mods = [e.ctrlKey && 'Control', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Super'].filter(Boolean);
  if (!k) return;
  if (!mods.length || (mods.length === 1 && mods[0] === 'Shift')) { $('#quickKeyNote').textContent = 'Use Ctrl or Alt with a key, like Ctrl + Alt + D.'; return; }
  const r = await api.quick.setKey([...mods, k].join('+'), true);
  $('#quickKey').blur();
  await pwRenderQuick();
  if (!r.ok) $('#quickKeyNote').textContent = `${pwPretty(r.key)} is taken by another app. Kept the previous shortcut.`;
  else toast(`Quick ask is now ${pwPretty(r.key)}.`);
});

// ---------- load the local model when Duet starts ----------
$('#localAutoLoad')?.addEventListener('change', async (e) => { state.settings = await api.setSettings({ localAutoLoad: e.target.checked }); });
$('#openModels')?.addEventListener('click', async () => { const s = await api.getSettings(); if ($('#localAutoLoad')) $('#localAutoLoad').checked = !!s.localAutoLoad; });
