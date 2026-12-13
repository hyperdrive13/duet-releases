'use strict';
// Pseudo-terminals out of process (parent side). Same shape as node-pty's spawn for what Duet uses:
//   const t = ptyhost.spawn(file, args, { name, cols, rows, cwd, env });
//   t.onData(fn) · t.onExit(fn({exitCode, signal})) · t.write(s) · t.resize(c, r) · t.kill() · t.pid (after start)
// All terminals share one host process (src/ptyhost-child.js). If it dies, every open terminal reports an exit
// (exitCode -1, crashed) and the next spawn starts a fresh host: a ConPTY crash costs the terminals, never Duet.
// If the host cannot be started at all (Windows refuses to start Duet.exe again, for example), terminals run
// inside Duet as they did before, behind the same handle.
const path = require('path');
const { fork } = require('child_process');

let host = null;
let seq = 0;
const terms = new Map(); // id -> handle
let onCrash = () => {};
let inProcess = false;
let startHostImpl = null; // tests: a host that fails to start

const say = (t, text) => { for (const f of t.dataFns) { try { f(text); } catch { /* listener */ } } };

function startHost() {
  if (!startHostImpl) return startRealHost();
  const c = startHostImpl();
  wire(c);
  return c;
}

function startRealHost() {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  const child = fork(path.join(__dirname, 'ptyhost-child.js'), [], { env, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
  wire(child);
  return child;
}

function wire(child) {
  let errTail = '';
  child.stderr?.on('data', (d) => { errTail = (errTail + d).slice(-2000); });
  child.on('message', (m) => {
    if (m?.ev === 'ready') { child.ready = true; return; }
    if (m?.ev === 'fatal') { errTail += ` ${m.error}`; return; }
    const t = m && terms.get(m.id);
    if (!t) return;
    if (m.ev === 'pid') t.pid = m.pid;
    else if (m.ev === 'data') say(t, m.data);
    else if (m.ev === 'exit') {
      if (m.error) say(t, `\r\n${m.error}\r\n`);
      end(t, { exitCode: m.exitCode, signal: m.signal });
    }
  });
  child.on('exit', (code, signal) => {
    if (!child.ready) { fallBack(child, `the terminal host ended before it was ready (code ${code}) ${errTail}`); return; }
    if (host === child) host = null;
    const open = [...terms.values()].filter((t) => t.host === child);
    if (open.length || (code !== 0 && code !== null)) { try { onCrash({ code, signal, terminals: open.length, stderr: errTail }); } catch { /* listener */ } }
    for (const t of open) end(t, { exitCode: -1, signal: signal || undefined, crashed: true });
  });
  child.on('error', (e) => { if (!child.ready) fallBack(child, e.message); });
}

/** The host could not start: its terminals (and every later one) run inside this process. */
function fallBack(child, why) {
  if (host === child) host = null;
  if (!inProcess) console.error(`terminals run inside Duet: ${why}`);
  inProcess = true;
  for (const t of [...terms.values()]) if (t.host === child && !t.done && !t.local) startLocal(t);
}

function startLocal(t) {
  let p;
  // node-pty's ConPTY kill forks a helper (conpty_console_list_agent) without windowsHide. When the parent is a
  // console program (node.exe, e.g. Duet run from a terminal or tests) that helper would flash a console window,
  // so every fork from this process is hidden. Duet's own terminals are ConPTY pseudo-consoles and show no window.
  if (process.platform === 'win32') {
    const cp = require('child_process');
    if (!cp.fork.duetHidden) {
      const origFork = cp.fork;
      const hiddenFork = function fork(mod, args, opts) {
        if (Array.isArray(args)) return origFork.call(this, mod, args, { ...(opts || {}), windowsHide: true });
        return origFork.call(this, mod, { ...(args || {}), windowsHide: true });
      };
      hiddenFork.duetHidden = true;
      cp.fork = hiddenFork;
    }
  }
  try { p = require('node-pty').spawn(t.file, t.args, t.opts); } catch (e) {
    setImmediate(() => { say(t, `\r\n${e.message}\r\n`); end(t, { exitCode: -1 }); });
    return;
  }
  t.host = null; t.local = p; t.pid = p.pid;
  p.onData((d) => say(t, d));
  p.onExit(({ exitCode, signal }) => end(t, { exitCode, signal }));
}

function end(t, info) {
  if (t.done) return;
  t.done = true;
  terms.delete(t.id);
  for (const f of t.exitFns) { try { f(info); } catch (e) { console.error('pty exit listener', e.message); } }
}

function post(t, m) {
  if (t.done) return;
  if (t.local) {
    try {
      if (m.op === 'write') t.local.write(m.data);
      else if (m.op === 'resize') t.local.resize(m.cols, m.rows);
      else if (m.op === 'kill') t.local.kill();
    } catch { /* exited */ }
    return;
  }
  if (!t.host?.connected) return;
  try { t.host.send({ ...m, id: t.id }); } catch { /* host gone: its exit ends the terminal */ }
}

function spawn(file, args = [], opts = {}) {
  // env must be plain strings to cross the channel.
  const env = Object.fromEntries(Object.entries(opts.env || process.env).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)]));
  const t = { id: `t${++seq}`, pid: null, host: null, local: null, dataFns: [], exitFns: [], done: false, file, args, opts: { ...opts, env } };
  t.onData = (f) => { t.dataFns.push(f); return { dispose: () => { t.dataFns = t.dataFns.filter((x) => x !== f); } }; };
  t.onExit = (f) => { t.exitFns.push(f); return { dispose: () => { t.exitFns = t.exitFns.filter((x) => x !== f); } }; };
  t.write = (data) => post(t, { op: 'write', data });
  t.resize = (cols, rows) => post(t, { op: 'resize', cols, rows });
  t.kill = () => post(t, { op: 'kill' });
  terms.set(t.id, t);
  if (inProcess) { startLocal(t); return t; }
  if (!host || !host.connected || host.exitCode != null) {
    try { host = startHost(); } catch (e) { inProcess = true; console.error(`terminals run inside Duet: ${e.message}`); startLocal(t); return t; }
  }
  t.host = host;
  try { host.send({ op: 'spawn', id: t.id, file, args, opts: t.opts }); } catch { /* not connected yet or gone: exit/error handle it */ }
  return t;
}

/** Ends the host (Duet quitting): every terminal with it. */
function shutdown() {
  for (const t of terms.values()) if (t.local) { try { t.local.kill(); } catch { /* gone */ } }
  const h = host; host = null;
  if (!h) return;
  // Disconnecting lets the host end its terminals itself; it is killed if it hasn't gone a moment later.
  try { h.disconnect(); } catch { /* gone */ }
  setTimeout(() => { try { if (h.exitCode == null) h.kill(); } catch { /* gone */ } }, 1500).unref?.();
}
function status() { return { running: !!host?.connected, pid: host?.pid || null, terminals: terms.size, inProcess }; }

module.exports = {
  spawn, shutdown, status,
  set onCrash(f) { onCrash = typeof f === 'function' ? f : () => {}; },
  /** Tests only: replace how the host starts, and forget the in-process fallback. */
  _testHost(f) { startHostImpl = f; inProcess = false; },
};
