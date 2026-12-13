// Security Center (A14/A17): read-only views for owners over the audit chain, what is running right now, and the
// owner controls' state. Everything here only reads; the emergency stop and other owner actions keep using the
// existing governance:* handlers. Secrets are masked before anything leaves the main process.
//   readAudit(dir, query)      → { entries, hasMore, scanned, capped, facets }   newest first, filtered, paginated
//   agentSnapshot(sources)     → { turns, workers, jobs, objectives, activities, errors, at }
//   summary({ gov, skills })   → mode, cloud switch, stop, holds, grants, pending, audit size, skill review counts
//   validateAuditQuery(raw)    → a clean query, or throws on anything unexpected (the IPC boundary)
//   register(ipcMain, deps)    → security:audit, security:agents, security:summary
'use strict';
const fs = require('fs');
const path = require('path');

// Values that look like credentials (same families the self-update and live-update checks look for).
const SECRET_VALUES = [
  /\bhf_[A-Za-z0-9]{16,}/g, /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}/g, /\bgh[pousr]_[A-Za-z0-9]{16,}/g, /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bxai-[A-Za-z0-9]{16,}/g, /\bAIza[0-9A-Za-z_-]{30,}/g, /\bAKIA[0-9A-Z]{16}\b/g, /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];
const SECRET_NAME = '[A-Za-z0-9_.-]*(?:key|token|secret|password|passwd|pwd|pass|auth|cookie|credential)[A-Za-z0-9_.-]*';
const MASK = '•••';

/** Masks credentials in free text: known token shapes, name=value / name: value pairs, --password x, Bearer x, user:pass@ in URLs. */
function maskSecrets(text) {
  if (text == null) return text;
  let s = String(text);
  for (const re of SECRET_VALUES) s = s.replace(re, (m) => (m.startsWith('-----') ? '-----PRIVATE KEY ' + MASK + '-----' : m.slice(0, 4) + MASK));
  s = s.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+\/=-]{6,}/gi, '$1 ' + MASK);
  s = s.replace(new RegExp('(["\']?\\b' + SECRET_NAME + '["\']?\\s*[=:]\\s*)("[^"]*"|\'[^\']*\'|[^\\s,;&}]+)', 'gi'), (m, k, v) => (v.includes(MASK) ? m : k + MASK));
  s = s.replace(new RegExp('((?:^|\\s)--?' + SECRET_NAME + '\\s+)("[^"]*"|\'[^\']*\'|[^\\s-][^\\s]*)', 'gi'), (m, k, v) => (v.includes(MASK) ? m : k + MASK));
  s = s.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:\/@]+:)[^\s@\/]+@/gi, '$1' + MASK + '@');
  return s;
}

/** An audit entry as the window may see it: no hash internals, every free-text field masked. */
function maskEntry(e) {
  const out = { seq: e.seq, at: e.at, actor: e.actor, action: e.action };
  for (const k of ['tool', 'kind', 'scope', 'mode', 'decision']) if (e[k] != null) out[k] = String(e[k]);
  if (e.reason != null) out.reason = maskSecrets(e.reason);
  if (e.detail != null) out.detail = maskSecrets(e.detail);
  if (e.args) out.args = { sha: e.args.sha, brief: maskSecrets(e.args.brief || '') };
  return out;
}

