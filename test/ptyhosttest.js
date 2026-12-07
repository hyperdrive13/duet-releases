// Terminals run out of process (src/ptyhost.js): output, input, exit codes, and a crashed host costs the open
// terminals but not the caller, and the next terminal starts a fresh host. Windows only (ConPTY).
// Run: node test/ptyhosttest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const pty = require(S + 'ptyhost.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const run = (file, args, opts = {}) => new Promise((resolve) => {
  const t = pty.spawn(file, args, { name: 'xterm-256color', cols: 200, rows: 30, cwd: process.cwd(), env: process.env, ...opts });
  let out = '';
  t.onData((d) => { out += d; });
  t.onExit((e) => resolve({ out, ...e, t }));
});

(async () => {
  if (process.platform !== 'win32') { console.log('skipped (not Windows)'); process.exit(0); }
  const cmd = process.env.ComSpec || 'cmd.exe';
  const a = await run(cmd, ['/c', 'echo duet-pty-ok']);
  ok(/duet-pty-ok/.test(a.out) && a.exitCode === 0, 'a command runs in the host and its output comes back');
  const b = await run(cmd, ['/c', 'exit 3']);
  ok(b.exitCode === 3, 'its exit code comes back');
  const w = await run(cmd, ['/c', `echo {"pad":"${'x'.repeat(300)}"}`], { cols: 30000, rows: 200 });
  ok(w.out.includes('x'.repeat(300)), 'a very wide terminal (the Gemini CLI uses 30000 columns) keeps long lines whole');

  // interactive: write, then exit
  const live = await new Promise((resolve) => {
    const t = pty.spawn(cmd, [], { cols: 120, rows: 30, cwd: process.cwd(), env: process.env });
    let out = '';
    t.onData((d) => { out += d; if (/typed-ok/.test(out)) t.write('exit\r'); });
    t.onExit((e) => resolve({ out, ...e }));
    setTimeout(() => t.write('echo typed-ok\r'), 800);
    setTimeout(() => t.kill(), 15000);
  });
  ok(/typed-ok/.test(live.out), 'typing into a terminal reaches it');

  // the host crashes while a terminal is open
  let crash = null;
  pty.onCrash = (c) => { crash = c; };
  const open = new Promise((resolve) => {
    const t = pty.spawn(cmd, ['/c', 'ping -n 30 127.0.0.1 >nul'], { cols: 80, rows: 20, cwd: process.cwd(), env: process.env });
    t.onExit(resolve);
  });
  await new Promise((r) => setTimeout(r, 800));
  const hostPid = pty.status().pid;
  process.kill(hostPid, 'SIGKILL');
  const e = await open;
  ok(e.exitCode === -1 && e.crashed, 'a crashed host ends its open terminals (exit -1) and the caller lives on');
  ok(crash && crash.terminals === 1, 'and the crash is reported');
  const c = await run(cmd, ['/c', 'echo after-crash']);
  ok(/after-crash/.test(c.out) && pty.status().pid !== hostPid, 'the next terminal starts a fresh host');

  const bad = await run('C:\\no\\such\\program.exe', []);
  ok(bad.exitCode === -1 && /\S/.test(bad.out), 'a program that cannot start reports why, as an exit');

  pty.shutdown();
  await new Promise((r) => setTimeout(r, 300));
  ok(!pty.status().running, 'shutdown ends the host');

  // the host cannot be started at all (Windows refuses the program): terminals run in this process instead
  pty._testHost(() => require('child_process').fork(require('path').join(S, 'ptyhost-child.js'), [], { execPath: 'C:\\no\\such\\host.exe', stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }));
  const fb = await run(cmd, ['/c', 'echo fallback-ok']);
  ok(/fallback-ok/.test(fb.out) && fb.exitCode === 0 && pty.status().inProcess, 'a host that cannot start falls back to terminals inside the caller');
  const fb2 = await run(cmd, ['/c', 'echo second-ok']);
  ok(/second-ok/.test(fb2.out), 'and later terminals keep working that way');
  pty.shutdown();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
