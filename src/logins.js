// Settings → Logins: sign-in status for every service Duet connects to, with sign-in / sign-out
// and the exact command to run for anything that isn't connected yet.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { resolveExe, cleanEnv, hiddenLaunch } = require('./cli');

const HOME = os.homedir();

// install: PowerShell command that installs the CLI. login/logout: args for the CLI (null = not available).
const SERVICES = [
  { id: 'claude', name: 'Claude', app: 'Claude Code', exe: 'claude', pathKey: 'claudePath',
    install: 'irm https://claude.ai/install.ps1 | iex', login: ['auth', 'login'], logout: ['auth', 'logout'] },
  { id: 'gemini', name: 'Gemini', app: 'Antigravity CLI (agy)', exe: 'agy', pathKey: 'agyPath',
    install: 'winget install Google.AntigravityCLI', login: [], logout: null,
    loginNote: 'In the window that opens choose "Google OAuth", press Enter, then finish in the browser.',
    logoutNote: 'agy has no sign-out command: a window opens with agy, type / to see its commands and pick the sign-out one.' },
  { id: 'chatgpt', name: 'ChatGPT', app: 'Codex CLI', exe: 'codex', pathKey: 'codexPath',
    install: 'npm.cmd install -g @openai/codex', login: ['login'], logout: ['logout'] },
  { id: 'grok', name: 'Grok', app: 'Grok Build', exe: 'grok', pathKey: 'grokPath',
    install: 'irm https://x.ai/cli/install.ps1 | iex', login: ['login'], logout: ['logout'] },
];

const run = (exe, args, timeout = 20000) => new Promise((resolve) => {
  const [file, argv, verbatim] = hiddenLaunch(exe, args);
  execFile(file, argv, { env: cleanEnv(), windowsHide: true, windowsVerbatimArguments: verbatim, encoding: 'utf8', timeout },
    (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, out: `${stdout || ''}${stderr || ''}`.trim() }));
});

/** Gemini (agy) keeps no readable sign-in file; its log says "not logged into Antigravity" while signed out. */
function agyFromLog() {
  const log = path.join(HOME, '.gemini', 'antigravity-cli', 'cli.log');
  try {
    const st = fs.statSync(log);
    const fd = fs.openSync(log, 'r');
    const len = Math.min(st.size, 64 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean).slice(-40);
    if (lines.some((l) => /not logged in/i.test(l))) return { signedIn: false, detail: 'agy reports it is not signed in.' };
    return { signedIn: true, detail: 'agy is running without sign-in errors.' };
  } catch {
    return { signedIn: null, detail: 'agy has not run yet, so its sign-in is unknown.' };
  }
}

async function checkOne(s, settings) {
  const exe = resolveExe(s.exe, settings[s.pathKey]);
  const row = { id: s.id, name: s.name, app: s.app, path: exe || '', installed: !!exe, signedIn: false, detail: '',
    installCmd: s.install, loginCmd: `${s.exe} ${s.login.join(' ')}`.trim(), logoutCmd: s.logout ? `${s.exe} ${s.logout.join(' ')}` : '',
    loginNote: s.loginNote || '', logoutNote: s.logoutNote || '', canLogout: true };
  if (!exe) { row.detail = `${s.app} is not installed.`; return row; }
  if (s.id === 'claude') {
    const r = await run(exe, ['auth', 'status']);
    try {
      const j = JSON.parse(r.out);
      row.signedIn = !!j.loggedIn;
      row.detail = j.loggedIn ? [j.authMethod, j.email || j.account?.email, j.subscriptionType].filter(Boolean).join(' · ') : 'Not signed in.';
    } catch { row.signedIn = null; row.detail = r.out.slice(0, 200) || 'Could not read the sign-in status.'; }
  } else if (s.id === 'chatgpt') {
    const r = await run(exe, ['login', 'status']);
    row.signedIn = /logged in/i.test(r.out) && !/not logged in/i.test(r.out);
    row.detail = r.out.split(/\r?\n/)[0] || 'Not signed in.';
  } else if (s.id === 'grok') {
    const home = process.env.GROK_HOME || path.join(HOME, '.grok');
    const file = ['auth.json', 'credentials.json'].map((f) => path.join(home, f)).find((f) => fs.existsSync(f));
    row.signedIn = !!file || !!process.env.XAI_API_KEY;
    row.detail = row.signedIn ? (file ? 'Signed in (saved credentials found).' : 'Using the XAI_API_KEY variable.') : 'No saved Grok sign-in found.';
  } else if (s.id === 'gemini') {
    Object.assign(row, agyFromLog());
  }
  return row;
}

