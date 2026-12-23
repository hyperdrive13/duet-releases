/* Memory core (owner spec: docs in Downloads/Duet_Matrix_Memory_and_Full_Autonomy_Specification.md).
   SQLite (node:sqlite, built into the runtime) holds canonical records with provenance, scope, confidence,
   verification and versions; an append-only event log records every change; an FTS5 index gives ranked recall
   in about a millisecond. Corrections never overwrite: they create a new version that supersedes the old.
   Forgetting tombstones the record and removes it from the index. memory.json from earlier builds is imported once.
   Same exports as before (memories, addMemory, deleteMemory, foldMemories, recall, recallBlock, isLocalSource). */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DATA, audit, knobs, onBackup } from './core.js';

export const TYPES = ['fact', 'episode', 'skill', 'semantic', 'procedural', 'project', 'preference', 'model', 'agent', 'operational', 'lesson_negative'];
export const SCOPES = ['shared', 'owner_private', 'project', 'installation', 'agent_private', 'session', 'system'];
export const VERIFY = ['unverified', 'corroborated', 'owner_confirmed', 'tool_verified', 'disputed'];

const SEED = [
  { type: 'fact', text: 'The workstation runs a 3090 with 24 GB VRAM.' },
  { type: 'skill', text: 'Abliteration: harvest residual stream, orthogonalise o_proj + down_proj, evaluate refusals.' }
];

const db = new DatabaseSync(path.join(DATA, 'memory.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 1000;
  CREATE TABLE IF NOT EXISTS memories (
    rid INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, type TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'owner_private',
    project_id TEXT, installation_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    source_type TEXT NOT NULL DEFAULT 'owner input', source_ref TEXT, actor TEXT, content TEXT NOT NULL, entities TEXT,
    confidence REAL, verification TEXT NOT NULL DEFAULT 'unverified', sensitivity TEXT NOT NULL DEFAULT 'ordinary',
    retention TEXT NOT NULL DEFAULT 'durable', version INTEGER NOT NULL DEFAULT 1, supersedes TEXT, superseded_by TEXT,
    hash TEXT NOT NULL, deleted_at TEXT, uses INTEGER NOT NULL DEFAULT 0, last_used TEXT);
  CREATE INDEX IF NOT EXISTS mem_live ON memories(deleted_at, superseded_by);
  CREATE INDEX IF NOT EXISTS mem_hash ON memories(hash);
  CREATE INDEX IF NOT EXISTS mem_lessons ON memories(rid) WHERE type = 'lesson_negative' AND deleted_at IS NULL AND superseded_by IS NULL;
  CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, at TEXT NOT NULL, actor TEXT, op TEXT NOT NULL, memory_id TEXT, version INTEGER, detail TEXT, hash TEXT);
  CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(content, entities, tokenize = 'unicode61');
  CREATE VIRTUAL TABLE IF NOT EXISTS mem_vocab USING fts5vocab(mem_fts, 'row');
  CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE IF NOT EXISTS nodes (kind TEXT NOT NULL, id TEXT NOT NULL, label TEXT, at TEXT, PRIMARY KEY (kind, id));
  CREATE TABLE IF NOT EXISTS links (rid INTEGER PRIMARY KEY, a_kind TEXT NOT NULL, a_id TEXT NOT NULL, rel TEXT NOT NULL,
    b_kind TEXT NOT NULL, b_id TEXT NOT NULL, actor TEXT, at TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 1,
    UNIQUE (a_kind, a_id, rel, b_kind, b_id));
  CREATE INDEX IF NOT EXISTS link_a ON links(a_kind, a_id);
  CREATE INDEX IF NOT EXISTS link_b ON links(b_kind, b_id);
  CREATE TABLE IF NOT EXISTS conflicts (id TEXT PRIMARY KEY, at TEXT NOT NULL, peer TEXT, memory_id TEXT, kind TEXT NOT NULL,
    local TEXT, remote TEXT, resolved_at TEXT, resolution TEXT);
`);
// Sync (spec §8): every change to a record's content, scope, verification, supersession or deletion takes the next
// local revision number; installations pull each other's changes since the last revision they saw.
try { db.exec('ALTER TABLE memories ADD COLUMN sync_rev INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
db.exec(`
  CREATE INDEX IF NOT EXISTS mem_rev ON memories(sync_rev);
  INSERT OR IGNORE INTO meta (k, v) VALUES ('rev', '0');
  CREATE TRIGGER IF NOT EXISTS mem_rev_ins AFTER INSERT ON memories BEGIN
    UPDATE meta SET v = CAST(v AS INTEGER) + 1 WHERE k = 'rev';
    UPDATE memories SET sync_rev = (SELECT CAST(v AS INTEGER) FROM meta WHERE k = 'rev') WHERE rid = NEW.rid; END;
  CREATE TRIGGER IF NOT EXISTS mem_rev_upd AFTER UPDATE OF content, scope, verification, superseded_by, deleted_at ON memories BEGIN
    UPDATE meta SET v = CAST(v AS INTEGER) + 1 WHERE k = 'rev';
    UPDATE memories SET sync_rev = (SELECT CAST(v AS INTEGER) FROM meta WHERE k = 'rev') WHERE rid = NEW.rid; END;
`);
/* One transaction. An error undoes it: left open, every later write failed and was lost when the app closed. */
function tx(work) {
  db.exec('BEGIN');
  try { work(); db.exec('COMMIT'); }
  catch (err) { try { db.exec('ROLLBACK'); } catch { /* SQLite has undone it already */ } throw err; }
}
if (db.prepare("SELECT count(*) n FROM memories WHERE sync_rev = 0").get().n) {
  // records from before sync existed get revisions in their original order
  tx(() => {
    const r0 = Number(db.prepare("SELECT v FROM meta WHERE k = 'rev'").get().v);
    const rows = db.prepare('SELECT rid FROM memories WHERE sync_rev = 0 ORDER BY rid').all();
    const up = db.prepare('UPDATE memories SET sync_rev = ? WHERE rid = ?');
    rows.forEach((r, i) => up.run(r0 + i + 1, r.rid));
    db.prepare("UPDATE meta SET v = ? WHERE k = 'rev'").run(String(r0 + rows.length));
  });
}

// Recall by meaning: every memory also gets other words for what it says (synonyms, the wider topic), written once by the
// local model in idle time (mind.js) and searched with half the weight of its own words. No embedding model needed.
db.exec('CREATE TABLE IF NOT EXISTS alt (rid INTEGER PRIMARY KEY, words TEXT NOT NULL)');
db.prepare("INSERT INTO mem_fts (mem_fts, rank) VALUES ('rank', 'bm25(1.0, 0.5)')").run();
export const needAlt = (n = 6) => db.prepare(`SELECT id, content FROM memories WHERE deleted_at IS NULL AND superseded_by IS NULL AND rid NOT IN (SELECT rid FROM alt) ORDER BY rid DESC LIMIT ?`).all(n);
export function setAlt(id, words) {
  const r = db.prepare('SELECT rid, content, entities FROM memories WHERE id = ? AND deleted_at IS NULL').get(id);
  if (!r) return false;
  const own = new Set(String(r.content).toLowerCase().match(/[a-z0-9]{3,}/g) || []);
  const w = [...new Set(String(words).toLowerCase().match(/[a-z0-9][a-z0-9+-]{2,30}/g) || [])].filter((x) => !own.has(x)).slice(0, 24).join(' ');
  db.prepare('INSERT OR REPLACE INTO alt (rid, words) VALUES (?, ?)').run(r.rid, w);
  db.prepare('UPDATE mem_fts SET entities = ? WHERE rowid = ?').run(`${r.entities || ''} ${w}`.trim(), r.rid);
  return true;
}

// daily backup (core.js backupNow): a consistent copy of the whole database, records, events, links and conflicts
export function backupMemoryDb(dir) {
  const dst = path.join(dir, 'memory.db');
  fs.rmSync(dst, { force: true });
  db.exec(`VACUUM INTO '${dst.replace(/'/g, "''")}'`);
  return dst;
}
onBackup(backupMemoryDb);

