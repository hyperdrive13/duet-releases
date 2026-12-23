/* Faults that must stay small: a helper model that ends, an error inside a memory change, half a line in a log. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const D = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-faults-')); process.env.DUET_DATA = D;
let good = 0, bad = 0;
const ok = (name, yes, note = '') => { if (yes) { good++; console.log(`ok   ${name}`); } else { bad++; console.log(`FAIL ${name} ${note}`); } };
const thrown = (fn) => { try { fn(); return ''; } catch (e) { return e.message; } };
const HALF = '{"n":4,"prev":"ab';

/* ---- logs and settings, written before the server's files are loaded */
fs.writeFileSync(path.join(D, 'broken.json'), '{"a": 1');
fs.mkdirSync(path.join(D, 'evaluator'));
const core = await import('../server/core.js');
for (const a of ['one', 'two', 'three']) core.audit('test', a);
ok('the audit chain verifies', core.auditVerify().ok && core.auditVerify().entries === 3);
const log = path.join(D, 'audit.jsonl'); fs.appendFileSync(log, HALF);
ok('half a line in the audit log hides only itself', core.auditList().items.length === 3, String(core.auditList().items.length));
const last = core.lastEntry(log); fs.appendFileSync(log, '{"n":4}\n');
ok('the log goes on from its last readable entry, on a line of its own', last?.n === 3 && core.auditList(1).items[0].n === 4);
ok('Verify still reports the damaged line', core.auditVerify().ok === false && core.auditVerify().brokenAt === 4, JSON.stringify(core.auditVerify()));

const st = core.store('broken.json', { a: 0 }); await st.save();
ok('settings that cannot be read are copied before a save replaces them', fs.readFileSync(path.join(D, 'broken.json.unreadable'), 'utf8') === '{"a": 1' && JSON.parse(fs.readFileSync(path.join(D, 'broken.json'), 'utf8')).a === 0);
await core.store('new.json', { a: 0 }).save();
ok('a new settings file makes no such copy', !fs.existsSync(path.join(D, 'new.json.unreadable')));

const E = await import('../server/evaluator.js');
ok('no exam log yet: nothing is broken', E.verifyResults().ok && E.verifyResults().entries === 0);
fs.writeFileSync(path.join(D, 'evaluator', 'results.jsonl'), 'damaged\n');
ok('a damaged exam log is not called fine', E.verifyResults().ok === false, JSON.stringify(E.verifyResults()));

/* ---- request bodies */
const { Readable } = await import('node:stream');
const read = (t) => core.readBody(Readable.from(t ? [Buffer.from(t)] : [])).catch((e) => e.status);
ok('a body of null counts as empty', JSON.stringify(await read('null')) === '{}' && JSON.stringify(await read('')) === '{}');
ok('a body that is not JSON is the sender\'s mistake (400)', await read('{bad') === 400);

/* ---- memory */
const M = await import('../server/memory.js'); const { DatabaseSync } = await import('node:sqlite');
const other = new DatabaseSync(path.join(D, 'memory.db'));
const m = M.addMemory('fact', 'The spare key hangs in the hall');
other.exec("CREATE TRIGGER trouble BEFORE INSERT ON memories WHEN NEW.content LIKE '%kitchen%' BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
ok('an error inside a memory change reaches the caller', /disk trouble/.test(thrown(() => M.correctMemory(m.id, 'The spare key hangs in the kitchen'))));
ok('nothing of that change stays', M.memories().some((x) => x.id === m.id));
ok('the next change works', thrown(() => M.correctMemory(m.id, 'The spare key hangs in the cellar')) === '');
ok('and is really saved, for other programs too', other.prepare("SELECT count(*) n FROM memories WHERE content LIKE '%cellar%' AND superseded_by IS NULL").get().n === 1);
other.close();

/* ---- one skill */
const K = await import('../server/skills.js');
K.saveOwnSkill({ name: 'Bread', description: 'How to bake bread', body: 'Knead it.' });
const all = K.publicSkills().find((s) => s.slug === 'bread');
ok('a skill read alone is the one in the list', JSON.stringify(K.saveOwnSkill({ name: 'Bread', description: 'How to bake bread', body: 'Knead it.' })) === JSON.stringify(all) && all?.source === 'mine');
ok('a skill loads by its name', /Knead it/.test(K.loadSkill('bread')));
K.setSkillEnabled('bread', false);
ok('one that is off does not load for a model', /no enabled skill/.test(thrown(() => K.loadSkill('bread'))) && /Knead/.test(K.loadSkill('bread', undefined, { any: true })));
ok('a built-in skill loads, an unknown or empty name does not', K.publicSkills().filter((s) => s.source === 'builtin' && s.enabled).every((s) => K.loadSkill(s.slug)) && /no enabled skill/.test(thrown(() => K.loadSkill('no-such-skill'))) && /no enabled skill/.test(thrown(() => K.loadSkill('../..'))));

/* ---- the small CPU model: a stand-in that says ready, closes its input and ends */
const app = path.join(D, 'app'), model = path.join(D, 'small-model'); fs.mkdirSync(path.join(app, 'engine', 'duet'), { recursive: true }); fs.mkdirSync(model);
const helper = path.join(app, 'engine', 'duet', 'cpu_small.py');
fs.writeFileSync(helper, "console.log(JSON.stringify({ ready: true })); require('fs').closeSync(0); setTimeout(() => process.exit(0), 400);");
const G = await import('../server/guard.js'), quiet = await G.setGuard({ enabled: false, model }).catch((e) => e);
let crash = ''; process.on('uncaughtException', (e) => { crash = e.code || e.message; });
G.initGuard({ pythonExe: process.execPath, root: app });
const askIt = async (text) => { const t = Date.now(); let e = ''; try { for await (const x of G.cpuStream({ messages: [{ role: 'user', content: text }] })) void x; } catch (err) { e = err.message; } return { e, ms: Date.now() - t }; };
const a = await askIt('x'.repeat(400_000));
ok('a helper model that ends while it is written to does not end Duet', !crash && a.e, `${crash} ${a.e} ${quiet?.message || ''}`);
fs.writeFileSync(helper, "process.stdout.write(JSON.stringify({ ready: true }) + '\\n{\"id\":'); process.stdin.resume();");
const waits = askIt('hello'); await new Promise((r) => setTimeout(r, 700)); G.shutdownGuard(); const b = await waits;
ok('a helper model that is stopped lets go of who waits for it', /stopped/.test(b.e) && b.ms < 5000, JSON.stringify(b));
fs.writeFileSync(helper, "console.log(JSON.stringify({ ready: true })); let n = 0; require('readline').createInterface({ input: process.stdin }).on('line', (l) => { const q = JSON.parse(l); console.log(JSON.stringify({ id: q.id, text: 'hi' })); });");
const c = await Promise.race([askIt('hello'), new Promise((r) => setTimeout(() => r({ e: 'no answer' }), 5000))]);
ok('the next one starts clean and answers', c.e === '', JSON.stringify(c));
G.shutdownGuard();

console.log(`\n${good} passed, ${bad} failed`);
await new Promise((r) => setTimeout(r, 200)); try { fs.rmSync(D, { recursive: true, force: true }); } catch { /* Windows still holds the databases */ }
process.exit(bad ? 1 : 0);
