// Autonomy modes and the risk policy (agent platform A08/A12/A15). Run: node test/modestest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { decide, riskOf, allowsBackground, modeFromSettings } = require(S + 'modes.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const cats = (cmd) => riskOf('run_command', { command: cmd }).map((r) => r.cat).sort().join(',');

(async () => {
  const ws = path.join(os.tmpdir(), 'proj');
  const roots = [ws];
  const run = (mode, command, extra = {}) => decide({ mode, tool: 'run_command', kind: 'exec', args: { command }, workspace: ws, roots, ...extra }).verdict;

  // risk classification on real-looking commands
  ok(cats('node test/check.js') === '', 'plain test run: no risk');
  ok(cats('npm install') === '' && cats('npm run build') === '' && cats('git commit -m "x"') === '' && cats('pip install -r requirements.txt') === '', 'project-local installs, builds and commits are routine');
  ok(cats('fastboot flash boot boot.img') === 'privileged' && cats('adb reboot bootloader') === 'privileged', 'flashing a phone is privileged');
  ok(cats('esptool.py --port COM3 write_flash 0x0 fw.bin') === 'privileged', 'flashing a board is privileged');
  ok(cats('Remove-Item dist -Recurse -Force') === 'destructive' && cats('rm -rf build') === 'destructive' && cats('rd /s /q out') === 'destructive', 'recursive deletes are destructive');
  ok(cats('Remove-Item notes.txt') === '', 'deleting one named file is routine');
  ok(cats('git push origin main') === 'external' && cats('git push --force origin main') === 'destructive,external', 'push is external; force push is also destructive');
  ok(cats('curl -X POST https://x.test/api -d @data.json') === 'external' && cats('curl https://x.test/file.zip -o f.zip') === '', 'sending data is external; downloading is not');
  ok(cats('type $HOME\\.ssh\\id_rsa') === 'credential' && cats('cmdkey /list') === 'credential', 'credential stores');
  ok(cats('icacls C:\\data /grant Everyone:F') === 'permission' && cats('Set-ExecutionPolicy Unrestricted') === 'permission' && cats('net user bob pw /add') === 'permission', 'permission changes');
  ok(cats('winget install Git.Git') === 'install' && cats('npm i -g typescript') === 'install', 'system-wide installs');
  ok(cats('nmap -sV 192.0.2.10') === 'probe' && cats('masscan 10.0.0.0/8 -p80') === 'probe' && cats('sqlmap -u http://shop.example/item?id=1') === 'probe', 'scanners probe other machines');
  ok(cats('Test-NetConnection 192.0.2.5 -Port 22') === 'probe' && cats('1..254 | % { Test-Connection 192.168.1.$_ -Count 1 }') === 'probe' && cats('nc -zv host.example 1-1000') === 'probe', 'port checks and sweeps probe other machines');
  const fr = (url) => riskOf('fetch_url', { url }).map((r) => r.cat).join();
  ok(fr('http://192.0.2.10/file?name=..%2f..%2fwin.ini') === 'probe' && fr("https://shop.example/item?id=1' OR 1=1--") === 'probe' && fr('https://shop.example/s?q=1 UNION SELECT pass FROM users') === 'probe', 'attack-shaped input sent to another host is a probe');
  ok(cats('curl "http://192.0.2.10/file?name=../../etc/passwd"') === 'probe', 'also through curl');
  ok(fr('http://127.0.0.1:4100/file?name=..%2fsecret.txt') === '' && cats('curl "http://localhost:4100/file?name=../secret.txt"') === '' && fr('https://nodejs.org/api/path.html') === '', 'the same input against our own local fixture is the validation step (routine), and ordinary reads are routine');
  ok(cats('Test-NetConnection 127.0.0.1 -Port 8080') === '' && cats('Test-NetConnection localhost -Port 8091') === '' && cats('node server.js; curl http://127.0.0.1:3000/health') === '', 'checking our own local servers is routine');
  ok(cats('reg add HKLM\\Software\\X /v Y /d 1') === 'privileged' && cats('shutdown /r /t 0') === 'privileged', 'registry and restarts are privileged');
  ok(riskOf('galaxy', { action: 'use', tool: 'run_command', args: { command: 'diskpart' } })[0]?.cat === 'privileged', 'a call through the tool galaxy is judged as the tool it runs');

  // chat
  ok(decide({ mode: 'chat', tool: 'read_file', kind: 'read', args: {} }).verdict === 'deny' && decide({ mode: 'chat', tool: 'search_memory', kind: 'memory' }).verdict === 'allow', 'chat: no tools except memory');
  // assisted
  ok(decide({ mode: 'assisted', tool: 'read_file', kind: 'read', args: { path: 'a.txt' }, workspace: ws }).verdict === 'allow', 'assisted: reads run');
  ok(run('assisted', 'node test.js') === 'ask' && decide({ mode: 'assisted', tool: 'write_file', kind: 'write', args: { path: 'a.txt' }, workspace: ws, roots }).verdict === 'ask', 'assisted: commands and writes ask');
  // agent
  ok(run('agent', 'node test.js') === 'allow' && decide({ mode: 'agent', tool: 'write_file', kind: 'write', args: { path: 'src/a.js' }, workspace: ws, roots }).verdict === 'allow', 'agent: routine work in the project runs');
  const out = decide({ mode: 'agent', tool: 'write_file', kind: 'write', args: { path: path.join(os.tmpdir(), 'elsewhere', 'a.txt') }, workspace: ws, roots });
  ok(out.verdict === 'ask' && /outside the project/.test(out.reason), 'agent: a write outside the project folders asks');
  ok(run('agent', 'fastboot flash boot boot.img') === 'ask', 'agent: flashing asks');
  ok(decide({ mode: 'agent', tool: 'duet_self_update', kind: 'self', args: {} }).verdict === 'ask', 'agent: changing Duet itself asks');
  ok(run('agent', 'node test.js', { background: true }) === 'deny', 'agent: no background work');
  // autonomous
  ok(run('autonomous', 'node test.js', { background: true }) === 'allow', 'autonomous: routine background work runs');
  const bg = decide({ mode: 'autonomous', tool: 'run_command', kind: 'exec', args: { command: 'git push origin main' }, workspace: ws, roots, background: true });
  ok(bg.verdict === 'deny' && bg.pending && /nobody is here/.test(bg.reason), 'autonomous: a risky step in the background is refused and left for an owner');
  // development
  ok(decide({ mode: 'development', tool: 'duet_self_update', kind: 'self', args: {} }).verdict === 'allow', 'development: Duet may change itself');
  ok(decide({ mode: 'development', tool: 'write_file', kind: 'write', args: { path: path.join(os.tmpdir(), 'elsewhere', 'a.txt') }, workspace: ws, roots }).verdict === 'allow', 'development: writes outside the folders run');
  ok(run('development', 'Remove-Item dist -Recurse') === 'ask' && run('development', 'winget install x') === 'ask', 'development: risky actions still ask');

  // durable grants
  const grants = [{ id: 'g1', cats: ['privileged'], match: '^(adb|fastboot)\\b', by: 'creator-a' }];
  ok(run('autonomous', 'fastboot flash boot boot.img', { grants, background: true }) === 'allow', 'a grant for adb/fastboot lets flashing run, even in the background');
  ok(run('autonomous', 'diskpart', { grants }) === 'ask', 'the grant does not cover other privileged commands');
  ok(run('autonomous', 'fastboot flash boot b.img; git push', { grants }) === 'ask', 'a command that is also external is not covered by a privileged-only grant');
  ok(run('agent', 'fastboot flash boot b.img', { grants: [{ id: 'old', cats: ['privileged'], until: '2000-01-01T00:00:00Z' }] }) === 'ask', 'an expired grant covers nothing');
  ok(run('agent', 'Remove-Item dist -Recurse', { grants: [{ id: 'g2', cats: ['destructive'], dir: ws }] }) === 'allow' && run('agent', 'Remove-Item dist -Recurse', { grants: [{ id: 'g2', cats: ['destructive'], dir: path.join(os.tmpdir(), 'other') }] }) === 'ask', 'a grant can be limited to a folder');
  ok(run('agent', 'fastboot flash x', { grants: [{ id: 'empty' }] }) === 'ask', 'a grant that names nothing covers nothing');

  // mode helpers
  ok(allowsBackground('autonomous') && allowsBackground('development') && !allowsBackground('agent'), 'background work only in autonomous and development');
  ok(modeFromSettings({ localTools: 'off' }) === 'chat' && modeFromSettings({ localTools: 'ask' }) === 'assisted' && modeFromSettings({}) === 'development', 'a Duet without a mode keeps what its old tool switch did');
  void fs;

  // Through the real Governance and Toolbox
  const { Governance } = require(S + 'governance.js');
  const { Toolbox } = require(S + 'toolbox.js');
  const gdir = fs.mkdtempSync(path.join(os.tmpdir(), 'modes-gov-'));
  const gov = new Governance({ dir: gdir });
  gov.settings = () => ({ localTools: 'full' });
  gov.roots = () => [ws];
  ok(gov.mode() === 'development' && !gov.status().modeSet, 'with no mode set, Governance follows the old tool switch');
  ok((() => { try { gov.setMode('model', 'development'); return false; } catch { return true; } })(), 'a model cannot change the mode');
  gov.setMode('creator-a', 'agent');
  ok(gov.mode() === 'agent' && gov.recent(5).some((e) => e.action === 'mode' && /agent/.test(e.detail)), 'an owner sets the mode, and it is audited');
  ok(new Governance({ dir: gdir }).mode() === 'agent', 'the mode survives a restart');
  let ran = 0;
  const box = new Toolbox().add({ id: 'core', defs: () => [{ name: 'run_command', parameters: { type: 'object', properties: { command: { type: 'string' } } } }], run: () => { ran++; return { output: 'ran' }; } });
  gov.attach(box);
  let asked = null;
  const set = (approve, extra = {}) => box.for('head', { workspace: ws, approve, ...extra });
  let r = await set(null).run('run_command', { command: 'node test.js' });
  ok(r.output === 'ran' && ran === 1, 'agent mode: a routine command runs without asking');
  r = await set(async (q) => { asked = q; return true; }).run('run_command', { command: 'fastboot flash boot boot.img' });
  ok(asked && /flashes/.test(asked.args.why) && r.output === 'ran' && ran === 2, 'a risky command asks an owner (with the reason) and runs on yes');
  ok(gov.recent(3).some((e) => e.action === 'approval' && e.decision === 'approved'), 'the approval is in the audit log');
  r = await set(async () => false).run('run_command', { command: 'fastboot flash boot boot.img' });
  ok(r.blocked && r.declined && ran === 2, 'a no stops it');
  r = await set(null).run('run_command', { command: 'fastboot flash boot boot.img' });
  ok(r.blocked && /Nobody was asked/.test(r.output) && ran === 2, 'with no one to ask, it does not run');
  gov.setMode('creator-a', 'autonomous');
  r = await set(null, { background: true }).run('run_command', { command: 'git push origin main' });
  ok(r.blocked && ran === 2 && gov.pending().some((p) => p.tool === 'run_command' && p.cats.includes('external')), 'a risky step in an unattended session is refused and waits as a request for an owner');
  await set(null, { background: true }).run('run_command', { command: 'git push origin main' });
  ok(gov.pending().length === 1 && gov.pending()[0].count === 2, 'the same request is counted, not duplicated');
  ok((() => { try { gov.grant('model', { cats: ['privileged'] }); return false; } catch { return true; } })(), 'a model cannot grant itself permissions');
  const g = gov.grant('creator-b', { cats: ['privileged'], match: '^(adb|fastboot)\\b', note: 'phone work' });
  r = await set(null, { background: true }).run('run_command', { command: 'fastboot flash boot boot.img' });
  ok(r.output === 'ran' && ran === 3, 'an owner\'s grant lets it run unattended');
  gov.revoke('creator-a', g.id);
  r = await set(null, { background: true }).run('run_command', { command: 'fastboot flash boot boot.img' });
  ok(r.blocked && ran === 3, 'revoked, it is refused again');
  gov.setMode('creator-a', 'chat');
  r = await set(async () => true).run('run_command', { command: 'node test.js' });
  ok(r.blocked && ran === 3 && /Chat mode/.test(r.output), 'chat mode: tools are refused even with an approver');
  gov.stop('creator-a', 'test'); gov.setMode('creator-a', 'development');
  r = await set(async () => true).run('run_command', { command: 'node test.js' });
  ok(r.blocked && /emergency stop/.test(r.output) && ran === 3, 'the emergency stop still beats every mode');
  ok(gov.verify().ok, 'the audit chain is intact');

  // A15: cloud models off
  const providers = require(S + 'providers.js');
  providers.setExternalAllowed(() => gov.external());
  const s = { enabledModels: ['claude', 'gemini', 'local'] };
  ok(providers.enabledModels(s).join() === 'claude,gemini,local', 'cloud models on by default');
  ok((() => { try { gov.setExternal('model', true); return false; } catch { return true; } })(), 'a model cannot switch cloud models');
  gov.setExternal('creator-a', false);
  ok(providers.enabledModels(s).join() === 'local' && !providers.externalOn(), 'off: only the local model is switched on, whatever the settings say');
  ok(providers.enabledModels({ enabledModels: ['claude'] }).join() === 'local', 'off with only cloud models chosen: falls back to the local model');
  ok(new Governance({ dir: gdir }).external() === false, 'the switch survives a restart');
  gov.setExternal('creator-b', true);
  ok(providers.enabledModels(s).length === 3, 'back on');
  providers.setExternalAllowed(() => { throw new Error('governance down'); });
  ok(providers.enabledModels(s).join() === 'local', 'fails closed: if the check breaks, cloud models stay off');
  providers.setExternalAllowed(null);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
