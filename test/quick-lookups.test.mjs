// The memory and crew speed work: `node test/quick-lookups.test.mjs` (temporary data folder, a stand-in model).
// Checks that the quick ways give what the plain ones give, that the indexes are really used, and that trouble in one part stays there.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const D = process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-quick-'));
process.env.DUET_NO_WARM = '1';
let good = 0, bad = 0;
const ok = (n, c, x = '') => { if (c) { good++; console.log('ok ', n); } else { bad++; console.log('FAIL', n, typeof x === 'string' ? x : JSON.stringify(x)); } };
const M = await import('../server/memory.js');
const peek = new DatabaseSync(path.join(D, 'memory.db'));
const plan = (sql, ...a) => peek.prepare('EXPLAIN QUERY PLAN ' + sql).all(...a).map((r) => r.detail).join(' ; ');

/* ---- lookups */
const a = M.addMemory('fact', 'The harbour lamp is painted green', 'owner'), b = M.addMemory('fact', 'Ferries wait near the old pier', 'owner'), c = M.addMemory('fact', 'Gulls nest on the breakwater', 'owner');
ok('the same text twice is one memory', M.addMemory('fact', 'The harbour lamp is painted green', 'owner').id === a.id);
ok('looking for the same text uses its index', /mem_hash/.test(plan('SELECT id FROM memories WHERE hash = ? AND deleted_at IS NULL AND superseded_by IS NULL', 'x')));
M.graphLink('memory', a.id, 'consolidated', 'memory', b.id); M.graphLink('memory', c.id, 'consolidated', 'memory', a.id);
const O = { agent: 'x', scopes: ['shared', 'owner_private', 'project', 'installation', 'agent_private', 'system'] };
const got = M.recall('harbour lamp', 6, O).map((m) => m.id);
ok('recall follows links in both directions', got.includes(a.id) && got.includes(b.id) && got.includes(c.id), got);
M.graphLink('memory', b.id, 'consolidated', 'memory', b.id);
ok('a memory linked to itself comes once', M.recall('ferries pier', 6, O).filter((m) => m.id === b.id).length === 1);
M.deleteMemory(c.id);
ok('a forgotten memory is not reached by its link', !M.recall('harbour lamp', 6, O).some((m) => m.id === c.id));

/* ---- duplicates: skipped only while nothing changed */
M.foldMemories();
ok('nothing changed: nothing to fold', M.foldMemories() === 0);
M.addMemory('fact', 'Tide tables hang inside', 'owner'); M.addMemory('fact', 'tide tables hang, inside!', 'owner');
ok('a duplicate added after a fold is folded', M.foldMemories() === 1);
const d = M.addMemory('fact', 'The bell rings at noon', 'owner'); M.addMemory('fact', 'Lunch is at one', 'owner'); M.foldMemories();
M.correctMemory(d.id, 'lunch is at ONE.');
ok('one that became a duplicate by a correction is folded', M.foldMemories() === 1);

/* ---- lessons */
for (let i = 0; i < 30; i++) M.addMemory('lesson_negative', `Tried rope number ${i} on the winch, it slipped`, 'duet', { source: 'tool result', ref: 'k' + i });
ok('lessons come newest first and only so many', M.lessons(5).length === 5 && /number 29 /.test(JSON.stringify(M.lessons(5)[0])), M.lessons(5)[0]);
M.deleteMemory(M.lessons(1)[0].id);
ok('a forgotten lesson is gone', /number 28 /.test(JSON.stringify(M.lessons(1)[0])));
const x = M.alike('green lamp by the harbour', 'the harbour lamp is green'); for (let i = 0; i < 1100; i++) M.alike(`words ${i}`, 'other words');
ok('likeness is the same with and without its memory', x > 0 && M.alike('green lamp by the harbour', 'the harbour lamp is green') === x);

/* ---- a database another program is writing to */
const { Worker } = await import('node:worker_threads');
const hold = new Worker(`const { DatabaseSync } = require('node:sqlite'), { parentPort } = require('node:worker_threads'); const db = new DatabaseSync(${JSON.stringify(path.join(D, 'memory.db'))});
  db.exec('BEGIN IMMEDIATE'); parentPort.postMessage('held'); setTimeout(() => { db.exec('COMMIT'); db.close(); }, 250);`, { eval: true });
