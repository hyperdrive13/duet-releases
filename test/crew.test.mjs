// The agent loop and the crew: `node test/crew.test.mjs [--today]` (temporary data folder, a scripted stand-in for the model).
// --today: only the behaviour that must never change (written before agents could work side by side).
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
const dir = process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-crew-'));
process.env.DUET_NO_WARM = '1';
const TODAY = process.argv.includes('--today');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('ok ', n); } else { fail++; console.log('FAIL', n, typeof x === 'string' ? x : JSON.stringify(x)); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/* The stand-in model. A task text carries [[name]]; the script of that name gives one step per reply:
   a string is the final answer, an array is a list of tool calls, a function builds either from the messages so far.
   `seen` keeps what every reply was asked with. One reply at a time with `lane` on, like the real engine. */
const scripts = {}, seen = [], jobs = [], tunes = [];
let replyMs = 5;
function brain(messages) {
  const user = messages.filter((m) => m.role === 'user').map((m) => String(m.content)).join('\n');
  const key = [...user.matchAll(/\[\[([\w-]+)\]\]/g)].at(0)?.[1], n = messages.filter((m) => m.role === 'assistant').length;
  let s = scripts[key]?.[n] ?? 'nothing to say';
  if (typeof s === 'function') s = s(messages);
  seen.push({ key, n, at: Date.now(), messages });
  return s;
}
const text = (s) => (s?.raw ? s.raw : typeof s === 'string' ? s : s.map((c) => `<tool_call>\n${JSON.stringify({ name: c[0], arguments: c[1] })}\n</tool_call>`).join('\n'));
let line = Promise.resolve();
const engine = http.createServer(async (req, res) => {
  let b = ''; for await (const c of req) b += c;
  if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); res.end('{"data":[{"id":"stand-in"}]}'); return; }
  if (req.url === '/dmx/1/engines') { res.setHeader('content-type', 'application/json'); res.end('{"engines":[{"engine":"stand-in"}]}'); return; }
  const j = JSON.parse(b || '{}');
  if (req.url === '/v1/chat/completions') {
    const s = brain(j.messages); await wait(replyMs);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: typeof s === 'string' ? { role: 'assistant', content: s } : { role: 'assistant', content: '', tool_calls: s.map((c, i) => ({ id: `c${seen.length}_${i}`, type: 'function', function: { name: c[0], arguments: JSON.stringify(c[1]) } })) } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    return;
  }
  // DMX/1, one reply at a time, written in twenty pieces
  let gone = false; res.on('close', () => { gone = true; });
  const before = line; let free; line = new Promise((r) => { free = r; });
  await before;
  if (gone) { free(); return; }
  tunes.push(j.tune || {});
  const messages = j.turns.map((t) => ({ role: { owner: 'user', duet: 'assistant', frame: 'system' }[t.who], content: t.say }));
  const said = brain(messages), s = text(said), job = { key: seen.at(-1).key, n: seen.at(-1).n, from: Date.now(), cut: false }; jobs.push(job);
  res.writeHead(200, { 'content-type': 'application/x-dmx-stream' });
  const step = Math.ceil(s.length / 20);
  for (let i = 0; i < s.length && !gone; i += step) { res.write(JSON.stringify({ k: 'say', t: s.slice(i, i + step) }) + '\n'); await wait(replyMs / 20); }
  job.to = Date.now(); job.cut = gone;
  if (!gone) { res.write(`{"k":"tally","in":1,"out":${said.out || 1}}\n{"k":"end"}\n`); res.end(); }
  free();
});
await new Promise((r) => engine.listen(0, '127.0.0.1', r));
const PORT = engine.address().port, base = `http://127.0.0.1:${PORT}`;
// a page of its own port: the engine's is closed to agents
const site = http.createServer(async (req, res) => { await wait(400); res.end('slow page'); });
await new Promise((r) => site.listen(0, '127.0.0.1', r)); const slow = `http://127.0.0.1:${site.address().port}/slow`;
process.env.DUET_HOST_PORT = String(PORT);