/** Status of every service, checked in parallel. */
async function status(settings) {
  const rows = await Promise.all(SERVICES.map((s) => checkOne(s, settings).catch((e) => ({ id: s.id, name: s.name, app: s.app, installed: false, signedIn: null, detail: String(e.message || e), installCmd: s.install }))));
  rows.push({ id: 'hf', name: 'Hugging Face', app: 'Read token (optional)', installed: true, signedIn: !!settings.hfToken,
    detail: settings.hfToken ? 'Token saved: gated models (Llama, Gemma…) can be downloaded.' : 'Only needed for gated models. Public models download without it.',
    tokenUrl: 'https://huggingface.co/settings/tokens', canLogout: true });
  return rows;
}


// Sign-in and install never open a console window (Jay: no terminal windows, ever). They run hidden inside Duet;
// a sign-in that opens the browser still works there. Their output goes to logins.log in Duet's data folder.
let logDir = null;
function setLogDir(dir) { logDir = dir; }
const sessions = new Map(); // service id -> hidden sign-in / install process

function logFd() {
  try { return logDir ? fs.openSync(path.join(logDir, 'logins.log'), 'a') : 'ignore'; } catch { return 'ignore'; }
}

/** Starts a program hidden (a .cmd/.bat goes through cmd.exe, hidden too). */
function startHidden(id, file, argv, verbatim) {
  const out = logFd();
  const child = spawn(file, argv, { env: cleanEnv(), windowsHide: true, windowsVerbatimArguments: verbatim, stdio: ['ignore', out, out] });
  if (typeof out === 'number') fs.close(out, () => {});
  sessions.set(id, child);
  const done = () => { if (sessions.get(id) === child) sessions.delete(id); };
  child.on('error', done);
  child.on('close', done);
  return child;
}

function startCliHidden(id, exe, args) {
  const q = (a) => (/[\s&()^|<>"]/.test(a) ? '"' + String(a).replace(/"/g, '""') + '"' : a);
  const [file, argv, verbatim] = hiddenLaunch(exe, args, q);
  return startHidden(id, file, argv, verbatim);
}

function stopHidden(id) {
  const child = sessions.get(id);
  if (!child || child.exitCode !== null || !child.pid) return;
  sessions.delete(id);
  try { spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {}); } catch { /* gone */ }
}

async function act(id, action, settings) {
  const s = SERVICES.find((x) => x.id === id);
  if (!s) throw new Error(`Unknown service: ${id}`);
  if (action === 'install') {
    stopHidden(s.id);
    startHidden(s.id, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', s.install], false);
    return { opened: true, hidden: true, note: 'Installing ' + s.app + ' hidden in the background (no console window). Press Refresh when it finishes; its output is in logins.log in Duet\'s data folder.' };
  }
  const exe = resolveExe(s.exe, settings[s.pathKey]);
  if (!exe) throw new Error(`${s.app} is not installed. Run: ${s.install}`);
  if (action === 'login') {
    stopHidden(s.id); // a second click restarts a sign-in that is still waiting
    startCliHidden(s.id, exe, s.login);
    return { opened: true, hidden: true, note: (s.loginNote ? s.loginNote + ' ' : '') + "Signing in runs hidden inside Duet (no console window); finish in the browser if one opens. If it needs typing, run the sign-in command below in Duet's Terminal panel." };
  }
  if (action === 'logout') {
    if (!s.logout) return { opened: false, note: s.name + ' has no sign-out command. Run ' + s.exe + ' in Duet\'s Terminal panel, type / to see its commands and pick the sign-out one.' };
    const r = await run(exe, s.logout, 30000);
    return { opened: false, note: r.out.split(/\r?\n/).slice(-2).join(' ') || (r.code ? 'Sign-out failed.' : 'Signed out.') };
  }
  throw new Error(`Unknown action: ${action}`);
}

module.exports = { status, act, setLogDir };
