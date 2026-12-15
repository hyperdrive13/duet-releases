/* Attachments in the composer: paperclip, drag and drop anywhere on the window, and pasting screenshots.
   Files are saved into the chat's attachments folder right away and sent with the next message. Loaded after app.js. */
'use strict';

const FILE_ICON = '<svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M5 2.5h6.5L15.5 6.5v11H5z"/><path d="M11.5 2.5v4h4"/></svg>';
const attachUrl = (chatId, file) => `duet-attach://${chatId}/${encodeURIComponent(file)}`;
const fmtSize = (b) => (b < 1024 ? `${b} B` : b < 2 ** 20 ? `${Math.round(b / 1024)} KB` : `${(b / 2 ** 20).toFixed(1)} MB`);

/** The chat the attachments belong to; a new chat is created if you attach before typing anything. */
async function ensureChat() {
  let chat = currentChat();
  if (!chat) {
    chat = await api.createChat(state.newChatFolder || null);
    state.newChatFolder = null;
    state.chats.unshift(chat);
    state.currentId = chat.id;
    if (typeof setChatTab === 'function') setChatTab('chats', { render: false });
    renderAll();
  }
  return chat;
}

function renderAttachTray() {
  const tray = $('#attachTray');
  const list = state.attachments;
  tray.classList.toggle('hidden', !list.length);
  tray.innerHTML = '';
  for (const a of list) {
    const chip = document.createElement('div');
    chip.className = 'attach-chip' + (a.image ? ' image' : '');
    chip.title = `${a.name} (${fmtSize(a.size)})`;
    chip.innerHTML = (a.image ? `<img src="${attachUrl(a.chatId, a.file)}" alt="">` : FILE_ICON) +
      `<span>${esc(a.name)}</span><button aria-label="Remove ${esc(a.name)}" title="Remove">×</button>`;
    $('button', chip).onclick = () => {
      state.attachments = state.attachments.filter((x) => x !== a);
      api.attach.remove(a.chatId, a.file);
      renderAttachTray();
      updateComposer();
    };
    tray.appendChild(chip);
  }
  updateComposer();
}

async function addFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const chat = await ensureChat();
  for (const f of files) {
    try {
      const name = f.name && f.name !== 'image.png' ? f.name : `screenshot-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.png`;
      const saved = await api.attach.bytes(chat.id, name, new Uint8Array(await f.arrayBuffer()));
      state.attachments.push(saved);
    } catch (err) {
      toast(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    }
  }
  renderAttachTray();
  input.focus();
}

$('#attachBtn').onclick = async () => {
  const chat = await ensureChat();
  const saved = await api.attach.pick(chat.id);
  for (const s of saved) { if (s.error) toast(`${s.name}: ${s.error}`); else state.attachments.push(s); }
  renderAttachTray();
  input.focus();
};

// Paste a screenshot (or copied files) into the message box.
input.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) { e.preventDefault(); addFiles(files); }
});

// Drag and drop anywhere on the window.
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
window.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; e.preventDefault(); if (dragDepth++ === 0) $('#dropZone').classList.remove('hidden'); });
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; if (--dragDepth <= 0) { dragDepth = 0; $('#dropZone').classList.add('hidden'); } });
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('#dropZone').classList.add('hidden');
  // Folders become the chat's project folder; files are attached. (Entries must be read during the event.)
  const items = [...(e.dataTransfer.items || [])];
  const isDir = items.map((it) => { try { return !!it.webkitGetAsEntry?.()?.isDirectory; } catch { return false; } });
  const all = [...e.dataTransfer.files];
  const folders = all.filter((_, i) => isDir[i]);
  const files = all.filter((_, i) => !isDir[i]);
  // One chat for both (a fresh window would otherwise create two at once).
  (async () => {
    if (folders.length) await setDroppedFolder(folders);
    if (files.length) await addFiles(files);
  })();
});

