/* Self-edit change log (Matrix -> Self-update): every change a model promoted from its playground, with one-click undo.
   Uses app.js globals ($, esc, api, toast). Top-level names start with "se". */
'use strict';

async function seRender(group) {
  const box = document.getElementById('mxSelfEdit');
  if (!box) return;
  if (group !== 'Self-update') { box.hidden = true; return; }
  box.hidden = false;
  let log;
  try { log = await window.duet.selfEdit.log(); } catch (e) { box.textContent = 'Change log unavailable: ' + e.message; return; }
  const rows = (log.entries || []).map((e) => '<tr><td><code>' + esc(String(e.commit).slice(0, 7)) + '</code></td><td>' + esc(String(e.at || '').slice(0, 16).replace('T', ' ')) + '</td><td>' + esc(e.message || '') +
    '<small>' + esc((e.files || []).slice(0, 6).join(', ')) + (e.tests ? ' · ' + e.tests + ' test files passed' : '') + (e.live ? ' · live: ' + esc(e.live.join(', ')) : '') + '</small></td><td>' + esc(e.status || '') + '</td></tr>').join('');
  box.innerHTML = '<h3>Self-edits <small>' + esc(log.ready ? 'playground ready in ' + log.root : 'playground not set up yet (the model runs duet_self_update prepare)') + '</small></h3>' +
    '<p class="mx-gnote">Your models change Duet\'s source in a playground copy first: full test suite, then a hidden live run with throwaway data. Only a change that passes both is promoted here.</p>' +
    (rows ? '<table class="mx-table"><thead><tr><th>Commit</th><th>When</th><th>Change</th><th>Status</th></tr></thead><tbody>' + rows + '</tbody></table>' : '<p class="mx-empty">No self-edits yet.</p>') +
    '<div class="mx-add"><button type="button" id="seUndo"' + (log.canUndo ? '' : ' disabled') + '>Undo the last self-edit</button></div>';
  const btn = document.getElementById('seUndo');
  if (btn) btn.addEventListener('click', async () => {
    if (!window.confirm('Undo the last self-edit? Duet goes back to the version before it (it may restart).')) return;
    btn.disabled = true;
    try { const r = await window.duet.selfEdit.undo(); if (typeof toast === 'function') toast(String((r && r.output) || 'Undone.').slice(0, 300)); } catch (e) { if (typeof toast === 'function') toast('Undo failed: ' + e.message); }
    void seRender('Self-update');
  });
}
