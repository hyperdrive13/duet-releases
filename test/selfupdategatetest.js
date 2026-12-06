// Self-updates are gated by executable tests. Run: node test/selfupdategatetest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { runTests, testsGate } = require(S + 'selfupdate.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sugate-'));
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'test', 'good.js'), "console.log('2 passed, 0 failed'); process.exit(0);");
  let r = await runTests(dir);
  ok(r.ok && r.files.length === 1 && r.files[0].ok, 'a passing suite passes');
  fs.writeFileSync(path.join(dir, 'test', 'bad.js'), "console.log('FAIL something broke\\n1 passed, 1 failed'); process.exit(1);");
  r = await runTests(dir);
  ok(!r.ok && r.files.find((f) => f.file === 'bad.js' && !f.ok && /something broke/.test(f.tail)), 'a failing suite fails the build and its output is kept');
  fs.writeFileSync(path.join(dir, 'test', 'bad.js'), 'setInterval(() => {}, 1000);');
  r = await runTests(dir, { timeoutSec: 2 });
  ok(!r.ok && /timed out/.test(r.files.find((f) => f.file === 'bad.js').tail), 'a hanging suite is stopped and fails');
  fs.rmSync(path.join(dir, 'test', 'bad.js'));
  fs.writeFileSync(path.join(dir, 'test', 'notes.txt'), 'not a test');
  ok((await runTests(dir)).files.length === 1, 'only .js files in test/ run');

  ok(testsGate({ tests: { ok: true, files: [] } }).allow, 'apply: a build whose tests passed may be installed');
  ok(!testsGate({ tests: { ok: false, files: [{ file: 'x.js', ok: false }] } }).allow, 'apply: a build with failing tests is refused');
  ok(!testsGate({ commit: 'abc' }).allow && /build again/.test(testsGate({ commit: 'abc' }).why), 'apply: an older build without test results is refused (build again)');
  ok(testsGate({ tests: { ok: true, skipped: 'no test folder' } }).allow, 'apply: a source tree without tests is allowed and says so');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
