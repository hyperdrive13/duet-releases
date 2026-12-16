/* global marked, DOMPurify, hljs */
'use strict';

const api = window.duet;
const $ = (sel, el = document) => el.querySelector(sel);
const NAMES = { claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok', local: 'Local' };
const MODE_LABEL = { claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok', local: 'Local', collaborate: 'Collaborate' };
const PART_ORDER = ['claude', 'gemini', 'chatgpt', 'grok', 'local'];
const CHEV = '<svg class="chev" viewBox="0 0 16 16"><path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const state = {
  chats: [],
  currentId: null,
  mode: 'collaborate',
  rounds: 2,
  busy: new Map(), // chatId -> turnId
  participants: ['claude', 'gemini'],
  localReady: false,
  settings: {},
  attachments: [], // files attached to the message being written
};

marked.setOptions({ gfm: true, breaks: false });

// ---------- helpers ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const inlineCode = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
const currentChat = () => state.chats.find((c) => c.id === state.currentId) || null;
const findTurn = (chatId, turnId) => state.chats.find((c) => c.id === chatId)?.turns.find((t) => t.id === turnId);
const fmtDur = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};
const dotsFor = (model) => {
  const list = Array.isArray(model) ? model : model === 'both' ? ['claude', 'gemini'] : null;
  return list ? `<span class="who-dots">${list.map((m) => `<i class="dot ${m}"></i>`).join('')}</span>` : `<i class="dot ${model}"></i>`;
};
const turnParts = (turn) => turn.participants || ['claude', 'gemini'];

