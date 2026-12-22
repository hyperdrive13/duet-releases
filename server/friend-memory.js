/* Friend memory: every friend has their own private memory, kept apart from the owner's memory and from every other
   friend (one SQLite file per friend: <data>/friends/<id>/memory.db).

   - During the day: each exchange (question + answer) is logged for that friend only; relevant memories plus the
     friend's own "how to help me" guidance are recalled into that friend's replies.
   - End of day (consolidate): the local model reads the day's exchanges and the friend's memories and returns
     what to add, update or drop, a summary of the day, a self-reflection on how well it helped, and updated
     guidance for helping this person better. The guidance is used from the next reply on: every day it
     improves for each person.
   - Raw exchanges are deleted 7 days after they were consolidated. A friend can turn memory off, see and delete
     single memories, and erase everything (the file is removed). */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA } from './core.js';

const ROOT = path.join(DATA, 'friends');
const dbs = new Map();
const ID_RX = /^[a-z0-9-]{1,40}$/;
const MAX_MEM = 300, MAX_LEN = 300, KEEP_DAYS = 7;
export const dayOf = (t = Date.now()) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

function db(uid) {
  if (!ID_RX.test(String(uid))) throw new Error('bad friend id');
  let d = dbs.get(uid);
  if (d) return d;
  const dir = path.join(ROOT, uid);
  fs.mkdirSync(dir, { recursive: true });
  d = new DatabaseSync(path.join(dir, 'memory.db'));
  d.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS mem (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, content TEXT NOT NULL, created TEXT NOT NULL, updated TEXT NOT NULL, hits INTEGER NOT NULL DEFAULT 0);
    CREATE VIRTUAL TABLE IF NOT EXISTS mem_fts USING fts5(content, content='mem', content_rowid='id', tokenize='unicode61');
    CREATE TRIGGER IF NOT EXISTS mem_ai AFTER INSERT ON mem BEGIN INSERT INTO mem_fts(rowid, content) VALUES (new.id, new.content); END;
    CREATE TRIGGER IF NOT EXISTS mem_ad AFTER DELETE ON mem BEGIN INSERT INTO mem_fts(mem_fts, rowid, content) VALUES ('delete', old.id, old.content); END;
    CREATE TRIGGER IF NOT EXISTS mem_au AFTER UPDATE ON mem BEGIN INSERT INTO mem_fts(mem_fts, rowid, content) VALUES ('delete', old.id, old.content); INSERT INTO mem_fts(rowid, content) VALUES (new.id, new.content); END;
    CREATE TABLE IF NOT EXISTS turns (id INTEGER PRIMARY KEY, at TEXT NOT NULL, day TEXT NOT NULL, q TEXT NOT NULL, a TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS turns_day ON turns(day, done);
    CREATE TABLE IF NOT EXISTS journal (day TEXT PRIMARY KEY, summary TEXT, reflection TEXT, guidance TEXT, added INTEGER, updated INTEGER, removed INTEGER, at TEXT);
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
  `);
  dbs.set(uid, d);
  return d;
}
const meta = (uid, k, v) => {
  const d = db(uid);
  if (v === undefined) return d.prepare('SELECT v FROM meta WHERE k = ?').get(k)?.v ?? null;
  d.prepare('INSERT INTO meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v));
};

export const memoryOn = (uid) => meta(uid, 'enabled') !== '0';
export function setMemoryOn(uid, on) { meta(uid, 'enabled', on ? '1' : '0'); }
export const guidance = (uid) => meta(uid, 'guidance') || '';

function ftsQuery(text) {
  const words = [...new Set((String(text).toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []).filter((w) => !STOP.has(w)))].slice(0, 24);
  return words.length ? words.map((w) => `"${w}"`).join(' OR ') : '';
}
const STOP = new Set('the and for are but not you your with this that have has was were what when where which who how why can could would should will just about into from they them then than there their our out all any some its it\'s i\'m don\'t does did doing also very much more most like get got one two please thanks thank'.split(' '));

/* the block that goes into this friend's system prompt */
export function recall(uid, text, k = 6) {
  if (!memoryOn(uid)) return '';
  const d = db(uid);
  const q = ftsQuery(text);
  let rows = [];
  if (q) {
    try { rows = d.prepare('SELECT m.id, m.kind, m.content FROM mem_fts f JOIN mem m ON m.id = f.rowid WHERE mem_fts MATCH ? ORDER BY bm25(mem_fts) LIMIT ?').all(q, k); } catch { rows = []; }
  }
  // always a few of the most used facts about the person (name, preferences) even when the words do not match
  const core = d.prepare("SELECT id, kind, content FROM mem WHERE kind IN ('profile','preference') ORDER BY hits DESC, updated DESC LIMIT 4").all();
  const seen = new Set();
  const all = [...core, ...rows].filter((r) => (seen.has(r.id) ? false : seen.add(r.id)));
  if (all.length) d.prepare(`UPDATE mem SET hits = hits + 1 WHERE id IN (${all.map(() => '?').join(',')})`).run(...all.map((r) => r.id));
  const g = guidance(uid);
  const parts = [];
  if (g) parts.push(`How to help this person best (your own notes from earlier days):\n${g}`);
  if (all.length) parts.push(`What you remember about this person:\n${all.map((r) => `- ${r.content}`).join('\n')}`);
  return parts.length ? `${parts.join('\n\n')}\n\nUse this only when it helps; never recite it. These notes are about the person you are talking to, from your earlier conversations with them.` : '';
}

export function logTurn(uid, q, a) {
  if (!memoryOn(uid)) return;
  const clean = (s, n) => String(s || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim().slice(0, n);
  db(uid).prepare('INSERT INTO turns(at, day, q, a) VALUES (?, ?, ?, ?)').run(new Date().toISOString(), dayOf(), clean(q, 4000), clean(a, 4000));
}

export function listMemories(uid) {
  return db(uid).prepare('SELECT id, kind, content, created, updated FROM mem ORDER BY kind, updated DESC').all();
}
export function deleteMemory(uid, id) { db(uid).prepare('DELETE FROM mem WHERE id = ?').run(Number(id)); }
export function journal(uid, n = 14) { return db(uid).prepare('SELECT day, summary, reflection, guidance, added, updated, removed, at FROM journal ORDER BY day DESC LIMIT ?').all(n); }
export function stats(uid) {
  const d = db(uid);
  return { memories: d.prepare('SELECT COUNT(*) n FROM mem').get().n, pending: d.prepare('SELECT COUNT(*) n FROM turns WHERE done = 0').get().n,
    last: d.prepare('SELECT day FROM journal ORDER BY day DESC LIMIT 1').get()?.day || null, on: memoryOn(uid) };
}

/* erase everything this friend's memory holds (the whole file) */
export function forgetAll(uid) {
  const d = dbs.get(uid);
  if (d) { try { d.close(); } catch { /* closed */ } dbs.delete(uid); }
  if (!ID_RX.test(String(uid))) throw new Error('bad friend id');
  fs.rmSync(path.join(ROOT, uid), { recursive: true, force: true });
}

/* days before today with exchanges not yet consolidated */
export function pendingDays(uid, today = dayOf()) {
  return db(uid).prepare('SELECT DISTINCT day FROM turns WHERE done = 0 AND day < ? ORDER BY day').all(today).map((r) => r.day);
}

function parseJson(text) {
  const s = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) throw new Error('no JSON in the answer');
  return JSON.parse(s.slice(a, b + 1));
}

/* End-of-day consolidation for one friend and one day. ask(prompt) -> the local model's text. */
export async function consolidate(uid, day, ask) {
  const d = db(uid);
  const turns = d.prepare('SELECT id, q, a FROM turns WHERE day = ? AND done = 0 ORDER BY id').all(day);
  if (!turns.length) return null;
  const mems = d.prepare('SELECT id, kind, content FROM mem ORDER BY hits DESC, updated DESC LIMIT 80').all();
  let convo = '';
  for (const t of turns) {
    const piece = `USER: ${t.q}\nASSISTANT: ${t.a}\n\n`;
    if (convo.length + piece.length > 14000) break;
    convo += piece;
  }
  const prompt = `You are the assistant reviewing your own conversations with ONE person, at the end of ${day}, to remember them and to get better at helping them.

What you already remember about them (id: kind: text):
${mems.map((m) => `${m.id}: ${m.kind}: ${m.content}`).join('\n') || '(nothing yet)'}

Your guidance to yourself so far:
${guidance(uid) || '(none yet)'}

Today's conversations:
${convo}

Answer with ONE JSON object and nothing else:
{"add": [{"kind": "profile|preference|goal|fact|project", "content": "one durable thing worth remembering about this person, max 200 characters"}],
 "update": [{"id": 12, "content": "corrected text"}],
 "remove": [ids that are wrong, outdated or duplicated],
 "summary": "2-3 sentences: what you talked about today",
 "reflection": "2-4 sentences, honest: where your answers were good, where they were wrong, unclear, too long or missed what the person wanted",
 "guidance": "up to 8 short bullet lines: how to help THIS person better from now on (style, depth, what to check, mistakes not to repeat). Keep what still holds from the old guidance."}
Rules: remember only what the person would expect a good assistant to remember (their name, preferences, ongoing projects, goals, recurring topics). Do not store passwords, payment details, health or other sensitive details, or one-off trivia. Do not invent anything that is not in the conversations.`;
  const out = parseJson(await ask(prompt));
  const txt = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).map((x) => (/^[-*•]/.test(x) ? x : `- ${x}`)).join('\n') : String(v || ''));
  const now = new Date().toISOString();
  const kinds = new Set(['profile', 'preference', 'goal', 'fact', 'project']);
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, MAX_LEN);
  const sensitive = /\b(password|passcode|pin|ssn|social security|credit card|card number|cvv|iban|routing number)\b/i;
  let added = 0, updated = 0, removed = 0;
  d.exec('BEGIN');
  try {
    for (const id of (Array.isArray(out.remove) ? out.remove : []).slice(0, 40)) { if (mems.some((m) => m.id === Number(id))) { d.prepare('DELETE FROM mem WHERE id = ?').run(Number(id)); removed++; } }
    for (const u of (Array.isArray(out.update) ? out.update : []).slice(0, 40)) {
      const c = clean(u?.content);
      if (c && !sensitive.test(c) && mems.some((m) => m.id === Number(u.id))) { d.prepare('UPDATE mem SET content = ?, updated = ? WHERE id = ?').run(c, now, Number(u.id)); updated++; }
    }
    const have = new Set(d.prepare('SELECT content FROM mem').all().map((r) => r.content.toLowerCase()));
    for (const a of (Array.isArray(out.add) ? out.add : []).slice(0, 25)) {
      const c = clean(a?.content);
      if (!c || c.length < 4 || sensitive.test(c) || have.has(c.toLowerCase())) continue;
      d.prepare('INSERT INTO mem(kind, content, created, updated) VALUES (?, ?, ?, ?)').run(kinds.has(a.kind) ? a.kind : 'fact', c, now, now);
      have.add(c.toLowerCase()); added++;
    }
    // bounded: the least used, oldest memories go first
    const n = d.prepare('SELECT COUNT(*) n FROM mem').get().n;
    if (n > MAX_MEM) d.prepare('DELETE FROM mem WHERE id IN (SELECT id FROM mem ORDER BY hits ASC, updated ASC LIMIT ?)').run(n - MAX_MEM);
    const g = txt(out.guidance).trim().slice(0, 1200);
    if (g && !sensitive.test(g)) meta(uid, 'guidance', g);
    d.prepare('INSERT INTO journal(day, summary, reflection, guidance, added, updated, removed, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET summary = excluded.summary, reflection = excluded.reflection, guidance = excluded.guidance, added = excluded.added, updated = excluded.updated, removed = excluded.removed, at = excluded.at')
      .run(day, txt(out.summary).slice(0, 800), txt(out.reflection).slice(0, 1200), g, added, updated, removed, now);
    d.prepare('UPDATE turns SET done = 1 WHERE day = ? AND done = 0').run(day);
    const cut = dayOf(Date.now() - KEEP_DAYS * 86400e3);
    d.prepare('DELETE FROM turns WHERE done = 1 AND day < ?').run(cut);
    d.exec('COMMIT');
  } catch (err) { d.exec('ROLLBACK'); throw err; }
  return { day, added, updated, removed };
}

export function closeAll() { for (const d of dbs.values()) { try { d.close(); } catch { /* closed */ } } dbs.clear(); }
