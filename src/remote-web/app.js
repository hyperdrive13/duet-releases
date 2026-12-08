/* Duet Remote: the phone side. Pair with a code, read and continue chats, start new ones, stop a reply.
   Everything goes to the Duet on your PC (same origin); a device cookie set at pairing signs each request. */
'use strict';
const $ = (s) => document.querySelector(s);
const state = { chatId: null, chats: [], status: null, etag: '', chat: null, timer: 0 };
const NAMES = { local: 'Local', claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok' };

async function api(method, p, body) {
  const r = await fetch(p, { method, headers: body ? { 'content-type': 'application/json', 'x-duet': '1' } : (method === 'POST' ? { 'x-duet': '1' } : {}), body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin', cache: 'no-store' });
  if (r.status === 401) { showPair(); throw new Error('Not paired'); }
  let j = null; try { j = await r.json(); } catch { /* empty */ }
  if (!r.ok) throw new Error(j?.error || `Duet answered ${r.status}`);
  return j;
}

// ---------- text: escaped, then a little markdown (code blocks, inline code, bold, paragraphs) ----------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function md(text) {
  const parts = String(text || '').split(/```[^\n]*\n?/);
  return parts.map((p, i) => {
    if (i % 2) return `<pre><code>${esc(p.replace(/\n$/, ''))}</code></pre>`;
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

// ---------- views ----------
function showPair() { clearTimeout(state.timer); $('#appView').classList.add('hidden'); $('#pairView').classList.remove('hidden'); }
function showApp() { $('#pairView').classList.add('hidden'); $('#appView').classList.remove('hidden'); }
function drawer(open) { $('#drawer').classList.toggle('open', open); $('#drawer').setAttribute('aria-hidden', String(!open)); $('#scrim').classList.toggle('hidden', !open); }

function renderStatus() {
  const s = state.status; if (!s) return;
  const ready = s.local?.ready;
  const hasLocal = s.models.some((m) => m.id === 'local');
  $('#powerBar').classList.toggle('hidden', !(hasLocal && s.local?.off));
  $('#powerBtn').disabled = !!s.local?.loading;
  $('#powerBtn').textContent = s.local?.loading ? 'Starting…' : 'Turn it on';
  $('#pcStatus').innerHTML = `<span class="dot ${ready ? 'ok' : ''}"></span>${esc(s.name)} · local model ${ready ? 'ready' : s.local?.loading ? 'starting' : 'off'}${s.helper?.ready ? ' · helper ready' : ''}`;
  $('#pcName').textContent = s.name;
  $('#pcModels').textContent = `Duet ${s.version || ''} · ${s.models.map((m) => m.name).join(', ')}`;
  const sel = $('#mode'); const keep = sel.value || localStorage.getItem('duetMode') || 'local';
  const opts = s.models.map((m) => [m.id, m.name]);
  if (opts.length >= 2) opts.push(['all', 'All']);
  sel.innerHTML = opts.map(([v, n]) => `<option value="${esc(v)}">${esc(n)}</option>`).join('');
  sel.value = opts.some(([v]) => v === keep) ? keep : opts[0]?.[0] || 'local';
}

function renderList() {
  $('#chatList').innerHTML = state.chats.map((c) => `<button data-id="${esc(c.id)}" class="${c.id === state.chatId ? 'active' : ''} ${c.running ? 'run' : ''}">${esc(c.title || 'New chat')}</button>`).join('') || '<small class="empty">No chats yet</small>';
}

function renderChat() {
  const c = state.chat;
  const log = $('#log');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  $('#chatTitle').textContent = c?.title || 'New chat';
  if (!c || !c.turns.length) { log.innerHTML = '<p class="empty">Ask anything. Duet answers on your PC.</p>'; }
  else {
    log.innerHTML = c.turns.map((t) => `<div class="you">${esc(t.prompt)}</div>` + t.entries.map((e) => {
      const live = e.status === 'running' || e.status === 'queued';
      const st = e.status === 'error' ? '<span class="st err">failed</span>' : e.status === 'stopped' ? '<span class="st">stopped</span>' : '';
      return `<div class="reply"><div class="who">${esc(e.label || NAMES[e.model] || e.model)}${st}</div><div class="body ${live ? 'typing' : ''}">${md(e.text)}${e.error ? `<p class="err">${esc(e.error)}</p>` : ''}</div></div>`;
    }).join('')).join('');
  }
  const running = !!c?.running;
  $('#sendBtn').classList.toggle('hidden', running);
  $('#stopBtn').classList.toggle('hidden', !running);
  if (atBottom) log.scrollTop = log.scrollHeight;
}

// ---------- data ----------
async function loadStatus() { state.status = await api('GET', '/api/status'); renderStatus(); }
async function loadChats() { state.chats = await api('GET', '/api/chats'); renderList(); }
async function loadChat() {
  if (!state.chatId) { state.chat = null; renderChat(); return; }
  const r = await fetch(`/api/chats/${encodeURIComponent(state.chatId)}`, { headers: state.etag ? { 'if-none-match': state.etag } : {}, credentials: 'same-origin', cache: 'no-store' });
  if (r.status === 401) return showPair();
  if (r.status === 304) return;
  if (r.status === 404) { state.chatId = null; state.chat = null; renderChat(); return; }
  state.etag = r.headers.get('etag') || '';
  state.chat = await r.json();
  renderChat();
}
// Fast while a reply is coming in, slow otherwise; pauses while the app is in the background.
async function tick() {
  clearTimeout(state.timer);
  if (document.hidden) return;
  try { await loadChat(); } catch { /* offline: try again */ }
  const fast = state.chat?.running;
  if (!fast) { try { await Promise.all([loadChats(), loadStatus()]); } catch { /* offline */ } }
  state.timer = setTimeout(tick, fast ? 1000 : 5000);
}
function openChat(id) { state.chatId = id; state.etag = ''; state.chat = null; localStorage.setItem('duetChat', id || ''); renderList(); renderChat(); drawer(false); tick(); }

// ---------- actions ----------
$('#composer').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('#input').value.trim();
  if (!text) return;
  const mode = $('#mode').value;
  localStorage.setItem('duetMode', mode);
  $('#sendBtn').disabled = true;
  try {
    const r = await api('POST', '/api/ask', { chatId: state.chatId, text, mode });
    $('#input').value = ''; autosize();
    if (r.chatId !== state.chatId) openChat(r.chatId); else { state.etag = ''; tick(); }
  } catch (err) { alert(err.message); }
  finally { $('#sendBtn').disabled = false; }
};
$('#powerBtn').onclick = async () => { $('#powerBtn').disabled = true; $('#powerBtn').textContent = 'Starting…'; try { await api('POST', '/api/power'); } catch (e) { alert(e.message); } setTimeout(() => loadStatus().catch(() => {}), 1500); };
$('#stopBtn').onclick = () => api('POST', '/api/stop', { chatId: state.chatId }).then(tick).catch(() => {});
$('#input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#composer').requestSubmit(); });
function autosize() { const t = $('#input'); t.style.height = 'auto'; t.style.height = `${Math.min(t.scrollHeight, window.innerHeight * 0.4)}px`; }
$('#input').addEventListener('input', autosize);
$('#menuBtn').onclick = () => drawer(true);
$('#scrim').onclick = () => drawer(false);
$('#newBtn').onclick = $('#drawerNew').onclick = () => openChat(null);
$('#chatList').onclick = (e) => { const b = e.target.closest('button[data-id]'); if (b) openChat(b.dataset.id); };
$('#forgetBtn').onclick = async () => { if (!confirm('Unpair this phone from Duet?')) return; try { await api('POST', '/api/forget'); } catch { /* gone */ } if (window.DuetApp?.forget) window.DuetApp.forget(); else showPair(); };
document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });

$('#pairForm').onsubmit = async (e) => {
  e.preventDefault();
  $('#pairMsg').textContent = '';
  try {
    await api('POST', '/api/pair', { code: $('#pairCode').value, name: $('#pairName').value || 'Phone browser' });
    start();
  } catch (err) { $('#pairMsg').textContent = err.message; }
};

async function start() {
  try { await loadStatus(); } catch { return; }
  showApp();
  state.chatId = localStorage.getItem('duetChat') || null;
  await loadChats().catch(() => {});
  if (state.chatId && !state.chats.some((c) => c.id === state.chatId)) state.chatId = null;
  renderList();
  await loadChat().catch(() => {}); // the first load happens even if the page starts in the background
  tick();
}
start();
