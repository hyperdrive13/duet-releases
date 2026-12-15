/* Getting around by keyboard and in long chats:
   - the chat list: Tab reaches it, arrows move, Enter opens, F2 renames, Delete deletes; Alt+Up/Down switch chats anywhere;
   - "Latest" jumps back to the bottom when you've scrolled up (with a dot when something new arrived);
   - Esc stops the reply; Up arrow in an empty message box edits your last message.
   Loaded after keys-ui.js. Top-level names start with "nv". */
'use strict';

// ---------- chat list ----------
const nvList = $('#chatList');
const nvItems = () => [...nvList.querySelectorAll('.chat-item')];
function nvRove(item) {
  for (const x of nvItems()) x.tabIndex = x === item ? 0 : -1;
}
const _renderSidebarForNav = renderSidebar;
renderSidebar = function () {
  // Rebuilding the list (a reply arriving, a rename) must not drop the chat you are on with the keyboard.
  const had = document.activeElement?.classList?.contains('chat-item') ? document.activeElement.dataset.id : null;
  _renderSidebarForNav();
  nvList.querySelectorAll('.chat-item .pin, .chat-item .del').forEach((b) => (b.tabIndex = -1));
  const items = nvItems();
  const keep = (had && items.find((x) => x.dataset.id === had)) || items.find((x) => x.classList.contains('active')) || items[0];
  if (keep) nvRove(keep);
  if (had && keep?.dataset.id === had) keep.focus({ preventScroll: true });
};
nvList.addEventListener('focusin', (e) => { if (e.target.classList.contains('chat-item')) nvRove(e.target); });
nvList.addEventListener('keydown', (e) => {
  const item = e.target.closest('.chat-item');
  if (!item || e.target !== item || e.altKey || e.ctrlKey) return;
  const items = nvItems();
  const i = items.indexOf(item);
  const go = (j) => { const x = items[Math.max(0, Math.min(items.length - 1, j))]; if (x) { x.focus(); x.scrollIntoView({ block: 'nearest' }); } };
  if (e.key === 'ArrowDown') { e.preventDefault(); go(i + 1); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); if (i === 0) $('#chatSearch').focus(); else go(i - 1); }
  else if (e.key === 'Home') { e.preventDefault(); go(0); }
  else if (e.key === 'End') { e.preventDefault(); go(items.length - 1); }
  else if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); item.click(); }
  else if (e.key === 'F2') { e.preventDefault(); item.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); }
  else if (e.key === 'Delete') {
    e.preventDefault();
    const nextId = (items[i + 1] || items[i - 1])?.dataset.id;
    const c = state.chats.find((x) => x.id === item.dataset.id);
    // Deleted: stay in the list, on the chat that took its place. Cancelled: stay on this one.
    if (c) askDeleteChat(c).then((gone) => nvList.querySelector(`.chat-item[data-id="${gone ? nextId : c.id}"]`)?.focus());
  }
});
// Down arrow in the search box moves into the results.
$('#chatSearch').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { const first = nvItems()[0]; if (first) { e.preventDefault(); first.focus(); } }
});
// Alt+Up / Alt+Down: the chat above or below in the list, from anywhere.
document.addEventListener('keydown', (e) => {
  if (!e.altKey || e.ctrlKey || e.shiftKey || e.metaKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
  if (typeof inEditorOrTerminal === 'function' && inEditorOrTerminal(e)) return; // Alt+arrows belong to the editor or the shell there
  if (document.querySelector('dialog[open]')) return;
  const ids = nvItems().map((x) => x.dataset.id);
  if (!ids.length) return;
  e.preventDefault();
  const i = ids.indexOf(state.currentId);
  const j = i < 0 ? 0 : Math.max(0, Math.min(ids.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
  if (ids[j] !== state.currentId) selectChat(ids[j]);
  nvList.querySelector('.chat-item.active')?.scrollIntoView({ block: 'nearest' });
});
renderSidebar();

// ---------- jump to latest ----------
const nvJump = document.createElement('button');
nvJump.id = 'jumpLatest';
nvJump.className = 'jump-latest hidden';
nvJump.title = 'Back to the latest message';
nvJump.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3v10M4 9l4 4 4-4"/></svg><span>Latest</span>';
scroller.appendChild(nvJump);
function nvJumpUpdate() {
  const far = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 240 && !!currentChat()?.turns.length;
  nvJump.classList.toggle('hidden', !far);
  if (!far) nvJump.classList.remove('new');
}
scroller.addEventListener('scroll', nvJumpUpdate, { passive: true });
nvJump.onclick = () => {
  stick = true;
  scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' });
  nvJump.classList.remove('new');
  $('#input').focus({ preventScroll: true });
};
const _autoScrollForNav = autoScroll;
autoScroll = function (force) {
  // Something arrived while you were reading further up: mark the button instead of pulling you down.
  if (!force && !stick && currentChat()?.turns.length) nvJump.classList.add('new');
  _autoScrollForNav(force);
  requestAnimationFrame(nvJumpUpdate);
};

// ---------- Esc stops the reply ----------
// Runs before the other Esc handlers (capture on window), and only when Esc isn't already closing something:
// a dialog, a menu, the edit box, saved prompts, a rename, the search box.
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape' || e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || e.isComposing) return;
  const turnId = state.currentId && state.busy.get(state.currentId);
  if (!turnId) return;
  const a = document.activeElement;
  if (a && a !== document.body && a !== input && a.id !== 'send' && !a.closest('#scroller')) return;
  if (document.querySelector('dialog[open], .edit-box, .retry-menu, #slashMenu:not(.hidden)')) return;
  if ((typeof alMenu !== 'undefined' && alMenu) || (typeof exportMenu !== 'undefined' && exportMenu) || (typeof pwMenu !== 'undefined' && pwMenu)) return;
  e.preventDefault();
  api.stop(turnId);
}, true);

// ---------- Up arrow edits your last message ----------
input.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowUp' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
  if (input.value || state.attachments.length) return;
  const chat = currentChat();
  const turn = chat?.turns.at(-1);
  if (!turn || !(turn.prompt || (turn.attachments || []).length)) return;
  const el = document.querySelector(`.turn[data-turn-id="${turn.id}"]`);
  if (!el) return;
  e.preventDefault();
  if (state.busy.has(chat.id)) { toast('Wait for the reply to finish, or press Esc to stop it.'); return; }
  edOpen(turn, el);
  el.querySelector('.edit-box')?.scrollIntoView({ block: 'nearest' });
});
