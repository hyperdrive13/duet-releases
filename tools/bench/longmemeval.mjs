/* How often does Duet's library find the right past chat? Public test: LongMemEval-S (cleaned),
   https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned  (longmemeval_s_cleaned.json, 277 MB)
     DUET_DATA=$(mktemp -d) node tools/bench/longmemeval.mjs longmemeval_s_cleaned.json [part parts]
   Uses server/library.js as the app does: each turn is stored by itself, one clean database per question. The 30 questions
   without an answer in the chats are left out. any@k: one of the needed chats is among the first k; all@k: every one is.
   No model is used. It measures finding, not answering. */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

if (!process.env.DUET_DATA) { console.error('Set DUET_DATA to an empty folder: this test empties the library there.'); process.exit(1); }
const dbFile = path.join(process.env.DUET_DATA, 'library.db');
if (fs.existsSync(dbFile)) { console.error('There is a library in that folder already. Use an empty one.'); process.exit(1); }
const [file, part = 0, parts = 1] = process.argv.slice(2);
const L = await import('../../server/library.js');
const raw = new DatabaseSync(dbFile);
const all = JSON.parse(fs.readFileSync(file, 'utf8')).filter((x, i) => i % parts == part && !x.question_id.endsWith('_abs'));
const out = [];
for (const x of all) {
  const from = new Map();
  x.haystack_sessions.forEach((s, i) => s.forEach((t) => {
    const text = String(t.content || '');
    if (text.trim().length <= 20) return;                       // as keepTurns does
    const d = L.addDoc({ kind: 'chat', title: t.role === 'user' ? 'Owner said' : 'You answered', conv: x.question_id, text });
    if (!from.has(d.id)) from.set(d.id, new Set());
    from.get(d.id).add(x.haystack_session_ids[i]);
  }));
  const t = performance.now(), hits = L.searchLibrary(x.question, { conv: x.question_id, n: 80 }), ms = performance.now() - t;
  const order = [...new Set(hits.flatMap((h) => [...from.get(h.doc)]))], want = [...new Set(x.answer_session_ids)], r = { ms, type: x.question_type };
  for (const k of [1, 3, 5, 10]) { const n = want.filter((w) => order.slice(0, k).includes(w)).length; r[`any@${k}`] = n > 0; r[`all@${k}`] = n === want.length; }
  out.push(r);
  raw.exec('DELETE FROM parts; DELETE FROM docs; DELETE FROM parts_fts;');
}
const pct = (rows, k) => (100 * rows.filter((r) => r[k]).length / rows.length).toFixed(1);
const keys = Object.keys(out[0]).filter((k) => k.includes('@')), show = (name, rows) => console.log(name.padEnd(28), String(rows.length).padStart(4), keys.map((k) => `${k} ${pct(rows, k)}`).join('  '));
show('all', out);
for (const type of new Set(out.map((r) => r.type))) show(type, out.filter((r) => r.type === type));
console.log('search, middle value:', out.map((r) => r.ms).sort((a, b) => a - b)[out.length >> 1].toFixed(1), 'ms');
