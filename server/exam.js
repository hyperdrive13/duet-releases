/* Training against a hidden exam.

   One round, in idle time:  1. practice questions in the weakest area; the ones it gets wrong are shown to the model with
   the right answer  2. it writes itself a short method for that kind of question  3. the exam: new questions nobody has
   seen, each answered with the old method and with the new one, graded by code  4. the new method stays only when it wins
   beyond luck  5. good results raise the level, without an end.

   What the model may know: its methods, and whether the last one was kept. Never a question's answer key, a score or a
   level: they are in the sealed vault (vault.js), practice and exam questions never overlap, the exam runs without tools,
   memory or logs, and the Overseer refuses every tool call that goes near the vault or the owner's exam page. */
import { randomInt, randomUUID } from 'node:crypto';
import { store, audit, bus, knobs, reserved, holdModels } from './core.js';
import { complete, idleMs, localLoad } from './providers.js';
import { hostStatus } from './host.js';
import { pairedP } from './evolution.js';
import { seal, unseal } from './vault.js';
import { AREAS, make, playDesk } from './exam-items.js';
import { grade } from './exam-grade.js';

/* Open to the models (and only this): methods that proved themselves. Written by this file alone. */
const open = store('methods.json', { items: [], last: null });
const load = () => ({ levels: {}, rounds: [], ...unseal('exam-state', {}) });

