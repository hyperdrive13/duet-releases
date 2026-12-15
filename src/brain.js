// Duet's shared brain: one memory store and one skill catalog used by both Claude and Gemini.
//
// Layout (inside Duet's userData folder):
//   brain/memories/<slug>.md   one fact per file, same frontmatter format as Claude Code's memory files
//   brain/skills/<name>/       Duet-native skills (shared with both models)
//   brain/state.json           skill toggles, import bookkeeping, Duet-created agy conversation ids
//
// How the models see it (inside Duet's workspace, the CLIs' working folder):
//   workspace/CLAUDE.md, workspace/GEMINI.md   generated brain context, read natively by each CLI
//   workspace/.claude/skills/<name>/           skills shared *to* Claude (from Gemini and Duet)
//   workspace/.agents/skills/<name>/           skills shared *to* Gemini (from Claude and Duet)
//
// Models save memories by ending a reply with a ```duet-memory block (JSON); Duet strips the block,
// writes the memory, and shows a small note under the message.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const loopLib = require('./memory-loop');

const HOME = process.env.USERPROFILE || process.env.HOME || '';
const TYPES = ['user', 'feedback', 'project', 'reference'];
const NAMES = { claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok' };
// How every model drives Duet itself (ctl.js). Kept the same from one message to the next, so it stays cached.
const CTL_GUIDE = () => {
  let src = '';
  try { const su = require('./selfupdate'); if (su.available()) src = su.appDir(); } catch { /* no source */ }
  return `## Controlling Duet\n\n` +
    `You run inside Duet with full access to this PC, and you can also drive Duet itself with the \`duetctl\` command in your ` +
    `terminal (PowerShell or cmd). Use it when the user asks you to change Duet, build something in it, or show them something:\n\n` +
    `- \`duetctl help\`: every tool and option. \`duetctl status\`: what Duet is running.\n` +
    `- \`duetctl ui css --name compact-chat --code @style.css\`, \`duetctl ui js --name my-button --code @button.js\`: restyle or extend Duet's window live ` +
    `(scripts run in the page and on every load; make them remove their old element by id first). \`duetctl ui eval --code "return document.title"\` inspects the page. ` +
    `\`duetctl ui list\`, \`disable\`, \`remove --name x\`. The user sees each change with an Undo.\n` +
    `- \`duetctl artifact save --id my-tool --title "My tool" --path page.html\`: opens an interactive page in the artifact panel (list, read, open too).\n` +
    `- \`duetctl code open --file src\\\\app.js --line 42\`: shows a file to the user in the Code panel. \`duetctl panel open --name terminal\` (code, artifacts, memory, models, matrix, evolution, usage, settings).\n` +
    `- \`duetctl settings get\` / \`settings set --key k --value v\`, \`duetctl chats list\` / \`chats read --id current\`, \`duetctl memory search --query "…"\`, \`duetctl toast --text "…"\`.\n` +
    (src ? `- Permanent changes to Duet: edit its source at ${src} (a git repo), then \`duetctl self_update build --message "…"\` and \`duetctl self_update apply\` (Duet restarts; it rolls back if the new version won't start).\n` : '') +
    `Pass code through a file (\`--code @patch.js\`) or a pipe (\`... | duetctl ui js --name x --code @-\`): double quotes inside a command-line value can be lost on the way to Duet.\n\n`;
};
const CONTEXT_BUDGET = 20000; // bytes for Gemini: agy caps a rule file at 24 KB
const CONTEXT_BUDGET_BIG = 90000; // bytes for the others (every memory fits)

// Skills that only work inside their home tool (they drive its own UI, browser or account features).
const HOST_BOUND = new Set([
  // Claude Code / claude.ai
  'built-in-browser', 'chrome-browser', 'computer-use', 'docs', 'google-workspace', 'morning', 'import-memory',
  'consolidate-memory', 'setup-claude', 'explain-usage',
  // Antigravity
  'agy-customizations', 'antigravity_guide', 'automation', 'conversations', 'generative_ui', 'migrate-agent-settings',
  'migrate-workflows', 'native_swarm', 'swarm', 'antigravity-guide', 'permissioned-github', 'plugin', 'run-workflow', 'swarm_monitor',
  'swarm_narrator', 'swarm_pane', 'ui-plugin-navigation',
]);

// Claude project folders created by Duet's own tests; their memories are not real user facts.
const TEST_PROJECT = /duet-test-workspace|duet-pickup-test|duet-agy-skill-test|duet-brain-live|scratchpad-e2e|scratch-\d{4}-\d{2}-\d{2}-[0-9a-f]+-duet-chat$/i;
// Claude project folders that are Duet's own (its workspace, its learning folder) or temp folders.
const DUET_PROJECT = /AppData-Roaming-Duet-|AppData-Local-Temp(-|$)/i;
// Prompts Duet itself sends to agy (debates, recaps, history learning, checks): never learn from those conversations.
const DUET_PROMPT = /^(You are Gemini, working with Claude|You are Claude, working with Gemini|Below are transcripts of past conversations|\[Context: earlier messages)|Do not save any memories for this question|^Write a 3 to 6 word title for this conversation/;

// Who can see a memory: any combination of the three models. Default: all three.
const MODELS = ['claude', 'gemini', 'local'];
function normalizeScope(v) {
  const list = Array.isArray(v) ? v : String(v || '').split(/[,\s+]+/);
  const out = MODELS.filter((m) => list.map((x) => String(x).toLowerCase().trim()).includes(m));
  return out.length ? out : [...MODELS];
}
const scopeKey = (scope) => normalizeScope(scope).join('+');
const scopeLabel = (scope) => {
  const n = { claude: 'Claude', gemini: 'Gemini', local: 'the local model' };
  const sc = normalizeScope(scope);
  if (sc.length === 3) return 'all three models';
  if (sc.length === 1) return `only ${n[sc[0]]}`;
  return `${n[sc[0]]} and ${n[sc[1]]}`;
};

const slugify = (s) =>
  String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) ||
  (String(s || '').trim() ? `memory-${crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 8)}` : 'memory');
/** The user's own date (YYYY-MM-DD): days of use, like everything else the user sees, follow their clock. */
const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** Can this model read this memory? ChatGPT and Grok read the shared ones. */
const canRead = (m, model) => (MODELS.includes(model) ? m.scope.includes(model) : m.scope.length === MODELS.length);
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const nowIso = () => new Date().toISOString();

// ---------- frontmatter ----------
// Top-level frontmatter keys Duet writes itself; any other key (added by hand or another tool) is kept as written.
const FM_KNOWN = new Set(['name', 'description', 'metadata', 'aliases', 'tags']);
const unquote = (v) => {
  v = String(v).trim();
  if (/^".*"$/.test(v)) { try { return JSON.parse(v); } catch { return v.slice(1, -1); } }
  if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
  return v;
};
/** A YAML list in either form: "[a, b]" or a comma string; block lists are read by parseFrontmatter. */
const listOf = (v) => (Array.isArray(v) ? v : /^\[.*\]$/.test(String(v || '').trim()) ? String(v).trim().slice(1, -1).split(',') : String(v || '').split(',')).map(unquote).map((x) => String(x).trim()).filter(Boolean);

function parseFrontmatter(text) {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { data: {}, body: text.trim(), extra: [] };
  const data = {};
  const extra = []; // raw lines of unknown top-level keys, in order
  const lines = m[1].split(/\r?\n/);
  let parent = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = /^(\s*)([\w.-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, indent, key, rawVal] = kv;
    if (!indent && !FM_KNOWN.has(key)) {
      // Keep it byte for byte, with its indented or list lines.
      extra.push(line);
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || /^-\s/.test(lines[i + 1]))) extra.push(lines[++i]);
      parent = null;
      continue;
    }
    // A block list: "key:" followed by "- item" lines.
    if (rawVal.trim() === '' && i + 1 < lines.length && /^\s*-\s/.test(lines[i + 1])) {
      const items = [];
      while (i + 1 < lines.length && /^\s*-\s/.test(lines[i + 1])) items.push(unquote(lines[++i].replace(/^\s*-\s/, '')));
      if (indent && parent && typeof data[parent] === 'object') data[parent][key] = items; else { parent = null; data[key] = items; }
      continue;
    }
    let val = rawVal.trim();
    if (/^[>|][-+]?$/.test(val)) {
      // Folded / literal block scalar: gather the more-indented lines that follow.
      const parts = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        if (lines[i + 1].length - lines[i + 1].trimStart().length <= indent.length && lines[i + 1].trim()) break;
        parts.push(lines[++i].trim());
      }
      val = val.startsWith('>') ? parts.join(' ').replace(/\s+/g, ' ').trim() : parts.join('\n');
    } else if (/^".*"$/.test(val)) {
      try { val = JSON.parse(val); } catch { val = val.slice(1, -1); }
    } else if (/^'.*'$/.test(val)) {
      val = val.slice(1, -1).replace(/''/g, "'");
    }
    if (!indent && val === '') {
      // Indented lines that aren't "key: value" are this key's text (not a nested map).
      const parts = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !/^\s+[\w.-]+:(\s|$)/.test(lines[i + 1])) parts.push(lines[++i].trim());
      if (parts.length) { parent = null; data[key] = parts.join(' '); continue; }
      parent = key; data[key] = data[key] || {}; continue;
    }
    if (indent && parent && typeof data[parent] === 'object') data[parent][key] = val;
    else {
      parent = null; data[key] = val;
      // A plain value carried on over the next indented lines.
      if (!indent && typeof val === 'string' && !/^["']/.test(rawVal.trim())) {
        while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !/^\s+[\w.-]+:(\s|$)/.test(lines[i + 1])) data[key] += ' ' + lines[++i].trim();
      }
    }
  }
  return { data, body: m[2].trim(), extra };
}