const QUERY_KEYS = { tool: 'string', actor: 'string', decision: 'string', action: 'string', q: 'string', offset: 'number', limit: 'number' };
const DECISIONS = ['allow', 'deny', 'ask', 'approved', 'declined'];
/** The IPC boundary: a plain object with known keys and sane values, else it throws (nothing is coerced silently). */
function validateAuditQuery(raw) {
  if (raw == null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('audit query must be an object');
  const q = { offset: 0, limit: 50 };
  for (const [k, v] of Object.entries(raw)) {
    if (!(k in QUERY_KEYS)) throw new Error('unknown audit filter: ' + k);
    if (v == null || v === '') continue;
    if (typeof v !== QUERY_KEYS[k]) throw new Error('audit filter ' + k + ' must be a ' + QUERY_KEYS[k]);
    if (QUERY_KEYS[k] === 'string') { if (v.length > 120) throw new Error('audit filter ' + k + ' is too long'); q[k] = v; }
    else { if (!Number.isInteger(v) || v < 0) throw new Error('audit filter ' + k + ' must be a whole number'); q[k] = v; }
  }
  if (q.decision && !DECISIONS.includes(q.decision)) throw new Error('decision must be one of ' + DECISIONS.join(', '));
  if (q.limit < 1 || q.limit > 200) throw new Error('limit must be 1 to 200');
  if (q.offset > 100000) throw new Error('offset is too large');
  return q;
}

function matches(e, q) {
  if (q.tool && e.tool !== q.tool) return false;
  if (q.actor && e.actor !== q.actor) return false;
  if (q.decision && e.decision !== q.decision) return false;
  if (q.action && e.action !== q.action) return false;
  if (q.q) {
    const hay = [e.tool, e.actor, e.action, e.kind, e.decision, e.reason, e.detail, e.args?.brief].filter(Boolean).join(' ').toLowerCase();
    if (!hay.includes(q.q.toLowerCase())) return false;
  }
  return true;
}

/** Walks the audit segments newest first. Stops after maxScan entries so a huge log can't stall the window. */
function readAudit(dir, query = {}, { maxScan = 20000 } = {}) {
  const q = validateAuditQuery(query);
  let segs = [];
  try { segs = fs.readdirSync(dir).filter((f) => /^audit-\d{5}\.jsonl$/.test(f)).sort().reverse(); } catch { /* no audit yet */ }
  const entries = []; const facets = { tools: new Set(), actors: new Set(), actions: new Set() };
  let scanned = 0, skipped = 0, hasMore = false, capped = false;
  outer: for (const f of segs) {
    let lines;
    try { lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n'); } catch { continue; }
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i].trim()) continue;
      let e; try { e = JSON.parse(lines[i]); } catch { continue; }
      if (scanned >= maxScan) { capped = true; break outer; }
      scanned++;
      if (e.tool) facets.tools.add(String(e.tool));
      if (e.actor) facets.actors.add(String(e.actor));
      if (e.action) facets.actions.add(String(e.action));
      if (!matches(e, q)) continue;
      if (skipped < q.offset) { skipped++; continue; }
      if (entries.length >= q.limit) { hasMore = true; if (scanned > 2000) break outer; continue; }
      entries.push(maskEntry(e));
    }
  }
  const sorted = (s) => [...s].sort().slice(0, 200);
  return { entries, hasMore, scanned, capped, offset: q.offset, limit: q.limit, facets: { tools: sorted(facets.tools), actors: sorted(facets.actors), actions: sorted(facets.actions), decisions: DECISIONS } };
}

