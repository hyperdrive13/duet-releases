/* Ten real jobs with independent parts, given to the head agent of the running app and timed from start to finished
   answer. Every part is checked by code, not by a model. Used to see whether the crew really gets work done sooner.

   node tools/bench/jobs.mjs <label> [--only 1,3] [--port 4173] [--out folder]
   node tools/bench/jobs.mjs --compare <labelA> <labelB> [--out folder]                                          */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const argv = process.argv.slice(2), opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const OUT = opt('out', path.join(os.tmpdir(), 'duet-jobs')), PORT = Number(opt('port', 4173));
fs.mkdirSync(OUT, { recursive: true });
const W = (d, f, t) => { const p = path.join(d, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, t); };
const R = (d, f) => { try { return fs.readFileSync(path.join(d, f), 'utf8'); } catch { return ''; } };
/* Runs a check in its own process: the code under test came from a model. */
const probe = (d, code) => { const f = path.join(d, `.probe-${Math.random().toString(36).slice(2, 8)}.mjs`); fs.writeFileSync(f, code); const r = spawnSync(process.execPath, [f], { cwd: d, timeout: 15000, encoding: 'utf8' }); fs.rmSync(f, { force: true }); return r.status === 0; };
const js = (d, file, body) => probe(d, `import assert from 'node:assert/strict'; const M = await import(${JSON.stringify(pathToFileURL(path.join(d, file)).href)}); ${body}`);
const json = (d, f) => { try { return JSON.parse(R(d, f).replace(/^\ufeff/, '')); } catch { return null; } };
let seed = 7; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 2147483648 * n); };

