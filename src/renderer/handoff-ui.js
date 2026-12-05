/* Hand-off panel (left rail → Hand-off): when a paid model's subscription runs low, its work moves to the local model.
   Per-model hand-off levels over live usage meters, "hand this chat to the local model" for the open chat,
   briefs Claude Code dropped in the inbox, and a history of hand-offs. Top-level names start with "ho". */
'use strict';

const hoDlg = $('#handoffDlg');
const HO_MODELS = ['claude', 'gemini', 'chatgpt', 'grok'];
let hoData = null;

const hoAgo = (t) => {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
};

/** The highest known usage for a model: reported windows (Claude, ChatGPT) or today's budget (set or estimated). */
function hoUsage(m) {
  const l = hoData.limits || {};
  const rows = (l.models?.[m]?.windows || []).map((w) => ({ label: w.label === '5-hour' ? '5-hour limit' : w.label === 'weekly' ? 'weekly limit' : `${w.label} limit`, pct: w.pct, resets: w.resetsAt }));
  const b = l.budgets?.[m];
  if (b?.budget) rows.push({ label: b.estimated ? 'today (estimated limit)' : "today's budget", pct: b.pct, note: `${b.used.toLocaleString()} of ${b.budget.toLocaleString()} tokens` });
  return rows;
}