const INSTALL = (() => {
  const r = db.prepare('SELECT v FROM meta WHERE k = ?').get('installation_id');
  if (r) return r.v;
  const id = 'inst_' + randomBytes(6).toString('hex');
  db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').run('installation_id', id);
  return id;
})();

const now = () => new Date().toISOString();
const sha = (s) => createHash('sha256').update(s).digest('hex');
let lastEvent = (db.prepare('SELECT hash FROM events ORDER BY seq DESC LIMIT 1').get() || {}).hash || '0'.repeat(64);

function event(op, actor, memory_id, version, detail = '') {
  const at = now();
  const h = sha([lastEvent, at, actor, op, memory_id, version, detail].join('|'));
  db.prepare('INSERT INTO events (at, actor, op, memory_id, version, detail, hash) VALUES (?, ?, ?, ?, ?, ?, ?)').run(at, String(actor || ''), op, memory_id || null, version ?? null, String(detail).slice(0, 400), h);
  lastEvent = h;
}

const ENT = /\b([A-Z][A-Za-z0-9.+-]{2,}|[0-9]+(?:\.[0-9]+)?\s?(?:GB|MB|tok\/s|ms|B)|[A-Za-z]:\\[^\s]+|\/[\w./-]+)\b/g;
const entitiesOf = (t) => [...new Set(String(t).match(ENT) || [])].slice(0, 24).join(' ');

