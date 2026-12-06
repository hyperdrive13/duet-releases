// Runners for the two local CLIs.
//   claude -p  -> plain child process, prompt on stdin, stream-json on stdout.
//   agy -p     -> pseudo-terminal (node-pty / ConPTY), because agy hangs or prints nothing without a TTY.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const pty = require('node-pty');

const HOME = process.env.USERPROFILE || process.env.HOME || '';
const LOCAL = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const ROAMING = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

const FALLBACKS = {
  claude: [path.join(HOME, '.local', 'bin', 'claude.exe'), path.join(ROAMING, 'npm', 'claude.cmd')],
  agy: [path.join(LOCAL, 'agy', 'bin', 'agy.exe')],
  codex: [path.join(ROAMING, 'npm', 'codex.cmd'), path.join(HOME, '.local', 'bin', 'codex.exe')],
  grok: [path.join(HOME, '.grok', 'bin', 'grok.exe'), path.join(HOME, '.local', 'bin', 'grok.exe'), path.join(LOCAL, 'grok', 'bin', 'grok.exe'), path.join(ROAMING, 'npm', 'grok.cmd')],
};

// Variables a parent Claude Code session (or Electron itself) may leak into children. Leaving them in makes
// the child `claude` look for host-provided auth and report "Not logged in".
const LEAKY_ENV = /^(CLAUDECODE|CLAUDE_CODE_.*|CLAUDE_AGENT_SDK_.*|CLAUDE_PID|CLAUDE_PREVIEW_.*|ANTHROPIC_BASE_URL|ELECTRON_RUN_AS_NODE)$/i;

function cleanEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!LEAKY_ENV.test(k)) env[k] = v;
  // Make sure freshly installed CLIs are on PATH even if this process started before they were installed.
  const extra = [path.join(HOME, '.local', 'bin'), path.join(LOCAL, 'agy', 'bin'), path.join(ROAMING, 'npm'), path.join(HOME, '.grok', 'bin')];
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'Path';
  env[key] = [env[key] || '', ...extra].join(';');
  return env;
}

function resolveExe(name, configured) {
  if (configured && fs.existsSync(configured)) return configured;
  try {
    const out = execFileSync('where.exe', [name], { env: cleanEnv(), windowsHide: true, encoding: 'utf8' });
    const hit = out.split(/\r?\n/).map((s) => s.trim()).find((s) => /\.(exe|cmd|bat)$/i.test(s));
    if (hit) return hit;
  } catch { /* not on PATH */ }
  return (FALLBACKS[name] || []).find((p) => fs.existsSync(p)) || null;
}

const stripAnsi = (s) =>
  s
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b[=>()][0-9A-Za-z]?/g, '');

class CliError extends Error {
  constructor(message, { hint, detail } = {}) {
    super(message);
    this.hint = hint;
    this.detail = detail;
  }
}

/**
 * Ends a model's process and everything it started. On Windows a .cmd runs inside cmd.exe, and killing cmd.exe
 * alone leaves the real CLI (and any command it was running) working in the background.
 */
function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      require('child_process').spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
      return;
    } catch { /* fall through */ }
  }
  try { child.kill(); } catch { /* already gone */ }
}

/**
 * Stops a model only when it stops making progress: `idleMs` with nothing from it (no text, no thinking, no tool
 * step), or a hard cap of six times that (at least an hour) for a reply that never ends. Long answers that keep
 * working, like building a big file, are no longer cut off at a fixed time. Call bump() on every sign of life.
 */
