'use strict';
// Windows Firewall rule for outside access (Settings → Phone → "Allow access from outside my home").
// When outside access is turned on, Duet adds ONE inbound rule that allows TCP to its phone port, for Duet's own
// program only, named "Duet Matrix phone access (<port>)". It is removed when outside access is turned off.
// Adding or removing a firewall rule needs administrator rights. If the change fails, the caller shows instructions.
// netsh runs hidden, without a shell.
const path = require('path');

const ruleName = (port) => 'Duet Matrix phone access (' + Number(port) + ')';

function netsh(args, run) {
  if (run) return run(args);
  const { execFile } = require('child_process');
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netsh.exe');
  return new Promise((resolve) => {
    execFile(exe, args, { windowsHide: true, timeout: 15000, encoding: 'utf8' }, (e, out, err) => {
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : -1) : 0, out: String(out || '') + String(err || '') + (e && !out && !err ? ' ' + e.message : '') });
    });
  });
}

async function ruleExists(port, run) {
  const r = await netsh(['advfirewall', 'firewall', 'show', 'rule', 'name=' + ruleName(port)], run);
  return r.code === 0 && !/No rules match/i.test(r.out);
}

/** Adds the rule if it is not there. Resolves { ok, existed, note }. Never throws. */
async function addRule(port, program, run) {
  if (process.platform !== 'win32' && !run) return { ok: false, note: 'Firewall rules are only managed on Windows.' };
  try {
    if (await ruleExists(port, run)) return { ok: true, existed: true, note: '' };
    const args = ['advfirewall', 'firewall', 'add', 'rule', 'name=' + ruleName(port), 'dir=in', 'action=allow', 'protocol=TCP', 'localport=' + Number(port)];
    if (program) args.push('program=' + program);
    args.push('profile=any', 'description=Added by Duet Matrix while outside access for phones is on.');
    const r = await netsh(args, run);
    if (r.code === 0 && /Ok\./i.test(r.out)) return { ok: true, existed: false, note: '' };
    return { ok: false, note: 'Windows did not allow the change (administrator rights are needed). ' + r.out.trim().split(/\r?\n/).filter(Boolean).slice(-1).join('').slice(0, 160) };
  } catch (e) { return { ok: false, note: e.message }; }
}

/** Removes the rule if it exists. Resolves { ok, note }. Never throws. */
async function removeRule(port, run) {
  if (process.platform !== 'win32' && !run) return { ok: true, note: '' };
  try {
    if (!(await ruleExists(port, run))) return { ok: true, note: '' };
    const r = await netsh(['advfirewall', 'firewall', 'delete', 'rule', 'name=' + ruleName(port)], run);
    return r.code === 0 ? { ok: true, note: '' } : { ok: false, note: r.out.trim().slice(0, 200) };
  } catch (e) { return { ok: false, note: e.message }; }
}

module.exports = { addRule, removeRule, ruleExists, ruleName };