function hoModelCard(m) {
  const lvl = hoData.levels[m];
  const cap = hoData.capacity?.[m] || {};
  const rows = hoUsage(m);
  const top = rows.reduce((a, r) => Math.max(a, r.pct), 0);
  const handing = cap.over || (lvl && top >= lvl);
  const state = !hoData.enabled.includes(m) ? 'Not switched on' : handing ? 'Handing off to the local model' : rows.length ? 'Working normally' : 'No usage reported yet';
  const meters = rows.length ? rows.map((r) => {
    const p = Math.max(0, Math.min(100, r.pct));
    return `<div class="ho-meter ${p >= (lvl || 101) ? 'over' : p >= (lvl || 100) - 10 ? 'near' : ''}">
      <div class="ho-mtop"><span>${esc(r.label)}</span><span>${Math.round(r.pct)}%${r.resets ? ` · resets ${lmReset(r.resets)}` : r.note ? ` · ${esc(r.note)}` : ''}</span></div>
      <div class="ho-bar"><i style="width:${p}%"></i>${lvl ? `<b class="ho-mark" style="left:${lvl}%" title="Hand-off at ${lvl}%"></b>` : ''}</div></div>`;
  }).join('') : `<small class="ho-muted">${m === 'claude' || m === 'chatgpt' ? 'Shows after its next reply.' : 'Shows once it has a daily budget (Models → Limits) or has run out once.'}</small>`;
  return `<div class="ho-card" data-state="${handing ? 'over' : 'ok'}">
    <div class="ho-chead"><b>${esc(NAMES[m])}</b><span class="ho-state">${esc(state)}</span></div>
    ${meters}
    <label class="ho-level">Hand off at <input type="range" min="0" max="100" step="5" value="${lvl}" data-level="${m}" /><output>${lvl ? `${lvl}%` : 'only when out'}</output></label>
    ${cap.until && cap.until > Date.now() ? `<small class="ho-muted">Skipped until ${new Date(cap.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}: ${esc(cap.reason || '')}</small>` : ''}
  </div>`;
}

function hoChatBox() {
  const c = typeof currentChat === 'function' ? currentChat() : null;
  if (!c) return '<small class="ho-muted">Open a chat to hand it to the local model by hand.</small>';
  const pinned = hoData.pinned[c.id] || {};
  const any = HO_MODELS.some((m) => pinned[m]);
  return `<div class="ho-chat"><div><b>${esc(c.title)}</b><small class="ho-muted">${any ? 'The local model answers for: ' + HO_MODELS.filter((m) => pinned[m]).map((m) => NAMES[m]).join(', ') : 'Paid models answer normally until they reach their level.'}</small></div>
    ${any ? '<button type="button" id="hoGiveBack">Give it back</button>' : '<button type="button" class="primary" id="hoPinAll">Hand this chat to the local model now</button>'}</div>`;
}

function hoRender() {
  const d = hoData;
  $('#hoFailover').checked = d.failover;
  $('#hoLocalWarn').classList.toggle('hidden', d.localReady);
  $('#hoModels').innerHTML = HO_MODELS.filter((m) => d.enabled.includes(m) || hoUsage(m).length).map(hoModelCard).join('') || '<small class="ho-muted">No paid models are switched on.</small>';
  $('#hoChat').innerHTML = hoChatBox();
  $('#hoInboxDir').textContent = d.inboxDir;
  $('#hoInbox').innerHTML = d.inbox.length ? d.inbox.map((i) => `<div class="ho-item">
      <div class="ho-ihead"><b>${esc(i.title)}</b><small class="ho-muted">from ${esc(i.from)} · ${hoAgo(Date.parse(i.created) || Date.now())}</small></div>
      ${i.project ? `<small class="ho-muted">Project: ${esc(i.project)}</small>` : ''}
      <p class="ho-preview">${esc(i.preview)}${i.size > 280 ? '…' : ''}</p>
      <div class="ho-actions"><button type="button" class="primary" data-accept="${esc(i.file)}">Continue with the local model</button><button type="button" data-dismiss="${esc(i.file)}">Dismiss</button></div></div>`).join('')
    : '<small class="ho-muted">Nothing waiting. When Claude Code runs low, it writes a brief here with its handoff-to-duet skill.</small>';
  $('#hoLog').innerHTML = d.log.length ? d.log.map((h) => `<div class="ho-log"><span>${hoAgo(h.at)}</span><b>${esc(h.from === 'claude-code' ? 'Claude Code' : NAMES[h.from] || h.from)}</b> → local<span class="ho-muted">${esc(h.chatTitle || '')}</span><small class="ho-muted">${esc(h.reason)}${h.by === 'cached' ? ' · reused brief' : h.by === 'model' ? ` · brief ${Math.round(h.before / 1000)}k → ${Math.round(h.after / 1000)}k chars` : ''}</small></div>`).join('')
    : '<small class="ho-muted">No hand-offs yet.</small>';
  const n = d.inbox.length;
  const badge = $('#handoffCount');
  if (badge) badge.textContent = n ? String(n) : '';
}

async function hoLoad() {
  hoData = await api.handoff.status();
  hoRender();
}

async function openHandoff() {
  if (!hoDlg.open) hoDlg.showModal();
  await hoLoad();
}
$('#openHandoff').onclick = openHandoff;
$('#closeHandoff').onclick = () => hoDlg.close();
$('#hoFailover').onchange = async (e) => { await api.handoff.setFailover(e.target.checked); state.settings.failover = e.target.checked; };
$('#hoOpenInbox').onclick = () => api.handoff.openInbox();

hoDlg.addEventListener('input', (e) => {
  const r = e.target.closest('[data-level]');
  if (r) r.nextElementSibling.textContent = Number(r.value) ? `${r.value}%` : 'only when out';
});
hoDlg.addEventListener('change', async (e) => {
  const r = e.target.closest('[data-level]');
  if (!r) return;
  hoData.levels = await api.handoff.setLevel(r.dataset.level, Number(r.value));
  hoRender();
});
hoDlg.addEventListener('click', async (e) => {
  const t = e.target;
  try {
    if (t.id === 'hoPinAll' || t.id === 'hoGiveBack') {
      await api.handoff.pin(currentChat().id, 'all', t.id === 'hoPinAll');
      return hoLoad();
    }
    if (t.dataset.dismiss) { await api.handoff.dismiss(t.dataset.dismiss); return hoLoad(); }
    if (t.dataset.accept) {
      t.disabled = true;
      t.textContent = 'Starting…';
      const r = await api.handoff.accept(t.dataset.accept);
      state.chats = await api.listChats();
      hoDlg.close();
      selectChat(r.chatId);
      const chat = state.chats.find((c) => c.id === r.chatId);
      const res = await api.send({ chatId: r.chatId, mode: 'local', rounds: 1, prompt: r.prompt, participants: ['local'] });
      if (chat && res?.turn && !chat.turns.some((x) => x.id === res.turn.id)) chat.turns.push(res.turn);
      state.busy.set(r.chatId, res.turnId);
      renderAll();
    }
  } catch (err) {
    alert(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
});

// Live updates: a new brief in the inbox, a hand-off, or new usage figures.
api.onTurnEvent((ev) => {
  if (ev.type === 'handoff-inbox') {
    const n = (ev.items || []).length;
    const badge = $('#handoffCount');
    if (badge) badge.textContent = n ? String(n) : '';
    if (n && typeof toast === 'function') toast(`Claude Code handed off work: ${ev.items[0].title}. Open Hand-off to continue it.`, openHandoff);
  }
  if (hoDlg.open && ['handoff-inbox', 'handoff-changed', 'limits-changed', 'capacity-changed', 'usage-changed'].includes(ev.type)) hoLoad();
});
// The badge on start.
api.handoff.status().then((d) => { hoData = d; const b = $('#handoffCount'); if (b) b.textContent = d.inbox.length ? String(d.inbox.length) : ''; }).catch(() => {});
