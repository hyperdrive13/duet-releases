// Local model support: talks to Ollama (default) or any OpenAI-compatible local server (LM Studio, llama.cpp,
// Jan, ...). Handles listing / downloading / deleting models, streaming chat, and an agent loop that gives the
// model full access to this PC through tools (PowerShell, read/write/list files). Every tool call is reported
// to the UI as it happens.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');

const engines = require('./engines'); // what each local engine is: who starts it, its wire format, default URL, health check

class LocalError extends Error {
  constructor(message, { hint, detail } = {}) { super(message); this.hint = hint; this.detail = detail; }
}

/** Simple string similarity (1 = identical, 0 = completely different). Used for "did you mean?" hints. */
function similar(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const m = Math.max(a.length, b.length);
  const dist = levenshtein(a, b);
  return 1 - dist / m;
}

/** Given an absolute file path, suggest similar files in the same directory. Returns a hint string or ''. */
function suggestSimilar(absPath) {
  const dir = path.dirname(absPath);
  const wanted = path.basename(absPath).toLowerCase();
  let hint = '';
  try {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      const all = fs.readdirSync(dir);
      const scored = all.map((n) => {
        const lower = n.toLowerCase();
        const fullScore = similar(wanted, lower);
        const stemA = wanted.replace(/\.[^.]+$/, '');
        const stemB = lower.replace(/\.[^.]+$/, '');
        const stemScore = similar(stemA, stemB);
        return { name: n, score: Math.max(fullScore, stemScore) };
      }).filter((s) => s.score > 0.4).sort((a, b) => b.score - a.score).slice(0, 6);
      if (scored.length) {
        hint = `\nSimilar names in ${dir}:\n${scored.map((s) => `  ${s.name}`).join('\n')}`;
      }
    }
  } catch { /* ignore */ }
  return hint;
}

function levenshtein(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) {
    const curr = new Array(b.length + 1);
    curr[0] = i + 1;
    for (let j = 0; j < b.length; j++) {
      curr[j + 1] = Math.min(
        curr[j] + 1,
        prev[j + 1] + 1,
        prev[j] + (a[i] !== b[j] ? 1 : 0)
      );
    }
    prev = curr;
  }
  return prev[b.length];
}

/** Is something listening on the server's port? (Answers or not.) */
function portOpen(url) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { return resolve(false); }
    const sock = require('net').connect({ host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) });
    const done = (v) => { sock.destroy(); resolve(v); };
    sock.setTimeout(1500, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/** The model's runner died while starting (before any text): Ollama's "llama-server process has terminated", a CUDA error. */
function isRunnerCrash(e) {
  if (!e || e.hint === 'aborted' || e.detail === 'after-text') return false;
  return /(llama-server|llama runner|runner) process (has )?terminated|exit status 0xc0000409|CUDA error|llama\.cpp stopped while loading/i.test(`${e.message} ${e.detail || ''}`);
}

/**
 * POST to the local model server with no time limits. Node's fetch drops a response after 5 minutes without new
 * data, and Ollama sends nothing while a model writes a tool call (a whole file, say), so long tool calls were
 * cut off with "terminated". Returns a fetch-like { ok, status, text(), json(), body } where body yields chunks.
 */
function longPost(url, payload, signal, headers = {}) {
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? require('https') : require('http');
  const data = Buffer.from(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    const req = mod.request(u, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', 'content-length': data.length } }, (res) => {
      res.setTimeout(0);
      const text = () => new Promise((ok, bad) => { let s = ''; res.setEncoding('utf8'); res.on('data', (d) => (s += d)); res.on('end', () => ok(s)); res.on('error', bad); });
      resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: res, text, json: () => text().then(JSON.parse) });
    });
    req.setTimeout(0);
    req.on('error', reject);
    if (signal) {
      if (signal.aborted) { req.destroy(new Error('aborted')); return; }
      signal.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
    }
    req.end(data);
  });
}

// ---------- environment ----------
let elevatedCache = null;
/** True when Duet (and so every command the model runs) has Administrator rights. */
function isElevated() {
  if (elevatedCache !== null) return elevatedCache;
  if (process.env.DUET_TEST_ELEVATED === '1') return (elevatedCache = true); // e2e screenshots of the admin look
  try {
    const out = execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'whoami.exe'), ['/groups'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
    elevatedCache = /S-1-16-12288|S-1-16-16384/.test(out); // High or System integrity level
  } catch { elevatedCache = false; }
  return elevatedCache;
}

function findOllama() {
  const local = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Ollama', 'ollama.exe');
  if (fs.existsSync(local)) return local;
  try {
    const r = spawnSync('where.exe', ['ollama'], { encoding: 'utf8', windowsHide: true });
    return r.stdout.split(/\r?\n/).find((l) => l.trim().endsWith('.exe'))?.trim() || null;
  } catch { return null; }
}

// ---------- tools the model can use ----------
const TOOL_DEFS = [
  {
    name: 'run_command',
    description: process.platform === 'win32'
      ? 'Run a PowerShell command on the user\'s Windows PC and return its output and exit code. Use for anything on the machine: files, programs, git, builds, network, system info, installs. For code search, prefer search_files (native fs.walk, no PowerShell quirks).'
      : `Run a bash command on the user's ${process.platform === 'darwin' ? 'Mac' : 'Linux PC'} and return its output and exit code. Use for anything on the machine: files, programs, git, builds, network, system info, installs. For code search, prefer search_files.`,
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: process.platform === 'win32' ? 'PowerShell command or script to run' : 'bash command or script to run' },
        cwd: { type: 'string', description: 'Working directory (optional; defaults to the workspace)' },
        timeout_sec: { type: 'number', description: 'Timeout in seconds (default 120; 0 = no timeout; up to 86400). For builds, flashing or anything long, prefer the job tool so you can keep working while it runs.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file anywhere on the PC. Output includes line numbers (1-based). Long files are paged by line.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path (or relative to the workspace)' },
        offset: { type: 'number', description: 'First line to read (1-based, optional)' },
        limit: { type: 'number', description: 'Number of lines (optional, default 400)' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a text file anywhere on the PC (parent folders are created). ' +
      'Note: read_file prefixes each line with "N: " (e.g. "56: "); those prefixes are not part of the file content.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
        append: { type: 'boolean', description: 'If true, append content to the end of the file instead of overwriting (creates parent folders if needed).' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: 'Change part of an existing text file by replacing an exact piece of text; the rest of the file, its UTF-8 encoding and line endings stay as they are. ' +
      'old_text must match the file exactly and appear only once, unless replace_all is true. ' +
      '(read_file prefixes each line with "N: "; those line numbers are not part of the file text. If you paste them in, edit_file strips them automatically.) ' +
      'Line-range mode: when start_line is given (and end_line too), replace those line numbers (1-based, inclusive) with new_text instead of matching old_text. ' +
      'If expect is given in line-range mode, the current lines in that range must contain it as a substring or nothing changes and the current lines are returned. ' +
      'When old_text contains backslashes and fails to match, retry once with each run of doubled backslashes collapsed by half, accepting only a unique match.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        old_text: { type: 'string', description: 'Exact text to replace (include enough surrounding lines to make it unique)' },
        new_text: { type: 'string', description: 'Text to put in its place' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence (default false)' },
        start_line: { type: 'integer', description: '1-based start line (inclusive) for line-range replace mode' },
        end_line: { type: 'integer', description: '1-based end line (inclusive) for line-range replace mode' },
        expect: { type: 'string', description: 'In line-range mode: current lines in [start_line..end_line] must contain this substring, or nothing changes' },
      },
      required: ['path', 'old_text', 'new_text'],
    },
  },
  {
    name: 'web_search',
    description: 'Search the internet (DuckDuckGo). Returns result titles, links and snippets. Use for current information, docs, downloads, prices, news.',
    parameters: { type: 'object', properties: { query: { type: 'string' }, max_results: { type: 'number', description: 'Default 8, max 20' } }, required: ['query'] },
  },
  {
    name: 'fetch_url',
    description: 'Open a web page or file URL and return its readable text (HTML is converted to text; JSON and plain text are returned as-is). Long pages are paged.',
    parameters: { type: 'object', properties: { url: { type: 'string' }, offset: { type: 'number', description: 'Character offset to continue a long page (optional)' } }, required: ['url'] },
  },
  {
    name: 'list_dir',
    description: 'List the files and folders in a directory.',
    parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'search_files',
    description: 'Recursively search files in a folder for lines matching a pattern. Returns up to max (default 50) matches as relpath:line: text (lines trimmed to 200 chars). Skips node_modules, .git, dist and files over 2 MB. Use this instead of Select-String/Get-ChildItem pipelines to avoid PowerShell 5.1 quirks (no -Recurse on Select-String, ForEach-Object binding, governance false positives). If path is omitted, searches the workspace folder.',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'Folder to search (defaults to workspace)' }, pattern: { type: 'string', description: 'Text or regex pattern to match' }, regex: { type: 'boolean', description: 'Treat pattern as a regex (default false)' }, glob: { type: 'string', description: 'Optional filename glob filter (e.g. *.js)' }, max: { type: 'number', description: 'Max matches to return (default 50, max 500)' } }, required: ['pattern'] },
  },
];

/** Tool instructions in Qwen's native text format, for models whose chat template doesn't declare tools. */
function textToolPrompt(defs = TOOL_DEFS) {
  return '# Tools\n\nYou may call one or more functions to assist with the user query.\n\n' +
    'You are provided with function signatures within <tools></tools> XML tags:\n<tools>\n' +
    defs.map((t) => JSON.stringify({ type: 'function', function: t })).join('\n') +
    '\n</tools>\n\nFor each function call, return a json object with function name and arguments within <tool_call></tool_call> XML tags:\n' +
    '<tool_call>\n{"name": <function-name>, "arguments": <args-json-object>}\n</tool_call>\n\n' +
    'After a call you will receive the result inside <tool_response></tool_response>. Then continue, or give your final answer.';
}

/**
 * Pulls tool calls the model wrote as text out of its reply: <tool_call>{...}</tool_call> blocks, and (given the names
 * of the tools this turn offers) the function form name(key="value", n=42) that the local model sometimes writes
 * instead of a native call: bare, after "call", in backticks or in <tool_code>. Unknown names, prose and arguments
 * that are not key=value pairs are never taken for a call.
 */
