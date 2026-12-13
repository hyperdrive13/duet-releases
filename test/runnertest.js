'use strict';
// The runner never leaves a broken script out of the count: a crash, a non-zero exit, a missing summary or a
// timeout fails the run (fixtures in test/fixtures/runner).
const path = require('path');
const fs = require('fs');
const { discover, runScript, runAll } = require('../run-tests');
const root = path.join(__dirname, '..');
const fx = (n) => path.join('test', 'fixtures', 'runner', n);

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };

const good = runScript(fx('good.js'), { cwd: root, timeoutSec: 30 });
ok(good.status === 'pass' && good.passed === 3 && good.failed === 0, 'a passing script counts its tests (' + JSON.stringify(good) + ')');
const crash = runScript(fx('crash-midway.js'), { cwd: root, timeoutSec: 30 });
ok(crash.status === 'fail' && /exited with code/.test(crash.why), 'a script that crashes after some tests fails the run (' + crash.why + ')');
const silent = runScript(fx('no-summary.js'), { cwd: root, timeoutSec: 30 });
ok(silent.status === 'fail' && /no "N passed, M failed" summary/.test(silent.why), 'a script with exit 0 but no summary fails (' + silent.why + ')');
const nonzero = runScript(fx('summary-but-exit1.js'), { cwd: root, timeoutSec: 30 });
ok(nonzero.status === 'fail' && nonzero.passed === 2, 'a script with a clean summary but a non-zero exit fails (' + nonzero.why + ')');
const failing = runScript(fx('fails-one.js'), { cwd: root, timeoutSec: 30 });
ok(failing.status === 'fail' && failing.failed === 1, 'a reported failure fails the run');
const hang = runScript(fx('hangs.js'), { cwd: root, timeoutSec: 2 });
ok(hang.status === 'fail' && /timed out/.test(hang.why), 'a script that hangs is killed and fails (' + hang.why + ')');

const sum = runAll([fx('good.js'), fx('crash-midway.js')], { cwd: root, timeoutSec: 30 });
ok(!sum.ok && sum.badScripts === 1 && sum.scripts === 2, 'one broken script makes the whole run fail');

const found = discover(root);
ok(found.includes(path.join('test', 'runnertest.js')) && !found.some((f) => f.includes('fixtures')), 'discovery finds test/*.js but not the fixtures');
ok(found.includes(path.join('test', 'executetooltest.js')), 'the executeTool test (formerly a stray root script) is part of the suite');
ok(!fs.readdirSync(root).some((f) => /^test.*\.js$/i.test(f)), 'no stray test scripts left at the repo root');

// The CLI exits non-zero when a script crashes.
const { spawnSync } = require('child_process');
const cli = spawnSync(process.execPath, ['run-tests.js', fx('good.js'), fx('crash-midway.js')], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60000 });
ok(cli.status === 1 && /FAIL test.fixtures.runner.crash-midway\.js/.test(cli.stdout), 'run-tests.js exits 1 and names the crashed script');

console.log(pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
