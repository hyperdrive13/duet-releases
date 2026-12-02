// Usage for both models, from two sources:
//   1. Duet's own log (usage.jsonl): one line per reply Duet ran, with mode, cost and timing.
//   2. The CLIs' history: every Claude Code session transcript (~/.claude/projects) and every Antigravity
//      conversation transcript (~/.gemini/antigravity*/brain). These record tokens per model response,
//      so they cover usage outside Duet too. Parsed results are cached per file (size + mtime).
const fs = require('fs');
const { IDS: MODEL_IDS } = require('./providers');
const LOG_ONLY = ['chatgpt', 'grok', 'local'];
const path = require('path');

const HOME = process.env.USERPROFILE || process.env.HOME || '';
const DUET_CLAUDE_PROJECT = /AppData-Roaming-Duet-|AppData-Local-Temp(-|$)|scratchpad|duet-chat$/i;
const DUET_AGY_PROMPT = /^(You are Gemini, working with Claude|Below are transcripts of past conversations|\[Context: earlier messages)|Do not save any memories|Reply with exactly|Without asking me:|zebra-facts|secret word for this workspace/;

const dayOf = (iso) => {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const blank = () => ({ calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, thinking: 0 });
const add = (a, b) => { for (const k of Object.keys(blank())) a[k] += b[k] || 0; return a; };
const total = (t) => t.input + t.output + t.cacheRead + t.cacheWrite;

class Usage {
  constructor(userDataDir, { brain, claudeHome, geminiHome } = {}) {
    this.logFile = path.join(userDataDir, 'usage.jsonl');
    this.cacheFile = path.join(userDataDir, 'usage-cache.json');
    this.brain = brain;
    this.claudeHome = claudeHome || path.join(HOME, '.claude');
    this.geminiHome = geminiHome || path.join(HOME, '.gemini');
    try { this.cache = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')); } catch { this.cache = {}; }
  }

  // ---------- Duet's own log ----------
  /** Records one CLI call Duet made. `u` comes from runClaude/runAgy's `usage`. */
  record({ model, chatId, mode, kind, usage: u }) {
    if (!u) return;
    const line = {
      ts: new Date().toISOString(), model, chatId: chatId || null, mode: mode || null, kind: kind || null,
      modelName: u.modelName || null, input: u.input || 0, output: u.output || 0, cacheRead: u.cacheRead || 0,
      cacheWrite: u.cacheWrite || 0, thinking: u.thinking || 0, costUsd: u.costUsd ?? null, durationMs: u.durationMs ?? null,
    };
    fs.appendFileSync(this.logFile, JSON.stringify(line) + '\n');
  }

  readLog() {
    try {
      return fs.readFileSync(this.logFile, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    } catch { return []; }
  }

  // ---------- CLI history ----------
  cached(file, parse) {
    let st;
    try { st = fs.statSync(file); } catch { return null; }
    const c = this.cache[file];
    if (c && c.size === st.size && c.mtimeMs === Math.round(st.mtimeMs)) return c;
    const parsed = parse(file);
    this.cache[file] = { size: st.size, mtimeMs: Math.round(st.mtimeMs), ...parsed };
    this.dirty = true;
    return this.cache[file];
  }

  /** One Claude Code session -> per day/model totals. Streaming writes several lines per message; keep the last. */
  static parseClaudeSession(file) {
    const msgs = new Map();
    let cwd = null;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.includes('"usage"')) { if (!cwd && line.includes('"cwd"')) { try { cwd = JSON.parse(line).cwd || null; } catch { /* skip */ } } continue; }
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!cwd && e.cwd) cwd = e.cwd;
      const m = e.message;
      if (e.type !== 'assistant' || !m?.usage || m.model === '<synthetic>') continue;
      msgs.set(m.id || e.uuid, { ts: e.timestamp, model: m.model, u: m.usage });
    }
    const days = {};
    for (const { ts, model, u } of msgs.values()) {
      const key = `${dayOf(ts)}|${model}`;
      const d = days[key] ||= blank();
      d.calls++;
      d.input += u.input_tokens || 0;
      d.output += u.output_tokens || 0;
      d.cacheRead += u.cache_read_input_tokens || 0;
      d.cacheWrite += u.cache_creation_input_tokens || 0;
      d.thinking += u.output_tokens_details?.thinking_tokens || 0;
    }
    return { cwd, days };
  }

  /** One Antigravity transcript -> per day/model totals (one entry per model response step). */
  static parseAgyTranscript(file) {
    const days = {};
    let first = null;
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (first === null && e.type === 'USER_INPUT') first = (/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(e.content || '') || [])[1] || e.content || '';
      if (e.input_tokens == null && e.output_tokens == null) continue;
      const key = `${dayOf(e.created_at)}|${e.model || 'gemini'}`;
      const d = days[key] ||= blank();
      d.calls++;
      d.input += e.input_tokens || 0;
      d.output += e.output_tokens || 0;
      d.cacheRead += e.cache_read_tokens || 0;
      d.thinking += e.thinking_tokens || 0;
    }
    return { days, duetPrompt: DUET_AGY_PROMPT.test(first || '') };
  }

  /** All history records: { day, model: 'claude'|'gemini', modelName, app, session, ...tokens }. */
  history() {
    const out = [];
    const push = (days, model, app, session) => {
      for (const [key, t] of Object.entries(days)) {
        const [day, modelName] = key.split('|');
        if (day !== 'null') out.push({ day, model, modelName, app, session, ...t });
      }
    };
    const projects = path.join(this.claudeHome, 'projects');
    let dirs = [];
    try { dirs = fs.readdirSync(projects); } catch { /* no Claude history */ }
    for (const d of dirs) {
      let files = [];
      try { files = fs.readdirSync(path.join(projects, d)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
      for (const f of files) {
        const r = this.cached(path.join(projects, d, f), Usage.parseClaudeSession);
        if (r) push(r.days, 'claude', DUET_CLAUDE_PROJECT.test(d) ? 'duet' : 'claude-code', f);
      }
    }
    const duetIds = this.brain?.state?.duetAgyConversations || {};
    for (const [root, app] of [['antigravity', 'antigravity'], ['antigravity-cli', 'agy-cli']]) {
      const base = path.join(this.geminiHome, root, 'brain');
      let convs = [];
      try { convs = fs.readdirSync(base); } catch { continue; }
      for (const id of convs) {
        const t = path.join(base, id, '.system_generated', 'logs', 'transcript.jsonl');
        const r = this.cached(t, Usage.parseAgyTranscript);
        if (r) push(r.days, 'gemini', app === 'agy-cli' && (duetIds[id] || r.duetPrompt) ? 'duet' : app, id);
      }
    }
    if (this.dirty) {
      this.dirty = false;
      try { fs.writeFileSync(this.cacheFile, JSON.stringify(this.cache)); } catch { /* cache is optional */ }
    }
    return out;
  }

  // ---------- summary for the Usage tab ----------
  /**
   * @param {{range: 'today'|'7d'|'30d'|'all', scope: 'all'|'duet'}} opts
   */
  summary({ range = '30d', scope = 'all' } = {}) {
    const today = dayOf(new Date().toISOString());
    const span = { today: 1, '7d': 7, '30d': 30 }[range];
    const fromDay = span ? dayOf(new Date(Date.now() - (span - 1) * 86400000).toISOString()) : null;
    const inRange = (day) => !fromDay || day >= fromDay;

    let hist = this.history().filter((r) => inRange(r.day) && (scope === 'all' || r.app === 'duet'));
    const models = Object.fromEntries(MODEL_IDS.map((m) => [m, { ...blank(), sessions: new Set() }]));
    const blankDay = (day) => ({ day, ...Object.fromEntries(MODEL_IDS.map((m) => [m, blank()])) });
    const dailyMap = {};
    const byApp = {};
    const byModelName = {};
    for (const r of hist) {
      add(models[r.model], r);
      models[r.model].sessions.add(r.session);
      const d = dailyMap[r.day] ||= blankDay(r.day);
      add(d[r.model], r);
      add(byApp[`${r.app}|${r.model}`] ||= { app: r.app, model: r.model, ...blank() }, r);
      add(byModelName[r.modelName] ||= { modelName: r.modelName, model: r.model, ...blank() }, r);
    }
    // The local model, ChatGPT and Grok have no history files Duet reads: their usage comes from Duet's log only.
    for (const l of this.readLog()) {
      if (!LOG_ONLY.includes(l.model) || !inRange(dayOf(l.ts))) continue;
      const r = { day: dayOf(l.ts), model: l.model, modelName: l.modelName || l.model, app: 'duet', session: l.chatId || l.model, calls: 1, input: l.input || 0, output: l.output || 0, cacheRead: l.cacheRead || 0, cacheWrite: 0, thinking: l.thinking || 0 };
      add(models[l.model], r);
      models[l.model].sessions.add(r.session);
      const d = dailyMap[r.day] ||= blankDay(r.day);
      add(d[l.model], r);
      add(byApp[`duet|${l.model}`] ||= { app: 'duet', model: l.model, ...blank() }, r);
      add(byModelName[r.modelName] ||= { modelName: r.modelName, model: l.model, ...blank() }, r);
    }
    // Fill empty days so the chart's time axis is continuous.
    const days = Object.keys(dailyMap).sort();
    const first = fromDay || days[0] || today;
    const daily = [];
    for (let t = new Date(first + 'T12:00:00'); dayOf(t.toISOString()) <= today; t = new Date(t.getTime() + 86400000)) {
      const day = dayOf(t.toISOString());
      daily.push(dailyMap[day] || blankDay(day));
      if (daily.length > 400) break;
    }

    // Duet's own log: modes, cost, timing.
    const log = this.readLog().filter((l) => inRange(dayOf(l.ts)));
    const byMode = {};
    let costUsd = 0, costReplies = 0;
    for (const l of log) {
      const key = l.mode === 'brain' ? 'brain' : l.mode || 'other';
      const m = byMode[key] ||= { mode: key, replies: 0, ...Object.fromEntries(MODEL_IDS.map((x) => [x, 0])), tokens: 0, durationMs: 0, timed: 0, costUsd: 0 };
      m.replies++;
      m[l.model] = (m[l.model] || 0) + 1;
      m.tokens += (l.input || 0) + (l.output || 0) + (l.cacheRead || 0) + (l.cacheWrite || 0);
      if (l.durationMs) { m.durationMs += l.durationMs; m.timed++; }
      if (l.costUsd != null) { m.costUsd += l.costUsd; costUsd += l.costUsd; costReplies++; }
    }

    const fin = (m) => ({ ...m, sessions: m.sessions.size, total: total(m) });
    return {
      range, scope, from: first, to: today,
      models: Object.fromEntries(MODEL_IDS.map((m) => [m, fin(models[m])])),
      daily: daily.map((d) => ({ day: d.day, ...Object.fromEntries(MODEL_IDS.map((m) => [m, { ...d[m], total: total(d[m]) }])) })),
      byApp: Object.values(byApp).map((a) => ({ ...a, total: total(a) })).sort((a, b) => b.total - a.total),
      byModelName: Object.values(byModelName).map((a) => ({ ...a, total: total(a) })).sort((a, b) => b.total - a.total),
      duet: {
        replies: log.length,
        costUsd, costReplies,
        byMode: Object.values(byMode).map((m) => ({ ...m, avgMs: m.timed ? Math.round(m.durationMs / m.timed) : null })).sort((a, b) => b.replies - a.replies),
      },
    };
  }
}

/** Tokens used today by one model across all apps, excluding cache reads (what the daily budget measures). */
Usage.prototype.todayTokens = function (model) {
  const m = this.summary({ range: 'today', scope: 'all' }).models[model];
  return m ? m.input + m.output + m.cacheWrite : 0;
};

module.exports = { Usage };
