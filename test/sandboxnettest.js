'use strict';
// A13: a sandboxed run has no network by default. Layer 1 is an AppContainer with no capabilities (raw sockets and
// DNS are refused by Windows); layer 2 is the dead-proxy environment. With network: true both are off.
// Short timeouts throughout; one probe script reports everything as JSON.
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { Sandbox, NO_NETWORK_ENV } = require('../src/sandbox');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
ok(NO_NETWORK_ENV.HTTPS_PROXY === 'http://127.0.0.1:9' && NO_NETWORK_ENV.HTTP_PROXY === NO_NETWORK_ENV.ALL_PROXY && NO_NETWORK_ENV.NODE_USE_ENV_PROXY === '1', 'layer 2: every proxy variable points at a closed loopback port');
const cs = fs.readFileSync(path.join(__dirname, '..', 'src', 'sandbox-run.cs'), 'utf8');
ok(/CreateAppContainerProfile/.test(cs) && /CapabilityCount = 0/.test(cs) && /PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES/.test(cs) && /EXTENDED_STARTUPINFO_PRESENT/.test(cs), 'layer 1: AppContainer with no capabilities via STARTUPINFOEX');
ok(/CREATE_SUSPENDED \| CREATE_NO_WINDOW \| CREATE_UNICODE_ENVIRONMENT \| EXTENDED_STARTUPINFO_PRESENT/.test(cs), 'the container process is created with CREATE_NO_WINDOW');
ok(/Environment\.Exit\(126\)/.test(cs) && /Sandbox refused/.test(fs.readFileSync(path.join(__dirname, '..', 'src', 'sandbox.js'), 'utf8')), 'no container: the run is refused, never run unblocked');

if (process.platform !== 'win32') { console.log('(Windows sandbox skipped)'); console.log(pass + ' passed, ' + fail + ' failed'); process.exit(fail ? 1 : 0); }

