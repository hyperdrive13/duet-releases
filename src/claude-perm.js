// What the command-line models may do on this PC, from Settings → Models → Permissions (claudeAccess). Claude:
//   read  Read and search only: edits, commands and other folders are refused (Claude Code's -p default).
//   edit  Edits files in the workspace, project folder and brain without asking; web search and fetch; no commands.
//   ask   As edit, and anything else (commands, folders outside those) asks you in the chat: Run it / Decline.
//   full  Never asks (bypassPermissions): for jobs you trust.
// "ask" works through Claude Code's --permission-prompt-tool: it calls an MCP tool before each such step. Duet serves
// that tool itself over HTTP on 127.0.0.1, one random key per Claude run, and shows the request in the chat.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MODES = ['read', 'edit', 'ask', 'full'];
const DEFAULT_MODE = 'ask';
const WEB = ['WebSearch', 'WebFetch'];

function modeOf(settings) {
  return MODES.includes(settings?.claudeAccess) ? settings.claudeAccess : DEFAULT_MODE;
}

/** The tool description Claude reads, and the answers it expects back. */
const TOOL = {
  name: 'approve',
  description: 'Ask the Duet user whether Claude may use a tool.',
  inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } }, required: ['tool_name', 'input'] },
};

class PermBridge {
  constructor() {
    this.sessions = new Map(); // key -> onAsk({ tool, input, id }) => Promise<boolean>
    this.server = null;
    this.port = null;
  }

  async start() {
    if (this.port) return this.port;
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, '127.0.0.1', resolve); });
    this.server.unref();
    this.port = this.server.address().port;
    return this.port;
  }

  handle(req, res) {
    const key = /^\/mcp\/([a-f0-9]{32})$/.exec(req.url || '')?.[1];
    const onAsk = key && this.sessions.get(key);
    if (!onAsk) { res.writeHead(404); return res.end(); }
    if (req.method !== 'POST') { res.writeHead(405); return res.end(); }
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 4e6) req.destroy(); });
    req.on('end', async () => {
      let m;
      try { m = JSON.parse(body); } catch { res.writeHead(400); return res.end(); }
      if (m.id === undefined || m.id === null) { res.writeHead(202); return res.end(); } // a notification
      const reply = (result, error) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(error ? { jsonrpc: '2.0', id: m.id, error } : { jsonrpc: '2.0', id: m.id, result }));
      };
      if (m.method === 'initialize') return reply({ protocolVersion: m.params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'duet', version: '1' } });
      if (m.method === 'tools/list') return reply({ tools: [TOOL] });
      if (m.method === 'ping') return reply({});
      if (m.method === 'tools/call' && m.params?.name === TOOL.name) {
        const a = m.params.arguments || {};
        let ok = false;
        try { ok = await onAsk({ tool: String(a.tool_name || ''), input: a.input || {}, id: String(a.tool_use_id || crypto.randomUUID()) }); } catch { ok = false; }
        const answer = ok ? { behavior: 'allow', updatedInput: a.input || {} } : { behavior: 'deny', message: 'The user declined this in Duet.' };
        return reply({ content: [{ type: 'text', text: JSON.stringify(answer) }] });
      }
      return reply(null, { code: -32601, message: `Unknown method ${m.method}` });
    });
  }

  /**
   * The extra `claude` arguments for one run in this mode. For "ask", onAsk is called for each step Claude wants
   * approved; call end() when the run is over.
   */
  async session(mode, onAsk) {
    if (mode === 'full') return { args: ['--permission-mode', 'bypassPermissions'], end() {} };
    if (mode === 'edit') return { args: ['--permission-mode', 'acceptEdits', '--allowedTools', ...WEB], end() {} };
    if (mode !== 'ask' || !onAsk) return { args: [], end() {} };
    const port = await this.start();
    const key = crypto.randomBytes(16).toString('hex');
    this.sessions.set(key, onAsk);
    // A file rather than a JSON string: no quoting trouble when claude is a .cmd run through cmd.exe.
    const file = path.join(os.tmpdir(), `duet-claude-mcp-${key}.json`);
    fs.writeFileSync(file, JSON.stringify({ mcpServers: { duet: { type: 'http', url: `http://127.0.0.1:${port}/mcp/${key}` } } }));
    return {
      args: ['--permission-mode', 'acceptEdits', '--allowedTools', ...WEB, '--mcp-config', file, '--permission-prompt-tool', 'mcp__duet__approve'],
      end: () => { this.sessions.delete(key); fs.rm(file, { force: true }, () => {}); },
    };
  }
}

