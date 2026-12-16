/* Settings → Phone: turn remote control on or off, pair a phone with a one-time code, remove paired devices.
   Uses app.js globals ($, esc) and brain-ui.js toast. Top-level names start with "rm". */
'use strict';

let rmTimer = 0;
const rmAgo = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 2 ? 'just now' : m < 120 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };

function rmRender(i) {
  if (!i) return;
  $('#rmOn').checked = !!i.enabled;
  if (document.activeElement !== $('#rmPort')) $('#rmPort').value = i.port || 8766;
  $('#rmState').textContent = i.error ? i.error : i.running ? `On, port ${i.port}` : 'Off';
  $('#rmState').classList.toggle('rm-err', !!i.error);
  $('#rmAddr').innerHTML = i.running
    ? `Phone address: ${(i.addresses || []).map((a) => `<code>https://${esc(a.address)}:${i.port}</code> <small>${esc(a.ifname)}</small>`).join(' · ') || 'no network found'}`
      + `<br><small>Certificate fingerprint (the app checks it when it pairs): <code>${esc((i.fingerprint || '').slice(0, 16).replace(/(.{4})/g, '$1 ').trim())}…</code></small>`
    : '';
  const ts = i.tailscale || {};
  const tsBox = $('#rmTailscale');
  if (tsBox) {
    tsBox.innerHTML = !i.running ? '' : ts.running && ts.name
      ? `<b>From anywhere (Tailscale):</b> <code>${esc(ts.url)}</code>${ts.ip ? ` or <code>${esc(ts.ipUrl)}</code>` : ''}<br><small>${ts.https ? 'Tailscale HTTPS certificate ready: iPhone Safari trusts the ts.net address with no warning.' : `No Tailscale HTTPS certificate yet${ts.note ? ` (${esc(ts.note)})` : ''}. Turn on HTTPS Certificates in the Tailscale admin console; until then iPhone can use the address, but Safari warns about Duet's own certificate.`}</small>`
      : `<small>Tailscale: ${esc(ts.installed ? (ts.note || 'not connected') : 'not installed')}. Install Tailscale on this PC and sign in to reach Duet from outside your Wi-Fi (see PHONE-SETUP.md).</small>`;
  }
  const o = i.outside || {};
  const ob = $('#rmOutside');
  if (ob) {
    ob.checked = !!o.enabled;
    $('#rmOutsideHostRow').classList.toggle('hidden', !o.enabled);
    const hi = $('#rmOutsideHost');
    if (document.activeElement !== hi && hi.dataset.saved !== (o.host || '') ) { if (!o.externalIp || o.host !== o.externalIp) hi.value = o.host || ''; hi.dataset.saved = o.host || ''; }
    let t = '';
    if (o.enabled && !i.running) t = 'Outside access is on, but remote control is off.';
    else if (o.enabled) {
      t = o.pending ? 'Outside access is on. Asking the router to open the port…'
        : o.mapped ? `Outside access is on. The router opened port ${esc(String(o.externalPort))} (${esc(o.method)}).`
        : `Outside access is on. ${esc(o.note || '')} ${esc(o.manual || '')}`;
      if (o.url) t += `<br>From outside, phones use <code>${esc(o.url)}</code>`;
      else t += '<br>Enter the outside address above (your public IP, or a dynamic-DNS hostname) so Duet can show it and make a QR code for it.';
      const fw = o.firewall || {};
      if (fw.pending) t += '<br>Windows Firewall: adding the rule for this port…';
      else if (fw.ok) t += '<br>Windows Firewall: rule "' + esc(fw.rule) + '" allows this port for Duet.';
      else if (fw.note) t += '<br>Windows Firewall: the rule could not be added. ' + esc(fw.note) + ' ' + esc(fw.manual || '');
      if (o.privateExternal) t += '<br>The routers external address is private or shared (carrier-grade NAT or a second router), so a port forward on this router may not be reachable from the internet. Tailscale avoids this.';
      t += `<br><small>Duet's own certificate is used from outside; the Android app accepts only the certificate it pinned when pairing. iPhone Safari will warn about it: tap Show Details → visit this website. Pairing codes and device tokens are protected by a lockout after repeated failures.</small>`;
    }
    $('#rmOutsideInfo').innerHTML = t;
  }
  $('#rmPair').disabled = !i.running;
  $('#rmPairNote').textContent = i.running ? '' : 'Turn remote control on first.';
  const c = i.pairing;
  $('#rmCode').classList.toggle('hidden', !c);
  if (c) {
    const left = Math.max(0, Math.round((c.expires - Date.now()) / 1000));
    $('#rmCode').innerHTML = `<div class="rm-big">${esc(c.code.slice(0, 4))} ${esc(c.code.slice(4))}</div><small>Type this code in the Duet Remote app (or the phone page). It works once, for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} more.</small>`;
  }
  const qrBox = $('#rmQr');
  if (qrBox) {
    const links = c ? (i.pairLinks || []) : [];
    qrBox.classList.toggle('hidden', !links.length);
    const key = links.map((l) => l.url).join('|');
    if (qrBox.dataset.key !== key) {
      qrBox.dataset.key = key;
      qrBox.innerHTML = links.map((l) => `<figure>${l.qr || ''}<figcaption><b>${esc(l.label)}</b><br><code>${esc(l.url)}</code></figcaption></figure>`).join('');
    }
  }
  const d = i.devices || [];
  $('#rmDevices').innerHTML = d.length
    ? d.map((x) => `<div class="rm-dev"><span><b>${esc(x.name)}</b> <small>paired ${new Date(x.created).toLocaleDateString()} · last used ${rmAgo(x.lastSeen || x.created)}${x.pinned ? ' · certificate pinned' : ''}</small></span><button type="button" class="ghost-link" data-rm-revoke="${esc(x.id)}">Remove</button></div>`).join('')
    : '<small class="muted-note">None yet.</small>';
}

