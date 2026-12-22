/* The Linux workshop: on Windows, agents build, test and run their programs in a Linux of their own (WSL2), while the
   app, the chat and the model stay on Windows (.10x/adrs/003).

   It is closed: no Windows drives, no Windows programs, a user without root. A project folder is let in one at a time
   and keeps its name: D:\work\shop is /mnt/d/work/shop in there, so the file tools and the commands mean the same files.
   Governance, the Overseer and the audit log see a command before it comes here (tools.js). */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { DATA, ROOT, WORKSPACE, audit, knobs } from './core.js';

export const DISTRO = process.env.DUET_WORKSHOP || 'duet-workshop', USER = 'duet';
const isWin = process.platform === 'win32';
const env = () => ({ SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: process.env.TEMP, USERPROFILE: process.env.USERPROFILE, LOCALAPPDATA: process.env.LOCALAPPDATA, WSL_UTF8: '1' });

/* ------------------------------------------------------------------ is it there */
let state = { at: 0, there: false, why: '' };
export function workshop(fresh = false) {
  if (!isWin) return { there: false, why: 'this system is Linux itself' };
  if (!fresh && Date.now() - state.at < 60_000) return state;
  const r = spawnSync('wsl.exe', ['-l', '-q'], { env: env(), windowsHide: true, encoding: 'utf8', timeout: 8000 });
  const names = String(r.stdout || '').replace(/\0/g, '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  state = { at: Date.now(), there: names.includes(DISTRO), why: r.error ? 'WSL is not installed' : names.includes(DISTRO) ? '' : 'the workshop is not set up yet' };
  return state;
}
export const workshopOn = () => isWin && knobs.settings?.linux_workshop !== false && workshop().there;

/* ------------------------------------------------------------------ one name for a folder on both sides */
export const toLinux = (p) => { const m = /^([A-Za-z]):[\\/]*(.*)$/.exec(String(p)); return m ? `/mnt/${m[1].toLowerCase()}${m[2] ? `/${m[2].replace(/[\\/]+/g, '/').replace(/\/$/, '')}` : ''}` : String(p); };
export const toWindows = (p) => { const m = /^\/mnt\/([a-z])(?:\/(.*))?$/.exec(String(p)); return m ? `${m[1].toUpperCase()}:\\${(m[2] || '').replace(/\//g, '\\')}` : String(p); };
/* Windows paths inside a command, as the workshop knows them. Inside quotes a path may hold spaces, outside it ends there. */
export function linuxCommand(command) {
  const slash = (s) => s.replace(/\\\\/g, '\\');
  return String(command)
    .replace(/(["'])([A-Za-z]:[\\/][^"'\n]*)\1/g, (_, q, p) => `${q}${toLinux(slash(p))}${q}`)
    .replace(/(^|[\s=(:,])([A-Za-z]:[\\/][^\s"'`;|&<>()]*)/g, (_, b, p) => `${b}${toLinux(slash(p))}`);
}

/* What may never be let in: Duet's own folders, the system, whole drives and home folders. */
const low = (p) => path.resolve(p).toLowerCase().replace(/[\\/]+$/, '');
const inside = (p, d) => p === d || p.startsWith(`${d}\\`) || p.startsWith(`${d}/`);
export function mayEnter(folder) {
  let real; try { real = fs.realpathSync.native(folder); } catch { return 'that folder does not exist'; }
  for (const p of new Set([low(folder), low(real)])) {
    if (/^[a-z]:$/.test(p) || p.startsWith('\\\\')) return 'a whole drive or a network folder is not let in';
    const home = low(process.env.USERPROFILE || 'C:\\Users\\nobody'), work = low(WORKSPACE);
    if (inside(p, work)) continue;
    for (const d of [DATA, ROOT].map(low)) if (inside(p, d) || inside(d, p)) return 'Duet\'s own folders stay outside';
    for (const d of [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData].filter(Boolean).map(low)) if (inside(p, d) || inside(d, p)) return 'system folders stay outside';
    if (inside(home, p)) return 'a whole home folder is not let in';
    if (inside(p, home) && /^\\(?:\.|appdata(?:\\(?!local\\temp\\)|$))/.test(p.slice(home.length))) return 'hidden and program folders of the home folder stay outside';
  }
  return '';
}

/* WSL ends a Linux in which nothing runs, and the folders that were let in go with it: one sleeping program keeps it up
   while the app uses it. When it ends, every folder has to be let in again. */
let keeper = null;
const open = new Map();                                    // linux path -> promise
function keepUp() {
  if (keeper) return;
  keeper = spawn('wsl.exe', ['-d', DISTRO, '-u', USER, '--exec', '/bin/sleep', 'infinity'], { env: env(), windowsHide: true, stdio: 'ignore' });
  const gone = () => { keeper = null; open.clear(); };
  keeper.on('error', gone); keeper.on('exit', gone); keeper.unref();
}
export const closeWorkshop = () => { keeper?.kill(); };

const wsl = (args, { input, timeout = 60_000 } = {}) => new Promise((resolve) => {
  const p = spawn('wsl.exe', ['-d', DISTRO, ...args], { env: env(), windowsHide: true });
  let out = ''; const t = setTimeout(() => p.kill(), timeout);
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
  p.on('error', (e) => { clearTimeout(t); resolve({ code: -1, out: e.message }); });
  p.on('close', (code) => { clearTimeout(t); resolve({ code, out: out.trim() }); });
  p.stdin.on('error', () => {}); p.stdin.end(input || '');
});

/* Lets a project folder in (as root, from here; nobody inside can do it). Known folders cost nothing the second time. */
export function letIn(folder) {
  const win = path.resolve(folder), at = toLinux(win);
  for (const [k, v] of open) if (at === k || at.startsWith(`${k}/`)) return v;
  const no = mayEnter(win);
  keepUp();
  if (no) return Promise.resolve({ ok: false, why: no });
  const job = wsl(['-u', 'root', '--exec', '/bin/bash', '-c', 'set -e; IFS= read -r w; IFS= read -r l; mountpoint -q "$l" && exit 0; mkdir -p "$l"; mount -t drvfs "$w" "$l" -o metadata,uid=$(id -u duet),gid=$(id -g duet),umask=022,nosuid,nodev'], { input: `${win}\n${at}\n` })
    .then((r) => { if (r.code !== 0) { open.delete(at); return { ok: false, why: r.out.slice(-300) || 'mount failed' }; } audit('system', 'workshop folder', win); return { ok: true, at }; });
  open.set(at, job);
  return job;
}

/* ------------------------------------------------------------------ where a command belongs */
const CMDLET = /(?:^|[\s;|({&])(?:Get|Set|New|Remove|Start|Stop|Restart|Test|Select|Where|ForEach|Out|Write|Invoke|Import|Export|Add|Clear|Copy|Move|Rename|Measure|Sort|Convert|ConvertTo|ConvertFrom|Expand|Compress|Resolve|Join|Split|Register|Unregister|Enable|Disable|Install|Uninstall|Update|Find)-[A-Z][A-Za-z]+\b/;
const WINDOWS = /\$env:|\$PSVersion|\bcmd(?:\.exe)?\s+\/[ck]\b|\bpowershell(?:\.exe)?\b|\b[\w-]+\.(?:exe|bat|cmd|ps1|msi)\b|\b(?:winget|choco|schtasks|netsh|reg|sc|taskkill|tasklist|nvidia-smi|explorer|robocopy|xcopy|icacls)\b/i;
export function belongsTo(command, on = '') {
  if (/^win/i.test(on)) return 'windows';
  if (/^lin/i.test(on)) return 'linux';
  return CMDLET.test(command) || WINDOWS.test(command) ? 'windows' : 'linux';
}

/* Folders a command speaks of (their nearest existing one), so they can be let in before it runs. */
export function foldersOf(command, cwd) {
  const all = [cwd];
  for (const m of String(command).matchAll(/["']([A-Za-z]:[\\/][^"'\n]*)["']|(?:^|[\s=(:,])([A-Za-z]:[\\/][^\s"'`;|&<>()]*)/g)) all.push((m[1] || m[2]).replace(/\\\\/g, '\\'));
  const out = [];
  for (let p of all) {
    p = path.resolve(p);
    for (let i = 0; i < 40; i++) { try { if (fs.statSync(p).isDirectory()) break; } catch { /* go up */ } const up = path.dirname(p); if (up === p) break; p = up; }
    if (!out.some((d) => inside(low(p), low(d)))) out.push(p);
  }
  return out;
}

/* Runs a command in bash in the workshop. The command travels over stdin, so no quoting is lost on the way; everything
   it starts belongs to one process group, which ends with it (time limit, Stop). */
export async function runLinux(command, { cwd = WORKSPACE, timeoutMs = 120_000, signal, onData } = {}) {
  for (const d of foldersOf(command, cwd)) {
    const r = await letIn(d);
    if (!r.ok) return { code: 126, out: `The Linux workshop does not get ${d}: ${r.why}. Work in a project folder, or run this on Windows (on: "windows").` };
  }
  if (signal?.aborted) return { code: 130, out: '[stopped]' };
  const id = randomBytes(6).toString('hex'), script = linuxCommand(command);
  const boot = 'c=$(cat); exec </dev/null; cd "$1" || exit 1; export PATH="$HOME/bin:$HOME/.local/bin:$HOME/node/bin:$HOME/.cargo/bin:$HOME/venv/bin:/usr/local/bin:/usr/bin:/bin" HOME LANG=C.UTF-8 TERM=dumb PIP_DISABLE_PIP_VERSION_CHECK=1 GIT_PAGER=cat PAGER=cat; echo $$ > "/tmp/duet-$2"; eval "$c"';
  return new Promise((resolve) => {
    const p = spawn('wsl.exe', ['-d', DISTRO, '-u', USER, '--exec', '/usr/bin/setsid', '--wait', '/bin/bash', '-c', boot, 'workshop', toLinux(cwd), id], { env: env(), windowsHide: true });
    let out = '', done = false, late = null;
    const add = (d) => { const s = d.toString(); out += s; onData?.(s); if (out.length > 400_000) out = out.slice(-200_000); };
    p.stdout.on('data', add); p.stderr.on('data', add);
    const end = () => { wsl(['-u', USER, '--exec', '/bin/bash', '-c', `g=$(cat /tmp/duet-${id} 2>/dev/null) && { kill -TERM -- -$g; sleep 1; kill -KILL -- -$g; }; rm -f /tmp/duet-${id}`], { timeout: 8000 }); };
    const finish = (code) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(late); signal?.removeEventListener('abort', stop); wsl(['-u', USER, '--exec', '/bin/rm', '-f', `/tmp/duet-${id}`], { timeout: 8000 }); resolve({ code, out }); };
    const timer = setTimeout(() => { add(`\n[stopped after ${Math.round(timeoutMs / 1000)}s]`); end(); late = setTimeout(() => { p.kill(); finish(124); }, 5000); }, timeoutMs);
    const stop = () => { add('\n[stopped]'); end(); late = setTimeout(() => { p.kill(); finish(130); }, 3000); };
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
    p.on('error', (e) => { add(`could not start the workshop: ${e.message}`); finish(-1); });
    // a program left in the background keeps the pipes open: the command itself is over, so is the wait
    p.on('exit', (code) => { late = setTimeout(() => { add('\n[a background program still runs in the workshop]'); finish(code ?? -1); }, 1500); });
    p.on('close', (code) => finish(code ?? -1));
    p.stdin.on('error', () => {}); p.stdin.end(script);
  });
}
