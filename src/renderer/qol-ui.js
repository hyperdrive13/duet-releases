/* Quality-of-life: retry a message with another model, text size (Ctrl + / Ctrl - / Ctrl 0 / Ctrl+wheel),
   and chat titles named by the model after the first reply. Loaded after app.js. */
'use strict';

// ---------- retry with another model ----------
let retryMenu = null;
function closeRetryMenu() { retryMenu?.remove(); retryMenu = null; }

function openRetryMenu(turn, anchor) {
  closeRetryMenu();
  const chat = state.chats.find((c) => c.turns.includes(turn));
  if (!chat) return;
  const options = [];
  options.push({ label: 'Same again', mode: turn.mode, participants: turn.participants });
  const on = (state.settings?.enabledModels || ['claude', 'gemini', 'local']);
  for (const m of PART_ORDER.filter((x) => on.includes(x))) {
    if (m === 'local' && !state.localReady) continue;
    if (turn.mode === m) continue;
    options.push({ label: `Ask ${NAMES[m]} instead`, mode: m, dot: m });
  }
  const all = PART_ORDER.filter((x) => on.includes(x) && (x !== 'local' || state.localReady));
  if (all.length >= 2 && (turn.mode !== 'collaborate' || (turn.participants || []).length !== all.length)) {
    options.push({ label: `Ask ${all.length === 2 ? 'both' : `all ${all.length}`} together`, mode: 'collaborate', participants: all, dots: all });
  }
  const busy = state.busy.has(chat.id);
  retryMenu = document.createElement('div');
  retryMenu.className = 'retry-menu';
  retryMenu.setAttribute('role', 'menu');
  retryMenu.innerHTML = (busy ? '<div class="retry-note">Wait for the current reply to finish.</div>' : '') +
    options.map((o, i) => `<button role="menuitem" data-i="${i}"${busy ? ' disabled' : ''}>${o.dots ? dotsFor(o.dots) : o.dot ? `<i class="dot ${o.dot}"></i>` : '<span class="retry-ico">↻</span>'}${esc(o.label)}</button>`).join('');
  document.body.appendChild(retryMenu);
  const r = anchor.getBoundingClientRect();
  const h = retryMenu.offsetHeight;
  retryMenu.style.left = `${Math.min(r.left, window.innerWidth - retryMenu.offsetWidth - 8)}px`;
  retryMenu.style.top = `${r.bottom + 6 + h > window.innerHeight ? r.top - h - 6 : r.bottom + 6}px`;
  retryMenu.querySelectorAll('button').forEach((b) => (b.onclick = () => { const o = options[b.dataset.i]; closeRetryMenu(); retryTurn(chat, turn, o); }));
  retryMenu.querySelector('button:not([disabled])')?.focus();
}
document.addEventListener('mousedown', (e) => { if (retryMenu && !retryMenu.contains(e.target) && !e.target.closest('[data-act="retry"]')) closeRetryMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && retryMenu) closeRetryMenu(); });

async function retryTurn(chat, turn, o) {
  if (state.busy.has(chat.id)) { toast('Wait for the current reply to finish.'); return; }
  stick = true;
  try {
    const res = await api.send({
      chatId: chat.id, mode: o.mode, prompt: turn.prompt,
      rounds: o.mode === 'collaborate' ? (turn.mode === 'collaborate' ? turn.rounds : state.rounds) : state.rounds,
      participants: o.participants || ['claude', 'gemini'],
      files: (turn.attachments || []).map((a) => a.file),
    });
    if (!chat.turns.some((t) => t.id === res.turn.id)) { chat.turns.push(res.turn); if (chat.id === state.currentId) renderThread(); }
    state.busy.set(chat.id, res.turnId);
    renderSidebar();
    updateComposer();
    autoScroll(true);
  } catch (err) {
    toast(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
}

// ---------- text size ----------
let zoom = 1;
api.getSettings().then((s) => { zoom = Number(s.zoom) || 1; renderZoom(); });
function renderZoom() { const el = $('#zoomVal'); if (el) el.textContent = `${Math.round(zoom * 100)}%`; }
// The new size counts at once (fast wheel or touchpad-pinch steps used to all start from the same old value) and is
// applied and saved once the steps stop.
let zoomTimer = null;
function setZoom(z, announce = true) {
  zoom = Math.round(Math.min(1.75, Math.max(0.7, Number(z) || 1)) * 100) / 100; // the limits main.js uses
  renderZoom();
  clearTimeout(zoomTimer);
  zoomTimer = setTimeout(async () => {
    zoom = await api.setZoom(zoom);
    renderZoom();
    if (announce) toast(`Text size ${Math.round(zoom * 100)}%`);
  }, 90);
}
document.addEventListener('keydown', (e) => {
  if (!e.ctrlKey || e.altKey) return;
  if (e.key === '=' || e.key === '+') { e.preventDefault(); setZoom(zoom + 0.1); }
  else if (e.key === '-' || e.key === '_') { e.preventDefault(); setZoom(zoom - 0.1); }
  else if (e.key === '0') { e.preventDefault(); setZoom(1); }
});
window.addEventListener('wheel', (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  setZoom(zoom + (e.deltaY < 0 ? 0.1 : -0.1));
}, { passive: false });
$('#zoomDown').onclick = () => setZoom(zoom - 0.1, false);
$('#zoomUp').onclick = () => setZoom(zoom + 0.1, false);
$('#zoomReset').onclick = () => setZoom(1, false);

// ---------- chat titles from the first reply ----------
$('#autoTitles').onchange = async (e) => { state.settings = await api.setSettings({ autoTitles: e.target.checked }); };
$('#suggestNext').onchange = async (e) => { state.settings = await api.setSettings({ suggestNext: e.target.checked }); showSuggestion(); };
$('#openSettings').addEventListener('click', async () => { const s = await api.getSettings(); $('#autoTitles').checked = s.autoTitles !== false; $('#suggestNext').checked = s.suggestNext !== false; zoom = Number(s.zoom) || 1; renderZoom(); });
api.onTurnEvent((ev) => {
  if (ev.type !== 'chat-renamed') return;
  const c = state.chats.find((x) => x.id === ev.chatId);
  if (!c) return;
  c.title = ev.title;
  c.autoTitled = true;
  renderSidebar();
  if (c.id === state.currentId) renderTitle();
});