const artTitleOf = (info) => esc((String(info).match(/title\s*=\s*"([^"]*)"/) || String(info).match(/title\s*=\s*'([^']*)'/) || [])[1] || 'untitled');
// Memory blocks are removed by the main process when a reply finishes; hide them while it streams too.
const stripMemoryBlocks = (t) => String(t || '')
  .replace(/```duet-memory[^\n]*\n[\s\S]*?(?:```|$)/g, '')
  // Artifacts: a finished answer shows a card instead; while one streams (or in a debate draft) show its name.
  .replace(/```duet-artifact([^\n]*)\n[\s\S]*?\n[ \t]*```[ \t]*(?=\n|$)/g, (_m, info) => `\n\n*Artifact draft: ${artTitleOf(info)}*\n\n`)
  .replace(/```duet-artifact([^\n]*)[\s\S]*$/, (_m, info) => `\n\n*Building artifact: ${artTitleOf(info)}…*\n\n`)
  .replace(/<think>[\s\S]*?<\/think>/g, '').replace(/<think>[\s\S]*$/, '')        // local model reasoning
  .replace(/<tool_call>[\s\S]*?(<\/tool_call>|$)/g, '')                          // text-protocol tool calls
  .replace(/<self_check>[\s\S]*?(<\/self_check>|$)/g, '').replace(/<\/?final>/g, '') // self-questioning (shown in its own panel)
  .trimEnd();
const BRAIN_ICON = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 3.5a3 3 0 0 0-3 3v.2A3 3 0 0 0 4.5 12a3 3 0 0 0 2 5.3 3 3 0 0 0 3 3.2 2.5 2.5 0 0 0 2.5-2.5v-12a2.5 2.5 0 0 0-2.5-2.5z"/><path d="M14.5 3.5a3 3 0 0 1 3 3v.2a3 3 0 0 1 2 5.3 3 3 0 0 1-2 5.3 3 3 0 0 1-3 3.2 2.5 2.5 0 0 1-2.5-2.5"/></svg>';

// Highlighting is the costly part of redrawing a streaming reply (every block was re-highlighted on each redraw),
// so results are cached by language + code: finished blocks cost nothing, only the growing one is highlighted.
// Guessing the language (no fence name) is slow, so it's skipped for long blocks.
const hlCache = new Map();
let hlBytes = 0;
const HL_MAX_BYTES = 8e6;
function cxHighlightBlock(code, lang, streaming = false) {
  const src = code.textContent;
  if (src.length > 150000 || (!lang && src.length > 20000)) return;
  // A block still growing: guessing its language tries every grammar, and caching it would only fill the cache with
  // half-written versions. It is highlighted properly once the reply finishes.
  if (streaming && !lang) return;
  const key = `${lang || ''}\u0000${src}`;
  let out = hlCache.get(key);
  if (out === undefined) {
    try { out = lang ? hljs.highlight(src, { language: lang, ignoreIllegals: true }).value : hljs.highlightAuto(src).value; } catch { return; }
    if (!streaming) {
      hlCache.set(key, out);
      hlBytes += key.length + out.length;
      // Least recently used goes first, by size rather than count (one huge block no longer evicts hundreds of small ones).
      while (hlBytes > HL_MAX_BYTES && hlCache.size) { const [k, v] = hlCache.entries().next().value; hlCache.delete(k); hlBytes -= k.length + v.length; }
    }
  } else { hlCache.delete(key); hlCache.set(key, out); } // used again: now the most recent
  code.innerHTML = out;
  code.classList.add('hljs');
}

const FILE_PATH_RE = /^(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\w .@()+-]+[\\/])*[\w@()+-][\w.@()+-]*\.[A-Za-z][A-Za-z0-9]{0,7}(?::\d+)?$/;
// `console.log`, `Node.js`, `process.env` look like file names too: without a folder in front, only real file
// extensions count.
const FILE_EXT_RE = /\.(?:js|mjs|cjs|jsx|ts|tsx|json|jsonc|md|mdx|txt|log|html?|css|scss|less|py|pyw|ipynb|rs|go|java|kt|kts|c|h|cc|cpp|hpp|cs|fs|vb|rb|php|swift|m|mm|lua|r|sql|sh|bash|zsh|ps1|psm1|psd1|bat|cmd|ini|cfg|conf|toml|ya?ml|xml|csv|tsv|gitignore|dockerfile|gradle|lock|svg|vue|svelte|astro|dart|ex|exs|erl|hs|ml|clj|scala|pl|zig|nim|v|sv|vhd|proto|graphql|gql|tf|asm|s|gguf|bin|pdf|png|jpe?g|gif|webp|ico)(?::\d+)?$/i;
const NOT_FILES = /^(node|vue|next|nuxt|three|express|react|angular|ember|backbone|d3|chart|socket|alpine|solid|preact|p5|anime|moment|day|lodash|underscore|jquery|deno|bun)\.js$|^console\.\w+$/i;
const isFilePath = (t) => FILE_PATH_RE.test(t) && !NOT_FILES.test(t) && (/[\\/]/.test(t) || FILE_EXT_RE.test(t));
// Model output may carry text a web page planted in it: no styles (they could hide the Allow/Decline buttons or leak
// data through url()), no forms or buttons, and no id/name (an injected id="send" would take over $('#send')).
const MD_PURIFY = { ADD_ATTR: ['target'], FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'option', 'link', 'meta', 'base'], FORBID_ATTR: ['style', 'id', 'name', 'form', 'formaction'], SANITIZE_NAMED_PROPS: true };
function renderMarkdown(el, text, streaming = false) {
  el.innerHTML = DOMPurify.sanitize(marked.parse(stripMemoryBlocks(text)), MD_PURIFY);
  // Markdown task lists ("- [x]") are the only inputs kept, and they can't be changed.
  el.querySelectorAll('input').forEach((i) => { if (i.type !== 'checkbox') i.remove(); else i.disabled = true; });
  el.querySelectorAll('a[href]').forEach((a) => a.setAttribute('target', '_blank'));
  // File paths in inline code open in the Code panel (code-ui.js) when clicked.
  el.querySelectorAll(':not(pre) > code').forEach((c) => { if (isFilePath(c.textContent)) { c.classList.add('cx-link'); c.title = 'Open in the Code panel'; } });
  el.querySelectorAll('pre > code').forEach((code) => {
    const pre = code.parentElement;
    const lang = [...code.classList].find((c) => c.startsWith('language-'))?.slice(9);
    // While streaming, the fence's language name may be cut off ("javascri"): skip until it is complete.
    if (!lang || hljs.getLanguage(lang)) cxHighlightBlock(code, lang, streaming);
    if (lang) pre.insertAdjacentHTML('afterbegin', `<span class="code-lang">${esc(lang)}</span>`);
    const btn = document.createElement('button');
    btn.className = 'copy-code';
    btn.textContent = 'Copy';
    btn.onclick = () => { navigator.clipboard.writeText(code.innerText); btn.textContent = 'Copied'; setTimeout(() => (btn.textContent = 'Copy'), 1200); };
    pre.appendChild(btn);
  });
}

/**
 * Where a streaming reply can be split: the end of its last finished paragraph. Every ``` fence and every hidden
 * block (<think>, <tool_call>, <self_check>) before it is closed, and the next line starts a new block (no indent).
 * Scans from `from`, a point known to be such a boundary.
 */
const STREAM_TAGS = ['think', 'tool_call', 'self_check'];
function streamCut(text, from) {
  let cut = from;
  let fence = false;
  const open = Object.fromEntries(STREAM_TAGS.map((t) => [t, 0]));
  let i = from;
  let blank = false;
  while (i < text.length) {
    const nl = text.indexOf('\n', i);
    if (nl < 0) break; // the last line is still being written
    const line = text.slice(i, nl);
    const balanced = !fence && STREAM_TAGS.every((t) => open[t] <= 0);
    if (blank && balanced && line && !/^\s/.test(line)) cut = i;
    if (/^\s{0,3}(```|~~~)/.test(line)) fence = !fence;
    if (!fence) for (const t of STREAM_TAGS) { if (line.includes(`<${t}>`)) open[t] += line.split(`<${t}>`).length - 1; if (line.includes(`</${t}>`)) open[t] -= line.split(`</${t}>`).length - 1; }
    blank = line.trim() === '';
    i = nl + 1;
  }
  return cut;
}
/**
 * A reply while it streams: finished paragraphs are rendered once and kept; only the paragraph being written is
 * redrawn each frame (it used to re-parse and re-highlight the whole reply on every frame, so a long answer got
 * slower and slower, and a selection inside it was lost). The finished reply is rendered whole (updateEntryBody).
 */
function renderStreaming(md, text) {
  let st = md._stream;
  if (!st || !text.startsWith(st.src)) {
    md.innerHTML = '';
    st = md._stream = { src: '', done: document.createElement('div'), tail: document.createElement('div') };
    st.done.className = 'md-done';
    st.tail.className = 'md-tail';
    md.append(st.done, st.tail);
  }
  const cut = streamCut(text, st.src.length);
  if (cut > st.src.length) {
    const part = document.createElement('div');
    renderMarkdown(part, text.slice(st.src.length, cut));
    st.done.append(...part.childNodes);
    st.src = text.slice(0, cut);
  }
  renderMarkdown(st.tail, text.slice(cut), true);
}

/**
 * Asks for a line (or, with multiline, a block) of text in a small dialog on top of everything. prompt() doesn't
 * exist in Electron. Resolves to the text, or null if cancelled.
 */
function askText(title, value = '', { multiline = false, ok = 'OK', placeholder = '' } = {}) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.className = 'modal ask-dlg';
    d.innerHTML = `<form method="dialog" class="ask-body"><p class="ask-title"></p>${multiline ? '<textarea rows="8" spellcheck="false"></textarea>' : '<input type="text" spellcheck="false" />'}` +
      `<div class="ask-row"><button type="button" class="small-btn" data-x>Cancel</button><button class="small-btn primary" value="ok">${esc(ok)}</button></div></form>`;
    $('.ask-title', d).textContent = title;
    const f = d.querySelector('input, textarea');
    f.value = value;
    f.placeholder = placeholder;
    let answer = null;
    d.querySelector('[data-x]').onclick = () => d.close();
    d.querySelector('form').onsubmit = () => { answer = f.value; };
    if (multiline) f.onkeydown = (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); answer = f.value; d.close(); } };
    d.addEventListener('close', () => { d.remove(); resolve(answer); });
    document.body.appendChild(d);
    d.showModal();
    f.focus();
    f.select();
  });
}

// Throttled markdown re-render while text streams in.
const pending = new Map();
// Each redraw re-renders the whole reply's markdown, so a long reply is redrawn less often (every frame while short,
// up to every 250 ms when very long); the final text is always drawn when the reply finishes.
const lastBody = new Map(); // entry id -> time of its last redraw
function scheduleBody(entry) {
  if (pending.has(entry.id)) { pending.set(entry.id, entry); return; }
  pending.set(entry.id, entry);
  const len = (entry.text || '').length;
  const gap = len > 40000 ? 250 : len > 12000 ? 120 : 0;
  const wait = Math.max(0, gap - (performance.now() - (lastBody.get(entry.id) || 0)));
  const draw = () => {
    const e = pending.get(entry.id);
    pending.delete(entry.id);
    if (!e) return; // the reply finished (entry-done) before this frame
    lastBody.set(e.id, performance.now());
    streamEntryText(e);
    autoScroll();
  };
  if (wait > 16) setTimeout(() => requestAnimationFrame(draw), wait); else requestAnimationFrame(draw);
}

// ---------- scrolling ----------
const scroller = $('#scroller');
let stick = true;
scroller.addEventListener('scroll', () => {
  stick = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
});
function autoScroll(force) { if (force || stick) scroller.scrollTop = scroller.scrollHeight; }

// ---------- sidebar ----------
// Search index: each chat's text is lowercased once and reused until the chat changes, so filtering stays instant.
const chatIndex = new Map(); // id -> { key, hay, models:Set, collab }
function chatIdx(c) {
  const key = `${c.updatedAt || c.createdAt}|${(c.turns || []).length}|${c.title}`;
  let x = chatIndex.get(c.id);
  if (x && x.key === key) return x;
  const parts = [c.title || ''];
  const models = new Set();
  let collab = false;
  for (const t of c.turns || []) {
    parts.push(t.prompt || '');
    if (t.mode === 'collaborate') collab = true;
    for (const m of t.participants || [t.mode]) if (m && m !== 'collaborate') models.add(m);
    for (const e of t.entries || []) { parts.push(e.text || ''); if (e.model) models.add(e.model); }
    for (const a of t.attachments || []) parts.push(a.name || '');
  }
  x = { key, hay: parts.join('\n').toLowerCase(), models, collab };
  chatIndex.set(c.id, x);
  return x;
}
// "two words" → both must appear (any order); "quoted phrase" must appear as written.
function searchTerms(q) {
  const out = [];
  String(q || '').toLowerCase().replace(/"([^"]+)"|(\S+)/g, (_m, ph, w) => { const t = (ph || w || '').trim(); if (t) out.push(t); return ''; });
  return out;
}
// The filter chips: when it was last active, which model took part, pinned only.
const CF_DEFAULT = { when: 'any', who: 'all', pinned: false };
const cfState = () => ({ ...CF_DEFAULT, ...(state.chatFilter || state.settings?.chatFilter || {}) });
const cfActive = (f = cfState()) => f.when !== 'any' || f.who !== 'all' || f.pinned;

// Sidebar tabs: your chats, and Duet's own background Self-evolution runs and reviews (they'd fill your list otherwise).
// Objectives (the model's own investigations, e.g. into a failing tool) are self-run work too, and used to flood the list.
const isSelfChat = (c) => !!(c && (c.evolution || c.evolutionReview || c.objective || /^(Self-evolution|Objective):/.test(c.title || '')));
const chatTab = () => (state.chatTab === 'self' ? 'self' : 'chats');
function setChatTab(tab, { render = true } = {}) {
  state.chatTab = tab === 'self' ? 'self' : 'chats';
  try { localStorage.setItem('duet.chatTab', state.chatTab); } catch { /* ignore */ }
  for (const b of document.querySelectorAll('#chatTabs .chat-tab')) {
    const on = b.dataset.tab === state.chatTab;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  }
  if (render) renderSidebar();
}
try { state.chatTab = localStorage.getItem('duet.chatTab') === 'self' ? 'self' : 'chats'; } catch { state.chatTab = 'chats'; }
$('#chatTabs')?.addEventListener('click', (e) => { const b = e.target.closest('.chat-tab'); if (b) setChatTab(b.dataset.tab); });
function chatPasses(c, f) {
  // Searching looks in both tabs (a hit in the other tab still shows); otherwise each tab shows only its own chats.
  if (!(state.search || '').trim() && isSelfChat(c) !== (chatTab() === 'self')) return false;
  if (f.pinned && !c.pinned) return false;
  if (f.when !== 'any') {
    const age = Date.now() - (c.updatedAt || c.createdAt || 0), day = 864e5;
    if (f.when === 'today' && new Date(c.updatedAt || c.createdAt).toDateString() !== new Date().toDateString()) return false;
    if (f.when === 'week' && age > 7 * day) return false;
    if (f.when === 'month' && age > 30 * day) return false;
    if (f.when === 'older' && age <= 30 * day) return false;
  }
  if (f.who !== 'all') {
    const x = chatIdx(c);
    if (f.who === 'collaborate' ? !x.collab : !x.models.has(f.who)) return false;
  }
  return true;
}

// Search: the first place a chat mentions the query (its title, your messages, or any reply), with a snippet.
function chatMatch(c, qRaw) {
  const terms = searchTerms(qRaw);
  if (!terms.length) return {};
  const hay = chatIdx(c).hay;
  if (!terms.every((t) => hay.includes(t))) return null;
  const q = terms[0];
  const find = (text) => { const i = String(text || '').toLowerCase().indexOf(q); return i < 0 ? null : i; };
  const snip = (text, i) => {
    const t = stripMemoryBlocks(text).replace(/\s+/g, ' ');
    const j = t.toLowerCase().indexOf(q);
    if (j < 0) return '';
    const start = Math.max(0, j - 30);
    return (start ? '…' : '') + esc(t.slice(start, j)) + `<mark>${esc(t.slice(j, j + q.length))}</mark>` + esc(t.slice(j + q.length, j + q.length + 60));
  };
  if (find(c.title) != null) return { hit: true };
  for (const t of c.turns || []) {
    if (find(t.prompt) != null) return { hit: true, turnId: t.id, snippet: snip(t.prompt) };
    for (const e of t.entries || []) if (find(e.text) != null) return { hit: true, turnId: t.id, snippet: snip(e.text) };
    for (const a of t.attachments || []) if (find(a.name) != null) return { hit: true, turnId: t.id, snippet: snip(a.name) };
  }
  return null;
}
function scrollToTurn(turnId) {
  const el = document.querySelector(`[data-turn-id="${turnId}"]`);
  if (!el) return;
  stick = false;
  el.scrollIntoView({ block: 'start' });
  el.classList.remove('search-hit');
  void el.offsetWidth;
  el.classList.add('search-hit');
}

/** Highlights every place the search words appear in the open chat (no DOM changes: the CSS Highlight API). */
function markSearch() {
  if (!window.CSS?.highlights || typeof Highlight === "undefined") return;
  CSS.highlights.delete("duet-search");
  const q = (state.search || "").trim().toLowerCase();
  if (q.length < 2) return;
  const ranges = [];
  const walk = document.createTreeWalker($("#thread"), NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n && ranges.length < 500; n = walk.nextNode()) {
    const t = n.nodeValue.toLowerCase();
    for (let i = t.indexOf(q); i >= 0; i = t.indexOf(q, i + q.length)) {
      const r = new Range();
      r.setStart(n, i);
      r.setEnd(n, i + q.length);
      ranges.push(r);
    }
  }
  if (ranges.length) CSS.highlights.set("duet-search", new Highlight(...ranges));
}

// Pinned chats first, in the order you dragged them to (a pinned chat with no place yet goes above); then by activity.
function chatOrder(a, b) {
  if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
  if (a.pinned && (a.pinOrder != null || b.pinOrder != null)) {
    if (a.pinOrder == null) return -1;
    if (b.pinOrder == null) return 1;
    if (a.pinOrder !== b.pinOrder) return a.pinOrder - b.pinOrder;
  }
  return (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt);
}
// Drag a pinned chat above or below another pinned chat to reorder them.
let dragChatId = null;
function pinDrag(item, c, list) {
  item.draggable = true;
  item.addEventListener('dragstart', (e) => { dragChatId = c.id; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', c.title); item.classList.add('dragging'); });
  item.addEventListener('dragend', () => { dragChatId = null; list.querySelectorAll('.drop-before, .drop-after, .dragging').forEach((x) => x.classList.remove('drop-before', 'drop-after', 'dragging')); });
  const where = (e) => (e.clientY - item.getBoundingClientRect().top < item.offsetHeight / 2 ? 'before' : 'after');
  item.addEventListener('dragover', (e) => {
    if (!dragChatId || dragChatId === c.id) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const w = where(e);
    item.classList.toggle('drop-before', w === 'before');
    item.classList.toggle('drop-after', w === 'after');
  });
  item.addEventListener('dragleave', () => item.classList.remove('drop-before', 'drop-after'));
  item.addEventListener('drop', async (e) => {
    if (!dragChatId || dragChatId === c.id) return;
    e.preventDefault();
    const order = state.chats.filter((x) => x.pinned).sort(chatOrder).map((x) => x.id).filter((id) => id !== dragChatId);
    order.splice(order.indexOf(c.id) + (where(e) === 'after' ? 1 : 0), 0, dragChatId);
    order.forEach((id, i) => { const x = state.chats.find((y) => y.id === id); if (x) x.pinOrder = i; });
    dragChatId = null;
    renderSidebar();
    await api.setPinOrder(order);
  });
}

/** A model in this chat is waiting for you to allow or decline a step. */
const chatWaiting = (c) => (c.turns || []).some((t) => t.status === 'running' && (t.entries || []).some((e) => (e.tools || []).some((x) => x.status === 'awaiting')));

function renderSidebar() {
  const list = $('#chatList');
  // A rename being typed would be wiped by the redraw (a reply finishing in any chat redraws the list): redraw after it.
  if (list.querySelector('input.chat-rename-input, input.fd-name-input')) { state.sidebarLater = true; return; }
  state.sidebarLater = false;
  list.innerHTML = '';
  const frag = document.createDocumentFragment();
  const q = (state.search || '').trim();
  const f = cfState();
  const sorted = [...state.chats].sort(chatOrder);
  let shown = 0;
  state.shownChats = [];
  const groups = {}; // folder id ('' = none) -> chat items
  for (const c of sorted) {
    if (!chatPasses(c, f)) continue;
    const m = chatMatch(c, q);
    if (!m) continue;
    shown++;
    state.shownChats.push(c.id);
    const item = document.createElement('div');
    item.className = 'chat-item' + (c.id === state.currentId ? ' active' : '') + (c.pinned ? ' pinned' : '') + (m.snippet ? ' with-snip' : '');
    item.dataset.id = c.id;
    item.tabIndex = -1; // nav-ui.js: one chat at a time is a Tab stop; arrows move between them
    item.setAttribute('role', 'button');
    if (c.id === state.currentId) item.setAttribute('aria-current', 'true');
    item.innerHTML = `<span class="name">${esc(c.title)}</span>${chatWaiting(c) ? '<i class="needs-ok" title="Waiting for you to allow or decline a step">!</i>' : state.busy.has(c.id) ? '<i class="busy"></i>' : ''}` +
      `<button class="pin" title="${c.pinned ? 'Unpin' : 'Pin to the top'}" aria-label="${c.pinned ? 'Unpin chat' : 'Pin chat'}">${PIN_ICON}</button><button class="del" title="Delete chat">×</button>` +
      (m.snippet ? `<small class="snip">${m.snippet}</small>` : '');
    // The chat you are in: no rebuild (it re-rendered every message and jumped to the bottom); a search hit still scrolls.
    item.onclick = () => { if (c.id !== state.currentId) selectChat(c.id); else $('#input').focus(); if (m.turnId) scrollToTurn(m.turnId); markSearch(); };
    $('.pin', item).onclick = async (ev) => {
      ev.stopPropagation();
      c.pinned = !c.pinned;
      const r = await api.pinChat(c.id, c.pinned);
      c.pinOrder = r?.pinOrder ?? undefined;
      renderSidebar();
    };
    item.title = c.pinned && !q ? 'Drag to reorder pinned chats. Double-click to rename' : 'Double-click to rename';
    if (c.pinned && !q) pinDrag(item, c, list);
    item.ondblclick = () => {
      const name = $('.name', item);
      const field = document.createElement('input');
      field.className = 'chat-rename-input';
      field.value = c.title;
      field.style.cssText = 'flex:1;min-width:0;background:var(--bg);color:var(--text);border:1px solid var(--claude);border-radius:6px;padding:2px 6px;font:inherit;outline:none';
      name.replaceWith(field);
      field.focus();
      field.select();
      let done = false;
      const commit = async (save) => {
        if (done) return;
        done = true;
        field.classList.remove('chat-rename-input'); // no longer holds back sidebar redraws
        if (save && field.value.trim()) { c.title = field.value.trim(); await api.renameChat(c.id, c.title); }
        renderSidebar();
        renderTitle();
      };
      field.onkeydown = (e) => { if (e.key === 'Enter') commit(true); if (e.key === 'Escape') commit(false); };
      field.onblur = () => commit(true);
      field.onclick = (e) => e.stopPropagation();
    };
    $('.del', item).onclick = (ev) => { ev.stopPropagation(); askDeleteChat(c); };
    // Drag a chat onto a folder to file it (a pinned chat can also be dragged among the pinned ones to reorder);
    // right-click for the same as a menu.
    item.draggable = true;
    item.ondragstart = (e) => { e.dataTransfer.setData('duet/chat', c.id); e.dataTransfer.effectAllowed = 'move'; };
    item.oncontextmenu = (e) => { e.preventDefault(); fdMoveMenu(c, e.clientX, e.clientY); };
    const fid = chatTab() !== 'self' && c.folderId && fdFolders().some((x) => x.id === c.folderId) ? c.folderId : '';
    (groups[fid] ||= []).push(item);
  }
  const filtered = q || cfActive(f);
  const selfTab = chatTab() === 'self';
  const tabChats = state.chats.filter((c) => isSelfChat(c) === selfTab);
  // Folders first (each with its chats), then the chats in no folder. The Self-evolution tab has no folders.
  for (const fo of selfTab ? [] : fdFolders()) {
    const items = groups[fo.id] || [];
    if (filtered && !items.length) continue;
    frag.appendChild(fdHeader(fo, items.length, (tabChats.filter((c) => c.folderId === fo.id)).length));
    if (!fo.collapsed || filtered) {
      const box = document.createElement('div');
      box.className = 'fd-chats';
      items.forEach((it) => box.appendChild(it));
      if (!items.length) box.innerHTML = '<small class="fd-empty">Drag chats here, or press + for a new one.</small>';
      frag.appendChild(box);
    }
  }
  if (!selfTab && fdFolders().length && (groups[''] || []).length) {
    const lab = document.createElement('div');
    lab.className = 'fd-loose';
    lab.textContent = 'Not in a folder';
    fdDropTarget(lab, '');
    frag.appendChild(lab);
  }
  (groups[''] || []).forEach((it) => frag.appendChild(it));
  if (selfTab && !shown && !filtered) frag.appendChild(Object.assign(document.createElement('small'), { className: 'fd-empty', textContent: 'Nothing here yet. When your model works on its own (Self-evolution runs and reviews, objectives), those chats show up here instead of in your chats.' }));
  list.appendChild(frag);
  const noun = selfTab ? 'runs' : 'chats';
  // A search covers both tabs, so it counts against all chats.
  const pool = q ? state.chats.length : tabChats.length;
  $('#chatListLabel').textContent = filtered ? (shown ? `${shown} of ${pool} ${q ? 'chats' : noun}` : `No ${q ? 'chats' : noun} match`) : selfTab ? 'Self-evolution runs' : 'Chats';
  $('#newFolder').classList.toggle('hidden', selfTab);
  const selfAll = state.chats.filter(isSelfChat);
  const selfN = $('#chatTabSelfN');
  if (selfN) {
    selfN.textContent = selfAll.length ? String(selfAll.length) : '';
    const running = selfAll.some((c) => state.busy.has(c.id));
    selfN.classList.toggle('busy', running);
    selfN.title = running ? 'A Self-evolution run is working now' : '';
  }
  // The Self-evolution tab can always be cleared out in one go (Duet's own runs; their key points go to memory first).
  $('#chatDelShown').classList.toggle('hidden', !(filtered || selfTab) || !shown);
  // Chats that are answering right now are skipped by the delete, so they aren't counted either.
  const deletable = state.shownChats.filter((id) => !state.busy.has(id)).length;
  $('#chatDelShown').textContent = selfTab && !filtered ? `Delete all ${deletable}` : `Delete ${deletable} shown`;
  if (!deletable) $('#chatDelShown').classList.add('hidden');
  $('#chatFilterBtn').classList.toggle('on', cfActive(f));
  renderChatFilter();
}

// ---------- folders (one per project) ----------
// Stored in Settings → chatFolders; a chat's folderId says where it is filed. A folder can point at a folder on the
// PC: its chats then work in it (models, terminal), unless a chat has its own project folder.
const FD_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M1.5 4.5v8h13v-7h-6.5l-1.5-1.5h-5z"/></svg>';
const fdFolders = () => (Array.isArray(state.settings?.chatFolders) ? state.settings.chatFolders : []);
const fdToast = (m) => { if (typeof toast === 'function') toast(m); };
async function fdSave(list) { state.settings = await api.setSettings({ chatFolders: list }); renderSidebar(); }
const fdPatch = (id, patch) => fdSave(fdFolders().map((f) => (f.id === id ? { ...f, ...patch } : f)));
async function fdMove(ids, folderId) {
  await api.moveChats(ids, folderId || null);
  for (const c of state.chats) if (ids.includes(c.id)) { if (folderId) c.folderId = folderId; else delete c.folderId; }
  renderSidebar();
}
function fdDropTarget(el, folderId) {
  el.addEventListener('dragover', (e) => { if ([...e.dataTransfer.types].includes('duet/chat')) { e.preventDefault(); el.classList.add('fd-over'); } });
  el.addEventListener('dragleave', () => el.classList.remove('fd-over'));
  el.addEventListener('drop', (e) => {
    const id = e.dataTransfer.getData('duet/chat');
    el.classList.remove('fd-over');
    if (!id) return;
    e.preventDefault();
    fdMove([id], folderId);
  });
}
// An inline name field (prompt() doesn't exist in Electron).
function fdNameField(el, value, done) {
  const field = document.createElement('input');
  field.className = 'fd-name-input';
  field.value = value;
  el.replaceWith(field);
  field.focus(); field.select();
  let over = false;
  const end = (save) => { if (over) return; over = true; field.classList.remove('fd-name-input'); done(save ? field.value.trim() : null); };
  field.onkeydown = (e) => { if (e.key === 'Enter') end(true); if (e.key === 'Escape') end(false); e.stopPropagation(); };
  field.onblur = () => end(true);
  field.onclick = (e) => e.stopPropagation();
}
function fdHeader(fo, shown, total) {
  const h = document.createElement('div');
  h.className = 'fd-head' + (fo.collapsed ? ' collapsed' : '');
  h.dataset.folder = fo.id;
  h.title = fo.dir ? `Project folder: ${fo.dir}\nDouble-click to rename` : 'Double-click to rename';
  h.innerHTML = `<span class="fd-caret">▸</span>${FD_ICON}<span class="fd-name">${esc(fo.name)}</span><small class="fd-count">${shown === total ? total : `${shown}/${total}`}</small>` +
    `<button class="fd-btn fd-new" title="New chat in ${esc(fo.name)}">+</button><button class="fd-btn fd-more" title="Folder options">⋯</button>`;
  // One click folds it, after a moment: a double-click (rename) cancels that, so it no longer folds twice and redraws
  // the header out from under the rename field.
  h.onclick = () => { clearTimeout(h._fold); h._fold = setTimeout(() => fdPatch(fo.id, { collapsed: !fo.collapsed }), 230); };
  h.ondblclick = (e) => { e.stopPropagation(); clearTimeout(h._fold); fdNameField($('.fd-name', h), fo.name, (name) => (name ? fdPatch(fo.id, { name }) : renderSidebar())); };
  $('.fd-new', h).onclick = (e) => { e.stopPropagation(); if (typeof draftSwitch === 'function') draftSwitch(null); state.newChatFolder = fo.id; state.currentId = null; if (fo.collapsed) fdPatch(fo.id, { collapsed: false }); renderAll(); input.focus(); fdToast(`Your next message starts a chat in ${fo.name}.`); };
  $('.fd-more', h).onclick = (e) => { e.stopPropagation(); fdFolderMenu(fo, e.clientX, e.clientY); };
  fdDropTarget(h, fo.id);
  return h;
}
// A small popup menu.
function fdMenu(x, y, items) {
  document.querySelector('.fd-menu')?.remove();
  const m = document.createElement('div');
  m.className = 'fd-menu';
  m.innerHTML = items.map((it, i) => (it === '-' ? '<hr>' : `<button type="button" data-i="${i}"${it.on ? ' class="on"' : ''}>${esc(it.label)}</button>`)).join('');
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`;
  m.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
  m.onclick = (e) => { const b = e.target.closest('button'); if (!b) return; m.remove(); items[b.dataset.i].run(); };
  setTimeout(() => document.addEventListener('mousedown', function off(e) { if (!m.contains(e.target)) { m.remove(); document.removeEventListener('mousedown', off); } }), 0);
}
function fdMoveMenu(c, x, y) {
  fdMenu(x, y, [
    ...fdFolders().map((fo) => ({ label: `Move to ${fo.name}`, on: c.folderId === fo.id, run: () => fdMove([c.id], fo.id) })),
    ...(c.folderId ? [{ label: 'Take out of the folder', run: () => fdMove([c.id], null) }] : []),
    '-',
    { label: 'New folder with this chat…', run: () => fdCreate([c.id]) },
  ]);
}
function fdFolderMenu(fo, x, y) {
  fdMenu(x, y, [
    { label: 'Rename', run: () => { const h = document.querySelector(`.fd-head[data-folder="${fo.id}"] .fd-name`); if (h) fdNameField(h, fo.name, (name) => (name ? fdPatch(fo.id, { name }) : renderSidebar())); } },
    { label: fo.dir ? `Project folder on PC: ${fo.dir.split(/[\\/]/).pop()} (change)` : 'Link a folder on your PC…', run: async () => { const d = await api.pickFolderDir(fo.dir || ''); if (d) { await fdPatch(fo.id, { dir: d }); fdToast(`Chats in ${fo.name} now work in ${d}.`); } } },
    ...(fo.dir ? [{ label: 'Unlink the PC folder', run: () => fdPatch(fo.id, { dir: '' }) }, { label: 'Open the PC folder', run: () => api.openFolder(fo.dir) }] : []),
    { label: 'Move up', run: () => { const l = fdFolders().slice(); const i = l.findIndex((f) => f.id === fo.id); if (i > 0) { [l[i - 1], l[i]] = [l[i], l[i - 1]]; fdSave(l); } } },
    '-',
    { label: 'Remove folder (keeps its chats)', run: async () => { if (!confirm(`Remove the folder "${fo.name}"? Its chats move back to the main list; nothing is deleted.`)) return; await api.removeFolder(fo.id); for (const c of state.chats) if (c.folderId === fo.id) delete c.folderId; state.settings = await api.getSettings(); renderSidebar(); } },
  ]);
}
async function fdCreate(moveIds = []) {
  const id = 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  await fdSave([...fdFolders(), { id, name: 'New folder', dir: '', collapsed: false }]);
  if (moveIds.length) await fdMove(moveIds, id);
  const el = document.querySelector(`.fd-head[data-folder="${id}"] .fd-name`);
  if (el) fdNameField(el, 'New folder', (name) => fdPatch(id, { name: name || 'New folder' }));
}
$('#newFolder').onclick = () => fdCreate();
fdDropTarget($('#chatListLabel').parentElement, '');

// ---------- chat filter bar ----------
const CF_WHEN = [['any', 'Any time'], ['today', 'Today'], ['week', '7 days'], ['month', '30 days'], ['older', 'Older']];
const CF_WHO = [['all', 'All'], ['claude', 'Claude'], ['gemini', 'Gemini'], ['chatgpt', 'ChatGPT'], ['grok', 'Grok'], ['local', 'Local'], ['collaborate', 'Together']];
function renderChatFilter() {
  const box = $('#chatFilter');
  if (box.classList.contains('hidden')) return;
  const f = cfState();
  const on = typeof mpEnabled === 'function' ? mpEnabled() : null;
  const chip = (k, v, label) => `<button type="button" class="cf-chip${f[k] === v ? ' on' : ''}" data-k="${k}" data-v="${v}">${label}</button>`;
  box.innerHTML = `<div class="cf-row">${CF_WHEN.map(([v, l]) => chip('when', v, l)).join('')}</div>`
    + `<div class="cf-row">${CF_WHO.filter(([v]) => v === 'all' || v === 'collaborate' || !on || on.includes(v)).map(([v, l]) => chip('who', v, NAMES[v] && v !== 'local' ? NAMES[v] : l)).join('')}</div>`
    + `<div class="cf-row">${toggle('pinned', 'Pinned only')}`
    + `${cfActive(f) ? '<button type="button" class="cf-chip cf-clear" data-clear="1">Clear</button>' : ''}</div>`;
  function toggle(k, label) { return `<button type="button" class="cf-chip${f[k] ? ' on' : ''}" data-k="${k}" data-toggle="1">${label}</button>`; }
}
function setChatFilter(patch) {
  state.chatFilter = patch === null ? { ...CF_DEFAULT } : { ...cfState(), ...patch };
  renderSidebar();
  clearTimeout(setChatFilter.t);
  setChatFilter.t = setTimeout(() => api.setSettings({ chatFilter: state.chatFilter }).then((s) => { state.settings = s; }), 400);
}
$('#chatFilter').addEventListener('click', (e) => {
  const b = e.target.closest('.cf-chip');
  if (!b) return;
  if (b.dataset.clear) return setChatFilter(null);
  if (b.dataset.toggle) return setChatFilter({ [b.dataset.k]: !cfState()[b.dataset.k] });
  setChatFilter({ [b.dataset.k]: b.dataset.v });
});
$('#chatFilterBtn').onclick = () => { $('#chatFilter').classList.toggle('hidden'); renderChatFilter(); };
$('#chatDelShown').onclick = async () => {
  const ids = (state.shownChats || []).filter((id) => !state.busy.has(id));
  if (!ids.length) return;
  const keep = state.settings?.chatDeleteToMemory !== false;
  if (!confirm(`Delete these ${ids.length} chats?${keep ? '\n\nThe key points of each are kept in memory first.' : ''}`)) return;
  const r = await api.deleteChats(ids);
  const gone = new Set(ids);
  if (typeof draftDrop === 'function') ids.forEach((id) => draftDrop(id));
  state.chats = state.chats.filter((c) => !gone.has(c.id));
  if (gone.has(state.currentId)) state.currentId = null;
  renderAll();
  if (typeof toast === 'function') toast(`Deleted ${r?.deleted ?? ids.length} chats.${r?.kept ? ` Saving the key points of ${r.kept} to memory…` : ''}`);
};
// A deleted chat's key points were saved: say where.
api.onTurnEvent((ev) => {
  if (ev.type !== 'chat-memory-saved' || typeof toast !== 'function') return;
  toast(`Kept the key points of "${ev.title}" in memory as ${ev.name}.`, () => { if (typeof openBrain === 'function') openBrain('all', ev.name); });
});
/** Asks, then deletes the chat (its key points kept in memory first, if that is on). True if it was deleted. */
async function askDeleteChat(c) {
  const keep = state.settings?.chatDeleteToMemory !== false;
  if (!confirm(`Delete "${c.title}"?${keep ? '\n\nIts key points are kept in memory first.' : ''}`)) return false;
  const r = await api.deleteChat(c.id);
  state.chats = state.chats.filter((x) => x.id !== c.id);
  state.busy.delete(c.id);
  if (typeof draftDrop === 'function') draftDrop(c.id);
  if (state.currentId === c.id) state.currentId = null;
  renderAll();
  if (r?.kept && typeof toast === 'function') toast(`Deleted. Saving the key points of "${c.title}" to memory…`);
  return true;
}
const PIN_ICON = '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5l4 4-2 1-2.5 2.5-.5 3-6-6 3-.5L8 4z"/><path d="M5.5 10.5L2.5 13.5"/></svg>';

// Search box: filter as you type; Ctrl+K jumps to it, Escape clears it.
const searchBox = $('#chatSearch');
// Debounced a little so typing fast in a long list doesn't redraw it on every key.
let searchTimer = null;
searchBox.addEventListener('input', () => { state.search = searchBox.value; clearTimeout(searchTimer); searchTimer = setTimeout(() => { renderSidebar(); markSearch(); }, state.chats.length > 150 ? 90 : 0); });
searchBox.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { searchBox.value = ''; state.search = ''; renderSidebar(); markSearch(); input.focus(); }
  if (e.key === 'Enter') { const first = $('#chatList .chat-item'); if (first) first.click(); }
});
/** Keys typed in the Code editor or a terminal belong to them: Duet's own shortcuts leave them alone. */
const inEditorOrTerminal = (e) => !!e.target?.closest?.('#codePanel, #termDrawer, .xterm');
document.addEventListener('keydown', (e) => {
  // Ctrl+F finds in the open chat (find-ui.js); with no chat open it searches chats too.
  if (inEditorOrTerminal(e)) return;
  if (e.ctrlKey && !e.shiftKey && (e.key === 'k' || e.key === 'K' || ((e.key === 'f' || e.key === 'F') && !currentChat()))) { e.preventDefault(); searchBox.focus(); searchBox.select(); }
});

function renderTitle() { $('#chatTitle').textContent = currentChat()?.title || ''; }

function selectChat(id) {
  state.currentId = id;
  state.newChatFolder = null;
  // Opening a chat from elsewhere (Evolution panel, a link, a toast) shows the tab that holds it.
  const c = state.chats.find((x) => x.id === id);
  if (c && isSelfChat(c) !== (chatTab() === 'self')) setChatTab(isSelfChat(c) ? 'self' : 'chats', { render: false });
  renderAll();
  $('#input').focus();
}

// ---------- thread ----------
function renderAll() {
  renderSidebar();
  renderTitle();
  renderThread();
  updateComposer();
  markSearch();
}

function renderThread() {
  const thread = $('#thread');
  thread.innerHTML = '';
  const chat = currentChat();
  $('#empty').classList.toggle('hidden', !!chat?.turns.length);
  if (!chat) return;
  for (const turn of chat.turns) thread.appendChild(buildTurn(turn));
  autoScroll(true);
}

function buildTurn(turn) {
  const el = document.createElement('div');
  el.className = 'turn';
  el.dataset.turnId = turn.id;
  const names = turnParts(turn).map((m) => NAMES[m]);
  const meta = turn.mode === 'collaborate' ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}, ${turn.rounds} round${turn.rounds === 1 ? '' : 's'}` : `${MODE_LABEL[turn.mode]} alone`;
  el.innerHTML = `<div class="user-msg"><div class="user-bubble"></div></div><div class="turn-meta">${esc(meta)}</div>`;
  $('.user-bubble', el).textContent = turn.prompt;
  if (!turn.prompt) $('.user-bubble', el).remove();
  if (typeof renderTurnAttachments === 'function' && turn.attachments?.length) renderTurnAttachments(turn, el, (currentChat()?.turns.includes(turn) ? state.currentId : state.chats.find((c) => c.turns.includes(turn))?.id) || state.currentId);
  if (turn.mode === 'collaborate') {
    const d = document.createElement('details');
    d.className = 'debate';
    d.open = turn.status === 'running' && !turn.entries.some((e) => e.kind === 'final');
    d.innerHTML = `<summary>${CHEV}<span class="d-title">${dotsFor(turnParts(turn))}Debate</span><span class="d-meta"></span><span class="d-status"></span></summary><div class="debate-body"></div>`;
    $('summary', d).addEventListener('click', () => { d.dataset.userToggled = '1'; });
    el.appendChild(d);
  }
  for (const entry of turn.entries) el.appendChild(buildEntry(turn, entry, el) || document.createComment(''));
  if (turn.status === 'stopped' && !turn.entries.some((e) => e.status === 'stopped')) {
    el.insertAdjacentHTML('beforeend', '<div class="stopped-note">Stopped.</div>');
  }
  updateDebateSummary(turn, el);
  return el;
}

/** Builds an entry. Debate entries are appended into the turn's debate section (returns null). */
function buildEntry(turn, entry, turnEl) {
  const isDebate = entry.kind === 'debate';
  const el = document.createElement('div');
  el.dataset.entryId = entry.id;
  el.className = isDebate ? `d-entry ${entry.model}` : `msg ${entry.kind} ${entry.model}`;
  el.innerHTML =
    '<div class="msg-head"></div><div class="handoff-note"></div><div class="tools"></div><div class="selfcheck-box"></div>' +
    '<div class="md"></div>' +
    (isDebate ? '' : '<div class="msg-actions"><button data-act="copy">Copy</button><button data-act="reuse">Edit prompt</button><button data-act="retry" aria-haspopup="menu">Retry…</button></div>');

  renderEntryHead(turn, entry, el);
  if (isDebate) {
    $('.msg-head', el).onclick = (e) => { if (!e.target.closest('button')) el.classList.toggle('collapsed'); };
    const body = $('.debate-body', turnEl);
    const round = /Round (\d+)/.exec(entry.label)?.[1];
    if (round && !body.querySelector(`[data-round="${round}"]`)) {
      body.insertAdjacentHTML('beforeend', `<div class="round-sep" data-round="${round}">Round ${round}</div>`);
    } else if (!round && !body.querySelector('[data-round="0"]')) {
      body.insertAdjacentHTML('beforeend', '<div class="round-sep" data-round="0">First answers</div>');
    }
    body.appendChild(el);
  } else {
    el.querySelector('[data-act="copy"]').onclick = (ev) => {
      navigator.clipboard.writeText(entry.text || '');
      ev.target.textContent = 'Copied';
      setTimeout(() => (ev.target.textContent = 'Copy'), 1200);
    };
    el.querySelector('[data-act="reuse"]').onclick = () => {
      const input = $('#input');
      input.value = turn.prompt;
      autosize();
      input.focus();
    };
    el.querySelector('[data-act="retry"]').onclick = (ev) => { if (typeof openRetryMenu === 'function') openRetryMenu(turn, ev.currentTarget); };
  }
  updateEntryBody(entry, el);
  return isDebate ? null : el;
}

function entryEl(entryId) { return document.querySelector(`[data-entry-id="${entryId}"]`); }

/** Header: who answered (incl. the local model taking over for Claude/Gemini), label and timer. */
function renderEntryHead(turn, entry, el) {
  const isDebate = entry.kind === 'debate';
  const combined = entry.kind === 'final' && turn.mode === 'collaborate' && entry.label === 'Combined answer';
  const who = combined && !entry.handoff ? turnParts(turn) : entry.model;
  const label = isDebate || entry.kind === 'final' ? entry.label : '';
  const collapsed = el.classList.contains('collapsed');
  el.className = (isDebate ? `d-entry ${entry.model}` : `msg ${entry.kind} ${entry.model}`) + (collapsed ? ' collapsed' : '');
  el.dataset.status = entry.status || ''; // hud.css: a reply still being written gets a running edge
  const modelTag = entry.model === 'local' && entry.modelName ? `<span class="model-tag" title="${esc(entry.modelName)}">${esc(typeof shortModel === 'function' ? shortModel(entry.modelName) : entry.modelName)}</span>` : '';
  $('.msg-head', el).innerHTML = `${isDebate ? CHEV : ''}${dotsFor(who)}<span class="who">${esc(NAMES[entry.model])}</span>${modelTag}` +
    `${entry.handoff ? `<span class="label">for ${esc(NAMES[entry.handoff.from])}</span>` : ''}${label ? `<span class="label">${esc(label)}</span>` : ''}<span class="time"></span>`;
  const h = $('.handoff-note', el);
  if (entry.handoff) {
    const c = entry.handoff;
    h.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13"><path d="M3 8h9M9 5l3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>' +
      `<span><b>${esc(NAMES[c.from])} was unavailable</b> (${esc(c.reason)}), so the local model took over` +
      `${c.compacted ? `, with the conversation compacted from ${(c.before / 1000).toFixed(1)}K to ${(c.after / 1000).toFixed(1)}K characters` : c.before ? ' with the full conversation' : ''}.</span>`;
    h.style.display = '';
  } else h.style.display = 'none';
}

/** Commands and file operations the local model ran, shown above its reply. */
function renderTools(entry, el) {
  const box = $('.tools', el);
  if (!box) return;
  const tools = entry.tools || [];
  box.style.display = tools.length ? '' : 'none';
  for (const row of [...box.querySelectorAll('[data-tool]')]) if (!tools.some((t) => t.id === row.dataset.tool)) row.remove();
  for (const t of tools) {
    let row = box.querySelector(`[data-tool="${t.id}"]`);
    if (!row) {
      row = document.createElement('details');
      row.className = 'tool-call';
      row.dataset.tool = t.id;
      box.appendChild(row);
    }
    const a = t.args || {};
    const what = t.claude ? a.what : t.name === 'run_command' ? a.command : t.name === 'web_search' ? a.query : t.name === 'fetch_url' ? a.url
      : t.name === 'create_agent' ? `${a.name}: ${a.role || ''}` : t.name === 'run_agent' ? `${a.name}: ${a.task || ''}` : t.name === 'spawn_agent' ? `${a.role || ''}${a.engine && a.engine !== 'local' ? ` on ${a.engine}` : ''}: ${a.task || ''}`
      : t.name === 'run_team' ? `${a.pattern || 'parallel'} · ${(Array.isArray(a.members) ? a.members : [a.members]).filter(Boolean).join(', ')}: ${a.task || ''}` : t.name === 'list_agents' ? '' : a.path;
    const verb = { run_command: 'Ran', read_file: 'Read', write_file: 'Wrote', list_dir: 'Listed', web_search: 'Searched', fetch_url: 'Opened',
      create_agent: 'Created agent', run_agent: 'Asked agent', spawn_agent: 'Started a helper', run_team: 'Ran a team', list_agents: 'Listed its agents' }[t.name] || t.name;
    // Unchanged rows stay as they are: rebuilding every row on each event lost scroll position and selections in
    // open output, and could swallow an Allow / Decline click made just as another tool reported.
    const sig = `${t.status}|${t.exitCode}|${(t.output || '').length}|${t.always || ''}|${t.agent || ''}|${what || ''}|${t.name === 'write_file' ? String(a.content || '').length : ''}`;
    if (row._sig === sig) continue;
    row._sig = sig;
    row.classList.toggle('by-agent', !!t.agent);
    row.classList.toggle('agent-call', /_agent$/.test(t.name));
    const icon = t.status === 'running' ? '<span class="spinner"></span>' : `<span class="tc-dot ${t.status}"></span>`;
    const open = row.open;
    row.innerHTML = `<summary>${icon}${t.agent ? `<span class="tc-agent">${esc(t.agent)}</span>` : ''}<span class="tc-verb">${t.claude ? `${t.status === 'awaiting' ? 'Asks to use' : t.status === 'denied' ? 'Declined' : 'Allowed'} ${esc(t.name)}` : t.status === 'awaiting' ? 'Wants to run' : t.status === 'denied' ? 'Declined' : verb}</span><code>${esc(String(what || '').slice(0, 200))}</code>` +
      `${t.exitCode != null && t.exitCode !== 0 ? `<span class="tc-exit">exit ${t.exitCode}</span>` : ''}</summary>` +
      (t.status === 'awaiting' ? `<div class="tc-approve"><button class="small primary" data-ok="1">${t.claude ? 'Allow' : 'Run it'}</button>${t.always ? `<button class="small" data-ok="1" data-always="1" title="Allow this now and for the rest of this chat">Always allow ${esc(t.always)}</button>` : ''}<button class="small" data-ok="0">Decline</button></div>` : '') +
      (t.output ? `<pre>${esc(t.output)}</pre>` : '') +
      (t.name === 'write_file' && a.content ? `<pre class="tc-content">${esc(String(a.content).slice(0, 4000))}</pre>` : '');
    row.open = open || t.status === 'awaiting';
    row.querySelectorAll('[data-ok]').forEach((b) => (b.onclick = (e) => {
      e.preventDefault();
      const always = !!b.dataset.always;
      api.approveTool(t.id, b.dataset.ok === '1', always);
      if (always) toast(`${t.who || (t.claude ? 'Claude' : 'The local model')} can use ${t.always} without asking for the rest of this chat.`);
      t.status = b.dataset.ok === '1' ? (t.claude ? 'done' : 'running') : 'denied';
      renderTools(entry, el);
      renderSidebar();
    }));
  }
}

/**
 * New text arrived for a reply that is still running: only its text (and the live self-check, which is read from the
 * text) is redrawn. Tool rows, memory notes, artifact cards and retry buttons have their own events.
 */
function streamEntryText(entry, el = entryEl(entry.id)) {
  if (!el) return;
  const md = $('.md', el);
  // The first text (replacing the typing dots and the "thinking…" line), an error or a finished reply: the full update.
  if (!md || entry.status !== 'running' || !entry.text || !md._stream && !md.dataset.streaming) { updateEntryBody(entry, el); if (md && entry.status === 'running' && entry.text) md.dataset.streaming = '1'; return; }
  renderStreaming(md, entry.text);
  if (entry.selfChecking || entry.duo?.running) renderSelfCheck(entry, el);
  updateTime(entry, el);
}

function updateEntryBody(entry, el = entryEl(entry.id)) {
  if (!el) return;
  const md = $('.md', el);
  if (md) { md._stream = null; delete md.dataset.streaming; }
  const old = $('.error-box', el);
  if (old) old.remove();
  if (entry.status === 'error' && entry.error) {
    if (entry.text) renderMarkdown(md, entry.text); else md.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'error-box';
    box.innerHTML = `<div>${esc(entry.error.message)}</div>` +
      (entry.error.hint ? `<div class="hint">${inlineCode(entry.error.hint)}</div>` : '') +
      (entry.error.detail ? `<details><summary>Details</summary><pre>${esc(entry.error.detail)}</pre></details>` : '');
    md.after(box);
  } else if (entry.status === 'stopped' && !entry.text) {
    md.innerHTML = '<div class="stopped-note">Stopped.</div>';
  } else if (!entry.text && entry.status === 'running') {
    md.innerHTML = '<div class="typing"><i></i><i></i><i></i></div>';
  } else {
    renderMarkdown(md, entry.text);
  }
  const actions = $('.msg-actions', el);
  if (actions) actions.style.display = entry.status === 'running' ? 'none' : '';
  renderMemoryNotes(entry, el);
  if (typeof renderArtifactCards === 'function') renderArtifactCards(entry, el);
  renderTools(entry, el);
  renderSelfCheck(entry, el);
  updateTime(entry, el);
  if (typeof renderPhase === 'function') renderPhase(entry, el);
  if (typeof renderRetry === 'function') renderRetry(entry, el);
}

/** "Questioned its answer": the local model's self-questioning, live while it runs and collapsible afterwards. */
function renderSelfCheck(entry, el) {
  const box = el.querySelector('.selfcheck-box');
  if (!box) return;
  const live = entry.selfChecking ? (/<self_check>([\s\S]*?)(<\/self_check>|<final>|$)/.exec(entry.text || '') || [])[1] : null;
  const qa = entry.selfCheck || live;
  const duo = duoHtml(entry);
  if (!entry.selfChecking && !entry.selfCheck) { box.innerHTML = duo; if (duo) bindDuoDraft(box, entry); return; }
  const items = String(qa || '').split(/\n(?=Q:)/).map((b) => {
    const q = (/Q:\s*([\s\S]*?)(?=\nA:|$)/.exec(b) || [])[1];
    const a = (/A:\s*([\s\S]*)/.exec(b) || [])[1];
    return q ? `<li><b>${esc(q.trim())}</b>${a ? `<span>${esc(a.trim())}</span>` : ''}</li>` : '';
  }).join('');
  const n = (String(qa || '').match(/^Q:/gm) || []).length;
  const wasOpen = box.querySelector('details.selfcheck:not(.duo)')?.open;
  box.innerHTML = duo + `<details class="selfcheck"${entry.selfChecking || wasOpen ? ' open' : ''}><summary>${entry.selfChecking ? '<span class="spinner"></span>Questioning its answer' : `Questioned its answer${n ? ` (${n} question${n === 1 ? '' : 's'})` : ''}`}</summary>` +
    `<ol>${items || '<li class="dim">Thinking about what could be wrong…</li>'}</ol>` +
    (entry.draft && !entry.selfChecking ? `<details class="draft"><summary>First draft</summary><div class="md small"></div></details>` : '') + '</details>';
  const d = box.querySelector('details.selfcheck:not(.duo) .draft .md');
  if (d) renderMarkdown(d, entry.draft);
  bindDuoDraft(box, entry);
}

/** The duo review: the helper model's points and the main model's revisions, round by round (src/duo.js). */
function duoHtml(entry) {
  const d = entry.duo;
  if (!d || (!d.running && !d.steps?.length)) return '';
  const rounds = (d.steps || []).map((s) => `<li><b>Round ${s.round}: helper ${s.critique === 'OK' ? 'found nothing to fix' : 'raised'}</b>` +
    (s.critique === 'OK' ? '' : `<span>${esc(s.critique)}</span><span class="dim">${s.revised ? 'Revised the answer.' : d.running ? 'Revising…' : 'Kept the answer.'}</span>`) + '</li>').join('');
  const revised = (d.steps || []).filter((s) => s.revised).length;
  const summary = d.running ? '<span class="spinner"></span>Going over the answer with the helper model'
    : `Went over it with the helper model (${d.steps.length} round${d.steps.length === 1 ? '' : 's'}${revised ? `, revised ${revised}×` : ', no changes'})`;
  return `<details class="selfcheck duo"${d.running ? ' open' : ''}><summary>${summary}</summary><ol>${rounds || '<li class="dim">The helper is reading the answer…</li>'}</ol>` +
    (entry.draft && !d.running && revised && !entry.selfCheck ? '<details class="draft"><summary>First draft</summary><div class="md small"></div></details>' : '') + '</details>';
}
function bindDuoDraft(box, entry) {
  const d = box.querySelector('details.duo .draft .md');
  if (d) renderMarkdown(d, entry.draft);
}

function updateTime(entry, el = entryEl(entry.id)) {
  const t = el && $('.time', el);
  if (!t || !entry.startedAt) return;
  t.textContent = fmtDur((entry.endedAt || Date.now()) - entry.startedAt);
}

function updateDebateSummary(turn, turnEl = document.querySelector(`[data-turn-id="${turn.id}"]`)) {
  const d = turnEl && $('.debate', turnEl);
  if (!d) return;
  const n = turn.entries.filter((e) => e.kind === 'debate').length;
  $('.d-meta', d).textContent = `${n} message${n === 1 ? '' : 's'} over ${turn.rounds} round${turn.rounds === 1 ? '' : 's'}`;
  const status = $('.d-status', d);
  if (turn.status === 'running') {
    status.innerHTML = `<span class="spinner"></span><span>${esc(turn.statusText || 'Working…')}</span>`;
  } else {
    const ents = turn.entries.filter((e) => e.startedAt);
    const span = ents.length ? Math.max(...ents.map((e) => e.endedAt || e.startedAt)) - turn.createdAt : 0;
    const label = turn.status === 'done' ? `Finished in ${fmtDur(span)}` : turn.status === 'stopped' ? 'Stopped' : 'Ended with an error';
    status.textContent = label;
  }
}

// Live elapsed time on running entries.
setInterval(() => {
  const chat = currentChat();
  if (!chat) return;
  for (const t of chat.turns) if (t.status === 'running') for (const e of t.entries) if (e.status === 'running') updateTime(e);
}, 1000);

// ---------- events from main ----------
api.onTurnEvent((ev) => {
  if (ev.type === 'activity') { renderActivity(ev.list); return; }
  if (ev.type === 'pull-progress') { onPullProgress(ev); return; }
  if (ev.type === 'capacity-changed' || ev.type === 'local-state') { refreshModels(); return; }
  if (ev.type === 'term-model') { termModelEvent(ev); return; }
  if (ev.type === 'identity-changed') { applyIdentity(ev.identity, true); return; }
  if (ev.type === 'agents-changed') { if ($('#brain').open) refreshBrainView(); return; }
  if (ev.type === 'term-data' || ev.type === 'term-exit') { termShellEvent(ev); return; }
  if (ev.type === 'usage-changed') { usageChanged(); return; }
  if (ev.type === 'brain-changed') {
    refreshBrainCount();
    if ($('#brain').open) refreshBrainView();
    if (ev.reflected) {
      toast(`${NAMES.local} reflected on your conversation${ev.questions ? ` and has ${ev.questions} question${ev.questions === 1 ? '' : 's'} for you` : ''}`, () => openBrain('local'));
    } else {
      for (const n of ev.notes || []) {
        const priv = n.scope && n.scope.length === 1;
        toast(n.op === 'forget' ? `Forgot "${n.name}"` : `${NAMES[n.by] || 'Duet'} ${priv ? 'noted privately' : 'saved to memory'}: ${n.description || n.name}`,
          () => openBrain(n.scope ? tabForScope(scopeKeyOf(n.scope)) : 'shared', n.name));
      }
    }
    return;
  }
  if (ev.type === 'brain-progress') { $('#sourceResult').textContent = `Learning from Gemini history… batch ${ev.batch} of ${ev.of}`; return; }
  const chat = state.chats.find((c) => c.id === ev.chatId);
  if (!chat) return;
  const isCurrent = chat.id === state.currentId;
  let turn = chat.turns.find((t) => t.id === ev.turnId);

  if (ev.type === 'turn-start') {
    if (!turn) {
      turn = ev.turn;
      chat.turns.push(turn);
      if (isCurrent) { $('#empty').classList.add('hidden'); $('#thread').appendChild(buildTurn(turn)); autoScroll(true); }
    } else {
      // A retry runs again inside an existing message.
      turn.status = 'running';
      const tEl = isCurrent && document.querySelector(`[data-turn-id="${turn.id}"]`);
      if (tEl) { tEl.querySelector(':scope > .stopped-note')?.remove(); updateDebateSummary(turn, tEl); }
    }
    state.busy.set(chat.id, turn.id);
    chat.updatedAt = Date.now();
    renderSidebar();
    updateComposer();
    if (typeof refreshRetry === 'function') refreshRetry(chat.id);
    return;
  }
  if (!turn) return;
  const turnEl = isCurrent ? document.querySelector(`[data-turn-id="${turn.id}"]`) : null;

  switch (ev.type) {
    case 'entry-start': {
      if (!turn.entries.some((e) => e.id === ev.entry.id)) turn.entries.push(ev.entry);
      if (turnEl) {
        const el = buildEntry(turn, ev.entry, turnEl);
        if (el) turnEl.appendChild(el);
        // Collapse the debate once the final answer starts, unless the user opened/closed it themselves.
        const d = $('.debate', turnEl);
        if (d && ev.entry.kind === 'final' && !d.dataset.userToggled) d.open = false;
        updateDebateSummary(turn, turnEl);
        autoScroll();
      }
      break;
    }
    case 'delta': {
      const e = turn.entries.find((x) => x.id === ev.entryId);
      if (!e) break;
      e.text += ev.text;
      if (turnEl) scheduleBody(e);
      break;
    }
    case 'phase': {
      const e = turn.entries.find((x) => x.id === ev.entryId);
      if (!e) break;
      e.phase = ev.phase;
      if (turnEl && typeof renderPhase === 'function') renderPhase(e, entryEl(e.id));
      break;
    }
    case 'entry-remove': {
      const i = turn.entries.findIndex((x) => x.id === ev.entryId);
      if (i >= 0) turn.entries.splice(i, 1);
      if (turnEl) entryEl(ev.entryId)?.remove();
      break;
    }
    case 'reset': {
      const e = turn.entries.find((x) => x.id === ev.entryId);
      if (e) { e.text = ''; if (turnEl) updateEntryBody(e); }
      break;
    }
    case 'entry-done': {
      const i = turn.entries.findIndex((x) => x.id === ev.entry.id);
      if (i >= 0) turn.entries[i] = ev.entry; else turn.entries.push(ev.entry);
      if (turnEl) { pending.delete(ev.entry.id); lastBody.delete(ev.entry.id); updateEntryBody(ev.entry); updateDebateSummary(turn, turnEl); autoScroll(); }
      { const done = turnEl && entryEl(ev.entry.id); if (done) done.dataset.status = ev.entry.status || 'done'; } // stops the "still writing" edge (hud.css)
      break;
    }
    case 'entry-update': {
      const i = turn.entries.findIndex((x) => x.id === ev.entry.id);
      if (i < 0) break;
      turn.entries[i] = { ...turn.entries[i], ...ev.entry };
      const el = turnEl && entryEl(ev.entry.id);
      if (el) { renderEntryHead(turn, turn.entries[i], el); updateEntryBody(turn.entries[i], el); }
      break;
    }
    case 'tool': {
      const e = turn.entries.find((x) => x.id === ev.entryId);
      if (!e) break;
      e.tools ||= [];
      const j = e.tools.findIndex((x) => x.id === ev.tool.id);
      const wasWaiting = j >= 0 && e.tools[j].status === 'awaiting';
      if (j >= 0) e.tools[j] = { ...e.tools[j], ...ev.tool }; else e.tools.push(ev.tool);
      if (wasWaiting) renderSidebar();
      const el = turnEl && entryEl(e.id);
      if (el) { renderTools(e, el); autoScroll(); }
      break;
    }
    case 'approve-tool': {
      const e = turn.entries.find((x) => x.id === ev.entryId);
      if (!e) break;
      e.tools ||= [];
      const j = e.tools.findIndex((x) => x.id === ev.id);
      const t = { id: ev.id, name: ev.name, args: ev.args, status: 'awaiting', claude: !!ev.claude, always: ev.always || null, who: ev.who || null };
      if (j >= 0) e.tools[j] = { ...e.tools[j], ...t }; else e.tools.push(t);
      const el = turnEl && entryEl(e.id);
      if (el) { renderTools(e, el); autoScroll(); }
      renderSidebar();
      // From a chat you're not looking at: say which one, and a click opens it.
      const where = isCurrent ? 'in the chat' : `in "${chat.title}" (click to open it)`;
      toast(ev.claude ? `${ev.who || 'Claude'} asks to use ${ev.name}. Allow or decline it ${where}.` : `The local model wants to run a command. Approve it ${where}.`, isCurrent ? null : () => selectChat(chat.id));
      break;
    }
    case 'status': {
      turn.statusText = ev.text;
      if (turnEl) updateDebateSummary(turn, turnEl);
      break;
    }
    case 'turn-done': {
      turn.status = ev.status;
      turn.statusText = null;
      state.busy.delete(chat.id);
      chat.updatedAt = Date.now();
      // Nothing in a finished turn is still being written (a stopped or failed reply included).
      if (turnEl) turnEl.querySelectorAll('[data-status="running"]').forEach((el) => { const e = turn.entries.find((x) => x.id === el.dataset.entryId); el.dataset.status = e?.status && e.status !== 'running' ? e.status : ev.status || 'done'; });
      if (turnEl) {
        updateDebateSummary(turn, turnEl);
        if (ev.status === 'stopped' && !turn.entries.some((e) => e.status === 'stopped')) {
          turnEl.insertAdjacentHTML('beforeend', '<div class="stopped-note">Stopped.</div>');
        }
      }
      renderSidebar();
      updateComposer();
      if (typeof refreshRetry === 'function') refreshRetry(chat.id);
      break;
    }
  }
});

// ---------- composer ----------
const input = $('#input');
function autosize() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 280) + 'px';
  updateComposer();
}
input.addEventListener('input', autosize);
input.addEventListener('keydown', (e) => {
  // Tab in an empty box takes the suggested next message (shown greyed), ready to edit or send.
  if (e.key === 'Tab' && !e.shiftKey && !input.value && input.dataset.suggest) {
    e.preventDefault();
    input.value = input.dataset.suggest;
    input.setSelectionRange(input.value.length, input.value.length);
    autosize();
    return;
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); onSendClick(); }
});

// ---------- next-message suggestion (made in main.js after each reply) ----------
var basePlaceholder = ''; // var: updateComposer may run before this line
function showSuggestion() {
  const c = currentChat();
  const s = c?.suggestion;
  const on = !!(s && c.turns.at(-1)?.id === s.turnId && !state.busy.has(c.id) && state.settings?.suggestNext !== false);
  input.dataset.suggest = on ? s.text : '';
  input.classList.toggle('has-suggest', on);
  input.placeholder = on ? `${s.text}    · Tab to use` : basePlaceholder;
}
api.onTurnEvent((ev) => {
  if (ev.type !== 'suggestion') return;
  const c = state.chats.find((x) => x.id === ev.chatId);
  if (!c) return;
  c.suggestion = { turnId: ev.turnId, text: ev.text };
  if (c.id === state.currentId) showSuggestion();
});

function setMode(mode) {
  state.mode = mode;
  document.querySelectorAll('#modes button').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === mode);
    b.setAttribute('aria-checked', String(b.dataset.mode === mode));
  });
  $('#rounds').classList.toggle('hidden', mode !== 'collaborate');
  $('#parts').classList.toggle('hidden', mode !== 'collaborate');
  const who = state.participants.map((m) => NAMES[m]);
  const list = who.length <= 2 ? who.join(' and ') : `${who.slice(0, -1).join(', ')} and ${who[who.length - 1]}`;
  basePlaceholder = mode === 'collaborate' ? `Ask ${list}…` : `Message ${MODE_LABEL[mode]}…`;
  showSuggestion();
  if (typeof lmNotice === 'function') lmNotice();
}

// Which models take part in Collaborate (at least two).
function renderParts() {
  document.querySelectorAll('#parts button').forEach((b) => {
    const m = b.dataset.p;
    const unavailable = m === 'local' && !state.localReady;
    b.classList.toggle('on', state.participants.includes(m) && !unavailable);
    b.disabled = unavailable;
    b.title = unavailable ? 'Set up a local model in Models first' : state.participants.includes(m) ? `Leave ${NAMES[m]} out` : `Include ${NAMES[m]}`;
  });
}
document.querySelectorAll('#parts button').forEach((b) => (b.onclick = async () => {
  const m = b.dataset.p;
  const next = state.participants.includes(m) ? state.participants.filter((x) => x !== m) : [...state.participants, m];
  if (next.length < 2) { toast('Collaborate needs at least two models.'); return; }
  state.participants = PART_ORDER.filter((x) => next.includes(x));
  renderParts();
  setMode(state.mode);
  state.settings = await api.setSettings({ collabParticipants: state.participants });
}));
document.querySelectorAll('#modes button').forEach((b) => (b.onclick = () => { setMode(b.dataset.mode); input.focus(); }));

function setRounds(n) {
  state.rounds = Math.max(0, Math.min(10, n));
  $('#roundsVal').textContent = state.rounds;
}
$('#roundsDown').onclick = () => setRounds(state.rounds - 1);
$('#roundsUp').onclick = () => setRounds(state.rounds + 1);

function updateComposer() {
  const busy = state.currentId && state.busy.has(state.currentId);
  const send = $('#send');
  send.classList.toggle('stop', !!busy);
  send.title = busy ? 'Stop (Esc)' : 'Send (Enter)';
  send.disabled = !busy && !input.value.trim() && !state.attachments.length;
  showSuggestion();
}

async function onSendClick() {
  const busyTurn = state.currentId && state.busy.get(state.currentId);
  if (busyTurn) { await api.stop(busyTurn); return; }
  const text = input.value.trim();
  const attached = state.attachments.slice();
  if (!text && !attached.length) return;
  let chat = currentChat();
  if (!chat) {
    chat = await api.createChat(state.newChatFolder || null);
    state.newChatFolder = null;
    state.chats.unshift(chat);
    state.currentId = chat.id;
    setChatTab('chats', { render: false });
    renderAll();
  }
  input.value = '';
  state.attachments = [];
  if (typeof renderAttachTray === 'function') renderAttachTray();
  autosize();
  stick = true;
  try {
    const parts = state.participants.filter((m) => m !== 'local' || state.localReady);
    const participants = parts.length >= 2 ? parts : PART_ORDER.filter((m) => (state.settings?.enabledModels || ['claude', 'gemini', 'local']).includes(m) && (m !== 'local' || state.localReady));
    // The local model isn't ready, so the group changed: say who answers instead of switching silently.
    if (state.mode === 'collaborate' && parts.length < state.participants.length) {
      const who = participants.map((m) => NAMES[m]);
      toast(`${NAMES.local} isn't ready, so ${who.length <= 2 ? who.join(' and ') : `${who.slice(0, -1).join(', ')} and ${who.at(-1)}`} answer this one.`);
    }
    const res = await api.send({ chatId: chat.id, mode: state.mode, rounds: state.rounds, prompt: text, files: attached.map((a) => a.file), participants, actor: localStorage.getItem('duetActor') || 'creator-a' });
    chat.title = res.title;
    if (!chat.turns.some((t) => t.id === res.turn.id)) {
      // turn-start normally arrives first; this covers the other ordering.
      chat.turns.push(res.turn);
      renderThread();
    }
    if (state.chats.some((c) => c.id === chat.id)) state.busy.set(chat.id, res.turnId); // not for a chat deleted meanwhile
    renderSidebar();
    renderTitle();
    updateComposer();
  } catch (err) {
    input.value = text;
    state.attachments = attached;
    if (typeof renderAttachTray === 'function') renderAttachTray();
    autosize();
    alert(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
  }
}
$('#send').onclick = onSendClick;