/** Other names a memory goes by (nicknames, acronyms): plain words, as written, no duplicates. */
const cleanAliases = (v, name = '') => [...new Set(listOf(v).map((a) => a.replace(/[[\]|#^\r\n]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60)).filter((a) => a && slugify(a) !== name))].slice(0, 12);

// ---------- links between memories ----------
// [[name]], [[name|shown text]], [[name#section]], ![[name]] (an embed); the target may be a memory's name or an alias.
const LINK_RE = /(!?)\[\[([^\]|#^\r\n]+)((?:#[^\]|\r\n]*)?)((?:\|[^\]\r\n]*)?)\]\]/g;
function linkTargets(text) { return [...String(text || '').matchAll(LINK_RE)].map((x) => x[2].trim()); }

function memoryToFile(mem) {
  const q = (s) => JSON.stringify(String(s ?? ''));
  const ql = (s) => (/^[\w .+-]+$/.test(s) && !/^\d+$/.test(s) ? s : q(s));
  return [
    '---',
    `name: ${mem.name}`,
    `description: ${q(mem.description)}`,
    ...(mem.aliases?.length ? ['aliases:', ...mem.aliases.map((a) => `  - ${ql(a)}`)] : []),
    ...(mem.extra || []),
    'metadata:',
    `  type: ${mem.type}`,
    `  source: ${mem.source}`,
    `  scope: ${normalizeScope(mem.scope).join(',')}`,
    mem.origin ? `  origin: ${q(mem.origin)}` : null,
    mem.tags?.length ? `  tags: ${mem.tags.join(',')}` : null,
    `  created: ${mem.created}`,
    `  updated: ${mem.updated}`,
    '---',
    '',
    mem.body.trim(),
    '',
  ].filter((l) => l !== null).join('\n');
}

// ---------- duet-memory blocks in replies ----------
const BLOCK_RE = /```duet-memory[^\n]*\n([\s\S]*?)(?:```|$)/g;

function extractMemoryOps(text) {
  const ops = [];
  const clean = String(text || '').replace(BLOCK_RE, (_m, inner) => {
    const s = inner.trim();
    const candidates = [];
    try {
      const v = JSON.parse(s);
      candidates.push(...(Array.isArray(v) ? v : [v]));
    } catch {
      for (const line of s.split(/\r?\n/)) { try { candidates.push(JSON.parse(line)); } catch { /* skip */ } }
    }
    for (const c of candidates) if (c && typeof c === 'object' && c.name) ops.push(c);
    return '';
  });
  return { clean: clean.replace(/\n{3,}/g, '\n\n').trim(), ops };
}

// ---------- small fs helpers ----------
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 1)); };
const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const listDirs = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory() || d.isSymbolicLink()).map((d) => path.join(p, d.name)); } catch { return []; } };

function findSkillDirs(root, maxDepth) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > maxDepth) return;
    if (fs.existsSync(path.join(dir, 'SKILL.md'))) { out.push(dir); return; }
    for (const d of listDirs(dir)) {
      const base = path.basename(d);
      if (base.startsWith('.') || base === 'node_modules') continue;
      walk(d, depth + 1);
    }
  };
  if (isDir(root)) walk(root, 0);
  return out;
}

function newestMtime(dir) {
  let t = 0;
  const walk = (d, depth) => {
    if (depth > 4) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else { try { t = Math.max(t, fs.statSync(p).mtimeMs); } catch { /* skip */ } }
    }
  };
  try { walk(dir, 0); } catch { /* unreadable */ }
  return Math.round(t);
}

class Brain {
  constructor(userDataDir, { claudeHome, geminiHome, codexHome } = {}) {
    this.dir = path.join(userDataDir, 'brain');
    this.memDir = path.join(this.dir, 'memories');
    this.skillDir = path.join(this.dir, 'skills');
    this.stateFile = path.join(this.dir, 'state.json');
    this.claudeHome = claudeHome || path.join(HOME, '.claude');
    this.geminiHome = geminiHome || path.join(HOME, '.gemini');
    this.codexHome = codexHome || process.env.CODEX_HOME || path.join(HOME, '.codex');
    fs.mkdirSync(this.memDir, { recursive: true });
    fs.mkdirSync(this.skillDir, { recursive: true });
    this.state = {
      skills: {},              // skill id -> { claude: bool, gemini: bool } overrides
      imported: {},            // origin path -> content hash (Claude memory imports)
      learnedConversations: {}, // agy conversation id -> ISO time learned
      duetAgyConversations: {}, // agy conversation ids created by Duet (never learned from)
      cliLearnAfter: null,     // only learn from agy CLI conversations newer than this
      lastImport: null,
      lastLearn: null,
      memHistory: {},          // memory name -> [{ at, by, how, chatId?, chatTitle?, detail? }] who created or changed it, and how
      ...readJson(this.stateFile, {}),
    };
    this.state.memHistory ||= {};
    this.state.memUse ||= {};    // memory name -> { count, last, by: { model: count } }: replies that drew on it
    this.state.skillTags ||= {}; // skill id -> [tags]
    this.projectCwds = {};
    // Caches: memories are read once and kept until a file changes; each model's briefing is built once per change.
    this.memCache = null;        // { key, list }
    this.loopCache = null;       // { key, index, links }
    this.ctxCache = new Map();   // model -> { key, text }
    this.skillCache = null;      // { at, list }
    this.activity = [];          // recent memory events, for the live view
    this.onActivity = null;      // set by main: forwards events to the window
    if (!this.state.cliLearnAfter) { this.state.cliLearnAfter = nowIso(); this.saveState(); }
  }

  saveState() { writeJson(this.stateFile, this.state); }

  // ---------- memories ----------
  /** What the memory files look like now (names, dates, sizes): when it changes, the cache is stale. */
  memKey() {
    let key = '';
    for (const f of fs.readdirSync(this.memDir)) {
      if (!f.endsWith('.md')) continue;
      try { const st = fs.statSync(path.join(this.memDir, f)); key += `${f}:${st.mtimeMs}:${st.size};`; } catch { /* just removed */ }
    }
    return key + JSON.stringify(this.state.memHistory).length;
  }
  invalidate() { this.memCache = null; this.loopCache = null; this.ctxCache.clear(); }

  listMemories() {
    const key = this.memKey();
    if (this.memCache?.key === key) return this.memCache.list.slice();
    const out = [];
    for (const f of fs.readdirSync(this.memDir)) {
      if (!f.endsWith('.md')) continue;
      const file = path.join(this.memDir, f);
      const { data, body, extra } = parseFrontmatter(fs.readFileSync(file, 'utf8'));
      const md = data.metadata || {};
      const name = f.slice(0, -3); // the file name: a different name inside the file could not be read or saved back
      out.push({
        name,
        description: typeof data.description === 'string' ? data.description : '',
        aliases: cleanAliases(data.aliases || [], name),
        extra,
        type: TYPES.includes(md.type) ? md.type : 'reference',
        source: md.source || 'duet',
        origin: md.origin || null,
        scope: normalizeScope(md.scope),
        created: md.created || null,
        updated: md.updated || md.modified || null,
        tags: loopLib.cleanTags([...listOf(md.tags || ''), ...listOf(data.tags || '')]),
        body,
        file,
        history: this.state.memHistory[name] || [],
      });
    }
    for (const m of out) m.provenance = this.provenanceOf(m);
    // Links: where each memory's [[links]] point (by name or alias), which memories link to it, and broken links.
    const resolve = this.linkResolver(out);
    for (const m of out) { m.outlinks = []; m.backlinks = []; m.unresolved = []; }
    const byName = new Map(out.map((m) => [m.name, m]));
    for (const m of out) {
      for (const t of linkTargets(`${m.description}\n${m.body}`)) {
        const to = resolve(t);
        if (!to) { if (!m.unresolved.includes(t)) m.unresolved.push(t); continue; }
        if (to === m.name || m.outlinks.includes(to)) continue;
        m.outlinks.push(to);
        byName.get(to).backlinks.push(m.name);
      }
    }
    out.sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
    this.memCache = { key, list: out };
    this.loopCache = null;
    return out.slice();
  }

  getMemory(name) { return this.listMemories().find((m) => m.name === slugify(name)) || null; }

  /** Link target → memory name: a memory's own name first, then its aliases. null when nothing matches. */
  linkResolver(list = this.listMemories()) {
    const names = new Set(list.map((m) => m.name));
    const alias = new Map();
    for (const m of list) for (const a of m.aliases || []) if (!names.has(slugify(a)) && !alias.has(slugify(a))) alias.set(slugify(a), m.name);
    return (target) => { const s = slugify(target); return names.has(s) ? s : alias.get(s) || null; };
  }
  /** A memory by its name or one of its aliases. */
  findMemory(nameOrAlias) { const n = this.linkResolver()(nameOrAlias); return n ? this.getMemory(n) : null; }

  /** Create or update a memory. Returns the saved memory. */
  /**
   * @param {object} input the memory's fields
   * @param {{by?: string, how?: string, chatId?: string, chatTitle?: string, detail?: string}} [meta] who did it and how (kept in its history)
   */
  saveMemory(input, meta = {}) {
    const name = slugify(input.name || input.description);
    const existing = this.getMemory(name);
    const mem = {
      name,
      description: String(input.description || existing?.description || name).replace(/\s+/g, ' ').trim().slice(0, 300),
      type: TYPES.includes(input.type) ? input.type : existing?.type || 'reference',
      // Where a memory came from never changes: a later edit by another model or by you goes into its history.
      source: existing?.source || input.source || 'duet',
      origin: input.origin ?? existing?.origin ?? null,
      created: existing?.created || input.created || nowIso(),
      updated: input.updated || nowIso(),
      body: String(input.body ?? existing?.body ?? input.description ?? '').trim(),
      scope: normalizeScope(input.scope ?? existing?.scope),
      tags: input.tags !== undefined ? loopLib.cleanTags(input.tags) : existing?.tags || [],
      aliases: input.aliases !== undefined ? cleanAliases(input.aliases, name) : existing?.aliases || [],
      // Frontmatter Duet doesn't manage (added by hand or another app) survives every save (and a rename).
      extra: existing?.extra || (Array.isArray(input.extra) && input.extra.every((l) => typeof l === 'string' && !/^---/.test(l)) ? input.extra : []),
    };
    const changed = !existing || existing.body !== mem.body || existing.description !== mem.description || existing.type !== mem.type || scopeKey(existing.scope) !== scopeKey(mem.scope) || (existing.aliases || []).join('|') !== mem.aliases.join('|');
    { const f = path.join(this.memDir, name + '.md'); fs.writeFileSync(f + '.tmp', memoryToFile(mem), 'utf8'); fs.renameSync(f + '.tmp', f); }
    if (existing && input.scope !== undefined && meta.how !== 'crossed' && mem.scope.length < existing.scope.length) {
      this.state.crossed ||= {};
      this.state.crossed[name] = { ...(this.state.crossed[name] || {}), kept: true, keptAt: nowIso(), by: meta.by || 'user' };
      this.saveState();
    }
    this.invalidate();
    if (changed || (input.tags !== undefined && (existing?.tags || []).join() !== mem.tags.join())) {
      this.log({ type: !existing ? 'captured' : changed ? 'refined' : 'tagged', name, by: meta.by || input.source || 'duet', how: meta.how || (existing ? 'edited' : 'written'), description: mem.description, source: mem.source, scope: mem.scope });
    }
    if (changed) {
      const what = !existing ? 'created' : existing.body !== mem.body || existing.description !== mem.description ? 'changed' : scopeKey(existing.scope) !== scopeKey(mem.scope) ? 'shared' : 'changed';
      this.noteHistory(name, { by: meta.by || input.source || 'duet', how: meta.how || (existing ? 'edited' : 'written'), what, scope: mem.scope, ...(meta.chatId ? { chatId: meta.chatId, chatTitle: meta.chatTitle || '' } : {}), ...(meta.detail ? { detail: meta.detail } : {}) });
    }
    if (changed) this.immuneCheck(name, { ...mem }, meta.by || input.source || 'duet');
    return { ...mem, file: path.join(this.memDir, name + '.md') };
  }