await new Promise((r) => hold.once('message', r));
let e = ''; try { M.addMemory('fact', 'Written while the file was busy', 'owner'); } catch (err) { e = err.message; }
ok('a write waits for a short lock instead of failing', !e, e);
await new Promise((r) => hold.once('exit', r));

/* ---- skills in use */
const K = await import('../server/skills.js');
K.saveOwnSkill({ name: 'Bread', description: 'How to bake bread', body: 'Knead it.' }); K.saveOwnSkill({ name: 'Soup', description: 'How to cook soup', body: 'Stir it.' }); K.setSkillEnabled('soup', false);
const odd = path.join(D, 'skills', 'waiting'); fs.mkdirSync(odd, { recursive: true }); fs.writeFileSync(path.join(odd, 'SKILL.md'), '---\nname: Waiting\ndescription: Not looked at by the owner yet\n---\nHello.');
const same = () => JSON.stringify(K.listSkills({ onlyOn: true })) === JSON.stringify(K.listSkills().filter((s) => s.enabled)), on = () => K.listSkills({ onlyOn: true }).map((s) => s.slug);
ok('the short list is the long one without those that are off', same() && on().includes('bread') && !on().includes('soup') && !on().includes('waiting') && K.listSkills().some((s) => s.slug === 'waiting'), on());
const built = K.listSkills().find((s) => s.source === 'builtin' && s.enabled);
fs.cpSync(built.dir, path.join(D, 'skills', path.basename(built.dir)), { recursive: true }); fs.appendFileSync(path.join(D, 'skills', path.basename(built.dir), 'SKILL.md'), '\nchanged\n');
ok('a copy without a yes still stands before the built-in one', same());

/* ---- the crew */
const model = http.createServer(async (q, r) => { for await (const _ of q) void _; r.setHeader('content-type', 'application/json'); r.end(q.url === '/v1/models' ? '{"data":[{"id":"stand-in"}]}' : JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' } }] })); });
await new Promise((r) => model.listen(0, '127.0.0.1', r));
const { knobs, nowClock } = await import('../server/core.js'), P = await import('../server/providers.js'), { gov } = await import('../server/governance.js'), A = await import('../server/agents.js');
gov.value.mode = 'Autonomous'; Object.assign(knobs.settings, { think_auto: false, research_auto: false, premium_helpers: false, privacy: false });
P.initProviders({ getState: () => ({ provider: 'relay', baseUrl: `http://127.0.0.1:${model.address().port}/v1`, apiKey: '', endpoints: [], lanes: {} }) });
ok('the clock of the log reads hours, minutes, seconds', /^\d\d:\d\d:\d\d$/.test(nowClock()));
const run = (text) => A.waitTask(A.dispatch({ text, bay: 'local' }).id);
let t = await run('look at the harbour lamp');
ok('a task runs with its memories', t.status === 'done', t);
const gone = await Promise.race([A.waitTask('tk_never'), new Promise((r) => setTimeout(() => r(null), 1000))]);
ok('waiting for a task that is not there ends', gone?.status === 'failed', gone);
peek.exec('PRAGMA busy_timeout = 2000'); peek.exec('ALTER TABLE links RENAME TO links_away');
t = await run('look at the harbour lamp again');
ok('a task runs when the memory cannot be read, and the log says so', t.status === 'done' && A.harnessLog(60).some((l) => /not available for this task/.test(l.msg)), t.error || A.harnessLog(5));
peek.exec('ALTER TABLE links_away RENAME TO links');
ok('and the memory is back afterwards', M.recall('harbour lamp', 6, O).some((m) => m.id === a.id));

console.log(`\n${good} passed, ${bad} failed`);
model.close(); peek.close();
await new Promise((r) => setTimeout(r, 200)); try { fs.rmSync(D, { recursive: true, force: true }); } catch { /* Windows still holds the databases */ }
process.exit(bad ? 1 : 0);
