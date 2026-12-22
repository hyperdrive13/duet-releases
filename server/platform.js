/* What differs between Windows and Linux for the server: where data lives, ending a process with its children,
   firewall rules, and running one command with admin rights. The Windows calls are the ones the server always used. */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const isWin = process.platform === 'win32';

/* Linux: $XDG_DATA_HOME/duet-matrix, else ~/.local/share/duet-matrix (the spec says to ignore a relative value). */
export function xdgRoot(env = process.env) {
  const base = String(env.XDG_DATA_HOME || '').startsWith('/') ? env.XDG_DATA_HOME : path.posix.join(env.HOME || '/tmp', '.local', 'share');
  return path.posix.join(base, 'duet-matrix');
}

/* DUET_DATA wins everywhere. Without it: <app>/data, except on Linux when that folder does not exist yet. */
export function dataDir(root, env = process.env, platform = process.platform) {
  if (env.DUET_DATA) return path.resolve(env.DUET_DATA);
  const local = path.join(root, 'data');
  return platform === 'linux' && !fs.existsSync(local) ? path.posix.join(xdgRoot(env), 'data') : local;
}

/* Runs a program; never throws: { code, out }, code -1 when it cannot start. */
export const run = (cmd, args, opts = {}) => new Promise((resolve) => {
  const p = spawn(cmd, args, { windowsHide: true, ...opts });
  let out = '';
  p.stdout?.on('data', (d) => { out += d; });
  p.stderr?.on('data', (d) => { out += d; });
  p.on('error', (e) => resolve({ code: -1, out: e.message }));
  p.on('close', (code) => resolve({ code, out: out.trim() }));
});

/* /proc/<pid>/stat -> { ppid, start }. The name in brackets may itself hold spaces and brackets. */
export function parseStat(text) {
  const v = text.slice(text.lastIndexOf(')') + 2).split(' ');
  return { ppid: Number(v[1]), start: v[19] };
}
const statOf = (pid, proc = '/proc') => { try { return parseStat(fs.readFileSync(`${proc}/${pid}/stat`, 'utf8')); } catch { return null; } };

/* A process and everything below it, parents first: [{ pid, start }]. */
export function processTree(pid, proc = '/proc') {
  const kids = new Map(), start = new Map();
  let names = [];
  try { names = fs.readdirSync(proc).filter((n) => /^\d+$/.test(n)); } catch { /* no /proc: only the process itself */ }
  for (const n of names) {
    const s = statOf(n, proc);
    if (!s) continue;
    start.set(Number(n), s.start);
    kids.set(s.ppid, [...(kids.get(s.ppid) || []), Number(n)]);
  }
  const out = [], seen = new Set(), todo = [Number(pid)];
  while (todo.length) {
    const p = todo.shift();
    if (seen.has(p)) continue;
    seen.add(p);
    out.push({ pid: p, start: start.get(p) });
    todo.push(...(kids.get(p) || []));
  }
  return out;
}

/* Ends a child process and its children. Linux: SIGTERM to the whole tree, SIGKILL after `grace` ms to what is left
   (the start time is compared first: a process id may have been reused by then). */
export function killTree(child, grace = 4000) {
  if (!child?.pid) return;
  if (isWin) {
    try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {}); } catch { /* gone */ }
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
  const tree = processTree(child.pid);
  for (const p of tree) { try { process.kill(p.pid, 'SIGTERM'); } catch { /* gone */ } }
  setTimeout(() => {
    for (const p of tree) if (p.start && statOf(p.pid)?.start === p.start) { try { process.kill(p.pid, 'SIGKILL'); } catch { /* gone */ } }
  }, grace).unref();
}

const onPath = (name, env = process.env) => [...String(env.PATH || '').split(path.delimiter), '/usr/sbin', '/sbin'].some((d) => d && fs.existsSync(path.join(d, name)));

/* Linux: lets a TCP port in (or closes it again) in ufw or firewalld, whichever is on. sudo -n never asks for a
   password: without passwordless sudo the owner gets the command to run. */
export async function linuxFirewall(open, port, { sh = run, has = onPath, ufwConf = '/etc/ufw/ufw.conf' } = {}) {
  const p = `${Number(port)}/tcp`;
  let ufw = false;
  try { ufw = has('ufw') && /^\s*ENABLED\s*=\s*yes/im.test(fs.readFileSync(ufwConf, 'utf8')); } catch { /* not configured */ }
  let cmds = [];
  if (ufw) cmds = [open ? ['ufw', 'allow', p, 'comment', 'Duet Matrix bridge'] : ['ufw', 'delete', 'allow', p]];
  else if (has('firewall-cmd') && (await sh('firewall-cmd', ['--state'])).code === 0) {
    const flag = `--${open ? 'add' : 'remove'}-port=${p}`;
    cmds = [['firewall-cmd', flag], ['firewall-cmd', '--permanent', flag]];
  }
  const line = cmds.map((c) => 'sudo ' + c.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')).join(' && ');
  for (const c of cmds) if ((await sh('sudo', ['-n', ...c])).code !== 0) return { ok: false, why: `the firewall needs admin rights · run: ${line}` };
  return { ok: true, why: '' };
}

/* Linux: one command as root through the desktop's own password window (polkit), the counterpart of the Windows admin
   prompt: nothing runs unless the owner approves it there. Without a desktop session it is not run at all. */
export async function linuxAdmin(command, timeoutS = 300, { sh = run, has = onPath, env = process.env } = {}) {
  const cmd = String(command);
  if (!has('pkexec') || !(env.DISPLAY || env.WAYLAND_DISPLAY)) {
    return { ran: false, code: -1, text: `not run: no desktop session to ask the owner in. The owner can run it: sudo sh -c '${cmd.replace(/'/g, `'\\''`)}'` };
  }
  const r = await sh('pkexec', ['--disable-internal-agent', '/bin/sh', '-c', cmd], { timeout: timeoutS * 1000 });
  if (r.code === 126 || (r.code === 127 && /not authorized|authenticat/i.test(r.out))) return { ran: false, code: r.code, text: 'the owner declined the admin prompt' };
  return { ran: true, code: r.code, text: `exit ${r.code}\n${(r.out || '(no output)').slice(0, 12000)}` };
}
