/* Negative tethers: what was tried and did not work, so nobody tries it the same way again. They are written by code from
   facts (a check that failed, one or two stars from the owner, a change that was put back, a trial that lost), never by a
   model about itself. A task that asks for something similar gets at most two of them. When the same thing works later,
   the lesson is withdrawn: it is not true any more. Kept in the memory core as type lesson_negative, one per matter. */
import { createHash } from 'node:crypto';
import { addMemory, deleteMemory, lessons, alike } from './memory.js';

const line = (s, n) => String(s ?? '').replace(/\s+/g, ' ').replace(/"/g, "'").trim().slice(0, n);
const refOf = (kind, key) => `${kind}:${createHash('sha256').update(String(key)).digest('hex').slice(0, 16)}`;
const goalOf = (m) => m.text.match(/ for "([^"]*)", did not work because /)?.[1] || '';

/* What a request is about, for a task: the owner's own words, not the wrapper around them. */
export const goalFrom = (text) => line(String(text || '').slice(-900), 300);

/* The lines of an output that say what went wrong; a line that only repeats the command says nothing. */
export function whyFrom(out, command = '') {
  const all = String(out || '').split('\n').map((x) => x.trim()).filter((x) => x && !/^(exit -?\d+|\(no output\)|at .*:\d+:\d+\)?|Node\.js v)/.test(x) && !(x.length > 12 && command.includes(x)));
  const named = all.filter((x) => /^(\w*(error|exception)\b|FAIL|not ok|E )/i.test(x));
  const bad = named.length ? named : all.filter((x) => /error|fail|expected|cannot|can't|not found|missing|refused|denied|undefined|traceback|exception/i.test(x));
  return line((bad.length ? bad : all).slice(0, 2).join(' · '), 240) || 'it failed without a message';
}

/* One lesson per matter (kind and key): a newer failure of the same thing replaces the older one. */
export function tether({ kind, key, what, goal, why }) {
  const ref = refOf(kind, key), g = line(goal, 200);
  if (!g || !what) return null;
  try {
    const old = lessons().filter((m) => m.source_ref === ref);
    const m = addMemory('lesson_negative', `Tried ${line(what, 300)} for "${g}", did not work because ${line(why, 260)}`, 'duet', { source: 'tool result', ref, verification: 'tool_verified' });
    for (const o of old) if (o.id !== m.id) deleteMemory(o.id, 'duet');
    for (const o of lessons(1000).slice(200)) deleteMemory(o.id, 'duet');      // the newest 200 are plenty
    return m;
  } catch { return null; }                       // e.g. the output held a key: such a text is never kept
}

/* The same thing works now. `close`: how alike the request must be (a command like "npm test" belongs to many projects). */
export function untether({ kind, key, goal = '', close = 0 }) {
  const ref = refOf(kind, key), gone = lessons().filter((m) => m.source_ref === ref && (!close || alike(goal, goalOf(m)) >= close));
  for (const m of gone) deleteMemory(m.id, 'duet');
  return gone.length;
}
/* A request that ends well takes the bad marks of the same request with it. */
export function requestWorked(goal) {
  const gone = lessons().filter((m) => m.source_ref?.startsWith('rate:') && alike(goal, goalOf(m)) >= 0.8);
  for (const m of gone) deleteMemory(m.id, 'duet');
  return gone.length;
}

export function tetherBlock(query, n = 2) {
  const hits = lessons().map((m) => ({ m, s: alike(query, goalOf(m)) })).filter((x) => x.s >= 0.5).sort((a, b) => b.s - a.s).slice(0, n);
  return hits.length ? `Tried before for something similar, without success (do not do it the same way again):\n${hits.map((x) => `- ${x.m.text}`).join('\n')}` : '';
}

/* The first line a change brought in, to name the change. */
export function changedLine(before, after) {
  const had = new Set(String(before || '').split('\n').map((x) => x.trim()));
  return line(String(after || '').split('\n').find((x) => x.trim().length > 2 && !had.has(x.trim())) || '', 140);
}
