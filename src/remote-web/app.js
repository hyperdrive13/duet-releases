/* Duet Remote: the phone side. Pair with a code, read and continue chats, start new ones, stop a reply.
   Everything goes to the Duet on your PC (same origin). The device cookie set at pairing signs each request; the
   token is also kept here and sent as a Bearer header, because an iPhone home-screen app has its own cookie store
   (a cookie from Safari doesn't carry over, and iOS may clear it). */
'use strict';
const $ = (s) => document.querySelector(s);
const state = { chatId: null, chats: [], status: null, etag: '', chat: null, timer: 0, paired: false, offline: false, fails: 0 };
const NAMES = { local: 'Local', claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok' };
const TOKEN_KEY = 'duetToken';
const token = () => { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch { return ''; } };

function headers(extra = {}) {
  const h = { ...extra };
  const t = token();
  if (t) h.authorization = `Bearer ${t}`;
  return h;
}
async function api(method, p, body) {
  const h = headers(body ? { 'content-type': 'application/json', 'x-duet': '1' } : (method === 'POST' ? { 'x-duet': '1' } : {}));
  const r = await fetch(p, { method, headers: h, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin', cache: 'no-store' });
  if (r.status === 401) { unpaired(); throw Object.assign(new Error('Not paired'), { unpaired: true }); }
  let j = null; try { j = await r.json(); } catch { /* empty */ }
  if (!r.ok) throw new Error(j?.error || `Duet answered ${r.status}`);
  return j;
}

// ---------- text: escaped, then a little markdown (code blocks, inline code, bold, paragraphs) ----------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function md(text) {
  const parts = String(text || '').split(/```[^\n]*\n?/);
  return parts.map((p, i) => {
    if (i % 2) return `<pre><button type="button" class="copy" data-copy>Copy</button><code>${esc(p.replace(/\n$/, ''))}</code></pre>`;
    return esc(p).split(/\n{2,}/).filter((x) => x.trim()).map((para) => `<p>${para
      .replace(/`([^`\n]+)`/g, '<code>$1</code>')
      .replace(/^#{1,6} +(.+)$/gm, '<b>$1</b>')
      .replace(/^ *[-*•] +(.+)$/gm, '<span class="li">$1</span>')
      .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
      .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?]|$)/gm, '$1<i>$2</i>')
      .replace(/\n/g, '<br>')
      .replace(/(<\/b>|<\/span>)<br>(?=<span class="li">)/g, '$1')
      .replace(/(<span class="li">.*?<\/span>)<br>/g, '$1')}</p>`).join('');
  }).join('');
}
// Markdown of finished replies is kept, so a poll only re-renders the entry that is still being written.
const mdCache = new Map(); // entry key -> { text, html }
function mdFor(key, text) {
  const c = mdCache.get(key);
  if (c && c.text === text) return c.html;
  const html = md(text);
  mdCache.set(key, { text, html });
  if (mdCache.size > 400) mdCache.delete(mdCache.keys().next().value);
  return html;
}

// ---------- views ----------
// iPhone/iPad in Safari (not yet opened from the home screen): show how to add it as an app.
const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const STANDALONE = window.navigator.standalone === true || !!window.matchMedia?.('(display-mode: standalone)').matches;
const TOUCH = !!window.matchMedia?.('(pointer: coarse)').matches;
function hideSplash() { const s = $('#splash'); if (s && !s.classList.contains('gone')) { s.classList.add('gone'); setTimeout(() => s.remove(), 300); } }
function view(name) {
  hideSplash();
  for (const v of ['pairView', 'offlineView', 'appView']) $(`#${v}`).classList.toggle('hidden', v !== name);
}
function showPair() { clearTimeout(state.timer); view('pairView'); $('#iosHint')?.classList.toggle('hidden', !(IS_IOS && !STANDALONE)); }
function showApp() { view('appView'); }
function showOffline(msg) { clearTimeout(state.timer); view('offlineView'); if (msg) $('#offlineMsg').textContent = msg; }
// Not paired (any more): stop polling and forget the stored sign-in and chat.
function unpaired() {
  state.paired = false;
  clearTimeout(state.timer);
  try { localStorage.removeItem(TOKEN_KEY); localStorage.removeItem('duetChat'); } catch { /* private mode */ }
  showPair();
}
function drawer(open) { $('#drawer').classList.toggle('open', open); $('#drawer').setAttribute('aria-hidden', String(!open)); $('#scrim').classList.toggle('hidden', !open); }

