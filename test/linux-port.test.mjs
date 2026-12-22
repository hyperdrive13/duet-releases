// The platform layer (server/platform.js), the Linux branches of the server and the Linux files:
// `node test/linux-port.test.mjs`. Runs on Windows and Linux; no model, no network, no real firewall or admin call.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-linux-'));
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => { if (cond) { pass++; console.log('ok  ', name); } else { fail++; console.log('FAIL', name, extra); } };
const same = (name, a, b) => ok(name, JSON.stringify(a) === JSON.stringify(b), JSON.stringify(a));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Child mode: the server modules with process.platform set to linux (the Linux rules, checked on any system). */
if (process.argv[2] === 'as-linux') {
  Object.defineProperty(process, 'platform', { value: 'linux' });
  const G = await import('../server/governance.js');
  const O = await import('../server/overseer.js');
  const H = await import('../server/hardware.js');
  const nic = { name: 'enp5s0', status: 'Up', linkBps: 25e9, mtu: 1500 };
  const opts = H.options({ power: 'schedutil', nics: [nic], gpus: [{ index: 0, powerLimitW: 300, powerMaxW: 350 }] });
  const cmd = (id) => { const o = opts.find((x) => x.id === id); const c = H.commandFor(o); return [o.title, c.cmd, c.revert(o.current)]; };
  let refused = false;
  try { H.commandFor({ id: 'nic_mtu', scope: 'x; reboot', target: '9000' }); } catch { refused = true; }
  console.log('RESULT ' + JSON.stringify({
    risk: Object.fromEntries(['sudo apt install jq', 'dd if=/dev/zero of=/dev/sda', 'cat x > /dev/nvme0n1', 'find . -name "*.o" -delete', 'pacman -S jq', 'systemctl reboot', 'ls -la', 'grep -r sudoku .', 'cat /proc/meminfo'].map((c) => [c, G.riskOf(c)])),
    tee: Boolean(O.overseerGate('a', 'run_command', { command: 'echo x | tee server/overseer.js' })), read: O.overseerGate('a', 'run_command', { command: 'cat server/overseer.js' }),
    ids: opts.map((o) => o.id), mtu: cmd('nic_mtu'), governor: cmd('cpu_governor'), power: cmd('gpu_power'), refused
  }));
  process.exit(0);
}

const P = await import('../server/platform.js');

// data folder
same('XDG_DATA_HOME, its default, and a relative value ignored', [P.xdgRoot({ XDG_DATA_HOME: '/data', HOME: '/home/u' }), P.xdgRoot({ HOME: '/home/u' }), P.xdgRoot({ XDG_DATA_HOME: 'x', HOME: '/home/u' })],
  ['/data/duet-matrix', '/home/u/.local/share/duet-matrix', '/home/u/.local/share/duet-matrix']);
same('Linux: XDG folder', P.dataDir(tmp, { HOME: '/home/u' }, 'linux'), '/home/u/.local/share/duet-matrix/data');
same('Windows: <app>/data', P.dataDir(tmp, {}, 'win32'), path.join(tmp, 'data'));
same('DUET_DATA wins', P.dataDir(tmp, { DUET_DATA: tmp, HOME: '/home/u' }, 'linux'), tmp);
fs.mkdirSync(path.join(tmp, 'data'));
same('Linux: an existing <app>/data stays in use', P.dataDir(tmp, { HOME: '/home/u' }, 'linux'), path.join(tmp, 'data'));

// process tree
const stat = (pid, name, ppid, start) => `${pid} (${name}) S ${ppid} ${Array(17).fill(0).join(' ')} ${start} 0 0`;
same('a process name with spaces and brackets', P.parseStat(stat(7, 'a) b (c', 3, 99)), { ppid: 3, start: '99' });
const proc = path.join(tmp, 'proc');
for (const [pid, name, ppid] of [[10, 'node', 1], [11, 'sh', 10], [12, 'x) y', 11], [13, 'other', 1], [14, 'kid', 10]]) { fs.mkdirSync(path.join(proc, String(pid)), { recursive: true }); fs.writeFileSync(path.join(proc, String(pid), 'stat'), stat(pid, name, ppid, pid * 5)); }
same('a process and everything below it, parents first', P.processTree(10, proc), [{ pid: 10, start: '50' }, { pid: 11, start: '55' }, { pid: 14, start: '70' }, { pid: 12, start: '60' }]);

