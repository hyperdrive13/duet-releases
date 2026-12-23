// Runs every server suite, each with a data folder of its own: node tools/run-suites.mjs [names…]
// One after another: several suites use fixed ports. Ends with 1 when a suite failed, and shows its output.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const want = process.argv.slice(2);
const names = fs.readdirSync(path.join(root, 'test')).filter((f) => f.endsWith('.test.mjs')).map((f) => f.slice(0, -9)).filter((n) => !want.length || want.includes(n)).sort();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-suites-'));
const bad = []; let checks = 0;
for (const n of names) {
  const t = Date.now(), data = path.join(tmp, n); fs.mkdirSync(data);
  const r = spawnSync(process.execPath, [path.join('test', `${n}.test.mjs`)], { cwd: root, encoding: 'utf8', timeout: 240_000, env: { ...process.env, DUET_DATA: data }, maxBuffer: 1 << 26 });
  const ok = (r.stdout?.match(/^ok/gm) || []).length; checks += ok;
  console.log(`${r.status === 0 ? 'ok  ' : 'FAIL'} ${n}: ${ok} checks, ${((Date.now() - t) / 1000).toFixed(1)} s`);
  if (r.status !== 0) { bad.push(n); console.log(`${r.error?.message || ''}\n${String(r.stdout).slice(-6000)}\n${String(r.stderr).slice(-4000)}`); }
}
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* still open: the system clears it */ }
console.log(`${names.length - bad.length}/${names.length} suites, ${checks} checks${bad.length ? ` · failed: ${bad.join(', ')}` : ''}`);
process.exit(bad.length || !names.length ? 1 : 0);
