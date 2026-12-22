/* Memory as we talk (spec §6 capture → extract → validate → persist, §4.1 A working memory).

   rememberTurn: after each owner chat turn, the durable things the owner said (facts about them, people, pets,
   devices, projects, preferences, decisions, standing instructions) are extracted and reconciled with what is
   stored: ADD a new record, UPDATE (supersede) a record the message corrects, or nothing. Grounded or nothing: a
   memory must share real words with the owner's message. Runs in the background on the big CPU helper model when it
   runs (guard.js helperRun), else on the main model at background priority (gives way to replies).

   workingContext: a long chat keeps its last N turns word for word and carries the older ones as a rolling summary
   (per conversation, updated in the background after each turn, so a reply never waits for it). */
import { store, audit, knobs } from './core.js';
import { addMemory, correctMemory, recall, memories } from './memory.js';
import { complete } from './providers.js';

const S = () => knobs.settings || {};
const words = (x) => new Set(String(x).toLowerCase().match(/[a-z0-9]{3,}/g) || []);
const STOPW = new Set('the and that this with have from your what when where which their there they them then than will would could should about into been were also just like some more very owner owners'.split(' '));
const content = (x) => [...words(x)].filter((w) => !STOPW.has(w));

async function think(prompt, max_tokens) {
  try {
    const { helperRun } = await import('./guard.js');
    const t = await helperRun([{ role: 'user', content: prompt }], max_tokens, 0);
    if (t && t.trim()) return t;
  } catch { /* no helper */ }
  const r = await complete({ background: true, anyEngine: true, source: 'main', params: { temperature: 0, max_tokens, think: false }, messages: [{ role: 'user', content: prompt }] });
  return String(r.text || '');
}

// worth a look: the owner talks about themselves, their things, or tells the assistant how to behave
const PERSONAL = /\b(i|i'm|im|i've|ive|my|mine|me|we|our|us|call me|remember|prefer|always|never|don't|dont|do not|stop|from now on|please use|i use|i work|i live|i have|actually|correction|not anymore|instead)\b/i;

export async function rememberTurn({ owner, reply = '', origin = 'owner' } = {}) {
  const msg = String(owner || '').trim();
  if (S().remember_turns === false || msg.length < 8 || !PERSONAL.test(msg)) return { actions: [], skipped: 'nothing personal' };
  // what it might correct: memories that match the message, plus the newest facts learned from conversation (a
  // correction like 'we moved to Austin' shares no words with 'The owner lives in Denver')
  const seen = new Set();
  const related = [...recall(msg, 8), ...memories().filter((m) => ['fact', 'preference', 'project'].includes(m.type)).slice(0, 20)].filter((m) => !seen.has(m.id) && seen.add(m.id)).slice(0, 24);
  const ctx = related.length ? related.map((m) => `[${m.id}] (${m.type}) ${m.text}`).join('\n') : '(none)';
  const prompt = `You keep the long-term memory of a personal assistant for its owner.
From the OWNER'S MESSAGE, take only durable information worth knowing in future conversations: facts about the owner and their life, people, pets, places, devices, projects and work, preferences, decisions, and standing instructions for the assistant.
Skip questions, greetings, small talk, one-off requests, and anything from the assistant's reply.
Compare with the EXISTING MEMORIES. If the message changes, replaces or corrects one of them (a move, a new job, a renamed pet, a changed preference), UPDATE that memory with the new sentence instead of adding a second one.
Write each memory as one short third-person sentence about "the owner" (for example: The owner's dog is named Rocket.).
Answer with one line per action and nothing else:
ADD fact|preference|project|procedural: <sentence>
UPDATE <memory id>: <corrected sentence>
If there is nothing durable, answer exactly: NONE

Example. EXISTING MEMORIES: [mm_1a2b3c4d] (fact) The owner lives in Paris.  OWNER'S MESSAGE: We moved to Rome in May, and my sister Ana is visiting.
Answer:
UPDATE mm_1a2b3c4d: The owner lives in Rome (moved in May).
ADD fact: The owner has a sister named Ana.

EXISTING MEMORIES:
${ctx}

OWNER'S MESSAGE:
${msg.slice(0, 2000)}`;
  const out = await think(prompt, 220);
  const lines = out.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 6);
  const src = new Set(content(msg));
  const grounded = (t) => content(t).filter((w) => src.has(w)).length >= 1 && content(t).length >= 2;
  const ids = new Set(related.map((m) => m.id));
  const actions = [];
  for (const l of lines) {
    if (/^none\b/i.test(l)) break;
    let m;
    if ((m = l.match(/^ADD\s+(fact|preference|project|procedural)\s*:\s*(.{8,300})$/i))) {
      const text = m[2].trim();
      if (!grounded(text)) continue;
      try {
        const rec = addMemory(m[1].toLowerCase(), text, 'mind', { source: 'conversation', ref: origin, verification: 'unverified', confidence: 0.8 });
        actions.push({ op: 'add', id: rec.id, type: rec.type, text: rec.text });
      } catch { /* secrets are refused */ }
    } else if ((m = l.match(/^UPDATE\s+\[?(mm_[0-9a-f]+)\]?\s*:\s*(.{8,300})$/i))) {
      const [, id, text] = m;
      if (!ids.has(id) || !grounded(text)) continue;
      try { const rec = correctMemory(id, text.trim(), 'mind'); actions.push({ op: 'update', id: rec.id, replaces: id, text: rec.text }); } catch { /* gone */ }
    }
  }
  if (actions.length) audit('mind', 'learned from chat', actions.map((a) => `${a.op} ${a.text}`).join(' | ').slice(0, 240));
  return { actions };
}

