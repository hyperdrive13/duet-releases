/* Settings → Partners: NEXUS connections with EXO/SERAVEX and other Duets. Add a connection by pasting a code
   (the same text a QR code would carry), show this Duet's code, approve or remove partners.
   Uses app.js globals ($, esc) and brain-ui.js toast. Top-level names start with "nx". */
'use strict';

let nxTimer = 0;
const nxErr = (e) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
const NX_STATE = { pending_owner: 'Waiting for your approval', trusted: 'Connected', paused: 'Paused', revoked: 'Removed' };

const nxLabel = (x) => ({ 'task.result': 'answer', 'task.accept': 'task accepted', 'task.reject': 'task declined', 'task.propose': 'task', 'chat.message': 'message' })[x.type] || x.type;
function nxText(x) {
  const b = x.body || {};
  if (x.type === 'task.result') return b.ok ? String(b.answer || '').slice(0, 2000) : 'Failed: ' + String(b.error || '');
  if (x.type === 'task.reject') return String(b.reason || '');
  if (x.type === 'task.accept') return 'Working on it…';
  if (typeof b.text === 'string') return b.text;
  if (typeof b.prompt === 'string') return b.prompt;
  return JSON.stringify(b).slice(0, 200);
}

function nxRender(i) {
  if (!i) return;
  $('#nxOn').checked = !!i.enabled;
  if (document.activeElement !== $('#nxHost')) $('#nxHost').value = i.host || '127.0.0.1';
  if (document.activeElement !== $('#nxPort')) $('#nxPort').value = i.port || 8194;
  $('#nxLan').checked = !!i.allowLan;
  $('#nxState').textContent = i.error ? i.error : i.endpoint ? 'On, ' + i.endpoint : 'Off';
  $('#nxState').classList.toggle('rm-err', !!i.error);
  $('#nxId').innerHTML = i.peerId ? 'This Duet: <code>' + esc(i.peerId) + '</code>' + (i.keyProtected === false ? ' <small class="rm-err">key file permissions could not be restricted</small>' : '') : '';
  $('#nxInvite').disabled = !i.endpoint; $('#nxJoin').disabled = !i.endpoint;
  const askable = (i.peers || []).filter((x) => x.state === 'trusted' && (x.scopes || []).includes('task.propose'));
  const sel = $('#nxAskPeer'), keep = sel.value;
  sel.innerHTML = askable.map((x) => '<option value="' + esc(x.peerId) + '">' + esc(x.name || x.peerId) + '</option>').join('');
  if (askable.some((x) => x.peerId === keep)) sel.value = keep;
  $('#nxAsk').disabled = !askable.length || !i.endpoint;
  const p = i.peers || [];
  $('#nxPeers').innerHTML = p.length ? p.map((x) => '<div class="rm-dev"><span><b>' + esc(x.name || '?') + '</b> <small>' + esc(NX_STATE[x.state] || x.state)
      + ' · code ' + esc(x.sas || '') + ' · ' + esc((x.scopes || []).join(', ')) + (x.encrypted ? ' · encrypted' : '') + '</small><br><small><code>' + esc(x.peerId) + '</code></small></span>'
      + (x.state === 'pending_owner' ? '<button type="button" data-nx-approve="' + esc(x.peerId) + '">Approve</button>' : '')
      + (x.state !== 'revoked' ? '<button type="button" class="ghost-link" data-nx-revoke="' + esc(x.peerId) + '">Remove</button>' : '') + '</div>').join('')
    : '<small class="muted-note">None yet.</small>';
  const m = i.inbox || [];
  $('#nxInbox').innerHTML = m.length ? m.slice(-10).reverse().map((x) => '<div class="nx-msg"><small>' + esc(new Date(x.ts).toLocaleTimeString()) + ' · ' + esc(x.fromName) + ' · ' + esc(nxLabel(x)) + '</small> ' + esc(nxText(x)).replace(/\n/g, '<br>') + '</div>').join('') : '<small class="muted-note">No messages.</small>';
}

async function nxRefresh() {
  clearTimeout(nxTimer);
  let i = null;
  try { i = await window.duet.nexus.status(); } catch { return; }
  nxRender(i);
  const pane = document.querySelector('#settings [data-spane="partners"]');
  if ($('#settings').open && pane && !pane.classList.contains('hidden')) nxTimer = setTimeout(nxRefresh, 4000);
}
const nxEnable = async () => {
  try { nxRender(await window.duet.nexus.enable({ on: $('#nxOn').checked, host: $('#nxHost').value.trim(), port: Number($('#nxPort').value) || 8194, allowLan: $('#nxLan').checked })); } catch (e) { toast('Partners: ' + nxErr(e)); }
  nxRefresh();
};
$('#nxOn').onchange = nxEnable;
$('#nxLan').onchange = () => { if ($('#nxOn').checked) nxEnable(); };
$('#nxHost').onchange = () => { if ($('#nxOn').checked) nxEnable(); };
$('#nxPort').onchange = () => { if ($('#nxOn').checked) nxEnable(); };
$('#nxInvite').onclick = async () => {
  try {
    const r = await window.duet.nexus.invite();
    $('#nxCode').style.display = '';
    $('#nxCode').innerHTML = '<small>Give this code to your partner (it works once, for 15 minutes). When they connect, both screens show the same 6-digit code: check it matches before you approve.</small><textarea readonly rows="4" class="nx-code">' + esc(r.invite) + '</textarea>';
    $('#nxCode').querySelector('textarea').select();
  } catch (e) { toast('Partners: ' + nxErr(e)); }
};
$('#nxJoin').onclick = async () => {
  try {
    const r = await window.duet.nexus.join($('#nxPaste').value);
    $('#nxPaste').value = '';
    toast(r.ok ? 'Connection requested. Check that both screens show ' + r.sas + ', then approve it here.' : 'Partner refused: ' + r.error);
  } catch (e) { toast('Partners: ' + nxErr(e)); }
  nxRefresh();
};
$('#nxPeers').onclick = async (e) => {
  const a = e.target.closest('[data-nx-approve]'), r = e.target.closest('[data-nx-revoke]');
  try {
    if (a) nxRender(await window.duet.nexus.approve(a.dataset.nxApprove, ['presence', 'chat']));
    if (r) nxRender(await window.duet.nexus.revoke(r.dataset.nxRevoke));
  } catch (err) { toast('Partners: ' + nxErr(err)); }
};
$('#nxAsk').onclick = async () => {
  const text = $('#nxAskText').value.trim(), peer = $('#nxAskPeer').value;
  if (!text || !peer) return;
  try {
    const r = await window.duet.nexus.send(peer, 'task.propose', { prompt: text });
    if (r.status === 200) { $('#nxAskText').value = ''; toast('Task sent. The answer appears under Recent messages.'); } else toast('Partner refused: ' + (r.error || r.status));
  } catch (e) { toast('Partners: ' + nxErr(e)); }
  nxRefresh();
};
$('#nxRotate').onclick = async () => { try { nxRender(await window.duet.nexus.rotate()); toast('New encryption key sent to your partners.'); } catch (e) { toast('Partners: ' + nxErr(e)); } };
document.querySelector('#settingsTabs [data-stab="partners"]')?.addEventListener('click', nxRefresh);
