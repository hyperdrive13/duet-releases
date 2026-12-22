/* Duet benchmark, part 2: one model takes the sealed questions.

     node tools/bench/run.mjs <name> local|claude|gemini [--model id] [--core] [--suites math,coding] [--think 12000]

   local: the model loaded in the running Duet, through its engine. It gives way: when somebody chats, the current
   question stops and starts again once it is quiet. claude / gemini: over the owner's own subscription (server/premium.js),
   no tools. --core: a fixed third of the questions, for models that cost quota.
   Every answer is graded by code and sealed at once; a run that was stopped goes on where it was. */
import { holdModels } from '../../server/core.js';
import { unseal, seal } from '../../server/vault.js';
import { grade } from '../../server/exam-grade.js';
import { playDesk, rng } from '../../server/exam-items.js';
import { dmxExchange } from '../../server/dmx.js';
import { cliStream, quota, rested } from '../../server/premium.js';

const [name, kind = 'local', ...rest] = process.argv.slice(2), opt = (k, d) => { const i = rest.indexOf(k); return i < 0 ? d : rest[i + 1]; };
if (!name) { console.log('usage: node tools/bench/run.mjs <name> local|claude|gemini [--core]'); process.exit(1); }
const Q = unseal('bench-questions'); if (!Q) throw new Error('no questions yet: node tools/bench/questions.mjs');
const rec = `bench-${name}`, done = unseal(rec, { name, kind, model: opt('--model', ''), started: new Date().toISOString(), think: Number(opt('--think', 12000)), answers: {} });
const only = opt('--suites', '')?.split(',').filter(Boolean), HOST = 'http://127.0.0.1:8091', APP = 'http://127.0.0.1:4173';
/* The fixed third: the same for everyone, spread over each suite. */
export function core(suites) { const r = rng(77), out = {}; for (const [s, qs] of Object.entries(suites)) out[s] = r.mix(qs).slice(0, Math.max(4, Math.round(qs.length / 3))); return out; }
const sets = rest.includes('--core') ? core(Q.suites) : Q.suites;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chatting = async () => { try { const j = await (await fetch(`${APP}/api/tasks`, { signal: AbortSignal.timeout(4000) })).json(); return (j.tasks || []).some((t) => ['running', 'queued'].includes(t.status)); } catch { return false; } };
let engine = '';
async function local(messages, think, max) {
  for (;;) {
    while (await chatting()) await sleep(3000);
    if (!engine) { for (let i = 0; ; i++) { try { engine = (await (await fetch(`${HOST}/dmx/1/engines`)).json()).engines[0].engine; break; } catch { if (i > 200) throw new Error('no model is loaded in Duet'); await sleep(5000); } } if (done.model && done.model !== engine) throw new Error(`this run belongs to ${done.model}, but ${engine} is loaded`); done.model = engine; }
    const ac = new AbortController(); let stop = false; const w = setInterval(async () => { if (!stop && await chatting()) { stop = true; ac.abort(); } }, 1500);
    try {
      let text = '', u = {}; for await (const ev of dmxExchange(HOST, '', { engine, messages, params: { temperature: 0.6, top_p: 0.95, top_k: 20, seed: 7, think: think > 0, think_budget: think, max_tokens: max }, signal: ac.signal })) { if (ev.delta) text += ev.delta; if (ev.usage) u = ev.usage; }
      return { text, tokens: u.completion_tokens || 0 };
    } catch (e) { if (!stop) { if (/fetch failed|ECONN|socket|terminated/i.test(`${e.message} ${e.cause?.code || ''}`)) { engine = ''; await sleep(10_000); continue; } throw e; } await sleep(4000); } finally { clearInterval(w); }
  }
}
async function cloud(messages) { let text = '', tokens = 0; for await (const ev of cliStream({ who: kind, model: opt('--model', undefined), messages, timeoutMs: 900_000 })) { if (ev.delta) text += ev.delta; if (ev.usage) tokens = ev.usage.completion_tokens; } return { text, tokens }; }

let halt = '';
/* The app's own training and tuning wait while a local model is being tested. */
const letGo = kind === 'local' ? holdModels(name) : () => {}; process.on('exit', letGo); for (const x of ['SIGINT', 'SIGTERM']) process.on(x, () => process.exit(3));
/* The plan belongs to the owner: a benchmark stops while --reserve percent of it are left (60 unless told otherwise). */
const keep = Number(opt('--reserve', 60)) / 100;
const enough = async () => { if (kind === 'local') return true; await quota(kind, 60_000); return rested(kind, keep); };
async function one(suite, q) {
  const t0 = Date.now(); let tokens = 0, r;
  const say = async (m, think = done.think, max = 6000) => { const x = kind === 'local' ? await local(m, think, max) : await cloud(m); tokens += x.tokens; return x.text; };
  if (suite === 'desk') r = await playDesk(q.seed, q.level, (m) => say(m, 1200, 900));
  else { const text = await say([{ role: 'user', content: q.ask }], suite === 'follow' ? 2500 : done.think, suite === 'coding' || suite === 'program' ? 8000 : 6000); r = { ...(await grade(suite === 'program' ? 'coding' : suite === 'long' ? 'fresh' : suite, q, text)), text: text.slice(-6000) }; }
  done.answers[q.id] = { suite, set: q.set, pass: r.pass, part: r.part ?? Number(r.pass), got: r.got, tokens, ms: Date.now() - t0, text: r.text };
  seal(rec, done);
}
const todo = Object.entries(sets).filter(([s]) => !only.length || only.includes(s)).flatMap(([s, qs]) => qs.filter((q) => !done.answers[q.id]).map((q) => [s, q]));
const order = rng(5).mix(todo), total = Object.values(sets).reduce((a, b) => a + b.length, 0); console.log(`${name}: ${todo.length} questions to go of ${total}`);
const t0 = Date.now(); let n = 0;
await Promise.all(Array.from({ length: kind === 'local' ? 1 : 3 }, async () => {
  while (order.length && !halt) {
    if (!(await enough())) { halt = `only the owner's reserve is left on this plan (${Math.round(keep * 100)}%): the rest can run later`; break; }
    const [s, q] = order.shift();
    try { await one(s, q); } catch (e) { if (/usage limit|not signed in|belongs to|no model is loaded/i.test(e.message)) { halt = e.message; break; } console.log(`  ${s}: no answer (${e.message.slice(0, 100)})`); done.answers[q.id] = { suite: s, set: q.set, pass: false, part: 0, got: '(no answer)', error: e.message.slice(0, 200), tokens: 0, ms: 0 }; seal(rec, done); }
    if (++n % 10 === 0) console.log(`  ${n}/${todo.length} after ${Math.round((Date.now() - t0) / 60000)} min`);       // progress only: no scores on the screen or in logs
  }
}));
console.log(halt ? `stopped: ${halt}` : `${name}: finished`, `${Object.keys(done.answers).length} answers sealed`); process.exit(halt ? 2 : 0);
