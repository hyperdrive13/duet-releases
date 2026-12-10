// PowerShell 7 syntax in run_command: Windows PowerShell 5.1 refuses the whole command (nothing runs), and the result
// explains how to write it for 5.1. Uses the real run_command path and the real powershell.exe. Run: node test/pshintstest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { executeTool, ps7Hints } = require(S + 'local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

(async () => {
  // pure hints
  ok(ps7Hints('$b = $a ?? 5', "Unexpected token '??' ... ParserError") .includes('$null -ne $a'), 'hint for ??');
  ok(ps7Hints('a && b', 'is not a valid statement separator in this version. ParserError').includes('if ($?)'), 'hint for &&');
  ok(ps7Hints('a || b', 'ParserError').includes('if (-not $?)'), 'hint for ||');
  ok(ps7Hints('$x = $c ? 1 : 2', "Unexpected token '?' ParserError").includes('ternary'), 'hint for ?:');
  ok(ps7Hints('$n = $o?.Count', '').includes('instead of the real value'), '?. gets a warning even without an error (5.1 accepts it silently)');
  ok(ps7Hints('Get-ChildItem | Where-Object { $_.Length -gt 1 }', '') === '' && ps7Hints('git log --oneline', 'fatal: bad') === '', 'ordinary commands and ordinary failures get no hints');
  ok(ps7Hints('Write-Output "a ?? b"', 'a ?? b') === '', 'no hint when the command ran fine');

  if (process.platform !== 'win32') { console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0); }
  // real PowerShell 5.1 through run_command
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'pshints-'));
  const marker = path.join(ws, 'marker.txt');
  const run = async (command) => { try { fs.unlinkSync(marker); } catch { /* none */ } return executeTool('run_command', { command }, { workspace: ws }); };
  let t0 = Date.now();
  let r = await run(`Set-Content -LiteralPath '${marker}' 'ran'; $b = $a ?? 5`);
  ok(r.exitCode !== 0 && !fs.existsSync(marker) && /none of it ran/.test(r.output) && /Hint: \?\?/.test(r.output), `?? : nothing ran, and the hint is shown (${Date.now() - t0} ms)`);
  r = await run(`Set-Content -LiteralPath '${marker}' 'ran'; Get-Date && Get-Date`);
  ok(r.exitCode !== 0 && !fs.existsSync(marker) && /Hint: &&/.test(r.output), '&& : nothing ran, hint shown');
  r = await run(`Set-Content -LiteralPath '${marker}' 'ran'; $o = @(1,2); $n = $o?.Count; Write-Output "n=$n"`);
  ok(r.exitCode === 0 && fs.existsSync(marker) && /n=0\s*$/m.test(r.output) && /instead of the real value/.test(r.output), '?. : 5.1 runs it and gets 0 instead of 2; the warning says so');
  t0 = Date.now();
  r = await run(`Set-Content -LiteralPath '${marker}' 'ran'; Write-Output 'fine'`);
  const ms = Date.now() - t0;
  ok(r.exitCode === 0 && fs.existsSync(marker) && /fine/.test(r.output) && !/Hint/.test(r.output), `a normal command runs once, with no hints (${ms} ms)`);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