/** A folder dropped on the window: this chat now works in it, so the models can read everything inside. */
async function setDroppedFolder(folders) {
  const dir = api.pathForFile(folders[0]);
  if (!dir) { toast('Duet could not tell where that folder is. Use the folder button at the top of the chat instead.'); return; }
  try {
    const chat = await ensureChat();
    const res = await api.setChatFolder(chat.id, dir);
    chat.projectDir = res.projectDir;
    if (typeof pwRenderFolder === 'function') pwRenderFolder();
    const name = String(res.projectDir).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
    toast(`This chat now works in ${name}. Claude, Gemini and Local can read everything in it.` +
      (folders.length > 1 ? ' (Only the first folder was used; a chat has one project folder.)' : ''));
  } catch (err) {
    toast(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
}

/** Attachments shown in your message bubble. */
function renderTurnAttachments(turn, el, chatId) {
  if (!turn.attachments?.length) return;
  const box = document.createElement('div');
  box.className = 'turn-attachments';
  for (const a of turn.attachments) {
    const b = document.createElement('button');
    b.className = 'attach-chip' + (a.image ? ' image big' : '');
    b.title = `Open ${a.name}`;
    b.innerHTML = a.image ? `<img src="${attachUrl(chatId, a.file)}" alt="${esc(a.name)}">` : `${FILE_ICON}<span>${esc(a.name)}</span><small>${fmtSize(a.size)}</small>`;
    b.onclick = () => api.attach.open(chatId, a.file);
    box.appendChild(b);
  }
  $('.user-msg', el).prepend(box);
}

// Drafts: what you typed and attached but didn't send stays with its chat. Switching chats puts it away, and coming
// back brings it back ('' = the new-chat screen). Kept until Duet closes.
const drafts = new Map();
function draftSwitch(toId) {
  const from = state.currentId || '', to = toId || '';
  if (from === to) return;
  if (input.value.trim() || state.attachments.length) drafts.set(from, { text: input.value, attachments: state.attachments });
  else drafts.delete(from);
  const d = drafts.get(to);
  drafts.delete(to);
  input.value = d?.text || '';
  state.attachments = d?.attachments || [];
  renderAttachTray();
  autosize();
}
// A window reload (a live-UI change switched off, or "reload") used to lose every draft and the message box: they are
// kept for this session and put back when the window loads again.
window.addEventListener('beforeunload', () => {
  try {
    const all = [...drafts];
    if (input.value.trim() || state.attachments.length) all.push([state.currentId || '', { text: input.value, attachments: state.attachments }]);
    if (all.length) sessionStorage.setItem('duet.drafts', JSON.stringify({ current: state.currentId || '', all }));
    else sessionStorage.removeItem('duet.drafts');
  } catch { /* storage off */ }
});
/** After start-up has picked the chat: the drafts from before a reload, and that chat's own back in the box. */
function draftRestore() {
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem('duet.drafts') || 'null'); sessionStorage.removeItem('duet.drafts'); } catch { /* none */ }
  if (!saved?.all?.length) return;
  const ids = new Set(['', ...state.chats.map((c) => c.id)]);
  for (const [id, d] of saved.all) if (ids.has(id)) drafts.set(id, d);
  if (saved.current !== (state.currentId || '') && ids.has(saved.current)) { selectChat(saved.current || null); return; }
  const d = drafts.get(state.currentId || '');
  if (!d) return;
  drafts.delete(state.currentId || '');
  input.value = d.text || '';
  state.attachments = d.attachments || [];
  renderAttachTray();
  autosize();
}
/** A chat was deleted: its draft goes, and so do attachments of it still in the box. */
function draftDrop(chatId) {
  drafts.delete(chatId);
  if (state.attachments.some((a) => a.chatId === chatId)) { state.attachments = state.attachments.filter((a) => a.chatId !== chatId); renderAttachTray(); }
}
const _newChatForDraft = $('#newChat').onclick;
$('#newChat').onclick = (e) => { draftSwitch(null); _newChatForDraft(e); };
const _selectChatForAttach = selectChat;
selectChat = function (id) {
  draftSwitch(id);
  _selectChatForAttach(id);
};