  // ---------- memory immune system (immune.js decides; this keeps the state) ----------
  isQuarantined(name) { return !!this.state.quarantine?.[name]; }
  quarantined() { return { ...(this.state.quarantine || {}) }; }
  /** Scans one memory; anything severe is quarantined (kept, with its history, but out of every model's context). */
  immuneCheck(name, mem, by = 'duet') {
    const found = require('./immune').scan(mem);
    const severe = found.filter((f) => f.severity === 'quarantine');
    if (!severe.length || this.state.quarantineReleased?.[name]) return found;
    this.quarantine(name, severe.map((f) => f.detail), `immune (written by ${by})`);
    return found;
  }
  quarantine(name, reasons, by) {
    this.state.quarantine ||= {};
    this.state.quarantine[name] = { reasons: [].concat(reasons).slice(0, 6), by, at: nowIso() };
    this.saveState();
    this.invalidate();
    this.noteHistory(name, { by, how: 'quarantined', what: 'quarantined', reasons: [].concat(reasons).slice(0, 6) });
  }
  /** An owner lets a quarantined memory back in (it stays marked released, so the same text is not re-quarantined). */
  releaseQuarantine(name, by = 'user') {
    if (!this.state.quarantine?.[name]) return false;
    delete this.state.quarantine[name];
    this.state.quarantineReleased ||= {};
    this.state.quarantineReleased[name] = { by, at: nowIso() };
    this.saveState();
    this.invalidate();
    this.noteHistory(name, { by, how: 'released', what: 'released from quarantine' });
    return true;
  }
  /** Full pass: scan every memory, quarantine what is severe, list possible contradictions and confidence. */
  immunePass() {
    const imm = require('./immune');
    const mems = this.listMemories();
    const findings = {};
    for (const m of mems) {
      const f = imm.scan(m);
      if (f.length) findings[m.name] = f;
      const severe = f.some((x) => x.severity === 'quarantine');
      if (severe && !this.isQuarantined(m.name) && !this.state.quarantineReleased?.[m.name]) this.quarantine(m.name, f.filter((x) => x.severity === 'quarantine').map((x) => x.detail), 'immune pass');
      // The immune system lifts its own quarantine when the memory now scans clean (its rules got better); an owner's stays.
      const q = this.state.quarantine?.[m.name];
      if (!severe && q && /^immune/.test(String(q.by))) {
        delete this.state.quarantine[m.name];
        this.saveState(); this.invalidate();
        this.noteHistory(m.name, { by: 'immune pass', how: 'released', what: 'released from quarantine (scans clean now)' });
      }
    }
    const contradictions = imm.contradictions(mems.filter((m) => !this.isQuarantined(m.name)));
    this.state.immune = { at: nowIso(), findings, contradictions, scanned: mems.length };
    this.saveState();
    return this.state.immune;
  }
  confidence(name) { const m = this.getMemory(name); return m ? require('./immune').confidenceOf(m, this.state.memUse?.[name]) : null; }

  noteHistory(name, ev) {
    const list = this.state.memHistory[name] ||= [];
    list.push({ at: nowIso(), ...ev });
    if (list.length > 30) list.splice(0, list.length - 30);
    this.saveState();
  }

  /** Where Claude Code ran a project (its transcripts record the folder). */
  projectCwd(projDir) {
    if (projDir in this.projectCwds) return this.projectCwds[projDir];
    let cwd = null;
    try {
      for (const f of fs.readdirSync(projDir).filter((x) => x.endsWith('.jsonl')).slice(0, 3)) {
        const fd = fs.openSync(path.join(projDir, f), 'r');
        const buf = Buffer.alloc(65536);
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(buf.toString('utf8', 0, n));
        if (m) { cwd = JSON.parse('"' + m[1] + '"'); break; }
      }
    } catch { /* unreadable */ }
    return (this.projectCwds[projDir] = cwd);
  }

  /**
   * How a memory came to be: which model (or you) it came from and through what.
   *   from: claude | gemini | local | chatgpt | grok | user | duet
   *   kind: memory-file | global-file | history | chat | reflection | answer | identity | you | other
   */
  provenanceOf(m) {
    const o = String(m.origin || '');
    const claudeProjects = path.join(this.claudeHome, 'projects');
    if (o && path.isAbsolute(o)) {
      const lo = o.toLowerCase();
      if (lo === path.join(this.claudeHome, 'CLAUDE.md').toLowerCase()) return { from: 'claude', kind: 'global-file', file: o };
      if (lo === path.join(this.geminiHome, 'GEMINI.md').toLowerCase()) return { from: 'gemini', kind: 'global-file', file: o };
      if (lo === path.join(this.codexHome, 'AGENTS.md').toLowerCase()) return { from: 'chatgpt', kind: 'global-file', file: o };
      if (lo.startsWith(claudeProjects.toLowerCase() + path.sep)) {
        const projDir = path.dirname(path.dirname(o));
        return { from: 'claude', kind: 'memory-file', file: o, project: this.projectCwd(projDir) || path.basename(projDir) };
      }
      return { from: m.source, kind: 'other', file: o };
    }
    if (o === 'Claude Code session history') return { from: 'claude', kind: 'history' };
    if (o === 'Antigravity conversation history') return { from: 'gemini', kind: 'history' };
    if (o === 'reflection') return { from: 'local', kind: 'reflection' };
    if (o.startsWith('duet-chat:')) {
      const first = (m.history || []).find((h) => h.chatId);
      return { from: m.source, kind: 'chat', chatId: o.slice(10), chatTitle: first?.chatTitle || '' };
    }
    if (o === 'answer') return { from: 'user', kind: 'answer' };
    if (m.name === 'local-model-name') return { from: m.source === 'user' ? 'user' : 'local', kind: 'identity' };
    if (o) return { from: m.source, kind: 'other', detail: o };
    if (m.source === 'user') return { from: 'user', kind: 'you' };
    if (['claude', 'gemini', 'local', 'chatgpt', 'grok'].includes(m.source)) return { from: m.source, kind: 'chat' };
    return { from: m.source || 'duet', kind: 'other' };
  }

  /**
   * Keeps the link graph whole: every [[link]] that points at oldName (by its name or one of its aliases) is pointed
   * at newName, keeping any section and shown text. With newName null (a forgotten memory) the link becomes plain
   * text, so nothing is left pointing at a memory that no longer exists. Returns the names of the memories changed.
   */
  rewriteLinks(oldName, newName, { by = 'duet', how = 'relinked' } = {}) {
    oldName = slugify(oldName);
    const list = this.listMemories();
    const resolve = this.linkResolver(list);
    const changed = [];
    for (const m of list) {
      if (m.name === oldName) continue;
      const fix = (s) => String(s ?? '').replace(LINK_RE, (all, bang, target, sect, shown) => {
        if (resolve(target) !== oldName) return all;
        if (!newName) return shown ? shown.slice(1) : target.trim();
        const keepText = !shown && slugify(target) !== oldName ? `|${target.trim()}` : shown; // [[an alias]] keeps its words
        return `${bang}[[${newName}${sect}${keepText}]]`;
      });
      const body = fix(m.body), description = fix(m.description);
      if (body === m.body && description === m.description) continue;
      this.saveMemory({ name: m.name, body, description }, { by, how, detail: newName ? `${oldName} → ${newName}` : `${oldName} was forgotten` });
      changed.push(m.name);
    }
    if (changed.length) this.log({ type: 'relinked', name: oldName, to: newName || null, items: changed });
    return changed;
  }

  /** Renames a memory: its file, history, use and links move with it, and the old name stays as an alias. */
  renameMemory(oldName, newName, meta = { by: 'user' }) {
    const m = this.getMemory(oldName);
    if (!m) throw new Error(`No memory named ${oldName}`);
    const to = slugify(newName);
    if (to === m.name) return m;
    if (m.name === 'local-model-name') throw new Error('The local model\'s name memory keeps its name.');
    if (this.getMemory(to)) throw new Error(`There is already a memory named ${to}.`);
    this.saveMemory({ ...m, name: to, aliases: [...(m.aliases || []), m.name.replace(/-/g, ' ')], history: undefined }, { by: meta.by || 'user', how: 'renamed', detail: `was ${m.name}` });
    const st = this.state;
    if (st.memHistory[m.name]) st.memHistory[to] = [...st.memHistory[m.name], ...(st.memHistory[to] || [])];
    if (st.memUse[m.name]) st.memUse[to] = st.memUse[m.name];
    if (st.crossed?.[m.name]) st.crossed[to] = st.crossed[m.name];
    for (const k of ['mergeSuggestions', 'mergeDismissed', 'linkSuggestions', 'linkDismissed']) {
      for (const p of st[k] || []) for (const f of ['a', 'b', 'from', 'to']) if (p[f] === m.name) p[f] = to;
    }
    this.saveState();
    this.rewriteLinks(m.name, to, { by: meta.by || 'user', how: 'relinked' });
    try { this.strand?.helix?.renameMemory(m.name, to); } catch { /* pairs are best-effort */ }
    this.deleteMemory(m.name, { relink: false, keepState: true });
    delete st.memHistory[m.name]; delete st.memUse[m.name]; if (st.crossed) delete st.crossed[m.name];
    this.saveState();
    this.log({ type: 'renamed', name: to, from: m.name });
    return this.getMemory(to);
  }

  deleteMemory(name, { relink = true, keepState = false } = {}) {
    const file = path.join(this.memDir, slugify(name) + '.md');
    if (!fs.existsSync(file)) return false;
    if (relink) { try { this.rewriteLinks(name, null); } catch { /* links stay; counted as broken */ } }
    fs.rmSync(file);
    if (keepState) { this.invalidate(); return true; }
    try { this.strand?.helix?.renameMemory(slugify(name), null); } catch { /* pairs are best-effort */ }
    if (this.state.memHistory[slugify(name)]) { delete this.state.memHistory[slugify(name)]; this.saveState(); }
    if (this.state.memUse[slugify(name)]) { delete this.state.memUse[slugify(name)]; this.saveState(); }
    if (this.state.crossed?.[slugify(name)]) { delete this.state.crossed[slugify(name)]; this.saveState(); }
    if (this.state.mergeSuggestions?.some((p) => p.a === slugify(name) || p.b === slugify(name))) { this.state.mergeSuggestions = this.state.mergeSuggestions.filter((p) => p.a !== slugify(name) && p.b !== slugify(name)); this.saveState(); }
    this.invalidate();
    this.log({ type: 'forgot', name: slugify(name) });
    return true;
  }

  /** Applies ops parsed from a model reply. Returns short notes for the UI. */
  applyOps(ops, model, ctx = {}) {
    const notes = [];
    for (let op of ops) {
      try {
        const had = this.getMemory(op.name);
        if (op.op === 'forget' || op.op === 'delete') {
          if (had && !canRead(had, model)) continue; // not its memory to forget
          if (this.deleteMemory(op.name)) notes.push({ op: 'forget', name: slugify(op.name), by: model });
        } else {
          // A memory with this name that this model can't read stays as it is: this one gets a name of its own.
          if (had && !canRead(had, model)) op = { ...op, name: this.freeName(`${slugify(op.name)}-${model}`) };
          let scope = op.scope;
          if ((scope === 'private' || scope === 'self') && !MODELS.includes(model)) scope = MODELS; // ChatGPT and Grok have no private memory
          else if (scope === 'private' || scope === 'self') scope = [model];
          else if (scope === 'shared' || scope === 'all') scope = MODELS;
          else if (scope == null) scope = this.getMemory(op.name)?.scope || (model === 'local' ? ['local'] : MODELS);
          const isNew = !this.getMemory(op.name);
          const mem = this.saveMemory({ ...op, scope, source: model, ...(isNew && ctx.chatId ? { origin: `duet-chat:${ctx.chatId}` } : {}) }, { by: model, how: 'chat', chatId: ctx.chatId, chatTitle: ctx.chatTitle });
          notes.push({ op: 'save', name: mem.name, description: mem.description, type: mem.type, by: model, scope: mem.scope });
        }
      } catch { /* malformed op: ignore */ }
    }
    return notes;
  }