$('#newChat').onclick = () => { state.currentId = null; state.newChatFolder = null; setChatTab('chats', { render: false }); renderAll(); input.focus(); };
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key.toLowerCase() === 'n' && !inEditorOrTerminal(e)) { e.preventDefault(); $('#newChat').click(); } // Ctrl+N in a shell is the shell's
});

// ---------- settings & CLI status ----------
const dlg = $('#settings');
const form = $('#settingsForm');

function showCliStatus(r) {
  for (const [key, info] of Object.entries(r)) {
    const pill = document.querySelector(`.cli-pill[data-cli="${key === 'codex' ? 'chatgpt' : key}"]`);
    if (!pill) continue;
    pill.classList.toggle('ok', !!info.ok);
    pill.classList.toggle('bad', !info.ok);
    pill.title = info.ok ? `${info.path}\n${info.version || ''}` : info.problem || 'Problem';
  }
}

function showCheckResult(r) {
  const box = $('#checkResult');
  const row = (name, i) =>
    `<div><b>${name}</b>: ${i.ok ? '<span class="ok">ready</span>' : `<span class="bad">${inlineCode(i.problem || 'not working')}</span>`}` +
    `${i.version ? ` · ${esc(i.version)}` : ''}<br><code>${esc(i.path || 'not found')}</code></div>`;
  box.innerHTML = row('Claude Code', r.claude) + row('Antigravity (agy)', r.agy) + (r.codex ? row('Codex CLI (ChatGPT)', r.codex) : '') + (r.grok ? row('Grok Build', r.grok) : '');
  box.classList.add('show');
}

