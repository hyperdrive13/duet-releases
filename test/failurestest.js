// Failure intelligence (directive section 19). Run: node test/failurestest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Failures, classify } = require(S + 'failures.js');
const { Toolbox } = require(S + 'toolbox.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  // classification of what went wrong, from the error itself
  ok(classify('ENOENT: no such file or directory, open C:/x/y.txt', 'read_file') === 'environment', 'missing file → environment');
  ok(classify('JavaScript heap out of memory', 'run_command') === 'resource', 'out of memory → resource');
  ok(classify('connect ECONNREFUSED 127.0.0.1:8080 (llama-server not running)', 'chat') === 'engine', 'local engine down → engine');
  ok(classify('fetch failed: getaddrinfo ENOTFOUND example.invalid', 'fetch_url') === 'integration', 'network → integration');
  ok(classify("TypeError: Cannot read properties of undefined (reading 'x')", 'galaxy') === 'application', 'a code exception → application');
  ok(classify('Invalid value for setting localCtx', 'x') === 'configuration', 'bad setting → configuration');
  ok(classify('exit code 1', 'run_command') === 'tool', 'anything else from a tool → tool');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'failures-'));
  const notes = [];
  let t = 1000;
  let f = new Failures({ dir, remember: (m) => notes.push(m), now: () => t, maxRepeat: 2 });
  const r1 = f.record({ source: 'tool', name: 'run_command', args: { command: 'gradle build' }, output: 'gradle : The term gradle is not recognized', exitCode: 1, intended: 'build the app' });
  ok(r1.id && r1.category === 'environment' && r1.intended === 'build the app' && r1.sig, 'a failure is recorded with intent, category and a signature');
  ok(f.guard('run_command', { command: 'gradle build' }).allow !== false, 'one failure: a retry is allowed');
  t += 1000;
  f.record({ source: 'tool', name: 'run_command', args: { command: 'gradle build' }, output: 'gradle : The term gradle is not recognized', exitCode: 1 });
  const g = f.guard('run_command', { command: 'gradle build' });
  ok(g.allow === false && /failed 2 times/.test(g.reason) && /change/.test(g.reason), `the same call failing twice is not repeated unchanged (${g.reason?.slice(0, 80)})`);
  ok(f.guard('run_command', { command: '.\\gradlew.bat build' }).allow !== false, 'a changed call is allowed');
  f.succeeded('run_command', { command: 'gradle build' });
  ok(f.guard('run_command', { command: 'gradle build' }).allow !== false, 'a success clears the streak');
  f.record({ source: 'tool', name: 'run_command', args: { command: 'gradle build' }, output: 'not recognized', exitCode: 1 });
  f.record({ source: 'tool', name: 'run_command', args: { command: 'gradle build' }, output: 'not recognized', exitCode: 1 });
  ok(f.guard('run_command', { command: 'gradle build' }).allow === false, 'blocked again after two more failures');
  t += 31 * 60 * 1000;
  ok(f.guard('run_command', { command: 'gradle build' }).allow !== false, 'after the cool-down the environment may have changed: allowed again');

  // lessons, root cause, prevention
  const l = f.lesson(r1.id, { rootCause: 'Gradle is not on PATH; the project ships a wrapper', verified: true, lesson: 'Use the project gradle wrapper', prevention: 'Look for gradlew before calling gradle', by: 'model' });
  ok(l.rootCause && l.verified && l.lesson && f.get(r1.id).status === 'understood', 'a root cause and lesson can be recorded (understood)');
  ok(f.lesson(r1.id, { category: 'knowledge' }).category === 'knowledge', 'a verified cause may correct the category (model, reasoning, knowledge ...)');

  // recurring failures become one generalized memory note, once
  for (let i = 0; i < 3; i++) f.record({ source: 'tool', name: 'fetch_url', args: { url: `https://x.invalid/${i}` }, output: 'fetch failed: ENOTFOUND', exitCode: -1 });
  const pats = f.patterns();
  ok(pats.some((p) => p.name === 'fetch_url' && p.category === 'integration' && p.count === 3), 'recurring failures are grouped by tool and category');
  const n1 = f.consolidate();
  const n2 = f.consolidate();
  ok(n1 >= 1 && n2 === 0 && notes.some((m) => /fetch_url/.test(m.body) && /integration/.test(m.body)), 'consolidation writes one memory note per new pattern, not every time');
  ok(notes.some((m) => /gradle wrapper/i.test(m.body)), 'and a pattern with a lesson carries the lesson into memory');

  f = new Failures({ dir, remember: () => {}, now: () => t }); // restart
  ok(f.get(r1.id)?.lesson === 'Use the project gradle wrapper' && f.list().length === 7, 'kept across a restart');
  ok(f.list({ open: true }).every((x) => x.status === 'open'), 'list open failures');

  // wired into a toolbox: failed calls recorded, identical repeats blocked, successes clear it
  const box = new Toolbox();
  let calls = 0;
  box.add({ id: 'x', defs: () => [{ name: 'flaky', parameters: { type: 'object', properties: { n: { type: 'number' } } } }], run: (n, a) => { calls++; return a.n === 1 ? { output: 'ok' } : { output: 'Error: ENOENT missing.txt', exitCode: 1 }; } });
  box.add({ id: 'fs', defs: () => [{ name: 'read_file', parameters: { type: 'object', properties: {} } }, { name: 'write_file', parameters: { type: 'object', properties: {} } }], run: () => ({ output: 'done' }) });
  const f2 = new Failures({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'failures2-')), remember: () => {}, maxRepeat: 2 });
  f2.attach(box);
  const set = box.for('head');
  await set.run('flaky', { n: 2 }); await set.run('flaky', { n: 2 });
  const third = await set.run('flaky', { n: 2 });
  ok(calls === 2 && third.blocked && /failed 2 times/.test(third.output), 'toolbox: the third identical failing call never runs');
  ok(f2.list().length === 2 && f2.list()[0].name === 'flaky' && f2.list()[0].category === 'environment', 'toolbox: failures recorded with category');
  await set.run('read_file', {});
  ok((await set.run('flaky', { n: 2 })).blocked && calls === 2, 'toolbox: a successful read changes nothing, still blocked');
  await set.run('write_file', {});
  await set.run('flaky', { n: 2 });
  ok(calls === 3, 'toolbox: after a successful write (something changed) the same call may run again (npm test after a fix)');

  // the model's tool
  const tool = f.provider();
  let out = await tool.run('failure', { action: 'list' }, {});
  ok(/run_command/.test(out.output) && /environment/.test(out.output), 'tool: list');
  const open = f.list({ open: true })[0];
  out = await tool.run('failure', { action: 'lesson', id: open.id, rootCause: 'DNS down', lesson: 'check the network first' }, {});
  ok(f.get(open.id).lesson === 'check the network first' && f.get(open.id).by === 'model', 'tool: lesson (attributed to the model)');
  out = await tool.run('failure', { action: 'patterns' }, {});
  ok(/fetch_url/.test(out.output), 'tool: patterns');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
