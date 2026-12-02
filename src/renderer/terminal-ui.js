/* Terminal panel: "Model activity" shows every command the local model runs, live; "PowerShell" is an
   interactive shell in the project folder (or Duet's workspace). Uses xterm.js. Loaded after app.js. */
'use strict';

const termState = { open: false, tab: 'model', shellId: null, autoOpened: false };
const XTERM_THEME = {
  background: '#1b1b19', foreground: '#e6e3da', cursor: '#d97757', selectionBackground: '#5a4a40',
  black: '#262624', red: '#e5686b', green: '#5cb87f', yellow: '#d6b25a', blue: '#6d9cf5', magenta: '#c9a3e6', cyan: '#7fc6c2', white: '#e6e3da',
  brightBlack: '#6b6862', brightRed: '#f08a8c', brightGreen: '#7fd49d', brightYellow: '#e8c878', brightBlue: '#8fb3f0', brightMagenta: '#dcbdf2', brightCyan: '#a2dcd8', brightWhite: '#faf9f5',
};
const mkTerm = (opts = {}) => new Terminal({
  fontFamily: '"Cascadia Code", "Cascadia Mono", Consolas, monospace', fontSize: 12.5, lineHeight: 1.2,
  theme: XTERM_THEME, cursorBlink: true, scrollback: 5000, convertEol: true, allowProposedApi: true, ...opts,
});

const modelTerm = mkTerm({ disableStdin: true, cursorBlink: false, cursorStyle: 'bar', cursorInactiveStyle: 'none' });
const modelFit = new FitAddon.FitAddon();
modelTerm.loadAddon(modelFit);
modelTerm.open($('#termModel'));
modelTerm.writeln('\x1b[2mCommands the local model runs appear here as they happen.\x1b[0m');

let shellTerm = null, shellFit = null;
function ensureShell() {
  if (shellTerm) return;
  shellTerm = mkTerm();
  shellFit = new FitAddon.FitAddon();
  shellTerm.loadAddon(shellFit);
  shellTerm.open($('#termShell'));
  shellTerm.onData((d) => termState.shellId && api.term.write(termState.shellId, d));
  shellTerm.onResize(({ cols, rows }) => termState.shellId && api.term.resize(termState.shellId, cols, rows));
}
async function startShell() {
  ensureShell();
  fitTerms();
  if (termState.shellId) return;
  termState.shellId = await api.term.start(shellTerm.cols, shellTerm.rows, state.currentId);
  shellTerm.focus();
}

function fitTerms() {
  if (!termState.open) return;
  requestAnimationFrame(() => {
    try { if (termState.tab === 'model') modelFit.fit(); else shellFit?.fit(); } catch { /* hidden */ }
  });
}
window.addEventListener('resize', fitTerms);

function setTermOpen(open) {
  termState.open = open;
  $('#termDrawer').classList.toggle('hidden', !open);
  $('#termToggle').classList.toggle('active', open);
  if (open) { fitTerms(); if (termState.tab === 'shell') startShell(); }
}
function setTermTab(tab) {
  termState.tab = tab;
  document.querySelectorAll('#termTabs button').forEach((b) => b.classList.toggle('active', b.dataset.t === tab));
  $('#termModel').classList.toggle('hidden', tab !== 'model');
  $('#termShell').classList.toggle('hidden', tab !== 'shell');
  const chatDir = currentChat()?.projectDir;
  $('#termHint').textContent = tab === 'model' ? 'Commands the local model runs appear here live.' : `PowerShell in ${chatDir || (chatDir === '' ? '' : state.settings.projectDir) || 'Duet\'s workspace'}`;
  if (tab === 'shell') startShell(); else fitTerms();
}
$('#termToggle').onclick = () => setTermOpen(!termState.open);
$('#termClose').onclick = () => setTermOpen(false);
$('#termClear').onclick = () => (termState.tab === 'model' ? modelTerm : shellTerm)?.clear();
document.querySelectorAll('#termTabs button').forEach((b) => (b.onclick = () => setTermTab(b.dataset.t)));
document.addEventListener('keydown', (e) => { if (e.ctrlKey && e.key === '`') { e.preventDefault(); setTermOpen(!termState.open); } });

/** Live output of the local model's commands. */
function termModelEvent(ev) {
  if (ev.start) {
    // Open the panel the first time the model runs something, so you can watch it work.
    if (!termState.open && !termState.autoOpened) { termState.autoOpened = true; setTermTab('model'); setTermOpen(true); }
    const time = new Date().toLocaleTimeString();
    modelTerm.writeln('');
    modelTerm.writeln(`\x1b[35m●\x1b[0m \x1b[2m${time}  ${ev.agent ? `agent ${ev.agent}` : NAMES.local}  ${ev.cwd || ''}\x1b[0m`);
    modelTerm.writeln(`\x1b[1;35mPS>\x1b[0m \x1b[1m${String(ev.command || '').replace(/\r?\n/g, '\r\n    ')}\x1b[0m`);
  } else if (ev.text != null) {
    modelTerm.write(ev.text.replace(/\r?\n/g, '\r\n'));
  } else if (ev.end) {
    modelTerm.writeln(ev.exitCode === 0 ? '\x1b[2m[exit 0]\x1b[0m' : `\x1b[31m[exit ${ev.exitCode}]\x1b[0m`);
  }
}

/** Output of the interactive PowerShell. */
function termShellEvent(ev) {
  if (ev.id !== termState.shellId) return;
  if (ev.type === 'term-data') shellTerm?.write(ev.data);
  else { shellTerm?.writeln('\r\n\x1b[2m[PowerShell exited. Switch tabs to start a new one.]\x1b[0m'); termState.shellId = null; }
}