export const ABOUT = {
  state: 'following many steps that change several quantities', code: 'working out exactly what a program prints', liars: 'logic puzzles about who tells the truth', dates: 'counting working days between dates',
  paths: 'counting paths on a grid', seating: 'working out an order from clues', long: 'following one thing through a very long text', desk: 'multi-step cases with tools, rules and failing calls', program: 'writing a function that follows an exact specification'
};
const WHEN = {
  state: /\b(step|steps|then|after each|simulate|balance|stock|transfer)\b/i, code: /```|\b(what does .{0,30}(print|return|output)|trace|debug|function|code|program|script)\b/i, liars: /\b(liar|truth|knight|knave|logic puzzle)\b/i,
  dates: /\b(working days?|business days?|deadline|weekdays?|days? (from|after|before|between))\b/i, paths: /\b(grid|paths?|how many ways|count the)\b/i, seating: /\b(sits?|seat|order of|next to|left of|clues?|schedule)\b/i,
  long: /\b(log|transcript|document|history|find in|how many times|summari[sz]e)\b/i, desk: /\b(customer|refund|order|policy|rules?|tools?|for each|all of them|process)\b/i, program: /\b(write|implement|build|create|fix)\b.{0,60}\b(function|script|program|class|module|api|app|code|parser)\b/i
};
/* What a task gets: the proven methods that fit it. No numbers. */
export function methodsBlock(text, max = 3) {
  const m = open.value.items.filter((x) => WHEN[x.area]?.test(String(text || ''))).slice(0, max);
  return m.length ? `Methods that proved themselves in your own training. Use them where they fit:\n${m.map((x) => `- For ${ABOUT[x.area]}: ${x.text}`).join('\n')}` : '';
}

const SETTINGS = () => ({ temperature: 0, think: true, think_budget: Math.max(512, Number(knobs.settings?.exam_think) || 3000), max_tokens: 2500 });
let sayWith = async (messages, signal) => (await complete({ source: 'main', background: true, messages, params: SETTINGS(), signal })).text;
export function __setModel(fn) { sayWith = fn; }     // tests

async function answer(q, method, signal) {
  const help = method ? `A method for this kind of question:\n${method}` : '';
  if (q.area === 'desk') return playDesk(q.seed, q.level, (m) => sayWith(help ? [{ role: 'system', content: `${m[0].content}\n\n${help}` }, ...m.slice(1)] : m, signal));
  const text = await sayWith([...(help ? [{ role: 'system', content: help }] : []), { role: 'user', content: q.ask }], signal);
  return { ...(await grade(q.area === 'program' ? 'coding' : 'fresh', q, text)), text };
}
const fresh = (area, level, used) => { let s; do { s = randomInt(1, 2 ** 31); } while (used.has(s)); used.add(s); return make(area, level, s); };

let running = false, stopper = null;
export const examBusy = () => running;
export const stopExam = () => stopper?.abort();
/* The weakest area first: lowest level, then the longest untested. */
export function nextArea(st, model) {
  const lv = (a) => st.levels[model]?.[a] ?? 1, last = (a) => st.rounds.findLastIndex((r) => r.area === a && r.model === model);
  return [...AREAS].sort((a, b) => lv(a) - lv(b) || last(a) - last(b))[0];
}

export async function examRound({ area, by = 'idle', n = 12, most = 36 } = {}) {
  if (running) return { skipped: 'a round is already running' };
  if (reserved()) return { skipped: 'the models are being tested right now' };
  const letGo = holdModels('training');
  const model = hostStatus().engine || 'local model'; const st = load();
  const a = AREAS.includes(area) ? area : nextArea(st, model);
  running = true; stopper = new AbortController(); const { signal } = stopper; bus.emit('exam', { running: true });
  const t0 = Date.now(), used = new Set();
  try {
    const from = st.levels[model]?.[a] ?? 1; let level = from; const old = open.value.items.find((x) => x.area === a) || null;
    // 1. practice (never the exam's questions; these are thrown away)
    //    Four right in a row: the level is too easy, so it climbs until something goes wrong. Training happens at the edge.
    const wrong = []; let done = 0, clean = 0, hop = 1;
    for (let i = 0; i < 24 && wrong.length < 3; i++) {
      const q = fresh(a, level, used), r = await answer(q, old?.text, signal); done++;
      if (!r.pass) { wrong.push({ q, r }); clean = 0; hop = 1; if (wrong.length === 1 && done > 8) i = Math.max(i, 16); }
      else if (++clean >= (wrong.length ? 6 : 3)) { if (wrong.length) break; level = Math.min(30, level + hop); hop = Math.min(4, hop + 1); clean = 0; }
    }
    // 2. a method, from its own mistakes
    let text = '';
    if (wrong.length) {
      const seen = wrong.map(({ q, r }, i) => (q.area === 'desk' ? `Case ${i + 1}: a customer desk case with tools and rules. At the end this was wrong: ${r.got}` : `Question ${i + 1}:\n${q.ask.length > 2600 ? `${q.ask.slice(0, 1200)}\n[...]\n${q.ask.slice(-900)}` : q.ask}\n${q.gold !== undefined ? `Right answer: ${q.gold}\n` : ''}Your answer: ${r.got}`)).join('\n\n');
      text = (await sayWith([{ role: 'user', content: `You are training yourself in: ${ABOUT[a]}. These practice questions went wrong:\n\n${seen}\n\n${old ? `Your method so far:\n${old.text}\n\n` : ''}Find out what goes wrong and write a better method for this KIND of question: how to set it up, how to keep track, what to double-check before answering. General, not about these questions, no example answers. At most 120 words. Reply with the method only.` }], signal)).replace(/^\s*(method|answer)\s*:\s*/i, '').replace(/ANSWER:.*/gi, '').trim().slice(0, 1200);
    }
    // 3. the exam: the same new questions with the old and with the new method; more of them only while it is undecided
    const A = [], B = []; let p = 1, keep = false;
    for (const [upto, need] of [[n, 0.01], [n * 2, 0.02], [most, 0.03]]) {
      while (A.length < upto) { const q = fresh(a, level, used); A.push((await answer(q, old?.text, signal)).pass ? 1 : 0); if (text) B.push((await answer(q, text, signal)).pass ? 1 : 0); }
      if (!text) break;
      p = pairedP(A, B); const gain = B.reduce((x, y) => x + y, 0) - A.reduce((x, y) => x + y, 0);
      keep = gain >= Math.max(2, upto * 0.1) && p <= need; if (keep || gain <= 0) break;
    }
    // 4. keep or drop, 5. the level follows what it can do now
    const best = keep ? B : A, rate = best.reduce((x, y) => x + y, 0) / best.length, up = rate >= 0.8 ? 1 : rate <= 0.2 && level > 1 ? -1 : 0;
    if (keep) { open.value.items = [{ area: a, text, at: new Date().toISOString() }, ...open.value.items.filter((x) => x.area !== a)]; }
    open.value.last = { area: a, result: !text ? 'nothing to improve' : keep ? 'kept' : 'not kept', at: new Date().toISOString() }; open.save();
    (st.levels[model] ||= {})[a] = level + up;
    st.rounds.push({ id: randomUUID().slice(0, 8), at: new Date().toISOString(), by, model, area: a, level, next: level + up, from, practice: done, mistakes: wrong.length, n: A.length, before: A.reduce((x, y) => x + y, 0), after: text ? B.reduce((x, y) => x + y, 0) : null, p: +p.toFixed(4), kept: keep, method: text, seconds: Math.round((Date.now() - t0) / 1000) });
    st.rounds = st.rounds.slice(-1000); seal('exam-state', st);
    audit('exam', 'training round', `${a} · method ${open.value.last.result}`);           // no scores in the log: agents can read it
    return { area: a, result: open.value.last.result };
  } catch (e) { if (signal.aborted) return { skipped: 'stopped' }; audit('exam', 'training round failed', e.message.slice(0, 160)); throw e; }
  finally { letGo(); running = false; stopper = null; bus.emit('exam', { running: false }); }
}

/* For the agent's train tool: starts a round for the next quiet moment. No scores, on purpose. */
export function trainForAgent(area) {
  const a = AREAS.includes(area) ? area : null, l = open.value.last;
  if (running) return 'a training round is already running in the background';
  setTimeout(() => examRound({ area: a, by: 'agent' }).catch(() => {}), 2000).unref();
  return `training round started in the background${a ? ` for ${ABOUT[a]}` : ' in your weakest area'}. A hidden exam decides whether your new method stays; scores are sealed.${l ? ` Your last one (${ABOUT[l.area]}): ${l.result}.` : ''}\nAreas: ${AREAS.map((x) => `${x} (${ABOUT[x]})`).join('; ')}`;
}

/* For the owner's page only: everything. */
export function examReport() {
  const st = load(), bench = unseal('bench-summary', null);
  return { running, areas: AREAS.map((a) => ({ id: a, about: ABOUT[a], method: open.value.items.find((x) => x.area === a)?.text || '' })), levels: st.levels, rounds: st.rounds.slice(-60).reverse(), total: st.rounds.length, kept: st.rounds.filter((r) => r.kept).length, bench, model: hostStatus().engine || null };
}

let timer = null, lastRound = 0;
export function startExamLoop() {
  timer ||= setInterval(() => {
    const s = knobs.settings || {}; if (s.exam_auto === false || running || reserved() || hostStatus().state !== 'ready' || hostStatus().kind !== 'duet') return;
    if (idleMs() < 10 * 60_000 || localLoad() > 0 || Date.now() - lastRound < Math.max(10, Number(s.exam_every_min) || 60) * 60_000) return;
    lastRound = Date.now(); examRound().catch(() => {});
  }, 60_000); timer.unref();
}