function renderStatus() {
  const s = state.status; if (!s) return;
  const ready = s.local?.ready;
  const hasLocal = s.models.some((m) => m.id === 'local');
  $('#powerBar').classList.toggle('hidden', !(hasLocal && s.local?.off));
  $('#powerBtn').disabled = !!s.local?.loading;
  $('#powerBtn').textContent = s.local?.loading ? 'Starting…' : 'Turn it on';
  $('#pcStatus').innerHTML = state.offline
    ? `<span class="dot off"></span>${esc(s.name)} · can't reach your PC, retrying…`
    : `<span class="dot ${ready ? 'ok' : ''}"></span>${esc(s.name)} · local model ${ready ? 'ready' : s.local?.loading ? 'starting' : 'off'}${s.helper?.ready ? ' · helper ready' : ''}`;
  $('#pcName').textContent = s.name;
  $('#pcModels').textContent = `Duet ${s.version || ''} · ${s.models.map((m) => m.name).join(', ')}`;
  const sel = $('#mode'); const keep = sel.value || localStorage.getItem('duetMode') || 'local';
  const opts = s.models.map((m) => [m.id, m.name]);
  if (opts.length >= 2) opts.push(['all', 'All']);
  const html = opts.map(([v, n]) => `<option value="${esc(v)}">${esc(n)}</option>`).join('');
  if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; } // don't close an open picker every poll
  sel.value = opts.some(([v]) => v === keep) ? keep : opts[0]?.[0] || 'local';
}
function setOffline(on) {
  if (state.offline === on) return;
  state.offline = on;
  renderStatus();
}

function renderList() {
  $('#chatList').innerHTML = state.chats.map((c) => `<button data-id="${esc(c.id)}" class="${c.id === state.chatId ? 'active' : ''} ${c.running ? 'run' : ''}">${esc(c.title || 'New chat')}</button>`).join('') || '<small class="empty">No chats yet</small>';
}

// One block per turn, keyed: a poll replaces only the turns whose content changed (usually just the one being
// written), so text you selected in an earlier turn stays selected and long chats stay smooth.
function renderChat() {
  const c = state.chat;
  const log = $('#log');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  $('#chatTitle').textContent = c?.title || 'New chat';
  if (!c || !Array.isArray(c.turns) || !c.turns.length) {
    log.innerHTML = '<p class="empty">Ask anything. Duet answers on your PC.</p>';
    log.dataset.chat = '';
  } else {
    if (log.dataset.chat !== c.id) { log.innerHTML = ''; log.dataset.chat = c.id; }
    log.querySelector(':scope > .empty')?.remove();
    const keep = new Set();
    c.turns.forEach((t, ti) => {
      const key = t.id || `t${ti}`;
      keep.add(key);
      const html = `<div class="you">${esc(t.prompt)}</div>` + (t.entries || []).map((e, ei) => {
        const live = e.status === 'running' || e.status === 'queued';
        const st = e.status === 'error' ? '<span class="st err">failed</span>' : e.status === 'stopped' ? '<span class="st">stopped</span>' : '';
        return `<div class="reply"><div class="who">${esc(e.label || NAMES[e.model] || e.model)}${st}</div><div class="body ${live ? 'typing' : ''}">${mdFor(`${key}:${e.id || ei}`, e.text)}${e.error ? `<p class="err">${esc(e.error)}</p>` : ''}</div></div>`;
      }).join('');
      let node = log.querySelector(`:scope > [data-turn="${CSS.escape(key)}"]`);
      if (!node) { node = document.createElement('div'); node.className = 'turn'; node.dataset.turn = key; log.appendChild(node); }
      if (node._html !== html) { node.innerHTML = html; node._html = html; }
    });
    for (const n of [...log.querySelectorAll(':scope > [data-turn]')]) if (!keep.has(n.dataset.turn)) n.remove();
  }
  const running = !!c?.running;
  $('#sendBtn').classList.toggle('hidden', running);
  $('#stopBtn').classList.toggle('hidden', !running);
  const live = running ? 'Duet is answering…' : '';
  if ($('#liveStatus').textContent !== live) $('#liveStatus').textContent = live;
  if (atBottom) log.scrollTop = log.scrollHeight;
}

