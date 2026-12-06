/* Updates: the status line in Settings, and a toast when a new version is ready. Loaded after app.js. */
'use strict';

let updateInfo = null;
let readyToasted = false;

function updateText(u) {
  switch (u.status) {
    case 'unsupported': return 'Updates only work in the copy installed with Duet-Setup.exe.';
    case 'checking': return 'Checking for updates…';
    case 'current': return `Up to date${u.checkedAt ? ` (checked ${new Date(u.checkedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })})` : ''}.`;
    case 'downloading': return `Downloading version ${u.available}… ${u.percent || 0}%`;
    case 'ready': return `Version ${u.available} is downloaded. It installs when you close Duet (closing quits instead of going to the tray), or restart now.`;
    case 'error': return u.error || 'The update check failed.';
    default: return 'Not checked yet.';
  }
}

function renderUpdate(u) {
  updateInfo = u;
  $('#appVersion').textContent = u.version;
  $('#updateText').textContent = updateText(u);
  $('#updateBox').dataset.status = u.status;
  $('#installUpdate').classList.toggle('hidden', u.status !== 'ready');
  $('#checkUpdate').disabled = !u.supported || ['checking', 'downloading'].includes(u.status);
  $('#autoUpdate').disabled = !u.supported;
  renderPatchNotes(u);
  if (u.status === 'ready' && !readyToasted) {
    readyToasted = true;
    toast(`Duet ${u.available} is ready. It installs when you close Duet (or restart from Settings).`);
  }
}

/** Patch notes: what's coming (a downloaded or downloading update, from its release notes), then this version and
 * earlier ones (changelog.js). */
function renderPatchNotes(u) {
  const box = $('#patchNotes');
  if (!box || typeof CHANGELOG === 'undefined') return;
  const fmtDate = (d) => { try { return new Date(`${d}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }); } catch { return d; } };
  const list = (notes) => `<ul>${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`;
  const coming = u && ['downloading', 'ready'].includes(u.status) && u.available && !CHANGELOG.some((c) => c.version === u.available)
    ? `<article class="note-ver coming"><header><b>Duet ${esc(u.available)}</b><span class="note-tag">${u.status === 'ready' ? 'Ready to install' : 'Downloading'}</span></header>${u.notes?.length ? list(u.notes) : '<p class="muted-note">Its notes show here once it is installed.</p>'}</article>`
    : '';
  const cur = u?.version;
  box.innerHTML = coming + CHANGELOG.map((c, i) => `<article class="note-ver${c.version === cur ? ' current' : ''}">
    <header><b>Duet ${esc(c.version)}</b>${c.version === cur ? '<span class="note-tag">Installed</span>' : ''}<span class="note-date">${esc(fmtDate(c.date))}</span></header>
    ${list(c.notes)}</article>`).join('');
  $('#updateDot')?.classList.toggle('hidden', !(u && u.status === 'ready'));
}

$('#checkUpdate').onclick = async () => renderUpdate(await api.update.check());
$('#installUpdate').onclick = async () => {
  if (state.busy.size && !confirm('A reply is still running. Restart and update anyway?')) return;
  await api.update.install();
};
$('#autoUpdate').onchange = async (e) => { state.settings = await api.setSettings({ autoUpdate: e.target.checked }); };
$('#notifyWhenDone').onchange = async (e) => { state.settings = await api.setSettings({ notifyWhenDone: e.target.checked }); };
const refreshUpdateBox = async () => {
  const s = await api.getSettings();
  $('#autoUpdate').checked = s.autoUpdate !== false;
  $('#notifyWhenDone').checked = s.notifyWhenDone !== false;
  renderUpdate(await api.update.status());
};
$('#openSettings').addEventListener('click', refreshUpdateBox);
$('#cliStatus').addEventListener('click', refreshUpdateBox);
refreshUpdateBox();
api.onTurnEvent((ev) => {
  if (ev.type === 'update-status') renderUpdate(ev.update);
  // Clicking a "reply is ready" notification opens that chat at that reply.
  if (ev.type === 'open-chat' && state.chats.some((c) => c.id === ev.chatId)) { selectChat(ev.chatId); if (ev.turnId) scrollToTurn(ev.turnId); }
});
