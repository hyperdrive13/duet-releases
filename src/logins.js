// Settings → Logins: sign-in status for every service Duet connects to, with sign-in / sign-out
// and the exact command to run for anything that isn't connected yet.
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');
const { resolveExe, cleanEnv } = require('./cli');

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
  execFile(exe, args, { env: cleanEnv(), windowsHide: true, encoding: 'utf8', timeout, shell: /\.(cmd|bat)$/i.test(exe) },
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

/** Opens a visible console window running the CLI (sign-in needs the user's browser and keyboard). */
function openWindow(title, exe, args) {
  const inner = [`"${exe}"`, ...args].join(' ');
  const child = spawn('cmd.exe', ['/d', '/c', 'start', `"${title}"`, 'cmd.exe', '/k', `"${inner}"`], {
    env: cleanEnv(), detached: true, stdio: 'ignore', windowsHide: false, windowsVerbatimArguments: true,
  });
  child.unref();
}

async function act(id, action, settings) {
  const s = SERVICES.find((x) => x.id === id);
  if (!s) throw new Error(`Unknown service: ${id}`);
  if (action === 'install') {
    const child = spawn('cmd.exe', ['/d', '/c', 'start', `"Install ${s.app}"`, 'powershell.exe', '-NoExit', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `"${s.install}"`], {
      env: cleanEnv(), detached: true, stdio: 'ignore', windowsHide: false, windowsVerbatimArguments: true,
    });
    child.unref();
    return { opened: true, note: `Installing ${s.app} in a new window. Close it when it finishes, then press Refresh.` };
  }
  const exe = resolveExe(s.exe, settings[s.pathKey]);
  if (!exe) throw new Error(`${s.app} is not installed. Run: ${s.install}`);
  if (action === 'login') {
    openWindow(`${s.name} sign-in`, exe, s.login);
    return { opened: true, note: s.loginNote || 'Finish signing in in the window that opened (it may open your browser).' };
  }
  if (action === 'logout') {
    if (!s.logout) { openWindow(`${s.name} sign-out`, exe, []); return { opened: true, note: s.logoutNote }; }
    const r = await run(exe, s.logout, 30000);
    return { opened: false, note: r.out.split(/\r?\n/).slice(-2).join(' ') || (r.code ? 'Sign-out failed.' : 'Signed out.') };
  }
  throw new Error(`Unknown action: ${action}`);
}

module.exports = { status, act };
