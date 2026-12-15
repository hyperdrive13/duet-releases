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

// ---------- import from the original Duet ----------
const impEsc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const IMP_WORDS = { imported: 'Imported', partial: 'Imported, but some files were skipped', 'nothing-to-import': 'Nothing to import', 'skipped-existing-data': 'Not imported automatically (this Duet already had data)', failed: 'The import failed' };
function impCountsLine(c) {
  if (!c) return '';
  return [dataPlural(c.files, 'file', 'files'), dataPlural(c.memories || 0, 'memory', 'memories'), dataPlural(c.skills || 0, 'skill', 'skills'), dataPlural(c.artifacts || 0, 'artifact', 'artifacts'), dataPlural(c.attachments || 0, 'attachment', 'attachments')].join(', ');
}
function impRender(st) {
  const m = st.marker;
  const when = m ? new Date(m.finishedAt || m.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
  $('#importSummary').textContent = m ? `${IMP_WORDS[m.status] || m.status} · ${when}` : (st.sourceFound ? 'Not imported yet' : 'The original Duet was not found on this PC');
  const lines = [];
  if (m?.counts?.files) lines.push(`Copied ${impCountsLine(m.counts)}${m.merged ? ` and ${dataPlural(m.merged.chatsAdded, 'chat', 'chats')}` : ''}.`);
  if (m?.note) lines.push(m.note);
  if (m?.conflicts?.length) lines.push(`${dataPlural(m.conflicts.length, 'file', 'files')} already here with different content were kept as they are.`);
  if (m?.backup) lines.push(`What was replaced is saved in ${m.backup}.`);
  if (m?.error) lines.push(`Error: ${m.error}`);
  if (m?.lastAttempt?.error) lines.push(`The last attempt failed: ${m.lastAttempt.error}`);
  if (m?.hashes?.digest) lines.push(`Verified with SHA-256 (digest ${m.hashes.digest.slice(0, 12)}…).`);
  $('#importStatus').textContent = lines.join(' ');
  const skipped = m?.skipped || [];
  $('#importSkipped').innerHTML = skipped.length
    ? `<li><b>${dataPlural(skipped.length, 'file was', 'files were')} skipped and not imported:</b></li>` + skipped.map((s) => `<li><code>${impEsc(s.rel)}</code> ${impEsc(s.reason)}</li>`).join('')
    : '';
  // Files that were in the original but not imported, other than the skipped ones above: vanished while the import ran,
  // or left out on purpose (links, caches, locks, logs, models, secrets). Named so nothing is dropped silently.
  const vanished = Array.isArray(m?.vanished) ? m.vanished : [];
  const leftOut = Array.isArray(m?.excludedItems) ? m.excludedItems : [];
  if (vanished.length) $('#importSkipped').innerHTML += '<li><b>' + dataPlural(vanished.length, 'file was', 'files were') + ' in the original Duet when the import started but gone before it could be read, so not imported:</b></li>' + vanished.map((v) => '<li><code>' + impEsc(v) + '</code></li>').join('');
  if (leftOut.length) $('#importSkipped').innerHTML += '<li><b>' + dataPlural(leftOut.length, 'item was', 'items were') + ' left out on purpose (links, caches, locks, logs, models, backups, secrets):</b></li>' + leftOut.map((x) => '<li><code>' + impEsc(x.rel) + '</code> ' + impEsc(x.reason) + '</li>').join('');
  else if (m?.excluded && Object.keys(m.excluded).length) $('#importStatus').textContent += ' Left out on purpose: ' + Object.entries(m.excluded).map(([why, n]) => n + ' ' + why + (n === 1 ? '' : 's')).join(', ') + '.';
  $('#importRetry').classList.toggle('hidden', !skipped.length);
  $('#importRun').disabled = !st.sourceFound;
  $('#importRun').title = st.sourceFound ? '' : 'The original Duet\'s data folder was not found';
  impBanner(m);
}
// A visible notice (not just a log line) while any file is waiting in the skipped list.
function impBanner(m) {
  let el = document.getElementById('importBanner');
  const skipped = m?.skipped || [];
  if (!skipped.length || m.noticeSeen) { el?.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'importBanner'; el.className = 'import-banner'; el.setAttribute('role', 'alert');
    document.body.appendChild(el);
  }
  el.innerHTML = `<span>Imported from the original Duet, but <b>${dataPlural(skipped.length, 'file was', 'files were')} skipped</b> (${impEsc(skipped.slice(0, 2).map((s) => s.rel).join(', '))}${skipped.length > 2 ? ', …' : ''}).</span><button type="button" data-imp="review">Review</button><button type="button" data-imp="retry">Retry</button><button type="button" data-imp="dismiss" class="ghost-link">Dismiss</button>`;
  el.onclick = async (e) => {
    const a = e.target?.dataset?.imp;
    if (a === 'review') { openSettings(false, 'data'); refreshImportBox(); }
    if (a === 'retry') impRetry();
    if (a === 'dismiss') { await api.duetImport.ack(); el.remove(); }
  };
}
async function refreshImportBox() {
  try { impRender(await api.duetImport.status()); } catch (err) { $('#importSummary').textContent = cleanErr(err); }
}
function impAfter(r, busyBtn) {
  busyBtn.disabled = false;
  if (r.restarting) { toast('Imported. Restarting Duet to load your data…'); return; }
  toast(r.ok ? (r.status === 'nothing-to-import' ? (r.note || 'Nothing to import.') : r.changed ? 'Import finished.' : 'Nothing new to import.') : `Import failed: ${r.error}`);
  refreshImportBox();
}
async function impRetry() {
  const b = $('#importRetry'); b.disabled = true;
  try { impAfter(await api.duetImport.retrySkipped(), b); } catch (err) { b.disabled = false; alert(cleanErr(err)); }
}
$('#importRun').onclick = async (e) => {
  if (!confirm('Copy your chats, memories and settings from the original Duet into this Duet?\n\nThe original is not changed. What you already have here is kept (chats are merged), and Duet restarts afterwards.')) return;
  const b = e.currentTarget; b.disabled = true;
  try { impAfter(await api.duetImport.run(), b); } catch (err) { b.disabled = false; alert(cleanErr(err)); }
};
$('#importRetry').onclick = impRetry;
api.onTurnEvent((ev) => {
  if (ev.type !== 'import-progress') return;
  const p = ev.progress || {};
  $('#importStatus').textContent = p.phase === 'copying' ? `Copying ${p.done} of ${p.total}…` : p.phase === 'committing' ? 'Putting the files in place…' : 'Looking at the original Duet…';
});
$('#openSettings').addEventListener('click', refreshImportBox);
refreshImportBox(); // first start: shows the notice when the first-run import skipped anything
