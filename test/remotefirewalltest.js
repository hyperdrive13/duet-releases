'use strict';
// Windows Firewall rule for outside access (src/firewall.js, src/remote.js), with a mocked netsh.
// Run: node test/remotefirewalltest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs');
const os = require('os');
const path = require('path');
const fw = require(S + 'firewall.js');
const { Remote } = require(S + 'remote.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

function fakeNetsh({ deny = false } = {}) {
  const rules = new Set(); const log = [];
  const run = async (args) => {
    log.push(args.join(' '));
    const name = (args.find((a) => a.startsWith('name=')) || '').slice(5);
    if (args[2] === 'show') return rules.has(name) ? { code: 0, out: 'Rule Name: ' + name } : { code: 1, out: 'No rules match the specified criteria.' };
    if (deny) return { code: 1, out: 'The requested operation requires elevation.' };
    if (args[2] === 'add') { rules.add(name); return { code: 0, out: 'Ok.' }; }
    if (args[2] === 'delete') { rules.delete(name); return { code: 0, out: 'Deleted 1 rule(s).\r\nOk.' }; }
    return { code: 1, out: 'unexpected' };
  };
  return { run, rules, log };
}

const api = { name: 'TESTPC', version: '9', status: async () => ({}), chats: async () => [], chat: async () => null, ask: async () => ({}), stop: async () => 0 };
const noTs = async () => ({ code: -1, out: '', err: 'Tailscale is not installed' });
const noMap = { isPrivate: () => false, mapPort: async () => ({ ok: false, localIp: '192.168.1.20', note: 'no mapping' }), unmapPort: async () => {} };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // ---- firewall.js directly ----
  const f = fakeNetsh();
  let r = await fw.addRule(8766, 'C:\\Program Files\\Duet Matrix\\Duet Matrix.exe', f.run);
  ok(r.ok && !r.existed && f.rules.has('Duet Matrix phone access (8766)'), 'adds the named inbound rule');
  const add = f.log.find((l) => l.includes(' add rule '));
  ok(/dir=in/.test(add) && /protocol=TCP/.test(add) && /localport=8766/.test(add) && /program=C:\\Program Files\\Duet Matrix\\Duet Matrix.exe/.test(add) && /action=allow/.test(add), 'the rule is inbound, TCP, only this port, only Duet\'s program');
  const n = f.log.length;
  r = await fw.addRule(8766, 'x', f.run);
  ok(r.ok && r.existed && !f.log.slice(n).some((l) => l.includes(' add rule ')), 'an existing rule is not added twice');
  r = await fw.removeRule(8766, f.run);
  ok(r.ok && f.rules.size === 0, 'removes the rule');
  r = await fw.removeRule(8766, f.run);
  ok(r.ok, 'removing a rule that is not there succeeds');
  const d = fakeNetsh({ deny: true });
  r = await fw.addRule(8766, 'x', d.run);
  ok(!r.ok && /administrator/i.test(r.note), 'without administrator rights the failure is reported clearly');

  // ---- Remote wiring ----
  const f2 = fakeNetsh();
  const calls = [];
  const firewall = { ruleName: fw.ruleName, addRule: (p, prog) => { calls.push('add ' + p + ' ' + prog); return fw.addRule(p, prog, f2.run); }, removeRule: (p) => { calls.push('remove ' + p); return fw.removeRule(p, f2.run); } };
  const rem = new Remote({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'duet-fw-')), port: 0, api, discovery: false, tailscaleRun: noTs, mapper: noMap, firewall, firewallProgram: 'duet.exe' });
  await rem.start();
  await wait(40);
  ok(calls.length === 0 && !rem.info().outside.enabled, 'nothing is added to the firewall while outside access is off');
  rem.setOutside(true, '');
  await wait(80);
  const port = rem.info().port;
  ok(calls.some((c) => c === 'add ' + port + ' duet.exe') && f2.rules.has(fw.ruleName(port)), 'turning outside access on adds the rule for Duet\'s phone port and program');
  ok(rem.info().outside.firewall.ok, 'settings report the firewall rule is in place');
  rem.setOutside(false);
  await wait(80);
  ok(f2.rules.size === 0 && !rem.info().outside.enabled, 'turning outside access off removes the rule');

  rem.setOutside(true, '');
  await wait(80);
  ok(f2.rules.size === 1, 'rule added again');
  await rem.stop();
  ok(f2.rules.size === 0, 'stopping remote control (Duet quitting) removes the rule');

  // denied
  const f3 = fakeNetsh({ deny: true });
  const firewall3 = { ruleName: fw.ruleName, addRule: (p, prog) => fw.addRule(p, prog, f3.run), removeRule: (p) => fw.removeRule(p, f3.run) };
  const rem3 = new Remote({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'duet-fw3-')), port: 0, api, discovery: false, tailscaleRun: noTs, mapper: noMap, firewall: firewall3, outside: true });
  await rem3.start();
  await wait(80);
  const fi = rem3.info().outside.firewall;
  ok(!fi.ok && /administrator/i.test(fi.note) && /netsh advfirewall firewall add rule/.test(fi.manual) && fi.manual.includes('localport=' + rem3.info().port), 'when the rule cannot be added, settings show the reason and manual instructions');
  await rem3.stop();

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