const PROBE = [
  "const net = require('net'), dns = require('dns'), fs = require('fs');",
  "const out = {}; const t = (ms) => new Promise((r) => setTimeout(r, ms));",
  "const tcp = (host, port) => new Promise((r) => { const s = net.connect({ host, port }); const k = setTimeout(() => { s.destroy(); r('timeout'); }, 4000); s.on('connect', () => { clearTimeout(k); s.destroy(); r('connected'); }); s.on('error', (e) => { clearTimeout(k); r('error ' + e.code); }); });",
  "(async () => {",
  "  try { fs.writeFileSync('w.txt', 'workspace-ok'); out.file = fs.readFileSync('w.txt', 'utf8') + '|' + fs.readFileSync('given.txt', 'utf8'); } catch (e) { out.file = 'error ' + e.code; }",
  "  out.tcp = await tcp('1.1.1.1', 443);",
  "  out.dns = await Promise.race([new Promise((r) => dns.lookup('one.one.one.one', (e, a) => r(e ? 'error ' + e.code : 'resolved ' + a))), t(5000).then(() => 'timeout')]);",
  "  out.loopback = await tcp('127.0.0.1', Number(process.argv[2]));",
  "  console.log('PROBE ' + JSON.stringify(out));",
  "})();",
].join('\n');
const parse = (r) => { const m = /PROBE (\{.*\})/.exec(r.output || ''); return m ? JSON.parse(m[1]) : null; };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbnet-'));
  const sb = new Sandbox({ dir });
  const server = net.createServer((s) => s.end()); await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = String(server.address().port);
  const files = { 'probe.js': PROBE, 'given.txt': 'given-ok' };

  const blocked = await sb.run({ files, command: [process.execPath, 'probe.js', port], env: { ELECTRON_RUN_AS_NODE: '1' }, timeoutSec: 60 });
  const b = parse(blocked);
  console.log('blocked probe:', JSON.stringify(b));
  ok(blocked.sandboxed && blocked.network === 'blocked' && !!b, 'the probe ran in the no-network sandbox (' + String(blocked.output).slice(0, 200) + ')');
  if (b) {
    ok(b.file === 'workspace-ok|given-ok', 'workspace files can be read and written (' + b.file + ')');
    ok(b.tcp !== 'connected', 'raw TCP to 1.1.1.1:443 from the sandbox fails (' + b.tcp + ')');
    ok(!/^resolved/.test(b.dns), 'DNS lookup from the sandbox fails (' + b.dns + ')');
    // Loopback: an AppContainer with no capabilities (no privateNetworkClientServer) cannot reach 127.0.0.1 either;
    // here the connect ends in ETIMEDOUT. Local servers on this PC are therefore out of reach unless network: true.
    ok(b.loopback !== 'connected', 'loopback is refused too (' + b.loopback + ')');
    console.log('loopback from the no-network sandbox: ' + b.loopback + ' (documented: loopback is blocked as well)');
  }

  const open = await sb.run({ files, command: [process.execPath, 'probe.js', port], env: { ELECTRON_RUN_AS_NODE: '1' }, network: true, timeoutSec: 60 });
  const o = parse(open);
  console.log('allowed probe:', JSON.stringify(o));
  ok(open.network === 'allowed' && !!o, 'the probe ran with network allowed (' + String(open.output).slice(0, 200) + ')');
  if (o) {
    ok(o.file === 'workspace-ok|given-ok', 'workspace still works with network allowed');
    ok(o.loopback === 'connected', 'network allowed: loopback connects (' + o.loopback + ')');
    if (/^resolved/.test(o.dns) || o.tcp === 'connected') {
      ok(o.tcp === 'connected', 'network allowed: raw TCP to 1.1.1.1:443 connects (' + o.tcp + ')');
      ok(/^resolved/.test(o.dns), 'network allowed: DNS resolves (' + o.dns + ')');
    } else console.log('(this computer seems offline: the network-allowed internet checks were skipped: ' + o.tcp + ', ' + o.dns + ')');
  }

  // Runtimes installed under the user's profile must still start in the container (read/execute is granted to them).
  const py = await sb.run({ command: ['python', '-c', 'print("py-ok")'], timeoutSec: 30 });
  if (/not recognized|not found/i.test(py.output) && !/py-ok/.test(py.output)) console.log('(python not installed: skipped)');
  else ok(py.sandboxed && /py-ok/.test(py.output), 'python runs in the no-network sandbox (' + py.exitCode + ' ' + String(py.output).slice(0, 160) + ')');
  const duet = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Duet', 'Duet.exe');
  const runtime = fs.existsSync(duet) ? duet : process.execPath;
  const node = await sb.run({ files: { 'n.js': 'console.log("node-ok")' }, command: [runtime, 'n.js'], env: { ELECTRON_RUN_AS_NODE: '1' }, timeoutSec: 30 });
  ok(node.sandboxed && /node-ok/.test(node.output), 'Node (via ' + path.basename(runtime) + ') runs in the no-network sandbox (' + node.exitCode + ' ' + String(node.output).slice(0, 160) + ')');
  if (runtime === duet) {
    const sys = await sb.run({ files: { 'n.js': 'console.log("node-ok")' }, command: [process.execPath, 'n.js'], timeoutSec: 30 });
    ok(sys.sandboxed && /node-ok/.test(sys.output), 'Node from its own install runs in the no-network sandbox (' + sys.exitCode + ')');
  }

  const curl = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe');
  if (fs.existsSync(curl)) {
    const c = await sb.run({ command: [curl, '-sS', '-m', '5', '-o', 'NUL', 'http://duet-sandbox-test.invalid/'], timeoutSec: 30 });
    ok(c.sandboxed && c.exitCode !== 0, 'curl from the sandbox fails (exit ' + c.exitCode + ')');
  }
  server.close();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* runs may be locked briefly */ }
  console.log(pass + ' passed, ' + fail + ' failed');
  process.exitCode = fail ? 1 : 0;
})();
