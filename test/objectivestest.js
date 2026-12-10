// Durable objectives runtime (directive section 15, acceptance G and T). Run: node test/objectivestest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Objectives } = require(S + 'objectives.js');
const { Toolbox } = require(S + 'toolbox.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'objectives-'));
  let o = new Objectives({ dir });

  // creation, approval, state machine
  const a = o.create({ title: 'Build the phone app', purpose: 'An app for the phone', priority: 7, milestones: ['scaffold', 'build', 'install'], success: 'APK installs and opens', by: 'creator-a' });
  ok(a.id && a.state === 'queued' && a.milestones.length === 3 && a.priority === 7, 'an owner objective is queued with its milestones');
  const m = o.create({ title: 'Tidy logs', by: 'model', approved: false });
  ok(m.state === 'proposed', 'a model objective without approval waits as proposed');
  ok(throws(() => o.approve(m.id, 'model')), 'only an owner approves');
  o.approve(m.id, 'creator-b');
  ok(o.get(m.id).state === 'queued', 'approved, it is queued');
  ok(throws(() => o.transition(a.id, 'done')), 'invalid transitions are refused (queued → done)');

  // scheduling: priority, dependencies
  const dep = o.create({ title: 'Flash the board', priority: 9, dependsOn: [a.id], by: 'creator-a' });
  ok(o.next().id === a.id, 'next: the highest priority objective whose dependencies are done (the 9 waits for its dependency)');
  o.pause(m.id, 'creator-a');
  ok(o.get(m.id).state === 'paused' && !o.list().filter((x) => x.state === 'queued').some((x) => x.id === m.id), 'paused objectives are not scheduled');

  // a session, checkpoints, restart
  const s1 = o.begin(a.id, { chatId: 'chat-1' });
  ok(s1.state === 'running' && s1.sessions === 1 && o.forChat('chat-1')?.id === a.id, 'begin: running, session counted, bound to its chat');
  o.checkpoint(a.id, { milestone: 'scaffold', note: 'project created in apps/phone' });
  ok(o.get(a.id).milestones[0].done && o.get(a.id).checkpoints.length === 1, 'checkpoint ticks a milestone and records progress');
  o = new Objectives({ dir }); // Duet restarts mid-session
  const r = o.get(a.id);
  ok(r.state === 'queued' && /interrupted/.test(r.checkpoints.at(-1).note) && r.milestones[0].done, 'after a restart a running objective is queued again, interrupted, progress kept');
  ok(/scaffold.*done/i.test(o.brief(a.id)) && /build/.test(o.brief(a.id)) && /APK installs/.test(o.brief(a.id)), 'its brief resumes from the checkpoints (done and next milestones, success criteria)');

  // idempotent side effects
  let runs = 0;
  const once = () => o.effect(a.id, 'upload-apk', async () => { runs++; return 'uploaded'; });
  ok((await once()).result === 'uploaded' && (await once()).replayed && runs === 1, 'an effect with the same key runs once; a retry gets the recorded result');
  o.get(a.id).effects['send-mail'] = { state: 'intent', at: Date.now() }; o.save(); // crashed between intent and result
  let threw = false; try { await o.effect(a.id, 'send-mail', async () => { runs++; }); } catch { threw = true; }
  ok(threw && runs === 1 && o.get(a.id).state === 'blocked' && /send-mail/.test(o.get(a.id).blockedWhy), 'an uncertain effect is not repeated: the objective is blocked until it is reconciled');
  o.transition(a.id, 'queued', { by: 'creator-a', why: 'checked' });
  const rec = await o.effect(a.id, 'send-mail', async () => { runs++; }, { reconcile: async () => ({ done: true, result: 'found in sent items' }) });
  ok(rec.reconciled && rec.result === 'found in sent items' && runs === 1, 'with a reconciler it checks what happened instead of repeating it');

  // Toolbox: a side-effecting call done in an earlier session is replayed, not repeated
  let calls = 0;
  const box = new Toolbox().add({ id: 'core', defs: () => [{ name: 'run_command', parameters: { type: 'object', properties: { command: { type: 'string' } } } }, { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }], run: (n, args) => { calls++; return { output: `ran ${args.command || args.path}` }; } });
  o.attach(box);
  o.begin(a.id, { chatId: 'chat-2' });
  const set = box.for('head', { chatId: 'chat-2' });
  await set.run('run_command', { command: 'adb install app.apk' });
  await set.run('run_command', { command: 'adb install app.apk' });
  ok(calls === 2, 'within one session repeated calls run (tests may run twice)');
  o.endSession(a.id);
  o.begin(a.id, { chatId: 'chat-2' });
  let rr = await set.run('run_command', { command: 'adb install app.apk' });
  ok(calls === 2 && rr.replayed && /already done in session 2/.test(rr.output) && /ran adb install/.test(rr.output), 'in a later session the same side effect is replayed from the record, not repeated');
  rr = await set.run('read_file', { path: 'x.txt' });
  ok(calls === 3 && !rr.replayed, 'reads are never replayed');
  ok((await box.for('head', { chatId: 'other' }).run('run_command', { command: 'adb install app.apk' })).output === 'ran adb install app.apk', 'calls outside an objective are untouched');
  const { Governance } = require(S + 'governance.js');
  const gv = new Governance({ dir: path.join(dir, 'gov') });
  gv.attach(box); // attached after the objectives guard, yet it must run first
  gv.stop('creator-a', 'test');
  rr = await set.run('run_command', { command: 'adb install app.apk' });
  ok(rr.blocked && /emergency stop/.test(rr.output), 'governance runs before the objectives guard: an emergency stop beats a replay');
  gv.resume('creator-a');

  // budget and finishing
  ok(throws(() => o.finish(a.id, { ok: true, why: 'installed' })) && o.get(a.id).state === 'running', 'a model cannot finish an objective while milestones are open');
  o.checkpoint(a.id, { milestone: 'build' }); o.checkpoint(a.id, { milestone: 'install' });
  o.finish(a.id, { ok: true, why: 'installed' });
  ok(o.get(a.id).state === 'done', 'finish: done');
  ok(o.next().id === dep.id, 'its dependent is now runnable');
  const b = o.create({ title: 'Short budget', budget: { sessions: 1 }, by: 'creator-a', priority: 10 });
  o.begin(b.id, { chatId: 'c3' }); o.endSession(b.id);
  ok(throws(() => o.begin(b.id, { chatId: 'c3' })) && o.get(b.id).state === 'blocked' && /budget/.test(o.get(b.id).blockedWhy), 'an objective past its budget is blocked, not run again');
  const f = o.create({ title: 'Flaky', by: 'creator-a', maxRetries: 1 });
  o.begin(f.id, { chatId: 'c4' }); o.finish(f.id, { ok: false, why: 'network' });
  ok(o.get(f.id).state === 'queued' && o.get(f.id).retries === 1, 'a failure is retried within its retry limit');
  o.begin(f.id, { chatId: 'c4' }); o.finish(f.id, { ok: false, why: 'network again' });
  ok(o.get(f.id).state === 'failed', 'then it fails for good');
  const x = o.create({ title: 'Needs flaky', dependsOn: [f.id], by: 'creator-a', priority: 10 });
  o.next();
  ok(o.get(x.id).state === 'blocked' && /failed/.test(o.get(x.id).blockedWhy), 'an objective whose dependency failed is blocked, with the reason');
  o.cancel(dep.id, 'creator-a');
  ok(o.get(dep.id).state === 'cancelled' && throws(() => o.transition(dep.id, 'queued')), 'cancelled is final');

  // the model's tool
  const t = o.provider();
  let out = await t.run('objective', { action: 'create', title: 'Learn the CAN bus', purpose: 'diagnostics', milestones: ['read docs', 'sniff'] }, { agentName: undefined });
  ok(/created/.test(out.output) && o.list().some((y) => y.title === 'Learn the CAN bus' && y.by === 'model'), 'the model creates objectives with its tool');
  const mine = o.list().find((y) => y.title === 'Learn the CAN bus');
  o.begin(mine.id, { chatId: 'c5' });
  out = await t.run('objective', { action: 'checkpoint', milestone: 'read docs', note: 'docs read' }, { chatId: 'c5' });
  ok(o.get(mine.id).milestones[0].done && /checkpoint/i.test(out.output), 'checkpoint from inside its session (objective found by chat)');
  out = await t.run('objective', { action: 'done', note: 'sniffed the bus' }, { chatId: 'c5' });
  ok(out.exitCode === 1 && /not done yet/.test(out.output) && o.get(mine.id).state === 'running', 'done is refused while a milestone is open');
  await t.run('objective', { action: 'checkpoint', milestone: 'sniff', note: 'bus sniffed' }, { chatId: 'c5' });
  out = await t.run('objective', { action: 'done', note: 'sniffed the bus' }, { chatId: 'c5' });
  ok(o.get(mine.id).state === 'done', 'done from inside its session');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