async function rmRefresh() {
  clearTimeout(rmTimer);
  let i = null;
  try { i = await window.duet.remote.status(); } catch { return; }
  rmRender(i);
  const pane = document.querySelector('#settings [data-spane="phone"]');
  if ($('#settings').open && pane && !pane.classList.contains('hidden')) rmTimer = setTimeout(rmRefresh, i.pairing ? 1000 : 4000);
}

$('#rmOn').onchange = async () => {
  try { rmRender(await window.duet.remote.enable($('#rmOn').checked, Number($('#rmPort').value) || 8766)); } catch (e) { toast(`Remote control: ${e.message}`); }
  rmRefresh();
};
$('#rmPort').onchange = async () => {
  if (!$('#rmOn').checked) return;
  try { rmRender(await window.duet.remote.enable(true, Number($('#rmPort').value) || 8766)); } catch (e) { toast(`Remote control: ${e.message}`); }
};
$('#rmPair').onclick = async () => {
  try { rmRender(await window.duet.remote.pair()); rmRefresh(); } catch (e) { toast(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
};
$('#rmOutside')?.addEventListener('change', async () => {
  try { rmRender(await window.duet.remote.outside($('#rmOutside').checked, $('#rmOutsideHost').value)); } catch (e) { toast(`Outside access: ${e.message}`); }
  rmRefresh();
});
$('#rmOutsideHost')?.addEventListener('change', async () => {
  try { rmRender(await window.duet.remote.outside($('#rmOutside').checked, $('#rmOutsideHost').value)); } catch (e) { toast(`Outside access: ${e.message}`); }
  rmRefresh();
});
$('#rmDevices').onclick = async (e) => {
  const b = e.target.closest('[data-rm-revoke]');
  if (!b) return;
  rmRender(await window.duet.remote.revoke(b.dataset.rmRevoke));
};
document.querySelector('#settingsTabs [data-stab="phone"]')?.addEventListener('click', rmRefresh);