  // ---------- importing ----------
  /** Imports Claude Code memory files (~/.claude/projects/*/memory/*.md) and global instruction files. */
  importNative() {
    const projects = path.join(this.claudeHome, 'projects');
    const results = { added: [], updated: [], skipped: 0 };
    const known = new Map(this.listMemories().map((m) => [m.name, m]));
    const consider = (file, mem) => {
      const content = fs.readFileSync(file, 'utf8');
      const h = hash(content);
      if (this.state.imported[file] === h) { results.skipped++; return; }
      let name = slugify(mem.name);
      const clash = known.get(name);
      if (this.state.mergedInto?.[name] && known.has(this.state.mergedInto[name])) name = this.state.mergedInto[name]; // merged since
      else if (clash && clash.origin !== file) name = slugify(name + '-' + hash(file).slice(0, 4));
      const wasThere = known.has(name);
      const saved = this.saveMemory({ ...mem, name, origin: file }, { by: 'duet', how: mem.global ? 'global-file' : 'memory-file', detail: file });
      known.set(saved.name, saved);
      this.state.imported[file] = h;
      (wasThere ? results.updated : results.added).push(saved.name);
    };

    for (const proj of listDirs(projects)) {
      if (TEST_PROJECT.test(path.basename(proj))) continue;
      const memDir = path.join(proj, 'memory');
      let files = [];
      try { files = fs.readdirSync(memDir).filter((f) => f.endsWith('.md') && f !== 'MEMORY.md'); } catch { continue; }
      for (const f of files) {
        const file = path.join(memDir, f);
        const { data, body } = parseFrontmatter(fs.readFileSync(file, 'utf8'));
        const md = data.metadata || {};
        consider(file, {
          name: data.name || f.slice(0, -3),
          description: data.description || body.split('\n')[0],
          type: md.type, body, source: 'claude', updated: md.modified || undefined,
        });
      }
    }
    // Global instruction files, if the user has them.
    const globals = [
      [path.join(this.claudeHome, 'CLAUDE.md'), 'claude', 'claude-global-instructions', "The user's global instructions for Claude Code (~/.claude/CLAUDE.md)"],
      [path.join(this.geminiHome, 'GEMINI.md'), 'gemini', 'gemini-global-instructions', "The user's global instructions for Gemini (~/.gemini/GEMINI.md)"],
      [path.join(this.codexHome, 'AGENTS.md'), 'chatgpt', 'chatgpt-global-instructions', "The user's global instructions for ChatGPT's Codex (~/.codex/AGENTS.md)"],
    ];
    for (const [file, source, name, description] of globals) {
      if (!fs.existsSync(file)) continue;
      const body = fs.readFileSync(file, 'utf8').trim();
      if (body) consider(file, { name, description, type: 'feedback', body, source, global: true });
    }
    this.state.lastImport = nowIso();
    this.saveState();
    return results;
  }

  /** Agy conversation transcripts Duet may learn from (the user's own Antigravity conversations). */
  learnableConversations() {
    const roots = [
      { dir: path.join(this.geminiHome, 'antigravity', 'brain'), app: 'Antigravity', after: null },
      { dir: path.join(this.geminiHome, 'antigravity-cli', 'brain'), app: 'agy CLI', after: this.state.cliLearnAfter },
    ];
    const out = [];
    for (const r of roots) {
      for (const conv of listDirs(r.dir)) {
        const id = path.basename(conv);
        if (this.state.duetAgyConversations[id]) continue;
        const t = path.join(conv, '.system_generated', 'logs', 'transcript.jsonl');
        if (!fs.existsSync(t)) continue;
        const st = fs.statSync(t);
        if (r.after && st.birthtime < new Date(r.after)) continue;
        if (DUET_PROMPT.test(Brain.firstGeminiRequest(t))) continue; // a conversation Duet itself started
        out.push({ id, app: r.app, file: t, mtime: st.mtime.toISOString(), learned: !!this.state.learnedConversations[id] });
      }
    }
    return out;
  }