/** A short line for the chat: what Claude wants to do. */
function describe(tool, input = {}) {
  const what = input.command || input.file_path || input.notebook_path || input.path || input.url || input.query || input.pattern || '';
  // what: shortened for the chat; command: the whole command, which "Always allow" checks (Claude runs all of it).
  return { name: tool, what: String(what || JSON.stringify(input)).slice(0, 400), command: input.command != null ? String(input.command) : null };
}

// One bridge for the whole app; it starts listening the first time a chat runs Claude in "ask".
const bridge = new PermBridge();

// ---------- ChatGPT (Codex) ----------
// Codex can't ask mid-run in `codex exec`, so "ask" works like "edit": its sandbox lets it write in the workspace and
// the extra folders (and run commands confined to them); "full" lifts the sandbox.
function codexArgs(mode, dirs = []) {
  if (mode === 'full') return ['--dangerously-bypass-approvals-and-sandbox'];
  if (mode === 'read') return ['-s', 'read-only'];
  // On Windows the sandbox has to be named, or workspace-write stays read-only. A bare value: Codex reads it as a string.
  const win = process.platform === 'win32' ? ['-c', 'windows.sandbox=unelevated'] : [];
  return ['-s', 'workspace-write', ...win, ...dirs.filter(Boolean).flatMap((d) => ['--add-dir', d])];
}

// ---------- Grok (ACP) ----------
// Grok asks before each step (session/request_permission) and names its kind: read, search, fetch, think, edit,
// delete, move, execute, other. Reading is always fine; edits inside the workspace and extra folders are fine from
// "edit" up; anything else is declined in "edit", asked in the chat in "ask", allowed in "full".
const SAFE_KINDS = new Set(['read', 'search', 'fetch', 'think', 'switch_mode']);
const EDIT_KINDS = new Set(['edit', 'delete', 'move']);
const inside = (p, dirs) => {
  if (!p) return true;
  const full = path.resolve(String(p)).toLowerCase();
  return dirs.some((d) => { const base = path.resolve(d).toLowerCase(); return full === base || full.startsWith(base + path.sep); });
};
/** What Grok's request is about, for the chat: { name, what }. */
function grokRequest(params = {}) {
  const t = params.toolCall || {};
  const raw = t.rawInput || {};
  const where = (t.locations || []).map((l) => l.path).filter(Boolean);
  const command = raw.command ?? raw.cmd;
  return { kind: t.kind || 'other', paths: where, name: t.title || t.kind || 'a tool', what: String(command || where[0] || raw.path || raw.url || raw.query || t.title || '').slice(0, 400), command: command != null ? String(command) : null };
}
/** Decides one Grok request: true, false, or 'ask' (show it in the chat). */
function grokDecision(mode, params, dirs) {
  if (mode === 'full') return true;
  const r = grokRequest(params);
  if (SAFE_KINDS.has(r.kind)) return true;
  if (mode === 'read') return false;
  // An edit names its files; one that names none (or a path only in rawInput) is not known to be inside: ask.
  if (EDIT_KINDS.has(r.kind) && r.paths.length && r.paths.every((p) => p && inside(p, dirs))) return true;
  return mode === 'ask' ? 'ask' : false;
}


// ---------- "Always allow" (per chat) ----------
// A rule covers one kind of request from one model for the rest of a chat: a command by its program ("git", "npm"),
// anything else by its tool ("Write", "read_file"). A command always asks again when it could run a second one
// (& && | ; ` $( ( ) { } < > or a new line), when only a shortened copy is known, or when the program is given by path.
const isCommand = (name) => /^(bash|powershell|run_command)$/i.test(name) || /command|execute|shell|terminal/i.test(name);
function allowRule(req = {}) {
  const name = String(req.name || "");
  if (!name) return null;
  const a = req.args || {};
  if (isCommand(name)) {
    if (a.command == null && String(a.what || "").length >= 400) return null;
    const cmd = String(a.command ?? a.what ?? "").trim();
    if (!cmd || /[;&|`<>(){}\r\n]|\$\(/.test(cmd)) return null;
    const first = cmd.match(/^"([^"]+)"|^(\S+)/);
    const word = String(first?.[1] || first?.[2] || "");
    if (!word || /[\\/:]/.test(word) || word.startsWith(".") || /\.ps1$/i.test(word)) return null;
    const prog = word.replace(/\.(exe|cmd|bat|com)$/i, "").toLowerCase();
    if (!prog) return null;
    return { key: `${req.model || "local"}|${name}|${prog}`, label: prog };
  }
  return { key: `${req.model || "local"}|${name}|`, label: name };
}

module.exports = { allowRule, PermBridge, bridge, modeOf, describe, codexArgs, grokRequest, grokDecision, MODES, DEFAULT_MODE };
