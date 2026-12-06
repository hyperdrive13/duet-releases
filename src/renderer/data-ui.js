/* Your data: back up, restore, daily automatic backups (in Settings), and exporting a chat. Loaded after app.js. */
'use strict';

// (cleanErr comes from brain-ui.js; names here must not repeat other scripts' top-level names.)
const dataPlural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const backupSize = (b) => (b < 2 ** 20 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 2 ** 20).toFixed(1)} MB`);
const countsLine = (c) => [dataPlural(c.chats, 'chat', 'chats'), dataPlural(c.memories, 'memory', 'memories'), dataPlural(c.artifacts, 'artifact', 'artifacts'), dataPlural(c.attachments, 'attachment', 'attachments')].join(', ');

async function refreshDataBox() {
  const i = await api.backup.info();
  $('#dataCounts').textContent = countsLine(i.counts);
  $('#autoBackup').checked = i.autoBackup;
  $('#backupDirText').textContent = i.dir;
  $('#backupDirText').title = i.dir;
  $('#backupStatus').textContent = i.autoBackup
    ? (i.lastAutoBackup ? `Last automatic backup: ${new Date(i.lastAutoBackup).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}. The newest 7 are kept.` : 'The first automatic backup runs shortly. The newest 7 are kept.')
    : /\\OneDrive[^\\]*\\/i.test(i.dir + '\\')
      ? 'This folder is in OneDrive, so backups are also kept online.'
      : 'Tip: choose a folder in OneDrive so your backups are safe even if this PC fails.';
}
$('#openSettings').addEventListener('click', refreshDataBox);
$('#cliStatus').addEventListener('click', refreshDataBox);

$('#backupNow').onclick = async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const r = await api.backup.create();
    if (r) toast(`Backed up ${countsLine(r.counts)} (${backupSize(r.bytes)}).`);
  } catch (err) { alert(`Backup failed: ${cleanErr(err)}`); }
  btn.disabled = false;
  refreshDataBox();
};

$('#restoreBackup').onclick = async () => {
  let pick;
  try { pick = await api.backup.pickRestore(); } catch (err) { alert(cleanErr(err)); return; }
  if (!pick) return;
  const m = pick.manifest;
  $('#restoreFrom').textContent = `Backup from ${new Date(m.createdAt).toLocaleString([], { dateStyle: 'long', timeStyle: 'short' })}${m.computer ? ` on ${m.computer}` : ''}${m.version ? `, Duet ${m.version}` : ''}. ${pick.verify?.unverified ? 'Made before file checks existed: it cannot be verified.' : pick.verify?.ok ? `All ${pick.verify.checked} files check out.` : `Damaged: ${(pick.verify?.bad || []).length + (pick.verify?.missing || []).length} files do not match. It will not be restored.`}`;
  const rows = [['Chats', 'chats'], ['Messages', 'messages'], ['Memories', 'memories'], ['Agents', 'agents'], ['Skills', 'skills'], ['Artifacts', 'artifacts'], ['Attachments', 'attachments']];
  $('#restoreTable').innerHTML = '<tr><th></th><th>Now</th><th>In the backup</th></tr>' +
    rows.map(([label, k]) => `<tr><td>${label}</td><td>${pick.current[k] ?? 0}</td><td>${m.counts?.[k] ?? 0}</td></tr>`).join('');
  $('#restoreSafety').textContent = `${$('#backupDirText').textContent}\\Safety copies`;
  const dlg = $('#restoreDlg');
  dlg.returnValue = '';
  dlg.showModal();
  dlg.onclose = async () => {
    if (dlg.returnValue !== 'restore') return;
    try {
      await api.backup.restore(pick.file);
      toast('Restored. Duet is restarting…');
    } catch (err) { alert(`Restore failed: ${cleanErr(err)}`); }
  };
};

$('#autoBackup').onchange = async (e) => {
  await api.backup.setAuto(e.target.checked);
  setTimeout(refreshDataBox, 600);
};
$('#changeBackupDir').onclick = async () => { const d = await api.backup.pickDir(); if (d) refreshDataBox(); };
$('#openBackupDir').onclick = () => api.backup.openDir();
api.onTurnEvent((ev) => {
  if (ev.type === 'backup-done' && ev.auto) refreshDataBox();
  if (ev.type === 'backup-failed') toast(`Automatic backup failed: ${ev.error}`);
});

// ---------- export a chat ----------
let exportMenu = null;
function closeExportMenu() { exportMenu?.remove(); exportMenu = null; }
function renderExportBtn() { $('#exportBtn').classList.toggle('hidden', !currentChat()?.turns?.length); }
$('#exportBtn').onclick = (e) => {
  if (exportMenu) { closeExportMenu(); return; }
  const chat = currentChat();
  if (!chat) return;
  const hasDebate = chat.turns.some((t) => t.mode === 'collaborate');
  exportMenu = document.createElement('div');
  exportMenu.className = 'retry-menu export-menu';
  exportMenu.setAttribute('role', 'menu');
  exportMenu.innerHTML = `<button role="menuitem" data-f="md"><span class="retry-ico">#</span>Markdown (.md)</button>` +
    `<button role="menuitem" data-f="pdf"><span class="retry-ico">⎙</span>PDF</button>` +
    (hasDebate ? '<label class="export-opt"><input type="checkbox" id="exportDebate"> Include the debate</label>' : '');
  document.body.appendChild(exportMenu);
  const r = e.currentTarget.getBoundingClientRect();
  exportMenu.style.left = `${Math.min(r.left, window.innerWidth - exportMenu.offsetWidth - 8)}px`;
  exportMenu.style.top = `${r.bottom + 6}px`;
  exportMenu.querySelectorAll('button').forEach((b) => (b.onclick = async () => {
    const debate = !!exportMenu.querySelector('#exportDebate')?.checked;
    closeExportMenu();
    try {
      const file = await api.exportChat(chat.id, b.dataset.f, debate);
      if (file) toast(`Exported to ${file.split('\\').pop()}. Click to show it.`, () => api.showFile(file));
    } catch (err) { alert(`Export failed: ${cleanErr(err)}`); }
  }));
  exportMenu.querySelector('button').focus();
};
document.addEventListener('mousedown', (e) => { if (exportMenu && !exportMenu.contains(e.target) && !e.target.closest('#exportBtn')) closeExportMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && exportMenu) closeExportMenu(); });
const _renderTitleForExport = renderTitle;
renderTitle = function () { _renderTitleForExport(); renderExportBtn(); };
api.onTurnEvent((ev) => { if (ev.type === 'turn-done' || ev.type === 'turn-start') renderExportBtn(); });
renderExportBtn();
