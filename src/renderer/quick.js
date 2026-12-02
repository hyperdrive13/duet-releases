/* Quick-ask box: type, pick who answers, Enter to ask (opens Duet at the new chat), Ctrl+Enter to ask in the
   background, Esc to close. */
'use strict';
const q = document.getElementById('q');
const keys = [...document.querySelectorAll('.q-keys button')];
let mode = 'claude';

function setMode(m) {
  mode = m;
  for (const b of keys) b.setAttribute('aria-checked', String(b.dataset.m === m));
}
for (const b of keys) b.onclick = () => { setMode(b.dataset.m); q.focus(); };

window.duet.quick.onOpen(({ mode: m, localReady, enabled }) => {
  const on = enabled || ['claude', 'gemini', 'local'];
  for (const b of keys) {
    b.hidden = b.dataset.m !== 'all' && !on.includes(b.dataset.m);
    if (b.dataset.m === 'local') b.disabled = !localReady;
  }
  const usable = (x) => x === 'all' || (on.includes(x) && (x !== 'local' || localReady));
  setMode(usable(m) ? m : on.find(usable) || 'claude');
  q.focus();
  q.select();
});

async function ask(background) {
  const text = q.value.trim();
  if (!text) return;
  const r = await window.duet.quick.ask(text, mode, background);
  if (r?.ok) q.value = '';
}
q.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); window.duet.quick.close(); }
  else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); ask(e.ctrlKey); }
  else if (e.altKey && /^[1-9]$/.test(e.key)) { e.preventDefault(); const b = keys.filter((k) => !k.hidden)[Number(e.key) - 1]; if (b && !b.disabled) setMode(b.dataset.m); }
});
document.getElementById('quickForm').onsubmit = (e) => { e.preventDefault(); ask(false); };
setMode('claude');
q.focus();
