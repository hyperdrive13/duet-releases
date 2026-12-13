// Jobs: a background job must start with its console window hidden from the first frame (no flash), on the WMI
// path and on the fallback. Run: node test/jobshiddentest.js
const cp = require('child_process');
const fs = require('fs'); const os = require('os'); const path = require('path');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const calls = []; let wmiFails = false;
cp.execFile = (file, args, opts, cb) => { calls.push({ kind: 'execFile', file, args, opts }); if (wmiFails) cb(new Error('no WMI'), ''); else cb(null, '0 4242'); return {}; };
cp.spawn = (file, args, opts) => { calls.push({ kind: 'spawn', file, args, opts }); return { pid: 4343, on() {}, unref() {} }; };
const { Jobs } = require(path.join(__dirname, '..', 'src', 'jobs.js'));
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs hidden '));
  const jobs = new Jobs({ dir });
  const j = await jobs.start({ command: 'Write-Output hi', cwd: dir });
  const wmi = calls.find((c) => c.kind === 'execFile');
  ok(wmi && wmi.opts && wmi.opts.windowsHide === true, 'the PowerShell that calls WMI is started hidden');
  const cim = wmi ? wmi.args.join(' ') : '';
  ok(/Win32_ProcessStartup/.test(cim) && /ShowWindow\s*=\s*\[uint16\]\s*0/.test(cim) && /ProcessStartupInformation\s*=/.test(cim),
    'Win32_Process.Create gets Win32_ProcessStartup with ShowWindow = 0 (SW_HIDE), so the job window never appears');
  ok(j.pid === 4242 && j.detached === true, 'the WMI pid is recorded');
  wmiFails = true; calls.length = 0;
  const k = await jobs.start({ command: 'Write-Output hi' });
  const sp = calls.find((c) => c.kind === 'spawn');
  ok(sp && sp.opts.windowsHide === true, 'the fallback spawn is hidden too');
  ok(k.pid === 4343 && k.detached === false, 'the fallback pid is recorded');
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})();