function watchdog(name, idleMs, onFire) {
  const min = (ms) => Math.round(ms / 60000);
  const capMs = Math.max(idleMs * 6, 3600000);
  let idle = null;
  const fire = (msg) => { clear(); onFire(new CliError(msg, { hint: 'stalled' })); };
  const bump = () => { clearTimeout(idle); idle = setTimeout(() => fire(`${name} stopped responding: nothing from it for ${min(idleMs)} min.`), idleMs); };
  const onCap = () => fire(`${name} was still going after ${min(capMs)} min, so Duet stopped it.`);
  let capLeft = capMs, capFrom = Date.now();
  let cap = setTimeout(onCap, capLeft);
  function clear() { clearTimeout(idle); clearTimeout(cap); }
  // While it waits for you (a permission question in the chat), silence is not a stall, and the wait doesn't count
  // toward the cap: the cap's clock pauses until you answer.
  let held = 0;
  const hold = () => { if (!held++) { clearTimeout(idle); clearTimeout(cap); capLeft -= Date.now() - capFrom; } };
  const release = () => { if (!held) return; if (!--held) { capFrom = Date.now(); cap = setTimeout(onCap, Math.max(0, capLeft)); bump(); } };
  bump();
  return { bump: () => { if (!held) bump(); }, clear, hold, release };
}

// Usage-limit / rate-limit messages from either CLI. These trigger the hand-off to the local model.
const CAPACITY = /usage limit|limit reached|rate.?limit|too many requests|429|overloaded|out of (extra )?usage|5-hour limit|weekly limit|session limit|credit balance|quota|resource.?exhausted|capacity/i;

function friendlyClaudeError(text) {
  if (CAPACITY.test(text)) {
    return new CliError('Claude has hit a usage or rate limit.', { hint: 'capacity', detail: text });
  }
  if (/not logged in|please run \/login|invalid api key|oauth/i.test(text)) {
    return new CliError('Claude Code CLI is not signed in.', {
      hint: 'Open a terminal, run `claude auth login`, then send your message again.', detail: text,
    });
  }
  if (/no conversation found|session.*not found/i.test(text)) {
    return new CliError('Claude session not found.', { detail: text, hint: 'session-missing' });
  }
  return new CliError('Claude CLI failed.', { detail: text });
}

/**
 * Run one `claude -p` turn.
 * @returns {Promise<{text: string, sessionId: string|null}>}
 */
function runClaude({ exe, prompt, sessionId, model, cwd, addDirs = [], extraArgs = [], idle = null, timeoutMs, onDelta, onLimits, onPhase, signal }) {
  return new Promise((resolve, reject) => {
    if (!exe) return reject(new CliError('Claude CLI not found.', { hint: 'Set its path in Settings.' }));
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'];
    if (sessionId) args.push('--resume', sessionId);
    if (model) args.push('--model', model);
    for (const d of addDirs) if (d) args.push('--add-dir', d);
    args.push(...extraArgs); // permission mode (Settings → Claude permissions)

    const isScript = /\.(cmd|bat)$/i.test(exe);
    // A .cmd runs through cmd.exe, which splits on spaces, so paths like a project folder need quotes.
    const q = (a) => (isScript && /[\s&()^|<>]/.test(a) ? `"${a}"` : a);
    const child = spawn(q(exe), args.map(q), { cwd, env: cleanEnv(), windowsHide: true, shell: isScript });
    let buf = '', stderr = '', streamed = '', lastAssistant = '', result = null, sid = sessionId || null;
    let finished = false;

    const finish = (fn) => { if (!finished) { finished = true; dog.clear(); fn(); } };
    const kill = () => killTree(child);
    const dog = watchdog('Claude', timeoutMs, (err) => { kill(); finish(() => reject(err)); });
    if (idle) Object.assign(idle, { hold: dog.hold, release: dog.release });
    signal?.addEventListener('abort', () => { kill(); finish(() => reject(new CliError('Stopped.', { hint: 'aborted' }))); });
    // What Claude is doing while no text shows yet: thinking, or a tool step (reading, writing a file, ...).
    let phase = null;
    const setPhase = (p) => { if (p !== phase) { phase = p; try { onPhase?.(p); } catch { /* display only */ } } };

    const handle = (line) => {
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      dog.bump();
      if (ev.session_id) sid = ev.session_id;
      if (ev.type === 'system' && ev.subtype === 'thinking_tokens') setPhase('thinking');
      if (ev.type === 'stream_event') {
        const e = ev.event || {};
        if (e.type === 'content_block_start') {
          const b = e.content_block || {};
          setPhase(b.type === 'thinking' || b.type === 'redacted_thinking' ? 'thinking' : b.type === 'tool_use' ? `tool:${b.name || ''}` : b.type === 'text' ? 'writing' : phase);
        }
        if (e.type === 'message_start' && streamed) { streamed += '\n\n'; onDelta?.('\n\n'); }
        if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') {
          streamed += e.delta.text;
          onDelta?.(e.delta.text);
        }
      } else if (ev.type === 'assistant') {
        const t = (ev.message?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
        if (t) lastAssistant = t;
      } else if (ev.type === 'rate_limit_event') {
        const l = claudeLimits(ev.rate_limit_info);
        if (l) { try { onLimits?.(l); } catch { /* best-effort */ } }
      } else if (ev.type === 'result') {
        result = ev;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i).trim()); buf = buf.slice(i + 1); }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (err) => finish(() => reject(new CliError(`Could not start Claude: ${err.message}`))));
    child.on('close', (code) => {
      if (buf.trim()) handle(buf.trim());
      finish(() => {
        if (result && !result.is_error && typeof result.result === 'string') {
          return resolve({ text: result.result.trim() || lastAssistant || streamed, sessionId: sid, usage: claudeUsage(result) });
        }
        const text = (result?.result || '') + '\n' + stderr + '\n' + (lastAssistant || streamed);
        if (!result && code === 0 && (lastAssistant || streamed)) return resolve({ text: lastAssistant || streamed, sessionId: sid });
        // Judge the error by what the CLI reported, not by the answer text (an answer about "rate limits" isn't a limit).
        const errText = ((result?.result || '') + '\n' + stderr).trim();
        const e = friendlyClaudeError(errText || `claude exited with code ${code}`);
        e.detail = text.trim() || e.detail;
        reject(e);
      });
    });

    child.stdin.on('error', () => { /* process died before reading stdin; reported via close */ });
    child.stdin.end(prompt);
  });
}

