'use strict';
// The pseudo-terminal host (child side). Every node-pty / ConPTY terminal Duet opens (the Terminal panel, the Gemini
// CLI) lives in this separate process, so a native crash in ConPTY (heap corruption, 0xc0000374) ends this process
// and its terminals, not Duet. Started by src/ptyhost.js; talks over the Node IPC channel.
//   in : {op:'spawn', id, file, args, opts} | {op:'write', id, data} | {op:'resize', id, cols, rows} | {op:'kill', id}
//   out: {ev:'ready'} | {ev:'data', id, data} | {ev:'exit', id, exitCode, signal, error?}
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
let pty;
try { pty = require(process.env.DUET_PTY_MODULE || 'node-pty'); } catch (e) { pty = null; process.send?.({ ev: 'fatal', error: e.message }); }
const terms = new Map();
const send = (m) => { try { process.send(m); } catch { /* parent gone */ } };

process.on('message', (m) => {
  if (!m || typeof m !== 'object') return;
  const t = terms.get(m.id);
  switch (m.op) {
    case 'spawn': {
      if (!pty) { send({ ev: 'exit', id: m.id, exitCode: -1, error: 'node-pty could not be loaded' }); return; }
      let p;
      try { p = pty.spawn(m.file, m.args || [], m.opts || {}); } catch (e) { send({ ev: 'exit', id: m.id, exitCode: -1, error: e.message }); return; }
      terms.set(m.id, p);
      send({ ev: 'pid', id: m.id, pid: p.pid });
      p.onData((data) => send({ ev: 'data', id: m.id, data }));
      p.onExit(({ exitCode, signal }) => { terms.delete(m.id); send({ ev: 'exit', id: m.id, exitCode, signal }); });
      return;
    }
    case 'write': try { t?.write(m.data); } catch { /* exited */ } return;
    case 'resize': try { t?.resize(m.cols, m.rows); } catch { /* exited */ } return;
    case 'kill': try { t?.kill(); } catch { /* exited */ } return;
    default:
  }
});
// Duet closed (or crashed): end every terminal and this host with it.
process.on('disconnect', () => { for (const p of terms.values()) { try { p.kill(); } catch { /* gone */ } } process.exit(0); });
send({ ev: 'ready' });
