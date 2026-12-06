/* Edit and resend: change one of your messages and send it again. The reply to it, and every message
   after it, are replaced; the models start fresh with a recap of what's left so they forget the old
   exchange. Loaded after app.js. Top-level names start with "ed". */
'use strict';

const ED_ICON = '<svg viewBox="0 0 20 20" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12.5 4.5l3 3L7 16H4v-3z"/><path d="M11 6l3 3"/></svg>';

function edChatOf(turn) { return state.chats.find((c) => c.turns.includes(turn)); }

function edAddButton(turn, el) {
  const wrap = el.querySelector('.user-msg');
  if (!wrap || wrap.querySelector('.edit-msg-btn')) return;
  const b = document.createElement('button');
  b.className = 'edit-msg-btn';
  b.innerHTML = `${ED_ICON}<span>Edit</span>`;
  b.title = 'Edit this message and send it again';
  b.setAttribute('aria-label', 'Edit this message and send it again');
  b.onclick = () => edOpen(turn, el);
  wrap.appendChild(b);
}

function edOpen(turn, el) {
  const chat = edChatOf(turn);
  if (!chat) return;
  if (state.busy.has(chat.id)) { toast('Wait for the current reply to finish, or stop it first.'); return; }
  document.querySelectorAll('.edit-box').forEach((x) => x._cancel?.());
  const wrap = el.querySelector('.user-msg');
  const after = chat.turns.length - chat.turns.indexOf(turn) - 1;
  wrap.classList.add('editing');
  const box = document.createElement('div');
  box.className = 'edit-box';
  box.innerHTML = '<textarea rows="2" spellcheck="true" aria-label="Edit your message"></textarea>' +
    `<div class="edit-foot"><small>${after ? `Sends this instead and replaces the reply and the ${after === 1 ? 'message' : `${after} messages`} after it.` : 'Sends this instead and replaces the reply.'} Enter sends, Esc cancels.</small>` +
    '<button class="small" data-act="cancel">Cancel</button><button class="small primary" data-act="send">Send</button></div>';
  wrap.appendChild(box);
  const ta = box.querySelector('textarea');
  ta.value = turn.prompt || '';
  const size = () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, 360)}px`; };
  ta.addEventListener('input', size);
  const cancel = () => {
    const hadFocus = box.contains(document.activeElement);
    box.remove();
    wrap.classList.remove('editing');
    if (hadFocus) $('#input').focus(); // back to the message box (e.g. after Up arrow, Esc)
  };
  box._cancel = cancel;
  const send = async () => {
    const text = ta.value;
    if (!text.trim() && !(turn.attachments || []).length) { ta.focus(); return; }
    if (text === turn.prompt && !confirm('The message is unchanged. Send it again anyway?')) return;
    box.querySelectorAll('button').forEach((x) => (x.disabled = true));
    await edResend(chat, turn, text);
  };
  box.querySelector('[data-act="cancel"]').onclick = cancel;
  box.querySelector('[data-act="send"]').onclick = send;
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
    else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  size();
  ta.focus();
  ta.setSelectionRange(ta.value.length, ta.value.length);
}

async function edResend(chat, turn, text) {
  stick = true;
  try {
    const res = await api.editTurn(chat.id, turn.id, text);
    // The new turn may already have arrived through its turn-start event; keep that copy.
    const fresh = chat.turns.find((t) => t.id === res.turnId) || res.turn;
    chat.turns = chat.turns.slice(0, res.keep).filter((t) => t.id !== res.turnId);
    chat.turns.push(fresh);
    if (res.title) chat.title = res.title;
    state.busy.set(chat.id, res.turnId);
    if (chat.id === state.currentId) { renderThread(); renderTitle(); }
    renderSidebar();
    updateComposer();
    autoScroll(true);
  } catch (err) {
    toast(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    if (chat.id === state.currentId) renderThread();
  }
}

// Every user message gets the button, including ones drawn later.
const _buildTurnForEdit = buildTurn;
buildTurn = function (turn) {
  const el = _buildTurnForEdit(turn);
  if (turn.prompt || (turn.attachments || []).length) edAddButton(turn, el);
  return el;
};
if (state.currentId) renderThread();