// ---------- data ----------
async function loadStatus() { state.status = await api('GET', '/api/status'); renderStatus(); }
async function loadChats() { state.chats = await api('GET', '/api/chats'); renderList(); }
async function loadChat() {
  const id = state.chatId;
  if (!id) { state.chat = null; renderChat(); return; }
  const r = await fetch(`/api/chats/${encodeURIComponent(id)}`, { headers: headers(state.etag ? { 'if-none-match': state.etag } : {}), credentials: 'same-origin', cache: 'no-store' });
  if (id !== state.chatId) return; // you opened another chat while this was loading: drop the stale answer
  if (r.status === 401) return unpaired();
  if (r.status === 304) return;
  if (r.status === 404) { state.chatId = null; state.chat = null; renderChat(); return; }
  if (!r.ok) throw new Error(`Duet answered ${r.status}`);
  const j = await r.json();
  if (id !== state.chatId || !j || !Array.isArray(j.turns)) return;
  state.etag = r.headers.get('etag') || '';
  state.chat = j;
  renderChat();
}
// Fast while a reply is coming in, slow otherwise; pauses while the app is in the background, and stops for good
// once the phone is unpaired. When the PC can't be reached, it says so and retries with a growing wait.
async function tick() {
  clearTimeout(state.timer);
  if (document.hidden || !state.paired) return;
  let ok = true;
  try { await loadChat(); } catch (e) { if (e.unpaired) return; ok = false; }
  if (!state.paired) return;
  const fast = state.chat?.running;
  if (!fast) { try { await Promise.all([loadChats(), loadStatus()]); } catch (e) { if (e.unpaired) return; ok = false; } }
  if (!state.paired) return;
  state.fails = ok ? 0 : state.fails + 1;
  setOffline(!ok);
  const wait = !ok ? Math.min(30000, 2000 * 2 ** Math.min(4, state.fails - 1)) : fast ? 1000 : 5000;
  state.timer = setTimeout(tick, wait);
}
function openChat(id) { state.chatId = id; state.etag = ''; state.chat = null; try { localStorage.setItem('duetChat', id || ''); } catch { /* private mode */ } renderList(); renderChat(); drawer(false); tick(); }