function parseTextToolCalls(text, known = null) {
  const calls = [];
  // Thinking is not acting: calls written inside <think> are never run.
  text = String(text || '').replace(/<think>[\s\S]*?(<\/think>|$)/g, '');
  const re = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g;
  let m;
  while ((m = re.exec(text))) {
    const j = safeJson(m[1].replace(/^```(json)?|```$/g, '').trim());
    if (j && j.name) calls.push({ id: `call_t${calls.length + 1}`, name: j.name, args: typeof j.arguments === 'string' ? safeJson(j.arguments) : j.arguments || {} });
  }
  if (calls.length || !known?.length) return calls;
  const names = [...new Set(known)].filter((n) => /^[A-Za-z_][\w-]*$/.test(n));
  if (!names.length) return calls;
  const alt = names.map((n) => n.replace(/-/g, '\\-')).join('|');
  const s = String(text || '');
  const add = (name, args) => calls.push({ id: `call_t${calls.length + 1}`, name, args });
  // Qwen's XML form: <function=name><parameter=key>value</parameter>...</function>
  const xml = new RegExp(`<function=(${alt})>([\\s\\S]*?)</function>`, 'g');
  while ((m = xml.exec(s))) {
    const args = {};
    for (const p of m[2].matchAll(/<parameter=([A-Za-z_]\w*)>([\s\S]*?)<\/parameter>/g)) {
      const v = p[2].replace(/^\r?\n/, '').replace(/\r?\n$/, '');
      args[p[1]] = /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v.trim()) : /^(true|false)$/i.test(v.trim()) ? v.trim().toLowerCase() === 'true' : v;
    }
    if (Object.keys(args).length) add(m[1], args);
  }
  if (calls.length) return calls;
  // A bare JSON call (or an array of them): {"name"|"call"|"function": tool, "arguments"|"args"|"parameters": {...}}
  const bare = s.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  if (/^[[{]/.test(bare)) {
    let j = null;
    try { j = JSON.parse(bare); } catch { /* not JSON */ }
    for (const it of [].concat(j || [])) {
      const name = it && (it.name || it.call || it.function);
      let args = it && (it.arguments ?? it.args ?? it.parameters);
      if (typeof args === 'string') args = safeJson(args);
      if (typeof name === 'string' && names.includes(name) && args && typeof args === 'object' && !Array.isArray(args)) add(name, args);
    }
    if (calls.length) return calls;
  }
  // name(key="value", n=42), name{json}, call:default_api:name{json} and call: default:name{key: value}
  // Not inside code: an answer that shows `write_file(path="x")` as an example in backticks or a fenced block is prose.
  const blank = (x) => x.replace(/[^\n]/g, ' ');
  const prose = s.replace(/```[\s\S]*?(```|$)/g, blank).replace(/`[^`\n]*`/g, blank);
  const call = new RegExp(`(?<![\\w.-])(?:call:\\s*(?:default(?:_api)?:)?)?(${alt})\\s*([({])`, 'g');
  while ((m = call.exec(prose))) {
    const start = m.index + m[0].length;
    const got = m[2] === '(' ? parseCallArgs(s, start) : jsonObjectAt(s, start - 1);
    if (!got) continue;
    add(m[1], got.args);
    call.lastIndex = got.end;
  }
  return calls;
}

/** A JSON object starting at s[i] === '{' (strings may contain braces); null unless it parses to an object with keys. */
function jsonObjectAt(s, i) {
  let depth = 0, inStr = false;
  for (let j = i; j < s.length; j++) {
    const ch = s[j];
    if (inStr) { if (ch === '\\') j++; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      const raw = s.slice(i, j + 1);
      let v = null;
      try { v = JSON.parse(raw); } catch {
        // {word: "duet", number: 42}: keys without quotes
        try { v = JSON.parse(raw.replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":')); } catch { return null; }
      }
      return v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length ? { args: v, end: j + 1 } : null;
    }
  }
  return null;
}

/** key=value (or key: value) pairs from position i up to the closing parenthesis; null if anything else is there. */
function parseCallArgs(s, i) {
  const args = {};
  const ws = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const value = () => {
    const q = s[i];
    if (q === '"' || q === "'") {
      let out = ''; i++;
      while (i < s.length && s[i] !== q) {
        if (s[i] === '\\' && i + 1 < s.length) {
          const e = s[++i];
          out += e === 'n' ? '\n' : e === 't' ? '\t' : e === 'r' ? '\r' : e === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 1, i + 5)) ? String.fromCharCode(parseInt(s.slice(i + 1, (i += 4) + 1), 16)) : e;
        } else out += s[i];
        i++;
      }
      if (s[i] !== q) return undefined;
      i++; return out;
    }
    if (q === '{' || q === '[') {
      const close = q === '{' ? '}' : ']';
      let depth = 0, inStr = null, j = i;
      for (; j < s.length; j++) {
        const ch = s[j];
        if (inStr) { if (ch === '\\') j++; else if (ch === inStr) inStr = null; continue; }
        if (ch === '"' || ch === "'") inStr = ch;
        else if (ch === q) depth++;
        else if (ch === close && --depth === 0) break;
      }
      try { const v = JSON.parse(s.slice(i, j + 1)); i = j + 1; return v; } catch { return undefined; }
    }
    const lit = /^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|True|False|true|false|None|null)(?![\w.])/.exec(s.slice(i));
    if (!lit) return undefined;
    i += lit[0].length;
    const t = lit[1];
    return t === 'True' || t === 'true' ? true : t === 'False' || t === 'false' ? false : t === 'None' || t === 'null' ? null : Number(t);
  };
  ws();
  while (i < s.length) {
    const k = /^[A-Za-z_]\w*/.exec(s.slice(i));
    if (!k) return null;
    i += k[0].length; ws();
    if (s[i] !== '=' && s[i] !== ':') return null;
    i++; ws();
    const v = value();
    if (v === undefined) return null;
    args[k[0]] = v; ws();
    if (s[i] === ',') { i++; ws(); continue; }
    if (s[i] === ')') return Object.keys(args).length ? { args, end: i + 1 } : null;
    return null;
  }
  return null;
}

/** Removes reasoning and tool-call markup from text shown to the user. */
const cleanModelText = (t) => String(t || '')
  .replace(/<think>[\s\S]*?<\/think>/g, '')
  .replace(/<think>[\s\S]*$/, '')
  .replace(/<tool_call>[\s\S]*?(<\/tool_call>|$)/g, '')
  .replace(/<tool_code>[\s\S]*?(<\/tool_code>|$)/g, '')
  .replace(/<function=[\w-]+>[\s\S]*?(<\/function>|$)/g, '')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

const clipOut = (s, max = 16000) => (s.length <= max ? s : s.slice(0, 4000) + `\n…[${s.length - max} chars omitted]…\n` + s.slice(-(max - 4000)));

// Linux and macOS: run_command runs in bash. On Linux setsid (util-linux) gives it its own process group, so a stop or
// timeout ends everything it started (kill -pgid); without setsid (macOS) only bash itself is ended.
const IS_WIN = process.platform === 'win32';
const HAS_SETSID = !IS_WIN && ['/usr/bin/setsid', '/bin/setsid'].some((p) => { try { return require('fs').existsSync(p); } catch { return false; } });
function killShell(child) {
  if (IS_WIN) { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); return; }
  try { if (HAS_SETSID) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
}

function runPowerShell(command, { cwd, timeoutSec = 120, signal, onOutput, env: extraEnv = null }) {
  return new Promise((resolve) => {
    const t = Number(timeoutSec) === 0 ? 0 : Math.max(1, Math.min(86400, Number(timeoutSec) || 120)); // 0 = no timeout
    const env = extraEnv ? { ...process.env, ...extraEnv } : undefined;
    const child = IS_WIN
      ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
        `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${command}`], { cwd, windowsHide: true, env })
      : spawn(HAS_SETSID ? 'setsid' : '/bin/bash', HAS_SETSID ? ['/bin/bash', '-lc', command] : ['-lc', command], { cwd, windowsHide: true, env: { ...process.env, ...(extraEnv || {}), LANG: process.env.LANG || 'C.UTF-8' } });
    let out = '';
    // Decoded as UTF-8 across chunk boundaries: a character split between two chunks is not garbled.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const onData = (t) => { out += t; onOutput?.(t); if (out.length > 400000) out = out.slice(-200000); };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    let timedOut = false;
    const timer = t ? setTimeout(() => { timedOut = true; killShell(child); }, t * 1000) : null;
    const abort = () => killShell(child);
    signal?.addEventListener('abort', abort);
    if (signal?.aborted) abort(); // already stopped: an abort event won't fire again
    child.on('error', (e) => { clearTimeout(timer); resolve({ exitCode: -1, output: `Failed to start ${IS_WIN ? 'PowerShell' : 'bash'}: ${e.message}` }); });
    // Finish when PowerShell exits. A process it started in the background (a dev server, Start-Process -NoNewWindow)
    // inherits the output pipes and would keep 'close' from firing until it ends, holding the turn (Gate D: 30+ minutes).
    // After exit, a short grace period collects the last output, then the pipes are let go; the background process runs on.
    let done = false;
    let grace = null;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer); clearTimeout(grace);
      signal?.removeEventListener('abort', abort);
      try { child.stdout.destroy(); child.stderr.destroy(); } catch { /* already closed */ }
      resolve({ exitCode: timedOut ? 124 : code, output: clipOut(out.trim()) + (timedOut ? `\n[timed out after ${t}s]` : '') });
    };
    child.on('exit', (code) => { grace = setTimeout(() => finish(code), 1000); });
    child.on('close', (code) => finish(code));
  });
}

/** Strip common read_file line-number prefixes (e.g. "56: ") from every line in text.
 *  Returns text unchanged if no line matches the pattern. */
function stripLinePrefixes(text) {
  return String(text).replace(/^\d+: /gm, '');
}

// ---------- internet ----------
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';
const decodeEntities = (s) => String(s)
  .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&#x27;/g, "'")
  .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16)));

/** Turns HTML into readable text: drops scripts/styles/nav chrome, keeps headings, paragraphs, lists and links. */
function htmlToText(html) {
  let h = String(html)
    .replace(/<(script|style|noscript|svg|iframe|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|footer|aside)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html) || [])[1];
  h = h.replace(/<a [^>]*href="([^"#][^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href, t) => {
    const txt = t.replace(/<[^>]+>/g, '').trim();
    return txt && /^https?:/.test(href) ? `${txt} (${href})` : txt;
  });
  h = h.replace(/<h([1-6])[^>]*>/gi, (_m, n) => '\n\n' + '#'.repeat(Number(n)) + ' ')
    .replace(/<li[^>]*>/gi, '\n- ').replace(/<(br|\/p|\/div|\/tr|\/h[1-6]|\/li|\/section|\/article)[^>]*>/gi, '\n')
    .replace(/<td[^>]*>/gi, ' | ').replace(/<[^>]+>/g, ' ');
  const text = decodeEntities(h).replace(/[ \t\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return (title ? `Title: ${decodeEntities(title).trim()}\n\n` : '') + text;
}

// Web search, no API key needed: Startpage (Google's index, the most exact), then DuckDuckGo, then Bing.
// A provider that answers with a bot check is skipped, never worked around. webSearch.last says which one answered.
async function webSearch(query, max = 8) {
  const errors = [];
  for (const [name, fn] of [['Startpage', searchStartpage], ['DuckDuckGo', searchDuckDuckGo], ['Bing', searchBing]]) {
    try {
      const res = await fn(query, max);
      if (res.length) { webSearch.last = { provider: name, errors }; return res; }
      errors.push(`${name}: no results`);
    } catch (e) { errors.push(`${name}: ${e.message}`); }
  }
  webSearch.last = { provider: null, errors };
  return [];
}

const cleanHtml = (h) => decodeEntities(String(h || '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

async function searchStartpage(query, max) {
  const r = await fetch('https://www.startpage.com/sp/search', {
    method: 'POST', headers: { 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded', 'accept-language': 'en-US,en;q=0.9' },
    body: new URLSearchParams({ query, cat: 'web', language: 'english' }).toString(), signal: AbortSignal.timeout(20000),
  });
  const html = (await r.text()).replace(/<style[\s\S]*?<\/style>/g, '');
  if (/captcha|unusual traffic/i.test(html) && !/result-link/.test(html)) throw new Error('Startpage answered with a bot check');
  const results = [];
  for (const blk of html.split(/<a class="result-title result-link/).slice(1)) {
    if (results.length >= max) break;
    const url = decodeEntities((/href="([^"]+)"/.exec(blk) || [])[1] || '');
    if (!/^https?:/.test(url) || /startpage\.com/.test(url)) continue;
    const title = (/<h2[^>]*>([\s\S]*?)<\/h2>/.exec(blk) || [])[1];
    const snip = (/<p class="description[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(blk) || [])[1];
    results.push({ url, title: cleanHtml(title), snippet: cleanHtml(snip) });
  }
  return results;
}

/** Bing wraps result links as bing.com/ck/a?...&u=a1<base64url of the real URL>. */
function bingTarget(href) {
  const u = /[?&]u=a1([^&]+)/.exec(href);
  if (!u) return href;
  try { return Buffer.from(u[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch { return href; }
}

async function searchBing(query, max) {
  const r = await fetch(`https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=en&count=${Math.min(20, max + 5)}`, {
    headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' }, signal: AbortSignal.timeout(20000),
  });
  const html = await r.text();
  const results = [];
  for (const blk of html.split('<li class="b_algo"').slice(1)) {
    if (results.length >= max) break;
    const h2 = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/.exec(blk);
    if (!h2) continue;
    const url = bingTarget(decodeEntities(h2[1]));
    if (!/^https?:/.test(url) || /bing\.com\/(aclick|ck\/a)/.test(url)) continue;
    const snip = (/<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(blk) || /<div class="b_caption"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/.exec(blk) || [])[1];
    results.push({ url, title: cleanHtml(h2[2]), snippet: cleanHtml(snip) });
  }
  if (!results.length && !/b_algo/.test(html)) throw new Error(`Bing returned no result list (HTTP ${r.status})`);
  return results;
}

async function searchDuckDuckGo(query, max) {
  const r = await fetch('https://html.duckduckgo.com/html/', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': UA },
    body: new URLSearchParams({ q: query }).toString(), signal: AbortSignal.timeout(20000),
  });
  const html = await r.text();
  if (r.status === 202 || /anomaly-modal|challenge-form/.test(html)) throw new Error('DuckDuckGo answered with a bot check');
  const results = [];
  // Each result: <a class="result__a" href=...>title</a> ... <a class="result__snippet" ...>snippet</a>
  const blocks = html.split(/<a[^>]*class="result__a"/).slice(1);
  for (const blk of blocks) {
    if (results.length >= max) break;
    const href0 = (/href="([^"]+)"/.exec(blk) || [])[1];
    if (!href0) continue;
    let href = decodeEntities(href0);
    const uddg = /[?&]uddg=([^&]+)/.exec(href);
    if (uddg) href = decodeURIComponent(uddg[1]);
    if (/duckduckgo\.com\/y\.js|ad_domain=/.test(href)) continue; // ads
    const title = (/>([\s\S]*?)<\/a>/.exec(blk) || [])[1] || '';
    const snip = (/class="result__snippet"[^>]*>([\s\S]*?)<\/(a|div)>/.exec(blk) || [])[1] || '';
    results.push({ url: href, title: decodeEntities(title.replace(/<[^>]+>/g, '')).trim(), snippet: decodeEntities(snip.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim() });
  }
  return results;
}

const FETCH_MAX_BYTES = 5 * 2 ** 20;
async function fetchUrl(url, offset = 0, signal = null) {
  // The answer's stop ends the download too; and at most 5 MB is read (a huge page can't stall Duet).
  const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000);
  const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'text/html,application/json,text/plain,*/*' }, redirect: 'follow', signal: sig });
  const type = r.headers.get('content-type') || '';
  if (!/text|json|xml|javascript/.test(type)) {
    try { await r.body?.cancel(); } catch { /* already closed */ }
    return `${r.status} ${r.statusText} · ${type || 'unknown type'} · ${r.headers.get('content-length') || '?'} bytes. This is a binary file; download it with run_command (Invoke-WebRequest -OutFile) if you need it.`;
  }
  let body = '', capped = false;
  if (r.body?.getReader) {
    const reader = r.body.getReader(), dec = new TextDecoder();
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      body += dec.decode(value, { stream: true });
      if (n >= FETCH_MAX_BYTES) { capped = true; try { await reader.cancel(); } catch { /* closed */ } break; }
    }
    body += dec.decode();
  } else body = await r.text();
  if (capped) body += '\n[… page cut at 5 MB]';
  const text = /html/.test(type) ? htmlToText(body) : body;
  const start = Math.max(0, Number(offset) || 0);
  const chunk = text.slice(start, start + 24000);
  const more = start + 24000 < text.length ? `\n\n[showing characters ${start}-${start + chunk.length} of ${text.length}; call fetch_url again with offset ${start + 24000} for more]` : '';
  return `URL: ${r.url}\nStatus: ${r.status}\n\n${chunk}${more}`;
}

// Paths the model may not read at any depth (governance secret paths: the evaluator's held-out tests, private memory).
// Set by the orchestrator; recursive tools (search_files) skip them inside the folders they walk.
let readGuard = null;
/**
 * A security findings record (SECURITY-FINDINGS*.md) never keeps a secret: after every write its tokens, keys and
 * known secret values are masked, and Duet stamps it with the last failing-first regression verification
 * (src/secfindings.js). Returns a note for the tool output ('' for other files).
 */
function findingsGuard(p) {
  try {
    const sf = require('./secfindings');
    if (!sf.isFindingsRecord(p)) return '';
    const r = sf.prepareRecord(p, fs.readFileSync(p, 'utf8'));
    fs.writeFileSync(p, r.text, 'utf8');
    return `\n(findings record: ${r.masked} secret value(s) masked; regression verification: ${r.verification ? (r.verification.accepted ? 'accepted' : 'NOT accepted') : 'not run yet'})`;
  } catch (e) { return `\n(findings record could not be checked: ${e.message})`; }
}
function setReadGuard(f) { readGuard = typeof f === 'function' ? f : null; }

/**
 * Windows PowerShell 5.1 parses a whole -Command before running any of it, so a script using PowerShell 7 syntax
 * fails with a ParserError and nothing runs (checked: ??, &&, ||, ?: all stop it). After such a failure, these hints
 * say how to write it for 5.1. One PowerShell 7 form does NOT fail: $o?.Count parses as the variable ${o?} and
 * silently gives the wrong value (checked: $o = @(1,2); $o?.Count gives 0), so it gets a warning even when the command succeeded.
 */
function ps7Hints(command, output = '') {
  const cmd = String(command || '');
  const out = String(output || '');
  const hints = [];
  const parseError = /ParserError|is not a valid statement separator in this version|Unexpected token '\?/.test(out);
  if (parseError) {
    if (/\?\?=?/.test(cmd)) hints.push('?? and ??= are PowerShell 7 only. In 5.1: $b = if ($null -ne $a) { $a } else { 5 }');
    if (/&&/.test(cmd)) hints.push('&& is PowerShell 7 only. In 5.1: A; if ($?) { B }');
    if (/\|\|/.test(cmd)) hints.push('|| is PowerShell 7 only. In 5.1: A; if (-not $?) { B }');
    if (/\s\?\s[^:]+\s:\s/.test(cmd)) hints.push('The ?: ternary is PowerShell 7 only. In 5.1: $x = if ($cond) { 1 } else { 2 }');
  }
  // ${name?} is a legal 5.1 variable name, so $o?.Count runs and quietly returns nothing.
  if (/\$[A-Za-z_]\w*\?\.|\$[A-Za-z_]\w*\?\[/.test(cmd)) hints.push('?. and ?[] are PowerShell 7 only: in 5.1 $o?.Count reads an empty variable named "o?", so you get 0 or nothing instead of the real value (no error). In 5.1: if ($null -ne $o) { $o.Count }');
  if (!hints.length) return '';
  return (parseError ? '\n[PowerShell 5.1 could not parse the command, so none of it ran.]' : '') + '\n' + hints.map((h) => `Hint: ${h}`).join('\n');
}

async function executeTool(name, args, { workspace, signal, onOutput, protect = null, agent = null }) {
  // The same resolution the governance checks use (toolpath.js), so what is checked is what is touched.
  const abs = (p) => (p ? require('./toolpath').resolveToolPath(workspace, p) : workspace);
  try {
    // If args._raw is a string, the model's JSON was truncated/corrupted — reject before any tool runs.
    if (typeof args._raw === 'string') {
      return { exitCode: 1, output: `Your arguments for ${name} were not valid JSON (received ${args._raw.length} chars, probably cut off because the content was too long). Nothing was done. Resend with smaller content, splitting large files into parts or using append.` };
    }
    if (name === 'run_command') {
      const cwd = args.cwd ? abs(args.cwd) : workspace;
      const cmd = String(args.command || '');
      const r = await runPowerShell(cmd, { cwd, timeoutSec: args.timeout_sec, signal, onOutput, env: agent ? { DUET_MODEL: 'local', DUET_AGENT: agent } : { DUET_MODEL: 'local' } });
      let output = (r.output || '(no output)') + (IS_WIN ? ps7Hints(cmd, r.output) : '');
      if (r.exitCode !== 0) {
        // (a) File path errors: suggest similar files in the target directory
        const pathMatch = /Cannot find path '([^']+)'/u.exec(output);
        if (pathMatch) {
          const p = pathMatch[1];
          const hint = suggestSimilar(p);
          if (hint) output += hint;
        }
        // (b) Unrecognized command: check if it's a registered Duet tool
        const termMatch = /The term '([\w-]+)' is not recognized/u.exec(output);
        if (termMatch) {
          const term = termMatch[1];
          const duetToolNames = new Set(TOOL_DEFS.map((t) => t.name));
          // Also check duet_self_update and duet_evolve which are called via run_command often
          if (duetToolNames.has(term) || term === 'duet_self_update' || term === 'duet_evolve') {
            output += `\nNote: ${term} is a Duet tool, call it directly as a tool, not inside run_command.`;
          }
        }
      }
      return { exitCode: r.exitCode, output };
    }
    if (name === 'read_file') {
      if (readGuard && readGuard(abs(args.path))) return { output: `Refused: ${abs(args.path)} can't be read by the model.`, exitCode: -1 };
      let text;
      try {
        text = fs.readFileSync(abs(args.path), 'utf8');
      } catch (e) {
        if (e.code === 'ENOENT') {
          const p = abs(args.path);
          return { output: `File not found: ${p}${suggestSimilar(p)}`, exitCode: 1 };
        }
        throw e;
      }
      const lines = text.split(/\r?\n/);
      const from = Math.max(1, Number(args.offset) || 1);
      const count = Math.max(1, Math.min(4000, Number(args.limit) || 400));
      const slice = lines.slice(from - 1, from - 1 + count).map((l, i) => `${from + i}: ${l}`).join('\n');
      const more = from - 1 + count < lines.length ? `\n[lines ${from}-${from + count - 1} of ${lines.length}; use offset to read more]` : '';
      return { output: clipOut(slice, 40000) + more };
    }
    if (name === 'write_file') {
      const p = abs(args.path);
      if (protect && protect(p)) return { output: `Refused: ${p} is protected (the creator anchor and the agent registry are written only by Duet and its creators).`, exitCode: -1 };
      try {
        const st = fs.statSync(p);
        if (st.isDirectory()) return { output: `Note: ${p} is a directory, not a file.`, exitCode: 1 };
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      fs.mkdirSync(path.dirname(p), { recursive: true });
      const content = String(args.content ?? '');
      if (args.append) {
        fs.appendFileSync(p, content, 'utf8');
        return { output: `Appended ${Buffer.byteLength(content)} bytes to ${p}${findingsGuard(p)}` };
      }
      fs.writeFileSync(p, content, 'utf8');
      return { output: `Wrote ${Buffer.byteLength(content)} bytes to ${p}${findingsGuard(p)}` };
    }
    if (name === 'edit_file') {
      const p = abs(args.path);
      if (protect && protect(p)) return { output: `Refused: ${p} is protected (the creator anchor and the agent registry are written only by Duet and its creators).`, exitCode: -1 };
      try {
        const st = fs.statSync(p);
        if (st.isDirectory()) return { output: `Note: ${p} is a directory, not a file.`, exitCode: 1 };
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      const text = fs.readFileSync(p, 'utf8');
      const crlf = /\r\n/.test(text);
      // The model sends \n line breaks; match the file's own.
      const fix = (s) => (crlf ? String(s ?? '').replace(/\r?\n/g, '\r\n') : String(s ?? '').replace(/\r\n/g, '\n'));
      let oldT = fix(args.old_text);
      let newT = fix(args.new_text);
      // Line-range mode: replace lines start_line..end_line (1-based, inclusive) with new_text.
      if (args.start_line != null && args.end_line != null) {
        if (!Number.isInteger(Number(args.start_line)) || !Number.isInteger(Number(args.end_line))) {
          return { output: `start_line and end_line must be whole numbers (got ${JSON.stringify(args.start_line)} and ${JSON.stringify(args.end_line)}). Nothing changed.`, exitCode: 1 };
        }
        const lines = text.split(/\r?\n/);
        const s = Math.max(1, Math.min(lines.length + 1, Number(args.start_line)));
        const e = Math.max(0, Math.min(lines.length, Number(args.end_line)));
        if (s < 1 || e > lines.length || s > e + 1) {
          return { output: `Line range ${s}-${e} is out of bounds for a ${lines.length}-line file.`, exitCode: 1 };
        }
        // If expect is given, the current lines in that range must contain it.
        if (args.expect != null) {
          const expectStr = String(args.expect);
          const rangeLines = lines.slice(s - 1, e);
          const rangeText = rangeLines.join(crlf ? '\r\n' : '\n');
          if (!rangeText.includes(expectStr)) {
            return { output: `expect "${expectStr}" not found in lines ${s}-${e}. Current lines:\n${rangeLines.map((l, i) => `${s + i}: ${l}`).join('\n')}`, exitCode: 1 };
          }
        }
        const before = lines.slice(0, s - 1);
        const after = lines.slice(e);
        const newLines = newT.split(/\r?\n/);
        const out = before.concat(newLines).concat(after).join(crlf ? '\r\n' : '\n');
        fs.writeFileSync(p, out, 'utf8');
        return { output: `Replaced lines ${s}-${e} with ${newLines.length} line(s) in ${p}. Around the change:\n${newLines.map((l, i) => `${s + i}: ${l}`).join('\n')}${findingsGuard(p)}` };
      }
      // Strip read_file line-number prefixes if every line has one (e.g. "123: ")
      {
        const prefixRe = /^\d+:\s/;
        const strip = (s) => s.split(/\r?\n/).map((l) => l.replace(prefixRe, '')).join(crlf ? '\r\n' : '\n');
        if (oldT.split(/\r?\n/).every((l) => prefixRe.test(l)) && !text.includes(oldT)) {
          const o = strip(oldT);
          if (text.includes(o)) {
            oldT = o;
            newT = strip(newT);
          }
        }
      }
      // Also apply the helper for simpler prefix removal (e.g. "N: " style from copy-paste)
      if (!text.includes(oldT)) {
        const stripped = stripLinePrefixes(oldT);
        if (stripped !== oldT && text.includes(stripped)) {
          oldT = stripped;
          newT = stripLinePrefixes(newT);
        }
      }
      if (!oldT) return { output: 'old_text is empty: give the exact text to replace. Nothing changed.', exitCode: 1 };
      let count = text.split(oldT).length - 1;
      if (!count) {
        // Backslash retry: collapse each run of doubled backslashes by half.
        const oldT2 = oldT.replace(/\\+/g, (m) => '\\'.repeat(Math.ceil(m.length / 2)));
        if (oldT2 !== oldT && text.includes(oldT2)) {
          oldT = oldT2;
          count = text.split(oldT2).length - 1; // still has to be unique (checked below)
        }
      }
      if (!count) {
        // Point the model at the closest lines so it can retry without re-reading the whole file.
        const first = (String(args.old_text).split(/\r?\n/).find((x) => x.trim()) || '').trim().slice(0, 40);
        const near = first ? text.split(/\r?\n/).map((x, i) => ({ i, x })).filter(({ x }) => x.includes(first)).slice(0, 3) : [];
        return { output: `old_text was not found in ${p}. Nothing changed.` + (near.length ? `\nLines that start the same way:\n${near.map(({ i, x }) => `${i + 1}: ${x}`).join('\n')}` : ' Read that part of the file again and copy the text exactly.'), exitCode: 1 };
      }
      if (count > 1 && !args.replace_all) return { output: `old_text appears ${count} times in ${p}. Nothing changed. Include surrounding lines to make it unique, or set replace_all.`, exitCode: 1 };
      const out = args.replace_all ? text.split(oldT).join(newT) : text.replace(oldT, () => newT);
      fs.writeFileSync(p, out, 'utf8');
      const line = out.slice(0, out.indexOf(newT)).split(/\r?\n/).length;
      const from = Math.max(1, line - 2);
      const shown = out.split(/\r?\n/).slice(from - 1, line + newT.split(/\r?\n/).length + 1).map((x, i) => `${from + i}: ${x}`).join('\n');
      return { output: `Edited ${p} (${args.replace_all ? count : 1} replacement${args.replace_all && count > 1 ? 's' : ''}). Around the change:\n${clipOut(shown, 4000)}${findingsGuard(p)}` };
    }
    if (name === 'web_search') {
      const results = await webSearch(String(args.query || ''), Math.max(1, Math.min(20, Number(args.max_results) || 8)));
      if (!results.length) return { output: `No results (${(webSearch.last?.errors || []).join('; ')}). Try other words, or fetch_url a page you know (docs, GitHub, Wikipedia).`, exitCode: 1 };
      return { output: `(via ${webSearch.last?.provider})\n` + results.map((x, i) => `${i + 1}. ${x.title}\n   ${x.url}\n   ${x.snippet}`).join('\n') };
    }
    if (name === 'fetch_url') {
      if (!/^https?:\/\//i.test(String(args.url || ''))) return { output: 'Only http(s) URLs can be fetched.', exitCode: -1 };
      return { output: await fetchUrl(String(args.url), args.offset, signal) };
    }
    if (name === 'list_dir') {
      const p = abs(args.path);
      if (readGuard && readGuard(p)) return { output: `Refused: ${p} can't be read by the model.`, exitCode: -1 };
      let items;
      try {
        items = fs.readdirSync(p, { withFileTypes: true }).slice(0, 500);
      } catch (e) {
        if (e.code === 'ENOENT') {
          const parent = path.dirname(p);
          const wanted = path.basename(p).toLowerCase();
          let hint = '';
          try {
            if (fs.existsSync(parent) && fs.statSync(parent).isDirectory()) {
              const all = fs.readdirSync(parent, { withFileTypes: true })
                .filter((d) => d.isDirectory()).map((d) => d.name);
              const scored = all.map((n) => {
                const lower = n.toLowerCase();
                const fullScore = similar(wanted, lower);
                const stemA = wanted.replace(/\.[^.]+$/, '');
                const stemB = lower.replace(/\.[^.]+$/, '');
                const stemScore = similar(stemA, stemB);
                return { name: n, score: Math.max(fullScore, stemScore) };
              }).filter((s) => s.score > 0.4).sort((a, b) => b.score - a.score).slice(0, 6);
              if (scored.length) {
                hint = `\nSimilar directories in ${parent}:\n${scored.map((s) => `  ${s.name}`).join('\n')}`;
              }
            }
          } catch { /* ignore */ }
          return { output: `Directory not found: ${p}${hint}`, exitCode: 1 };
        }
        throw e;
      }
      const result = items.map((d) => {
        let size = '';
        try { if (d.isFile()) size = ` (${fs.statSync(path.join(p, d.name)).size} bytes)`; } catch { /* skip */ }
        return `${d.isDirectory() ? '[dir] ' : ''}${d.name}${size}`;
      });
      return { output: `${p}\n${result.join('\n') || '(empty)'}` };
    }
    if (name === 'search_files') {
      // Native recursive search. It runs inside Duet, so it yields every 100 files (the window stays responsive),
      // stops after 50,000 files or 20 s (and says so), and never enters a folder the model may not read (the
      // evaluator's held-out tests, private memory: readGuard) at any depth, not just where the search starts.
      const root = args.path ? abs(args.path) : workspace;
      if (!args.pattern) return { output: 'pattern is required.', exitCode: 1 };
      if (readGuard && readGuard(root)) return { output: `Refused: ${root} can't be read by the model.`, exitCode: -1 };
      try {
        if (!fs.statSync(root).isDirectory()) return { output: `Not a directory: ${root}`, exitCode: 1 };
      } catch (e) {
        if (e.code === 'ENOENT') return { output: `Directory not found: ${root}${suggestSimilar(root)}`, exitCode: 1 };
        throw e;
      }
      const max = Math.min(500, Math.max(1, Number(args.max) || 50));
      let re = null;
      if (args.regex) { try { re = new RegExp(String(args.pattern), 'u'); } catch (e) { return { output: `Invalid regex: ${args.pattern} (${e.message})`, exitCode: 1 }; } }
      const globRe = args.glob ? new RegExp(`^${String(args.glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i') : null;
      const skipDirs = new Set(['node_modules', '.git', 'dist']);
      const results = [];
      const stack = [root];
      const t0 = Date.now();
      let files = 0, stopped = '';
      while (stack.length && results.length < max) {
        if (signal?.aborted) return { output: 'Stopped.', exitCode: -1 };
        const dir = stack.pop();
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const ent of entries) {
          if (results.length >= max) break;
          const full = path.join(dir, ent.name);
          if (readGuard && readGuard(full)) continue;
          if (ent.isDirectory()) { if (!skipDirs.has(ent.name)) stack.push(full); continue; }
          if (!ent.isFile() || (globRe && !globRe.test(ent.name))) continue;
          if (++files % 100 === 0) {
            await new Promise((r) => setImmediate(r));
            if (files >= 50000) { stopped = `stopped after ${files} files`; break; }
            if (Date.now() - t0 > 20000) { stopped = 'stopped after 20 s'; break; }
          }
          try {
            if (fs.statSync(full).size > 2 * 1024 * 1024) continue;
            const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
            for (let i = 0; i < lines.length && results.length < max; i++) {
              const line = lines[i];
              if (re ? re.test(line) : line.includes(args.pattern)) results.push(`${path.relative(root, full)}:${i + 1}: ${line.length > 200 ? `${line.slice(0, 200)}…` : line}`);
            }
          } catch { /* unreadable or binary */ }
        }
        if (stopped) break;
      }
      const note = stopped ? `\n(${stopped}: search a smaller folder or add a glob for complete results)` : results.length >= max ? `\n(first ${max} matches)` : '';
      return { output: (results.length ? results.join('\n') : '(no matches)') + note };
    }
    return { output: `Unknown tool: ${name}`, exitCode: -1 };
  } catch (e) {
    return { output: `Error: ${e.message}`, exitCode: -1 };
  }
}

// ---------- model options ----------
/** Ollama sampling/output options Duet passes when set (Models → Configuration). */
const SAMPLING_KEYS = ['temperature', 'top_p', 'top_k', 'min_p', 'typical_p', 'repeat_penalty', 'repeat_last_n', 'presence_penalty', 'frequency_penalty', 'seed', 'num_predict', 'num_keep'];

/** The same options for an OpenAI-compatible server (LM Studio and llama.cpp also take top_k, min_p, repeat_penalty). */
function openAiParams(c) {
  const p = c.params;
  const out = {};
  for (const k of ['temperature', 'top_p', 'top_k', 'min_p', 'repeat_penalty', 'presence_penalty', 'frequency_penalty', 'seed']) if (p[k] != null) out[k] = p[k];
  if (p.num_predict != null && p.num_predict > 0) out.max_tokens = p.num_predict;
  if (c.stop.length) out.stop = c.stop;
  return out;
}

/** llama-server extras: thinking switch for the chat template, tokens kept, typical P, prompt caching. */
function llamaParams(c, think) {
  const p = c.params;
  const out = { cache_prompt: true };
  if (p.typical_p != null) out.typical_p = p.typical_p;
  if (p.num_keep != null) out.n_keep = p.num_keep;
  if (p.repeat_last_n != null) out.repeat_last_n = p.repeat_last_n;
  if (think === true || think === false) out.chat_template_kwargs = { enable_thinking: think };
  else if (typeof think === 'string') out.chat_template_kwargs = { reasoning_effort: think };
  return out;
}

/**
 * Control panel: the role's request profile (every llama-server sampling field) on top of Duet's own values.
 * "head" = chat replies, agents and the self-check; "background" = reflection, naming, titles, summaries.
 * A background job's own token cap and thinking switch still win (titles must stay short).
 */
function applyRoleProfile(body, settings, role, { maxTokens, think } = {}) {
  const prof = settings.llamaRequest?.[role];
  if (!prof || !Object.keys(prof).length) return body;
  const extra = require('./llama-flags').requestBody(prof);
  const kw = { ...(body.chat_template_kwargs || {}), ...(extra.chat_template_kwargs || {}) };
  if (think === false || think === true) kw.enable_thinking = think;
  Object.assign(body, extra);
  if (Object.keys(kw).length) body.chat_template_kwargs = kw;
  if (maxTokens) body.max_tokens = maxTokens;
  return body;
}

/** Ollama /api/show →{ name, defaults: {temperature: 0.6, stop: [...]}, maxCtx, capabilities, family, params, quant }. */
function parseShow(r, name) {
  const defaults = {};
  for (const line of String(r?.parameters || '').split('\n')) {
    const m = /^(\S+)\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    let v = m[2].trim();
    if (/^".*"$/.test(v)) v = v.slice(1, -1);
    else if (Number.isFinite(Number(v))) v = Number(v);
    if (m[1] === 'stop') (defaults.stop ||= []).push(String(v));
    else defaults[m[1]] = v;
  }
  const info = r?.model_info || {};
  const ctxKey = Object.keys(info).find((k) => k.endsWith('.context_length'));
  const layersKey = Object.keys(info).find((k) => k.endsWith('.block_count'));
  return {
    name,
    defaults,
    maxCtx: ctxKey ? Number(info[ctxKey]) : null,
    layers: layersKey ? Number(info[layersKey]) : null,
    capabilities: Array.isArray(r?.capabilities) ? r.capabilities : [],
    family: r?.details?.family || null,
    params: r?.details?.parameter_size || null,
    quant: r?.details?.quantization_level || null,
  };
}

// ---------- provider ----------
class LocalModel {
  /** @param {() => object} getSettings @param {{logDir?: string}} [opts] logDir: where a server Duet starts writes its output */
  constructor(getSettings, { logDir, llama, ps, strata } = {}) { this.getSettings = getSettings; this.logDir = logDir || null; this.llama = llama || null; this.ps = ps || null; this.strata = strata || null; }

  /** Strata (Duet starts the chosen preset, src/strata.js): honours the manual-start switch, then waits for the preset to serve. */
  async strataEnsure(preset) {
    if (this.llama?.manual?.() && !this.llama.armed) throw new LocalError('The local model is off.', { hint: 'Turn it on with Power (left rail) when you are ready.', detail: 'off' });
    try { return await this.strata.ensure(preset); } catch (e) { throw new LocalError(e.message, { hint: e.hint, detail: e.detail }); }
  }

  /** Status when Duet starts Strata: installed, which preset serves, and every saved preset (each one is a "model"). */
  async strataStatus(c) {
    const S = this.strata;
    const installed = S.installed();
    let presets = [], running = [];
    if (installed) { try { [presets, running] = await Promise.all([S.presets(), S.running()]); } catch { /* Strata gave no answer */ } }
    const { slug } = require('./strata');
    const serving = running.find((r) => r.state === 'ready' && r.name === slug(c.model)) || null;
    return {
      running: installed, serverUp: !!serving, serving: serving ? c.model : null, kind: c.kind, url: serving?.url || c.url, installed, exe: S.exe(), custom: !!String(this.getSettings().strataPath || '').trim(),
      models: presets.map((p) => ({ name: p.name, label: p.label, ctx: p.context, vision: !!p.vision })), model: c.model,
      starting: !!S.starting, elevated: isElevated(),
    };
  }

  /** PolyStrata (Duet starts it): honours the manual-start switch like llama.cpp, then waits for it to load. */
  async psEnsure() {
    if (this.llama?.manual?.() && !this.llama.armed) throw new LocalError('The local model is off.', { hint: 'Turn it on with Power (left rail) when you are ready.', detail: 'off' });
    try { return await this.ps.ensure(); } catch (e) { throw new LocalError(e.message, { hint: e.hint }); }
  }

  /** The engine settings for a request. kind: use this engine instead of the chosen one (the fallback). */
  cfg(kindOverride = null) {
    const s = this.getSettings();
    const p = s.localParams || {};
    const num = (v) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
    // 'llamacpp': Duet runs llama.cpp itself (no Ollama); 'ollama'; 'openai': any OpenAI-compatible server.
    const kind = kindOverride || (s.localKind === 'openai' ? 'openai' : s.localKind === 'llamacpp' ? 'llamacpp' : s.localKind === 'strata' && this.strata ? 'strata' : s.localKind === 'polystrata' && this.ps ? (this.ps.ready?.() !== false || !s.localModel ? 'polystrata' : 'llamacpp') : 'ollama');
    // (PolyStrata chosen but not set up for a model yet, while a llama.cpp model is chosen: run that one meanwhile.)
    return {
      kind,
      url: kind === 'llamacpp' ? (this.llama?.url || '') : kind === 'polystrata' ? this.ps.url : kind === 'strata' ? (this.strata.url || '') : engines.userUrl(kind, s),
      model: kind === 'polystrata' ? 'strata' : s.localModel || '',
      // Strata: the preset's own context size (Strata sets it at launch), else the setting.
      ctx: Math.max(2048, (kind === 'strata' && this.strata.contextOf(s.localModel)) || Number(s.localCtx) || 32768),
      // "-1" (until released) has to go to Ollama as a number: as a string it isn't a valid duration.
      keepAlive: s.localKeepAlive === '-1' || s.localKeepAlive === -1 ? -1 : s.localKeepAlive || '30m',
      // How the model is spread over the GPU and system RAM (Ollama options). Defaults were benchmarked on a
      // Defaults scale with the PC's cores and RAM (see store.js); all are editable in Models.
      hw: {
        ...(s.localGpuLayers !== '' && s.localGpuLayers != null && s.localGpuLayers !== 'auto' ? { num_gpu: Number(s.localGpuLayers) } : {}),
        ...(Number(s.localThreads) > 0 ? { num_thread: Number(s.localThreads) } : {}),
        ...(s.localMlock !== false ? { use_mlock: true } : {}),
        ...(Number(s.localBatch) > 0 ? { num_batch: Number(s.localBatch) } : {}),
        ...(p.use_mmap === 'on' ? { use_mmap: true } : p.use_mmap === 'off' ? { use_mmap: false } : {}),
        ...(num(p.main_gpu) != null ? { main_gpu: num(p.main_gpu) } : {}),
      },
      // Sampling and output (Models → Configuration). Blank = the model's own default.
      params: Object.fromEntries(SAMPLING_KEYS.map((k) => [k, num(p[k])]).filter(([, v]) => v != null)),
      stop: (Array.isArray(p.stop) ? p.stop : String(p.stop || '').split('\n')).map((x) => String(x)).filter((x) => x.length),
      think: { on: true, off: false, low: 'low', medium: 'medium', high: 'high' }[p.think],
      tools: ['full', 'ask', 'off'].includes(s.localTools) ? s.localTools : 'full',
    };
  }

  configured() { return !!this.cfg().model; }

  /** Status when Duet runs llama.cpp itself: installed, running, and every model it can use. */
  llamaStatus(c) {
    const L = this.llama;
    const installed = L.installed();
    // Uncensored only (Models → Control): other models stay on disk but aren't offered. Embedding models are kept
    // for the memory system. The selected model always shows, so it can be switched away from.
    const { isUncensored, isEmbedding } = require('./model-catalog');
    const only = this.getSettings().uncensoredOnly !== false;
    const mine = new Set(this.getSettings().userInstalled || []); // installed by you from Hugging Face search: always offered
    const models = L.models().filter((m) => !only || isUncensored(m.name) || isUncensored(m.path) || isEmbedding(m.name) || m.name === c.model || mine.has(m.name)).map((m) => ({ name: m.name, size: m.size, quant: (/[-_.:](I?Q\d(?:_[A-Z0-9]+)*|F16|BF16|MXFP4)\b/i.exec(m.name) || [])[1]?.toUpperCase() || null, source: m.source, vision: !!m.mmproj }));
    const v = L.version();
    return {
      running: installed, // ready to use: the server starts when a model is needed
      serverUp: L.running(), port: L.port, kind: c.kind, url: L.url || '', installed,
      version: v?.build || null, backend: v?.backend || null, exe: L.exe(), custom: !!String(this.getSettings().llamaPath || '').trim(),
      models, model: c.model, modelsDir: L.modelsDir(), elevated: isElevated(),
      hidden: only ? L.models().length - models.length : 0, uncensoredOnly: only,
    };
  }

  async fetchJson(url, opts = {}, timeoutMs = 5000) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { ...opts, signal: opts.signal || ctl.signal });
      const text = await r.text();
      if (!r.ok) throw new LocalError(`${r.status} ${r.statusText}`, { detail: text.slice(0, 1000) });
      return text ? JSON.parse(text) : {};
    } finally { clearTimeout(t); }
  }

  /**
   * Health check of the chosen engine, for Models → Connection: is it answering, where, how fast, and where a
   * request would go if it is not (the fallback). Never starts or stops anything.
   */
  async engineHealth() {
    const c = this.cfg();
    const e = engines.get(c.kind);
    const t0 = Date.now();
    const s = this.getSettings();
    const ps = this.ps;
    const fallback = engines.fallbackFor(c.kind, { enabled: s.localFallback !== false, polystrataReady: !!ps && ps.installed?.() !== false && ps.ready?.() !== false && !!ps.script?.() });
    const base = { kind: c.kind, label: e.label, managed: e.managed, fallback };
    let r;
    if (c.kind === 'polystrata') {
      const up = await ps.health().catch(() => false);
      r = { ok: up, url: up ? ps.url : '', ...(up ? {} : { error: ps.starting ? 'PolyStrata is starting.' : 'PolyStrata is not running. Duet starts it with the first message, or with Load.' }) };
    } else if (c.kind === 'llamacpp') {
      const up = !!this.llama?.running?.() && !!this.llama.url;
      r = up ? await engines.probe('llamacpp', this.llama.url) : { ok: false, url: '', error: 'llama.cpp is not running. Duet starts it with the first message, or with Load.' };
    } else if (c.kind === 'strata') {
      const st = await this.strataStatus(c).catch((err) => ({ error: err.message }));
      r = { ok: !!st.serverUp, url: st.url || '', ...(st.serverUp ? {} : { error: st.error || 'No Strata preset is running. Duet starts it with the first message.' }) };
    } else {
      r = await engines.probe(c.kind, c.url);
    }
    return { ...base, ms: Date.now() - t0, ...r, kind: c.kind };
  }

  /** Server status + installed models. */
  async status() {
    const c = this.cfg();
    if (c.kind === 'llamacpp') return this.llamaStatus(c);
    if (c.kind === 'strata') return this.strataStatus(c);
    if (c.kind === 'polystrata') {
      const up = await this.ps.health();
      const name = this.ps.displayName();
      return { running: up, kind: c.kind, url: c.url, models: [{ name }], model: name, installed: this.ps.installed(), starting: !!this.ps.starting, elevated: isElevated() };
    }
    try {
      if (c.kind === 'ollama') {
        const v = await this.fetchJson(`${c.url}/api/version`, {}, 2500);
        const tags = await this.fetchJson(`${c.url}/api/tags`, {}, 5000);
        const models = (tags.models || []).map((m) => ({
          name: m.name, size: m.size, modified: m.modified_at,
          family: m.details?.family, params: m.details?.parameter_size, quant: m.details?.quantization_level,
        }));
        return { running: true, kind: c.kind, url: c.url, version: v.version, models, model: c.model, elevated: isElevated(), installed: !!findOllama() };
      }
      const list = await this.fetchJson(`${c.url}/v1/models`, {}, 4000);
      return { running: true, kind: c.kind, url: c.url, models: (list.data || []).map((m) => ({ name: m.id })), model: c.model, elevated: isElevated() };
    } catch (e) {
      return { running: false, kind: c.kind, url: c.url, models: [], model: c.model, error: e.message, elevated: isElevated(), installed: c.kind === 'ollama' ? !!findOllama() : null };
    }
  }

  /**
   * Starts `ollama serve` if Ollama is installed but its server isn't running.
   * If something already listens on the port (Ollama busy loading a big model, say), it waits for it instead:
   * a second server would bind beside the first (the Ollama app listens on all addresses when exposed to the
   * network), and two servers each think the whole graphics card is theirs.
   */
  /** Engine switch: stops the engines Duet started for a different localKind, so two never hold the graphics card. */
  async stopOtherEngines(kind) {
    const L = this.llama;
    if (kind !== 'llamacpp' && L) {
      try {
        if (L.starting) await L.starting.catch(() => {});   // a llama-server still loading is not running() yet
        if ((L.proc && L.proc.exitCode == null) || L.running?.()) await L.stop();
      } catch { /* already down */ }
    }
    const P = this.ps;
    if (kind !== 'polystrata' && P) {
      try { if (P.starting) await P.starting.catch(() => {}); if (P.ours?.()) P.stop(); } catch { /* already down */ }
    }
    const S = this.strata;
    if (kind !== 'strata' && S) {
      try { if (S.starting) await S.starting.catch(() => {}); if (S.preset) await S.stop(); } catch { /* already down */ }
    }
  }

  /** Runs engine starts one at a time, so a switch while another engine is starting waits for it and then stops it. */
  engineTurn(fn) {
    const run = (this.ensureServerChain || Promise.resolve()).catch(() => {}).then(fn);
    this.ensureServerChain = run.catch(() => {});
    return run;
  }

  ensureServer() {
    const run = this.engineTurn(() => this.ensureServerNow());
    this.ensureServerChain = run.catch(() => {});
    return run;
  }

  async ensureServerNow() {
    const c = this.cfg();
    await this.stopOtherEngines(c.kind);
    if (c.kind === 'strata') { if (c.model) await this.strataEnsure(c.model); return this.status(); }
    let s = await this.status();
    if (c.kind === 'llamacpp') { if (c.model) await this.llama.ensure(c.model); return this.status(); }
    if (c.kind === 'polystrata') { await this.psEnsure(); return this.status(); }
    if (s.running || c.kind !== 'ollama') return s;
    if (await portOpen(c.url)) {
      for (let i = 0; i < (Number(process.env.DUET_SERVER_WAIT_TRIES) || 15) && !s.running; i++) { await new Promise((r) => setTimeout(r, 2000)); s = await this.status(); }
      if (s.running) return s;
      throw new LocalError('Ollama is running but not answering.', { hint: 'It may still be loading a model. If it stays stuck, quit Ollama from its tray icon and start it again.', detail: s.error });
    }
    const exe = this.ollamaExe();
    if (!exe) throw new LocalError('Ollama is not installed.', { hint: 'Install it from ollama.com or run `winget install Ollama.Ollama`.' });
    this.spawnServer(exe);
    for (let i = 0; i < 30 && !s.running; i++) { await new Promise((r) => setTimeout(r, 500)); s = await this.status(); }
    if (!s.running) throw new LocalError('Could not start the Ollama server.', { detail: s.error });
    return s;
  }

  /** Where ollama.exe is (tests replace this). */
  ollamaExe() { return findOllama(); }

  /** Starts `ollama serve` in the background; its output goes to ollama-serve.log in Duet's folder, so a crash leaves a trace. */
  spawnServer(exe, env = process.env) {
    let out = 'ignore';
    try { if (this.logDir) out = fs.openSync(path.join(this.logDir, 'ollama-serve.log'), 'a'); } catch { /* no log */ }
    // Not detached: Windows ignores windowsHide for a detached child, which would give it its own console window.
    // Without detached the server still keeps running after Duet exits (Windows doesn't end children with their parent).
    const child = spawn(exe, ['serve'], { stdio: ['ignore', out, out], windowsHide: true, env });
    child.unref();
    if (typeof out === 'number') fs.close(out, () => {});
  }

  /**
   * The model's own defaults and limits (Ollama /api/show): sampling parameters from its Modelfile, the longest
   * context it was trained for, and what it can do (tools, thinking, vision).
   */
  async showModel(name) {
    const c = this.cfg();
    const model = name || c.model;
    if (c.kind === 'llamacpp') {
      const i = model ? this.llama.info(model) : null;
      return i && { name: model, defaults: i.sampling, maxCtx: i.maxCtx, layers: i.layers, experts: i.experts, capabilities: i.capabilities, family: i.arch, params: i.params, quant: i.quant, file: i.file, source: i.source, size: i.size };
    }
    if (c.kind !== 'ollama' || !model) return null;
    const r = await this.fetchJson(`${c.url}/api/show`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }) }, 8000);
    return parseShow(r, model);
  }

  /** Downloads a model (Ollama only), streaming progress { status, completed, total }. */
  async pull(name, onProgress, signal) {
    const c = this.cfg();
    if (c.kind !== 'ollama') throw new LocalError('Downloading models is only built in for Ollama. Use your server\'s own app (e.g. LM Studio) for others.');
    await this.ensureServer();
    const r = await fetch(`${c.url}/api/pull`, { method: 'POST', body: JSON.stringify({ model: name, stream: true }), signal });
    if (!r.ok) throw new LocalError(`Download failed: ${r.status}`, { detail: await r.text() });
    let buf = '', last = null;
    const dec = new (require('string_decoder').StringDecoder)('utf8');
    for await (const chunk of r.body) {
      buf += dec.write(Buffer.from(chunk)); // a character split between two chunks stays whole
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        const ev = JSON.parse(line);
        if (ev.error) throw new LocalError(`Download failed: ${ev.error}`);
        last = ev;
        onProgress?.(ev);
      }
    }
    if (last?.status !== 'success') throw new LocalError('Download did not finish.', { detail: JSON.stringify(last) });
    return true;
  }

  async remove(name) {
    const c = this.cfg();
    if (c.kind === 'llamacpp') { this.llama.deleteModel(name); return true; }
    if (c.kind !== 'ollama') throw new LocalError('Deleting models is only built in for Ollama.');
    await this.fetchJson(`${c.url}/api/delete`, { method: 'DELETE', body: JSON.stringify({ model: name }) }, 15000);
    return true;
  }

  /** Models currently loaded in memory (Ollama /api/ps). */
  async loaded() {
    const c = this.cfg();
    if (c.kind === 'llamacpp') return this.llama.loaded();
    if (c.kind === 'strata') { const r = c.model && await this.strata.find(c.model).catch(() => null); return r?.state === 'ready' ? [{ name: c.model, served: this.strata.servedId, expires: null, ctx: c.ctx }] : []; }
    if (c.kind === 'polystrata') {
      if (!(await this.ps.health())) return [];
      // The engine keeps about 95% of this MoE's experts in VRAM on a 24 GB card and the rest in RAM.
      const size = this.ps.modelBytes();
      return [{ name: this.ps.displayName(), size, vram: Math.round(size * 0.95), expires: null, ctx: c.ctx }];
    }
    if (c.kind !== 'ollama') return [];
    try {
      const r = await this.fetchJson(`${c.url}/api/ps`, {}, 3000);
      return (r.models || []).map((m) => ({ name: m.name, size: m.size, vram: m.size_vram, expires: m.expires_at, ctx: m.context_length }));
    } catch { return []; }
  }

  /**
   * Loads the model into memory and primes it with the system prompt (brain memories, tools), so the first
   * real message starts fast. Ollama keeps the prompt prefix cached while the model stays loaded.
   */
  load(system, opts) { return this.engineTurn(() => this.loadNow(system, opts)); }

  async loadNow(system, { tools = null, toolChoice = null } = {}) {
    const c = this.cfg();
    await this.stopOtherEngines(c.kind);
    if (!c.model) throw new LocalError('No local model selected.');
    if (c.kind === 'llamacpp') {
      // Start llama-server and read the system prompt once: it keeps that prefix cached for the first message.
      await this.llama.ensure(c.model);
      // With the chat's tool list (tools off): the template puts tools first, so without them nothing would match a chat.
      const r = await longPost(`${this.llama.url}/v1/chat/completions`, { messages: [{ role: 'system', content: system || 'You are a helpful assistant.' }, { role: 'user', content: 'Reply with OK.' }], max_tokens: 1, stream: false, chat_template_kwargs: { enable_thinking: false },
        ...(tools ? { tools: tools.map((t) => ({ type: 'function', function: t })), tool_choice: toolChoice || 'none' } : {}) });
      await r.text();
      return { loaded: true, models: await this.loaded() };
    }
    if (c.kind === 'strata') {
      // Start the preset and read the system prompt once, so its cache holds that prefix for the first message.
      const url = await this.strataEnsure(c.model);
      const r = await longPost(`${url}/v1/chat/completions`, { model: this.strata.servedId || c.model, messages: [{ role: 'system', content: system || 'You are a helpful assistant.' }, { role: 'user', content: 'Reply with OK.' }], max_tokens: 1, stream: false, chat_template_kwargs: { enable_thinking: false },
        ...(tools ? { tools: tools.map((t) => ({ type: 'function', function: t })), tool_choice: toolChoice || 'none' } : {}) }, undefined, this.strata.authHeaders());
      if (!r.ok) throw new LocalError(`Strata could not load ${c.model} (${r.status}).`, { detail: (await r.text()).slice(0, 1500) });
      await r.text();
      return { loaded: true, models: await this.loaded() };
    }
    if (c.kind === 'polystrata') {
      // Start the engine and read the system prompt (memories, tools) once, so its conversation cache holds that prefix.
      await this.psEnsure();
      const r = await longPost(`${c.url}/v1/chat/completions`, { model: 'strata', messages: [{ role: 'system', content: system || 'You are a helpful assistant.' }, { role: 'user', content: 'Reply with OK.' }], max_tokens: 1, stream: false, reasoning_effort: 'none',
        ...(tools ? { tools: tools.map((t) => ({ type: 'function', function: t })), tool_choice: toolChoice || 'none' } : {}) });
      await r.text();
      return { loaded: true, models: await this.loaded() };
    }
    if (c.kind !== 'ollama') return { loaded: true };
    await this.ensureServerNow();
    // A big model can take longer than 5 minutes to load, so no time limit here either.
    const r = await longPost(`${c.url}/api/chat`, { model: c.model, stream: false, keep_alive: c.keepAlive, options: { num_ctx: c.ctx, num_predict: 1, ...c.hw },
      messages: [{ role: 'system', content: system || 'You are a helpful assistant.' }, { role: 'user', content: 'Reply with OK.' }] });
    if (!r.ok) throw new LocalError(`Could not load ${c.model}.`, { detail: (await r.text()).slice(0, 1500) });
    await r.json();
    return { loaded: true, models: await this.loaded() };
  }

  /**
   * Speed test with the current hardware settings: reads the real system prompt (memories, tools) and writes
   * ~200 tokens. Returns prompt and generation speed plus how the model is split over GPU and RAM.
   */
  speedTest(system) { return this.engineTurn(() => this.speedTestNow(system)); }

  async speedTestNow(system) {
    const c = this.cfg();
    await this.stopOtherEngines(c.kind);
    if (c.kind === 'llamacpp') {
      await this.llama.ensure(c.model);
      const t0 = Date.now();
      const r = await longPost(`${this.llama.url}/v1/chat/completions`, { messages: [{ role: 'system', content: system || '' }, { role: 'user', content: 'Explain in about 150 words how to tune a PID loop for a 3D printer hotend.' }], max_tokens: 200, stream: false, cache_prompt: false, chat_template_kwargs: { enable_thinking: false } }).then((x) => x.json());
      const t = r.timings || {};
      if (!t.predicted_per_second) throw new LocalError(`Speed test failed: ${r.error?.message || 'no timings'}`);
      const m = this.llama.loaded()[0] || {};
      return { seconds: (Date.now() - t0) / 1000, generate: t.predicted_per_second, prompt: t.prompt_per_second, promptTokens: t.prompt_n, gpuGB: (m.vram || 0) / 1e9, totalGB: (m.size || 0) / 1e9 };
    }
    if (c.kind !== 'ollama') throw new LocalError('The speed test needs Ollama.');
    await this.ensureServerNow();
    const t0 = Date.now();
    const r = await fetch(`${c.url}/api/generate`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: c.model, stream: false, think: false, keep_alive: c.keepAlive, system,
        prompt: 'Explain in about 150 words how to tune a PID loop for a 3D printer hotend.',
        options: { num_ctx: c.ctx, num_predict: 200, ...c.hw } }),
    }).then((x) => x.json());
    if (r.error) throw new LocalError(`Speed test failed: ${r.error}`);
    const m = (await this.loaded()).find((x) => x.name === c.model) || {};
    return {
      seconds: (Date.now() - t0) / 1000,
      generate: r.eval_count / (r.eval_duration / 1e9),
      prompt: r.prompt_eval_count / Math.max(1e-9, r.prompt_eval_duration / 1e9),
      promptTokens: r.prompt_eval_count,
      gpuGB: (m.vram || 0) / 1e9, totalGB: (m.size || 0) / 1e9,
    };
  }

  /** Unloads models from memory (GPU/RAM). With no name, unloads everything Ollama has loaded. */
  async release(name) {
    const c = this.cfg();
    if (c.kind === 'llamacpp') { const names = this.llama.loaded().map((m) => m.name); await this.llama.stop(); return { released: names }; }
    if (c.kind === 'polystrata') { const was = this.ps.ours(); this.ps.stop(); return { released: was ? ['strata'] : [] }; }
    // Strata: what serves the chosen preset, or a preset Duet started itself.
    if (c.kind === 'strata') { const names = [...new Set([...(await this.loaded()).map((m) => m.name), ...(this.strata.preset ? [this.strata.preset] : [])])]; if (names.length) await this.strata.stop(); return { released: names }; }
    if (c.kind !== 'ollama') return { released: [] };
    const names = name ? [name] : (await this.loaded()).map((m) => m.name);
    for (const n of names) {
      await fetch(`${c.url}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: n, keep_alive: 0 }) }).catch(() => {});
    }
    return { released: names };
  }

  /**
   * One streamed model call. Returns { content, toolCalls, usage }.
   * When the model's runner crashes while starting on the graphics card (Ollama: "llama-server process has
   * terminated … CUDA error"), Ollama starts a fresh one on the next request, which usually works: one more try.
   */
  /** One question to the CPU helper only (the duo review): no fallback to the main model, which is the one reviewed. */
  async askHelper(messages, { signal, maxTokens = 400 } = {}) {
    if (!this.helper?.usable?.()) throw new LocalError('The helper model is not running.');
    if (this.helper.fits && !this.helper.fits(messages, maxTokens)) throw new LocalError('Too long for the helper model.');
    const r = await this.helper.run((c) => this.chatRequest(c, { messages, tools: null, quick: true, maxTokens, signal, role: 'background' }), { signal });
    return cleanModelText(r.content);
  }

  async chatOnce(opts) {
    // Background requests (role background, or quick jobs such as chat titles) share backgroundModelSlots engine slots,
    // so the next message a creator sends never waits behind background work (src/slotgate.js).
    if (opts?.role === 'background' || (opts?.quick && !opts?.role)) {
      // The CPU helper (src/helper.js) takes background work without tools when it is loaded; the evaluator and
      // experiments pin the main model (pinMain), since they measure it. Falls back to the main model on any failure.
      if (!opts.pinMain && !opts.tools && this.helper?.usable?.() && (this.helper.fits?.(opts.messages, opts.maxTokens) ?? true)) {
        let shown = false;
        const o = { ...opts, onDelta: opts.onDelta && ((d) => { shown = true; opts.onDelta(d); }) };
        try { const r = await this.helper.run((c) => this.chatRequest(c, o), { signal: opts.signal }); return { ...r, via: 'helper' }; } catch (e) {
          if (opts.signal?.aborted || shown) throw e;
        }
      }
      this.bgGate ||= new (require('./slotgate').SlotGate)({ limit: () => this.getSettings().backgroundModelSlots ?? 1 });
      const release = await this.bgGate.acquire(opts.signal);
      try { return await this.chatOnceGated(opts); } finally { release(); }
    }
    // Interactive answers in progress: the helper steps aside while there are any.
    this.fgInflight = (this.fgInflight || 0) + 1;
    try { return await this.chatOnceGated(opts); } finally { this.fgInflight--; }
  }

  async chatOnceGated(opts) {
    this.inflight = (this.inflight || 0) + 1;
    let counted = true;
    const done = () => { if (counted) { counted = false; this.inflight--; } };
    try { const r = await this.chatOnceRaw(opts); done(); return r; } catch (e) {
      done();
      // A hung server: ask again once. Only when nothing was shown yet (a retry would repeat the text), and the server
      // is restarted only when no other request (another chat, a background job) is using it.
      if (e.hint === 'stalled' && e.detail !== 'after-text' && !opts.signal?.aborted && this.cfg().kind === 'llamacpp') {
        if (!this.inflight) { try { await this.llama.stop(); } catch { /* already down */ } }
        return this.chatOnceRaw(opts);
      }
      if (!isRunnerCrash(e) || opts.signal?.aborted) throw e;
      // llama.cpp out of GPU memory: loading again would fail the same way; its own advice says what to change.
      if (this.cfg().kind === 'llamacpp' && /ran out of memory/.test(e.message)) throw e;
      await new Promise((r) => setTimeout(r, Number(process.env.DUET_CRASH_RETRY_MS) || 3000));
      try { return await this.chatOnceRaw(opts); } catch (e2) {
        if (!isRunnerCrash(e2)) throw e2;
        const cuda = /CUDA|cuda/.test(`${e2.message} ${e2.detail || ''}`);
        throw new LocalError(cuda ? 'The local model crashed while starting on your graphics card, twice.' : 'The local model crashed while starting, twice.', {
          hint: cuda
            ? "CUDA couldn't start, usually because the graphics card's memory was full. Close other apps using the GPU (games, browsers with many tabs, other AI apps) or lower the context size or GPU layers in Models, then retry."
            : this.cfg().kind === 'llamacpp' ? 'Retry in a moment. Details are in llama-server.log in Duet\'s folder.' : 'Retry in a moment. If it keeps happening, restart Ollama from its tray icon.',
          detail: `${e2.message}\n${e2.detail || ''}`.trim(),
        });
      }
    }
  }

  /**
   * One request on the chosen engine. When a server the user runs (Ollama, an OpenAI-compatible server) can't be
   * reached, the request goes to PolyStrata instead, once, if it is set up and localFallback is not off. Nothing was
   * shown yet at that point, so nothing repeats; opts.onFallback and the result's fallback field say it happened.
   */
  async chatOnceRaw(opts) {
    try { return await this.chatOnceOn(null, opts); } catch (e) {
      const to = this.fallbackKind(e, opts);
      if (!to) throw e;
      const from = this.cfg().kind;
      console.error('Local engine ' + from + ' unreachable (' + e.message + '), answering with ' + to + ' instead.');
      opts.onFallback?.({ from, to, reason: e.message });
      const r = await this.chatOnceOn(to, opts);
      return { ...r, fallback: { from, to, reason: e.message } };
    }
  }

  /** The engine a failed request falls back to (engines/fallbackFor), or null. Only for "can't reach" failures. */
  fallbackKind(e, opts = {}) {
    if (opts.signal?.aborted || opts.noFallback || e?.code !== 'unreachable') return null;
    const ps = this.ps;
    const polystrataReady = !!ps && ps.installed?.() !== false && ps.ready?.() !== false && !!ps.script?.();
    return engines.fallbackFor(this.cfg().kind, { enabled: this.getSettings().localFallback !== false, polystrataReady });
  }

  async chatOnceOn(kind, opts) {
    // Only the engine start takes its turn; the answer itself runs alongside other requests.
    const c = await this.engineTurn(() => this.chatEngineReady(kind));
    try { return await this.chatRequest(c, opts); }
    finally { if (c?.kind === 'llamacpp') this.llama.end(); }
  }

  async chatEngineReady(kind = null) {
    const c = this.cfg(kind);
    if (!c.model) throw new LocalError('No local model selected.', { hint: 'Pick or download one in Models.' });
    await this.stopOtherEngines(c.kind);
    if (c.kind === 'ollama') {
      try { await this.ensureServerNow(); } catch (e) { throw e?.hint === 'aborted' ? e : Object.assign(e instanceof LocalError ? e : new LocalError(e.message), { code: 'unreachable' }); }
    }
    if (c.kind === 'polystrata') { await this.psEnsure(); c.url = this.ps.url; } // the port is chosen when it starts
    if (c.kind === 'strata') { c.url = await this.strataEnsure(c.model); c.served = this.strata.servedId || c.model; }
    if (c.kind === 'llamacpp') {
      try { await this.llama.ensure(c.model); } catch (e) { throw new LocalError(e.message, { hint: e.hint, detail: e.detail }); }
      c.url = this.llama.url;
      this.llama.begin();
    }
    return c;
  }

  async chatRequest(c, { messages, tools, toolChoice, onDelta, onThinking, onUsage, signal, noThink = false, quick = false, thinkOff = false, maxTokens = 0, role = null, llamaRequest = null }) {
    const isOllama = c.kind === 'ollama';
    const url = isOllama ? `${c.url}/api/chat` : `${c.url}/v1/chat/completions`;
    // quick: small background jobs (a chat title) answer straight away, without thinking first.
    const think = noThink ? undefined : quick || thinkOff ? false : c.think;
    const body = isOllama
      ? { model: c.model, messages, stream: true, keep_alive: c.keepAlive, options: { num_ctx: c.ctx, ...c.hw, ...c.params, ...(c.stop.length ? { stop: c.stop } : {}), ...(maxTokens ? { num_predict: maxTokens } : {}) }, ...(think !== undefined ? { think } : {}), ...(tools ? { tools: tools.map((t) => ({ type: 'function', function: t })) } : {}) }
      : { model: c.served || c.model, messages, stream: true, stream_options: { include_usage: true }, ...openAiParams(c), ...(c.kind === 'polystrata' && think === false ? { reasoning_effort: 'none' } : {}), ...(c.kind === 'llamacpp' ? llamaParams(c, think) : {}), ...(c.kind === 'helper' ? llamaParams(c, false) : {}), ...(maxTokens ? { max_tokens: maxTokens } : {}), ...(tools ? { tools: tools.map((t) => ({ type: 'function', function: t })), ...(toolChoice ? { tool_choice: toolChoice } : {}) } : {}) };
    if (!isOllama) applyRoleProfile(body, llamaRequest ? { ...this.getSettings(), llamaRequest } : this.getSettings(), role || (quick ? 'background' : 'head'), { maxTokens, think });
    // PolyStrata takes thinking as reasoning_effort at the top level (the Matrix profile's value, or none when off).
    if (c.kind === 'polystrata') {
      const kw = body.chat_template_kwargs || {};
      if (kw.reasoning_effort && !body.reasoning_effort) body.reasoning_effort = kw.reasoning_effort;
      if (kw.enable_thinking === false || think === false) body.reasoning_effort = 'none';
    }
    let r;
    try {
      r = await longPost(url, body, signal, c.kind === 'strata' ? this.strata?.authHeaders() : undefined);
    } catch (e) {
      if (signal?.aborted) throw new LocalError('Stopped.', { hint: 'aborted' });
      const hint = c.kind === 'helper' ? 'Start your local server and try again.' : engines.get(c.kind).startHint;
      throw Object.assign(new LocalError(`Can't reach the local model server at ${c.url}.`, { hint, detail: e.message }), { code: 'unreachable' });
    }
    if (!r.ok) {
      const detail = await r.text();
      if (/does not support tools/i.test(detail) && tools) {
        // Model can't use tools: answer without them.
        return this.chatOnceRaw({ messages, tools: null, onDelta, onThinking, onUsage, signal, noThink, quick, maxTokens, role, llamaRequest }).then((x) => ({ ...x, noTools: true }));
      }
      // Thinking switched on or off for a model that has no thinking mode: ask again without it.
      if (/does not support thinking|think value .* not supported|invalid think/i.test(detail) && think !== undefined && !noThink) {
        return this.chatOnceRaw({ messages, tools, toolChoice, onDelta, onThinking, onUsage, signal, noThink: true, quick, maxTokens, role });
      }
      throw new LocalError(`Local model error (${r.status}).`, { detail: detail.slice(0, 2000), hint: /not found/i.test(detail) ? `Model "${c.model}" isn't installed. Download it in Models.` : undefined });
    }
    let buf = '', content = '', usage = { input: 0, output: 0 };
    let oaTimings = null, oaUsage = null, finish = null;
    const toolCalls = [];
    const oaTools = {}; // OpenAI streams tool calls in pieces, keyed by index
    const handle = (line) => {
      if (!isOllama) {
        if (!line.startsWith('data:')) return;
        line = line.slice(5).trim();
        if (line === '[DONE]') return;
      }
      const ev = JSON.parse(line);
      if (isOllama) {
        if (ev.error) throw new LocalError(`Local model error: ${ev.error}`, { detail: content ? 'after-text' : undefined });
        const m = ev.message || {};
        if (m.thinking) onThinking?.(m.thinking);
        if (m.content) { content += m.content; onDelta?.(m.content); }
        for (const tc of m.tool_calls || []) {
          toolCalls.push({ id: `call_${toolCalls.length + 1}`, name: tc.function?.name, args: typeof tc.function?.arguments === 'string' ? safeJson(tc.function.arguments) : tc.function?.arguments || {} });
        }
        if (ev.done_reason) finish = ev.done_reason;
        if (ev.done) { usage = { input: ev.prompt_eval_count || 0, output: ev.eval_count || 0, evalMs: (ev.eval_duration || 0) / 1e6, promptMs: (ev.prompt_eval_duration || 0) / 1e6, loadMs: (ev.load_duration || 0) / 1e6 }; onUsage?.(usage); }
      } else {
        const d = ev.choices?.[0]?.delta || {};
        if (ev.choices?.[0]?.finish_reason) finish = ev.choices[0].finish_reason;
        if (d.reasoning_content || d.reasoning) onThinking?.(d.reasoning_content || d.reasoning);
        if (d.content) { content += d.content; onDelta?.(d.content); }
        // A server error sent mid-stream is an error, not an empty reply.
        if (ev.error) throw Object.assign(new Error(`The local model server reported an error: ${ev.error.message || JSON.stringify(ev.error).slice(0, 300)}`), { detail: JSON.stringify(ev.error).slice(0, 2000) });
        for (const tc of d.tool_calls || []) {
          // Pieces belong to the call with their index; a server that sends no index but a new id starts a new call.
          let idx = tc.index;
          if (idx == null) { const keys = Object.keys(oaTools).map(Number); const last = keys.length ? Math.max(...keys) : -1; idx = last < 0 ? 0 : (tc.id && oaTools[last]?.id && tc.id !== oaTools[last].id ? last + 1 : last); }
          const t = oaTools[idx] ||= { id: tc.id || `call_${idx + 1}`, name: '', args: '' };
          if (tc.id) t.id = tc.id;
          // The name comes whole (some servers repeat it in every piece): set it, don't append it.
          if (tc.function?.name) t.name = t.name && t.name !== tc.function.name && !tc.function.name.startsWith(t.name) ? t.name + tc.function.name : tc.function.name;
          if (tc.function?.arguments) t.args += tc.function.arguments;
        }
        // llama.cpp reports exact timings (reading and writing speed), sometimes in a chunk of their own.
        if (ev.timings) oaTimings = ev.timings;
        if (ev.usage) oaUsage = ev.usage;
      }
    };
    // Stall watchdog (llama.cpp streams every token, tool-call arguments included): no data for localStallSec
    // (default 300 s; 900 s before the first token, while a long prompt is read) means the server hung, so the
    // request is dropped and chatOnce retries it instead of the answer waiting forever.
    let stalled = false, stallTimer = null;
    const stallSet = Number(this.getSettings().localStallSec);
    const stallSec = Number.isFinite(stallSet) && this.getSettings().localStallSec !== '' && this.getSettings().localStallSec != null ? stallSet : 300; // 0 = off
    const arm = (first) => {
      if ((!(engines.has(c.kind) && engines.get(c.kind).stall) && c.kind !== 'helper') || stallSec <= 0) return;
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => { stalled = true; try { r.body.destroy(new Error('stalled')); } catch { /* gone */ } }, (first ? Math.max(stallSec, 900) : stallSec) * 1000);
    };
    arm(true);
    try {
      const dec = new (require('string_decoder').StringDecoder)('utf8');
      for await (const chunk of r.body) {
        arm(false);
        buf += dec.write(Buffer.from(chunk)); // a character split between two chunks stays whole
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
          if (line) handle(line);
        }
      }
      if (buf.trim()) handle(buf.trim());
    } catch (e) {
      if (signal?.aborted) throw new LocalError('Stopped.', { hint: 'aborted' });
      if (stalled) throw new LocalError(`The local model stopped responding (no output for ${stallSec} s).`, { hint: 'stalled', detail: content ? 'after-text' : undefined });
      throw e instanceof LocalError ? e : new LocalError(`Local model stream failed: ${e.message}`);
    } finally { clearTimeout(stallTimer); }
    for (const t of Object.values(oaTools)) toolCalls.push({ id: t.id, name: t.name, args: safeJson(t.args) });
    if (!isOllama && (oaUsage || oaTimings)) {
      const t = oaTimings || {};
      usage = { input: oaUsage?.prompt_tokens ?? t.prompt_n ?? 0, output: oaUsage?.completion_tokens ?? t.predicted_n ?? 0, evalMs: t.predicted_ms || 0, promptMs: t.prompt_ms || 0 };
      onUsage?.(usage);
    }
    if (c.kind === 'llamacpp') this.llama.touch();
    return { content, toolCalls, usage, finish };
  }

  /**
   * Agent loop: the model may call tools until it gives a final answer.
   * @returns {Promise<{text: string, usage: object, steps: number}>}
   */
  async runAgent({ system, history = [], prompt, workspace, onDelta, onThinking, onUsage, onTool, onOutput, approve, signal, maxSteps = 50, extraTools = null, allowedTools = null, toolset = null, images = [], role = null }) {
    // toolset: a Toolbox set ({ defs, run }) with every tool this run may use. Without one (older callers), the
    // built-in tools (optionally limited by allowedTools) plus extraTools ({ defs, run(name, args, { id }) }).
    const toolDefs = toolset ? toolset.defs : [...TOOL_DEFS.filter((t) => !allowedTools || allowedTools.includes(t.name)), ...(extraTools?.defs || [])];
    const toolNames = toolDefs.map((t) => t.name); // tool calls written as text are read only for these
    // 0 (or less) = no step limit: the anti-stuck guards below still stop loops.
    if (!(Number(maxSteps) > 0)) maxSteps = Infinity;
    const c = this.cfg();
    this.textTools ||= new Set(); // models known to lack native tool support
    let textMode = c.tools !== 'off' && this.textTools.has(c.model);
    const isOllama = c.kind === 'ollama';
    const sys = () => (textMode ? `${system}\n\n${textToolPrompt(toolDefs)}` : system);
    // Images (base64) ride on a user message: Ollama takes an images array, OpenAI-style servers take content parts.
    const withImages = (m) => {
      if (!m.images?.length) return m;
      if (isOllama) return m;
      const { images: imgs, ...rest } = m;
      return { ...rest, content: [{ type: 'text', text: String(m.content) }, ...imgs.map((b) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${b}` } }))] };
    };
    const messages = [{ role: 'system', content: sys() }, ...history.map(withImages), withImages({ role: 'user', content: prompt, ...(images.length ? { images } : {}) })];
    const usage = { input: 0, output: 0, evalMs: 0, promptMs: 0 };
    let text = '';
    // Long tool sessions: as the conversation nears the context size, older tool output is cut down to a short note
    // so the turn keeps going instead of failing with "exceeds the available context size".
    let budget = (Number(c.ctx) || 32768) * 3 * 0.72; // ~3 characters a token, leaving room for tools and the reply
    const size = () => messages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content || '').length) + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0);
    const trimmed = (s) => `[older output trimmed to save context; it began:]\n${s.slice(0, 300)}\n[… run or read it again if you still need it]`;
    const shrink = () => {
      if (size() <= budget) return;
      const results = messages.filter((m) => m.role === 'tool' || (m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('<tool_response>')));
      for (const m of results.slice(0, -2)) {
        if (size() <= budget * 0.8) return;
        if (typeof m.content === 'string' && m.content.length > 600 && !m.content.startsWith('[older output trimmed') && !m.content.startsWith('[Plan]')) m.content = trimmed(m.content);
      }
      // Still too big: the long arguments of old calls (file contents written, big edits) go too.
      for (const m of messages.slice(1, -4)) {
        if (size() <= budget * 0.8) return;
        for (const t of m.tool_calls || []) {
          const f = t.function || {};
          const len = typeof f.arguments === 'string' ? f.arguments.length : JSON.stringify(f.arguments || {}).length;
          if (len > 1500) {
            const short = { note: 'arguments trimmed to save context', path: (typeof f.arguments === 'string' ? (() => { try { return JSON.parse(f.arguments).path; } catch { return undefined; } })() : f.arguments?.path) };
            f.arguments = typeof f.arguments === 'string' ? JSON.stringify(short) : short;
          }
        }
        if (m.role === 'assistant' && typeof m.content === 'string' && m.content.length > 4000) m.content = trimmed(m.content);
      }
      // Last resort: the newest results too (the model can read them again).
      for (const m of results.slice(-2)) if (size() > budget && typeof m.content === 'string' && m.content.length > 6000) m.content = m.content.slice(0, 3000) + '\n[… trimmed to fit the context; read a smaller part]';
      // Never out of context: the oldest messages go whole (a tool call together with its results), keeping the
      // system prompt and the newest four, until it fits. A note says something was dropped.
      // The user's current task (the newest real user message) is never dropped, and a call goes together with its
      // results, so no tool result is ever left without the call it answers.
      let dropped = 0;
      const isResult = (m) => m.role === 'tool' || (m.role === 'user' && typeof m.content === 'string' && m.content.startsWith('<tool_response>'));
      const isTask = (m) => m.role === 'user' && typeof m.content === 'string' && !isResult(m) && !m.content.startsWith('[Duet: ');
      let task = null;
      for (let i = messages.length - 1; i > 0; i--) if (isTask(messages[i])) { task = messages[i]; break; }
      while (size() > budget && messages.length > 6) {
        let i = 1;
        while (i < messages.length && (messages[i] === task || (messages[i].role === 'user' && String(messages[i].content || '').startsWith('[Duet: ')))) i++;
        if (i >= messages.length - 4) break; // only the newest few are left
        messages.splice(i, 1); dropped++;
        while (messages.length > 6 && i < messages.length - 4 && messages[i] && messages[i] !== task && isResult(messages[i])) { messages.splice(i, 1); dropped++; }
      }
      // Still too big with only the newest few left: their long texts are cut down, the newest message last (its
      // start and end stay).
      for (const m of messages.slice(1)) {
        if (size() <= budget) break;
        if (typeof m.content !== 'string' || m.content.length <= 2000) continue;
        if (m === messages[messages.length - 1]) { const over = size() - budget, keep = Math.max(1500, m.content.length - over - 200); m.content = `${m.content.slice(0, keep / 2)}\n[… middle trimmed to fit the context …]\n${m.content.slice(-keep / 2)}`; } else if (!m.content.startsWith('[older output trimmed')) m.content = trimmed(m.content);
      }
      if (dropped && !String(messages[1]?.content || '').startsWith('[Duet: ')) messages.splice(1, 0,{ role: 'user', content: '[Duet: the oldest part of this conversation was dropped to keep it inside the context window. Your memory and the folded task summaries still carry it; search_memory and search_episodes find details.]' });
    };
    // Anti-stuck: the same call (name + arguments) a third time isn't run again, and three failures in a row get a
    // nudge to change approach. When the step budget runs out, one last call without tools writes the best answer.
    // A call that changes things (writes, edits, commands, UI patches...) resets the count for every other call, so
    // "run the tests, fix, run the tests again" or "check, wait, check again" is never blocked.
    const seen = new Map(); // call key -> { n, output }
    let failStreak = 0, continues = 0, overflows = 0, stuck = false, emptyRetried = false, thinkOff = false, lastContTail = '';
    const NO_GUARD = new Set(['read_messages', 'list_registry', 'list_agents']);
    const READ_ONLY = new Set(['read_file', 'list_dir', 'search_files', 'web_search', 'fetch_url', 'search_memory', 'search_episodes', 'memory_history', 'read_messages', 'list_registry', 'list_agents']);
    const changes = (call) => !READ_ONLY.has(call.name) && !(call.name === 'duet_ui' && ['list', 'read', 'eval'].includes(call.args?.action)) && !(call.name === 'artifact' && call.args?.action !== 'save');
    const guard = (call) => {
      if (NO_GUARD.has(call.name)) return null;
      let key;
      try { key = `${call.name}:${JSON.stringify(call.args || {})}`; } catch { return null; }
      const s = seen.get(key) || { n: 0, output: '' };
      s.n++;
      seen.set(key, s);
      if (s.n < 3) return { key };
      return { key, repeat: { output: `You already ran this exact call ${s.n - 1} times. Its last result was:\n${String(s.output).slice(0, 1500)}\n\nDon't run it again: use that result, change the arguments, or try a different approach. If you're blocked, say what blocks you.`, exitCode: 1 } };
    };
    for (let step = 1; step <= maxSteps; step++) {
      if (signal?.aborted) throw new LocalError('Stopped.', { hint: 'aborted' });
      shrink();
      const tools = c.tools === 'off' || textMode ? null : toolDefs;
      let r;
      try {
        r = await this.chatOnce({ messages, tools, onDelta: (d) => { text += d; onDelta?.(d); }, onThinking, onUsage, signal, role, thinkOff });
        thinkOff = false;
      } catch (e) {
        // Never out of context: the server refused a prompt that no longer fits, so older material is cut harder
        // and the same step runs again (up to five times, each a bit tighter).
        if (signal?.aborted || overflows >= 5 || !/context|exceed|too (long|large)|n_ctx|maximum.*token|prompt is too/i.test(`${e.message} ${e.detail || ''}`)) throw e;
        overflows++; budget *= 0.6; shrink(); step--; continue;
      }
      usage.input += r.usage.input; usage.output += r.usage.output;
      usage.evalMs += r.usage.evalMs || 0; usage.promptMs += r.usage.promptMs || 0;
      // Never out of tokens: a reply cut off by the length limit carries on where it stopped, as many times as it
      // takes (it stops when a continuation adds nothing). Its parts read as one answer.
      // A model stuck repeating itself stops carrying on: a continuation that ends the same as the one before.
      const contTail = String(r.content || '').trim().slice(-400);
      const repeating = contTail.length >= 200 && contTail === lastContTail;
      if (r.finish === 'length' && !repeating && !r.toolCalls.length && this.getSettings().localAutoContinue !== false && String(r.content || '').trim() && continues < (Number(this.getSettings().localMaxContinues) || 1000)) {
        lastContTail = contTail;
        continues++;
        messages.push({ role: 'assistant', content: r.content }, { role: 'user', content: '[Duet: your reply reached the length limit. Continue exactly where it stopped, mid-sentence if need be. Do not repeat or summarise anything already written.]' });
        step--; continue;
      }
      if (r.noTools && c.tools !== 'off' && !textMode) {
        // The model's template has no tool support: switch to the text protocol and re-ask.
        this.textTools.add(c.model);
        textMode = true;
        messages[0] = { role: 'system', content: sys() };
        if (!parseTextToolCalls(r.content, toolNames).length) { text = ''; onDelta?.('\u0000reset'); continue; }
      }
      let calls = r.toolCalls;
      let viaText = false;
      if (!calls.length && c.tools !== 'off') { calls = parseTextToolCalls(r.content, toolNames); viaText = calls.length > 0; }
      if (!calls.length) {
        // Never stuck on an empty answer: the model only thought (or put its tool call inside its thinking) and
        // wrote nothing. Asked once more, with thinking off for that step, to answer or call the tool.
        if (!cleanModelText(text).trim() && !emptyRetried && !signal?.aborted) {
          emptyRetried = true; thinkOff = true;
          if (r.content) messages.push({ role: 'assistant', content: r.content });
          messages.push({ role: 'user', content: '[Duet: your last reply was empty: only thinking, no answer and no tool call. Do it now: call the tool you need, or write the answer.]' });
          step--; continue;
        }
        return { text: cleanModelText(text), usage, steps: step, modelName: c.model };
      }
      if (text && !text.endsWith('\n')) { text += '\n\n'; onDelta?.('\n\n'); }
      if (viaText) messages.push({ role: 'assistant', content: r.content });
      else messages.push(isOllama
        ? { role: 'assistant', content: r.content, tool_calls: calls.map((t) => ({ function: { name: t.name, arguments: t.args } })) }
        : { role: 'assistant', content: r.content || null, tool_calls: calls.map((t) => ({ id: t.id, type: 'function', function: { name: t.name, arguments: JSON.stringify(t.args) } })) });
      const textResults = [];
      for (const call of calls) {
        // Stop: the rest of this step's tool calls don't run.
        if (signal?.aborted) throw new LocalError('Stopped.', { hint: 'aborted' });
        const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        onTool?.({ id, name: call.name, args: call.args, status: 'running' });
        let result;
        const g = guard(call);
        if (g?.repeat) {
          result = g.repeat;
          onTool?.({ id, name: call.name, args: call.args, status: 'error', output: 'Skipped: the same call was already made twice.', exitCode: 1 });
        } else if (c.tools === 'ask' && approve && !(await approve({ id, name: call.name, args: call.args }))) {
          result = { output: 'The user declined to run this.', exitCode: -1 };
          onTool?.({ id, name: call.name, args: call.args, status: 'denied', output: result.output });
        } else {
          if (call.name === 'run_command') onOutput?.({ id, start: true, command: call.args?.command, cwd: call.args?.cwd || workspace });
          if (toolset) result = await toolset.run(call.name, call.args || {}, { id, workspace, signal, onOutput: (t) => onOutput?.({ id, text: t }) });
          else {
            const extra = extraTools?.defs?.some((d) => d.name === call.name);
            if (!extra && !toolDefs.some((d) => d.name === call.name)) result = { output: `Tool ${call.name} is not available here.`, exitCode: -1 };
            else result = extra ? await extraTools.run(call.name, call.args || {}, { id }) : await executeTool(call.name, call.args || {}, { workspace, signal, protect: this.protect || null, onOutput: (t) => onOutput?.({ id, text: t }) });
          }
          if (call.name === 'run_command') onOutput?.({ id, end: true, exitCode: result.exitCode });
          onTool?.({ id, name: call.name, args: call.args, status: result.exitCode && result.exitCode !== 0 ? 'error' : 'done', output: result.output, exitCode: result.exitCode });
        }
        if (g?.key && !g.repeat) seen.get(g.key).output = result.output;
        if (!g?.repeat && changes(call)) for (const k of [...seen.keys()]) if (k !== g?.key) seen.delete(k);
        failStreak = result.exitCode && result.exitCode !== 0 ? failStreak + 1 : 0;
        let content = (result.exitCode != null ? `exit code ${result.exitCode}\n` : '') + result.output;
        if (failStreak === 3) content += '\n\n[Duet: three tool calls in a row have failed. Stop and rethink: re-read the error, check your assumptions (paths, names, what the tool expects), and try a different approach instead of a variation of the same one.]';
        if (step === maxSteps - 2) content += `\n\n[Duet: ${maxSteps - step} tool steps left in this answer. Finish the essential part now, then write your answer.]`;
        if (viaText) textResults.push(`<tool_response>\n${content}\n</tool_response>`);
        else messages.push(isOllama ? { role: 'tool', content, tool_name: call.name } : { role: 'tool', tool_call_id: call.id, content });
      }
      if (viaText) messages.push({ role: 'user', content: textResults.join('\n') });
      if (failStreak >= 15) { stuck = true; break; } // unlimited steps, but not endless failure
    }
    // Out of steps: instead of stopping mid-work, one more call without tools writes the best answer it can.
    try {
      shrink();
      messages.push({ role: 'user', content: `${stuck ? '[Duet: the last 15 tool calls all failed, so this answer stops here.]' : `[Duet: the tool budget for this answer (${maxSteps} steps) is used up.]`} Write your best final answer now from what you found, without calling tools. Say clearly what is done, what is not, and the next step to finish it.` });
      if (text && !text.endsWith('\n')) { text += '\n\n'; onDelta?.('\n\n'); }
      const r = await this.chatOnce({ messages, tools: null, onDelta: (d) => { text += d; onDelta?.(d); }, onThinking, onUsage, signal, role });
      usage.input += r.usage.input; usage.output += r.usage.output;
      return { text: cleanModelText(text).trim(), usage, steps: maxSteps, modelName: c.model, budgetUsed: true };
    } catch (e) {
      if (signal?.aborted) throw e;
      return { text: (cleanModelText(text) + '\n\n_(Stopped after the maximum number of tool steps.)_').trim(), usage, steps: maxSteps, modelName: c.model };
    }
  }

  /** Summarises text with the local model (used for compaction). Falls back to keeping the end of the text. */
  async summarize(text, { instruction, signal, maxChars = 6000 } = {}) {
    try {
      const r = await this.chatOnce({
        messages: [
          { role: 'system', content: 'You compress conversations into handoff briefs. Output only the brief.' },
          { role: "user", content: `${instruction || 'Compact this conversation into a handoff brief of at most 400 words. Keep every fact about the user, decisions made, open questions, file paths, commands, code identifiers and numbers. Drop pleasantries and repetition.'}\n\n---\n${text}` },
        ],
        signal, role: "background",
      });
      if (cleanModelText(r.content)) return { text: cleanModelText(r.content), by: 'model', usage: r.usage };
    } catch (e) {
      if (signal?.aborted) throw e;
    }
    return { text: '…' + text.slice(-maxChars), by: 'truncate', usage: null };
  }
}

function safeJson(s) { try { return JSON.parse(s || '{}'); } catch { return { _raw: s }; } }

/**
 * The built-in tools as a Toolbox provider: commands, files, web. ctx.allow (a sub-agent's own tool list) narrows
 * them; ctx.protect refuses writes to protected paths (the creator anchor, the registry).
 */
function coreProvider(getProtect = () => null) {
  return {
    id: 'core',
    defs: (scope, ctx = {}) => TOOL_DEFS.filter((t) => !ctx.allow || ctx.allow.includes(t.name)),
    // Workers' commands carry DUET_AGENT, so duetctl knows an agent is calling (agents can't start agents).
    run: (name, args, ctx = {}) => executeTool(name, args, { workspace: ctx.workspace, signal: ctx.signal, protect: getProtect() || null, onOutput: ctx.onOutput, agent: ctx.scope === 'agent' ? (ctx.agentName || 'worker') : null }),
  };
}

module.exports = { ps7Hints, setReadGuard, coreProvider, LocalModel, LocalError, TOOL_DEFS, executeTool, isElevated, findOllama, parseTextToolCalls, cleanModelText, webSearch, fetchUrl, htmlToText, parseShow, SAMPLING_KEYS, applyRoleProfile };
