'use strict';
// The duo exchange: the main model and the CPU helper pass an answer back and forth before it is final.
// The main model drafts; the helper reviews the draft and lists concrete problems (or says OK); the main model
// checks each point (it may use tools), fixes the real ones and ignores the wrong ones; the helper reviews the new
// version; and so on, for at most `rounds` rounds or until the helper finds nothing more. The main model always
// writes the final answer: the helper only points things out (it is much smaller and can be wrong).
//
// Interface:
//   exchange({ request, draft, review, revise, rounds, signal, onStep }) → { text, steps, ended }
//     review(messages) → the helper's text            (throws when the helper is unavailable: the exchange ends)
//     revise(prompt, round) → the main model's new answer
//     steps: [{ round, critique, revised }]           ended: 'agreed' | 'rounds' | 'helper-unavailable' | 'stopped'
//   wants({ setting, depth, helperReady, kind, draft }) → whether a reply gets the exchange

const REVIEW_SYSTEM = 'You review another assistant\'s answer before the user sees it. Be specific and brief. You only point out problems; you do not rewrite the answer.';
const MAX_REQUEST = 3000;  // characters of the request the helper reads
const MAX_DRAFT = 6000;    // and of the answer (the helper reads about 50 tokens a second on the processor)

function reviewMessages(request, draft, earlier = '') {
  const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}\n…(cut: ${s.length - n} more characters)` : s);
  return [
    { role: 'system', content: REVIEW_SYSTEM },
    { role: 'user', content:
      `Request:\n"""\n${clip(String(request), MAX_REQUEST)}\n"""\n\n` +
      (earlier ? `Your earlier review of a previous version raised:\n"""\n${clip(String(earlier), 1500)}\n"""\nThe author has revised the answer since. Report only problems that are still present or new; do not repeat points that were fixed.\n\n` : '') +
      `Answer to review:\n"""\n${clip(String(draft), MAX_DRAFT)}\n"""\n\n` +
      'Report only problems that make the answer wrong or leave part of the request undone: a wrong fact, a mistake in code or numbers, a missing part, an unsafe or made-up claim. ' +
      'Wording, style, formatting and extra explanation are not problems. When you are not sure something is wrong, it is not a problem.\n' +
      'Do not think out loud. Your whole reply is either exactly: OK\n' +
      'or at most 5 numbered points, each one line naming one problem and what would fix it. No praise, no rewrite.' },
  ];
}

/** The numbered points of a review, without any thinking out loud around them (a small model sometimes adds it). */
function points(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  for (const l of lines) {
    if (/^\s*\d+[.)]\s+\S/.test(l)) out.push(l.trim());
    else if (out.length && /^\s{2,}\S/.test(l)) out[out.length - 1] += ` ${l.trim()}`;
  }
  // The last list in the reply is its conclusion (after "Report:" or a re-check), so a restated list wins.
  const starts = out.map((l, i) => (/^\s*1[.)]/.test(l) ? i : -1)).filter((i) => i >= 0);
  return (starts.length ? out.slice(starts.at(-1)) : out).filter((l) => !notAProblem(l)).slice(0, 5);
}

// A small reviewer often lists a check it made and then concludes it was fine, or a wording nitpick it was told to skip.
function notAProblem(point) {
  const t = point.replace(/^\s*\d+[.)]\s*/, '');
  return /(^|[.;:]\s*)(this|it|that|the (result|code|answer|logic)[^.]*) (is|are) (correct|right|fine)[.!]?\s*$/i.test(t) ||
    /^(no (problems|issues)( found)?|looks (good|correct))\b/i.test(t) ||
    /\b(slightly|minor (point|issue)|for clarity|nitpick|stylistic|could be clearer|wording)\b/i.test(t);
}

/** The helper found nothing material to fix. */
function agrees(text) {
  // "1. No problems found." is still agreement, numbered or not.
  const t = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim().replace(/^\d+[.)]\s+(?=(ok|okay|no (issues|problems)|looks (good|correct)|nothing to (fix|change))\b[^\n]*$)/i, '');
  if (!t) return true;
  if (/^(ok|okay|lgtm|no (issues|problems)( found)?|looks (good|correct)|nothing to (fix|change))\b[.!]?$/i.test(t)) return true;
  return /^ok\b[.!]?\s*$/i.test(t.split('\n')[0]) && !/^\s*\d+[.)]/m.test(t);
}

function revisePrompt(request, critique, round) {
  return `[Duet: duo review, round ${round}. A second model running alongside you (smaller, on the processor) reviewed your answer and raised these points:]\n\n${critique}\n\n` +
    '[Check each point against the request and what you know; use tools to verify where that settles it. Fix the points that are right, ignore the ones that are wrong. ' +
    'Then reply with your complete final answer only: no mention of the review, no list of what changed.]';
}

async function exchange({ request, draft, review, revise, rounds = 2, signal, onStep = () => {} }) {
  let text = String(draft || '');
  const steps = [];
  const n = Math.max(0, Math.min(5, Number(rounds) || 0));
  for (let round = 1; round <= n; round++) {
    if (signal?.aborted) return { text, steps, ended: 'stopped' };
    let critique;
    onStep({ round, phase: 'review', steps });
    const earlier = steps.filter((s) => s.critique !== 'OK').map((s) => s.critique).join('\n');
    try { critique = String(await review(reviewMessages(request, text, earlier)) || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim(); } catch (e) {
      if (signal?.aborted) return { text, steps, ended: 'stopped' };
      return { text, steps, ended: 'helper-unavailable', error: e.message };
    }
    // Only concrete points go to the main model: the numbered list (its last version, if the helper restated it),
    // or one short unnumbered complaint. Long talk without a list found nothing concrete.
    if (!agrees(critique)) {
      const pts = points(critique);
      const listed = /^\s*\d+[.)]\s+\S/m.test(critique);   // it made a list, and none of it was a real problem
      critique = pts.length ? pts.join('\n') : !listed && critique.length <= 300 && !notAProblem(critique) ? critique : '';
    }
    if (!critique || agrees(critique)) { steps.push({ round, critique: 'OK', revised: false }); onStep({ round, phase: 'agreed', steps }); return { text, steps, ended: 'agreed' }; }
    const step = { round, critique, revised: false };
    steps.push(step);
    onStep({ round, phase: 'revise', steps });
    let next;
    try { next = String(await revise(revisePrompt(request, critique, round), round) || '').trim(); } catch (e) {
      if (signal?.aborted) return { text, steps, ended: 'stopped' };
      throw e;
    }
    if (next) { step.revised = next !== text; text = next; }
    onStep({ round, phase: 'revised', steps });
  }
  return { text, steps, ended: 'rounds' };
}

/** off: never · deep: requests that need more than a quick answer (code, several steps, long, critical) · always */
function wants({ setting = 'deep', depth = 'fast', helperReady = false, kind = 'answer', draft = '' }) {
  if (!helperReady || kind === 'debate' || String(draft).trim().length < 40) return false;
  if (setting === 'always') return true;
  if (setting === 'deep') return depth === 'deep' || depth === 'critical';
  return false;
}

module.exports = { exchange, wants, agrees, points, reviewMessages, revisePrompt };
