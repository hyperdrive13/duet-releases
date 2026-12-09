// Gate B: both local models do their part of one shared task through the router (src/router.js), with routing
// reasons, escalation, cancellation and the bounded queue measured on the real engines.
//
//   node docs/directive/gate-b/gate-b.js [buildRoot]      (the main model on :8080 and the helper on :8091 must be on)
//
// Shared task: triage ten failing-test reports (the helper's part: classify each), then fix the logic bug they point
// to (the main model's part: code that must pass the tests, run here). Evidence goes to <buildRoot>/docs.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { Router, jsonValidator } = require('../../../src/router.js');

const root = path.resolve(process.argv[2] || path.join(__dirname, '..', '..', '..', '..'));
const MAIN = process.env.GATE_MAIN || 'http://127.0.0.1:8080/v1';
const HELPER = process.env.GATE_HELPER || 'http://127.0.0.1:8091/v1';

async function chat(base, messages, { signal, maxTokens = 400 } = {}) {
  const res = await fetch(`${base}/chat/completions`, { method: 'POST', signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'local', messages, max_tokens: maxTokens, temperature: 0, chat_template_kwargs: { enable_thinking: false }, reasoning_effort: 'none' }) });
  if (!res.ok) throw new Error(`${base} answered ${res.status}`);
  return (await res.json()).choices?.[0]?.message?.content || '';
}
/** Time to the first streamed token: how responsive the engine is right now. */
async function ttft(base) {
  const t0 = Date.now();
  const res = await fetch(`${base}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'local', stream: true, max_tokens: 8, messages: [{ role: 'user', content: 'Say hi.' }], chat_template_kwargs: { enable_thinking: false }, reasoning_effort: 'none' }) });
  const reader = res.body.getReader();
  let first = null;
  for (;;) { const { value, done } = await reader.read(); if (done) break; if (first === null && /"content":"[^"]/.test(Buffer.from(value).toString())) first = Date.now() - t0; }
  return first ?? Date.now() - t0;
}
const helper = { usable: () => true, fits: (m) => JSON.stringify(m).length < 40000, ask: (m, o) => chat(HELPER, m, o) };
const main = { ask: (m, o) => chat(MAIN, m, o) };

// ---- the shared task ----
const LABELS = ['typo', 'logic', 'env', 'flaky'];
const reports = [
  { id: 1, truth: 'typo', log: "ReferenceError: totla is not defined\n    at sum (src/cart.js:14:10)" },
  { id: 2, truth: 'env', log: "Error: connect ECONNREFUSED 127.0.0.1:5432\n    at TCPConnectWrap.afterConnect (database setup)" },
  { id: 3, truth: 'logic', log: "AssertionError: average([2, 4]) expected 3 but got 6\n    at test/stats.test.js:8" },
  { id: 4, truth: 'flaky', log: "Timeout: 'uploads a file' exceeded 5000 ms (passed on retry 2 of 3; passed in the previous 40 runs)" },
  { id: 5, truth: 'env', log: "Error: Cannot find module 'sharp'\nRequire stack: src/images.js (npm install was not run on this runner)" },
  { id: 6, truth: 'typo', log: "TypeError: user.getNmae is not a function\n    at greet (src/user.js:22) — the class defines getName()" },
  { id: 7, truth: 'logic', log: "AssertionError: isAdult(18) expected true but got false (the rule is: 18 and over is an adult)" },
  { id: 8, truth: 'flaky', log: "Intermittent: 'websocket reconnects' failed 3 of 200 runs with no code change; re-run passes" },
  { id: 9, truth: null, log: 'Test failed.' },
  { id: 10, truth: null, log: 'exit code 1' },
];
const classifyTask = (rep) => ({
  kind: 'classify', maxTokens: 120,
  messages: [
    { role: 'system', content: 'You triage failing tests. Reply with JSON only.' },
    { role: 'user', content: `Failing test report:\n"""\n${rep.log}\n"""\nClassify the cause as one of: typo (a misspelt name), logic (code runs but computes the wrong result), env (missing service, dependency or setup), flaky (fails intermittently, passes on retry).\nIf the report does not show enough to tell, reply exactly UNSURE.\nOtherwise reply with JSON only: {"label": "<one of the four>", "confidence": <0 to 1>}` },
  ],
  validate: jsonValidator((j) => (LABELS.includes(j.label) ? null : `unknown label ${JSON.stringify(j.label)}`)),
});
const BUGGY = 'function average(xs) {\n  return xs.reduce((a, b) => a + b, 0) / (xs.length - 1);\n}';
const fixTask = {
  kind: 'code', maxTokens: 300,
  messages: [{ role: 'user', content: `This function fails: average([2, 4]) gives 6, expected 3. It must also return 0 for an empty array.\n\n${BUGGY}\n\nReply with only the corrected JavaScript function in one code block.` }],
  validate: (text) => {
    const code = (String(text).match(/```(?:js|javascript)?\s*([\s\S]*?)```/) || [null, text])[1];
    const ctx = {}; vm.createContext(ctx);
    try { vm.runInContext(`${code}\nthis.average = average;`, ctx, { timeout: 1000 }); } catch (e) { return { ok: false, reason: `does not run: ${e.message}` }; }
    const cases = [[[2, 4], 3], [[5], 5], [[], 0], [[1, 2, 3, 4], 2.5]];
    const bad = cases.find(([xs, want]) => ctx.average(xs) !== want);
    return bad ? { ok: false, reason: `average(${JSON.stringify(bad[0])}) gave ${ctx.average(bad[0])}, expected ${bad[1]}` } : { ok: true, value: code.trim() };
  },
};

(async () => {
  const r = new Router({ helper, main, mainLimit: 1, queueLimit: 4 });
  const ev = { gate: 'B', at: new Date().toISOString(), engines: { main: MAIN, helper: HELPER } };
  ev.baselineTtftMs = { main: await ttft(MAIN), helper: await ttft(HELPER) };

  // 1. the shared task: classify (helper, escalating when unsure or invalid), then the fix (main)
  const t0 = Date.now();
  const triage = [];
  for (const rep of reports) {
    const out = await r.run(classifyTask(rep));
    triage.push({ id: rep.id, truth: rep.truth, via: out.via, label: out.value?.label ?? null, confidence: out.value?.confidence ?? null, escalated: out.escalated?.reason || null, route: out.route.reasons.join('; '), ms: out.ms, attempts: out.attempts });
  }
  const logic = triage.filter((t) => t.label === 'logic').map((t) => t.id);
  const fix = await r.run(fixTask);
  ev.sharedTask = {
    seconds: Math.round((Date.now() - t0) / 1000), triage,
    correctOnKnown: `${triage.filter((t) => t.truth && t.label === t.truth).length}/${triage.filter((t) => t.truth).length}`,
    byHelper: triage.filter((t) => t.via === 'helper').length, escalated: triage.filter((t) => t.escalated).length,
    logicReportsFound: logic,
    fix: { via: fix.via, ok: fix.ok, ms: fix.ms, route: fix.route.reasons.join('; '), error: fix.error || null, code: String(fix.value || fix.output || '').slice(0, 400) },
  };

  // 2. cancellation: a long main-model answer stopped after 2 s; how fast it stops and whether the engine is free after
  const ac = new AbortController();
  const long = { kind: 'plan', maxTokens: 3000, messages: [{ role: 'user', content: 'Write a detailed 2,000-word plan for migrating a large web app to a new database, section by section.' }] };
  const c0 = Date.now();
  setTimeout(() => ac.abort(), 2000);
  const cancelled = await r.run(long, { signal: ac.signal });
  const stoppedMs = Date.now() - c0 - 2000;
  ev.cancellation = { cancelled: cancelled.cancelled, stoppedWithinMs: stoppedMs, routerRunningAfter: r.running, ttftAfterMs: await ttft(MAIN) };

  // 3. backpressure: six main-model tasks at once with one running and two allowed to wait
  const rb = new Router({ helper, main, mainLimit: 1, queueLimit: 2 });
  const b0 = Date.now();
  const small = () => rb.run({ kind: 'code', maxTokens: 40, messages: [{ role: 'user', content: 'Reply with one word: ready' }] });
  const burst = await Promise.all(Array.from({ length: 6 }, small));
  ev.backpressure = { submitted: 6, completed: burst.filter((x) => x.ok).length, refused: burst.filter((x) => x.refused).length, refusedWithinMs: Math.max(0, ...burst.filter((x) => x.refused).map((x) => x.ms)), totalMs: Date.now() - b0, ttftDuringMs: null };
  ev.decisions = r.status().decisions;

  const pass = ev.sharedTask.byHelper > 0 && ev.sharedTask.escalated > 0 && ev.sharedTask.fix.ok && ev.cancellation.cancelled && ev.cancellation.stoppedWithinMs < 1500 && ev.backpressure.refused === 3 && ev.backpressure.completed === 3;
  ev.pass = pass;
  const out = path.join(root, 'docs', `gate-b-${ev.at.replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(out, JSON.stringify(ev, null, 1));
  console.log(JSON.stringify({ pass, baselineTtftMs: ev.baselineTtftMs, shared: { ...ev.sharedTask, triage: ev.sharedTask.triage.map((t) => `#${t.id} ${t.via} ${t.label}${t.escalated ? ` (escalated: ${t.escalated})` : ''} truth=${t.truth} ${t.ms}ms`) }, cancellation: ev.cancellation, backpressure: ev.backpressure, evidence: out }, null, 1));
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error('ERR', e); process.exit(2); });
