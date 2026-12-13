// Jobs: waiting on a job whose record disappears reports it instead of throwing. Run: node test/jobstest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Jobs } = require(S + 'jobs.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-'));
  const jobs = new Jobs({ dir });
  const p = jobs.provider();
  ok(/No jobs/.test((await p.run('job', { action: 'list' })).output), 'an empty folder lists no jobs');
  ok((await p.run('job', { action: 'wait', id: 'job-missing' })).exitCode === -1, 'waiting on an unknown job says so');
  // A job record that disappears while it is being waited on (deleted by hand, or the data folder cleaned).
  const j = { id: 'job-gone', name: 'x', command: 'x', cwd: null, pid: process.pid, started: new Date().toISOString(), ended: null, exitCode: null };
  jobs.save(j);
  setTimeout(() => fs.rmSync(jobs.file('job-gone', 'json'), { force: true }), 300);
  let out, err;
  try { out = await p.run('job', { action: 'wait', id: 'job-gone', timeout_sec: 5 }); } catch (e) { err = e; }
  ok(!err, 'waiting does not throw when the record disappears' + (err ? ` (${err.message})` : ''));
  ok(out && out.exitCode === -1 && /job-gone/.test(out.output), 'it reports that the job is gone');
  ok(jobs.stop('job-missing') === null, 'stopping an unknown job returns null');
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