function insert(m) {
  const r = db.prepare(`INSERT INTO memories (id, type, scope, project_id, installation_id, created_at, updated_at, source_type, source_ref, actor,
      content, entities, confidence, verification, sensitivity, retention, version, supersedes, hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    m.id, m.type, m.scope, m.project_id || null, INSTALL, m.created_at, m.updated_at, m.source_type, m.source_ref || null, m.actor || null,
    m.content, m.entities, m.confidence ?? null, m.verification, m.sensitivity, m.retention, m.version, m.supersedes || null, sha(m.content));
  db.prepare('INSERT INTO mem_fts (rowid, content, entities) VALUES (?, ?, ?)').run(r.lastInsertRowid, m.content, m.entities);
  return r.lastInsertRowid;
}

// one-time import of the earlier memory.json (and seeds on a fresh install)
(() => {
  if (db.prepare('SELECT v FROM meta WHERE k = ?').get('imported')) return;
  let old = [];
  try { old = JSON.parse(fs.readFileSync(path.join(DATA, 'memory.json'), 'utf8')); } catch { old = SEED.map((s, i) => ({ id: 'seed' + i, ...s, at: now() })); }
  tx(() => {
    for (const o of Array.isArray(old) ? old : []) {
      const text = String(o.text || '').trim();
      if (!text) continue;
      insert({ id: o.id ? String(o.id) : 'mm_' + randomBytes(4).toString('hex'), type: TYPES.includes(o.type) ? o.type : 'fact',
        scope: 'owner_private', created_at: o.at || now(), updated_at: o.at || now(), source_type: 'import', source_ref: 'memory.json', actor: 'import',
        content: text.slice(0, 4000), entities: entitiesOf(text), verification: 'unverified', sensitivity: 'ordinary', retention: 'durable', version: 1 });
    }
    db.prepare('INSERT INTO meta (k, v) VALUES (?, ?)').run('imported', now());
  });
  event('import', 'system', null, null, `${old.length || 0} records from memory.json`);
})();

const live = "deleted_at IS NULL AND superseded_by IS NULL";
const shape = (r) => r && ({ id: r.id, type: r.type, text: r.content, at: r.updated_at, scope: r.scope, verification: r.verification,
  confidence: r.confidence, version: r.version, source: r.source_type, source_ref: r.source_ref, supersedes: r.supersedes, project: r.project_id });

/* ---- the original API ---- */
export const memories = () => db.prepare(`SELECT * FROM memories WHERE ${live} ORDER BY updated_at DESC`).all().map(shape);

export function addMemory(type, text, actor = 'owner', opts = {}) {
  const t = String(text || '').trim();
  if (!t) throw new Error('memory text is required');
  if (/\b(api[_-]?key|password|secret|token)\b\s*[:=]\s*\S{8,}/i.test(t) || /\bsk-[A-Za-z0-9_-]{16,}/.test(t)) throw new Error('secrets are not stored in memory (spec §12): keep them in the vault');
  const dup = db.prepare(`SELECT id FROM memories WHERE hash = ? AND ${live}`).get(sha(t.slice(0, 4000)));
  if (dup) return shape(db.prepare('SELECT * FROM memories WHERE id = ?').get(dup.id));
  const at = now();
  const m = { id: 'mm_' + randomBytes(4).toString('hex'), type: TYPES.includes(type) ? type : 'fact', scope: SCOPES.includes(opts.scope) ? opts.scope : 'owner_private',
    project_id: opts.project || null, created_at: at, updated_at: at, source_type: opts.source || (actor === 'owner' ? 'owner input' : 'agent inference'),
    source_ref: opts.ref || null, actor, content: t.slice(0, 4000), entities: entitiesOf(t), confidence: opts.confidence ?? null,
    verification: VERIFY.includes(opts.verification) ? opts.verification : (actor === 'owner' ? 'owner_confirmed' : 'unverified'),
    sensitivity: opts.sensitivity || 'ordinary', retention: opts.retention || 'durable', version: 1 };
  insert(m);
  event('create', actor, m.id, 1, `${m.type} · ${m.content.slice(0, 80)}`);
  audit(actor, 'memory write', `${m.type} · ${m.content.slice(0, 80)}`);
  return shape(db.prepare('SELECT * FROM memories WHERE id = ?').get(m.id));
}

/* Forget: tombstone + out of the index (history keeps the event, not the text). */
export function deleteMemory(id, actor = 'owner') {
  const r = db.prepare(`SELECT rid, version FROM memories WHERE id = ? AND deleted_at IS NULL`).get(id);
  if (!r) return false;
  db.prepare('UPDATE memories SET deleted_at = ?, content = ?, entities = ? WHERE rid = ?').run(now(), '[forgotten]', '', r.rid);
  db.prepare('DELETE FROM mem_fts WHERE rowid = ?').run(r.rid);
  event('forget', actor, id, r.version);
  audit(actor, 'memory forget', id);
  return true;
}

/* Correct: a new version supersedes the old (spec §13); retrieval prefers the current one. */
export function correctMemory(id, text, actor = 'owner') {
  const old = db.prepare(`SELECT * FROM memories WHERE id = ? AND ${live}`).get(id);
  if (!old) throw new Error('memory not found or already superseded');
  const t = String(text || '').trim();
  if (!t) throw new Error('memory text is required');
  const at = now();
  const m = { ...old, id: 'mm_' + randomBytes(4).toString('hex'), content: t.slice(0, 4000), entities: entitiesOf(t), created_at: at, updated_at: at,
    version: old.version + 1, supersedes: old.id, actor, source_type: 'correction', verification: actor === 'owner' ? 'owner_confirmed' : old.verification };
  tx(() => {
    insert(m);
    db.prepare('UPDATE memories SET superseded_by = ?, updated_at = ? WHERE id = ?').run(m.id, at, old.id);
    db.prepare('DELETE FROM mem_fts WHERE rowid = ?').run(old.rid);
  });
  event('supersede', actor, m.id, m.version, `replaces ${old.id}`);
  audit(actor, 'memory correct', `${old.id} -> ${m.id}`);
  return shape(db.prepare('SELECT * FROM memories WHERE id = ?').get(m.id));
}

export function verifyMemory(id, verification, actor = 'owner') {
  if (!VERIFY.includes(verification)) throw new Error('verification must be one of ' + VERIFY.join(', '));
  const r = db.prepare(`UPDATE memories SET verification = ?, updated_at = ? WHERE id = ? AND ${live}`).run(verification, now(), id);
  if (r.changes) event('verify', actor, id, null, verification);
  return r.changes > 0;
}

export function scopeMemory(id, scope, actor = 'owner') {
  if (!SCOPES.includes(scope)) throw new Error('scope must be one of ' + SCOPES.join(', '));
  const r = db.prepare(`UPDATE memories SET scope = ?, updated_at = ? WHERE id = ? AND ${live}`).run(scope, now(), id);
  if (r.changes) { event('scope', actor, id, null, scope); audit(actor, 'memory scope', `${id} -> ${scope}`); }
  return r.changes > 0;
}

/* "Show why you remember this": provenance, scope and the version chain. */
export function whyMemory(id) {
  const r = db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
  if (!r) return null;
  const chain = [];
  let cur = r;
  while (cur && cur.supersedes && chain.length < 32) { cur = db.prepare('SELECT * FROM memories WHERE id = ?').get(cur.supersedes); if (cur) chain.push(shape(cur)); }
  const events = db.prepare('SELECT at, actor, op, version, detail FROM events WHERE memory_id = ? ORDER BY seq').all(id);
  return { ...shape(r), actor: r.actor, installation: r.installation_id, created_at: r.created_at, uses: r.uses, last_used: r.last_used, history: chain, events };
}

export const exportMemories = () => ({ installation: INSTALL, exported_at: now(), records: db.prepare('SELECT * FROM memories WHERE deleted_at IS NULL ORDER BY rid').all(),
  events: db.prepare('SELECT * FROM events ORDER BY seq').all() });

export const memoryEvents = (limit = 50) => db.prepare('SELECT * FROM events ORDER BY seq DESC LIMIT ?').all(Math.max(1, Math.min(1000, limit)));

export function memoryStats() {
  const c = (w) => db.prepare(`SELECT count(*) n FROM memories WHERE ${w}`).get().n;
  return { live: c(live), superseded: c('superseded_by IS NOT NULL'), forgotten: c('deleted_at IS NOT NULL'), events: db.prepare('SELECT count(*) n FROM events').get().n, installation: INSTALL };
}

/* Fold exact and near-exact duplicates (same words): the older copy is superseded by the newer, nothing is lost. */
let foldedAt = -1;      // the revision of the last time: without a change since then there is nothing to find
export function foldMemories() {
  if (syncRev() === foldedAt) return 0;
  const rows = db.prepare(`SELECT rid, id, content FROM memories WHERE ${live} ORDER BY updated_at DESC`).all();
  const seen = new Map();
  let folded = 0;
  tx(() => {
    for (const r of rows) {
      const key = String(r.content).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const keep = seen.get(key);
      if (keep) {
        db.prepare('UPDATE memories SET superseded_by = ? WHERE rid = ?').run(keep, r.rid);
        db.prepare('DELETE FROM mem_fts WHERE rowid = ?').run(r.rid);
        folded++;
      } else seen.set(key, r.id);
    }
  });
  foldedAt = syncRev();
  if (folded) event('fold', 'system', null, null, `${folded} duplicates`);
  return folded;
}

/* ---- recall: FTS5 BM25 + recency + verification + use, bounded and deduplicated ---- */
const STOP = new Set('the a an and or of to in on for with is are was be it this that i you we my me at by from as do does how what why can will would should could please about into your our'.split(' '));
// light stemming for prefix search: "abliterate" / "abliteration" / "abliterated" all meet at "abliterat*"
const SUF = ['ations', 'ation', 'ings', 'ing', 'ions', 'ion', 'ers', 'er', 'ed', 'es', 'ly', 's', 'e', 'y'];
const stem = (w) => { for (const s of SUF) if (w.endsWith(s) && w.length - s.length >= 4) return w.slice(0, -s.length); return w; };
const terms = (s) => [...new Set(String(s).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w)).map(stem))].slice(0, 24);
const TYPE_W = { skill: 1.15, procedural: 1.15, preference: 1.1, fact: 1.05, semantic: 1.05, project: 1.05, episode: 0.9, operational: 0.85, model: 0.9, agent: 0.9 };
const VER_W = { owner_confirmed: 1.25, tool_verified: 1.2, corroborated: 1.1, unverified: 1.0, disputed: 0.5 };

export function recall(query, n = 6, opts = {}) {
  const q = terms(query);
  if (!q.length || n <= 0) return [];
  let rows;
  try {
    // Words in more than a fifth of all memories carry little signal and make ranking score everything:
    // rank by the rare words; if every word is common, rank only the most recent matches.
    const N = Math.max(1, db.prepare('SELECT count(*) n FROM mem_fts_docsize').get().n);      // one row per memory; counting mem_fts itself reads every text
    const dfq = db.prepare('SELECT max(doc) d FROM mem_vocab WHERE term >= ? AND term < ?');
    const rare = q.filter((w) => { const r = dfq.get(w, w + '\uffff'); return !r || !r.d || r.d / N < 0.2; });
    if (rare.length) {
      rows = db.prepare(`SELECT m.*, f.rank AS rank FROM (SELECT rowid, rank FROM mem_fts WHERE mem_fts MATCH ? ORDER BY rank LIMIT ?) f
        JOIN memories m ON m.rid = f.rowid`).all(rare.map((w) => `"${w}"*`).join(' OR '), Math.max(24, n * 4));
    }
    if (!rows || !rows.length) {
      rows = db.prepare(`SELECT m.*, f.rank AS rank FROM (SELECT rowid, bm25(mem_fts) AS rank FROM mem_fts WHERE mem_fts MATCH ? ORDER BY rowid DESC LIMIT 200) f
        JOIN memories m ON m.rid = f.rowid ORDER BY f.rank LIMIT ?`).all(q.map((w) => `"${w}"*`).join(' OR '), Math.max(24, n * 4));
    }
  } catch { return []; }
  const scopes = opts.scopes ? new Set(opts.scopes) : null;
  // an agent never sees another agent's private working memory or another session's scratch (spec §3.3)
  // what did not work comes on its own (tethers.js) or when somebody searches for it, never among the things that are true
  const allowed = (r) => (opts.negative || r.type !== 'lesson_negative') && (!scopes || scopes.has(r.scope)) && (!opts.agent || r.scope !== 'agent_private' || r.actor === opts.agent);
  const t0 = Date.now();
  const scored = rows.filter(allowed).map((r) => {
    const ageDays = Math.max(0, (t0 - Date.parse(r.updated_at)) / 864e5);
    const s = (-r.rank) * (TYPE_W[r.type] || 1) * (VER_W[r.verification] || 1) * (1 + 0.5 / (1 + ageDays / 30)) * (1 + Math.min(0.3, (r.uses || 0) * 0.02));
    return { r, s };
  }).sort((a, b) => b.s - a.s);
  const out = [], seenKeys = new Set();
  for (const { r } of scored) {
    const key = terms(r.content).slice(0, 8).join(' ');
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    out.push(r);
    if (out.length >= n) break;
  }
  // one hop along the graph: memories consolidated from, derived from or linked to a hit come along when there is room
  if (out.length && out.length < n + Math.ceil(n / 2) && opts.graph !== false) {
    const have = new Set(out.map((r) => r.id));
    // each side by its own index: as one OR, SQLite went through the links of all memories for every hit
    const nb = db.prepare(`SELECT m.* FROM (SELECT a_id, rel, b_id, b_id AS other FROM links WHERE a_kind = 'memory' AND a_id = ? AND b_kind = 'memory'
        UNION SELECT a_id, rel, b_id, a_id FROM links WHERE b_kind = 'memory' AND b_id = ? AND +a_kind = 'memory') l
      CROSS JOIN memories m ON m.id = l.other WHERE m.${live.replace(/ AND /g, ' AND m.')} ORDER BY l.a_id, l.rel, l.b_id LIMIT 4`);
    for (const r of [...out]) {
      for (const x of nb.all(r.id, r.id)) {
        if (have.has(x.id) || !allowed(x) || out.length >= n + Math.ceil(n / 2)) continue;
        have.add(x.id); out.push(x);
      }
    }
  }
  for (const r of out) usesQ.set(r.rid, (usesQ.get(r.rid) || 0) + 1);
  if (out.length && !usesT) usesT = setTimeout(() => { try { flushUses(); } catch (err) { console.warn('memory use counts:', err.message); } }, 2000).unref?.() || true;      // they stay queued for the next time
  return out.map(shape);
}

/* What did not work, newest first (tethers.js). alike: how much of the shorter text's words both share, 0 to 1. */
export const lessons = (n = 400) => db.prepare(`SELECT * FROM memories INDEXED BY mem_lessons WHERE type = 'lesson_negative' AND ${live} ORDER BY rid DESC LIMIT ?`).all(n).map(shape);
// a request is held against up to 400 lessons each time, and the lessons stay the same: their words are kept
const wordsOf = new Map();
function termsKept(s) {
  const k = String(s);
  let t = wordsOf.get(k);
  if (!t) { if (wordsOf.size >= 1000) wordsOf.clear(); t = terms(k); if (k.length <= 2000) wordsOf.set(k, t); }
  return t;
}
export function alike(a, b) {
  const [x, y] = [termsKept(a), termsKept(b)], both = x.filter((w) => y.includes(w)).length;
  return both < 2 ? 0 : both / Math.min(x.length, y.length);
}

// usage counts are written in the background (a recall never waits on a disk write)
const usesQ = new Map();
let usesT = null;
function flushUses() {
  usesT = null;
  if (!usesQ.size) return;
  const stamp = now();
  const up = db.prepare('UPDATE memories SET uses = uses + ?, last_used = ? WHERE rid = ?');
  tx(() => {
    for (const [rid, n] of usesQ) up.run(n, stamp, rid);
  });
  usesQ.clear();
}
process.on('exit', () => { try { flushUses(); } catch { /* closing */ } });

/* Private memory (Matrix → Memory): memories are only shown to models that
   run on this PC — never to cloud bays or network peers. */
export const isLocalSource = (src) => !src || src === 'main' || src === 'host' || src === 'seravex' || src === 'bay:local' || src === 'auto' || String(src).startsWith('ep:');

export let lastRecall = [];
export const forgetRecall = () => { lastRecall = []; };
export function recallBlock(query, n = 6, budget = Number(knobs.settings?.memory_budget ?? 2400), opts = {}) {
  const hits = recall(query, n, opts);
  lastRecall = hits.map((m) => m.id);
  if (!hits.length) return '';
  let used = 0;
  const lines = [];
  for (const m of hits) {
    const flag = m.verification === 'disputed' ? ' (disputed)' : m.verification === 'unverified' && m.source !== 'owner input' ? ' (unverified)' : '';
    const line = `- (${m.type}) ${m.text}${flag}`;
    if (used + line.length > budget && lines.length) break;
    lines.push(line); used += line.length;
  }
  return 'Things you remember about this owner and machine (use when relevant):\n' + lines.join('\n');
}

/* Matrix: Fold duplicates. Every 30 minutes near-identical memories are merged (the older copy is superseded). */
setInterval(() => { try { if (knobs.settings?.fold_duplicates !== false) foldMemories(); } catch {} }, 30 * 60_000).unref();

/* ---------------------------------------------------------------- Moebius-DNA graph (spec §2A)
   Two strands that twist through each other: CONTINUITY (memories, owner, chats, evidence, projects) and EVOLUTION
   (agents, tasks, tools, skills, experiments, models, nodes). Typed links record how knowledge informed action and
   how action came back as knowledge. Links only ever add; nothing here changes a memory or its permissions. */
export const STRAND = { memory: 'continuity', owner: 'continuity', chat: 'continuity', evidence: 'continuity', project: 'continuity',
  agent: 'evolution', task: 'evolution', tool: 'evolution', skill: 'evolution', experiment: 'evolution', model: 'evolution', node: 'evolution' };
const upNode = db.prepare('INSERT INTO nodes (kind, id, label, at) VALUES (?, ?, ?, ?) ON CONFLICT(kind, id) DO UPDATE SET label = excluded.label, at = excluded.at');
const upLink = db.prepare(`INSERT INTO links (a_kind, a_id, rel, b_kind, b_id, actor, at) VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(a_kind, a_id, rel, b_kind, b_id) DO UPDATE SET n = n + 1, at = excluded.at`);
export function graphNode(kind, id, label) {
  if (!kind || !id) return;
  try { upNode.run(String(kind), String(id), String(label || id).slice(0, 120), now()); } catch { /* best effort */ }
}
export function graphLink(aKind, aId, rel, bKind, bId, actor = 'system') {
  if (!aId || !bId) return;
  try { upLink.run(String(aKind), String(aId), String(rel), String(bKind), String(bId), String(actor), now()); } catch { /* best effort */ }
}
/* The graph for the Memory view: the most used / newest memories, everything linked to them, and the links. */
export function memoryGraph(limit = 260) {
  const mems = db.prepare(`SELECT id, type, content, verification, scope, uses, updated_at, supersedes FROM memories WHERE ${live}
    ORDER BY uses DESC, updated_at DESC LIMIT ?`).all(Math.max(20, Math.min(2000, limit)));
  const ids = new Set(mems.map((m) => m.id));
  const nodes = mems.map((m) => ({ kind: 'memory', id: m.id, label: m.content.slice(0, 120), type: m.type, verification: m.verification,
    scope: m.scope, uses: m.uses, at: m.updated_at, strand: 'continuity' }));
  const linkRows = db.prepare('SELECT a_kind, a_id, rel, b_kind, b_id, n, at FROM links ORDER BY at DESC LIMIT 4000').all()
    .filter((l) => (l.a_kind !== 'memory' || ids.has(l.a_id)) && (l.b_kind !== 'memory' || ids.has(l.b_id)));
  const need = new Map();
  for (const l of linkRows) for (const [k, i] of [[l.a_kind, l.a_id], [l.b_kind, l.b_id]]) if (k !== 'memory') need.set(k + '|' + i, [k, i]);
  const lab = db.prepare('SELECT label, at FROM nodes WHERE kind = ? AND id = ?');
  for (const [k, i] of need.values()) {
    const r = lab.get(k, i) || {};
    nodes.push({ kind: k, id: i, label: r.label || i, at: r.at || null, strand: STRAND[k] || 'evolution' });
  }
  const edges = linkRows.map((l) => ({ a: l.a_kind + ':' + l.a_id, b: l.b_kind + ':' + l.b_id, rel: l.rel, n: l.n }));
  for (const m of mems) if (m.supersedes) edges.push({ a: 'memory:' + m.id, b: 'memory:' + m.supersedes, rel: 'supersedes', n: 1 });
  const by = (k) => nodes.filter((x) => x.kind === k).length;
  return { nodes, edges, stats: { memories: mems.length, agents: by('agent'), tasks: by('task'), tools: by('tool'), skills: by('skill'), links: edges.length } };
}

/* ---- Moebius crossing: knowledge -> the capabilities that acted on it (evolution strand) ----
   For the memories a recall found: which tools, skills and agents worked with them before, and how often. */
export function capabilitiesFor(memIds, limit = 6) {
  if (!memIds?.length) return [];
  // CROSS JOIN: from the memory to its tasks. Left to choose, SQLite started with every task there ever was
  const q = db.prepare(`SELECT l2.b_kind AS kind, l2.b_id AS id, count(*) AS n FROM links l1
    CROSS JOIN links l2 ON l2.a_kind = 'task' AND l2.a_id = l1.b_id AND l2.rel = 'used'
    WHERE l1.a_kind = 'memory' AND l1.a_id = ? AND l1.rel = 'informed' AND l1.b_kind = 'task' GROUP BY l2.b_kind, l2.b_id`);
  const qa = db.prepare(`SELECT l2.a_id AS id, count(*) AS n FROM links l1
    CROSS JOIN links l2 ON l2.b_kind = 'task' AND l2.b_id = l1.b_id AND l2.rel = 'ran' AND +l2.a_kind = 'agent'
    WHERE l1.a_kind = 'memory' AND l1.a_id = ? AND l1.rel = 'informed' GROUP BY l2.a_id`);
  const acc = new Map();
  for (const id of memIds) {
    for (const r of q.all(id)) acc.set(r.kind + '|' + r.id, (acc.get(r.kind + '|' + r.id) || 0) + r.n);
    for (const r of qa.all(id)) acc.set('agent|' + r.id, (acc.get('agent|' + r.id) || 0) + r.n);
  }
  return [...acc.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([k, n]) => { const [kind, id] = k.split('|'); return { kind, id, n }; });
}

/* ---- Galaxy: memories self-organise into branches (spiral arms) around the owner nucleus ----
   A branch forms around a distinctive term shared by at least 3 memories; each memory joins its strongest branch.
   Branches are nodes with an id, a label, a parent (the nucleus) and members; recall favours a hit's own branch. */
export function growBranches() {
  const rows = db.prepare(`SELECT id, content, entities FROM memories WHERE ${live}`).all();
  if (rows.length < 6) return 0;
  const N = rows.length, df = new Map(), per = new Map();
  for (const r of rows) {
    const t = new Set(terms(r.content + ' ' + (r.entities || '')).filter((w) => w.length > 3));
    per.set(r.id, t);
    for (const w of t) df.set(w, (df.get(w) || 0) + 1);
  }
  const score = (w) => { const d = df.get(w) || 0; return d >= 3 && d <= Math.max(6, N * 0.3) ? Math.log(N / d) * Math.sqrt(d) : 0; };
  graphNode('owner', 'nucleus', 'Owner nucleus');
  const del = db.prepare("DELETE FROM links WHERE a_kind = 'memory' AND a_id = ? AND rel = 'in' AND b_kind = 'branch'");
  let placed = 0;
  tx(() => {
    for (const r of rows) {
      let best = null, bs = 0;
      for (const w of per.get(r.id)) { const sc = score(w); if (sc > bs) { bs = sc; best = w; } }
      del.run(r.id);
      if (!best) continue;
      upNode.run('branch', best, best + ' arm', now());
      upLink.run('owner', 'nucleus', 'arm', 'branch', best, 'galaxy', now());
      upLink.run('memory', r.id, 'in', 'branch', best, 'galaxy', now());
      placed++;
    }
  });
  db.prepare("DELETE FROM links WHERE a_kind = 'owner' AND rel = 'arm' AND b_id NOT IN (SELECT DISTINCT b_id FROM links WHERE rel = 'in' AND b_kind = 'branch')").run();
  return placed;
}
export const branchOf = (id) => (db.prepare("SELECT b_id FROM links WHERE a_kind = 'memory' AND a_id = ? AND rel = 'in' AND b_kind = 'branch'").get(id) || {}).b_id || null;
export const branchMates = (branch, limit = 3) => branch ? db.prepare(`SELECT m.* FROM links l JOIN memories m ON m.id = l.a_id
  WHERE l.rel = 'in' AND l.b_kind = 'branch' AND l.b_id = ? AND m.type != 'lesson_negative' AND m.deleted_at IS NULL AND m.superseded_by IS NULL ORDER BY m.uses DESC, m.updated_at DESC LIMIT ?`).all(branch, limit).map(shape) : [];

/* ---- Inversion back into memory: episodes waiting to be consolidated into durable knowledge ---- */
export const unconsolidated = (n = 10) => db.prepare(`SELECT m.id, m.content FROM memories m WHERE m.type = 'episode' AND m.deleted_at IS NULL AND m.superseded_by IS NULL AND m.source_type NOT IN ('gemini memory', 'claude memory')
  AND NOT EXISTS (SELECT 1 FROM links l WHERE l.a_kind = 'memory' AND l.a_id = m.id AND l.rel = 'consolidated') ORDER BY m.created_at LIMIT ?`).all(n);
export function markConsolidated(ids, into = []) {
  for (const id of ids) {
    if (!into.length) graphLink('memory', id, 'consolidated', 'evidence', 'pass', 'consolidator');
    for (const m of into) graphLink('memory', id, 'consolidated', 'memory', m, 'consolidator');
  }
}

/* The block agents and chats get: knowledge (continuity) + what acted on it before (evolution) + its arm. */
export function mobiusBlock(query, n = 6, budgetOrOpts, maybeOpts) {
  const isObj = budgetOrOpts && typeof budgetOrOpts === 'object';
  const budget = isObj ? undefined : budgetOrOpts;
  const opts = isObj ? budgetOrOpts : (maybeOpts || {});
  const block = recallBlock(query, n, budget, opts);
  if (!block) return '';
  const scopes = opts.scopes ? new Set(opts.scopes) : null;
  const okMate = (m) => (opts.negative || m.type !== 'lesson_negative') && (!scopes || scopes.has(m.scope)) && (!opts.agent || m.scope !== 'agent_private' || m.actor === opts.agent);
  const ids = [...lastRecall];
  const extra = [];
  const arm = branchOf(ids[0]);
  if (arm) for (const m of branchMates(arm, 3)) if (!ids.includes(m.id) && okMate(m)) { extra.push(`- (${m.type}, ${arm} arm) ${m.text}`); ids.push(m.id); }
  const caps = capabilitiesFor(lastRecall);
  lastRecall = ids;
  const capLine = caps.length ? `\nWhat has worked with this knowledge before: ${caps.map((c) => `${c.kind} ${c.id} (${c.n}x)`).join(', ')}` : '';
  return block + (extra.length ? '\n' + extra.join('\n') : '') + capLine;
}


/* ---- sync between the owner's installations (spec §8) ----
   Pull model: each installation asks a paired one for its changes since the last revision it saw, applies them
   idempotently (replaying a batch changes nothing), verifies each record's content hash, and records a conflict
   instead of overwriting when both sides changed the same record differently since the last sync. */
export const SYNC_FIELDS = ['id', 'type', 'scope', 'project_id', 'installation_id', 'created_at', 'updated_at', 'source_type', 'source_ref', 'actor',
  'content', 'entities', 'confidence', 'verification', 'sensitivity', 'retention', 'version', 'supersedes', 'superseded_by', 'hash', 'deleted_at', 'sync_rev'];
export const SYNC_NEVER = new Set(['installation', 'session', 'agent_private', 'system']);   // these stay on the installation that made them

export const syncRev = () => Number(db.prepare("SELECT v FROM meta WHERE k = 'rev'").get().v);
export const installationId = () => INSTALL;

export function memoryChanges(since = 0, scopes = ['shared', 'project'], limit = 500) {
  const ok = [...new Set(scopes)].filter((s) => SCOPES.includes(s) && !SYNC_NEVER.has(s));
  const lim = Math.max(1, Math.min(2000, Number(limit) || 500));
  const rows = ok.length ? db.prepare(`SELECT ${SYNC_FIELDS.join(', ')} FROM memories WHERE sync_rev > ? AND scope IN (${ok.map(() => '?').join(',')})
    ORDER BY sync_rev LIMIT ?`).all(Number(since) || 0, ...ok, lim) : [];
  const rev = rows.length === lim ? rows[rows.length - 1].sync_rev : syncRev();
  return { installation: INSTALL, rev, more: rows.length === lim, records: rows };
}

const pick = (r) => r && Object.fromEntries(['id', 'scope', 'verification', 'content', 'version', 'updated_at', 'deleted_at', 'superseded_by', 'installation_id'].map((k) => [k, r[k]]));
function conflict(peer, memory_id, kind, local, remote) {
  const exists = db.prepare('SELECT id FROM conflicts WHERE memory_id = ? AND kind = ? AND resolved_at IS NULL').get(memory_id, kind);
  if (exists) return false;
  const id = 'cf_' + randomBytes(5).toString('hex');
  db.prepare('INSERT INTO conflicts (id, at, peer, memory_id, kind, local, remote) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, now(), peer, memory_id, kind, JSON.stringify(pick(local)), JSON.stringify(pick(remote)));
  event('conflict', `peer:${peer}`, memory_id, null, kind);
  return true;
}

/* Applies a batch from memoryChanges of another installation. lastSync = when this pair last synced (ISO):
   a local change after it plus a different remote change = conflict. */
export function applyRemote(records, peer = 'peer', lastSync = '') {
  const res = { added: 0, updated: 0, forgotten: 0, superseded: 0, conflicts: 0, rejected: 0, same: 0 };
  const get = db.prepare('SELECT * FROM memories WHERE id = ?');
  db.exec('BEGIN');
  try {
    for (const r of Array.isArray(records) ? records : []) {
      if (!r || typeof r.id !== 'string' || !SCOPES.includes(r.scope) || SYNC_NEVER.has(r.scope)) { res.rejected++; continue; }
      if (!r.deleted_at && sha(String(r.content)) !== r.hash) { res.rejected++; continue; }   // altered in transit or at the source
      const loc = get.get(r.id);
      if (!loc) {
        const ins = db.prepare(`INSERT INTO memories (id, type, scope, project_id, installation_id, created_at, updated_at, source_type, source_ref, actor,
            content, entities, confidence, verification, sensitivity, retention, version, supersedes, hash, deleted_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          r.id, TYPES.includes(r.type) ? r.type : 'fact', r.scope, r.project_id ?? null, r.installation_id || peer, r.created_at || now(), r.updated_at || now(),
          r.source_type || 'sync', r.source_ref ?? null, r.actor ?? null, String(r.content).slice(0, 4000), r.entities || '', r.confidence ?? null,
          VERIFY.includes(r.verification) ? r.verification : 'unverified', r.sensitivity || 'ordinary', r.retention || 'durable', Number(r.version) || 1, r.supersedes ?? null, r.hash, r.deleted_at ?? null);
        const live_ = !r.deleted_at && !r.superseded_by;
        if (live_) db.prepare('INSERT INTO mem_fts (rowid, content, entities) VALUES (?, ?, ?)').run(ins.lastInsertRowid, String(r.content).slice(0, 4000), r.entities || '');
        if (r.superseded_by) { db.prepare('UPDATE memories SET superseded_by = ? WHERE rid = ?').run(r.superseded_by, ins.lastInsertRowid); }
        res.added++;
        event('sync-in', `peer:${peer}`, r.id, r.version, `${r.type} · ${String(r.content).slice(0, 60)}`);
        if (r.supersedes && live_) {
          const old = get.get(r.supersedes);
          if (old && !old.superseded_by && !old.deleted_at) {
            db.prepare('UPDATE memories SET superseded_by = ? WHERE rid = ?').run(r.id, old.rid);
            db.prepare('DELETE FROM mem_fts WHERE rowid = ?').run(old.rid);
            res.superseded++;
          } else if (old && old.superseded_by && old.superseded_by !== r.id) {
            const other = get.get(old.superseded_by);
            if (other && !other.deleted_at && !other.superseded_by) {   // the same fact corrected on both installations
              if (conflict(peer, old.id, 'parallel-correction', other, r)) res.conflicts++;
            }
          }
        }
        continue;
      }
      // known record: tombstones win (forgetting is never undone by a sync)
      if (r.deleted_at && !loc.deleted_at) {
        db.prepare('UPDATE memories SET deleted_at = ?, content = ?, entities = ? WHERE rid = ?').run(r.deleted_at, '[forgotten]', '', loc.rid);
        db.prepare('DELETE FROM mem_fts WHERE rowid = ?').run(loc.rid);
        event('forget', `peer:${peer}`, r.id, loc.version, 'synced');
        res.forgotten++; continue;
      }
      if (loc.deleted_at) { res.same++; continue; }
      let changed = false;
      if (r.superseded_by && !loc.superseded_by) {
        db.prepare('UPDATE memories SET superseded_by = ? WHERE rid = ?').run(r.superseded_by, loc.rid);
        db.prepare('DELETE FROM mem_fts WHERE rowid = ?').run(loc.rid);
        res.superseded++; changed = true;
      } else if (r.superseded_by && loc.superseded_by && r.superseded_by !== loc.superseded_by) {
        const a = get.get(loc.superseded_by), b = get.get(r.superseded_by);
        if (a && b && conflict(peer, r.id, 'parallel-correction', a, b)) res.conflicts++;
      }
      const diff = ['scope', 'verification'].filter((k) => r[k] !== loc[k] && (k !== 'scope' || SCOPES.includes(r[k])) && (k !== 'verification' || VERIFY.includes(r[k])));
      if (diff.length) {
        const localNewer = lastSync && loc.updated_at > lastSync;
        if (localNewer && r.updated_at > lastSync) {
          if (conflict(peer, r.id, 'field-edit:' + diff.join('+'), loc, r)) res.conflicts++;
        } else if (!localNewer || r.updated_at > loc.updated_at) {
          const set = diff.map((k) => `${k} = ?`).join(', ');
          db.prepare(`UPDATE memories SET ${set}, updated_at = ? WHERE rid = ?`).run(...diff.map((k) => r[k]), r.updated_at || now(), loc.rid);
          event('sync-update', `peer:${peer}`, r.id, loc.version, diff.map((k) => `${k}=${r[k]}`).join(' '));
          changed = true;
        }
      }
      if (changed) res.updated++; else res.same++;
    }
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  return res;
}

