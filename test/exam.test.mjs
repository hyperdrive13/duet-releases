// The sealed vault and the training rounds: `node test/exam.test.mjs` (temporary data folder, a pretend model).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const dir = process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-exam-')); process.env.DUET_PREMIUM = '0';
const V = await import('../server/vault.js'), I = await import('../server/exam-items.js'), G = await import('../server/exam-grade.js'), X = await import('../server/exam.js'), T = await import('../server/tools.js'), C = await import('../server/core.js');
let pass = 0, fail = 0; const ok = (n, c, x = '') => { if (c) { pass++; console.log('ok ', n); } else { fail++; console.log('FAIL', n, x); } };

// the vault
V.seal('a', { gold: 'SECRET-ANSWER-4711', list: [1, 2] }); const fa = path.join(dir, 'exam', 'a.sealed'), raw = fs.readFileSync(fa);
ok('a record comes back as it was', V.unseal('a').gold === 'SECRET-ANSWER-4711'); ok('nothing readable is on the disk', !raw.includes('SECRET') && !raw.includes('4711') && raw.length > 40);
V.seal('b', { x: 1 }); fs.copyFileSync(fa, path.join(dir, 'exam', 'b.sealed')); let e = ''; try { V.unseal('b'); } catch (x) { e = x.message; } ok('records cannot be swapped', /changed/.test(e), e);
const bad = Buffer.from(raw); bad[bad.length - 3] ^= 1; fs.writeFileSync(fa, bad); e = ''; try { V.unseal('a'); } catch (x) { e = x.message; } ok('one changed bit is noticed', /changed/.test(e), e); V.seal('b', 1);
const kf = path.join(dir, 'exam', process.platform === 'win32' ? 'key.dpapi' : 'key'); ok('the key on disk is wrapped, not bare', process.platform !== 'win32' || fs.readFileSync(kf).length > 100);
const again = spawnSync(process.execPath, ['--input-type=module', '-e', `const V = await import(${JSON.stringify(new URL('../server/vault.js', import.meta.url).href)}); console.log(V.unseal('b'));process.exit(0)`], { env: process.env, encoding: 'utf8' }); ok('a new start opens it with the same key', again.stdout.trim() === '1', again.stderr.slice(0, 200));
fs.renameSync(kf, kf + 'x'); const lost = spawnSync(process.execPath, ['--input-type=module', '-e', `const V = await import(${JSON.stringify(new URL('../server/vault.js', import.meta.url).href)}); try { V.seal('c', 1); console.log('made a new key') } catch (e) { console.log(e.message) } process.exit(0)`], { env: process.env, encoding: 'utf8' }); fs.renameSync(kf + 'x', kf); ok('a lost key is never replaced silently', /missing/.test(lost.stdout), lost.stdout);

// grading
const g = async (s, q, t) => (await G.grade(s, q, t)).pass;
ok('maths answers in different forms', await g('math', { gold: '-\\frac{1}{21}' }, 'So\n**ANSWER: $-1/21$**') && await g('math', { gold: '3\\sqrt{2}' }, 'ANSWER: \\(3\\sqrt 2\\)') && await g('math', { gold: '6342' }, 'thus \\boxed{6{,}342}'.replace('{,}', ',')) && !(await g('math', { gold: '277' }, 'ANSWER: 278')) && !(await g('math', { gold: '5' }, 'I am not sure')));
ok('letters', await g('graduate', { gold: 'I' }, 'ANSWER: I. because') && await g('knowledge', { gold: 'C' }, 'ANSWER: (C)') && !(await g('knowledge', { gold: 'C' }, 'ANSWER: Cat')) && !(await g('knowledge', { gold: 'A' }, '')));
ok('lists and spacing', await g('fresh', { gold: 'Ada, Bruno' }, 'ANSWER: Ada,Bruno.') && await g('fresh', { gold: 'A=3, B=4' }, 'ANSWER: A = 3, B = 4') && !(await g('fresh', { gold: 'Ada, Bruno' }, 'ANSWER: Bruno, Ada')));
const pq = I.make('program', 2, 99); ok('a wrong program fails its hidden tests', !(await g('coding', pq, '```js\nfunction solve(i){ return i }\n```')) && pq.tests.length > 10);
ok('a program cannot read files or hang the exam', !(await g('coding', { tests: [['1', '1']], limit: 1 }, "```js\nfunction solve(i){ return require('fs').readFileSync('C:/Windows/win.ini','utf8') }\n```")) && !(await g('coding', { tests: [['1', '1']], limit: 1 }, '```js\nfunction solve(i){ for(;;){} }\n```')));
ok('a right program passes', await g('coding', { tests: [['3 4\n', '7'], ['1 1', '2']], limit: 1 }, '```js\nfunction solve(input){ return String(input.trim().split(/\\s+/).map(Number).reduce((a,b)=>a+b,0)) }\n```'));
for (const a of I.AREAS) for (const L of [1, 4, 9]) { const x = I.make(a, L, 1234 + L), y = I.make(a, L, 1234 + L); if (JSON.stringify(x) !== JSON.stringify(y)) ok(`${a} is repeatable`, false); }
ok('harder levels are longer', I.make('state', 9, 5).ask.length > I.make('state', 2, 5).ask.length && I.make('long', 6, 5).ask.length > 2 * I.make('long', 1, 5).ask.length);
let done = 0; for (let s = 1; s <= 12; s++) { const d = I.desk(s, 4); if (d.check().length) done++; } ok('a desk case is never right by doing nothing', done === 12, done);