const { knobs } = await import('../server/core.js');
const P = await import('../server/providers.js');
const { gov } = await import('../server/governance.js');
const A = await import('../server/agents.js');
gov.value.mode = 'Autonomous';
Object.assign(knobs.settings, { think_auto: false, research_auto: false, skills_auto: false, self_modify: false, admin_tools: false, premium_helpers: false, privacy: false, max_pods: 4 });
let provider = 'relay';
P.initProviders({ getState: () => ({ provider, baseUrl: `${base}/v1`, apiKey: '', endpoints: [], lanes: {} }) });
const f = (n) => path.join(dir, n);
const go = async (key, more = {}) => { const t0 = Date.now(), t = A.dispatch({ text: `do it [[${key}]]`, bay: 'local', ...more }); const d = await A.waitTask(t.id); return { ...d, ms: Date.now() - t0 }; };
const lastResults = (key) => { const m = seen.filter((s) => s.key === key).at(-1).messages; const i = m.findLastIndex((x) => x.role === 'assistant'); return m.slice(i + 1).map((x) => String(x.content)); };

/* ---------------------------------------------------------------- 1. must stay as it is */
scripts.plain = ['all done'];
let t = await go('plain');
ok('a task without tools gives its answer', t.status === 'done' && t.output === 'all done', t);

fs.writeFileSync(f('one.txt'), 'ONE'); fs.writeFileSync(f('two.txt'), 'TWO');
scripts.order = [[['read_file', { path: f('one.txt') }], ['read_file', { path: f('missing.txt') }], ['read_file', { path: f('two.txt') }]], 'read'];
t = await go('order');
let r = lastResults('order');
ok('results come back in the order they were asked for', r.length === 3 && r[0] === 'ONE' && r[2] === 'TWO', r);
ok('one failing call does not stop the others', /failed/.test(r[1]) && t.status === 'done', r[1]);
ok('every call is counted', t.toolCalls === 3, t.toolCalls);

scripts.wr = [[['write_file', { path: f('n.txt'), content: 'v1' }], ['read_file', { path: f('n.txt') }], ['edit_file', { path: f('n.txt'), old_text: 'v1', new_text: 'v2' }], ['read_file', { path: f('n.txt') }]], 'ok'];
await go('wr'); r = lastResults('wr');
ok('a read after a write in the same reply sees the write', r[1] === 'v1' && r[3] === 'v2', r);

scripts.cmd = [[['write_file', { path: f('c.txt'), content: 'from file' }], ['run_command', { command: process.platform === 'win32' ? `Get-Content '${f('c.txt')}'` : `cat '${f('c.txt')}'` }], ['write_file', { path: f('c.txt'), content: 'later' }]], 'ok'];
await go('cmd'); r = lastResults('cmd');
ok('a command runs after the writes before it and before the writes after it', /from file/.test(r[1]) && fs.readFileSync(f('c.txt'), 'utf8') === 'later', r);

scripts.boss = [[['spawn_agent', { pod: 'builder', task: 'part [[w1]]' }]], (m) => `worker said: ${m.at(-1).content}`];
scripts.w1 = [[['write_file', { path: f('w1.txt'), content: 'by worker' }]], 'part one finished'];
t = await go('boss');
ok('a crew member does its part and its answer comes back', /part one finished/.test(t.output) && fs.readFileSync(f('w1.txt'), 'utf8') === 'by worker', t.output);
ok('the task keeps a record of the crew member', t.workers?.length === 1 && t.workers[0].status === 'done' && t.workers[0].output === 'part one finished', t.workers);

scripts.nopod = [[['spawn_agent', { pod: 'nobody', task: 'x' }]], 'ok'];
await go('nopod');
ok('an unknown crew member is named with the ones there are', /no pod named nobody.*builder/.test(lastResults('nopod')[0]), lastResults('nopod')[0]);

scripts.gate = [[['finish_check', { command: `node -e "process.exit(require('fs').existsSync('${f('gate.txt').replace(/\\/g, '/')}')?0:1)"` }]], 'done?', [['write_file', { path: f('gate.txt'), content: 'x' }]], 'done now'];
t = await go('gate');
ok('the answer counts only when the finish check passes', t.status === 'done' && t.output === 'done now' && t.gate.tries === 2, t.gate);

