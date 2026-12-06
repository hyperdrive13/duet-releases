/* Keyboard: Ctrl+1…5 makes one model answer alone (the model keys under the message box, in order), Ctrl+Shift+1…5
   adds or removes one for a collaboration, Ctrl+/ lists every shortcut. Loaded after shell-ui.js. Names start with "ky". */
'use strict';

/** The model keys under the message box you can see, in order: Ctrl+1 is the first. */
const kyKeys = () => [...document.querySelectorAll("#keys .key")].filter((k) => k.offsetParent);
// Ctrl+N: that model answers alone. Ctrl+Shift+N: add it to (or leave it out of) the group, like clicking its key.
document.addEventListener("keydown", (e) => {
  if (!e.ctrlKey || e.altKey || e.metaKey || inEditorOrTerminal(e)) return; // Ctrl+1 in PowerShell or the editor isn't a model switch
  const digit = /^Digit([1-9])$/.exec(e.code)?.[1];
  if (digit) {
    e.preventDefault();
    const k = kyKeys()[+digit - 1];
    if (!k) return;
    if (k.disabled) { toast(k.title); return; }
    if (e.shiftKey) k.click();
    else { setMode(k.dataset.k); input.focus(); }
  } else if (!e.shiftKey && (e.key === "/" || e.code === "Slash") && !e.target.closest?.("#codePanel")) { // the Code editor uses Ctrl+/ to comment lines
    e.preventDefault();
    kyOpen();
  }
});
// The keys' tooltips name their shortcut.
const _renderKeysForKy = renderKeys;
renderKeys = function () {
  _renderKeysForKy();
  kyKeys().forEach((k, i) => { if (!k.disabled) k.title += `
Ctrl+${i + 1}: only ${NAMES[k.dataset.k]} · Ctrl+Shift+${i + 1}: add or remove`; });
};
renderKeys();

function kyOpen() {
  const dlg = $('#keysDlg');
  if (dlg.open) { dlg.close(); return; }
  const modes = kyKeys().slice(0, 9).map((k, i) => [`Ctrl+${i + 1}`, `${k.textContent.trim()} answers alone`]);
  const quick = $('#quickKey')?.value || '';
  const groups = [
    ['Chats', [['Ctrl+N', 'New chat'], ['Ctrl+K', 'Search chats'], ['Ctrl+F', 'Find in this chat (Enter / Shift+Enter: next / previous)'], ['Enter', 'Open the first match (in search)'], ['Esc', 'Clear the search'],
      ['Alt+↑ / Alt+↓', 'Previous / next chat'], ['↑ / ↓', 'Move through the chat list (Tab to reach it)'], ['F2', 'Rename the chat (in the list)'], ['Delete', 'Delete the chat (in the list)']]],
    ['Message box', [...modes, ['Ctrl+Shift+1…5', 'Add or remove a model (they collaborate)'], ['Enter', 'Send'], ['Shift+Enter', 'New line'], ['Esc', 'Stop the reply'], ['↑', 'Edit your last message (empty box)'], ['Tab', 'Use the suggested next message'], ['/', 'Use a saved prompt']]],
    ['Panels', [['Ctrl+Shift+A', 'Artifacts'], ['Ctrl+`', 'Terminal'], ['Ctrl+/', 'This list']]],
    ['Text size', [['Ctrl+= / Ctrl+-', 'Bigger / smaller'], ['Ctrl+0', 'Reset'], ['Ctrl+mouse wheel', 'Bigger / smaller']]],
    ...(quick ? [['Anywhere in Windows', [[quick, 'Quick ask (change it in Settings → General)']]]] : []),
  ];
  const keys = (k) => k.split(' or ').map((x) => x.split(' / ').map((y) => `<kbd>${esc(y)}</kbd>`).join(' / ')).join(' or ');
  $('#keysList').innerHTML = groups.map(([title, rows]) => `<section><h3>${esc(title)}</h3><dl>${rows.map(([k, what]) => `<dt>${keys(k)}</dt><dd>${esc(what)}</dd>`).join('')}</dl></section>`).join('');
  dlg.showModal();
}
$('#keysClose').onclick = () => $('#keysDlg').close();
$('#keysDlg').addEventListener('click', (e) => { if (e.target.id === 'keysDlg') e.target.close(); });
$('#openKeys').onclick = () => { $('#settings').close('cancel'); kyOpen(); };
