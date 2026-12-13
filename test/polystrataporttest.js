// PolyStrata runs on its own port (never 8080) and its run-*.bat python line is launched directly. Run: node test/polystrataporttest.js
const fs = require('fs'); const os = require('os'); const path = require('path'); const net = require('net');
const { PolyStrata, parseRunScript, freePort, validPort, AUTO_BASE } = require('../src/polystrata.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'psport-'));
  const bat = path.join(dir, 'run-x.bat');
  fs.writeFileSync(bat, '@echo off\r\ntitle PolyStrata x\r\ncd /d "C:\\P S\\terminal"\r\n"C:\\P S\\terminal\\.venv\\Scripts\\python.exe" "C:\\P S\\terminal\\serve\\server.py" "--engine" "strata" "--config" "C:\\P S\\terminal\\x.json" "--port" "8080"\r\nif errorlevel 1 pause\r\n');
  const d = parseRunScript(bat, 18085);
  ok(d && d.exe === 'C:\\P S\\terminal\\.venv\\Scripts\\python.exe', 'python exe with spaces parsed');
  ok(d && d.args[0] === 'C:\\P S\\terminal\\serve\\server.py' && d.args.includes('--config'), 'server.py and config kept');
  ok(d && d.args.filter((a) => a === '--port').length === 1 && d.args[d.args.length - 1] === '18085' && !d.args.includes('8080'), 'port 8080 replaced by ours');
  fs.writeFileSync(bat, '"%USERPROFILE%\\py\\python.exe" "server.py" --port 8080\r\n');
  ok(parseRunScript(bat, 18085) === null, 'cmd variables: fall back to cmd');
  ok(parseRunScript(path.join(dir, 'missing.bat'), 18085) === null, 'missing script: null, no throw');
  ok(!validPort(8080) && !validPort(0) && !validPort(NaN) && !validPort(80) && validPort(18081), 'validPort rejects 8080, 0, junk, privileged');
  const p1 = await freePort(AUTO_BASE); ok(p1 >= AUTO_BASE && p1 !== 8080, 'free port from 18080: ' + p1);
  const blocker = net.createServer(); await new Promise((r) => blocker.listen(p1, '127.0.0.1', r));
  const p2 = await freePort(p1); ok(p2 !== p1 && p2 !== 8080, 'skips a busy port: ' + p2); blocker.close();
  ok((await freePort(8080, 1)) !== 8080, 'never returns 8080');
  for (const set of [8080, 0, '', undefined]) { const ps = new PolyStrata({ getSettings: () => ({ polystrataPort: set }) }); const p = await ps.pickPort(); ok(p !== 8080 && validPort(p) && ps.url === 'http://127.0.0.1:' + p, 'setting ' + JSON.stringify(set) + ' -> auto port ' + p); }
  const ps2 = new PolyStrata({ getSettings: () => ({ polystrataPort: 18555 }) }); ok((await ps2.pickPort()) === 18555, 'explicit non-8080 port is used');
  const ps3 = new PolyStrata({ getSettings: () => ({}) }); const a = await ps3.pickPort(); ok((await ps3.pickPort()) === a && ps3.port() === a, 'port stays the same for the session');
  console.log(pass + ' passed, ' + fail + ' failed'); process.exitCode = fail ? 1 : 0;
})();