const clip = (s, n) => (s == null ? s : String(s).slice(0, n));
/** What is running right now. Each source is optional and read on its own, so one failing doesn't blank the view. */
function agentSnapshot({ running = null, workers = null, jobs = null, objectives = null, activities = null, now = Date.now } = {}) {
  const errors = [];
  const safe = (name, fn, dflt) => { try { return fn(); } catch (e) { errors.push(name + ': ' + (e && e.message || e)); return dflt; } };
  const turns = safe('answers', () => [...(running ? running.values() : [])].map((r) => ({
    id: r.turn?.id, chatId: r.chat?.id || null, chat: clip(maskSecrets(r.chat?.title || ''), 80), mode: r.turn?.mode || r.mode || null,
    participants: [].concat(r.turn?.participants || []), status: r.turn?.status || 'running', startedAt: r.turn?.createdAt || null,
    unattended: !!r.turn?.unattended, background: !!(r.chat?.objective || r.chat?.evolution || r.chat?.background),
    objective: r.chat?.objective || null, prompt: clip(maskSecrets(r.turn?.prompt || ''), 140),
  })), []);
  const wk = safe('workers', () => {
    if (!workers) return { running: [], queued: 0, recent: [], limit: null };
    const row = (w) => w && ({ id: w.id, label: w.label, role: w.responsibility, objective: clip(maskSecrets(w.objective), 160), parent: w.parent, turnId: w.turnId, state: w.state, started: w.started, ms: w.ms ?? (w.state === 'running' ? now() - w.started : null), steps: w.steps ?? null, budget: w.budget, permissions: w.permissions, why: clip(maskSecrets(w.why), 160) });
    return { running: workers.running().filter(Boolean).map(row), queued: workers.queued(), recent: workers.history(10).filter((w) => w.state !== 'running').reverse().map(row), limit: workers.maxConcurrent ?? null };
  }, { running: [], queued: 0, recent: [], limit: null });
  const jb = safe('jobs', () => (jobs ? jobs.list() : []).slice(0, 15).map((j) => ({ id: j.id, name: clip(j.name, 60), command: clip(maskSecrets(j.command), 200), running: !!j.running, started: j.started, ended: j.ended || null, exitCode: j.exitCode ?? null, lost: !!j.lost, stopped: !!j.stopped })), []);
  const ob = safe('objectives', () => (objectives ? objectives.list() : []).filter((o) => ['running', 'queued', 'blocked', 'paused', 'proposed'].includes(o.state)).map((o) => ({ id: o.id, title: clip(maskSecrets(o.title), 120), state: o.state, priority: o.priority, milestones: { done: (o.milestones || []).filter((m) => m.done).length, total: (o.milestones || []).length }, blockedWhy: clip(maskSecrets(o.blockedWhy), 160) })), []);
  const ac = safe('activity', () => [...(activities ? activities.values() : [])].map((a) => ({ id: a.id, label: clip(maskSecrets(a.label), 140), model: a.model || null, startedAt: a.startedAt })), []);
  return { turns, workers: wk, jobs: jb, objectives: ob, activities: ac, errors, at: now() };
}

/** Owner-control state for the Security Center header (nothing here can change it). */
function summary({ gov, skills = null } = {}) {
  const s = gov.status();
  let sk = null;
  if (skills) {
    try {
      const counts = {}; const attention = [];
      for (const e of skills.entries()) { counts[e.state] = (counts[e.state] || 0) + 1; if (e.state !== 'approved') attention.push({ id: e.id, name: e.name, state: e.state, source: e.source }); }
      sk = { counts, attention: attention.slice(0, 20) };
    } catch (e) { sk = { error: String(e.message || e) }; }
  }
  return {
    mode: s.mode, modeSet: s.modeSet, external: s.external, stopped: s.stopped || null,
    holds: Object.fromEntries(Object.entries(s.holds || {}).map(([k, v]) => [k, (v || []).map((h) => ({ by: h.by, at: h.at, reason: maskSecrets(h.reason) }))])),
    policy: s.policy, owners: (s.owners || []).map((o) => ({ id: o.id, name: o.name })),
    grants: (s.grants || []).map((g) => ({ id: g.id, cats: g.cats, tool: g.tool, match: g.match, dir: g.dir, until: g.until, by: g.by })),
    pending: (s.pending || []).map((p) => ({ id: p.id, tool: p.tool, brief: maskSecrets(p.brief), reason: maskSecrets(p.reason), count: p.count || 1 })),
    audit: { entries: s.audit?.entries ?? 0 }, skills: sk,
  };
}

/** Read-only IPC. deps: { gov(), auditDir(), sources(), skills() }. Extra arguments are refused, not ignored. */
function register(ipcMain, deps) {
  const noArgs = (name, args) => { if (args.length) throw new Error(name + ' takes no arguments'); };
  ipcMain.handle('security:audit', (_e, ...args) => {
    if (args.length > 1) throw new Error('security:audit takes one query object');
    return readAudit(deps.auditDir(), validateAuditQuery(args[0]));
  });
  ipcMain.handle('security:agents', (_e, ...args) => { noArgs('security:agents', args); return agentSnapshot(deps.sources()); });
  ipcMain.handle('security:summary', (_e, ...args) => { noArgs('security:summary', args); return summary({ gov: deps.gov(), skills: deps.skills ? deps.skills() : null }); });
}

module.exports = { maskSecrets, maskEntry, validateAuditQuery, readAudit, agentSnapshot, summary, register };
