// Jobs.stop when the record disappears mid-stop, and jsonstore.keepDamaged. Run: node test/jobsstoptest.js
const fs = require('fs'); const os = require('os'); const path = require('path');
const S = path.join(__dirname, '..', 'src') + '/';
const { Jobs } = require(S + 'jobs.js');
const { loadJson, keepDamaged } = require(S + 'jsonstore.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobsstop-'));
const jobs = new Jobs({ dir });
const rec = { id: 'job-x', name: 'x', command: 'x', pid: 999999, started: new Date().toISOString(), ended: new Date().toISOString(), exitCode: 0 };
fs.writeFileSync(path.join(dir, 'job-x.json'), JSON.stringify(rec));
const realRead = jobs.read.bind(jobs); let calls = 0;
jobs.read = (id) => (++calls === 1 ? realRead(id) : null); // gone after status() looked at it
let r, threw = null; try { r = jobs.stop('job-x'); } catch (e) { threw = e; }
ok(!threw, 'stop does not throw when the record is deleted mid-stop');
ok(r && r.id === 'job-x' && r.stopped && r.running === false && r.gone, 'and reports the job as stopped and gone');
ok(new Jobs({ dir }).stop('job-missing') === null, 'stopping an unknown job still returns null');

const f = path.join(dir, 'x.json'); fs.writeFileSync(f, '{ nope');
ok(JSON.stringify(loadJson(f, { a: 1 })) === '{"a":1}', 'a damaged file gives the fallback');
ok(!fs.existsSync(f) && fs.readdirSync(dir).some((n) => n.startsWith('x.json.corrupt-')), 'and is kept aside as .corrupt-<time>');
ok(keepDamaged(path.join(dir, 'missing.json')) === null, 'keepDamaged on a missing file returns null');

console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
