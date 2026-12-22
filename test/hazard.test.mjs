/* Hazard mode: the owner switch that unlocks full autonomy. On: Autonomous mode, autopilot and network settings on,
   installs run without asking, wipes/pushes/shutdowns still ask, PIN enforced. Off: everything restored. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-hazard-'));
const G = await import('../server/governance.js');
const M = await import('../server/mind.js');
let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('ok -', name); };
const settle = (p, ms = 150) => Promise.race([p.then((v) => ({ v })), new Promise((r) => setTimeout(() => r('waiting'), ms))]);

await t('off by default; risky install waits when allowedEverywhere is off', async () => {
  assert.equal(G.publicGovernance().hazard, false);
  G.setGovernance({ allowedEverywhere: false });
  assert.equal(await settle(G.check('seravex', 'run_command', { command: 'pip install numpy' })), 'waiting');
  G.denyAll('test');
});

await t('PIN is required when set', async () => {
  G.setPin('4321');
  await assert.rejects(G.setHazard(true, '0000'), /PIN/);
});

await t('on: autonomous, autopilot + node settings, installs auto-approved', async () => {
  M.saveSettings({ seravex_autopilot: 'off', node_remote_load: false });
  const g = await G.setHazard(true, '4321');
  assert.equal(g.hazard, true);
  assert.equal(g.mode, 'Autonomous');
  assert.equal(g.hazardSaved, undefined);   // not exposed
  assert.equal(M.settings().seravex_autopilot, 'on');
  assert.equal(M.settings().node_remote_load, true);
  assert.equal(M.settings().peer_agent_tasks, true);
  assert.equal(await G.check('seravex', 'run_command', { command: 'pip install numpy' }), null);
  assert.equal(await G.check('seravex', 'run_command', { command: 'git reset --hard HEAD~1' }), null);
});

await t('on: wipe, push and shutdown still ask (recursive delete allowed per owner policy)', async () => {
  assert.equal(await G.check('seravex', 'run_command', { command: 'Remove-Item C:\\x -Recurse' }), null);
  for (const c of ['format D:', 'git push origin main', 'shutdown /s']) {
    assert.equal(await settle(G.check('seravex', 'run_command', { command: c })), 'waiting', c);
  }
  G.denyAll('test');
});

await t('emergency stop still halts in hazard mode', async () => {
  G.setEstop(true);
  assert.match(await G.check('seravex', 'run_command', { command: 'echo hi' }), /emergency stop/);
  G.setEstop(false);
});

await t('off: mode, perms and settings restored', async () => {
  const g = await G.setHazard(false);
  assert.equal(g.hazard, false);
  assert.equal(g.mode, 'Development');
  assert.equal(M.settings().seravex_autopilot, 'off');
  assert.equal(M.settings().node_remote_load, false);
});

console.log(`\n${passed} passed, 0 failed`);
process.exit(0);