/**
 * Claude's plan limits from a stream-json rate_limit_event: how much of the 5-hour and weekly
 * windows is used (0-100) and when each resets. Returns null when the event carries no windows.
 */
function claudeLimits(info) {
  if (!info) return null;
  const w = info.unifiedWindows || {};
  const win = (x) => (x && typeof x.utilization === 'number' ? { pct: Math.round(x.utilization * 1000) / 10, resetsAt: x.resetsAt ? x.resetsAt * 1000 : null } : null);
  const out = { status: info.status || null, fiveHour: win(w.five_hour), week: win(w.seven_day), at: Date.now() };
  // Older CLIs only say which window is limiting and whether the call was allowed.
  if (!out.fiveHour && !out.week && info.status !== 'rejected') return null;
  return out;
}

/** Normalised usage from a claude -p result event. */
function claudeUsage(r) {
  const u = r.usage || {};
  return {
    modelName: Object.keys(r.modelUsage || {})[0] || null,
    input: u.input_tokens || 0, output: u.output_tokens || 0,
    cacheRead: u.cache_read_input_tokens || 0, cacheWrite: u.cache_creation_input_tokens || 0,
    thinking: u.output_tokens_details?.thinking_tokens || 0,
    costUsd: typeof r.total_cost_usd === 'number' ? r.total_cost_usd : null,
    durationMs: r.duration_ms ?? null,
  };
}

/** Normalised usage from an agy result event. */
function agyUsage(r, model) {
  const u = r.usage || {};
  return {
    modelName: model || null,
    input: u.input_tokens || 0, output: u.output_tokens || 0,
    cacheRead: u.cache_read_tokens || 0, cacheWrite: 0, thinking: u.thinking_tokens || 0,
    costUsd: null,
    durationMs: r.duration_seconds != null ? Math.round(r.duration_seconds * 1000) : null,
  };
}

// Windows limits a command line to ~32k chars. Longer prompts go to a file that agy is told to read.
const AGY_ARG_LIMIT = 24000;

/**
 * Run one `agy -p` turn inside a pseudo-terminal.
 * @returns {Promise<{text: string, sessionId: string|null}>}
 */
