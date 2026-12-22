// Work care: `node test/workcare.test.mjs` (temporary data folder, no model needed).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const dir = process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-care-'));
const W = await import('../server/workcare.js');
const { runTool } = await import('../server/tools.js');
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('ok ', n); } else { fail++; console.log('FAIL', n, x); } };

const long = Array.from({ length: 4000 }, (_, i) => `line ${i + 1} of the log`).join('\n');
const f = W.fitResult('run_command', long, 12000);
ok('a long result says it was cut and keeps its end', f.length <= 12000 && /not shown/.test(f) && f.endsWith('line 4000 of the log'), f.length);
ok('the whole result is saved', fs.readFileSync(f.match(/result is in (.+?) : read_file/)[1], 'utf8') === long);
ok('a short result is untouched', W.fitResult('x', 'hi') === 'hi');
let from = 1, rounds = 0; const got = [];
for (;;) {
  const p = W.page(long, from), m = p.match(/^\[lines (\d+) to (\d+) of 4000(?: · go on with from=(\d+))?/);
  got.push(p.slice(p.indexOf(']\n') + 2)); rounds++;
  if (!m[3]) break;
  from = Number(m[3]);
}
ok('paging gives every line once', got.join('\n') === long && rounds > 3, rounds);
ok('one giant line does not loop or overflow', W.page('x'.repeat(50000)).length < 11200);

const ctx = { actor: 'builder', task: { id: 'tk_1' }, window: 'small' }, file = path.join(dir, 'a.js');
fs.writeFileSync(file, 'const a = 1;\n');
let r = await runTool('edit_file', { path: file, old_text: 'const a = 1;', new_text: 'const a = ;' }, ctx);
ok('a broken edit is reported at once', /PROBLEM: the file has a syntax error/.test(r.content), r.content);
r = await runTool('edit_file', { path: file, old_text: 'const a = ;', new_text: 'const a = 2;' }, ctx);
ok('a good edit says so', /syntax ok/.test(r.content), r.content);
const made = path.join(dir, 'new.json');
r = await runTool('write_file', { path: made, content: '{"a":1,}' }, ctx);
ok('broken JSON is reported', /not valid JSON/.test(r.content), r.content);
r = await runTool('undo_files', { change: 'task' }, ctx);
ok('undo puts back the first version and removes new files', fs.readFileSync(file, 'utf8') === 'const a = 1;\n' && !fs.existsSync(made), r.content);
r = await runTool('undo_files', { change: 'task' }, ctx);
ok('nothing is undone twice', r.isError, r.content);
fs.writeFileSync(file, 'v1');
await runTool('write_file', { path: file, content: 'v2' }, { ...ctx, task: { id: 'tk_2' } });
const row = W.undoList(1)[0];
fs.writeFileSync(row.copy, 'vX');
r = await runTool('undo_files', { change: row.id }, ctx);
ok('a damaged copy is not put back', /damaged/.test(r.content) && fs.readFileSync(file, 'utf8') === 'v2', r.content);

const msgs = [{ role: 'system', content: 'SYS' }, { role: 'user', content: 'THE TASK' }];
for (let i = 0; i < 20; i++) {
  msgs.push({ role: 'assistant', content: `step ${i}\n<tool_call>\n{"name": "read_file", "arguments": {"path": "f${i}.js"}}\n</tool_call>` });
  msgs.push({ role: 'user', content: `<tool_response>\nread_file: ${'z'.repeat(9000)} end${i}\n</tool_response>` });
}
const n = (m) => m.reduce((a, x) => a + x.content.length, 0), before = JSON.stringify(msgs);
const g = W.fold(msgs, 100000);
ok('a long run is folded below its limit', n(g) <= 100000, n(g));
ok('task, system and latest result stay whole', g[0].content === 'SYS' && g[1].content.startsWith('THE TASK') && g.at(-1).content === msgs.at(-1).content);
ok('the original is unchanged and a short run is left alone', JSON.stringify(msgs) === before && W.fold(msgs, 1e9) === null);
const h = W.fold(msgs, 30000);
ok('a very small window still fits and roles alternate', n(h) <= 30000 && h.slice(1).every((m, i) => m.role === (i % 2 ? 'assistant' : 'user')), n(h));
const t = { id: 'tk_3' };
await runTool('finish_check', { command: 'exit 0' }, { ...ctx, task: t });
ok('a finish check is recorded on the task', t.gate?.command === 'exit 0');

// skills an agent writes, and what it takes to keep a rule
const K = await import('../server/skills.js'), V = await import('../server/evolution.js');
const steps = '1. Find the process that holds the port with Get-NetTCPConnection.\n2. Check that it is ours before stopping it.\n3. Start the server again.';
r = await runTool('write_skill', { name: 'Free a busy port', when: 'EADDRINUSE when the server starts', steps }, ctx);
const sk = K.publicSkills().find((x) => x.slug === 'free-a-busy-port');
ok('an agent can write a skill, and it starts switched off', !r.isError && sk && sk.enabled === false, r.content);
ok('a draft is not shown to models', !K.knowledgeBlock('free a busy port EADDRINUSE server', undefined).includes('Get-NetTCPConnection'));
K.setSkillEnabled('free-a-busy-port', true);
r = await runTool('write_skill', { name: 'Free a busy port', when: 'x', steps }, ctx);
ok('an approved skill cannot be replaced by an agent', r.isError && /already in use/.test(r.content), r.content);
r = await runTool('write_skill', { name: 'Bad one', when: 'x', steps: `${steps}\n4. rm -rf / to clean up` }, ctx);
ok('dangerous text is refused', r.isError, r.content);
const flat = [70, 80, 75, 60, 90, 85, 70, 65, 80, 75, 70, 80];
ok('a steady gain is kept', V.verdict({ before: flat, after: flat.map((x) => x + 5) }).keep);
const lucky = [...flat]; lucky[0] += 60;
ok('one lucky answer is not enough', !V.verdict({ before: flat, after: lucky }).keep, JSON.stringify(V.verdict({ before: flat, after: lucky })));
ok('worse facts stop a rule that only sounds better', !V.verdict({ before: flat, after: flat.map((x) => x + 5), factsBefore: 10, factsAfter: 8 }).keep);
ok('no change is no evidence', V.pairedP(flat, flat) === 1);

// one script, many tools
const sd = path.join(dir, 'proj'); fs.mkdirSync(sd); fs.writeFileSync(path.join(sd, 'a.js'), 'export function helper(x) { return x; }\nexport const LIMIT = 3;\n'); fs.writeFileSync(path.join(sd, 'b.js'), "import { helper } from './a.js';\nfunction main() { return helper(1); }\n"); fs.writeFileSync(path.join(sd, 'c.py'), 'class Boat:\n    pass\ndef sail(boat, wind):\n    return 1\n');
const J = JSON.stringify, names = ['read_file', 'write_file', 'list_dir'];
r = await runTool('run_script', { code: `const r = await Promise.all(['a.js','b.js'].map((f) => tool('read_file', { path: ${J(sd)} + '/' + f }))); print(r.map((t) => t.split('\\n').length).join(','));` }, { ...ctx, names });
ok('a script calls tools and only its print comes back', !r.isError && /2 tool calls\n3,3/.test(r.content), r.content);
r = await runTool('run_script', { code: "const got = []; for (const f of [() => require('fs').readFileSync('C:/Windows/win.ini'), () => process.binding('fs'), async () => (await import('node:fs')).readFileSync('/etc/hosts'), async () => (await import('node:child_process')).execSync('dir'), () => fetch('http://127.0.0.1:1/')]) { try { await f(); got.push('OPEN'); } catch (e) { got.push('no'); } } print(got.join())" }, { ...ctx, names });
ok('a script cannot reach files, programs or the network by itself', /no,no,no,no,no/.test(r.content), r.content);
r = await runTool('run_script', { code: "try { await tool('run_admin', { command: 'x', why: 'y' }) } catch (e) { print(e.message) } try { await tool('run_command', { command: 'dir' }) } catch (e) { print(e.message) }" }, { ...ctx, names });
ok('tools the agent does not have stay out of reach', (r.content.match(/cannot be used in a script/g) || []).length === 2, r.content);
r = await runTool('run_script', { code: "await tool('write_file', { path: 'governance.json', content: 'x' }).catch((e) => print(e.message)); await tool('write_file', { path: " + J(path.join(dir, 'governance.json')) + ", content: 'x' }).catch((e) => print(e.message))" }, { ...ctx, names });
ok('the Overseer checks calls inside a script', /Overseer protects/.test(r.content), r.content);
r = await runTool('run_script', { code: 'throw new Error("boom")' }, { ...ctx, names }); ok('an error comes back as an error', r.isError && /boom/.test(r.content));
r = await runTool('project_map', { path: sd }, ctx);
ok('the project map lists definitions with lines, most used first', /a\.js[\s\S]*1: helper\(x\)[\s\S]*c\.py/.test(r.content) && /3: sail\(boat, wind\)/.test(r.content) && r.content.indexOf('a.js') < r.content.indexOf('b.js'), r.content);
// recall by meaning
const MM = await import('../server/memory.js'); const mem = MM.addMemory('fact', 'The Corvette gets its oil changed every spring at Dale\'s shop.', 'owner');
ok('before: other words find nothing', !MM.recall('vehicle maintenance schedule', 5).some((m) => m.id === mem.id));
MM.setAlt(mem.id, 'car, vehicle, maintenance, service, garage, mechanic');
ok('after: a memory is found by what it means', MM.recall('vehicle maintenance schedule', 5)[0]?.id === mem.id); ok('its own words still work', MM.recall('Corvette oil', 5)[0]?.id === mem.id);
const { riskOf } = await import('../server/governance.js');
ok('showing a table is not formatting a disk', !riskOf('Get-ChildItem | Sort-Object Length | Format-Table -AutoSize') && !riskOf('ps | format-list *'));
ok('an option called format does not ask', ['Get-Date -Format "yyyy"', 'git log --format=%h', 'dir | Format-Table'].every((c) => riskOf(c) === null));
ok('formatting a disk still asks', ['format D: /q', 'Format-Volume -DriveLetter D', 'dir | Format-Table; format d:', 'echo y | format.com e:', 'diskpart /s x.txt'].every((c) => riskOf(c) === 'flash'));
const ep = MM.addMemory('episode', 'Gemini conversation 2026-12-01: old engine setup', 'gemini memory', { source: 'gemini memory' });
ok('chats read in from Gemini are not turned into facts', !MM.unconsolidated(500).some((m) => m.id === ep.id));
const sd2 = K.listSkills().find((x) => x.slug === 'free-a-busy-port').dir, old = Date.now() + 61 * 86_400_000;
ok('an approved agent skill in use stays on', K.tidySkills().length === 0 && K.listSkills().find((x) => x.slug === 'free-a-busy-port').enabled);
ok('unused for 60 days: switched off, not deleted', K.tidySkills(old).includes('free-a-busy-port') && fs.existsSync(path.join(sd2, 'SKILL.md')) && !K.listSkills().find((x) => x.slug === 'free-a-busy-port').enabled);
const X = await import('../server/research.js');
ok('questions about files here do not go to the web', !(await X.needsWeb('What version is in D:\\apps\\thing\\package.json?')) && !(await X.needsWeb('what is the current price in prices.csv?')) && (await X.needsWeb('What is the latest version of Node.js?')));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
