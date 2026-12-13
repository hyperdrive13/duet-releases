// run_command must return when PowerShell exits, even if the command started a background process that inherited its
// output (a dev server started with Start-Process -NoNewWindow kept a Gate D turn waiting for 30+ minutes).
// Uses the real powershell.exe. Run: node test/runcmdtest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const os = require('os');
const { executeTool } = require(S + 'local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  if (process.platform !== 'win32') { console.log('windows only'); process.exit(0); }
  const ws = os.tmpdir();
  let t0 = Date.now();
  let r = await executeTool('run_command', { command: "Start-Process -NoNewWindow -FilePath node -ArgumentList '-e','setTimeout(()=>{},20000)'; 'started'" }, { workspace: ws });
  let ms = Date.now() - t0;
  ok(ms < 8000 && r.exitCode === 0 && /started/.test(r.output) && !/timed out/.test(r.output), `a background child does not hold the command (${ms} ms, exit ${r.exitCode})`);
  t0 = Date.now();
  r = await executeTool('run_command', { command: "1..4000 | ForEach-Object { 'line ' + $_ + ' ' + ('x' * 40) }; 'END-MARK'" }, { workspace: ws });
  ok(/line 4000 /.test(r.output) && /END-MARK/.test(r.output), `long output is complete up to its last line (${Date.now() - t0} ms)`);
  r = await executeTool('run_command', { command: "Write-Output 'a'; exit 3" }, { workspace: ws });
  ok(r.exitCode === 3 && /a/.test(r.output), 'exit codes still come through');
  t0 = Date.now();
  r = await executeTool('run_command', { command: 'Start-Sleep -Seconds 30', timeout_sec: 2 }, { workspace: ws });
  ms = Date.now() - t0;
  ok(r.exitCode === 124 && /timed out after 2s/.test(r.output) && ms < 8000, `a command that runs too long still times out (${ms} ms)`);
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
