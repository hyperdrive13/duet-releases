'use strict';
// npm test: runs every test/*.js with Node, one at a time, like the self-update gate does. Exits 1 if any fails.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const dir = path.join(__dirname, '..', 'test');
const only = process.argv.slice(2);
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js') && (!only.length || only.some((o) => f.includes(o)))).sort();
let passed = 0, failed = [], oks = 0, fails = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, [path.join(dir, f)], { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 600000, windowsHide: true });
  const out = (r.stdout || '') + (r.stderr || '');
  oks += (out.match(/^ok /gm) || []).length; fails += (out.match(/^FAIL /gm) || []).length;
  if (r.status === 0) { passed++; console.log(`pass  ${f}`); } else { failed.push(f); console.log(`FAIL  ${f}\n${out.trim().split('\n').slice(-15).join('\n')}`); }
}
console.log(`\n${files.length} test files: ${passed} passed, ${failed.length} failed (${oks} checks ok, ${fails} failed)`);
process.exit(failed.length ? 1 : 0);