function runAgy({ exe, prompt, sessionId, model, cwd, addDirs = [], timeoutMs, onDelta, signal }) {
  return new Promise((resolve, reject) => {
    if (!exe) return reject(new CliError('Antigravity CLI (agy) not found.', { hint: 'Set its path in Settings.' }));

    let promptArg = prompt, tmpFile = null;
    if (prompt.length > AGY_ARG_LIMIT) {
      const dir = path.join(cwd, '.duet');
      fs.mkdirSync(dir, { recursive: true });
      tmpFile = path.join(dir, `message-${Date.now()}.md`);
      fs.writeFileSync(tmpFile, prompt, 'utf8');
      promptArg = `Your full message is too long for the command line, so it is saved in this file: ${tmpFile}\n` +
        'Read the entire file, then respond to its contents exactly as if they had been sent to you directly as this message. ' +
        'Do not mention the file in your reply.';
    }

    const args = ['-p', promptArg, '--output-format', 'stream-json'];
    if (sessionId) args.push('--conversation', sessionId);
    if (model) args.push('--model', model);
    for (const d of addDirs) if (d) args.push('--add-dir', d);

    let term;
    try {
      // Very wide terminal so ConPTY never hard-wraps a long JSON line.
      term = pty.spawn(exe, args, { name: 'xterm-256color', cols: 30000, rows: 200, cwd, env: cleanEnv() });
    } catch (err) {
      return reject(new CliError(`Could not start agy: ${err.message}`));
    }

    let buf = '', raw = '', text = '', result = null, sid = sessionId || null, lastStep = null, finished = false;
    const cleanup = () => { if (tmpFile) fs.rm(tmpFile, { force: true }, () => {}); };
    const finish = (fn) => { if (!finished) { finished = true; dog.clear(); cleanup(); fn(); } };
    const kill = () => { try { term.kill(); } catch { /* already gone */ } };
    const dog = watchdog('Gemini', timeoutMs, (err) => { kill(); err.detail = stripAnsi(raw).slice(-2000); finish(() => reject(err)); });
    signal?.addEventListener('abort', () => { kill(); finish(() => reject(new CliError('Stopped.', { hint: 'aborted' }))); });

    const handle = (line) => {
      const s = stripAnsi(line).trim();
      const start = s.indexOf('{');
      if (start < 0) return;
      let ev;
      try { ev = JSON.parse(s.slice(start)); } catch { return; }
      if (ev.conversation_id) sid = ev.conversation_id;
      if (ev.event === 'init' && ev.init?.conversation_id) sid = ev.init.conversation_id;
      const su = ev.step_update;
      if (su) {
        if (su.conversation_id) sid = su.conversation_id;
        if (su.step_type === 'agent_response' && su.text_delta) {
          if (lastStep !== null && lastStep !== su.step_index && text) { text += '\n\n'; onDelta?.('\n\n'); }
          lastStep = su.step_index;
          text += su.text_delta;
          onDelta?.(su.text_delta);
        }
      }
      if (ev.event === 'result' || ev.result?.status) {
        result = ev.result || ev;
        if (result.conversation_id) sid = result.conversation_id;
      }
    };

    term.onData((d) => {
      dog.bump();
      raw += d;
      if (raw.length > 400000) raw = raw.slice(-200000);
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); }
    });
    term.onExit(({ exitCode }) => {
      if (buf) handle(buf);
      finish(() => {
        if (result && /success/i.test(result.status || '')) {
          return resolve({ text: (result.response || text).trim(), sessionId: sid, usage: agyUsage(result, model) });
        }
        const tail = stripAnsi(raw).trim().slice(-2000);
        if (!result && exitCode === 0 && text.trim()) return resolve({ text: text.trim(), sessionId: sid });
        if (!tail && !text) {
          return reject(new CliError('agy returned no output.', { hint: 'Check that agy is signed in: run `agy` once in a terminal.' }));
        }
        const msg = result?.error || result?.message || result?.status || `agy exited with code ${exitCode}`;
        // The error, not the streamed answer: drop agy's JSON event lines (they carry the reply and conversation ids).
        const errText = `${msg}\n${tail.split(/\r?\n/).filter((l) => !l.trim().startsWith('{')).join('\n')}`;
        const notFound = /conversation[^\n]{0,60}(not found|invalid|unknown)|(not found|invalid|unknown)[^\n]{0,40}conversation/i.test(errText);
        if (CAPACITY.test(errText)) {
          return reject(new CliError('Gemini has hit a usage or rate limit.', { detail: tail, hint: 'capacity' }));
        }
        reject(new CliError(`Gemini (agy) failed: ${msg}`, { detail: tail, hint: notFound ? 'session-missing' : undefined }));
      });
    });
  });
}