async function runCheck(showInDialog) {
  const r = await api.checkClis();
  showCliStatus(r);
  if (showInDialog) showCheckResult(r);
  return r;
}

// Tabs (Models, Chats, General, Your data, Updates), like the Models panel. One form underneath, so Save and Cancel
// cover every tab.
let settingsTab = 'models';
function showSettingsTab(tab) {
  settingsTab = tab;
  document.querySelectorAll('#settingsTabs [data-stab]').forEach((b) => { b.classList.toggle('active', b.dataset.stab === tab); b.setAttribute('aria-selected', String(b.dataset.stab === tab)); });
  document.querySelectorAll('#settings [data-spane]').forEach((p) => p.classList.toggle('hidden', p.dataset.spane !== tab));
}
document.querySelectorAll('#settingsTabs [data-stab]').forEach((b) => (b.onclick = () => showSettingsTab(b.dataset.stab)));
$('#closeSettingsX').onclick = () => dlg.close('cancel');

// Check CLIs saves the form so the check uses it; closing without saving puts these values back.
let formBefore = null, formSavedByCheck = false;
async function openSettings(withCheck, tab) {
  dlg.returnValue = '';
  showSettingsTab(tab || (withCheck ? 'models' : settingsTab));
  state.settings = await api.getSettings();
  formBefore = {};
  formSavedByCheck = false;
  for (const el of form.elements) if (el.name && el.name in state.settings) { el.value = state.settings[el.name] ?? ''; formBefore[el.name] = state.settings[el.name]; }
  $('#checkResult').classList.remove('show');
  dlg.showModal();
  if (withCheck) runCheck(true);
}
$('#openSettings').onclick = () => openSettings(false);
$('#cliStatus').onclick = () => openSettings(true);
// Not an inline onclick: the page's CSP (script-src 'self') blocks those, which left Cancel doing nothing.
$('#cancelSettings').onclick = () => dlg.close('cancel');
$('#runCheck').onclick = async (e) => {
  e.target.disabled = true;
  e.target.textContent = 'Checking…';
  // Save path changes first so the check uses them.
  await saveSettingsFromForm();
  formSavedByCheck = true;
  await runCheck(true);
  e.target.disabled = false;
  e.target.textContent = 'Check CLIs';
};
form.querySelectorAll('[data-pick]').forEach((b) => (b.onclick = async () => {
  const p = await api.pickFile('Choose executable');
  if (p) form.elements[b.dataset.pick].value = p;
}));
form.querySelectorAll('[data-pick-folder]').forEach((b) => (b.onclick = async () => {
  const p = await api.pickFolder('Choose working folder');
  if (p) form.elements[b.dataset.pickFolder].value = p;
}));

