/* The library: everything too long for the model's window, kept word for word and searchable.

   The models were trained to read 262,144 tokens at most, and reading more than a few thousand costs time on every
   reply. So long chats, pasted texts, files and researched web pages are stored here in full (SQLite on the NVMe, any
   size: a million tokens is about 4 MB) and, for each question, the passages that match it are placed in the window
   exactly as written, with where they came from. Nothing is summarised away: a detail from the first page of a long
   conversation can be quoted a million tokens later.

   Separate from the memory core (memory.js): memory holds short facts that were learned, the library holds sources. */
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DATA } from './core.js';

const db = new DatabaseSync(path.join(DATA, 'library.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA busy_timeout = 1000;
  CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT, source TEXT, conv TEXT, chars INTEGER NOT NULL, at TEXT NOT NULL, hash TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS docs_conv ON docs(conv);
  CREATE UNIQUE INDEX IF NOT EXISTS docs_once ON docs(hash, conv);
  CREATE TABLE IF NOT EXISTS parts (rid INTEGER PRIMARY KEY, doc TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS parts_doc ON parts(doc, seq);
  CREATE VIRTUAL TABLE IF NOT EXISTS parts_fts USING fts5(text, title, tokenize = 'porter unicode61');
`);
const KINDS = ['chat', 'paste', 'web', 'file', 'note'];
const STOP = new Set('the a an and or of to in on for with is are was were be been it this that these those i you we they he she my me your our at by from as do does did how what when where which who why can will would should could about into have has had not no yes but if then than so there here their them his her its any some all just like get got tell give say said please'.split(' '));
const words = (s) => [...new Set((String(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length > 1 && !STOP.has(w)))];

/* About 1,400 characters a passage, cut at a paragraph, line or sentence end; a small overlap keeps a thought together. */
export function split(text, size = 1400, overlap = 160) {
  const t = String(text).replace(/\r\n/g, '\n');
  const out = [];
  for (let i = 0; i < t.length;) {
    let end = Math.min(t.length, i + size);
    if (end < t.length) {
      const w = t.slice(i + Math.floor(size * 0.55), end);
      const cut = Math.max(w.lastIndexOf('\n\n'), w.lastIndexOf('\n') - 40, w.lastIndexOf('. ') - 80);
      if (cut > 0) end = i + Math.floor(size * 0.55) + cut + 1;
    }
    const p = t.slice(i, end).trim();
    if (p) out.push(p);
    if (end >= t.length) break;
    i = Math.max(i + 1, end - overlap);
  }
  return out;
}

/* Stores a text once (the same text in the same conversation is not stored twice). Returns { id, parts, chars, known }. */
export function addDoc({ kind = 'note', title = '', source = '', conv = '', text = '' }) {
  const t = String(text).trim();
  if (!t) return null;
  const hash = createHash('sha256').update(t).digest('hex');
  const old = db.prepare('SELECT id, chars FROM docs WHERE hash = ? AND conv = ?').get(hash, String(conv || ''));
  if (old) return { id: old.id, chars: old.chars, known: true };
  const id = 'lb_' + randomBytes(5).toString('hex');
  const ps = split(t);
  db.exec('BEGIN');
  try {
    db.prepare('INSERT INTO docs VALUES (?,?,?,?,?,?,?,?)').run(id, KINDS.includes(kind) ? kind : 'note', String(title).slice(0, 300), String(source).slice(0, 1000), String(conv || ''), t.length, new Date().toISOString(), hash);
    const a = db.prepare('INSERT INTO parts (doc, seq, text) VALUES (?,?,?)'), b = db.prepare('INSERT INTO parts_fts (rowid, text, title) VALUES (?,?,?)');
    ps.forEach((p, i) => { const r = a.run(id, i, p); b.run(r.lastInsertRowid, p, String(title).slice(0, 300)); });
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { id, parts: ps.length, chars: t.length };
}

/* Passages that match, best first. Ranked by BM25, then by how many of the asked words a passage really has.
   conv: only this conversation · kinds: only these kinds · docs: only these ids */
export function searchLibrary(query, { n = 8, conv, kinds, docs, minCover = 0 } = {}) {
  const q = words(query).slice(0, 32);
  if (!q.length) return [];
  const where = [], args = [q.map((w) => `"${w}"`).join(' OR ')];
  if (conv !== undefined) { where.push('d.conv = ?'); args.push(String(conv || '')); }
  if (kinds?.length) { where.push(`d.kind IN (${kinds.map(() => '?').join(',')})`); args.push(...kinds); }
  if (docs?.length) { where.push(`d.id IN (${docs.map(() => '?').join(',')})`); args.push(...docs); }
  const rows = db.prepare(`SELECT p.rid, p.doc, p.seq, p.text, d.title, d.source, d.kind, d.at, bm25(parts_fts, 1.0, 0.6) AS b
    FROM parts_fts JOIN parts p ON p.rid = parts_fts.rowid JOIN docs d ON d.id = p.doc
    WHERE parts_fts MATCH ? ${where.length ? 'AND ' + where.join(' AND ') : ''} ORDER BY b LIMIT 80`).all(...args);
  if (!rows.length) return [];
  const best = -rows[0].b || 1;
  const stem = (w) => (w.length > 5 ? w.slice(0, 5) : w);
  return rows.map((r) => {
    const have = new Set((r.text + ' ' + r.title).toLowerCase().match(/[\p{L}\p{N}]+/gu)?.map(stem) || []);
    const cover = q.filter((w) => have.has(stem(w))).length / q.length;
    return { ...r, cover, score: 0.5 * (-r.b / best) + 0.5 * cover };
  }).filter((r) => r.cover >= minCover).sort((x, y) => y.score - x.score).slice(0, n);
}

/* The matching passages as one block for the window, whole passages in reading order, within a budget of characters. */
export function passages(query, { budget = 9000, ...opts } = {}) {
  const hits = searchLibrary(query, { n: 14, ...opts });
  const take = []; let used = 0;
  for (const h of hits) { if (used + h.text.length > budget) continue; take.push(h); used += h.text.length; }
  const order = [...new Set(take.map((h) => h.doc))];
  return { hits: take, text: order.map((d) => {
    const mine = take.filter((h) => h.doc === d).sort((a, b) => a.seq - b.seq);
    return `[${mine[0].title || mine[0].kind}${mine[0].source ? ` · ${mine[0].source}` : ''} · ${mine[0].at.slice(0, 10)}]\n${mine.map((h) => h.text).join('\n[…]\n')}`;
  }).join('\n\n') };
}

/* Part of a stored text in order (for reading on). */
export function readDoc(id, from = 0, count = 8) {
  const d = db.prepare('SELECT * FROM docs WHERE id = ?').get(String(id));
  if (!d) return null;
  const rows = db.prepare('SELECT seq, text FROM parts WHERE doc = ? AND seq >= ? ORDER BY seq LIMIT ?').all(d.id, Math.max(0, Number(from) || 0), Math.min(40, Number(count) || 8));
  const total = db.prepare('SELECT count(*) n FROM parts WHERE doc = ?').get(d.id).n;
  return { ...d, total, next: rows.length ? rows.at(-1).seq + 1 : null, text: rows.map((r) => r.text).join('\n') };
}
export function removeDoc(id) {
  const rows = db.prepare('SELECT rid FROM parts WHERE doc = ?').all(String(id));
  db.exec('BEGIN');
  try {
    for (const r of rows) db.prepare('DELETE FROM parts_fts WHERE rowid = ?').run(r.rid);
    db.prepare('DELETE FROM parts WHERE doc = ?').run(String(id));
    const n = db.prepare('DELETE FROM docs WHERE id = ?').run(String(id)).changes;
    db.exec('COMMIT');
    return n > 0;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}
export const listDocs = (n = 100) => db.prepare("SELECT id, kind, title, source, conv, chars, at FROM docs WHERE kind != 'chat' ORDER BY at DESC LIMIT ?").all(Math.min(500, n));
export const libraryStats = () => { const r = db.prepare('SELECT count(*) docs, coalesce(sum(chars), 0) chars FROM docs').get(); return { ...r, tokens: Math.round(r.chars / 3.8) }; };

/* A conversation's turns, word for word. Called after every reply; turns already stored are skipped. */
export function keepTurns(conv, turns) {
  if (!conv) return;
  for (const m of turns) if (String(m.content || '').trim().length > 20) addDoc({ kind: 'chat', title: m.role === 'user' ? 'Owner said' : 'You answered', conv, text: m.content });
}