// ---------- actions ----------
$('#composer').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('#input').value.trim();
  if (!text) return;
  const mode = $('#mode').value;
  try { localStorage.setItem('duetMode', mode); } catch { /* private mode */ }
  $('#sendBtn').disabled = true;
  try {
    const r = await api('POST', '/api/ask', { chatId: state.chatId, text, mode });
    $('#input').value = ''; autosize();
    if (r.chatId !== state.chatId) openChat(r.chatId); else { state.etag = ''; tick(); }
  } catch (err) {
    // The draft stays in the box; say why it didn't go.
    if (!err.unpaired) { setOffline(true); alert(err.message === 'Load failed' || err.message === 'Failed to fetch' ? "Couldn't reach your PC. Your message is still in the box." : err.message); }
  } finally { $('#sendBtn').disabled = false; }
};
$('#powerBtn').onclick = async () => { $('#powerBtn').disabled = true; $('#powerBtn').textContent = 'Starting…'; try { await api('POST', '/api/power'); } catch (e) { if (!e.unpaired) alert(e.message); } setTimeout(() => loadStatus().catch(() => {}), 1500); };
$('#stopBtn').onclick = () => api('POST', '/api/stop', { chatId: state.chatId }).then(tick).catch(() => {});
// Enter sends on a phone keyboard (its key reads "send"); on a hardware keyboard Ctrl/Cmd+Enter sends, Enter is a new line.
$('#input').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.isComposing) return;
  if (e.ctrlKey || e.metaKey || (TOUCH && !e.shiftKey)) { e.preventDefault(); $('#composer').requestSubmit(); }
});
function autosize() { const t = $('#input'); t.style.height = 'auto'; t.style.height = `${Math.min(t.scrollHeight, window.innerHeight * 0.4)}px`; }
$('#input').addEventListener('input', autosize);
$('#menuBtn').onclick = () => drawer(true);
$('#scrim').onclick = () => drawer(false);
$('#newBtn').onclick = $('#drawerNew').onclick = () => openChat(null);
$('#chatList').onclick = (e) => { const b = e.target.closest('button[data-id]'); if (b) openChat(b.dataset.id); };
// In the Android app: open the app's list of saved PCs and settings.
if (window.DuetApp?.pcs) { $('#pcsBtn')?.classList.remove('hidden'); $('#pcsBtn').onclick = () => window.DuetApp.pcs(); }
$('#forgetBtn').onclick = async () => {
  if (!confirm('Unpair this phone from Duet?')) return;
  try { await api('POST', '/api/forget'); } catch { /* gone */ }
  if (window.DuetApp?.forget) window.DuetApp.forget(); else unpaired();
};
// Copy a code block.
$('#log').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-copy]'); if (!b) return;
  const code = b.parentElement.querySelector('code')?.textContent || '';
  try { await navigator.clipboard.writeText(code); b.textContent = 'Copied'; } catch { b.textContent = 'Copy failed'; }
  setTimeout(() => { b.textContent = 'Copy'; }, 1500);
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
$('#retryBtn').onclick = () => start();

// The on-screen keyboard: size the app to what is visible above it, so the header stays put and the message box
// stays above the keyboard (iOS Safari doesn't shrink the page for it).
if (window.visualViewport) {
  const fit = () => document.documentElement.style.setProperty('--vvh', `${Math.round(window.visualViewport.height)}px`);
  window.visualViewport.addEventListener('resize', fit);
  fit();
}

$('#pairForm').onsubmit = async (e) => {
  e.preventDefault();
  $('#pairMsg').textContent = '';
  try {
    const r = await api('POST', '/api/pair', { code: $('#pairCode').value, name: $('#pairName').value || (IS_IOS ? 'iPhone' : 'Phone browser') });
    if (r?.token) { try { localStorage.setItem(TOKEN_KEY, r.token); } catch { /* private mode: the cookie still works */ } }
    start();
  } catch (err) { $('#pairMsg').textContent = err.unpaired ? 'That code was not accepted.' : err.message; }
};

// A pairing link or QR code from Duet (Settings -> Phone) ends in #pair=CODE: fill the code in and drop it from the address.
function takePairLink() {
  const m = /^#pair=([A-Za-z0-9]{8,9})$/.exec(location.hash || '');
  if (!m) return;
  $('#pairCode').value = m[1].toUpperCase();
  try { history.replaceState(null, '', location.pathname + location.search); } catch { /* ignore */ }
}

// Keep the app shell for when the PC can't be reached (see sw.js). Needs a trusted certificate, as with the Tailscale name.
if ('serviceWorker' in navigator && window.isSecureContext) {
  window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

async function start() {
  takePairLink();
  try { await loadStatus(); } catch (e) {
    if (e.unpaired) return; // the pairing screen is up
    // Can't reach the PC (asleep, Duet closed, another network): say so, with a retry, instead of a blank screen.
    return showOffline();
  }
  state.paired = true;
  state.fails = 0;
  setOffline(false);
  showApp();
  try { state.chatId = localStorage.getItem('duetChat') || null; } catch { state.chatId = null; }
  await loadChats().catch(() => {});
  if (state.chatId && !state.chats.some((c) => c.id === state.chatId)) state.chatId = null;
  renderList();
  await loadChat().catch(() => {}); // the first load happens even if the page starts in the background
  tick();
}
start();
