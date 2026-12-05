// Settings → Logins: who Duet is signed in to, sign in / sign out, and the command for anything missing.
let lgPoll = null;

function lgCmd(label, cmd) {
  return `<div class="lg-cmd"><small>${esc(label)}</small><code>${esc(cmd)}</code><button type="button" class="ghost-link" data-copy="${esc(cmd)}">Copy</button></div>`;
}

function lgRow(r) {
  const state = r.signedIn === true ? 'ok' : r.id === 'hf' ? 'off' : r.signedIn === false || !r.installed ? 'bad' : 'unknown';
  const word = !r.installed ? 'Not installed' : r.signedIn === true ? (r.id === 'hf' ? 'Token saved' : 'Signed in') : r.signedIn === false ? (r.id === 'hf' ? 'No token' : 'Signed out') : 'Unknown';
  let btns = '';
  let cmds = '';
  if (r.id === 'hf') {
    btns = r.signedIn
      ? `<button type="button" data-lg="hf" data-act="logout">Remove token</button>`
      : `<button type="button" data-lg="hf" data-act="login">Add token</button>`;
    if (!r.signedIn) cmds = `<div class="lg-cmd"><small>Make a free <b>Read</b> token at</small><a href="${esc(r.tokenUrl)}" target="_blank">${esc(r.tokenUrl)}</a></div>
      <div class="lg-token hidden" id="lgHfRow"><input type="password" id="lgHfToken" placeholder="hf_…" autocomplete="off" /><button type="button" id="lgHfSave">Save</button></div>`;
  } else if (!r.installed) {
    btns = `<button type="button" data-lg="${r.id}" data-act="install">Install</button>`;
    cmds = lgCmd('Run in PowerShell to install:', r.installCmd) + lgCmd('Then sign in with:', r.loginCmd);
  } else if (r.signedIn === true) {
    btns = `<button type="button" data-lg="${r.id}" data-act="logout">Sign out</button>`;
  } else {
    btns = `<button type="button" class="primary" data-lg="${r.id}" data-act="login">Sign in</button>`
      + (r.signedIn === null ? ` <button type="button" data-lg="${r.id}" data-act="logout">Sign out</button>` : '');
    cmds = lgCmd('Or run in a terminal:', r.loginCmd) + (r.loginNote ? `<small class="lg-note">${esc(r.loginNote)}</small>` : '');
  }
  return `<div class="lg-row" data-state="${state}">
    <div class="lg-head"><span class="lg-dot"></span><b>${esc(r.name)}</b><small>${esc(r.app)}</small><span class="lg-word">${word}</span><div class="spacer"></div>${btns}</div>
    ${r.detail ? `<small class="lg-detail">${esc(r.detail)}</small>` : ''}${cmds}</div>`;
}

async function lgRefresh(quiet) {
  const box = $('#loginList');
  if (!box) return;
  if (!quiet) box.innerHTML = '<small class="lg-detail">Checking sign-ins…</small>';
  try {
    const rows = await api.logins.status();
    box.innerHTML = rows.map(lgRow).join('');
    const missing = rows.filter((r) => r.id !== 'hf' && r.signedIn !== true).length;
    $('#loginSummary').textContent = missing ? `${missing} not connected` : 'All connected';
    return rows;
  } catch (e) {
    box.innerHTML = `<small class="lg-detail bad">${esc(e.message || e)}</small>`;
  }
}

// After a sign-in window opens, re-check every 5 s for 3 minutes (while Settings is open).
function lgWatch() {
  clearInterval(lgPoll);
  let n = 0;
  lgPoll = setInterval(() => {
    if (!$('#settings').open || ++n > 36) return clearInterval(lgPoll);
    lgRefresh(true);
  }, 5000);
}

$('#loginList').addEventListener('click', async (e) => {
  const copy = e.target.closest('[data-copy]');
  if (copy) {
    await navigator.clipboard.writeText(copy.dataset.copy);
    copy.textContent = 'Copied';
    setTimeout(() => (copy.textContent = 'Copy'), 1500);
    return;
  }
  if (e.target.id === 'lgHfSave') {
    const t = $('#lgHfToken').value.trim();
    if (!t) return;
    state.settings = await api.setSettings({ hfToken: t });
    return lgRefresh(true);
  }
  const b = e.target.closest('[data-lg]');
  if (!b) return;
  const { lg: id, act } = b.dataset;
  if (id === 'hf') {
    if (act === 'login') { $('#lgHfRow').classList.remove('hidden'); $('#lgHfToken').focus(); return; }
    state.settings = await api.setSettings({ hfToken: '' });
    return lgRefresh(true);
  }
  b.disabled = true;
  const was = b.textContent;
  b.textContent = act === 'logout' ? 'Signing out…' : 'Opening…';
  try {
    const r = await api.logins.act(id, act);
    $('#loginNote').textContent = r.note || '';
    if (r.opened) lgWatch();
    else await lgRefresh(true);
  } catch (err) {
    $('#loginNote').textContent = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  } finally {
    b.disabled = false;
    b.textContent = was;
  }
});
$('#loginRefresh').onclick = () => lgRefresh(false);

// Check whenever Settings opens.
new MutationObserver(() => { if ($('#settings').open) { $('#loginNote').textContent = ''; lgRefresh(false); } else clearInterval(lgPoll); })
  .observe($('#settings'), { attributes: true, attributeFilter: ['open'] });