/** Quick health check: finds both executables, reads versions and Claude's auth status. */
async function checkClis(settings) {
  const env = cleanEnv();
  // stdout and stderr together, whatever the exit code.
  const runBoth = (exe, args) => {
    const r = require('child_process').spawnSync(exe, args, { env, windowsHide: true, encoding: 'utf8', timeout: 20000, shell: /\.(cmd|bat)$/i.test(exe) });
    return `${r.stdout || ''}\n${r.stderr || ''}`.trim();
  };
  const run = (exe, args) => {
    try {
      return execFileSync(exe, args, { env, windowsHide: true, encoding: 'utf8', timeout: 20000, shell: /\.(cmd|bat)$/i.test(exe) }).trim();
    } catch (e) {
      return ((e.stdout || '') + (e.stderr || '')).trim() || null;
    }
  };
  const claudeExe = resolveExe('claude', settings.claudePath);
  const agyExe = resolveExe('agy', settings.agyPath);
  const out = { claude: { path: claudeExe, ok: false }, agy: { path: agyExe, ok: false } };
  if (claudeExe) {
    out.claude.version = run(claudeExe, ['--version']);
    const auth = run(claudeExe, ['auth', 'status']);
    try {
      const j = JSON.parse(auth);
      out.claude.loggedIn = !!j.loggedIn;
      out.claude.ok = !!j.loggedIn;
      if (!j.loggedIn) out.claude.problem = 'Not signed in. Run `claude auth login` in a terminal.';
    } catch {
      out.claude.ok = !!out.claude.version;
    }
  } else out.claude.problem = 'Not found. Set the path in Settings.';
  if (agyExe) {
    out.agy.version = run(agyExe, ['--version']);
    out.agy.ok = !!out.agy.version;
  } else out.agy.problem = 'Not found. Set the path in Settings.';
  // ChatGPT and Grok through their CLIs: only checked when switched on that way.
  const { enabledModels, viaOf } = require('./providers');
  const on = enabledModels(settings);
  if (on.includes('chatgpt') && viaOf('chatgpt', settings) === 'cli') {
    const exe = resolveExe('codex', settings.codexPath);
    out.codex = { path: exe, ok: false };
    if (exe) {
      out.codex.version = run(exe, ['--version']);
      // Codex prints its sign-in status on stderr.
      const st = runBoth(exe, ['login', 'status']);
      out.codex.loggedIn = /logged in/i.test(st) && !/not logged in/i.test(st);
      out.codex.ok = !!out.codex.version && out.codex.loggedIn;
      if (!out.codex.loggedIn) out.codex.problem = 'Not signed in. Run `codex login` in a terminal.';
    } else out.codex.problem = 'Not found. Install it with `npm install -g @openai/codex`.';
  }
  if (on.includes('grok') && viaOf('grok', settings) === 'cli') {
    const exe = resolveExe('grok', settings.grokPath);
    out.grok = { path: exe, ok: false };
    if (exe) {
      out.grok.version = run(exe, ['--version']);
      out.grok.ok = !!out.grok.version;
      const home = process.env.GROK_HOME || path.join(HOME, '.grok');
      if (!fs.existsSync(path.join(home, 'auth.json')) && !process.env.XAI_API_KEY) out.grok.note = 'If Grok says it is not signed in, run `grok login` in a terminal.';
    } else out.grok.problem = 'Not found. Install Grok Build (see Settings).';
  }
  return out;
}

module.exports = { claudeLimits, runClaude, runAgy, resolveExe, checkClis, CliError, cleanEnv, stripAnsi, CAPACITY, watchdog, killTree };
