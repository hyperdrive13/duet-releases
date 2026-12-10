// Workflow guarantees (agent platform A06/A07): no silent repeat of a side effect after a crash, milestones before done,
// owners' objectives stay theirs, sub-agents never get more tools than their parent and always have a step budget.
// Run: node test/workflowtest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Objectives } = require(S + 'objectives.js');
const { Toolbox } = require(S + 'toolbox.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-'));
  let o = new Objectives({ dir });

  // A crash while a side-effecting call runs: after the restart it is neither repeated silently nor skipped silently.
  const a = o.create({ title: 'Flash firmware', by: 'creator-a' });
  let flashes = 0, hang = null;
  const mkBox = (obj) => {
    const box = new Toolbox().add({ id: 'core', defs: () => [{ name: 'run_command', parameters: { type: 'object', properties: { command: { type: 'string' } } } }],
      run: async () => { flashes++; if (hang) await hang; return { output: 'flashed' }; } });
    obj.attach(box);
    return box;
  };
  o.begin(a.id, { chatId: 'c1' });
  hang = new Promise(() => {}); // the call never returns: Duet "stops" while it runs
  mkBox(o).for('head', { chatId: 'c1' }).run('run_command', { command: 'flash board.bin' });
  await new Promise((r) => setImmediate(r));
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'objectives.json'), 'utf8'));
  ok(Object.values(raw.items[0].calls).some((c) => c.state === 'intent'), 'intent is on disk before the side effect finishes');
  hang = null;
  o = new Objectives({ dir }); // restart
  ok(Object.values(o.get(a.id).calls).some((c) => c.state === 'uncertain'), 'after a restart the half-done call is marked uncertain');
  ok(/Uncertain/.test(o.brief(a.id)) && /run_command/.test(o.brief(a.id)), 'the resume brief lists the uncertain call');
  o.begin(a.id, { chatId: 'c2' });
  const set = mkBox(o).for('head', { chatId: 'c2' });
  let r = await set.run('run_command', { command: 'flash board.bin' });
  ok(flashes === 1 && r.exitCode === 1 && /may already have happened/.test(r.output), 'the same call is not repeated blindly: the model is told to check first');
  r = await set.run('run_command', { command: 'flash board.bin' });
  ok(flashes === 2 && r.output === 'flashed', 'after the warning, calling it again runs it (the model checked)');
  o.endSession(a.id); o.begin(a.id, { chatId: 'c3' });
  r = await mkBox(o).for('head', { chatId: 'c3' }).run('run_command', { command: 'flash board.bin' });
  ok(flashes === 2 && /already done in session/.test(r.output), 'once done it is replayed in later sessions, not repeated');

  // Milestones before done.
  const b = o.create({ title: 'Ship app', milestones: ['build', 'test'], by: 'model', approved: true });
  o.begin(b.id, { chatId: 'c4' });
  ok(throws(() => o.finish(b.id, { ok: true })) && o.get(b.id).state === 'running', 'a model cannot mark it done with milestones open');
  ok(o.finish(b.id, { ok: false, why: 'no SDK' }).state === 'queued', 'failing is always allowed (retry)');
  const c = o.create({ title: 'Owner override', milestones: ['x'], by: 'creator-a' });
  o.begin(c.id, { chatId: 'c5' });
  ok(o.finish(c.id, { ok: true, by: 'creator-b' }).state === 'done', 'an owner can close it anyway');

  // Owners' objectives stay theirs.
  const own = o.create({ title: 'Owner goal', by: 'creator-a' });
  ok(throws(() => o.cancel(own.id, 'model')) && o.get(own.id).state === 'queued', 'a model cannot cancel an owner objective');
  ok(throws(() => o.pause(own.id, 'Agent-7')), 'nor pause it');
  const prop = o.create({ title: 'Model idea', by: 'model', approved: false });
  o.approve(prop.id, 'creator-b');
  ok(throws(() => o.cancel(prop.id, 'model')), 'once an owner approved a model objective it is theirs too');
  const mine = o.create({ title: 'Model own', by: 'model', approved: true });
  ok(o.pause(mine.id, 'model').state === 'paused', 'a model can pause its own unapproved-by-owner objective');
  const tool = o.provider();
  const out = await tool.run('objective', { action: 'cancel', id: own.id }, { agentName: 'model' });
  ok(out.exitCode === 1 && /belongs to an owner/.test(out.output), 'the tool reports the refusal instead of throwing');

  // Sub-agents: narrowed to the parent's tools, with a step budget even when the setting is unlimited.
  const { TurnRunner, sharedOf } = require(S + 'orchestrator.js');
  const bdir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'wf-run-')), 'data', 'brain'); fs.mkdirSync(bdir, { recursive: true });
  const brain = { dir: bdir, saveMemory: () => {}, listMemories: () => [], isQuarantined: () => false, noteAgentRun: () => {}, getAgent: () => null };
  let seen = null;
  const parent = ['read_file', 'list_dir', 'search_memory'];
  const fake = {
    brain, useBrain: false, settings: { subAgentSteps: 0 }, turn: { id: 't' }, chat: { id: 'c' }, abort: new AbortController(),
    activity: () => ({ end() {} }), emit() {}, recordUsage() {}, askCtx: () => ({}),
    toolbox: () => ({ for: (scope, ctx) => { if (scope === 'agent') seen = { ...ctx }; return { defs: [], names: () => parent }; } }),
    localRunOptions: () => ({}),
    local: { runAgent: async (opts) => { seen.maxSteps = opts.maxSteps; return { text: 'done', usage: { input: 1, output: 1 }, modelName: 'stub' }; } },
  };
  void sharedOf;
  await TurnRunner.prototype.runSubAgent.call(fake, { name: 'builder', role: 'build', tools: ['read_file', 'run_command', 'write_file'] }, 'go', {});
  ok(seen && seen.allow.join() === 'read_file', `a sub-agent gets only the tools its parent has (asked read/run/write, parent read-only → ${seen?.allow})`);
  ok(seen.maxSteps === 25, 'subAgentSteps 0 (unlimited) still gives a worker a 25-step budget');
  fake.settings.subAgentSteps = 8;
  await TurnRunner.prototype.runSubAgent.call(fake, { name: 'builder', role: 'build', tools: ['read_file'] }, 'go', {});
  ok(seen.maxSteps === 8, 'an explicit subAgentSteps is used');
  const none = await TurnRunner.prototype.runSubAgent.call(fake, { name: 'flasher', role: 'flash', tools: ['run_command'] }, 'go', {});
  ok(none.exitCode === -1 && /none of the tools/.test(none.output), 'a worker whose tools the parent lacks is not started');

  // Toolbox narrowing covers every provider.
  const box = new Toolbox()
    .add({ id: 'a', defs: () => [{ name: 'read_file' }, { name: 'run_command' }], run: () => ({ output: '' }) })
    .add({ id: 'b', defs: () => [{ name: 'job' }, { name: 'search_memory' }], run: () => ({ output: '' }) });
  const names = box.for('agent', { allow: ['read_file'], alsoAllow: ['search_memory'] }).names();
  ok(names.join() === 'read_file,search_memory', `allow narrows all providers; alsoAllow adds read-only extras (${names})`);

  // Background jobs outlive Duet: started outside its job object, exit code kept across a restart.
  if (process.platform === 'win32') {
    const { Jobs } = require(S + 'jobs.js');
    const jdir = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-jobs-'));
    const j = await new Jobs({ dir: jdir }).start({ command: "Write-Output 'flashing'; Start-Sleep 3; exit 5", name: 'flash' });
    const parent = require('child_process').execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${j.pid}"; (Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)").Name`], { encoding: 'utf8', windowsHide: true }).trim();
    ok(j.detached && /^WmiPrvSE\.exe$/i.test(parent), `a job is started by WMI, outside Duet's job object (parent: ${parent})`);
    const after = new Jobs({ dir: jdir }); // Duet restarted: a new instance with no live handles
    ok(after.status(j.id).running, 'after a restart the job is still seen running');
    const done = await after.wait(j.id, 30);
    ok(!done.running && done.exitCode === 5 && !done.lost && /flashing/.test(after.output(j.id)), `its real exit code and output are kept (exit ${done.exitCode})`);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
