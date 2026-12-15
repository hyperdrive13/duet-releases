// Crew (src/crew.js): multi-agent teams. Agents carry an engine (local or a cloud model); members resolve from saved
// agents, engine names and "engine:role"; the four patterns (parallel, pipeline, debate, supervisor) pass the right
// briefs, survive a failing member and honour a stop; agents keep their engine and maker in the store; duetctl's agent
// tool lets any model create, run and team agents (and refuses an agent starting agents); run_team in a chat turn
// resolves members and reports. Run: node test/crewtest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const crew = require(S + 'crew.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  // ---- engines and members ----
  ok(crew.normEngine('Claude') === 'claude' && crew.normEngine('codex') === 'chatgpt' && crew.normEngine('agy') === 'gemini' && crew.normEngine('nonsense') === 'local' && crew.normEngine() === 'local', 'engine names normalise (aliases, unknown → local)');
  const saved = { tester: { name: 'tester', role: 'writes tests', instructions: 'Be thorough.', engine: 'gemini', tools: ['read_file'] } };
  const get = (n) => saved[n] || null;
  const m1 = crew.resolveMember('tester', get);
  ok(m1 && m1.engine === 'gemini' && m1.instructions === 'Be thorough.' && !m1.adhoc, 'a saved agent resolves with its engine and instructions');
  const m2 = crew.resolveMember('claude', get);
  ok(m2 && m2.engine === 'claude' && m2.adhoc, 'an engine name resolves to a helper on that engine');
  const m3 = crew.resolveMember('grok:security reviewer', get);
  ok(m3 && m3.engine === 'grok' && m3.role === 'security reviewer', '"engine:role" resolves to a role on that engine');
  const m4 = crew.resolveMember('local:planner', get);
  ok(m4 && m4.engine === 'local' && m4.role === 'planner', '"local:role" works too');
  ok(crew.resolveMember('nobody', get) === null, 'an unknown name does not resolve');
  ok(/Be thorough\./.test(crew.memberPrompt(m1, 'Test X')) && /Test X/.test(crew.memberPrompt(m1, 'Test X')) && /concise report/.test(crew.memberPrompt(m1, 'Test X')), 'a member brief holds its instructions, the task and the report ask');
  ok(Array.isArray(crew.parseJson('Plan:\n```json\n[{"member":1,"subtask":"a"}]\n```')) && crew.parseJson('nope') === null && crew.parseJson('x {"a":1} y').a === 1, 'JSON plans are pulled out of replies');

  // ---- patterns ----
  const A = { name: 'a', engine: 'local' }, B = { name: 'b', engine: 'claude' }, C = { name: 'c', engine: 'gemini' };
  let log = [];
  const ask = async (m, p) => { log.push([m.name, p]); return `${m.name}-out`; };

  let r = await crew.runTeam({ pattern: 'parallel', members: [A, B], task: 'T', ask });
  ok(r.pattern === 'parallel' && r.steps.length === 2 && /a-out/.test(r.final) && /b-out/.test(r.final), 'parallel with no judge: both answer, the reports are merged');

  log = [];
  r = await crew.runTeam({ pattern: 'parallel', members: [A, B], task: 'T', ask, judge: C });
  ok(r.steps.length === 3 && r.final === 'c-out' && /a-out/.test(log[2][1]) && /b-out/.test(log[2][1]), 'parallel with a judge: the judge sees both answers and writes the final');

  log = [];
  r = await crew.runTeam({ pattern: 'pipeline', members: [A, B, C], task: 'T', ask });
  ok(log.map((x) => x[0]).join() === 'a,b,c' && /a-out/.test(log[1][1]) && /b-out/.test(log[2][1]) && r.final === 'c-out', 'pipeline: in order, each stage gets the previous output');

  log = [];
  r = await crew.runTeam({ pattern: 'debate', members: [A, B], task: 'T', ask, rounds: 2 });
  ok(r.steps.filter((s) => s.phase === 'answer').length === 2 && r.steps.filter((s) => /^round/.test(s.phase)).length === 4 && r.steps.at(-1).phase === 'judge', 'debate: answers, 2 rounds of critique each, then a judge');
  ok(log.filter((x) => /The other agents answered/.test(x[1])).every(([who, p]) => !p.includes(`### ${who}\n`)), 'in a debate round no agent is shown its own answer as another agent\'s');

  log = [];
  const askPlan = async (m, p) => { log.push([m.name, p]); if (/Reply with ONLY a JSON array/.test(p)) return '[{"member":1,"subtask":"part one"},{"member":2,"subtask":"part two"}]'; return `${m.name}-out`; };
  r = await crew.runTeam({ pattern: 'supervisor', members: [A, B, C], task: 'Big T', ask: askPlan });
  const work = r.steps.filter((s) => s.phase === 'work');
  ok(r.steps[0].phase === 'plan' && r.steps[0].member === 'a' && work.map((s) => s.member).join() === 'b,c', 'supervisor: the first member leads and assigns parts to the others');
  ok(log.some(([n, p]) => n === 'b' && /part one/.test(p)) && log.some(([n, p]) => n === 'c' && /part two/.test(p)) && r.steps.at(-1).phase === 'synthesis' && r.final === 'a-out', 'each worker gets its part; the lead writes the final');
  log = [];
  r = await crew.runTeam({ pattern: 'supervisor', members: [A, B], task: 'T', ask });
  ok(r.steps.filter((s) => s.phase === 'work').length === 1 && log.some(([n, p]) => n === 'b' && /T/.test(p)), 'supervisor with no usable plan: workers take the whole task');

  const askFail = async (m) => { if (m.name === 'b') throw new Error('limit reached'); return `${m.name}-out`; };
  r = await crew.runTeam({ pattern: 'parallel', members: [A, B], task: 'T', ask: askFail, judge: C });
  ok(r.steps.some((s) => s.member === 'b' && /limit/.test(s.error)) && r.final === 'c-out', 'a failing member is reported and the team carries on');
  ok(/1 of|2 of 3/.test(crew.teamReport(r)) && /Failed: b/.test(crew.teamReport(r)), 'the team report says which steps failed');

  // the lead given as judge is the same agent as a listed member: it plans, it doesn't also get a part
  log = [];
  r = await crew.runTeam({ pattern: 'supervisor', members: [{ ...A }, B, C], judge: { ...A }, task: 'Big T', ask: askPlan });
  ok(r.steps.filter((s) => s.phase === 'work').every((s) => s.member !== 'a'), 'supervisor: a judge that is also a member is recognised by name');

  // at most `concurrency` members work at once
  let now = 0, peak = 0;
  const slow = async (m) => { now++; peak = Math.max(peak, now); await new Promise((res) => setTimeout(res, 20)); now--; return `${m.name}-out`; };
  await crew.runTeam({ pattern: 'parallel', members: ['a', 'b', 'c', 'd', 'e'].map((n) => ({ name: n, engine: 'claude' })), task: 'T', ask: slow, concurrency: 2 });
  ok(peak === 2, `no more than 2 members ran at once (peak ${peak})`);

  const ac = new AbortController(); ac.abort();
  let threw = false;
  try { await crew.runTeam({ pattern: 'parallel', members: [A], task: 'T', ask, signal: ac.signal }); } catch { threw = true; }
  ok(threw, 'a stopped team does not start members');
  threw = false;
  try { await crew.runTeam({ pattern: 'parallel', members: [], task: 'T', ask }); } catch { threw = true; }
  ok(threw, 'a team needs members');

  // ---- the agent store keeps engine and maker ----
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-'));
  const { Brain } = require(S + 'brain.js');
  const brain = new Brain(root);
  let a = brain.saveAgent({ name: 'Researcher', role: 'digs', instructions: 'Find sources.', engine: 'Claude', createdBy: 'claude' });
  ok(a.engine === 'claude' && a.createdBy === 'claude' && a.name === 'researcher', 'a saved agent keeps its engine and who made it');
  a = brain.saveAgent({ name: 'researcher', role: 'digs deeper' });
  ok(a.engine === 'claude' && a.createdBy === 'claude' && a.role === 'digs deeper', 'updating an agent keeps its engine and maker');
  ok(brain.saveAgent({ name: 'plain', instructions: 'x' }).engine === 'local', 'an agent with no engine runs locally');

  // ---- duetctl agent ----
  const { makeTools } = require(S + 'ctl-tools.js');
  const events = [], asked = [];
  const tools = makeTools({ brain, emit: (e) => events.push(e), store: { settings: {}, chats: [] }, crewAsk: async (m, p, o) => { asked.push({ m, p, o }); return `${m.name} report`; } });
  let out = await tools.agent.run({ action: 'create', name: 'reviewer', role: 'reviews code', instructions: 'Be strict.' }, { model: 'gemini' });
  ok(/Saved agent "reviewer" \(engine: gemini\)/.test(out) && brain.getAgent('reviewer').createdBy === 'gemini' && events.some((e) => e.type === 'agents-changed'), 'a cloud model creates an agent (on its own engine by default)');
  out = await tools.agent.run({ action: 'create', name: 'local-helper', instructions: 'x', engine: 'local', tools: 'read_file,list_dir' }, { model: 'grok' });
  ok(brain.getAgent('local-helper').engine === 'local' && brain.getAgent('local-helper').tools.join() === 'read_file,list_dir', 'it can pick another engine and the tools');
  await tools.agent.run({ action: 'create', name: 'reviewer', instructions: 'Be stricter.' }, { model: 'claude' });
  ok(brain.getAgent('reviewer').engine === 'gemini' && brain.getAgent('reviewer').instructions === 'Be stricter.', 'updating an agent through duetctl keeps its engine (no silent switch to the caller)');
  out = await tools.agent.run({ action: 'list' }, { model: 'claude' });
  ok(/reviewer \[gemini\].*made by Gemini/.test(out) && /researcher \[claude\]/.test(out), 'list shows engine and maker');
  out = await tools.agent.run({ action: 'run', name: 'reviewer', task: 'Review main.js' }, { model: 'claude' });
  ok(/reviewer report/.test(out) && asked[0].m.engine === 'gemini' && /Review main\.js/.test(asked[0].p) && asked[0].o.by === 'claude' && brain.getAgent('reviewer').runs === 1, 'run hands the task to the agent on its engine and counts the run');
  out = await tools.agent.run({ action: 'team', pattern: 'parallel', members: 'reviewer,claude', judge: 'researcher', task: 'Audit' }, { model: 'chatgpt' });
  ok(/Team \(parallel\) finished: 3 of 3/.test(out) && /researcher report/.test(out), 'team runs a pattern with saved agents, engine helpers and a judge');
  out = await tools.agent.run({ action: 'team', members: 'reviewer,ghost', task: 'x' }, { model: 'claude' });
  ok(out.exitCode === 2 && /ghost/.test(out.output), 'an unknown team member is named');
  out = await tools.agent.run({ action: 'run', name: 'reviewer', task: 'x' }, { model: 'claude', agent: 'reviewer' });
  ok(out.exitCode === 1 && /cannot start agents/.test(out.output), 'an agent cannot start agents through duetctl');
  out = await tools.agent.run({ action: 'create', name: 'sub', instructions: 'x' }, { model: 'claude', agent: 'reviewer' });
  ok(out.exitCode === 1, 'an agent cannot create agents through duetctl');
  out = await tools.agent.run({ action: 'delete', name: 'local-helper' }, { model: 'user' });
  ok(!brain.getAgent('local-helper') && /Deleted/.test(out), 'delete removes an agent');

  // ---- run_team inside a chat turn ----
  try {
    const { TurnRunner } = require(S + 'orchestrator.js');
    const ran = [];
    const fake = {
      brain, abort: new AbortController(), send() {}, emit() {},
      runMember: async (def, task) => { ran.push({ def, task }); return def.name === 'bad' ? { output: 'nope', exitCode: -1 } : { output: `Report from agent ${def.name} (x):\n${def.name} says hi` }; },
    };
    const res = await TurnRunner.prototype.runTeamTool.call(fake, { pattern: 'pipeline', members: ['researcher', 'gemini:checker'], task: 'Write it' }, { id: 'e1' });
    ok(/Team \(pipeline\) finished: 2 of 2/.test(res.output) && ran[0].def.engine === 'claude' && ran[1].def.engine === 'gemini' && /researcher says hi/.test(ran[1].task), 'run_team resolves members on their engines and passes the pipeline along');
    ok(!/^Report from/m.test(ran[1].task), 'report headers are stripped before the next member reads them');
    ok(ran.every((x) => x.def._brief), 'team steps are marked, so they skip per-step run counts and the per-answer worker limit');
    const before = brain.getAgent('researcher').runs || 0;
    await TurnRunner.prototype.runTeamTool.call(fake, { pattern: 'debate', members: ['researcher', 'claude:critic'], rounds: 2, task: 'Argue' }, {});
    ok((brain.getAgent('researcher').runs || 0) === before + 1, 'a team counts one run per saved member, not one per round');
    const bad = await TurnRunner.prototype.runTeamTool.call(fake, { pattern: 'parallel', members: ['ghost'], task: 'x' }, {});
    ok(bad.exitCode === -1 && /ghost/.test(bad.output), 'run_team names unknown members');
    const off = await TurnRunner.prototype.runCloudAgent.call({ settings: { enabledModels: ['claude', 'local'] }, brain: null, useBrain: false, chat: { id: 'c' }, abort: new AbortController() }, { name: 'x', engine: 'grok' }, 'task', {});
    ok(off.exitCode === -1 && /switched off/.test(off.output), 'a cloud agent on a model that is switched off is refused with a reason');
  } catch (e) { ok(false, `orchestrator: ${e.stack}`); }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
