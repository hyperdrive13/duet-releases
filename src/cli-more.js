// Runners for the subscription CLIs of ChatGPT and Grok.
//   codex exec --json   -> OpenAI's Codex CLI signed in with ChatGPT; one JSON event per line.
//   grok agent stdio    -> xAI's Grok Build as an ACP agent (Agent Client Protocol, JSON-RPC over stdin/stdout).
// Both run the way Duet runs Claude: they may read files, but they don't change anything on the PC.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { CliError, CAPACITY, cleanEnv, stripAnsi, watchdog, killTree } = require('./cli');

// Windows limits a command line to ~32k chars; cmd.exe (for .cmd wrappers) also mangles newlines and quotes.
const ARG_LIMIT = 24000;
const isScript = (exe) => /\.(cmd|bat)$/i.test(exe);
const quoter = (exe) => (a) => (isScript(exe) && /[\s&()^|<>"]/.test(a) ? `"${String(a).replace(/"/g, '""')}"` : a);

/** Saves a long prompt to a file and returns a one-line instruction to read it. */
function promptViaFile(cwd, prompt) {
  const dir = path.join(cwd, '.duet');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `message-${Date.now()}.md`);
  fs.writeFileSync(file, prompt, 'utf8');
  return {
    file,
    text: `Your full message is saved in this file: ${file} . Read the entire file, then respond to its contents exactly as if they had been sent to you directly as this message. Do not mention the file in your reply.`,
  };
}

function codexError(text) {
  if (CAPACITY.test(text)) return new CliError('ChatGPT has hit a usage or rate limit.', { hint: 'capacity', detail: text });
  if (/not (logged|signed) in|login|unauthori[sz]ed|401|auth/i.test(text)) {
    return new CliError('The Codex CLI is not signed in.', { hint: 'Open a terminal, run `codex login`, sign in with ChatGPT, then send your message again.', detail: text });
  }
  if (/(session|thread|rollout|conversation).{0,40}(not found|no such|missing|unknown)|no (saved )?session/i.test(text)) {
    return new CliError('ChatGPT session not found.', { hint: 'session-missing', detail: text });
  }
  return new CliError(`ChatGPT (Codex) failed: ${String(text).split('\n').filter(Boolean).pop()?.slice(0, 200) || 'no output'}`, { detail: text });
}

// ---------- ChatGPT plan limits ----------
// `codex exec --json` doesn't print the plan's limits, but Codex saves them in the session's rollout file
// (CODEX_HOME/sessions/YYYY/MM/DD/rollout-<time>-<session id>.jsonl) as token_count events with
// rate_limits: { primary, secondary: { used_percent, window_minutes, resets_at (unix seconds) } }.
const codexFiles = new Map();
const codexHome = () => process.env.CODEX_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.codex');

/** The rollout file of a Codex session, searching the newest day folders first (a resumed session keeps its first day's folder). */
function codexRollout(sessionId, home = codexHome()) {
  if (!sessionId) return null;
  const known = codexFiles.get(sessionId);
  if (known && fs.existsSync(known)) return known;
  const root = path.join(home, 'sessions');
  const desc = (dir) => { try { return fs.readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort().reverse(); } catch { return []; } };
  let days = 0;
  for (const y of desc(root)) for (const m of desc(path.join(root, y))) for (const d of desc(path.join(root, y, m))) {
    if (++days > 120) return null;
    const dir = path.join(root, y, m, d);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    const hit = names.find((n) => n.endsWith(`${sessionId}.jsonl`));
    if (hit) { codexFiles.set(sessionId, path.join(dir, hit)); return path.join(dir, hit); }
  }
  return null;
}

function windowLabel(min) {
  if (min === 300) return '5-hour';
  if (min === 10080) return 'weekly';
  if (!min) return 'usage';
  return min % 1440 === 0 ? `${min / 1440}-day` : min % 60 === 0 ? `${min / 60}-hour` : `${min}-minute`;
}

/** ChatGPT's plan limits from a rate_limits snapshot, in the shape Limits takes. */
function codexLimitsFrom(rl, eventMs = Date.now()) {
  if (!rl) return null;
  const windows = [];
  for (const slot of ['primary', 'secondary']) {
    const w = rl[slot];
    if (!w || typeof w.used_percent !== 'number') continue;
    const min = Number(w.window_minutes) || 0;
    let resetsAt = null;
    if (w.resets_at) resetsAt = w.resets_at > 1e12 ? w.resets_at : w.resets_at * 1000;
    else if (w.resets_in_seconds != null) resetsAt = eventMs + w.resets_in_seconds * 1000;
    windows.push({ key: min === 300 ? 'fiveHour' : min === 10080 ? 'week' : `w${min || slot}`, label: windowLabel(min), pct: Math.round(w.used_percent * 10) / 10, resetsAt });
  }
  if (!windows.length) return null;
  return { status: rl.rate_limit_reached_type ? 'rejected' : 'allowed', windows, at: Date.now() };
}

/** The latest plan limits Codex saved for a session (null when there are none). */
function codexLimits(sessionId, home) {
  const file = codexRollout(sessionId, home);
  if (!file) return null;
  let text;
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    const len = Math.min(size, 512 * 1024);
    const b = Buffer.alloc(len);
    fs.readSync(fd, b, 0, len, size - len);
    fs.closeSync(fd);
    text = b.toString('utf8');
  } catch { return null; }
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('rate_limits')) continue;
    let o;
    try { o = JSON.parse(lines[i]); } catch { continue; }
    const ev = o.payload || o.msg || o;
    const l = codexLimitsFrom(ev.rate_limits, Date.parse(o.timestamp) || Date.now());
    if (l) return l;
  }
  return null;
}

/**
 * One `codex exec` turn.
 * @returns {Promise<{text: string, sessionId: string|null, usage: object|null}>}
 */
function runCodex({ exe, prompt, sessionId, model, effort, cwd, timeoutMs, onDelta, onLimits, signal, fullAccess = false, env: extraEnv = null }) {
  return new Promise((resolve, reject) => {
    if (!exe) return reject(new CliError('Codex CLI not found.', { hint: 'Install it (`npm install -g @openai/codex`) or set its path in Settings.' }));
    const q = quoter(exe);
    const args = ['exec', '--json', '--skip-git-repo-check', '-C', cwd];
    // Full access (Matrix → Cloud models): commands run without approvals or the sandbox, as in a terminal.
    if (fullAccess) args.push('--dangerously-bypass-approvals-and-sandbox');
    if (model) args.push('-m', model);
    // Reasoning effort (Models → Configuration): a Codex config override.
    if (['minimal', 'low', 'medium', 'high'].includes(effort)) args.push('-c', `model_reasoning_effort=${effort}`);
    let tmp = null, stdin = null;
    if (sessionId) {
      // Resuming takes the follow-up as an argument; long or multi-line ones (through cmd.exe) go via a file.
      args.push('resume', sessionId);
      if (prompt.length > ARG_LIMIT || (isScript(exe) && /[\r\n"%^&|<>]/.test(prompt))) { tmp = promptViaFile(cwd, prompt); args.push(tmp.text); }
      else args.push(prompt);
    } else {
      args.push('-');
      stdin = prompt;
    }
    let child;
    try { child = spawn(q(exe), args.map(q), { cwd, env: { ...cleanEnv(), ...(extraEnv || {}) }, windowsHide: true, shell: isScript(exe) }); }
    catch (err) { return reject(new CliError(`Could not start Codex: ${err.message}`)); }

    let buf = '', stderr = '', text = '', sid = sessionId || null, usage = null, failure = null, finished = false;
    const finish = (fn) => { if (!finished) { finished = true; dog.clear(); if (tmp) fs.rm(tmp.file, { force: true }, () => {}); fn(); } };
    const kill = () => killTree(child);
    const dog = watchdog('ChatGPT (Codex)', timeoutMs, (err) => { kill(); finish(() => reject(err)); });
    signal?.addEventListener('abort', () => { kill(); finish(() => reject(new CliError('Stopped.', { hint: 'aborted' }))); });

    const handle = (line) => {
      const s = line.trim();
      if (!s.startsWith('{')) return;
      let ev;
      try { ev = JSON.parse(s); } catch { return; }
      if (ev.type === 'thread.started' && ev.thread_id) sid = ev.thread_id;
      else if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item.text) {
        const add = (text ? '\n\n' : '') + ev.item.text;
        text += add;
        onDelta?.(add);
      } else if (ev.type === 'turn.completed' && ev.usage) {
        const u = ev.usage;
        usage = { modelName: model || null, input: u.input_tokens || 0, output: u.output_tokens || 0, cacheRead: u.cached_input_tokens || 0, thinking: u.reasoning_output_tokens || 0 };
      } else if (ev.type === 'turn.failed' || ev.type === 'error') {
        failure = ev.error?.message || ev.message || JSON.stringify(ev);
      }
    };
    child.stdout.on('data', (d) => { dog.bump(); buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { handle(buf.slice(0, i)); buf = buf.slice(i + 1); } });
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 200000) stderr = stderr.slice(-100000); });
    child.on('error', (err) => finish(() => reject(new CliError(`Could not start Codex: ${err.message}`))));
    child.on('close', (code) => {
      if (buf) handle(buf);
      finish(() => {
        // The plan's 5-hour and weekly limits, as Codex saved them for this session.
        try { const l = codexLimits(sid); if (l) onLimits?.(l); } catch { /* best-effort */ }
        if (text.trim() && !failure) return resolve({ text: text.trim(), sessionId: sid, usage });
        reject(codexError([failure, stripAnsi(stderr).trim().slice(-2000)].filter(Boolean).join('\n') || `codex exited with code ${code}`));
      });
    });
    if (stdin != null) { child.stdin.on('error', () => {}); child.stdin.end(stdin); } else child.stdin.end();
  });
}

function grokError(text) {
  if (CAPACITY.test(text)) return new CliError('Grok has hit a usage or rate limit.', { hint: 'capacity', detail: text });
  if (/auth|sign.?in|log.?in|unauthori[sz]ed|token|401/i.test(text)) {
    return new CliError('Grok Build is not signed in.', { hint: 'Open a terminal, run `grok login`, then send your message again.', detail: text });
  }
  return new CliError(`Grok failed: ${String(text).split('\n').filter(Boolean).pop()?.slice(0, 200) || 'no output'}`, { detail: text });
}

/**
 * One Grok turn over ACP: initialize, authenticate, load (or start) the session, send the prompt.
 * @returns {Promise<{text: string, sessionId: string|null, usage: object|null}>}
 */
function runGrok({ exe, prompt, sessionId, model, cwd, timeoutMs, onDelta, signal, fullAccess = false, env: extraEnv = null }) {
  return new Promise((resolve, reject) => {
    if (!exe) return reject(new CliError('Grok Build not found.', { hint: 'Install it (`irm https://x.ai/cli/install.ps1 | iex` in PowerShell) or set its path in Settings.' }));
    const q = quoter(exe);
    const env = { ...cleanEnv(), ...(extraEnv || {}) };
    if (model) env.GROK_DEFAULT_MODEL = model;
    let child;
    try { child = spawn(q(exe), ['--no-auto-update', 'agent', 'stdio'], { cwd, env, windowsHide: true, shell: isScript(exe) }); }
    catch (err) { return reject(new CliError(`Could not start Grok: ${err.message}`)); }

    let buf = '', stderr = '', text = '', sid = null, nextId = 1, loading = false, finished = false, usage = null;
    const pending = new Map();
    const finish = (fn) => { if (!finished) { finished = true; dog.clear(); try { child.stdin.end(); } catch { /* closed */ } setTimeout(() => killTree(child), 300); fn(); } };
    const dog = watchdog('Grok', timeoutMs, (err) => finish(() => reject(err)));
    const write = (msg) => { try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n'); } catch { /* closed */ } };
    const call = (method, params) => new Promise((res, rej) => { const id = nextId++; pending.set(id, { res, rej }); write({ id, method, params }); });
    signal?.addEventListener('abort', () => {
      if (sid) write({ method: 'session/cancel', params: { sessionId: sid } });
      finish(() => reject(new CliError('Stopped.', { hint: 'aborted' })));
    });

    const onMessage = (m) => {
      if (m.id != null && !m.method && pending.has(m.id)) {
        const p = pending.get(m.id); pending.delete(m.id);
        if (m.error) p.rej(Object.assign(new Error(m.error.message || JSON.stringify(m.error)), { rpc: m.error })); else p.res(m.result || {});
        return;
      }
      if (m.method === 'session/update') {
        const u = m.params?.update;
        if (!loading && u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && u.content.text) {
          text += u.content.text;
          onDelta?.(u.content.text);
        }
        return;
      }
      if (m.id != null && m.method) {
        // Requests from Grok. With full access its permission requests are allowed; otherwise declined.
        if (m.method === 'session/request_permission') {
          const opts = m.params?.options || [];
          const opt = fullAccess
            ? opts.find((o) => o.kind === 'allow_always') || opts.find((o) => /allow/.test(o.kind || '')) || null
            : opts.find((o) => /reject/.test(o.kind || '')) || null;
          write({ id: m.id, result: { outcome: opt ? { outcome: 'selected', optionId: opt.optionId } : { outcome: 'cancelled' } } });
        } else write({ id: m.id, error: { code: -32601, message: 'Not supported by Duet' } });
      }
    };
    child.stdout.on('data', (d) => {
      dog.bump();
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line.startsWith('{')) continue;
        try { onMessage(JSON.parse(line)); } catch { /* not JSON-RPC */ }
      }
    });
    child.stderr.on('data', (d) => { stderr += d; if (stderr.length > 200000) stderr = stderr.slice(-100000); });
    child.on('error', (err) => finish(() => reject(new CliError(`Could not start Grok: ${err.message}`))));
    child.on('close', (code) => {
      for (const p of pending.values()) p.rej(new Error(stripAnsi(stderr).trim().slice(-1500) || `grok exited with code ${code}`));
      pending.clear();
      finish(() => reject(grokError(stripAnsi(stderr).trim().slice(-2000) || `grok exited with code ${code}`)));
    });
    child.stdin.on('error', () => {});

    (async () => {
      const init = await call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
      const methods = (init.authMethods || []).map((a) => a.id);
      const methodId = process.env.XAI_API_KEY && methods.includes('xai.api_key') ? 'xai.api_key' : 'cached_token';
      try { await call('authenticate', { methodId, _meta: { headless: true } }); }
      catch (err) { throw grokError(`authentication failed: ${err.message}`); }
      if (sessionId && init.agentCapabilities?.loadSession) {
        loading = true;
        try { await call('session/load', { sessionId, cwd, mcpServers: [] }); sid = sessionId; }
        catch (err) { throw new CliError('Grok session not found.', { hint: 'session-missing', detail: err.message }); }
        finally { loading = false; }
      } else if (sessionId) {
        throw new CliError('This Grok Build cannot reopen sessions.', { hint: 'session-missing' });
      } else {
        const s = await call('session/new', { cwd, mcpServers: [] });
        sid = s.sessionId;
      }
      const r = await call('session/prompt', { sessionId: sid, prompt: [{ type: 'text', text: prompt }] });
      const u = r.usage || r._meta?.usage;
      if (u) usage = { modelName: model || null, input: u.inputTokens || u.input_tokens || 0, output: u.outputTokens || u.output_tokens || 0 };
      if (r.stopReason === 'refusal') throw new CliError('Grok declined to answer.');
      if (!text.trim()) throw new CliError('Grok sent an empty reply.', { detail: stripAnsi(stderr).slice(-1500) });
      return { text: text.trim(), sessionId: sid, usage };
    })().then((res) => finish(() => resolve(res)), (err) => finish(() => reject(err instanceof CliError ? err : grokError(err.message))));
  });
}

module.exports = { runCodex, runGrok, codexError, grokError, codexLimits, codexLimitsFrom };
