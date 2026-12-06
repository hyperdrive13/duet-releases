/* "Always allow" rules of the open chat: a header button (shown once something is allowed) lists them, and each one
   can be forgotten so the model asks again. Loaded after power-ui.js. Top-level names start with "al". */
'use strict';

/** 'grok|Run command|echo' -> { who: 'Grok', what: 'echo commands' }. */
function alDescribe(key) {
  const [model, name, prog] = String(key).split('|');
  const who = model === 'local' ? 'Local model' : (typeof NAMES !== 'undefined' && NAMES[model]) || model;
  return { who, what: prog ? `${prog} commands` : name };
}
function alRender() {
  const rules = currentChat()?.allowRules || [];
  const btn = $('#allowBtn');
  btn.classList.toggle('hidden', !rules.length);
  $("#allowCount").innerHTML = `${rules.length}<span class="al-word"> allowed</span>`;
  btn.title = rules.length ? `Allowed without asking in this chat:\n${rules.map((k) => { const d = alDescribe(k); return `${d.who}: ${d.what}`; }).join('\n')}` : '';
}
let alMenu = null;
const alClose = () => { alMenu?.remove(); alMenu = null; };
function alOpen(anchor) {
  const chat = currentChat();
  const rules = chat?.allowRules || [];
  if (!chat || !rules.length) return;
  alMenu = document.createElement('div');
  alMenu.className = 'retry-menu allow-menu';
  alMenu.setAttribute('role', 'menu');
  alMenu.innerHTML = '<div class="retry-note">Allowed without asking in this chat. Remove one and the model asks again.</div>' +
    rules.map((k) => { const d = alDescribe(k); return `<div class="allow-rule"><span><b>${esc(d.who)}</b> ${esc(d.what)}</span><button class="allow-x" data-key="${esc(k)}" title="Ask again for this" aria-label="Remove ${esc(d.who)} ${esc(d.what)}">×</button></div>`; }).join('') +
    (rules.length > 1 ? '<button role="menuitem" data-all="1">Remove all</button>' : '');
  document.body.appendChild(alMenu);
  const r = anchor.getBoundingClientRect();
  alMenu.style.maxWidth = '340px';
  alMenu.style.left = `${Math.min(r.left, window.innerWidth - alMenu.offsetWidth - 8)}px`;
  alMenu.style.top = `${r.bottom + 6}px`;
  alMenu.querySelectorAll('button').forEach((b) => (b.onclick = async (e) => {
    e.stopPropagation();
    const key = b.dataset.all ? null : b.dataset.key;
    chat.allowRules = await api.forgetAllowed(chat.id, key);
    toast(key ? `${alDescribe(key).who} will ask again before ${alDescribe(key).what.replace(/ commands$/, '')}.` : 'Every model in this chat will ask again.');
    alClose();
    alRender();
    if (chat.allowRules.length) alOpen(anchor);
  }));
}
$('#allowBtn').onclick = (e) => { if (alMenu) alClose(); else alOpen(e.currentTarget); };
document.addEventListener('mousedown', (e) => { if (alMenu && !alMenu.contains(e.target) && !e.target.closest('#allowBtn')) alClose(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && alMenu) alClose(); });

// Main tells us when a rule is added (Always allow) or removed.
api.onTurnEvent((ev) => {
  if (ev.type !== 'allow-rules') return;
  const c = state.chats.find((x) => x.id === ev.chatId);
  if (c) c.allowRules = ev.rules;
  if (ev.chatId === state.currentId) alRender();
});
const _renderTitleForAllow = renderTitle;
renderTitle = function () { _renderTitleForAllow(); alClose(); alRender(); };
alRender();