scripts.stop = [[['run_command', { command: process.platform === 'win32' ? 'Start-Sleep 20' : 'sleep 20' }]], 'never'];
const run = A.dispatch({ text: 'do it [[stop]]', bay: 'local' }), t0 = Date.now();
await wait(700); A.stopTask(run.id); t = await A.waitTask(run.id);
ok('a stopped task ends soon and says so', t.status === 'stopped' && Date.now() - t0 < 6000, `${t.status} ${Date.now() - t0}`);

// Stop while the owner is being asked
gov.value.mode = 'Assistant';
scripts.asks = [[['run_command', { command: 'echo hi' }]], 'never'];
const as = A.dispatch({ text: 'do it [[asks]]', bay: 'local' }), a0 = Date.now(), { listApprovals } = await import('../server/governance.js');
while (!listApprovals().length && Date.now() - a0 < 5000) await wait(20);
const asked = listApprovals().length; A.stopTask(as.id); t = await A.waitTask(as.id); gov.value.mode = 'Autonomous';
ok('a task that waits for an approval can be stopped', asked === 1 && t.status === 'stopped' && Date.now() - a0 < 3000 && !listApprovals().length, `${asked} ${t.status} ${Date.now() - a0}`);

if (!TODAY) {
  const W = await import('../server/workcare.js');
  const { runTool } = await import('../server/tools.js');
  /* -------------------------------------------------------------- 2. calls side by side */
  scripts.slow = [[['fetch_url', { url: slow }], ['fetch_url', { url: slow }], ['fetch_url', { url: slow }], ['read_file', { path: f('one.txt') }]], 'ok'];
  t = await go('slow'); r = lastResults('slow');
  ok('independent calls of one reply run together', t.ms < 1000 && r.length === 4 && r[3] === 'ONE' && /slow page/.test(r[0]), `${t.ms} ms`);
  const { plan } = A;
  const names = (c) => plan(c).map((g) => g.map((i) => c[i].name).join('+')).join(' | ');
  const c = (name, args = {}) => ({ name, args });
  ok('two files are written together, the same file in turn', names([c('write_file', { path: 'a' }), c('write_file', { path: 'b' }), c('edit_file', { path: 'a' })]) === 'write_file+write_file | edit_file', names([c('write_file', { path: 'a' }), c('write_file', { path: 'b' }), c('edit_file', { path: 'a' })]));
  if (process.platform === 'win32') ok('the same file in another spelling is the same file', names([c('write_file', { path: 'x\\A.txt' }), c('read_file', { path: './X/a.txt' })]).includes('|'));
  ok('a folder is not searched while a file is written', names([c('write_file', { path: 'a' }), c('search_files', { path: '.', query: 'x' })]).includes('|'));
  ok('commands and unknown tools run alone', names([c('read_file', { path: 'a' }), c('run_command'), c('something_new'), c('read_file', { path: 'a' })]) === 'read_file | run_command | something_new | read_file');
  ok('a read waits for a crew member started before it', names([c('spawn_agent'), c('spawn_agent'), c('read_file', { path: 'a' })]) === 'spawn_agent+spawn_agent | read_file');

  /* -------------------------------------------------------------- 3. two workers, one file */
  const one = { actor: 'builder', task: { id: 'tk_g' }, run: { id: 'r1', at: Date.now() } }, two = { ...one, actor: 'docs', run: { id: 'r2', at: Date.now() } };
  await wait(5);
  fs.writeFileSync(f('shared.txt'), 'start');
  await runTool('read_file', { path: f('shared.txt') }, one); await runTool('read_file', { path: f('shared.txt') }, two); await wait(5);
  await runTool('write_file', { path: f('shared.txt'), content: 'from builder' }, one);
  r = await runTool('write_file', { path: f('shared.txt'), content: 'from docs' }, two);
  ok('a file another worker changed is not overwritten blindly', r.isError && /builder/.test(r.content) && fs.readFileSync(f('shared.txt'), 'utf8') === 'from builder', r);
  await wait(5); await runTool('read_file', { path: f('shared.txt') }, two);
  r = await runTool('write_file', { path: f('shared.txt'), content: 'from builder and docs' }, two);
  ok('after reading it again the write goes through', !r.isError, r);
  fs.writeFileSync(f('many.txt'), Array.from({ length: 12 }, (_, i) => `<${i}>`).join('\n'));
  const edits = await Promise.all(Array.from({ length: 12 }, (_, i) => runTool('edit_file', { path: f('many.txt'), old_text: `<${i}>`, new_text: `[${i}]` }, i % 2 ? one : two)));
  ok('twelve edits of one file at the same moment all arrive', edits.every((e) => !e.isError) && !/</.test(fs.readFileSync(f('many.txt'), 'utf8')), fs.readFileSync(f('many.txt'), 'utf8'));
  let worked = 0; await W.withFile(f('x'), async () => { worked++; }).catch(() => {}); await W.withFile(f('x'), async () => { throw new Error('no'); }).catch(() => { worked++; }); await W.withFile(f('x'), async () => { worked++; });
  ok('a failed write does not lock the file for good', worked === 3);

  /* -------------------------------------------------------------- 4. the crew */
  for (const k of ['a', 'b', 'c']) scripts[`p${k}`] = [[['fetch_url', { url: slow }]], [['write_file', { path: f(`part-${k}.txt`), content: k }]], `finished ${k}`];
  scripts.crew = [[['crew_run', { parts: [{ name: 'a', pod: 'builder', task: '[[pa]]' }, { name: 'b', pod: 'builder', task: '[[pb]]' }, { name: 'c', pod: 'docs', task: '[[pc]]' }] }]], (m) => `crew: ${m.at(-1).content}`];
  t = await go('crew');
  ok('the parts of a job are worked on side by side', t.ms < 1100 && ['a', 'b', 'c'].every((k) => fs.existsSync(f(`part-${k}.txt`))), `${t.ms} ms`);
  ok('all answers come back together, by name', ['a', 'b', 'c'].every((k) => new RegExp(`${k}[\\s\\S]*finished ${k}`).test(t.output)), t.output);
  ok('the crew is free again afterwards', A.pods.value.items.every((p) => !p.working), A.pods.value.items.map((p) => p.working));
  scripts.first = ['the port is 4711']; scripts.second = [(m) => `got ${/4711/.test(m.at(-1).content) ? 'it' : 'nothing'}`];
  scripts.dep = [[['crew_run', { parts: [{ name: 'use', pod: 'docs', task: '[[second]]', after: ['find'] }, { name: 'find', pod: 'researcher', task: '[[first]]' }] }]], (m) => String(m.at(-1).content)];
  t = await go('dep');
  ok('a part that needs another one starts after it and gets its result', /got it/.test(t.output), t.output);
  scripts.wide = [[['crew_run', { parts: Array.from({ length: 7 }, (_, i) => ({ name: `n${i}`, pod: 'builder', task: '[[first]]' })) }]], (m) => String(m.at(-1).content)];
  t = await go('wide');
  ok('more parts than places wait for a place instead of failing', (t.output.match(/4711/g) || []).length === 7 && !/busy/.test(t.output), t.output);
  scripts.bad1 = [[['crew_run', { parts: [{ name: 'a', task: 'x', after: ['b'] }, { name: 'b', task: 'y', after: ['a'] }] }]], (m) => String(m.at(-1).content)];
  const w0 = seen.length; t = await go('bad1');
  ok('parts that wait for each other are refused before anything starts', /wait for each other/.test(t.output) && seen.length - w0 === 2, t.output);
  scripts.bad2 = [[['crew_run', { parts: [{ name: 'a', pod: 'nobody', task: 'x' }] }]], (m) => String(m.at(-1).content)];
  t = await go('bad2');
  ok('an unknown crew member is refused before anything starts', /no pod named nobody/.test(t.output), t.output);
  scripts.str = [[['crew_run', { parts: JSON.stringify([{ name: 'a', task: '[[first]]' }]) }]], (m) => String(m.at(-1).content)];
  t = await go('str');
  ok('parts written as text are read too', /4711/.test(t.output), t.output);
  scripts.fails = [() => { throw new Error('x'); }];

  /* build mode: what the code check finds goes to a doctor even when the reviewer sees nothing; old lines are left alone */
  const { checksReady } = await import('../server/checks.js');
  if (checksReady()) {
    fs.writeFileSync(f('b.js'), 'if (old === NaN) stop();\nconst a = 1;\n'); const asked = [];
    const all = (m) => m.filter((x) => x.role === 'user').map((x) => x.content).join('\n'), kind = (m) => (/Proved by the reviewer/.test(all(m)) ? 'doctor' : /Review the work on this job/.test(all(m)) ? 'reviewer' : 'lead');
    scripts.bld = [(m) => { const k = kind(m); asked.push([k, all(m)]); return k === 'doctor' ? [['read_file', { path: f('b.js') }], ['edit_file', { path: f('b.js'), old_text: 'a === NaN', new_text: 'Number.isNaN(a)' }]] : k === 'reviewer' ? '{"verdict":"ok","findings":[]}' : [['crew_run', { mode: 'build', parts: [{ name: 'p', pod: 'builder', task: '[[bw]]' }] }]]; }, (m) => String(m.at(-1).content)];
    scripts.bw = [[['read_file', { path: f('b.js') }], ['edit_file', { path: f('b.js'), old_text: 'const a = 1;', new_text: 'const a = 1;\nif (a === NaN) go();' }]], 'made'];
    t = await go('bld'); const doc = asked.filter(([k]) => k === 'doctor').map(([, x]) => x);
    ok('build: the code check sends a doctor by itself', doc.length === 1 && /b\.js line 3: nothing equals NaN/.test(doc[0]), [asked.map(([k]) => k), t.output]);
    ok('build: it repairs the new line, the old one stays', fs.readFileSync(f('b.js'), 'utf8') === 'if (old === NaN) stop();\nconst a = 1;\nif (Number.isNaN(a)) go();\n' && !/line 1:/.test(doc[0] || ''), fs.readFileSync(f('b.js'), 'utf8'));
    ok('build: the reviewer is told, and looks again after the repair', asked.filter(([k]) => k === 'reviewer').length === 2 && /code check has already found/.test(asked.find(([k]) => k === 'reviewer')[1]), asked.map(([k]) => k));
  }

  /* -------------------------------------------------------------- 5. the owner's chat goes first (the real protocol, one reply at a time) */
  provider = 'host'; replyMs = 600;
  for (const k of ['1', '2', '3']) scripts[`long${k}`] = [`the long answer number ${k} of a crew member, word after word after word`];
  scripts.big = [[['crew_run', { parts: ['1', '2', '3'].map((k) => ({ name: k, pod: 'builder', task: `[[long${k}]]` })) }]], (m) => String(m.at(-1).content)];
  scripts.chat = ['hello owner'];
  const big = A.dispatch({ text: 'do it [[big]]', bay: 'local' });
  while (!jobs.some((q) => q.key?.startsWith('long'))) await wait(10);
  await wait(250);
  const c0 = Date.now(), chat = A.dispatch({ text: 'hi [[chat]]', bay: 'local', query: 'hi' }), cd = await A.waitTask(chat.id), cms = Date.now() - c0;
  ok('a chat is answered at once while the crew works', cd.output === 'hello owner' && cms < 900, `${cms} ms`);
  t = await A.waitTask(big.id);
  ok('the crew member that was stopped for it still finishes, whole and once', ['1', '2', '3'].every((k) => (t.output.match(new RegExp(`the long answer number ${k} of a crew member, word after word after word`, 'g')) || []).length === 1), t.output);
  ok('it was really stopped, not waited for', jobs.some((q) => q.cut && q.key.startsWith('long')), jobs.map((q) => [q.key, q.cut]));
  /* ------------------------------------------------------------ 6. calls a local model did not finish properly */
  replyMs = 20;
  const jp = (p) => JSON.stringify(p).slice(1, -1), q = '"';
  scripts.cut = [{ raw: `Now the file.\n<tool_call>\n{"name": "write_file", "arguments": {"path": "${jp(f('cut.txt'))}", "content": "first half of`, out: 8192 }, [['write_file', { path: f('cut.txt'), content: 'whole' }]], 'written'];
  t = await go('cut');
  ok('a reply cut in the middle of a call is not taken for the answer', t.output === 'written' && fs.readFileSync(f('cut.txt'), 'utf8') === 'whole', t.output);
  ok('the model is told what happened', seen.some((x) => x.key === 'cut' && /length limit/.test(x.messages.at(-1).content)));
  scripts.odd = [{ raw: `<tool_call>\n{"name": "run_command", "arguments": {"command": "node -e "console.log('it' + ' ran')""\n</arg>\n</invoke` }, (m) => m.at(-1).content];
  t = await go('odd');
  ok('quotes inside quotes and a wrong closing tag: the call still runs', /it ran/.test(t.output), t.output);
  scripts.tail = [{ raw: `<tool_call>\n{"name": "read_file", "arguments": {"path": "${jp(f('one.txt'))}"}}` }, (m) => m.at(-1).content];
  t = await go('tail');
  ok('a missing closing tag does not end the task', /ONE/.test(t.output), t.output);
  const { looseCall } = P, { toolList, winCommand } = await import('../server/tools.js');
  // the reply ends early (full window, short limit) in the middle of a file: nothing is written
  fs.writeFileSync(f('keep.txt'), 'whole file');
  scripts.half = [{ raw: `<tool_call>\n{"name": "write_file", "arguments": {"path": "${jp(f('keep.txt'))}", "content": "const x = [1, 2`, out: 900 }, (m) => m.at(-1).content];
  t = await go('half');
  ok('half a file is never written, however the reply ended', fs.readFileSync(f('keep.txt'), 'utf8') === 'whole file' && /NOT run/.test(t.output), t.output);
  const about = '# How to call\nWrite <tool_call>\n{"name": "x"}\n</tool_call> and wait.\nEnd.';
  scripts.about = [{ raw: `Writing.\n<tool_call>\n${JSON.stringify({ name: 'write_file', arguments: { path: f('about.md'), content: about } })}\n</tool_call>\n<tool_call>\n{"name": "read_file", "arguments": {"path": "${jp(f('one.txt'))}"}}\n</tool_call>` }, (m) => m.at(-1).content];
  t = await go('about');
  ok('a file that speaks of tool calls is written whole, and the next call runs too', fs.readFileSync(f('about.md'), 'utf8') === about && /ONE/.test(t.output), t.output);
  const lc = looseCall(`{"name": "edit_file", "arguments": {"path": "${jp('C:\\a.js')}", "old_text": "x = ${q}1${q}", "new_text": "x = ${q}2${q}\\nok"}}`, toolList());
  ok('arguments are taken apart by their names', lc?.args.path === 'C:\\a.js' && lc.args.old_text === 'x = "1"' && lc.args.new_text === 'x = "2"\nok', lc);
  ok('a call without what it needs is not guessed', looseCall('{"name": "edit_file", "arguments": {"path": "a"}}', toolList()) === null);
  if (process.platform === 'win32') {
    r = await runTool('run_command', { command: `cd '${dir}'; python -c "import os; print('a \\"b\\"', os.path.exists('one.txt'))"` }, one);
    ok('python -c keeps its quotes on Windows', /a "b" True/.test(r.content), r.content);
    for (const [c1, want] of [['python -c "print(1)"; echo "done"', /1[\s\S]*done/], ['python -c "print(1)"; python -c "print(2)"', /1[\s\S]*2/], ['python -c "print(1)" | Select-String "1"', /1/], ['node -e "console.log(1)"; Get-Date -Format "yyyy"', /1[\s\S]*20\d\d/]]) {
      r = await runTool('run_command', { command: c1 }, one); ok(`still works: ${c1}`, !r.isError && want.test(r.content), r.content);
    }
    r = await runTool('run_command', { command: 'python3 --version' }, one);
    ok('python3 is there', /Python 3/.test(r.content), r.content);
    ok('other commands stay as they are', ['Get-ChildItem | Select-Object -First 3', 'node test.js', `Write-Output 'say python -c "x"'`].every((x) => winCommand(x) === x));
    r = await runTool('run_command', { command: 'echo a && echo b' }, one);
    ok('a known mistake comes back with the way to do it', r.isError && /Hint: this is Windows PowerShell 5/.test(r.content), r.content);
  }
  // thinking: at the start and after an error, not before every step
  knobs.settings.think = true;
  scripts.thk = [[['read_file', { path: f('one.txt') }]], [['read_file', { path: f('missing.txt') }]], [['read_file', { path: f('two.txt') }]], 'end'];
  tunes.length = 0; await go('thk'); knobs.settings.think = false;
  ok('thinking at the start and after an error only', JSON.stringify(tunes.map((x) => x.think)) === '[true,false,true,false]' && tunes.every((x) => x.span === 8192), tunes);
  // a chat that never stops talking does not starve the crew for good
  replyMs = 200; scripts.busy = ['short']; let stop = false;
  const talk = (async () => { while (!stop) { await A.waitTask(A.dispatch({ text: 'hi [[busy]]', bay: 'local', query: 'hi' }).id); await wait(20); } })();
  const s0 = Date.now(); t = await go('big'); stop = true; await talk;
  ok('the crew gets its turn even when the chat goes on and on', t.status === 'done' && Date.now() - s0 < 20000, `${Date.now() - s0} ms`);
  // a chat that hands out work itself does not wait for its own crew's lane
  scripts.lead = [[['crew_run', { parts: [{ name: '1', task: '[[long1]]' }, { name: '2', task: '[[long2]]' }] }]], 'lead done'];
  t = await go('lead', { query: 'please' });
  ok('a chat can use the crew without blocking itself', t.output === 'lead done' && t.ms < 6000, `${t.ms} ms ${t.output}`);
}