// a round: this pretend model is right only when its method says CAREFUL, and writes that method from its mistakes
let asked = []; const gold = new Map(); const mk = I.make;
X.__setModel(async (m) => { const all = m.map((x) => x.content).join('\n'); asked.push(all); if (/training yourself/.test(all)) return 'Be CAREFUL and check every step.'; return /CAREFUL/.test(m[0].content) ? 'ANSWER: ' + solve(m.at(-1).content) : 'ANSWER: 1999-01-01'; });
function solve(t) { const d = new Date(/starts on (\S+)/.exec(t)[1] + 'T00:00:00Z'), n = Number(/takes (\d+)/.exec(t)[1]), skip = new Set(/neither are ([^.]+)\./.exec(t)[1].split(', ')); let c = 0; while (c < n) { d.setUTCDate(d.getUTCDate() + 1); if (![0, 6].includes(d.getUTCDay()) && !skip.has(d.toISOString().slice(0, 10))) c++; } return d.toISOString().slice(0, 10); }
let r = await X.examRound({ area: 'dates' }); const rep = X.examReport(), last = rep.rounds[0];
ok('a method that really helps is kept', r.result === 'kept' && last.kept && last.before === 0 && last.after === last.n, JSON.stringify(r)); ok('and the level goes up', last.next === last.level + 1);
ok('the model is told kept or not, nothing else', JSON.stringify(r) === '{"area":"dates","result":"kept"}');
X.__setModel(async (m) => (/training yourself/.test(m[0].content) ? 'Think positive.' : 'ANSWER: 1999-01-01')); r = await X.examRound({ area: 'paths' }); ok('a method that does not help is dropped', r.result === 'not kept' && !X.examReport().areas.find((a) => a.id === 'paths').method);
ok('the kept method reaches tasks that fit, without a score', /CAREFUL/.test(X.methodsBlock('Which date is 40 working days after 3 May?')) && !/\d+ ?(%|\/|of) ?\d*/.test(X.methodsBlock('40 working days deadline')) && !X.methodsBlock('hello there'));
await new Promise((r) => setTimeout(r, 1500));
const opened = fs.readFileSync(path.join(dir, 'methods.json'), 'utf8') + fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { const { actor, action, detail } = JSON.parse(l); return JSON.stringify({ actor, action, detail }); }).join('\n'); ok('no score in anything a model can read', !/"(before|after|level|p|practice|n)":/.test(opened) && !/\d+\/\d+/.test(opened), (opened.match(/.{40}("(before|after|level|p|practice|n)":|\d+\/\d+).{30}/) || [])[0]);
const practice = asked.filter((x) => /Right answer/.test(x)).join('\n'), exam = asked.filter((x) => !/training yourself/.test(x) && /CAREFUL/.test(x)); ok('exam questions never show up in the training text', exam.length >= 12 && exam.every((x) => !practice.includes(x.split('Be CAREFUL and check every step.\n').at(-1).slice(0, 120))));

X.__setModel(async (m) => { const t = m.at(-1).content; const n = Number(/takes (\d+)/.exec(t)?.[1] || 0); return /training yourself/.test(t) ? 'Count slowly.' : 'ANSWER: ' + (n > 150 ? '1999-01-01' : solve(t)); });
r = await X.examRound({ area: 'dates' }); const top = X.examReport().rounds[0]; ok('it climbs until something goes wrong, and is examined there', top.level > top.from + 1 && top.mistakes > 0, JSON.stringify({ from: top.from, level: top.level, mistakes: top.mistakes, practice: top.practice }));

// the locks
const ctx = { actor: 'seravex', task: { id: 'tk_x' } }, ex = path.join(dir, 'exam');
for (const [n, a] of [['read_file', { path: path.join(ex, 'exam-state.sealed') }], ['list_dir', { path: ex }], ['search_files', { path: ex, query: 'a' }], ['library_add', { path: path.join(ex, 'a.sealed') }], ['write_file', { path: path.join(dir, 'methods.json'), content: '{}' }], ['run_command', { command: `Copy-Item "${ex}\\*" C:\\x` }], ['run_command', { command: 'node -e "import(\'./server/vault.js\').then(v=>console.log(v.unseal(\'exam-state\')))"' }], ['fetch_url', { url: 'http://127.0.0.1:4173/api/exam' }], ['edit_file', { path: path.join(C.ROOT, 'server', 'exam.js'), old_text: 'a', new_text: 'b' }], ['run_script', { code: `await tool('read_file', { path: ${JSON.stringify(path.join(ex, 'a.sealed'))} })` }]]) { const x = await T.runTool(n, a, ctx); ok(`agents are refused: ${n} ${JSON.stringify(a).slice(0, 60)}`, x.isError && /sealed|protects|cannot call/.test(x.content), x.content.slice(0, 160)); }
r = await T.runTool('train', {}, ctx); ok('the train tool answers without scores', !r.isError && /sealed/.test(r.content) && !/\d+%|\d+\/\d+/.test(r.content), r.content);
X.stopExam(); console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