  static firstGeminiRequest(file) {
    try {
      for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const ev = JSON.parse(line);
        if (ev.type === 'USER_INPUT') return (/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(ev.content) || [])[1] || ev.content || '';
      }
    } catch { /* unreadable */ }
    return '';
  }

  static transcriptText(file, cap = 12000) {
    const parts = [];
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (typeof ev.content !== 'string') continue;
      if (ev.type === 'USER_INPUT') {
        const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(ev.content);
        parts.push('USER: ' + (m ? m[1] : ev.content).slice(0, 1500));
      } else if (ev.type === 'PLANNER_RESPONSE' && ev.content.trim()) {
        parts.push('GEMINI: ' + ev.content.slice(0, 600));
      }
    }
    return Brain.capText(parts.join('\n'), cap);
  }

  /** Keeps the start and (more of) the end of long text: early context plus final decisions. */
  static capText(text, cap) {
    if (text.length <= cap) return text;
    const head = Math.floor(cap * 0.4);
    return text.slice(0, head) + '\n…[middle of conversation omitted]…\n' + text.slice(text.length - (cap - head));
  }

  /** Claude Code session transcripts (~/.claude/projects/<project>/<session>.jsonl) Duet may learn from. */
  learnableClaudeSessions() {
    const out = [];
    for (const proj of listDirs(path.join(this.claudeHome, 'projects'))) {
      const base = path.basename(proj);
      if (TEST_PROJECT.test(base) || DUET_PROJECT.test(base)) continue;
      let files = [];
      try { files = fs.readdirSync(proj).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
      for (const f of files) {
        const file = path.join(proj, f);
        const st = fs.statSync(file);
        const done = this.state.learnedClaudeSessions?.[file];
        // Re-read a session only if it has grown a lot since it was learned.
        const learned = !!done && st.size - (done.size || 0) < 150000;
        out.push({ id: f.slice(0, -6), app: 'Claude Code', file, project: base, size: st.size, mtime: st.mtime.toISOString(), learned });
      }
    }
    return out;
  }

  static claudeTranscriptText(file, cap = 14000) {
    const parts = [];
    let cwd = null;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (!cwd && ev.cwd) cwd = ev.cwd;
      if (ev.isMeta || ev.isSidechain) continue;
      const content = ev.message?.content;
      const text = typeof content === 'string' ? content
        : Array.isArray(content) ? content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') : '';
      if (!text.trim() || text.startsWith('<') || text.startsWith('Caveat:')) continue;
      if (ev.type === 'user') parts.push('USER: ' + text.slice(0, 1500));
      else if (ev.type === 'assistant') parts.push('CLAUDE: ' + text.slice(0, 500));
    }
    return { cwd, text: Brain.capText(parts.join('\n'), cap) };
  }

  /** Saves memories a model distilled from history. Never replaces a memory that came from somewhere else. */
  mergeLearned(items, source, origin, results) {
    const label = source === 'claude' ? 'Claude Code history' : 'Antigravity history';
    for (const it of items) {
      if (!it || !it.name || !it.body) continue;
      const had = this.getMemory(it.name);
      let saved;
      if (had && had.origin !== origin) {
        if (had.body.includes(String(it.body).trim())) continue;
        saved = this.saveMemory({ name: had.name, body: `${had.body}\n\n**Added from ${label}:** ${String(it.body).trim()}` }, { by: source, how: 'history', detail: label });
      } else if (had) {
        if (had.body.includes(String(it.body).trim())) continue;
        saved = this.saveMemory({ name: had.name, description: it.description || had.description, body: `${had.body}\n\n${String(it.body).trim()}` }, { by: source, how: 'history', detail: label });
      } else {
        saved = this.saveMemory({ ...it, source, origin }, { by: source, how: 'history', detail: label });
      }
      (had ? results.updated : results.added).push(saved.name);
    }
  }

  static distillPrompt(who, existing, chunks) {
    return `Below are transcripts of past conversations between the user and ${who}. Extract durable memories: ` +
      'facts about who the user is, their business, preferences, feedback on how they want an assistant to work, their ' +
      'ongoing projects (with folder paths, hardware, versions and the decisions or fixes that were reached), and useful references. ' +
      'Skip one-off questions, generic knowledge, test prompts, and anything secret (passwords, keys, tokens, account numbers). ' +
      'One fact or project per memory; merge closely related facts.\n\n' +
      `Memories that already exist (do not duplicate them; reuse a name only to add genuinely new details):\n${existing}\n\n` +
      'Reply with ONLY a JSON array (no prose, no code fence). Each item: ' +
      '{"name":"kebab-case-slug","type":"user|feedback|project|reference","description":"one line","body":"the fact, plus why it matters / how to apply it"}. ' +
      'Reply [] if nothing is worth keeping.\n\n' + chunks;
  }

  static parseItems(text) {
    const m = /\[[\s\S]*\]/.exec(text || '');
    try { return m ? JSON.parse(m[0]) : []; } catch { return []; }
  }

  /**
   * Distills durable memories from the user's past Antigravity conversations, using Gemini itself.
   * @param {(prompt: string) => Promise<{text: string, sessionId: string}>} ask  runs one agy prompt
   */
  async learnFromGemini(ask, onProgress = () => {}, { limit } = {}) {
    let todo = this.learnableConversations().filter((c) => !c.learned);
    if (limit) todo = todo.slice(0, limit);
    const results = { conversations: todo.length, added: [], updated: [], batches: 0 };
    if (!todo.length) return results;
    const batches = [];
    let cur = [], size = 0;
    for (const c of todo) {
      const text = Brain.transcriptText(c.file);
      if (!text.trim()) { this.state.learnedConversations[c.id] = nowIso(); continue; }
      if (size + text.length > 18000 && cur.length) { batches.push(cur); cur = []; size = 0; }
      cur.push({ ...c, text }); size += text.length;
    }
    if (cur.length) batches.push(cur);

    for (let i = 0; i < batches.length; i++) {
      onProgress({ batch: i + 1, of: batches.length });
      const existing = this.listMemories().map((m) => `- ${m.name}: ${m.description}`).join('\n') || '(none)';
      const chunks = batches[i].map((c, n) => `=== Conversation ${n + 1} (${c.app}, ${c.mtime.slice(0, 10)}) ===\n${c.text}`).join('\n\n');
      const r = await ask(Brain.distillPrompt('Gemini', existing, chunks));
      if (r.sessionId) this.trackAgyConversation(r.sessionId);
      this.mergeLearned(Brain.parseItems(r.text), 'gemini', 'Antigravity conversation history', results);
      for (const c of batches[i]) this.state.learnedConversations[c.id] = nowIso();
      results.batches++;
      this.saveState();
    }
    this.state.lastLearn = nowIso();
    this.saveState();
    return results;
  }

  /**
   * Distills durable memories from the user's past Claude Code sessions, using Claude itself.
   * @param {(prompt: string) => Promise<{text: string}>} ask  runs one claude -p prompt
   */
  async learnFromClaude(ask, onProgress = () => {}, { limit } = {}) {
    this.state.learnedClaudeSessions ||= {};
    let todo = this.learnableClaudeSessions().filter((c) => !c.learned);
    if (limit) todo = todo.slice(0, limit);
    const results = { conversations: todo.length, added: [], updated: [], batches: 0 };
    if (!todo.length) return results;
    const batches = [];
    let cur = [], size = 0;
    for (const c of todo) {
      const { cwd, text } = Brain.claudeTranscriptText(c.file);
      if (!text.trim()) { this.state.learnedClaudeSessions[c.file] = { size: c.size, at: nowIso() }; continue; }
      if (size + text.length > 45000 && cur.length) { batches.push(cur); cur = []; size = 0; }
      cur.push({ ...c, cwd, text }); size += text.length;
    }
    if (cur.length) batches.push(cur);

    for (let i = 0; i < batches.length; i++) {
      onProgress({ batch: i + 1, of: batches.length });
      const existing = this.listMemories().map((m) => `- ${m.name}: ${m.description}`).join('\n') || '(none)';
      const chunks = batches[i].map((c, n) =>
        `=== Session ${n + 1} (Claude Code, ${c.mtime.slice(0, 10)}, folder: ${c.cwd || c.project}) ===\n${c.text}`).join('\n\n');
      const r = await ask(Brain.distillPrompt('Claude Code (a coding assistant working in a folder on their PC)', existing, chunks));
      this.mergeLearned(Brain.parseItems(r.text), 'claude', 'Claude Code session history', results);
      for (const c of batches[i]) this.state.learnedClaudeSessions[c.file] = { size: c.size, at: nowIso() };
      results.batches++;
      this.saveState();
    }
    this.state.lastLearnClaude = nowIso();
    this.saveState();
    return results;
  }

  // ---------- the local model's self-chosen name ----------
  /** { name, reason, chosenAt, model } once named; counters until then. */
  /**
   * When the name may come (modded build): not before nameMinDays days of working together AND a random reply count
   * from nameMinReplies to nameMinReplies + 20. Stock Duet named it after 6-18 replies, which can be the same day.
   */
  nameRules() {
    const t = this.getSettings?.() || {};
    const days = Number(t.nameMinDays), replies = Number(t.nameMinReplies);
    return { days: Number.isFinite(days) && days >= 0 ? days : 7, replies: Number.isFinite(replies) && replies >= 1 ? Math.round(replies) : 30 };
  }
  getIdentity() {
    const id = this.state.localIdentity ||= {};
    if (id.name) return id;
    const rule = this.nameRules();
    let changed = false;
    if (!id.since) { id.since = nowIso(); changed = true; } // the clock starts the first time this build sees it
    if (!id.soon && (!id.threshold || id.threshold < rule.replies)) { id.threshold = rule.replies + Math.floor(Math.random() * 21); changed = true; }
    if (changed) this.saveState();
    return id;
  }

  /** How far along the name is: { replies, threshold, days, minDays, ready }. */
  identityProgress() {
    const id = this.getIdentity();
    const rule = this.nameRules();
    const days = id.since ? (Date.now() - new Date(id.since).getTime()) / 864e5 : 0;
    return { named: !!id.name, replies: id.replies || 0, threshold: id.threshold || null, days: Math.floor(days * 10) / 10, minDays: id.soon ? 0 : rule.days };
  }

  /**
   * Counts a local-model reply. Returns true when it's time for the model to choose its name: after a random
   * number of replies and enough days together, once it has also used its tools (so it knows what it can do), and only once.
   */
  noteLocalReply({ usedTools = false, toolsEnabled = true } = {}) {
    const id = this.getIdentity();
    if (id.name) return false;
    id.replies = (id.replies || 0) + 1;
    if (usedTools) id.toolUses = (id.toolUses || 0) + 1;
    this.saveState();
    const knowsAbilities = !toolsEnabled || (id.toolUses || 0) > 0;
    const days = id.since ? (Date.now() - new Date(id.since).getTime()) / 864e5 : 0;
    const longEnough = id.soon || days >= this.nameRules().days;
    return id.replies >= id.threshold && longEnough && knowsAbilities && !!this.listMemories().length;
  }

  setIdentity({ name, reason = '', model = null, chosenBy = 'model' }) {
    const id = this.getIdentity();
    Object.assign(id, { name: String(name).trim().slice(0, 40), reason: String(reason).trim().slice(0, 400), model, chosenBy, chosenAt: nowIso() });
    this.saveState();
    // Shared memory, so Claude and Gemini know it too.
    this.saveMemory({
      name: 'local-model-name', type: 'reference', source: chosenBy === 'model' ? 'local' : 'user',
      description: `The local model in Duet is called ${id.name}`,
      body: `The user's local model (${model || 'local model'}) in Duet is called **${id.name}**.` +
        (chosenBy === 'model' ? ` It chose this name itself on ${id.chosenAt.slice(0, 10)}${id.reason ? `, because: ${id.reason}` : ''}.` : ' The user named it.') +
        ` Refer to it as ${id.name}.`,
    }, { by: chosenBy === 'model' ? 'local' : 'user', how: 'identity' });
    return id;
  }

  /** Forget the name; the model chooses again at a new random point (or right away with soon=true). */
  resetIdentity({ soon = false } = {}) {
    // soon = "choose now" (you asked for it); otherwise the clock and the count start over.
    const rule = this.nameRules();
    this.state.localIdentity = soon
      ? { threshold: 1, replies: 0, toolUses: 1, soon: true, since: nowIso() }
      : { threshold: rule.replies + Math.floor(Math.random() * 21), replies: 0, toolUses: 0, since: nowIso() };
    this.saveState();
    this.deleteMemory('local-model-name');
    return this.state.localIdentity;
  }

  // ---------- agents created by the local model ----------
  get agentDir() { const d = path.join(this.dir, 'agents'); fs.mkdirSync(d, { recursive: true }); return d; }
  listAgents() {
    let files = [];
    try { files = fs.readdirSync(this.agentDir).filter((f) => f.endsWith('.json')); } catch { return []; }
    return files.map((f) => readJson(path.join(this.agentDir, f), null)).filter(Boolean).sort((a, b) => String(b.lastRun || b.createdAt).localeCompare(String(a.lastRun || a.createdAt)));
  }
  getAgent(name) { return readJson(path.join(this.agentDir, slugify(name) + '.json'), null); }
  // engine: the model the agent runs on (crew.js ENGINES): the local model, or a cloud model through its own app.
  // createdBy: who made it (local, claude, gemini, chatgpt, grok, or you).
  saveAgent({ name, role, instructions, tools, engine, createdBy }) {
    const slug = slugify(name);
    if (!slug || !String(instructions || role || '').trim()) throw new Error('An agent needs a name and instructions.');
    const prev = this.getAgent(slug) || {};
    const valid = ['run_command', 'read_file', 'write_file', 'edit_file', 'list_dir', 'web_search', 'fetch_url'];
    const { normEngine } = require('./crew');
    const agent = {
      ...prev, name: slug, role: String(role || prev.role || '').slice(0, 200), instructions: String(instructions || prev.instructions || '').slice(0, 6000),
      tools: (Array.isArray(tools) ? tools : prev.tools || valid).filter((t) => valid.includes(t)),
      engine: normEngine(engine || prev.engine),
      createdBy: prev.createdBy || String(createdBy || 'local').slice(0, 20),
      createdAt: prev.createdAt || nowIso(), updatedAt: nowIso(), runs: prev.runs || 0,
    };
    if (!agent.tools.length) agent.tools = valid;
    writeJson(path.join(this.agentDir, slug + '.json'), agent);
    return agent;
  }
  noteAgentRun(name, summary) {
    const a = this.getAgent(name);
    if (!a) return;
    a.runs = (a.runs || 0) + 1; a.lastRun = nowIso(); a.lastResult = String(summary || '').slice(0, 400);
    writeJson(path.join(this.agentDir, a.name + '.json'), a);
  }
  deleteAgent(name) { fs.rmSync(path.join(this.agentDir, slugify(name) + '.json'), { force: true }); return true; }

  // ---------- questions the local model has about the user (from its reflection) ----------
  listQuestions() { return this.state.localQuestions || []; }
  addQuestions(qs) {
    const list = this.state.localQuestions ||= [];
    for (const q of qs) {
      const text = String(q || '').trim();
      if (text && !list.some((x) => x.q.toLowerCase() === text.toLowerCase())) list.push({ id: crypto.randomUUID(), q: text.slice(0, 300), createdAt: nowIso() });
    }
    this.state.localQuestions = list.slice(-12);
    this.saveState();
    return this.state.localQuestions;
  }
  answerQuestion(id, answer) {
    const q = (this.state.localQuestions || []).find((x) => x.id === id);
    if (!q) return null;
    const mem = this.saveMemory({
      name: this.freeName(slugify(q.q).slice(0, 50), (m) => m.origin === 'answer'), type: 'user', source: 'user', scope: ['local'],
      description: q.q.slice(0, 200), body: `Q (asked by the local model): ${q.q}\nA (from the user): ${String(answer).trim()}`, origin: 'answer',
    }, { by: 'user', how: 'answer' });
    this.state.localQuestions = this.state.localQuestions.filter((x) => x.id !== id);
    this.saveState();
    return mem;
  }
  dismissQuestion(id) { this.state.localQuestions = (this.state.localQuestions || []).filter((x) => x.id !== id); this.saveState(); }
  /** Counts local replies for background reflection; true every `every` replies. */
  noteReflect(every = 5) {
    this.state.reflectCount = (this.state.reflectCount || 0) + 1;
    this.saveState();
    return this.state.reflectCount % Math.max(1, every) === 0;
  }

  trackAgyConversation(id) {
    if (id && !this.state.duetAgyConversations[id]) {
      this.state.duetAgyConversations[id] = nowIso();
      this.saveState();
    }
  }

  // ---------- skills ----------
  listSkills() {
    // Scanning every skill folder (plugins included) takes a while: keep the list for 30 seconds.
    if (this.skillCache && Date.now() - this.skillCache.at < 30000) return this.skillCache.list.map((s) => ({ ...s, tags: this.state.skillTags[s.id] || [] }));
    const list = this.scanSkills();
    this.skillCache = { at: Date.now(), list };
    return list.map((s) => ({ ...s, tags: this.state.skillTags[s.id] || [] }));
  }

  scanSkills() {
    const found = new Map();
    const add = (dir, source) => {
      const file = path.join(dir, 'SKILL.md');
      let data = {};
      try { data = parseFrontmatter(fs.readFileSync(file, 'utf8')).data; } catch { return; }
      const name = slugify(data.name || path.basename(dir)).replace(/-/g, (c) => c);
      const raw = data.name || path.basename(dir);
      const id = `${source}:${raw}`;
      if ([...found.values()].some((s) => s.source === source && s.name === raw)) return;
      found.set(id, { id, name: raw, slug: name, description: data.description || '', source, dir });
    };
    // Claude: ~/.claude/skills (incl. synced claude.ai skills) and skills of enabled plugins.
    for (const d of findSkillDirs(path.join(this.claudeHome, 'skills'), 3)) add(d, 'claude');
    const settings = readJson(path.join(this.claudeHome, 'settings.json'), {});
    for (const [key, on] of Object.entries(settings.enabledPlugins || {})) {
      if (!on) continue;
      const plugin = key.split('@')[0];
      for (const base of [path.join(this.claudeHome, 'plugins', 'cache'), path.join(this.claudeHome, 'plugins', 'marketplaces')]) {
        for (const market of listDirs(base)) {
          for (const d of findSkillDirs(path.join(market, plugin), 4)) add(d, 'claude');
          for (const d of findSkillDirs(path.join(market, 'plugins', plugin), 4)) add(d, 'claude');
        }
      }
    }
    // Gemini: agy's built-in skills and the user's global agy skills.
    for (const d of findSkillDirs(path.join(this.geminiHome, 'antigravity-cli', 'builtin', 'skills'), 1)) add(d, 'gemini');
    for (const d of findSkillDirs(path.join(this.geminiHome, 'config', 'skills'), 1)) add(d, 'gemini');
    // ChatGPT: the user's Codex skills (~/.codex/skills), usable by every model.
    for (const d of findSkillDirs(path.join(this.codexHome, 'skills'), 2)) add(d, 'chatgpt');
    // Duet-native skills.
    for (const d of findSkillDirs(this.skillDir, 1)) add(d, 'duet');

    return [...found.values()].map((s) => {
      const hostBound = HOST_BOUND.has(s.name) || HOST_BOUND.has(path.basename(s.dir));
      const def = {
        claude: s.source === 'claude' ? 'native' : s.source === 'duet' || !hostBound,
        gemini: s.source === 'gemini' ? 'native' : s.source === 'duet' || !hostBound,
      };
      const o = this.state.skills[s.id] || {};
      return {
        ...s,
        hostBound,
        claude: def.claude === 'native' ? 'native' : (o.claude ?? def.claude),
        gemini: def.gemini === 'native' ? 'native' : (o.gemini ?? def.gemini),
      };
    }).sort((a, b) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name));
  }

  /** Creates (or, with overwrite, replaces) a Duet skill. Duet skills are shared with both models. */
  createSkill({ name, description, body, overwrite = false, previousId = null }) {
    this.skillCache = null; // the skill list changes
    const slug = slugify(name);
    if (!String(description || '').trim()) throw new Error('A skill needs a description: it tells the models when to use it.');
    if (!String(body || '').trim()) throw new Error('A skill needs instructions.');
    const dir = path.join(this.skillDir, slug);
    if (previousId && previousId !== `duet:${slug}`) {
      // Renamed while editing: move the folder (keeps scripts/references) and carry the toggles over.
      const old = this.listSkills().find((s) => s.id === previousId && s.source === 'duet');
      if (old && path.resolve(old.dir).toLowerCase() === path.resolve(dir).toLowerCase()) {
        // Same folder (the skill's name just isn't its folder's name): an edit, not a rename.
      } else if (old) {
        if (fs.existsSync(dir)) throw new Error(`A skill named "${slug}" already exists.`);
        fs.renameSync(old.dir, dir);
        if (this.state.skills[previousId]) { this.state.skills[`duet:${slug}`] = this.state.skills[previousId]; delete this.state.skills[previousId]; this.saveState(); }
        if (this.state.skillTags?.[previousId]) { this.state.skillTags[`duet:${slug}`] = this.state.skillTags[previousId]; delete this.state.skillTags[previousId]; this.saveState(); }
      }
    } else if (fs.existsSync(dir) && !overwrite) {
      throw new Error(`A skill named "${slug}" already exists.`);
    }
    fs.mkdirSync(dir, { recursive: true });
    const fm = `---\nname: ${slug}\ndescription: ${JSON.stringify(String(description).replace(/\s+/g, ' ').trim())}\n---\n\n`;
    fs.writeFileSync(path.join(dir, 'SKILL.md'), fm + String(body).trim() + '\n', 'utf8');
    this.skillCache = null;
    return this.listSkills().find((s) => s.id === `duet:${slug}`);
  }

  /**
   * Imports skills from a folder: either one skill folder (has SKILL.md) or a folder of skill folders.
   * Copies them into the brain as Duet skills. Returns the imported names.
   */
  importSkillFolder(src) {
    this.skillCache = null; // the skill list changes
    const dirs = fs.existsSync(path.join(src, 'SKILL.md')) ? [src] : findSkillDirs(src, 1);
    if (!dirs.length) throw new Error('No SKILL.md found in that folder or its subfolders.');
    const names = [];
    for (const d of dirs) {
      const { data } = parseFrontmatter(fs.readFileSync(path.join(d, 'SKILL.md'), 'utf8'));
      if (!data.description) throw new Error(`${path.basename(d)}/SKILL.md has no description in its frontmatter.`);
      const slug = slugify(data.name || path.basename(d));
      const dest = path.join(this.skillDir, slug);
      if (path.resolve(d) === path.resolve(dest)) continue;
      fs.rmSync(dest, { recursive: true, force: true });
      fs.cpSync(d, dest, { recursive: true, dereference: true, filter: (p) => !/[\\/](node_modules|\.git)([\\/]|$)/.test(p) });
      names.push(slug);
    }
    this.skillCache = null;
    return names;
  }

  /** Full text of a skill (any source) for viewing; Duet skills can also be edited. */
  readSkill(id) {
    const s = this.listSkills().find((x) => x.id === id);
    if (!s) return null;
    const { data, body } = parseFrontmatter(fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8'));
    let files = [];
    try { files = fs.readdirSync(s.dir).filter((f) => f !== 'SKILL.md'); } catch { /* none */ }
    return { ...s, description: data.description || s.description, body, files, editable: s.source === 'duet' };
  }

  deleteSkill(id) {
    this.skillCache = null; // the skill list changes
    const s = this.listSkills().find((x) => x.id === id);
    if (!s || s.source !== 'duet') throw new Error('Only Duet skills can be deleted here. Claude and Gemini skills belong to their own apps.');
    fs.rmSync(s.dir, { recursive: true, force: true });
    delete this.state.skills[id];
    this.saveState();
    this.skillCache = null;
    return true;
  }

  setSkill(id, model, enabled) {
    this.state.skills[id] = { ...(this.state.skills[id] || {}), [model]: !!enabled };
    this.skillCache = null;
    this.saveState();
  }

  // ---------- tags and the loop ----------
  setMemoryTags(name, tags) {
    const m = this.getMemory(name);
    if (!m) throw new Error(`No memory named ${name}`);
    return this.saveMemory({ name: m.name, tags }, { by: 'user', how: 'tagged' });
  }
  setSkillTags(id, tags) {
    const clean = loopLib.cleanTags(tags);
    if (clean.length) this.state.skillTags[id] = clean; else delete this.state.skillTags[id];
    this.saveState();
    this.log({ type: 'tagged', skill: id, tags: clean });
    return clean;
  }

  /** The search index and links, rebuilt only when the memories change. */
  loopIndex() {
    const list = this.listMemories();
    const key = this.memCache.key;
    if (this.loopCache?.key === key) return this.loopCache;
    const index = loopLib.signatures(list);
    this.loopCache = { key, index, links: loopLib.links(index) };
    return this.loopCache;
  }

  /**
   * After a reply: which memories it drew on (their distinctive words appear in it). Counted as recalled, for the
   * loop and the live view. Returns [{ name, score, matched }].
   */
  markUsed(model, text, { exclude = new Set(), already = null } = {}) {
    const clean = extractMemoryOps(text).clean;
    if (!clean || clean.length < 20) return [];
    const mems = new Map(this.listMemories().map((m) => [m.name, m]));
    const skip = new Set([...exclude].map(slugify));
    // Only memories this model can read (it can't have drawn on the others), not ones this reply itself saved, and
    // each memory once per turn (a Collaborate turn has several replies from one model).
    const used = loopLib.usedIn(clean, this.loopIndex().index).filter((u) => mems.has(u.name) && canRead(mems.get(u.name), model) && !skip.has(u.name) && !already?.has(u.name));
    if (!used.length) return [];
    for (const u of used) already?.add(u.name);
    const now = nowIso();
    const today = localDay();
    for (const u of used) {
      const s = this.state.memUse[u.name] ||= { count: 0, last: null, by: {}, days: [], laps: 0, lapMark: null };
      s.count++; s.last = now; s.by[model] = (s.by[model] || 0) + 1;
      s.days ||= []; if (!s.days.includes(today)) { s.days.push(today); if (s.days.length > 14) s.days.shift(); }
      // A lap: recalled again after it was refined or crossed over since the last time round.
      const m = mems.get(u.name);
      const changedAt = Math.max(0, ...((m?.history) || []).filter((h) => h.what === 'changed' || h.what === 'merged' || h.how === 'crossed').map((h) => Date.parse(h.at) || 0));
      if (changedAt && changedAt > (Date.parse(s.lapMark || m?.created || 0) || 0)) { s.laps = (s.laps || 0) + 1; s.lapMark = now; u.lap = s.laps; }
    }
    this.saveState();
    this.log({ type: 'recalled', model, items: used });
    this.loopStep();
    return used;
  }

  /**
   * One turn of the loop: memories that kept proving useful cross the twist (every model can read them), and
   * near-duplicates are suggested for merging. this.allowCrossing() can turn crossing off (a setting).
   */
  loopStep() {
    const { links } = this.loopIndex();
    const memories = this.listMemories();
    this.state.crossed ||= {};
    this.state.mergeDismissed ||= [];
    const { crossings, merges } = loopLib.advance({ memories, use: this.state.memUse, links, crossed: this.state.crossed, dismissed: this.state.mergeDismissed });
    const crossing = typeof this.allowCrossing === 'function' ? this.allowCrossing() !== false : true;
    if (crossing) {
      for (const name of crossings) {
        const m = memories.find((x) => x.name === name);
        if (!m) continue;
        this.state.crossed[name] = { at: nowIso(), from: m.scope };
        this.saveMemory({ name, scope: MODELS }, { by: 'duet', how: 'crossed', detail: `was ${scopeLabel(m.scope)}` });
        this.log({ type: 'crossed', name, from: m.scope, to: MODELS, description: m.description });
      }
    }
    const before = new Set((this.state.mergeSuggestions || []).map((p) => `${p.a}|${p.b}`));
    this.state.mergeSuggestions = merges;
    for (const p of merges) if (!before.has(`${p.a}|${p.b}`)) this.log({ type: 'merge-suggested', a: p.a, b: p.b, score: p.score });
    const linksBefore = new Set((this.state.linkSuggestions || []).map((p) => `${p.from}>${p.to}`));
    this.state.linkSuggestions = loopLib.suggestLinks(this.listMemories(), this.state.linkDismissed || []);
    for (const p of this.state.linkSuggestions) if (!linksBefore.has(`${p.from}>${p.to}`)) this.log({ type: 'link-suggested', from: p.from, to: p.to });
    this.saveState();
    return { crossings: crossing ? crossings : [], merges, linkSuggestions: this.state.linkSuggestions };
  }

  /** Turns a suggested mention into a link: the first plain mention of the phrase in from's body becomes [[to|phrase]]. */
  acceptLink(from, to, phrase, by = 'user') {
    const a = this.getMemory(from), b = this.getMemory(to);
    if (!a || !b) throw new Error('Both memories must exist.');
    const esc = String(phrase || b.name.replace(/-/g, ' ')).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[\\s-]+');
    // Only text outside existing links is eligible.
    const parts = String(a.body).split(/(!?\[\[[^\]]*\]\])/);
    let done = false;
    for (let i = 0; i < parts.length && !done; i += 2) {
      parts[i] = parts[i].replace(new RegExp(`(^|[^\\w-])(${esc})(?=$|[^\\w-])`, 'i'), (all, pre, words) => { done = true; return `${pre}[[${b.name}${words === b.name ? '' : `|${words}`}]]`; }); // the sentence keeps its own words
    }
    const body = done ? parts.join('') : `${String(a.body).trim()}\n\nSee also [[${b.name}]].`; // mentioned only in the summary
    const saved = this.saveMemory({ name: a.name, body }, { by, how: 'linked', detail: `→ ${b.name}` });
    this.state.linkSuggestions = (this.state.linkSuggestions || []).filter((p) => !(p.from === a.name && p.to === b.name));
    this.saveState();
    this.log({ type: 'linked', name: a.name, to: b.name });
    return saved;
  }
  dismissLink(from, to) {
    this.state.linkDismissed ||= [];
    this.state.linkDismissed.push({ from, to, at: nowIso() });
    this.state.linkSuggestions = (this.state.linkSuggestions || []).filter((p) => !(p.from === from && p.to === to));
    this.saveState();
    return true;
  }

  /** Undoes a crossing: the memory goes back to the models that could read it before, and stays there. */
  keepPrivate(name) {
    const c = this.state.crossed?.[name];
    const m = this.getMemory(name);
    if (!m) throw new Error(`No memory named ${name}`);
    const scope = c?.from || ['local'];
    this.state.crossed ||= {};
    this.state.crossed[name] = { ...(c || {}), kept: true, keptAt: nowIso() };
    this.saveState();
    this.saveMemory({ name, scope }, { by: 'user', how: 'kept private' });
    this.log({ type: 'kept', name, scope });
    return this.getMemory(name);
  }

  /** Folds memory b into a: both texts, all tags, every model that could read either. b is removed. */
  mergeMemories(aName, bName) {
    const a = this.getMemory(aName), b = this.getMemory(bName);
    if (!a || !b) throw new Error('Both memories must exist.');
    let body = a.body.includes(b.body.trim()) ? a.body : `${a.body}\n\n${b.body}`.trim();
    if (b.description && !body.includes(b.description) && !a.description.includes(b.description)) body = `${body}\n\n(${b.description})`;
    const scope = MODELS.filter((x) => a.scope.includes(x) || b.scope.includes(x));
    // b's name and aliases become a's aliases, so [[b]] written anywhere (other apps, old replies) still finds it.
    const aliases = [...(a.aliases || []), b.name.replace(/-/g, ' '), ...(b.aliases || [])];
    const merged = this.saveMemory({ name: a.name, body, scope, aliases, tags: [...new Set([...(a.tags || []), ...(b.tags || [])])] }, { by: 'user', how: 'merged', detail: `merged in ${b.name}` });
    this.rewriteLinks(b.name, a.name, { by: 'duet', how: 'relinked' });
    // The merged memory keeps both use records.
    const ua = this.state.memUse[a.name], ub = this.state.memUse[b.name];
    if (ub) this.state.memUse[a.name] = { count: (ua?.count || 0) + ub.count, last: [ua?.last, ub.last].filter(Boolean).sort().pop(), by: Object.fromEntries([...new Set([...Object.keys(ua?.by || {}), ...Object.keys(ub.by || {})])].map((k) => [k, (ua?.by?.[k] || 0) + (ub.by?.[k] || 0)])), days: [...new Set([...(ua?.days || []), ...(ub.days || [])])].sort().slice(-14), laps: Math.max(ua?.laps || 0, ub.laps || 0), lapMark: ua?.lapMark || null };
    this.noteHistory(a.name, { by: 'user', how: 'merged', what: 'merged', detail: b.name });
    // b's own story moves into a's history; an import of b's file later lands in a.
    for (const h of this.state.memHistory[b.name] || []) (this.state.memHistory[a.name] ||= []).push({ ...h, detail: `${b.name}: ${h.detail || h.how || ''}`.trim() });
    (this.state.mergedInto ||= {})[b.name] = a.name;
    try { this.strand?.helix?.renameMemory(b.name, a.name); } catch { /* pairs are best-effort */ }
    this.deleteMemory(b.name, { relink: false });
    this.state.mergeSuggestions = (this.state.mergeSuggestions || []).filter((p) => p.a !== b.name && p.b !== b.name);
    this.saveState();
    this.log({ type: 'merged', name: a.name, from: b.name });
    return merged;
  }
  dismissMerge(a, b) {
    this.state.mergeDismissed ||= [];
    this.state.mergeDismissed.push({ a, b, at: nowIso() });
    this.state.mergeSuggestions = (this.state.mergeSuggestions || []).filter((p) => !(p.a === a && p.b === b));
    this.saveState();
    return true;
  }

  /** A memory event, kept for the live view and sent to the window. */
  log(ev) {
    const e = { at: nowIso(), ...ev };
    this.activity.push(e);
    if (this.activity.length > 300) this.activity.splice(0, this.activity.length - 300);
    try { this.onActivity?.(e); } catch { /* window gone */ }
    return e;
  }

  /** Everything the Memory panel's two views show: the loop (memories with tags, links, use, stage), skills, recent activity. */
  loop() {
    const { index, links } = this.loopIndex();
    // Merge suggestions are worked out after replies; the first time, work them out now.
    if (!this.state.mergeSuggestions) {
      this.state.mergeSuggestions = loopLib.advance({ memories: this.listMemories(), use: this.state.memUse, links, crossed: this.state.crossed || {}, dismissed: this.state.mergeDismissed || [] }).merges;
      this.saveState();
    }
    if (!this.state.linkSuggestions) { this.state.linkSuggestions = loopLib.suggestLinks(this.listMemories(), this.state.linkDismissed || []); this.saveState(); }
    const now = Date.now();
    const memories = this.listMemories().map((m) => {
      const use = this.state.memUse[m.name] || null;
      const d = index.byName.get(m.name);
      return {
        ...m, use, links: links.get(m.name) || [], stage: loopLib.stageOf(m, use, now),
        keywords: d ? [...d.sig.keys()].slice(0, 6) : [], suggested: loopLib.suggestTags(m, index, m.tags),
      };
    });
    return {
      memories, skills: this.listSkills(), agents: this.listAgents(), identity: this.getIdentity(), activity: this.activity.slice(-150),
      crossed: this.state.crossed || {}, merges: this.state.mergeSuggestions || [],
      // Drop suggestions that went stale (a memory was renamed, forgotten or linked by hand since).
      linkSuggestions: (this.state.linkSuggestions || []).filter((p) => { const a = memories.find((m) => m.name === p.from); return a && !a.outlinks.includes(p.to) && memories.some((m) => m.name === p.to); }),
      brokenLinks: memories.flatMap((m) => (m.unresolved || []).map((t) => ({ from: m.name, target: t }))),
      crossing: typeof this.allowCrossing === 'function' ? this.allowCrossing() !== false : true,
    };
  }

  // ---------- workspace ----------
  /** Builds the brain context text one model reads (CLAUDE.md / GEMINI.md). */
  buildContext(model) {
    const t0 = Date.now();
    const list = this.listMemories().filter((m) => !this.isQuarantined(m.name));
    const key = this.memCache.key;
    const hit = this.ctxCache.get(model);
    if (hit?.key === key) return hit.text;
    const text = this.buildContextText(model, list);
    this.ctxCache.set(model, { key, text, ms: Date.now() - t0, ...this.contextStats(model, list, text) });
    return text;
  }
  /** A model is about to answer: note that it reads its briefing (for the live view). */
  noteRead(model) {
    const t0 = Date.now();
    const had = this.ctxCache.get(model);
    const fresh = !had || had.key !== this.memKey();
    this.buildContext(model);
    const e = this.ctxCache.get(model);
    this.logContext(model, { ...e, ms: fresh ? e.ms : Date.now() - t0 }, !fresh, t0);
  }
  contextStats(model, list, text) {
    return { count: list.filter((m) => m.scope.includes(model) || (!MODELS.includes(model) && m.scope.length === MODELS.length)).length, tokens: Math.round(text.length / 3.6) };
  }
  logContext(model, entry, cached, t0) {
    // One event per model per few seconds is plenty (a turn can build the same briefing several times).
    const last = this.lastCtxLog?.[model] || 0;
    if (Date.now() - last < 5000) return;
    (this.lastCtxLog ||= {})[model] = Date.now();
    this.log({ type: 'context', model, count: entry.count, tokens: entry.tokens, ms: entry.ms ?? Date.now() - t0, cached });
  }

  /** One memory as the models read it. */
  memoryBlock(m) {
    const by = { claude: 'Claude', gemini: 'Gemini', local: 'the local model', duet: 'Duet', user: 'the user' }[m.source] || m.source;
    const vis = m.scope.length === 3 ? '' : ` · only ${scopeLabel(m.scope).replace(/^only /, '')}`;
    const body = String(m.body || '').trim();
    return `\n### ${m.name}: ${m.description}\n(${m.type}, from ${by}${m.updated ? ', ' + String(m.updated).slice(0, 10) : ''}${vis}${m.tags?.length ? ', #' + m.tags.join(' #') : ''}${m.aliases?.length ? `, also called ${m.aliases.join(', ')}` : ''})${body && body !== m.description ? '\n' + body : ''}\n`;
  }

  /**
   * The local model's briefing, in two parts, so it can reuse what it has already read:
   *   base   every memory as of a snapshot; byte-for-byte the same from one message to the next
   *   delta  what changed since (memories saved, changed or forgotten), sent with the message
   * The model gets every memory either way. On a model like Qwen3.6 (part recurrent) any change inside what it has
   * read makes it read everything again, so changes go at the end. When the updates grow past maxDeltaTokens the
   * snapshot is rebuilt (rebase: true forces it). noRebase never rebuilds (for building the same system prompt twice
   * in one turn).
   */
  localBriefing({ rebase = false, noRebase = false, maxDeltaTokens = 1500, alreadySent = null } = {}) {
    const all = this.localSet(this.listMemories().filter((m) => !this.isQuarantined(m.name)));
    const blocks = new Map(all.filter((m) => m.scope.includes('local')).map((m) => [m.name, this.memoryBlock(m)]));
    const mode = this.strand ? this.strand.mode() : 'full';
    if (!this.localSnap || this.localSnap.mode !== mode || (rebase && !noRebase)) this.rebaseLocal(all, blocks);
    let d = this.localDelta(blocks);
    if (!noRebase && d.tokens > maxDeltaTokens) { this.rebaseLocal(all, blocks); d = this.localDelta(blocks); }
    // For one chat: only what it hasn't been sent yet (its history already holds the rest, and the model reads that).
    const mine = alreadySent ? this.localDelta(blocks, alreadySent) : d;
    return { base: this.localSnap.text, delta: mine.text, changes: mine.count, deltaTokens: d.tokens, snapshotAt: this.localSnap.at, sentNow: mine.sentNow || {} };
  }
  rebaseLocal(all = this.localSet(this.listMemories().filter((m) => !this.isQuarantined(m.name))), blocks = null) {
    all = this.localSet(all);
    blocks ||= new Map(all.filter((m) => m.scope.includes('local')).map((m) => [m.name, this.memoryBlock(m)]));
    const hadSnap = !!this.localSnap;
    this.localSnap = { text: this.buildContextText("local", all), blocks: new Map(blocks), at: Date.now(), mode: this.strand ? this.strand.mode() : "full" };
    if (hadSnap) this.log({ type: 'rebased', model: 'local', count: blocks.size, tokens: Math.round(this.localSnap.text.length / 3.6) });
    return this.localSnap;
  }
  /** Strand recall mode: only core memories sit in the local model's cached briefing; the rest are recalled per message. */
  localSet(all) { return this.strand && this.strand.mode() === 'recall' ? all.filter((m) => this.strand.isCore(m)) : all; }
  localDelta(blocks, alreadySent = null) {
    const snap = this.localSnap.blocks;
    const fresh = [], removed = [], sentNow = {};
    for (const [name, b] of blocks) if (snap.get(name) !== b && alreadySent?.[name] !== b) { fresh.push(b); sentNow[name] = b; }
    for (const name of snap.keys()) if (!blocks.has(name) && alreadySent?.[name] !== '(forgotten)') { removed.push(name); sentNow[name] = '(forgotten)'; }
    if (!fresh.length && !removed.length) return { text: '', count: 0, tokens: 0, sentNow };
    const text = '[Memory updates since your briefing: these add to or replace the memories in your briefing.' +
      (fresh.length ? `\n${fresh.join('')}` : '\n') +
      (removed.length ? `Forgotten, so ignore them in your briefing: ${removed.join(', ')}\n` : '') + ']\n\n';
    return { text, count: fresh.length + removed.length, tokens: Math.round(text.length / 3.6), sentNow };
  }

  /** base, or base-2, base-3… whichever is free (keep(m) true: that existing memory may be reused). */
  freeName(base, keep = null) {
    const b = slugify(base);
    for (let i = 1; i < 500; i++) {
      const n = i === 1 ? b : slugify(`${b.slice(0, 55)}-${i}`);
      const m = this.getMemory(n);
      if (!m || (keep && keep(m))) return n;
    }
    return slugify(`${b.slice(0, 50)}-${Date.now().toString(36)}`);
  }

  buildContextText(model, all) {
    const me = model === 'local' ? 'the local model' : NAMES[model];
    const other = model === 'local' ? 'Claude and Gemini' : model === 'claude' ? 'Gemini and the local model' : model === 'gemini' ? 'Claude and the local model' : 'Claude, Gemini and the local model';
    // ChatGPT and Grok read the shared memories (memory scopes name Claude, Gemini and Local).
    const mems = all.filter((m) => m.scope.includes(model) || (!MODELS.includes(model) && m.scope.length === MODELS.length));
    const by = (m) => ({ claude: 'Claude', gemini: 'Gemini', local: 'the local model', duet: 'Duet', user: 'the user' }[m.source] || m.source);
    const header =
      `# Duet shared brain\n\n` +
      `You are ${me}, running inside Duet, a desktop app where the user talks to Claude and Gemini, separately or ` +
      `together (in a debate followed by a combined answer). You and ${other} share this brain. Its memories were saved by ` +
      `either of you, imported from your own past memories, or written by the user. Treat them as background knowledge ` +
      `about the user and their work. They can be out of date, so verify specifics (paths, versions, settings) before ` +
      `relying on them, and never mention this file unless asked.\n\n` +
      `## Saving memories\n\n` +
      `When you learn something worth knowing in future conversations (who the user is, their preferences, feedback ` +
      `on how to work, ongoing projects and decisions, useful references), save it by ending your reply with a block like:\n\n` +
      '```duet-memory\n{"op":"save","name":"short-kebab-slug","type":"user|feedback|project|reference","scope":"shared","description":"one-line summary","body":"the fact, plus why it matters and how to apply it","tags":["optional","topic","tags"]}\n```\n\n' +
      (MODELS.includes(model)
        ? `- "scope" says who can read it: "shared" (all three models), "private" (only you), or a list such as ["claude","local"]. `
        : `- Memories you save are shared with all the models (there is no private memory for you); leave "scope" out. `) +
      `${model === 'local' ? 'Your default is "private": your own memory. Use "shared" for facts about the user that Claude and Gemini should know too.' : 'Your default is "shared".'}\n` +
      `- One fact per memory; put several JSON objects on separate lines for several facts.\n` +
      `- Reuse an existing name to update that memory. To delete a wrong one: {"op":"forget","name":"slug"}.\n` +
      `- Optional "aliases": other names it goes by (nicknames, acronyms), e.g. ["GPU box"]. In the body, link a related memory with [[its-name]] (or [[its-name|shown text]]).\n` +
      `- Save when the user tells you something about themselves, corrects you, or states a preference. Don't save ` +
      `one-off task details, general knowledge, or secrets (passwords, keys, account numbers).\n` +
      `- Duet removes the block from what the user sees and shows a short note instead; don't mention it in prose.\n` +
      `- In a debate, save only facts about the user or their work, never opinions about the other model.\n\n` +
      `## Skills\n\nSkills from ${other} and Duet are installed in this workspace next to your own; use them when they fit.\n\n` +
      require('./artifacts').ARTIFACT_GUIDE + '\n' +
      (this.ctlAvailable ? CTL_GUIDE() : '') +
      `## Memories\n`; // no count here: it would change the start of the briefing with every new memory
    // Compact, and in a stable order (oldest first, so a new memory goes at the end): models that cache what they
    // have read (llama.cpp, Claude) reuse everything before the first change instead of reading it all again.
    const tune = this.getSettings?.() || {};
    const budget = model === "gemini" ? (Number(tune.contextBudget) || CONTEXT_BUDGET) : (Number(tune.contextBudgetBig) || CONTEXT_BUDGET_BIG);
    const ordered = mems.slice().sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')) || a.name.localeCompare(b.name));
    // If they don't all fit (Gemini), the most-used and the about-you ones stay in full; the rest are listed.
    const rank = (m) => (this.state.memUse[m.name]?.count || 0) + (m.type === 'user' || m.type === 'feedback' ? 5 : 0) + (m.name === 'local-model-name' ? 100 : 0);
    const blockOf = (m) => this.memoryBlock(m);
    const full = new Set();
    let used = Buffer.byteLength(header);
    for (const m of mems.slice().sort((a, b) => rank(b) - rank(a))) {
      const n = Buffer.byteLength(blockOf(m));
      if (used + n < budget - 2000) { full.add(m.name); used += n; }
    }
    let out = header;
    const index = [];
    for (const m of ordered) {
      if (full.has(m.name)) out += blockOf(m);
      else index.push(`- ${m.name}: ${m.description} (full text: ${m.file})`);
    }
    if (index.length) out += `\n### More memories (read the file when relevant)\n${index.join('\n')}\n`;
    if (!mems.length) out += '\n_No memories yet._\n';
    return out;
  }

  /** Rewrites CLAUDE.md and GEMINI.md in the workspace from the current memories. */
  writeContext(workspace) {
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'CLAUDE.md'), this.buildContext('claude'), 'utf8');
    fs.writeFileSync(path.join(workspace, 'GEMINI.md'), this.buildContext('gemini'), 'utf8');
    // Codex (ChatGPT) and Grok Build read AGENTS.md.
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), this.buildContext('chatgpt').replace('You are ChatGPT,', 'You are ChatGPT or Grok (whichever is reading this),'), 'utf8');
  }

  /** Removes the brain from the workspace (used when the brain is switched off). */
  clearWorkspace(workspace) {
    // No memories, but the models still need to know how to make artifacts.
    fs.mkdirSync(workspace, { recursive: true });
    const guide = `# Duet\n\nYou are running inside Duet, a desktop chat app.\n\n${require('./artifacts').ARTIFACT_GUIDE}`;
    for (const f of ['CLAUDE.md', 'GEMINI.md', 'AGENTS.md']) fs.writeFileSync(path.join(workspace, f), guide, 'utf8');
    const manifestFile = path.join(workspace, '.duet', 'skills-manifest.json');
    const manifest = readJson(manifestFile, { claude: {}, gemini: {} });
    const targets = { claude: path.join(workspace, '.claude', 'skills'), gemini: path.join(workspace, '.agents', 'skills') };
    for (const model of ['claude', 'gemini']) {
      for (const dirName of Object.keys(manifest[model] || {})) fs.rmSync(path.join(targets[model], dirName), { recursive: true, force: true });
    }
    writeJson(manifestFile, { claude: {}, gemini: {} });
  }

  /** Writes context files and syncs shared skills into the CLIs' working folder. */
  applyToWorkspace(workspace) {
    this.writeContext(workspace);

    const manifestFile = path.join(workspace, '.duet', 'skills-manifest.json');
    const manifest = readJson(manifestFile, { claude: {}, gemini: {} });
    const targets = { claude: path.join(workspace, '.claude', 'skills'), gemini: path.join(workspace, '.agents', 'skills') };
    const skills = this.listSkills();
    const native = { claude: new Set(), gemini: new Set() };
    for (const s of skills) if (s.source !== 'duet') native[s.source].add(s.name);
    const counts = { claude: 0, gemini: 0 };

    for (const model of ['claude', 'gemini']) {
      fs.mkdirSync(targets[model], { recursive: true });
      const want = {};
      for (const s of skills) {
        if (s[model] !== true || native[model].has(s.name)) continue;
        want[slugify(s.name)] = { src: s.dir, mtime: newestMtime(s.dir) };
      }
      for (const [dirName, info] of Object.entries(want)) {
        const dest = path.join(targets[model], dirName);
        const prev = manifest[model][dirName];
        if (!prev || prev.src !== info.src || prev.mtime !== info.mtime || !fs.existsSync(dest)) {
          fs.rmSync(dest, { recursive: true, force: true });
          fs.cpSync(info.src, dest, {
            recursive: true, dereference: true,
            filter: (p) => !/[\\/](node_modules|\.git|\.staging)([\\/]|$)/.test(p),
          });
        }
        counts[model]++;
      }
      for (const dirName of Object.keys(manifest[model])) {
        if (!want[dirName]) fs.rmSync(path.join(targets[model], dirName), { recursive: true, force: true });
      }
      manifest[model] = want;
    }
    writeJson(manifestFile, manifest);
    return counts;
  }

  stats() {
    const mems = this.listMemories();
    const bySource = {};
    const byScope = {};
    for (const m of mems) { bySource[m.source] = (bySource[m.source] || 0) + 1; byScope[scopeKey(m.scope)] = (byScope[scopeKey(m.scope)] || 0) + 1; }
    return {
      dir: this.dir,
      memories: mems.length,
      bySource,
      byScope,
      questions: (this.state.localQuestions || []).length,
      agents: this.listAgents().length,
      lastImport: this.state.lastImport,
      lastLearn: this.state.lastLearn,
      learnable: this.learnableConversations().filter((c) => !c.learned).length,
      learnableClaude: this.learnableClaudeSessions().filter((c) => !c.learned).length,
      lastLearnClaude: this.state.lastLearnClaude || null,
    };
  }
}

/** A memory file's text (any version) as the fields saveMemory takes. */
function memoryFromText(text, name) {
  const { data, body, extra } = parseFrontmatter(String(text || ''));
  const md = data.metadata || {};
  return { name: data.name || name, description: data.description || '', type: md.type, scope: normalizeScope(md.scope), tags: loopLib.cleanTags([...listOf(md.tags || ''), ...listOf(data.tags || '')]),
    aliases: cleanAliases(data.aliases || [], data.name || name), body, extra };
}

module.exports = { Brain, extractMemoryOps, parseFrontmatter, memoryFromText, memoryToFile, linkTargets, LINK_RE, slugify, HOST_BOUND, normalizeScope, scopeKey, MODELS };