/* ---------------------------------------------------------------- found in the bug check of 2026-12-22 */
if (!TODAY) {
  const SB = await import('../server/sandbox.js'), MEM = await import('../server/memory.js');
  const pod = (id, more = {}) => { const p = { id, name: id, role: 'tester', on: true, beliefs: [], personality: '', ...more }; A.pods.value.items.push(p); return p; };
  // with one place the lead must not wait for itself
  pod('leadpod'); knobs.settings.max_pods = 1;
  const stage = (m) => (m.some((x) => x.role === 'assistant') ? 'stage done' : [['crew_run', { parts: [{ name: 'p', task: 'small [[tiny1]]', pod: 'docs' }] }]]);
  scripts.pipe1 = [stage, stage]; scripts.tiny1 = ['tiny finished'];
  const pt = A.dispatch({ text: 'do it [[pipe1]]', bay: 'local', mode: 'pipeline' });
  let pr = await Promise.race([A.waitTask(pt.id), wait(9000)]); if (!pr) { A.stopTask(pt.id); await A.waitTask(pt.id); }
  ok('one place: a pipeline stage can still use its crew', pr?.status === 'done' && pr.workers?.length > 0 && pr.workers.every((w) => w.status === 'done'), pr?.workers || 'still waiting');
  ok('...and no place stays taken', A.atWork() === 0, A.atWork());
  knobs.settings.max_pods = 4;
  // a clone is held as tightly as its original
  pod('gatedpod', { requireHumanApproval: true }); const cf = f('clone.txt');
  scripts.gated = [[['spawn_clone', { task: 'write it [[clonejob]]' }]], 'ok']; scripts.clonejob = [[['write_file', { path: cf, content: 'x' }]], 'ok'];
  const gt = A.dispatch({ text: 'do it [[gated]]', bay: 'local', pod: 'gatedpod' }), askedFor = [];
  const eye = setInterval(() => { for (const a of SB.listPending()) { askedFor.push(a.tool); SB.decideApproval(a.id, a.tool === 'spawn_clone'); } }, 20);
  await Promise.race([A.waitTask(gt.id), wait(8000)]); clearInterval(eye);
  ok('a clone of an agent that must ask has to ask too', askedFor.includes('spawn_clone') && askedFor.includes('write_file') && !fs.existsSync(cf), askedFor);
  // a jailed agent reads web pages: the owner's private facts are not in what it is sent
  pod('jailpod', { sandboxed: true }); pod('freepod');
  MEM.addMemory('fact', 'The owner keeps the spare zebra key under the flowerpot', 'owner', { scope: 'owner_private' });
  scripts.zeb1 = ['ok']; scripts.zeb2 = ['ok'];
  await A.waitTask(A.dispatch({ text: 'where is the spare zebra key [[zeb1]]', bay: 'local', pod: 'freepod' }).id); await A.waitTask(A.dispatch({ text: 'where is the spare zebra key [[zeb2]]', bay: 'local', pod: 'jailpod' }).id);
  const sent = (k) => JSON.stringify(seen.filter((s) => s.key === k).map((s) => s.messages));
  ok('a jailed agent is not sent private memories, others are', sent('zeb1').includes('flowerpot') && !sent('zeb2').includes('flowerpot'), [sent('zeb1').includes('flowerpot'), sent('zeb2').includes('flowerpot')]);
  ok('a jailed agent can name a file of a skill', SB.jailArgs('jailpod', 'load_skill', { name: 'x', file: 'SKILL.md' }).file === 'SKILL.md' && SB.jailArgs('jailpod', 'read_file', { file: 'a' }).file !== 'a');
  // the claim guard: earlier work is not a false claim, and stages of one task share what was done
  const av = ['write_file', 'edit_file'];
  ok('work from an earlier task is not called a false claim', A.unbackedClaims("Yes, I've created notes.md in the previous task.", [], av).length === 0);
  ok('a false claim is still caught', A.unbackedClaims("I've created notes.md for you. The previous version was bad.", [], av).length === 1);
  const pf = f('stage.md'); let first = true;
  scripts.stages = [(m) => { if (first) { first = false; return [['write_file', { path: pf, content: 'x' }]]; } return "I've updated stage.md and it is fine."; }, "I've updated stage.md and it is fine."];
  const n0 = seen.length; await A.waitTask(A.dispatch({ text: 'do it [[stages]]', bay: 'local', mode: 'pipeline' }).id);
  ok('a later stage is not told to repeat the work of an earlier one', !seen.slice(n0).some((s) => s.messages.some((x) => /you did not actually call/.test(String(x.content)))));
  // small guard models: by whole numbers
  const { defaultGuardModel } = await import('../server/guard.js'), gd = f('gm');
  for (const n of ['Qwen2.5-72B-Instruct', 'Qwen3.6-35B-A3B', 'MiniMax-M2']) { fs.mkdirSync(path.join(gd, n), { recursive: true }); fs.writeFileSync(path.join(gd, n, 'config.json'), '{}'); }
  ok('a huge model is not taken for a small guard model', defaultGuardModel({ env: {}, dirs: [gd] }) === '', defaultGuardModel({ env: {}, dirs: [gd] }));
  fs.mkdirSync(path.join(gd, 'zz-Qwen2.5-0.5B-Instruct')); fs.writeFileSync(path.join(gd, 'zz-Qwen2.5-0.5B-Instruct', 'config.json'), '{}');
  ok('...and the small one is', /zz-Qwen2\.5-0\.5B/.test(defaultGuardModel({ env: {}, dirs: [gd] })));
  // command lines for Windows
  const { batches } = await import('../server/checks.js'), many = Array.from({ length: 900 }, (_, i) => `C:\\${'x'.repeat(90)}\\${i}.js`), bs = batches(many);
  ok('long file lists are split to fit a Windows command line', bs.flat().length === 900 && bs.every((x) => x.length <= 400 && x.join('" "').length < 30000) && !batches([]).length, bs.map((x) => x.length));
  // every page gets a new element, else its handlers pile up and one click acts once per visit
  ok('a page change replaces the page element', /old\.cloneNode\(false\); old\.replaceWith\(el\)/.test(fs.readFileSync(new URL('../public/js/app.js', import.meta.url), 'utf8')));
}

engine.close();
console.log(`\n${pass} passed, ${fail} failed`);
setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ } process.exit(fail ? 1 : 0); }, 100);
