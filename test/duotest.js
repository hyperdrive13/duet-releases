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
  for (const t of ['OK', 'ok.', 'OK\n', 'No issues found.', 'Looks good', '<think>hmm</think>OK']) ok(duo.agrees(t), `agrees: ${JSON.stringify(t)}`);
  for (const t of ['1. The sum is wrong: 17*3 is 51.', 'OK, but 1. step 2 is missing', 'The code never closes the file.']) ok(!duo.agrees(t), `raises points: ${JSON.stringify(t.slice(0, 30))}`);

  // ---- back and forth ----
  const reviews = ['1. 17*3 is 51, not 41.', 'OK'];
  const seen = [];
  let r = await duo.exchange({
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