const LOGS = ['web', 'mail', 'disk', 'sync'];
const MSG = ['timeout after 30 s', 'connection refused', 'file not found', 'permission denied', 'checksum mismatch'];
const JOBS = [
  { name: 'four modules', ask: (d) => `In the folder ${d} write four independent JavaScript ES modules, each with one named export:
1. slug.mjs, export slug(text): lower case, accents removed (é becomes e), every run of other characters than a-z and 0-9 becomes one "-", no "-" at the start or end.
2. csv.mjs, export parseCsv(text): returns an array of rows (arrays of strings), supports quoted fields with commas, doubled quotes and line breaks inside quotes; a line break at the very end adds no empty row.
3. roman.mjs, export toRoman(n) for 1 to 3999.
4. lru.mjs, export class LRU with constructor(max), get(key) (undefined when missing) and set(key, value); reading or writing makes a key the most recent, the oldest goes when there are more than max.
Test each one before you finish.`,
    check: (d) => [js(d, 'slug.mjs', `assert.equal(M.slug('  Crème brûlée & Co. '),'creme-brulee-co'); assert.equal(M.slug('A--B'),'a-b')`),
      js(d, 'csv.mjs', `assert.deepEqual(M.parseCsv('a,"b, c","d ""e"""\\n1,"x\\ny",3\\n'),[['a','b, c','d "e"'],['1','x\\ny','3']])`),
      js(d, 'roman.mjs', `assert.equal(M.toRoman(1994),'MCMXCIV'); assert.equal(M.toRoman(3999),'MMMCMXCIX'); assert.equal(M.toRoman(4),'IV')`),
      js(d, 'lru.mjs', `const c=new M.LRU(2); c.set('a',1); c.set('b',2); c.get('a'); c.set('c',3); assert.equal(c.get('b'),undefined); assert.equal(c.get('a'),1); assert.equal(c.get('c'),3)`)] },
  { name: 'four broken files', setup: (d) => {
      W(d, 'sum.mjs', `export function median(a) {\n  const s = [...a].sort();\n  const m = Math.floor(s.length / 2);\n  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;\n}\n`);
      W(d, 'dates.mjs', `export function daysBetween(a, b) {\n  return (new Date(b) - new Date(a)) / 86400;\n}\n`);
      W(d, 'chunk.mjs', `export function chunk(list, n) {\n  const out = [];\n  for (let i = 0; i < list.length - n; i += n) out.push(list.slice(i, i + n));\n  return out;\n}\n`);
      W(d, 'words.mjs', `export function count(text) {\n  const m = {};\n  for (const w of text.toLowerCase().split(/\\W+/)) m[w] = (m[w] || 0) + 1;\n  return m;\n}\n`); },
    ask: (d) => `The folder ${d} has four small modules, each with one bug. Find and fix them, and keep the function names.
- sum.mjs: median([10, 9, 2]) must be 9.
- dates.mjs: daysBetween("2026-01-01", "2026-01-31") must be 30.
- chunk.mjs: chunk([1,2,3,4,5], 2) must be [[1,2],[3,4],[5]].
- words.mjs: count("Hi, hi there.") must be exactly {hi: 2, there: 1}.
Prove each fix by running it.`,
    check: (d) => [js(d, 'sum.mjs', `assert.equal(M.median([10,9,2]),9); assert.equal(M.median([1,2,10,3]),2.5)`), js(d, 'dates.mjs', `assert.equal(M.daysBetween('2026-01-01','2026-01-31'),30)`),
      js(d, 'chunk.mjs', `assert.deepEqual(M.chunk([1,2,3,4,5],2),[[1,2],[3,4],[5]]); assert.deepEqual(M.chunk([1,2],2),[[1,2]]); assert.deepEqual(M.chunk([],2),[])`), js(d, 'words.mjs', `assert.deepEqual({...M.count('Hi, hi there.')},{hi:2,there:1})`)] },
  { name: 'four logs', setup: (d) => { seed = 11; for (const n of LOGS) W(d, `${n}.log`, Array.from({ length: 900 }, (_, i) => { const lv = ['INFO', 'INFO', 'INFO', 'WARN', 'ERROR'][rnd(5)]; return `2026-12-${String(1 + (i % 20)).padStart(2, '0')} ${lv} ${lv === 'INFO' ? 'ok' : MSG[rnd(n === 'web' ? 2 : 5)]}`; }).join('\n') + '\n'); },
    ask: (d) => `The folder ${d} has four log files: web.log, mail.log, disk.log, sync.log. For each one write a file <name>.json next to it (web.json and so on) with exactly these fields: "errors" (number of ERROR lines), "warnings" (number of WARN lines), "top_error" (the most frequent text after ERROR).`,
    check: (d) => LOGS.map((n) => { const L = R(d, `${n}.log`).split('\n').filter(Boolean), e = L.filter((l) => l.includes(' ERROR ')), c = {}; for (const l of e) { const t = l.split(' ERROR ')[1]; c[t] = (c[t] || 0) + 1; } const top = Math.max(...Object.values(c)), j = json(d, `${n}.json`); return Boolean(j && j.errors === e.length && j.warnings === L.filter((l) => l.includes(' WARN ')).length && c[j.top_error] === top); }) },
  { name: 'four reviews', setup: (d) => {
      W(d, 'login.js', `const crypto = require('crypto');\nfunction check(user, password, db) {\n  const row = db.query("SELECT hash FROM users WHERE name = '" + user + "'");\n  if (!row) return false;\n  return crypto.createHash('sha256').update(password).digest('hex') === row.hash;\n}\nmodule.exports = { check };\n`);
      W(d, 'cache.js', `const store = {};\nfunction remember(key, make) {\n  if (store[key]) return store[key];\n  store[key] = make();\n  return store[key];\n}\nmodule.exports = { remember };\n`);
      W(d, 'files.js', `const fs = require('fs');\nconst path = require('path');\nfunction read(name) {\n  return fs.readFileSync(path.join('/srv/public', name), 'utf8');\n}\nmodule.exports = { read };\n`);
      W(d, 'retry.js', `async function retry(fn, times) {\n  for (let i = 0; i < times; i++) {\n    try { return fn(); } catch (e) { if (i === times - 1) throw e; }\n  }\n}\nmodule.exports = { retry };\n`); },
    ask: (d) => `Review the four files login.js, cache.js, files.js and retry.js in ${d}. Each has one serious mistake. Write review.json in that folder: an object with one key per file name, and as value one or two sentences that name the mistake and how to fix it. Do not change the four files.`,
    check: (d) => { const j = json(d, 'review.json') || {}; const t = (k) => String(typeof j[k] === 'string' ? j[k] : JSON.stringify(j[k] ?? '')); return [/inject/i.test(t('login.js')), /(falsy|0|false|null|empty|undefined|has|in store|hasOwn)/i.test(t('cache.js')) && t('cache.js').length > 20, /(traversal|\.\.|outside)/i.test(t('files.js')), /await|promise|async/i.test(t('retry.js'))]; } },
  { name: 'three pages', ask: (d) => `Build a small website for a bakery called "Kornblume" in ${d}: index.html (welcome, opening hours Tue to Sun 7:00 to 18:00), menu.html (at least six products with prices in euros in a table) and contact.html (a form with name, email and message). All three use the same style.css and link to each other in a <nav>.`,
    check: (d) => ['index.html', 'menu.html', 'contact.html'].map((f) => { const t = R(d, f); return /Kornblume/.test(t) && /<nav/i.test(t) && /style\.css/.test(t) && ['index.html', 'menu.html', 'contact.html'].filter((x) => t.includes(x)).length >= 2 && (f !== 'menu.html' || (t.match(/<tr/gi) || []).length >= 6) && (f !== 'contact.html' || /<form/i.test(t) && /<textarea/i.test(t)) && (f !== 'index.html' || /18[:.]00|18 ?h|6 ?pm/i.test(t)); }).concat(R(d, 'style.css').length > 100) },
  { name: 'four conversions', setup: (d) => { W(d, 'people.csv', 'id,name,city\n1,Ada,London\n2,Linus,Helsinki\n3,"Grace, H.",New York\n'); W(d, 'config.ini', '[server]\nport=8080\nhost=localhost\n[log]\nlevel=debug\n'); W(d, 'items.xml', '<items><item id="a1"><name>Lamp</name><price>19.5</price></item><item id="b2"><name>Chair</name><price>45</price></item></items>\n'); W(d, 'notes.txt', '# Plan\n- buy flour\n- bake bread\n# Later\n- clean oven\n'); },
    ask: (d) => `Convert the four files in ${d} to JSON files next to them:
- people.csv to people.json: array of objects, id as number.
- config.ini to config.json: {section: {key: value}}, port as number.
- items.xml to items.json: array of {id, name, price}, price as number.
- notes.txt to notes.json: {heading: [bullet texts]}.`,
    check: (d) => { const eq = (f, v) => JSON.stringify(json(d, f)) === JSON.stringify(v); return [eq('people.json', [{ id: 1, name: 'Ada', city: 'London' }, { id: 2, name: 'Linus', city: 'Helsinki' }, { id: 3, name: 'Grace, H.', city: 'New York' }]), eq('config.json', { server: { port: 8080, host: 'localhost' }, log: { level: 'debug' } }), eq('items.json', [{ id: 'a1', name: 'Lamp', price: 19.5 }, { id: 'b2', name: 'Chair', price: 45 }]), eq('notes.json', { Plan: ['buy flour', 'bake bread'], Later: ['clean oven'] })]; } },
  { name: 'three python tools', ask: (d) => `In ${d} write three independent Python command line tools (standard library only) and test them:
1. dups.py <folder>: prints the paths of files with the same content, one group per line, paths separated by " | ", sorted.
2. wc.py <file>: prints lines, words and characters as "L W C".
3. rot.py <n> <text>: prints the text with every letter A-Z and a-z moved by n places, everything else unchanged.`,
    check: (d) => { W(d, '.t/a.txt', 'same\n'); W(d, '.t/b.txt', 'same\n'); W(d, '.t/c.txt', 'one two\nthree\n'); const py = (...a) => { const r = spawnSync('python', a, { cwd: d, encoding: 'utf8', timeout: 15000 }); return r.status === 0 ? r.stdout.trim() : ''; }; const u = py('dups.py', path.join(d, '.t')).split(/\r?\n/); return [u.length === 1 && u[0].includes('a.txt') && u[0].includes('b.txt') && !u[0].includes('c.txt') && u[0].includes(' | '), py('wc.py', path.join(d, '.t', 'c.txt')) === '2 3 14', py('rot.py', '3', 'Xyz, abc!') === 'Abc, def!']; } },
  { name: 'three summaries', setup: (d) => { const A = path.resolve(import.meta.dirname, '..', '..', 'server'); for (const f of ['platform.js', 'workcare.js', 'dmx.js']) fs.copyFileSync(path.join(A, f), path.join(d, f)); },
    ask: (d) => `The folder ${d} has three source files: platform.js, workcare.js and dmx.js. For each one write a file <name>.md (platform.md, workcare.md, dmx.md) for a new developer: what the file is for in two or three sentences, then a list with every exported function and one line on what it does.`,
    check: (d) => ['platform', 'workcare', 'dmx'].map((f) => { const names = [...R(d, `${f}.js`).matchAll(/export (?:async )?(?:function\*?|const) \*?\s*(\w+)/g)].map((m) => m[1]).filter((n) => !/^[A-Z_]+$/.test(n)), t = R(d, `${f}.md`); return t.length > 200 && names.filter((n) => t.includes(n)).length >= names.length * 0.8; }) },
  { name: 'tests for three modules', setup: (d) => { W(d, 'clamp.mjs', 'export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));\n'); W(d, 'plural.mjs', 'export const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;\n'); W(d, 'range.mjs', 'export const range = (a, b, step = 1) => { const r = []; for (let i = a; step > 0 ? i < b : i > b; i += step) r.push(i); return r; };\n'); },
    ask: (d) => `The folder ${d} has clamp.mjs, plural.mjs and range.mjs. Write one test file for each with node:test (clamp.test.mjs, plural.test.mjs, range.test.mjs), at least four tests in each, including the edge cases. All tests must pass with "node --test". Do not change the modules.`,
    check: (d) => ['clamp', 'plural', 'range'].map((f) => { const t = R(d, `${f}.test.mjs`); return (t.match(/\b(?:test|it)\(/g) || []).length >= 4 && spawnSync(process.execPath, ['--test', `${f}.test.mjs`], { cwd: d, timeout: 20000 }).status === 0; }) },
  { name: 'three answers from data', setup: (d) => { seed = 5; const rows = Array.from({ length: 400 }, (_, i) => [i + 1, ['north', 'south', 'east', 'west'][rnd(4)], ['lamp', 'chair', 'desk'][rnd(3)], 1 + rnd(9), 10 + rnd(90)]); W(d, 'sales.csv', 'id,region,product,quantity,price\n' + rows.map((r) => r.join(',')).join('\n') + '\n'); },
    ask: (d) => `From ${path.join(d, 'sales.csv')} (id, region, product, quantity, price for one piece) write three files in the same folder:
- by_region.json: revenue (quantity times price) per region, {"north": number, ...}
- by_product.json: total quantity per product, {"lamp": number, ...}
- best.json: the five sales with the highest revenue, as an array of ids, highest first, equal ones by smaller id first.`,
    check: (d) => { const rows = R(d, 'sales.csv').trim().split('\n').slice(1).map((l) => { const [i, r, p, q, c] = l.split(','); return { i: +i, r, p, q: +q, v: q * c }; }); const by = (k, v) => rows.reduce((a, x) => ({ ...a, [x[k]]: (a[x[k]] || 0) + x[v] }), {}); const same = (f, w) => { const j = json(d, f); return Boolean(j) && Object.keys(w).length === Object.keys(j).length && Object.keys(w).every((k) => Number(j[k]) === w[k]); }; return [same('by_region.json', by('r', 'v')), same('by_product.json', by('p', 'q')), JSON.stringify(json(d, 'best.json')) === JSON.stringify([...rows].sort((a, b) => b.v - a.v || a.i - b.i).slice(0, 5).map((x) => x.i))]; } }
];

if (argv[0] === '--compare') {
  const [a, b] = [argv[1], argv[2]].map((l) => JSON.parse(fs.readFileSync(path.join(OUT, `${l}.json`), 'utf8')));
  let ta = 0, tb = 0;
  for (const x of a.jobs) { const y = b.jobs.find((q) => q.name === x.name); if (!y) continue; ta += x.s; tb += y.s; console.log(`${x.name.padEnd(26)} ${x.s.toFixed(0).padStart(5)} s ${x.right}/${x.of}  ->  ${y.s.toFixed(0).padStart(5)} s ${y.right}/${y.of}   ${(x.s / y.s).toFixed(2)}x`); }
  console.log(`total ${ta.toFixed(0)} s -> ${tb.toFixed(0)} s = ${(ta / tb).toFixed(2)}x sooner`);
} else {
  const label = argv[0] || 'run', only = opt('only', '') ? new Set(opt('only').split(',').map(Number)) : null, base = `http://127.0.0.1:${PORT}`;
  const api = async (p, b) => { const r = await fetch(base + p, { method: b ? 'POST' : 'GET', headers: { 'content-type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return r.json(); };
  // training and tuning stay off the models meanwhile (needs DUET_DATA to point at the app's data)
  if (process.env.DUET_DATA) { const { holdModels } = await import('../../server/core.js'); const letGo = holdModels('jobs'); process.on('exit', letGo); for (const x of ['SIGINT', 'SIGTERM']) process.on(x, () => process.exit(3)); }
  const file = path.join(OUT, `${label}.json`), done = { label, at: new Date().toISOString(), jobs: [] };
  for (const [i, J] of JOBS.entries()) {
    if (only && !only.has(i + 1)) continue;
    const d = fs.mkdtempSync(path.join(OUT, `job${i + 1}-`)); J.setup?.(d);
    const t0 = Date.now(), { task, error } = await api('/api/seravex/ask', { text: J.ask(d) });
    if (!task) throw new Error(error || 'the app did not take the job');
    let t = task; while (t.status === 'running' || t.status === 'queued') { await new Promise((r) => setTimeout(r, 400)); t = (await api(`/api/tasks/${task.id}`)).task; if (Date.now() - t0 > 900_000) { await api(`/api/tasks/${task.id}/stop`, {}); break; } }
    const s = (Date.now() - t0) / 1000; let c; try { c = J.check(d); } catch { c = [false]; }
    done.jobs.push({ name: J.name, s, right: c.filter(Boolean).length, of: c.length, parts: c, status: t.status, tools: t.toolCalls, workers: t.workers?.length || 0, steps: t.trace?.steps?.length || 0, model_s: (t.trace?.steps || []).reduce((a, x) => a + x.ms, 0) / 1000, folder: d });
    fs.writeFileSync(file, JSON.stringify(done, null, 1));
    const l = done.jobs.at(-1); console.log(`${i + 1}. ${J.name}: ${s.toFixed(0)} s, ${l.right}/${l.of} parts right, ${t.status}, ${l.steps} steps (${l.model_s.toFixed(0)} s writing), ${l.tools} tools, ${l.workers} workers`);
  }
  console.log(`total ${done.jobs.reduce((a, x) => a + x.s, 0).toFixed(0)} s, ${done.jobs.reduce((a, x) => a + x.right, 0)}/${done.jobs.reduce((a, x) => a + x.of, 0)} parts right`);
}
process.exit(0);