export const memoryConflicts = (all = false) => db.prepare(`SELECT * FROM conflicts ${all ? '' : 'WHERE resolved_at IS NULL'} ORDER BY at DESC LIMIT 200`).all()
  .map((c) => ({ ...c, local: JSON.parse(c.local || 'null'), remote: JSON.parse(c.remote || 'null') }));

/* Owner resolution: keep 'local' or 'remote'. A parallel correction supersedes the losing version (history kept);
   a field edit takes the chosen side's values. */
export function resolveConflict(id, keep, actor = 'owner') {
  const c = db.prepare('SELECT * FROM conflicts WHERE id = ? AND resolved_at IS NULL').get(id);
  if (!c) throw new Error('conflict not found or already resolved');
  if (!['local', 'remote'].includes(keep)) throw new Error("keep must be 'local' or 'remote'");
  const L = JSON.parse(c.local), R = JSON.parse(c.remote);
  const win = keep === 'local' ? L : R, lose = keep === 'local' ? R : L;
  db.exec('BEGIN');
  try {
    if (c.kind === 'parallel-correction') {
      const loser = db.prepare('SELECT rid FROM memories WHERE id = ? AND superseded_by IS NULL AND deleted_at IS NULL').get(lose.id);
      if (loser) {
        db.prepare('UPDATE memories SET superseded_by = ?, updated_at = ? WHERE rid = ?').run(win.id, now(), loser.rid);
        db.prepare('DELETE FROM mem_fts WHERE rowid = ?').run(loser.rid);
      }
    } else {
      db.prepare('UPDATE memories SET scope = ?, verification = ?, updated_at = ? WHERE id = ?').run(win.scope, win.verification, now(), c.memory_id);
    }
    db.prepare('UPDATE conflicts SET resolved_at = ?, resolution = ? WHERE id = ?').run(now(), keep, id);
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  event('conflict-resolved', actor, c.memory_id, null, `${c.kind} · kept ${keep}`);
  audit(actor, 'memory conflict resolved', `${c.memory_id} · kept ${keep}`);
  return true;
}
