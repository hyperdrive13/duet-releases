/* In a chat:
   - Find (Ctrl+F): every match in the open chat, with next / previous (Enter / Shift+Enter) and "3 of 12";
   - Copy on each debate message;
   - the clock time of each message, shown when you point at it (full date in its tooltip);
   - an unread dot on chats whose reply finished while you were elsewhere.
   Loaded after nav-ui.js. Top-level names start with "ct". */
'use strict';

// ---------- message times ----------
function ctWhen(ms) {
  const d = new Date(ms);
  const today = new Date().toDateString() === d.toDateString();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return today ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) })}, ${time}`;
}
const ctFull = (ms) => new Date(ms).toLocaleString([], { dateStyle: 'full', timeStyle: 'short' });

const _buildTurnForCt = buildTurn;
buildTurn = function (turn) {
  const el = _buildTurnForCt(turn);
  const wrap = el.querySelector('.user-msg');
  if (wrap && turn.createdAt && (turn.prompt || (turn.attachments || []).length)) {
    const t = document.createElement('time');
    t.className = 'msg-at';
    t.dateTime = new Date(turn.createdAt).toISOString();
    t.textContent = ctWhen(turn.createdAt);
    t.title = `Sent ${ctFull(turn.createdAt)}`;
    wrap.prepend(t);
  }
  return el;
};

const _renderEntryHeadForCt = renderEntryHead;
renderEntryHead = function (turn, entry, el) {
  _renderEntryHeadForCt(turn, entry, el);
  const head = el.querySelector('.msg-head');
  if (!head) return;
  if (entry.startedAt) {
    let at = head.querySelector('.at');
    if (!at) {
      at = document.createElement('time');
      at.className = 'at';
      head.insertBefore(at, head.querySelector('.time'));
    }
    at.dateTime = new Date(entry.startedAt).toISOString();
    at.textContent = ctWhen(entry.startedAt);
    at.title = `Started ${ctFull(entry.startedAt)}${entry.endedAt ? `\nFinished ${ctFull(entry.endedAt)}` : ''}`;
  }
  // Debate messages have no action row: a small Copy in the header.
  if (entry.kind === 'debate' && !head.querySelector('.d-copy')) {
    const b = document.createElement('button');
    b.className = 'd-copy';
    b.textContent = 'Copy';
    b.title = 'Copy this message';
    b.onclick = (ev) => {
      ev.stopPropagation();
      const cur = state.chats.flatMap((c) => c.turns).flatMap((t) => t.entries).find((x) => x.id === entry.id) || entry;
      navigator.clipboard.writeText(cur.text || el.querySelector('.md')?.innerText || '');
      b.textContent = 'Copied';
      setTimeout(() => (b.textContent = 'Copy'), 1200);
    };
    head.appendChild(b);
  }
};

// A reply that just finished: its tooltip gets the finish time too.
api.onTurnEvent((ev) => {
  if (ev.type !== 'entry-done' || !ev.entry?.startedAt) return;
  const at = entryEl(ev.entry.id)?.querySelector('.msg-head .at');
  if (at) at.title = `Started ${ctFull(ev.entry.startedAt)}${ev.entry.endedAt ? `\nFinished ${ctFull(ev.entry.endedAt)}` : ''}`;
});

// ---------- unread ----------
// When each chat's latest reply finished, and when you last had it open. Kept on this PC (localStorage).
// "since": replies that finished before Duet first kept track (this version installed) are never new. A date rather
// than a list of chats, because this script runs before the chats have loaded.
const CT_SEEN_KEY = 'duet.seen';
let ctSeen = null;
try { ctSeen = JSON.parse(localStorage.getItem(CT_SEEN_KEY) || 'null'); } catch { ctSeen = null; }
if (!ctSeen || typeof ctSeen !== 'object' || !ctSeen.since) ctSeen = { since: Date.now(), chats: {} };
ctSeen.chats ||= {};
const ctLastReply = (c) => {
  let t = 0;
  for (const turn of (c.turns || []).slice(-2)) {
    if (turn.status === 'running') continue;
    for (const e of turn.entries || []) if (e.endedAt > t) t = e.endedAt;
  }
  return t;
};
function ctSaveSeen() { try { localStorage.setItem(CT_SEEN_KEY, JSON.stringify(ctSeen)); } catch { /* full */ } }
const ctUnread = (c) => c.id !== state.currentId && !state.busy.has(c.id) && ctLastReply(c) > (ctSeen.chats[c.id] || ctSeen.since);
ctSaveSeen();

const _renderSidebarForCt = renderSidebar;
renderSidebar = function () {
  const cur = currentChat();
  if (cur) { const t = ctLastReply(cur); if (t > (ctSeen.chats[cur.id] || 0)) { ctSeen.chats[cur.id] = t; ctSaveSeen(); } }
  // Forget deleted chats (only once the chats have loaded). One lookup table and one save per redraw: with hundreds
  // of chats the old nested searches ran on every reply start and finish.
  const byId = new Map(state.chats.map((c) => [c.id, c]));
  if (state.chats.length) {
    let gone = false;
    for (const id of Object.keys(ctSeen.chats)) if (!byId.has(id)) { delete ctSeen.chats[id]; gone = true; }
    if (gone) ctSaveSeen();
  }
  _renderSidebarForCt();
  for (const item of document.querySelectorAll('#chatList .chat-item')) {
    const c = byId.get(item.dataset.id);
    if (!c || !ctUnread(c) || item.querySelector('.needs-ok')) continue;
    item.classList.add('unread');
    item.querySelector('.name').insertAdjacentHTML('afterend', '<i class="unread-dot" title="New reply"></i>');
    item.setAttribute('aria-label', `${c.title}, new reply`);
  }
};
renderSidebar();

// ---------- find in chat ----------
const ctBar = document.createElement('div');
ctBar.className = 'find-bar hidden';
ctBar.setAttribute('role', 'search');
ctBar.innerHTML = '<input type="text" id="findInput" placeholder="Find in this chat" aria-label="Find in this chat" spellcheck="false" />' +
  '<span class="find-count" id="findCount" aria-live="polite"></span>' +
  '<button class="icon-btn" id="findPrev" title="Previous (Shift+Enter)" aria-label="Previous match"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10l4-4 4 4"/></svg></button>' +
  '<button class="icon-btn" id="findNext" title="Next (Enter)" aria-label="Next match"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg></button>' +
  '<button class="icon-btn" id="findClose" title="Close (Esc)" aria-label="Close find">×</button>';
$('.main').insertBefore(ctBar, $('#scroller'));
const ctFind = { ranges: [], i: -1, q: '' };
const ctInput = $('#findInput');

function ctCollect() {
  const q = ctInput.value.trim().toLowerCase();
  ctFind.q = q;
  ctFind.ranges = [];
  if (q) {
    const walk = document.createTreeWalker($('#thread'), NodeFilter.SHOW_TEXT, {
      // Not the buttons and labels around messages: only what was said.
      acceptNode: (n) => (n.parentElement?.closest('.msg-actions, .msg-head, .edit-msg-btn, .msg-at, .copy-code, .code-lang, .round-sep, .tc-approve') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let n = walk.nextNode(); n && ctFind.ranges.length < 2000; n = walk.nextNode()) {
      const t = n.nodeValue.toLowerCase();
      for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + q.length)) {
        const r = new Range();
        r.setStart(n, i);
        r.setEnd(n, i + q.length);
        ctFind.ranges.push(r);
      }
    }
  }
}
function ctPaint() {
  if (!window.CSS?.highlights) return;
  CSS.highlights.delete('duet-find');
  CSS.highlights.delete('duet-find-current');
  const live = ctFind.ranges.filter((r) => r.startContainer.isConnected);
  if (live.length) CSS.highlights.set('duet-find', new Highlight(...live));
  const cur = ctFind.ranges[ctFind.i];
  if (cur?.startContainer.isConnected) CSS.highlights.set('duet-find-current', new Highlight(cur));
  const n = ctFind.ranges.length;
  $('#findCount').textContent = !ctFind.q ? '' : n ? `${ctFind.i + 1} of ${n}${n >= 2000 ? '+' : ''}` : 'No matches';
  ctBar.classList.toggle('none', !!ctFind.q && !n);
}
function ctShow(i) {
  const n = ctFind.ranges.length;
  if (!n) { ctFind.i = -1; ctPaint(); return; }
  ctFind.i = ((i % n) + n) % n;
  const r = ctFind.ranges[ctFind.i];
  // A match inside a closed debate or a folded message: open it first.
  let p = r.startContainer.parentElement;
  for (; p && p.id !== 'thread'; p = p.parentElement) {
    if (p.tagName === 'DETAILS' && !p.open) { p.open = true; if (p.classList.contains('debate')) p.dataset.userToggled = '1'; }
    if (p.classList.contains('collapsed')) p.classList.remove('collapsed');
  }
  stick = false;
  const box = r.getBoundingClientRect(), sc = scroller.getBoundingClientRect();
  if (box.top < sc.top + 40 || box.bottom > sc.bottom - 40) scroller.scrollTop += box.top - sc.top - sc.height / 3;
  ctPaint();
}
// The thread changed under the matches (a reply streaming in, another chat): look again, staying near the same place.
function ctRefresh(keepPlace) {
  const old = ctFind.i;
  ctCollect();
  ctFind.i = ctFind.ranges.length ? (keepPlace ? Math.min(Math.max(old, 0), ctFind.ranges.length - 1) : 0) : -1;
  ctPaint();
}
function ctStep(d) {
  if (ctFind.ranges.some((r) => !r.startContainer.isConnected) || ctInput.value.trim().toLowerCase() !== ctFind.q) ctRefresh(true);
  ctShow(ctFind.i + d);
}
let ctTimer = null;
ctInput.addEventListener('input', () => { clearTimeout(ctTimer); ctTimer = setTimeout(() => { ctRefresh(false); if (ctFind.ranges.length) ctShow(0); }, 120); });
ctInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); clearTimeout(ctTimer); ctStep(e.shiftKey ? -1 : 1); }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); ctClose(); }
});
$('#findNext').onclick = () => ctStep(1);
$('#findPrev').onclick = () => ctStep(-1);
$('#findClose').onclick = () => ctClose();
function ctOpen() {
  ctBar.classList.remove('hidden');
  const sel = String(window.getSelection() || '').trim();
  if (sel && sel.length < 80 && !sel.includes('\n')) ctInput.value = sel;
  ctInput.focus();
  ctInput.select();
  if (ctInput.value.trim()) { ctRefresh(false); if (ctFind.ranges.length) ctShow(0); }
}
function ctClose() {
  ctBar.classList.add('hidden');
  ctFind.ranges = []; ctFind.i = -1; ctFind.q = '';
  if (window.CSS?.highlights) { CSS.highlights.delete('duet-find'); CSS.highlights.delete('duet-find-current'); }
  input.focus();
}
document.addEventListener('keydown', (e) => {
  if (!e.ctrlKey || e.shiftKey || e.altKey || (e.key !== 'f' && e.key !== 'F') || !currentChat() || inEditorOrTerminal(e)) return;
  if (document.querySelector('dialog[open]')) return;
  e.preventDefault();
  ctOpen();
});
// A reply finished (its text is drawn anew): find again, so the highlights don't vanish under it.
api.onTurnEvent((ev) => {
  if ((ev.type === 'entry-done' || ev.type === 'turn-done') && ev.chatId === state.currentId && !ctBar.classList.contains('hidden') && ctFind.q) requestAnimationFrame(() => ctRefresh(true));
});
// Switching chats or redrawing the thread: search the new text.
const _renderThreadForCt = renderThread;
renderThread = function () {
  _renderThreadForCt();
  if (!ctBar.classList.contains('hidden') && ctFind.q) ctRefresh(false);
};
