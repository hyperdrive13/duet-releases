'use strict';
/**
 * The test runner. Runs every test script one after another (never in parallel), each in a hidden child process,
 * and FAILS a script that crashes, exits non-zero, times out or prints no "N passed, M failed" summary, instead of
 * silently leaving its tests out of the total.
 *
 *   node run-tests.js                 every test/*.js (and any stray root test-*.js), from the repo root
 *   node run-tests.js test/a.js ...   just these
 *   DUET_TEST_TIMEOUT_SEC=600         per-script limit
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SUMMARY = /(\d+) passed, (\d+) failed/g;

function discover(root) {
  const t = path.join(root, 'test');
  const inTest = fs.existsSync(t) ? fs.readdirSync(t).filter((f) => f.endsWith('.js')).map((f) => path.join('test', f)) : [];
  const stray = fs.readdirSync(root).filter((f) => /^test.*\.js$/i.test(f));
  return [...inTest, ...stray].sort();
}

/** One script's result: { script, status: 'pass' | 'fail', passed, failed, exitCode, why, ms }. */
function runScript(script, { cwd, timeoutSec = 600, node = process.execPath } = {}) {
  const t0 = Date.now();
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const r = spawnSync(node, [script], { cwd, encoding: 'utf8', timeout: timeoutSec * 1000, windowsHide: true, env, maxBuffer: 64 * 1024 * 1024 });
  const out = (r.stdout || '') + '\n' + (r.stderr || '');
  const all = [...out.matchAll(SUMMARY)];
  const last = all.at(-1);
  const passed = last ? Number(last[1]) : 0, failed = last ? Number(last[2]) : 0;
  const res = { script, passed, failed, exitCode: r.status, signal: r.signal || null, ms: Date.now() - t0, status: 'pass', why: '' };
  const fail = (why) => { res.status = 'fail'; res.why = res.why ? res.why + '; ' + why : why; };
  if (r.error && r.error.code === 'ETIMEDOUT') fail('timed out after ' + timeoutSec + ' s');
  else if (r.error) fail('could not start: ' + r.error.message);
  if (r.signal) fail('killed by ' + r.signal);
  if (r.status !== 0 && r.status !== null) fail('exited with code ' + r.status);
  if (!last) fail('printed no "N passed, M failed" summary (crashed before reporting?)');
  if (failed > 0) fail(failed + ' failed');
  if (res.status === 'fail') res.tail = out.trim().split(/\r?\n/).slice(-15).join('\n');
  return res;
}

function runAll(scripts, opts = {}) {
  const results = [];
  for (const s of scripts) {
    const r = runScript(s, opts);
    results.push(r);
    opts.onResult?.(r);
  }
  const passed = results.reduce((a, r) => a + r.passed, 0);
  const failed = results.reduce((a, r) => a + r.failed, 0);
  const bad = results.filter((r) => r.status === 'fail');
  return { scripts: results.length, passed, failed, badScripts: bad.length, ok: bad.length === 0, results };
}

module.exports = { discover, runScript, runAll };

if (require.main === module) {
  const root = __dirname;
  const args = process.argv.slice(2);
  const scripts = args.length ? args : discover(root);
  const timeoutSec = Number(process.env.DUET_TEST_TIMEOUT_SEC) || 600;
  const sum = runAll(scripts, { cwd: root, timeoutSec, onResult: (r) => {
    console.log((r.status === 'pass' ? 'ok   ' : 'FAIL ') + r.script + '  ' + r.passed + '/' + (r.passed + r.failed) + (r.why ? '  (' + r.why + ')' : '') + '  ' + Math.round(r.ms / 100) / 10 + ' s');
    if (r.tail) console.log(r.tail.replace(/^/gm, '     | '));
  } });
  console.log('\nscripts ' + sum.scripts + ', failing scripts ' + sum.badScripts + '; tests ' + sum.passed + ' passed, ' + sum.failed + ' failed');
  process.exitCode = sum.ok ? 0 : 1;
}
