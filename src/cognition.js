'use strict';
/**
 * The inverted Möbius cognition cycle (directive section 10), bounded and measurable.
 *
 *   classify(prompt)            → 'fast' | 'deep' | 'critical'       adaptive depth, decided by code
 *   forwardPrompt / parseForward / forwardBlock                       forward pass: facts, unknowns, goal, options,
 *                                                                     plan, prediction, what to verify
 *   invertedPrompt(request, draft, forward, actions)                  inverted pass: opposite assumptions, contradicting
 *                                                                     evidence, overlooked failures, simpler paths,
 *                                                                     specialist views, prediction vs what happened
 *   cycle({ ask, prompt, depth, maxCalls })                           the whole loop with a call budget and a stop when
 *                                                                     a pass no longer changes the answer
 *   measure({ evaluator, ask, n })                                    same fresh items, direct vs cycle, scored by code,
 *                                                                     with the cost of each
 *
 * In a chat turn (orchestrator): the forward block goes into the turn's prompt before the model acts, and the
 * inverted pass replaces the self-check's prompt (the model may verify with tools there). Off unless the
 * "cognitionCycle" setting is on. More passes are not assumed to be better: measure() decides.
 */

const CRITICAL = /\b(flash(ing)?|erase|wipe|format(ting)?|partitions?|factory reset|bootloader|firmware|bios|uefi|drop (table|database)|rm -rf|delete (all|every|the old)|overwrite|production|deploy(ing)? to (prod|production)|registry|diskpart|bcdedit)\b/i;
const DEEP = /\b(build|write|script|design|debug|diagnos\w*|why|fix|implement|refactor|engineer|architect|plan|compare|analy[sz]e|optimi[sz]e|investigate|install|configure|migrate|prove|derive|calculate)\b/i;

