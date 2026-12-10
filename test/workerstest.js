// Specialist workers (directive section 15): bounded concurrency and spawning, budgets, lifecycle, no authority
// beyond the parent's, findings returned as unverified. Run: node test/workerstest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Workers } = require(S + 'workers.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workers-'));
  let w = new Workers({ dir, maxConcurrent: 2, maxPerTurn: 3, waitMs: 300 });

  const a = await w.acquire({ label: 'researcher', role: 'research', task: 'find the CAN pinout', turnId: 't1', parent: 'head', tools: ['web_search', 'fetch_url'], budget: { steps: 10, minutes: 5 } });
  ok(a.id && !a.refused && a.signal && w.running().length === 1, 'a worker starts with an id, an abort signal and a record');
  const rec = w.get(a.id);
  ok(rec.responsibility === 'research' && rec.objective === 'find the CAN pinout' && rec.budget.steps === 10 && rec.permissions.join() === 'web_search,fetch_url' && rec.memory === 'shared memory (read), own mailbox' && rec.state === 'running', 'its record: responsibility, objective, budget, permissions, memory scope, state');
  const b = await w.acquire({ label: 'coder', role: 'engineering', task: 'write the parser', turnId: 't1', parent: 'head' });
  ok(!b.refused && w.running().length === 2, 'a second worker runs alongside');

  // concurrency: the third waits for a slot
  let third = null;
  const p3 = w.acquire({ label: 'qa', role: 'qa', task: 'test it', turnId: 't1', parent: 'head' }).then((l) => { third = l; });
  await sleep(50);
  ok(third === null && w.queued() === 1, 'at the concurrency limit the next worker waits');
  a.end({ ok: true, report: 'pinout found', steps: 4 });
  await p3;
  ok(third && !third.refused && w.running().length === 2, 'it starts when a slot frees');
  ok(w.get(a.id).state === 'done' && w.get(a.id).steps === 4 && w.get(a.id).ms >= 0, 'a finished worker is recorded done with steps and time');

  // per-turn spawn limit
  const four = await w.acquire({ label: 'extra', role: 'review', task: 'review', turnId: 't1', parent: 'head' });
  ok(four.refused && /3 workers/.test(four.reason), `a turn cannot start more than its limit (${four.reason})`);

  // waiting too long is refused, not hung
  const other = await w.acquire({ label: 'late', role: 'review', task: 'x', turnId: 't2', parent: 'head' });
  ok(other.refused && /busy/.test(other.reason), 'a worker that cannot get a slot in time is refused');
  b.end({ ok: false, report: 'compile error' });
  ok(w.get(b.id).state === 'failed', 'a failed worker is recorded failed');

  // budget: minutes elapse → the signal aborts and the state says why
  const fast = new Workers({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'workers2-')), maxConcurrent: 1, maxPerTurn: 5, waitMs: 100 });
  const t = await fast.acquire({ label: 'slow', role: 'math', task: 'long sum', turnId: 'x', parent: 'head', budget: { minutes: 0.002 } });
  await sleep(250);
  ok(t.signal.aborted && fast.get(t.id).state === 'timed-out', 'a worker past its time budget is stopped (timed-out)');
  t.end({ ok: true, report: 'late' });
  ok(fast.get(t.id).state === 'timed-out', 'and a late report does not change that');

  // the parent's stop stops its workers
  const ac = new AbortController();
  const c = await fast.acquire({ label: 'child', role: 'research', task: 'y', turnId: 'x', parent: 'head', signal: ac.signal });
  ac.abort();
  ok(c.signal.aborted && fast.get(c.id).state === 'cancelled', 'stopping the parent cancels its workers');

  // a freed slot goes to the waiter, not to a newcomer arriving at the same moment
  const one = new Workers({ maxConcurrent: 1, maxPerTurn: 9, waitMs: 200 });
  const first = await one.acquire({ label: 'a', turnId: 'r' });
  let waiter = null; const pw = one.acquire({ label: 'b', turnId: 'r' }).then((l) => { waiter = l; });
  await sleep(10);
  first.end({ ok: true });
  const newcomer = one.acquire({ label: 'c', turnId: 'r' });
  await pw;
  ok(waiter && !waiter.refused && one.running().length === 1, 'the waiter gets the freed slot and concurrency stays at 1');
  waiter.end({ ok: true });
  ok(!(await newcomer).refused && one.running().length === 1, 'the newcomer runs after it');

  // authority: a worker never gets tools the parent does not have
  ok(JSON.stringify(Workers.narrow(['run_command', 'write_file'], ['run_command', 'read_file', 'duet_self_update'])) === JSON.stringify(['run_command']), 'a worker asking for tools beyond its parent gets only the overlap');
  ok(Workers.narrow(null, ['read_file', 'list_dir']).join() === 'read_file,list_dir', 'no list: the parent\'s tools');

  // findings come back marked for verification
  ok(/unverified/i.test(w.reportText('researcher', 'pinout found')) && /pinout found/.test(w.reportText('researcher', 'pinout found')), 'the report is returned marked unverified (the head checks it)');

  // stats per role (used by strategy learning) and persistence
  third.end({ ok: true, report: 'tests pass' });
  const st = w.stats();
  ok(st.research.n === 1 && st.research.ok === 1 && st.engineering.ok === 0 && st.qa.ok === 1, 'success counted per role');
  w = new Workers({ dir });
  ok(w.history().length === 3 && w.history().some((h) => h.label === 'coder' && h.state === 'failed'), 'history survives a restart');
  ok(w.running().length === 0, 'nothing is left marked running after a restart');

  // integration: the real runSubAgent runs under a lease, records the strategy, and honours the per-answer limit
  try {
    const { TurnRunner, sharedOf } = require(S + 'orchestrator.js');
    const bdir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'workers-run-')), 'data', 'brain'); fs.mkdirSync(bdir, { recursive: true });
    const brain = { dir: bdir, saveMemory: () => {}, listMemories: () => [], isQuarantined: () => false, noteAgentRun: () => {} };
    let mode = 'ok';
    const fake = {
      brain, useBrain: false, settings: { workerMaxPerTurn: 2, workerMinutes: 0.003 }, turn: { id: 'turn-1' }, chat: { id: 'c' }, abort: new AbortController(),
      activity: () => ({ end() {} }), emit() {}, recordUsage() {}, askCtx: () => ({}), toolbox: () => ({ for: () => ({ defs: [], names: () => ['run_command', 'read_file', 'write_file', 'edit_file', 'list_dir', 'web_search', 'fetch_url'] }) }),
      localRunOptions: () => ({ signal: fake.abort.signal }),
      local: { runAgent: async ({ signal }) => {
        if (mode === 'slow') await new Promise((res, rej) => { const tm = setTimeout(res, 2000); signal.addEventListener('abort', () => { clearTimeout(tm); rej(new Error('aborted')); }); });
        return { text: 'found it', usage: { input: 1, output: 1 }, modelName: 'stub' };
      } },
    };
    const run = (role) => TurnRunner.prototype.runSubAgent.call(fake, { name: 'helper', role, tools: [] }, 'do it', {});
    const r1 = await run('research');
    ok(/unverified/.test(r1.output) && /found it/.test(r1.output), 'a sub-agent report comes back marked unverified');
    const sh = sharedOf(brain);
    ok(sh.workers.history().at(-1).state === 'done' && sh.strategies.stats('workers').spawn_agent.ok === 1, 'it ran as a worker (done) and its outcome feeds strategy learning');
    mode = 'slow';
    const r2 = await run('slow research');
    ok(r2.exitCode === -1 && /budget/.test(r2.output) && sh.workers.history().at(-1).state === 'timed-out', `a sub-agent past its time budget is stopped and the answer continues (${r2.output})`);
    mode = 'ok';
    const r3 = await run('third');
    ok(r3.exitCode === -1 && /limit 2 workers/.test(r3.output), 'the per-answer limit refuses a third worker');
  } catch (e) { ok(false, `integration: ${e.stack}`); }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
