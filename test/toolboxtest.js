const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Toolbox } = require(S + 'toolbox.js');
const { buildToolbox, headToolDefsFor } = require(S + 'orchestrator.js');
const { Plans } = require(S + 'plan.js');
const { Jobs } = require(S + 'jobs.js');
const { LocalModel, TOOL_DEFS } = require(S + 'local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  // Toolbox
  const box = new Toolbox()
    .add({ id: 'a', defs: (sc) => [{ name: 'x' }, ...(sc === 'head' ? [{ name: 'y' }] : [])], run: (n, a, ctx) => ({ output: `${n}:${a.v}:${ctx.scope}:${ctx.chatId}` }) })
    .add({ id: 'b', defs: () => [{ name: 'x' }, { name: 'boom' }], run: () => { throw new Error('kaput'); } });
  const h = box.for('head', { chatId: 'c1' });
  ok(h.names().join() === 'x,y,boom', 'first provider wins a name; scopes filter');
  ok((await h.run('x', { v: 1 })).output === 'x:1:head:c1', 'routes with set context and scope');
  ok((await h.run('boom')).exitCode === -1 && /kaput/.test((await h.run('boom')).output), 'provider error becomes a failed result');
  ok(/not available/.test((await h.run('nope')).output), 'unknown tool: clear error');
  ok(!box.for('agent').has('y'), 'agent scope narrower');

  // The real toolbox
  const headSet = buildToolbox({ brain: null }).for('head'); const head = headSet.all.map((d) => d.name);
  for (const n of ['run_command', 'read_file', 'write_file', 'edit_file', 'job', 'plan', 'system']) ok(head.includes(n), `head has ${n}`);
  ok(head.indexOf('run_command') === 0, 'core tools first (cache prefix order)');
  const extra = headToolDefsFor(null, null).map((d) => d.name);
  ok(!extra.includes('run_command') && extra.includes('job'), 'headToolDefsFor = toolbox minus core');
  const agentSet = buildToolbox({ brain: null }).for('agent', { allow: ['read_file'] }).names();
  ok(agentSet.includes('read_file') && !agentSet.includes('run_command') && !agentSet.includes('job'), 'allow narrows every provider for sub-agents (no job tool unless listed)');
  ok(buildToolbox({ brain: null }).for('agent', { allow: ['read_file'], alsoAllow: ['job'] }).names().includes('job'), 'alsoAllow adds named extras to a narrowed set');

  // Plans
  const pdir = fs.mkdtempSync(path.join(os.tmpdir(), 'plans-'));
  const P = new Plans({ dir: pdir });
  let r = P.run('chat1', { action: 'set', title: 'Build app', steps: ['1. scaffold', '- write code', 'test'] });
  ok(/\[Plan\] Build app \(0\/3 done\)/.test(r.output) && /1\. \[ \] scaffold/.test(r.output), 'plan set renders, list markers stripped');
  r = P.run('chat1', { action: 'update', step: 1, status: 'done', note: 'vite' });
  ok(/1\. \[x\] scaffold — vite/.test(r.output), 'plan update');
  P.run('chat1', { action: 'add', steps: ['deploy to phone'] });
  ok(P.get('chat1').steps.length === 4, 'plan add');
  ok(P.render('chat1', { openOnly: true }).startsWith('[Plan]'), 'open plan renders');
  for (let i = 2; i <= 4; i++) P.run('chat1', { action: 'update', step: i, status: 'done' });
  ok(P.render('chat1', { openOnly: true }) === '', 'finished plan is not re-sent');
  ok(P.run('chat2', { action: 'update', step: 1 }).exitCode === -1, 'update without plan errors');

  // Jobs
  const J = new Jobs({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-')) });
  const jp = J.provider();
  const st = await jp.run('job', { action: 'start', command: "Write-Output 'hello-job'; Start-Sleep 1; exit 3", name: 'test' }, {});
  const id = /Started (job-\w+)/.exec(st.output)[1];
  ok((await jp.run('job', { action: 'status', id })).output.includes('running'), 'job runs in background');
  const w = await jp.run('job', { action: 'wait', id, timeout_sec: 30 });
  ok(/exit 3/.test(w.output) && /hello-job/.test(w.output) && w.exitCode === 3, 'job wait: exit code and output');
  const long = /Started (job-\w+)/.exec((await jp.run('job', { action: 'start', command: 'Start-Sleep 60' }, {})).output)[1];
  const stopped = await jp.run('job', { action: 'stop', id: long });
  ok(/stopped/.test(stopped.output), 'job stop');
  ok((await jp.run('job', { action: 'list' })).output.split('\n').length === 2, 'job list');

  // runAgent through a toolset
  const m = Object.create(LocalModel.prototype);
  m.cfg = () => ({ kind: 'polystrata', model: 'strata', ctx: 32768, tools: 'full', url: 'x' });
  m.getSettings = () => ({});
  const replies = [{ content: '', toolCalls: [{ id: 'c1', name: 'plan', args: { action: 'set', steps: ['a', 'b'] } }] }, { content: 'done', toolCalls: [] }];
  let declared = null;
  m.chatOnce = async (o) => { declared = declared || o.tools.map((t) => t.name); const x = replies.shift(); o.onDelta?.(x.content); return { usage: { input: 1, output: 1 }, finish: 'stop', ...x }; };
  const tb = buildToolbox({ brain: null });
  const ran = [];
  const set = tb.for('head', { chatId: 'agentchat' });
  const spy = { ...set, run: async (n, a, c) => { ran.push(n); return set.run(n, a, c); } };
  const res = await m.runAgent({ system: 's', prompt: 'p', workspace: '.', toolset: spy, maxSteps: 0, onTool: () => {} });
  ok(res.text === 'done' && ran.join() === 'plan', 'runAgent runs tools through the toolset');
  ok(declared.includes('job') && declared.includes('galaxy') && !declared.includes('system'), 'the model is told about the toolbox tools');
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
