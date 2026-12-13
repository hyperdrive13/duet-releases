'use strict';
// A13: a sandboxed run has no network by default. Proves an outbound request from inside the sandbox fails,
// that the failure comes from the block (allowing the network changes the error), and that loopback still works.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Sandbox, NO_NETWORK_ENV } = require('../src/sandbox');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
ok(NO_NETWORK_ENV.HTTPS_PROXY === 'http://127.0.0.1:9' && NO_NETWORK_ENV.HTTP_PROXY === NO_NETWORK_ENV.ALL_PROXY && NO_NETWORK_ENV.NODE_USE_ENV_PROXY === '1', 'no-network env points every proxy at a closed loopback port');
ok(/127\.0\.0\.1/.test(NO_NETWORK_ENV.NO_PROXY), 'loopback is exempt');

if (process.platform !== 'win32') { console.log('(Windows sandbox skipped)'); console.log(pass + ' passed, ' + fail + ' failed'); process.exit(fail ? 1 : 0); }

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sbnet-'));
  const sb = new Sandbox({ dir });
  const curl = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe');
  // .invalid never resolves, so nothing leaves the computer even when the network is allowed.
  const target = 'http://duet-sandbox-test.invalid/';
  if (fs.existsSync(curl)) {
    const blocked = await sb.run({ command: [curl, '-sS', '-m', '8', '-o', 'NUL', target], timeoutSec: 30 });
    ok(blocked.sandboxed, 'curl ran in the sandbox (' + String(blocked.output).slice(0, 120) + ')');
    ok(blocked.exitCode === 7 || blocked.exitCode === 5, 'curl from the sandbox fails to connect (exit ' + blocked.exitCode + ': ' + String(blocked.output).slice(0, 120) + ')');
    const open = await sb.run({ command: [curl, '-sS', '-m', '8', '-o', 'NUL', target], network: true, timeoutSec: 30 });
    ok(open.exitCode === 6, 'with network allowed the same request gets as far as DNS (exit ' + open.exitCode + ')');
  } else console.log('(curl.exe not found: curl checks skipped)');

  const script = "fetch(process.argv[2]).then(r => r.text()).then(t => console.log('REACHED ' + t), e => console.log('BLOCKED ' + ((e.cause && e.cause.code) || e.message)));";
  const node = await sb.run({ files: { 'f.js': script }, command: [process.execPath, 'f.js', target], env: { ELECTRON_RUN_AS_NODE: '1' }, timeoutSec: 60 });
  ok(/BLOCKED ECONNREFUSED/.test(node.output), 'Node fetch from the sandbox is refused by the dead proxy (' + String(node.output).slice(0, 160) + ')');
  const nodeOpen = await sb.run({ files: { 'f.js': script }, command: [process.execPath, 'f.js', target], env: { ELECTRON_RUN_AS_NODE: '1' }, network: true, timeoutSec: 60 });
  ok(/BLOCKED (ENOTFOUND|EAI_AGAIN)/.test(nodeOpen.output), 'with network allowed Node gets as far as DNS (' + String(nodeOpen.output).slice(0, 160) + ')');

  const server = http.createServer((q, s) => s.end('local-ok'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const local = await sb.run({ files: { 'f.js': script }, command: [process.execPath, 'f.js', 'http://127.0.0.1:' + port + '/'], env: { ELECTRON_RUN_AS_NODE: '1' }, timeoutSec: 60 });
  ok(/REACHED local-ok/.test(local.output), 'loopback still works from the sandbox (' + String(local.output).slice(0, 160) + ')');
  server.close();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* runs may be locked briefly */ }
  console.log(pass + ' passed, ' + fail + ' failed');
  process.exitCode = fail ? 1 : 0;
})();