function classify(prompt) {
  const p = String(prompt || '');
  if (CRITICAL.test(p)) return 'critical';
  const steps = (p.match(/\b(then|after that|next|finally)\b|[;\n]|,\s*(and\s+)?(then\s+)?\w+s?\b/gi) || []).length;
  if (/```/.test(p) || p.length > 160 || (DEEP.test(p) && (p.length > 40 || steps >= 1))) return 'deep';
  return 'fast';
}

const DIRECT_SYSTEM = 'Answer the request accurately and completely.';
const FORWARD_SYSTEM = 'Forward pass: before acting, lay out what you know. Reply with JSON only.';
const INVERTED_SYSTEM = 'Inverted pass: test your own draft from the opposite side before it is final.';

function forwardPrompt(request) {
  return 'Before answering or acting on the request below, write your forward pass as one JSON object with these keys:\n' +
    '{"facts": [what is known for certain], "unknowns": [what is missing or uncertain], "goal": "what success is", ' +
    '"options": [ways to do it], "plan": [the steps you will take], "prediction": "what you expect the result to be", ' +
    '"verify": [how you will check it worked]}\nKeep each item short. JSON only.\n\nRequest:\n"""\n' + String(request).slice(0, 6000) + '\n"""';
}

function parseForward(text) {
  const t = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(t) || /(\{[\s\S]*\})/.exec(t);
  if (!m) return null;
  try {
    const j = JSON.parse(m[1]);
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    const arr = (x) => (Array.isArray(x) ? x : x ? [x] : []).map((v) => String(v).slice(0, 300)).slice(0, 12);
    return { facts: arr(j.facts), unknowns: arr(j.unknowns), goal: String(j.goal || '').slice(0, 300), options: arr(j.options), plan: arr(j.plan), prediction: String(j.prediction || '').slice(0, 400), verify: arr(j.verify) };
  } catch { return null; }
}

function forwardBlock(f) {
  if (!f) return '';
  const l = (name, xs) => (xs?.length ? `${name}: ${xs.join('; ')}` : '');
  return ['[Forward pass: your own analysis before acting]', l('Facts', f.facts), l('Unknowns', f.unknowns), f.goal && `Goal: ${f.goal}`,
    l('Options', f.options), l('Plan', f.plan), f.prediction && `Prediction: ${f.prediction}`, l('Verify', f.verify)].filter(Boolean).join('\n');
}

function invertedPrompt(request, draft, forward, actions = '') {
  return 'Inverted pass. Turn your draft inside out before it is final:\n' +
    '1. Assume the opposite of your key assumptions: what if each were false?\n' +
    '2. Look for evidence that contradicts the draft (in the request, in what your tools returned, in what you know).\n' +
    '3. List the failures the draft overlooks: edge cases, wrong environments, irreversible effects.\n' +
    '4. Is there a simpler way that would work as well?\n' +
    '5. How would a specialist in this field (an engineer, a mechanic, a mathematician, a security reviewer, whoever fits) object?\n' +
    (forward?.prediction ? `6. You predicted: "${forward.prediction}". Compare it with what actually happened; explain any gap.\n` : '') +
    (forward?.verify?.length ? `7. You planned to verify: ${forward.verify.join('; ')}. Did you? If not, do it now or say it is unverified.\n` : '') +
    'Then write your questioning inside <self_check>…</self_check> and the corrected final answer (or the draft unchanged if it holds) inside <final>…</final>.\n\n' +
    `The request:\n"""\n${String(request).slice(0, 4000)}\n"""\nYour draft:\n"""\n${String(draft).slice(0, 6000)}\n"""` +
    (actions ? `\nWhat you actually did (Duet's tool log):\n${String(actions).slice(0, 2000)}` : '');
}

function finalOf(raw) {
  const t = String(raw || '').replace(/<think>[\s\S]*?<\/think>/g, '');
  const f = /<final>([\s\S]*?)(<\/final>|$)/.exec(t);
  return f ? f[1].trim() : '';
}
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

/** The whole cycle with only ask(system, user) (no tools). Returns { answer, calls, trace, stop, ms, depth }. */
async function cycle({ ask, prompt, depth = classify(prompt), maxCalls }) {
  const t0 = Date.now();
  const budget = maxCalls ?? (depth === 'critical' ? 4 : depth === 'deep' ? 3 : 1);
  const trace = [];
  let calls = 0;
  const call = async (pass, system, user) => { calls++; const out = await ask(system, user); trace.push({ pass, chars: String(out || '').length }); return out; };
  if (depth === 'fast' || budget <= 1) {
    const answer = await call('direct', DIRECT_SYSTEM, prompt);
    return { answer, calls, trace, stop: depth === 'fast' ? 'fast path' : 'call budget reached', ms: Date.now() - t0, depth };
  }
  const forward = parseForward(await call('forward', FORWARD_SYSTEM, forwardPrompt(prompt)));
  let answer = await call('draft', DIRECT_SYSTEM, forward ? `${prompt}\n\n${forwardBlock(forward)}` : prompt);
  const rounds = depth === 'critical' ? 2 : 1;
  let stop = 'done';
  for (let i = 0; i < rounds; i++) {
    if (calls >= budget) { stop = 'call budget reached'; break; }
    const fin = finalOf(await call('inverted', INVERTED_SYSTEM, invertedPrompt(prompt, answer, forward)));
    if (!fin) { stop = 'inverted pass gave no <final>; kept the draft'; break; }
    if (norm(fin) === norm(answer)) { stop = 'no progress: the inverted pass changed nothing'; break; }
    answer = fin;
  }
  return { answer, calls, trace, stop, ms: Date.now() - t0, depth, forward };
}

/**
 * Direct answers vs the cycle on the same fresh evaluator items, scored by code, with what each costs.
 * The advice is only what the numbers support.
 */
async function measure({ evaluator, ask, n = 30, families, depth = 'deep', level }) {
  const crypto = require('crypto');
  const seed = crypto.randomInt(2 ** 31);
  level = level || evaluator.nextLevel();
  const cost = { direct: { calls: 0, ms: 0 }, cycle: { calls: 0, ms: 0 } };
  const direct = await evaluator.run({ seed, level, n, families, label: 'cognition: direct', ask: async (p) => { const t = Date.now(); cost.direct.calls++; const a = await ask(DIRECT_SYSTEM, p); cost.direct.ms += Date.now() - t; return a; } });
  const cyc = await evaluator.run({ seed, level, n, families, label: `cognition: Möbius cycle (${depth})`, ask: async (p) => { const r = await cycle({ ask, prompt: p, depth }); cost.cycle.calls += r.calls; cost.cycle.ms += r.ms; return r.answer; } });
  const c = evaluator.compare(direct, cyc);
  const per = (x, k) => Math.round((x[k] / Math.max(1, n)) * 10) / 10;
  const advice = c.verdict === 'improved' ? 'The cycle measurably helps on these tests: worth turning on for deep and critical tasks.'
    : c.verdict === 'regressed' ? 'The cycle measurably hurts on these tests: keep it off.'
      : c.verdict === 'same' ? 'No measurable gain: the cycle only costs more calls and time here.'
        : `Not measured well enough: ${c.why}.`;
  return {
    verdict: c.verdict, why: `${direct.passed}/${direct.n} direct → ${cyc.passed}/${cyc.n} with the cycle (${c.why})`, advice,
    direct: { id: direct.id, passed: direct.passed, n: direct.n }, cycle: { id: cyc.id, passed: cyc.passed, n: cyc.n },
    cost: { callsPerItem: { direct: per(cost.direct, 'calls'), cycle: per(cost.cycle, 'calls') }, msPerItem: { direct: per(cost.direct, 'ms'), cycle: per(cost.cycle, 'ms') } },
    at: new Date().toISOString(), level, depth,
  };
}

module.exports = { classify, forwardPrompt, parseForward, forwardBlock, invertedPrompt, finalOf, cycle, measure, DIRECT_SYSTEM, FORWARD_SYSTEM, INVERTED_SYSTEM };
