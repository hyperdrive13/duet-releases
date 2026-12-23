// Network guard tests: `node test/guard.test.mjs` (temporary data folder). The model review runs when the small
// model is on this PC (D:\DuetModels\test\Qwen2.5-0.5B-Instruct or DUET_GUARD_MODEL), else that part is skipped.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-guard-'));
process.env.DUET_DATA = dir;
const { ROOT } = await import('../server/core.js');
const G = await import('../server/guard.js');
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('ok ', name); } else { fail++; console.log('FAIL', name, extra); } };
const MODEL = process.env.DUET_GUARD_MODEL || 'D:\\DuetModels\\test\\Qwen2.5-0.5B-Instruct';
const haveModel = fs.existsSync(path.join(MODEL, 'config.json'));
G.initGuard({ pythonExe: 'python', root: ROOT });
await G.setGuard({ enabled: true, model: haveModel ? MODEL : 'Z:\\none' });

// rules
for (let i = 0; i < 4; i++) G.noteEvent('phone bridge', '203.0.113.7', 'pair_fail');
ok('under the threshold: not blocked', !G.isBlocked('203.0.113.7'));
G.noteEvent('phone bridge', '203.0.113.7', 'pair_fail');
ok('15 points of wrong codes: blocked', G.isBlocked('203.0.113.7'));
G.noteEvent('friend site', '198.51.100.9', 'not_found', { path: '/.env' });
G.noteEvent('friend site', '198.51.100.9', 'not_found', { path: '/wp-admin/setup.php' });
G.noteEvent('friend site', '198.51.100.9', 'not_found', { path: '/.git/config' });
ok('scanner paths count heavily: blocked after three probes', G.isBlocked('198.51.100.9'));
for (let i = 0; i < 30; i++) G.noteEvent('phone bridge', '192.168.1.50', 'pair_fail');
ok('local addresses are never blocked', !G.isBlocked('192.168.1.50') && !G.isBlocked('127.0.0.1') && !G.isBlocked('100.101.102.103'));
G.noteTrusted('203.0.113.50');
for (let i = 0; i < 10; i++) G.noteEvent('phone bridge', '203.0.113.50', 'not_found', { path: '/api/x' });
ok('an address with a valid session is never blocked', !G.isBlocked('203.0.113.50'));
G.unblock('203.0.113.7');
ok('the owner can unblock', !G.isBlocked('203.0.113.7'));
const st = G.publicGuard();
ok('status lists blocks and counts', st.blocks.some((b) => b.ip === '198.51.100.9') && st.stats.events >= 15);

// the model review
if (haveModel) {
  for (let i = 0; i < 3; i++) G.noteEvent('friend site', '203.0.113.88', 'login_fail', { path: '/f/api/login' });   // 9 points: evidence, under 15
  G.noteEvent('friend site', '203.0.113.99', 'not_found', { path: '/favicon.ico' });                                // 1 point: clean
  const t0 = Date.now();
  const r = await G.review();
  ok('the guard model reviews the traffic', r && typeof r.summary === 'string', JSON.stringify(r));
  console.log('   review in', Date.now() - t0, 'ms:', JSON.stringify(r?.verdicts), r?.raw ? 'RAW: ' + r.raw : '');
  ok('it never blocks a clean address', !G.isBlocked('203.0.113.99'));
  ok('it never blocks a trusted address', !G.isBlocked('203.0.113.50'));
  const blocked88 = G.isBlocked('203.0.113.88');
  console.log('   repeated wrong passwords blocked by the model:', blocked88);
} else console.log('skip: no small model for the review part');


// 8. Cross-platform defaultGuardModel discovery (Linux never defaults to D:\\...)
{
  const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "duet-guard-models-"));
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "duet-guard-empty-"));
  const mmprojDir = fs.mkdtempSync(path.join(os.tmpdir(), "duet-guard-mmproj-"));
  try {
    ok("Linux defaultGuardModel returns empty when no local model exists", G.defaultGuardModel({ env: {}, platform: "linux", dirs: [emptyDir] }) === "");
    const gguf = path.join(fakeDir, "Qwen3.5-4B-heretic.Q4_K_M.gguf");
    fs.writeFileSync(gguf, "GGUF");
    ok("defaultGuardModel finds small GGUF in model dir", G.defaultGuardModel({ env: {}, platform: "linux", dirs: [fakeDir] }) === gguf);
    fs.writeFileSync(path.join(mmprojDir, "mmproj-4B-f16.gguf"), "GGUF");
    ok("defaultGuardModel ignores mmproj GGUF files", G.defaultGuardModel({ env: {}, platform: "linux", dirs: [mmprojDir] }) === "");
    ok("DUET_GUARD_MODEL env overrides directory scan", G.defaultGuardModel({ env: { DUET_GUARD_MODEL: gguf }, platform: "linux", dirs: [emptyDir] }) === gguf);
  } finally {
    fs.rmSync(fakeDir, { recursive: true, force: true });
    fs.rmSync(emptyDir, { recursive: true, force: true });
    fs.rmSync(mmprojDir, { recursive: true, force: true });
  }
}

G.shutdownGuard();
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
