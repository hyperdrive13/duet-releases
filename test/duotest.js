// The duo review (src/duo.js): the helper reviews, the main model revises, back and forth.
// Run: node test/duotest.js        (DUET_HELPER_LIVE=http://127.0.0.1:8091 also asks the real helper to review)
const S = require('path').join(__dirname, '..', 'src') + '/';
const duo = require(S + 'duo.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  // ---- when it runs ----
  const w = (o) => duo.wants({ helperReady: true, kind: 'answer', draft: 'x'.repeat(100), ...o });
  ok(w({ setting: 'deep', depth: 'deep' }) && w({ setting: 'deep', depth: 'critical' }), 'deep: runs for deep and critical requests');
  ok(!w({ setting: 'deep', depth: 'fast' }), 'deep: quick questions stay quick');
  ok(w({ setting: 'always', depth: 'fast' }), 'always: every answer');
  ok(!w({ setting: 'off', depth: 'critical' }), 'off: never');
  ok(!w({ setting: 'always', helperReady: false }), 'never without the helper running');
  ok(!w({ setting: 'always', kind: 'debate' }), 'not inside a collaborate debate (that has its own critique rounds)');
  ok(!w({ setting: 'always', draft: 'Hi!' }), 'not for a one-line reply');

  // ---- agreement ----
  for (const t of ['OK', 'ok.', 'OK\n', 'No issues found.', 'Looks good', '<think>hmm</think>OK', '1. No problems found.']) ok(duo.agrees(t), `agrees: ${JSON.stringify(t)}`);
  for (const t of ['1. The sum is wrong: 17*3 is 51.', 'OK, but 1. step 2 is missing', 'The code never closes the file.']) ok(!duo.agrees(t), `raises points: ${JSON.stringify(t.slice(0, 30))}`);

  // ---- only concrete points reach the main model ----
  const ramble = '1. The function does not handle an empty array.\n2. Sorting is slightly less efficient.\n\nWait, let me re-check.\n- Results are correct.\n\nReport:\n1. The function fails for an empty array: sorted[mid - 1] is sorted[-1]. Fix: return null for [].';
  const p = duo.points(ramble);
  ok(p.length === 1 && /empty array: sorted/.test(p[0]), 'a review that thinks out loud and then restates its list: only the final list counts');
  ok(duo.points('1. a\n   continued\n2. b').join('|') === '1. a continued|2. b', 'a point that wraps onto the next line stays one point');
  // Seen live: points that end by saying the answer is right, or that call themselves minor, are not problems.
  const live = '1. The code lacks a check for empty arrays: mid - 1 is -1.\n2. For length 5, mid is 2, which accesses the third element. This is correct.\n3. It accesses index 1 and index 2. This is correct.\n4. No problems found; the code handles both cases correctly.\n5. The wording is slightly imprecise; it should say "the average".\n6. The result is correct, but state the indices for clarity.';
  ok(duo.points(live).length === 1 && /empty arrays/.test(duo.points(live)[0]), 'points that confirm the answer, or are minor wording or clarity notes, are dropped');
  let r = await duo.exchange({ request: 'q', draft: 'a', rounds: 1, review: async () => '1. Index 2 is the middle. This is correct.\n2. Slightly imprecise wording.', revise: async () => { throw new Error('should not revise'); } });
  ok(r.ended === 'agreed', 'a review whose every point is a confirmation or a nitpick counts as agreement');
  let gotPrompt = '';
  r = await duo.exchange({ request: 'q', draft: 'a', rounds: 1, review: async () => 'Let me think. The answer seems right overall, the explanation is clear, '.repeat(8), revise: async (pp) => { gotPrompt = pp; return 'b'; } });
  ok(r.ended === 'agreed' && !gotPrompt, 'long talk with no concrete point does not trigger a revision');
  const earlierSeen = [];
  r = await duo.exchange({ request: 'q', draft: 'a', rounds: 2, review: async (m) => { earlierSeen.push(/earlier review/.test(m[1].content)); return earlierSeen.length === 1 ? '1. x is wrong' : 'OK'; }, revise: async () => 'b' });
  ok(earlierSeen.join() === 'false,true', 'from round 2 the helper sees what it raised before and reports only what is still wrong');

  // ---- back and forth ----
  const reviews = ['1. 17*3 is 51, not 41.', 'OK'];
  const seen = [];
  r = await duo.exchange({
    request: 'What is 17*3?', draft: '17*3 is 41.', rounds: 3,
    review: async (m) => { seen.push(m[1].content); return reviews.shift(); },
    revise: async (p) => { ok(/17\*3 is 51/.test(p) && /complete final answer only/.test(p), 'the main model gets the helper\'s points and is told to verify them'); return '17*3 is 51.'; },
  });
  ok(r.text === '17*3 is 51.' && r.ended === 'agreed', 'the corrected answer stands once the helper agrees');
  ok(r.steps.length === 2 && r.steps[0].revised && r.steps[1].critique === 'OK', 'both rounds are recorded');
  ok(/17\*3 is 41/.test(seen[0]) && /17\*3 is 51/.test(seen[1]), 'the helper reviews each new version, not the first one again');

  let revisions = 0;
  r = await duo.exchange({ request: 'q', draft: 'a0', rounds: 2, review: async () => '1. still wrong', revise: async () => `a${++revisions}` });
  ok(r.ended === 'rounds' && revisions === 2 && r.text === 'a2', 'it stops after the set number of rounds (no endless loop)');

  r = await duo.exchange({ request: 'q', draft: 'draft', rounds: 2, review: async () => { throw new Error('helper down'); }, revise: async () => 'never' });
  ok(r.text === 'draft' && r.ended === 'helper-unavailable', 'a helper that is unavailable leaves the draft as it is');

  r = await duo.exchange({ request: 'q', draft: 'draft', rounds: 2, review: async () => '1. x', revise: async () => '' });
  ok(r.text === 'draft', 'an empty revision keeps the previous answer');

  const ctl = new AbortController(); ctl.abort();
  r = await duo.exchange({ request: 'q', draft: 'draft', rounds: 2, signal: ctl.signal, review: async () => '1. x', revise: async () => 'y' });
  ok(r.ended === 'stopped' && r.text === 'draft', 'Stop ends it at once');

  const long = duo.reviewMessages('q', 'x'.repeat(20000))[1].content;
  ok(long.length < 10000 && /cut: 14000 more characters/.test(long), 'a long answer is cut for the helper (it reads slowly on the processor)');

  // ---- live: the real helper reviews a wrong and a right answer ----
  if (process.env.DUET_HELPER_LIVE) {
    const { LocalModel } = require(S + 'local.js');
    const m = new LocalModel(() => ({}), {});
    const ask = async (messages) => (await m.chatRequest({ kind: 'helper', url: process.env.DUET_HELPER_LIVE, model: 'helper', think: false, params: {}, stop: [] }, { messages, quick: true, maxTokens: 400 })).content;
    const t0 = Date.now();
    const bad = await ask(duo.reviewMessages('What is 17 * 3?', '17 * 3 = 41.'));
    const good = await ask(duo.reviewMessages('What is 17 * 3?', '17 * 3 = 51.'));
    ok(!duo.agrees(bad), `live helper catches the wrong answer (${JSON.stringify(bad.slice(0, 80))})`);
    ok(duo.agrees(good), `live helper accepts the right one (${JSON.stringify(good.slice(0, 60))})`);
    console.log(`     two live reviews took ${Math.round((Date.now() - t0) / 1000)} s`);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
