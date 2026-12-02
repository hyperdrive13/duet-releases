// Right-click menu: spelling suggestions for misspelled words (Windows' own spellchecker, in your Windows languages),
// "Add to dictionary", plus the usual Cut / Copy / Paste / Select all, and Copy link / Open link for links.
const { Menu, shell, clipboard } = require('electron');

function attachContextMenu(win) {
  const wc = win.webContents;
  wc.on('context-menu', (_e, p) => {
    const items = [];
    const sep = () => { if (items.length && items[items.length - 1].type !== 'separator') items.push({ type: 'separator' }); };

    if (p.isEditable && p.misspelledWord) {
      const suggestions = (p.dictionarySuggestions || []).slice(0, 6);
      if (suggestions.length) {
        for (const s of suggestions) items.push({ label: s, click: () => wc.replaceMisspelling(s) });
      } else {
        items.push({ label: 'No spelling suggestions', enabled: false });
      }
      sep();
      items.push({ label: `Add "${p.misspelledWord}" to dictionary`, click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) });
      sep();
    }

    if (p.linkURL && /^https?:/i.test(p.linkURL)) {
      items.push({ label: 'Open link in browser', click: () => shell.openExternal(p.linkURL) });
      items.push({ label: 'Copy link address', click: () => clipboard.writeText(p.linkURL) });
      sep();
    }

    const f = p.editFlags || {};
    if (p.isEditable) {
      items.push({ role: 'undo', enabled: f.canUndo }, { role: 'redo', enabled: f.canRedo }, { type: 'separator' });
      items.push({ role: 'cut', enabled: f.canCut }, { role: 'copy', enabled: f.canCopy }, { role: 'paste', enabled: f.canPaste });
      items.push({ type: 'separator' }, { role: 'selectAll', enabled: f.canSelectAll });
    } else if (p.selectionText && p.selectionText.trim()) {
      items.push({ role: 'copy', enabled: f.canCopy !== false });
      sep();
      items.push({ role: 'selectAll' });
    }

    while (items.length && items[items.length - 1].type === 'separator') items.pop();
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });
}

module.exports = { attachContextMenu };