async function saveSettingsFromForm() {
  const patch = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'number' && el.value.trim() === '') continue; // left blank: keep the current value, not 0
    patch[el.name] = el.type === 'number' ? Number(el.value) : el.value.trim();
  }
  state.settings = await api.setSettings(patch);
}
dlg.addEventListener('close', async () => {
  if (dlg.returnValue === 'save') {
    await saveSettingsFromForm();
    setRounds(state.settings.defaultRounds);
    runCheck(false);
  } else if (formSavedByCheck && formBefore) {
    state.settings = await api.setSettings(formBefore);
    runCheck(false);
  }
  formSavedByCheck = false;
});

// ---------- boot ----------
// Starts once every script has run (the later ones add to the renderers it uses), so the first draw is complete.
async function boot() {
  api.local.elevated().then((on) => { document.body.classList.toggle('is-admin', !!on); $('#adminBadge').classList.toggle('hidden', !on); }).catch(() => {});
  state.settings = await api.getSettings();
  state.chats = await api.listChats();
  state.participants = (state.settings.collabParticipants || ['claude', 'gemini']).filter((m) => PART_ORDER.includes(m));
  if (state.participants.length < 2) state.participants = ['claude', 'gemini'];
  renderParts();
  setMode(state.settings.defaultMode || 'collaborate');
  setRounds(Number.isFinite(state.settings.defaultRounds) ? state.settings.defaultRounds : 2);
  // Start on the tab you left, and open your newest chat (not a background Self-evolution run).
  setChatTab(state.chatTab, { render: false });
  const recent = [...state.chats].filter((c) => !isSelfChat(c)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  state.currentId = recent?.id || null;
  renderAll();
  if (typeof draftRestore === 'function') draftRestore(); // drafts kept across a window reload (attach-ui.js)
  input.focus();
  runCheck(false);
  refreshBrainCount();
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true }); else boot();
