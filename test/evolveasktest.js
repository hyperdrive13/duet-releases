// Self-evolution never runs code it wrote unless you start it (default 'ask'); llama.cpp never takes 8080. Run: node test/evolveasktest.js
const fs = require('fs'); const os = require('os'); const path = require('path');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
(async () => {
  const { Store } = require('../src/store.js');
  const s = new Store(fs.mkdtempSync(path.join(os.tmpdir(), 'evg-')));
  ok(s.settings.evolveCode === 'ask', 'new installs: code changes wait for your Run now (' + s.settings.evolveCode + ')');
  const ev = fs.readFileSync(path.join(__dirname, '..', 'src', 'evolve.js'), 'utf8');
  ok(!/evolveCode \|\| 'idle'/.test(ev), 'a missing setting means ask, never idle');
  ok(/!== 'idle'\) return null/.test(ev), 'the idle runner only runs in idle mode');
  const { freePort } = require('../src/llamacpp.js'); const net = require('net');
  const hold = []; for (const p of [8079]) { const srv = net.createServer(); await new Promise((r) => srv.once('error', r).listen(p, '127.0.0.1', r)); hold.push(srv); }
  const p = await freePort(8079); ok(p !== 8080 && !(p >= 8190 && p <= 8195), 'llama.cpp port skips 8080: ' + p);
  const q = await freePort(8190); ok(q >= 8196, 'skips 8190-8195: ' + q);
  hold.forEach((h) => h.close());
  console.log(pass + ' passed, ' + fail + ' failed'); process.exitCode = fail ? 1 : 0;
})();
