'use strict';
// schedules.json that is damaged (power cut mid-save) or saved with a UTF-8 BOM was read as "no schedules": the list
// started empty and the next change wrote over the file, losing every schedule without a copy. Run: node test/scheduleskeeptest.js
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Schedules } = require('../src/schedules.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const origErr = console.error; console.error = () => {};
const one = '{"id":"abc","name":"nightly","prompt":"summarize","models":["local"],"when":{"kind":"every","minutes":60},"enabled":true}';

// 1. Damaged file: kept aside, not overwritten.
const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sched keep '));
const f = path.join(d, 'schedules.json');
const damaged = '[' + one.slice(0, -1);
fs.writeFileSync(f, damaged);
const s = new Schedules({ file: f, runTask: async () => ({}) });
s.upsert({ name: 'new', prompt: 'hello', when: { kind: 'every', minutes: 30 } });
const kept = fs.readdirSync(d).filter((n) => n.startsWith('schedules.json.corrupt-'));
ok(kept.length === 1 && fs.readFileSync(path.join(d, kept[0]), 'utf8') === damaged, 'a damaged schedules.json is kept as schedules.json.corrupt-<time>');

// 2. BOM: the schedules load.
const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sched bom '));
const f2 = path.join(d2, 'schedules.json');
fs.writeFileSync(f2, '\uFEFF[' + one + ']');
const s2 = new Schedules({ file: f2, runTask: async () => ({}) });
s2.upsert({ name: 'new', prompt: 'hello', when: { kind: 'every', minutes: 30 } });
const kept2 = fs.readdirSync(d2).filter((n) => n.startsWith('schedules.json.corrupt-'));
ok(s2.items.some((x) => x.name === 'nightly') || (kept2.length === 1 && fs.readFileSync(path.join(d2, kept2[0]), 'utf8').includes('nightly')), 'schedules.json with a UTF-8 BOM is loaded, or kept aside rather than overwritten (loading it needs the jsonstore BOM fix)');

// 3. Normal load still works; missing file is empty.
const d3 = fs.mkdtempSync(path.join(os.tmpdir(), 'sched ok '));
fs.writeFileSync(path.join(d3, 'schedules.json'), '[' + one + ']');
ok(new Schedules({ file: path.join(d3, 'schedules.json'), runTask: async () => ({}) }).items.length === 1, 'a normal schedules.json loads');
ok(new Schedules({ file: path.join(d3, 'missing.json'), runTask: async () => ({}) }).items.length === 0, 'a missing schedules.json starts empty');
console.error = origErr;
for (const x of [d, d2, d3]) fs.rmSync(x, { recursive: true, force: true });
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