/* ---------------------------------------------------------------- working memory */
const WM = store('working.json', { convs: {} });   // conv id -> { covered, summary, at }
const busy = new Set();

/** history: [{role, content}] oldest first. Returns { recent, summary, older } for the prompt. */
export function workingContext(conv, history) {
  const keep = Math.max(2, Math.min(40, Number(S().working_keep ?? 8)));
  const recent = history.slice(-keep);
  const older = history.slice(0, Math.max(0, history.length - keep));
  if (!older.length) return { recent, summary: '', uncovered: [] };
  const w = conv ? WM.value.convs[conv] : null;
  const covered = w ? Math.min(w.covered, older.length) : 0;
  return { recent, summary: w && covered ? w.summary : '', uncovered: older.slice(covered) };
}

/** After a turn: fold the older turns into the conversation's rolling summary (background). */
export async function updateWorking(conv, history) {
  if (!conv) return;
  const keep = Math.max(2, Math.min(40, Number(S().working_keep ?? 8)));
  const older = history.slice(0, Math.max(0, history.length - keep));
  const w = WM.value.convs[conv] || { covered: 0, summary: '' };
  if (older.length <= w.covered || busy.has(conv)) return;
  busy.add(conv);
  try {
    const add = older.slice(w.covered).map((m) => `${m.role === 'user' ? 'Owner' : 'Assistant'}: ${String(m.content).slice(0, 1500)}`).join('\n');
    const prompt = `Update the running summary of a conversation between the owner and their assistant. Keep what matters for continuing it: the topic, what the owner wants, facts and numbers given, decisions made, what was done or answered, open questions. At most 180 words, plain sentences.

SUMMARY SO FAR:
${w.summary || '(empty)'}

NEW TURNS:
${add}`;
    const text = (await think(prompt, 320)).trim();
    if (text && text.length > 20) {
      WM.value.convs[conv] = { covered: older.length, summary: text.slice(0, 2000), at: new Date().toISOString() };
      const keys = Object.keys(WM.value.convs);
      if (keys.length > 300) for (const k of keys.sort((a, b) => String(WM.value.convs[a].at).localeCompare(String(WM.value.convs[b].at))).slice(0, keys.length - 300)) delete WM.value.convs[k];
      WM.save();
    }
  } catch { /* next turn tries again */ } finally { busy.delete(conv); }
}
