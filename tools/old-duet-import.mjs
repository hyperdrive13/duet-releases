/* Brings the notes and skills of an older Duet along.
     node tools/old-duet-import.mjs <notes or skills folder> [<folder> ...] [--memories keep.json]
   Every note goes into the library word for word, with its date, marked as old: agents find it when they search, but
   nothing in it counts as true today (paths, versions and hardware change). keep.json, [{ "type", "text" }], names what
   still holds: that becomes memory. Running it again adds nothing twice. Notes that look like they hold a secret stay out. */
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2), at = args.indexOf('--memories'), keep = at >= 0 ? args.splice(at, 2)[1] : null;
if (!args.length) { console.error('which folder?'); process.exit(2); }
const { addDoc } = await import('../server/library.js');
const SECRET = /\b(api[_-]?key|password|secret|token)\b\s*[:=]\s*\S{8,}|\bsk-[A-Za-z0-9_-]{16,}|\bgh[po]_[A-Za-z0-9]{20,}|BEGIN [A-Z ]*PRIVATE KEY/i;
const again = (f) => { for (let i = 0; ; i++) try { return f(); } catch (e) { if (i > 20 || !/locked|busy/i.test(e.message)) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); } };
const files = [];
const walk = (d, depth = 0) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (depth < 4) walk(p, depth + 1); } else if (e.name.endsWith('.md') && e.name !== 'MEMORY.md') files.push(p); } };
for (const d of args) walk(d);
let added = 0, known = 0, out = 0;
for (const f of files) {
  const text = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
  if (SECRET.test(text)) { out++; console.log('stays out, looks like it holds a secret:', path.basename(f)); continue; }
  const day = fs.statSync(f).mtime.toISOString().slice(0, 10), base = path.basename(f, '.md'), name = base === 'SKILL' ? path.basename(path.dirname(f)) + ' (skill)' : base;
  const r = again(() => addDoc({ kind: 'note', title: `Old Duet, ${day}: ${name}`, source: f, text: `[A note from an older Duet on Windows, ${day}. Paths, versions and hardware in it may be out of date.]\n\n${text}` }));
  if (r?.known) known++; else if (r) added++;
}
let kept = 0;
if (keep) {
  const { addMemory, memories } = await import('../server/memory.js');
  const n = memories().length;
  for (const m of JSON.parse(fs.readFileSync(keep, 'utf8'))) again(() => addMemory(m.type, m.text, 'import', { source: 'old duet memory', scope: 'owner_private', verification: 'unverified' }));
  kept = memories().length - n;
}
console.log(JSON.stringify({ notes: files.length, added, known, out, memories: kept }));
process.exit(0);
