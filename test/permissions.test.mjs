/* Owner Dec 22 permission decision: models are Allowed Everywhere for admin changes,
   software installs, permission changes, and recursive deletes without asking first,
   with an explicit off-switch (allowedEverywhere: false), while disk wipes, git push,
   shutdowns, emergency stop, and Read-only mode keep their protections. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-perms-'));
const G = await import('../server/governance.js');
let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('ok -', name); };
const settle = (p, ms = 150) => Promise.race([p.then((v) => ({ v })), new Promise((r) => setTimeout(() => r('waiting'), ms))]);

await t('allowedEverywhere is off in a new install; the owner switches it on', async () => {
  assert.equal(G.publicGovernance().allowedEverywhere, false);
  assert.equal(await settle(G.check('seravex', 'run_command', { command: 'Remove-Item C:\\Temp\\x -Recurse' })), 'waiting');
  G.denyAll('test');
  G.setGovernance({ allowedEverywhere: true });
  assert.equal(G.publicGovernance().allowedEverywhere, true);
});

await t('installs, permission changes, and recursive deletes run without asking', async () => {
  for (const cmd of [
    'pip install numpy',
    'npm install lodash',
    'winget install Git.Git',
    'Remove-Item C:\\Temp\\scratch -Recurse -Force',
    'rm -rf /tmp/scratch',
    'icacls C:\\Temp\\scratch /grant Everyone:F',
    'chmod 755 /tmp/script.sh'
  ]) {
    assert.equal(await G.check('seravex', 'run_command', { command: cmd }), null, cmd);
  }
  assert.equal(await G.check('seravex', 'run_admin', { command: 'icacls C:\\Temp\\scratch /grant Everyone:F' }), null);
});

await t('disk wipes, git push, and shutdown/reboot still wait for the owner', async () => {
  for (const cmd of ['format D:', 'diskpart', 'git push origin main', 'shutdown /s /t 0', 'Restart-Computer -Force']) {
    assert.equal(await settle(G.check('seravex', 'run_command', { command: cmd })), 'waiting', cmd);
  }
  G.denyAll('test');
});

await t('off-switch: allowedEverywhere=false restores approval prompts for installs and recursive deletes', async () => {
  G.setGovernance({ allowedEverywhere: false });
  assert.equal(G.publicGovernance().allowedEverywhere, false);
  assert.equal(await settle(G.check('seravex', 'run_command', { command: 'pip install numpy' })), 'waiting');
  assert.equal(await settle(G.check('seravex', 'run_command', { command: 'Remove-Item C:\\Temp\\x -Recurse' })), 'waiting');
  G.denyAll('test');
  G.setGovernance({ allowedEverywhere: true });
});

await t('emergency stop and Read-only mode still halt everything even with allowedEverywhere=true', async () => {
  G.setEstop(true);
  assert.match(await G.check('seravex', 'run_command', { command: 'pip install numpy' }), /emergency stop/);
  G.setEstop(false);
  G.setGovernance({ mode: 'Read-only' });
  assert.match(await G.check('seravex', 'run_command', { command: 'pip install numpy' }), /Read-only/);
  assert.match(await G.check('seravex', 'run_admin', { command: 'whoami' }), /Read-only/);
  G.setGovernance({ mode: 'Development' });
});

console.log('\n' + passed + ' passed, 0 failed');
process.exit(0);