// ending a real process with its child (the child ignores SIGTERM: Linux has to follow up with SIGKILL)
const alive = (pid) => { try { process.kill(pid, 0); return process.platform !== 'linux' || !/\) Z /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return false; } };
const kid = "process.on('SIGTERM',()=>{}); console.log(process.pid); setInterval(()=>{},1000)";
const p = spawn(process.execPath, ['-e', `const c=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(kid)}],{stdio:'inherit'}); setInterval(()=>{},1000)`], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
const kidPid = Number(await new Promise((r) => p.stdout.once('data', (d) => r(String(d)))));
P.killTree(p, 300);
for (let i = 0; i < 60 && (alive(p.pid) || alive(kidPid)); i++) await sleep(100);
ok('killTree ends the process and its child', kidPid > 0 && !alive(p.pid) && !alive(kidPid));
P.killTree(null); P.killTree(p);
ok('killTree on nothing or on an ended process is harmless', true);
ok('a program that does not exist is an error, not a crash', (await P.run('duet-no-such-program', [])).code === -1);

// firewall and admin, against recorded calls
const conf = path.join(tmp, 'ufw.conf');
const rec = (codes = {}) => { const calls = []; const sh = async (c, a) => { calls.push([c, ...a].join(' ')); return { code: codes[c] ?? 0, out: '' }; }; return { calls, sh }; };
fs.writeFileSync(conf, '# x\nENABLED=yes\n');
let r = rec();
await P.linuxFirewall(true, 4174, { sh: r.sh, has: () => true, ufwConf: conf });
await P.linuxFirewall(false, 4174, { sh: r.sh, has: () => true, ufwConf: conf });
same('ufw on: one rule, and the same rule out again', r.calls, ['sudo -n ufw allow 4174/tcp comment Duet Matrix bridge', 'sudo -n ufw delete allow 4174/tcp']);
r = rec({ sudo: 1 });
ok('no passwordless sudo: the owner gets the command', /run: sudo ufw allow 4174\/tcp comment "Duet Matrix bridge"$/.test((await P.linuxFirewall(true, 4174, { sh: r.sh, has: () => true, ufwConf: conf })).why));
fs.writeFileSync(conf, 'ENABLED=no\n');
r = rec();
await P.linuxFirewall(true, 4174, { sh: r.sh, has: () => true, ufwConf: conf });
same('ufw off, firewalld on', r.calls, ['firewall-cmd --state', 'sudo -n firewall-cmd --add-port=4174/tcp', 'sudo -n firewall-cmd --permanent --add-port=4174/tcp']);
r = rec();
ok('no firewall: nothing to open', (await P.linuxFirewall(true, 4174, { sh: r.sh, has: () => false, ufwConf: conf })).ok && !r.calls.length);
r = rec();
const no = await P.linuxAdmin("echo 'a'", 5, { sh: r.sh, has: () => true, env: {} });
ok('admin without a desktop: never run, the command is shown', !no.ran && !r.calls.length && no.text.includes(`sudo sh -c 'echo '\\''a'\\'''`), no.text);
r = rec({ pkexec: 126 });
ok('admin declined in the prompt', /declined/.test((await P.linuxAdmin('id', 5, { sh: r.sh, has: () => true, env: { DISPLAY: ':0' } })).text));
r = rec();
ok('admin approved', (await P.linuxAdmin('id', 5, { sh: r.sh, has: () => true, env: { WAYLAND_DISPLAY: 'w' } })).ran && /^pkexec .*\/bin\/sh -c id$/.test(r.calls[0]));

// the Linux rules of the guard and hardware modules
const c = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'as-linux'], { encoding: 'utf8', env: { ...process.env, DUET_DATA: path.join(tmp, 'linux') } });
const L = JSON.parse(c.stdout.split('\n').find((l) => l.startsWith('RESULT '))?.slice(7) || '{}');
same('commands that wait for the owner on Linux', L.risk, { 'sudo apt install jq': 'admin', 'dd if=/dev/zero of=/dev/sda': 'flash', 'cat x > /dev/nvme0n1': 'flash', 'find . -name "*.o" -delete': 'recursive delete', 'pacman -S jq': 'install', 'systemctl reboot': 'reset', 'ls -la': null, 'grep -r sudoku .': null, 'cat /proc/meminfo': null });
ok('the Overseer sees Linux ways to change its files, reading stays allowed', L.tee === true && L.read === null, c.stderr);
same('hardware options and their commands', [L.ids, L.mtu, L.power, L.refused], [['cpu_governor', 'nic_mtu', 'gpu_power'], ['Jumbo MTU 9000 on enp5s0', 'ip link set dev enp5s0 mtu 9000', 'ip link set dev enp5s0 mtu 1500'], [L.power?.[0], 'nvidia-smi -i 0 -pl 350', 'nvidia-smi -i 0 -pl 300'], true]);
ok('CPU governor on and back', /echo performance > "\$g"/.test(L.governor?.[1]) && /echo schedutil > "\$g"/.test(L.governor?.[2]));

// Linux file names are case sensitive: every relative import must match the file exactly
const bad = [], files = [];
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) { if (e.name !== 'vendor') walk(path.join(d, e.name)); } else if (/\.(m?js|cjs)$/.test(e.name)) files.push(path.join(d, e.name)); } };
for (const d of ['server', 'public']) walk(path.join(ROOT, d));
const exact = (f) => { let d = path.dirname(f), n = path.basename(f); for (;;) { if (!fs.existsSync(d) || !fs.readdirSync(d).includes(n)) return false; if (d.length <= ROOT.length) return true; n = path.basename(d); d = path.dirname(d); } };
for (const f of files) for (const m of fs.readFileSync(f, 'utf8').matchAll(/(?:from\s+|import\s*\(?\s*)['"](\.{1,2}\/[^'"?]+)/g)) if (!exact(path.resolve(path.dirname(f), m[1]))) bad.push(`${path.relative(ROOT, f)} -> ${m[1]}`);
same(`imports match file names exactly (${files.length} files)`, bad, []);

// the script and the unit
const sh = fs.readFileSync(path.join(ROOT, 'scripts', 'linux.sh'), 'utf8'), unit = fs.readFileSync(path.join(ROOT, 'scripts', 'duet-matrix.service.in'), 'utf8');
ok('shell files and the unit have LF line ends', ![sh, unit, ...['linux-node.sh', 'install-forge.sh', '../start.sh'].map((f) => fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8'))].some((t) => t.includes('\r')));
const marks = [...new Set(unit.split('\n').filter((l) => !l.startsWith('#')).join('\n').match(/@[A-Z]+@/g))];
ok('linux.sh fills in every mark of the unit', marks.length === 4 && marks.every((m) => sh.includes(`s|${m}|`)), marks.join());

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
