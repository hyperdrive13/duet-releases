'use strict';
// Reserved ports: 8080 and 8190-8195 belong to the original Duet and other local engines. A user-set port in that
// range must not be used; Duet falls back to its automatic choice. Run: node test/reservedportstest.js
const { validPort, PolyStrata } = require('../src/polystrata.js');
const llama = require('../src/llamacpp.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const reserved = [8080, 8190, 8191, 8192, 8193, 8194, 8195];
for (const p of reserved) ok(!validPort(p), 'polystrata validPort rejects ' + p);
ok(validPort(8189) && validPort(8196) && validPort(18080), 'polystrata validPort still accepts 8189, 8196, 18080');
(async () => {
  for (const p of reserved) {
    const ps = new PolyStrata({ getSettings: () => ({ polystrataPort: p }) });
    const got = await ps.pickPort();
    ok(got !== p && !reserved.includes(got), 'polystrataPort ' + p + ' falls back to an automatic port (' + got + ')');
  }
  if (typeof llama.chosenPort === 'function') {
    for (const p of reserved) { const got = await llama.chosenPort(p); ok(got !== p && !reserved.includes(got), 'llamaPort ' + p + ' falls back to an automatic port (' + got + ')'); }
    ok((await llama.chosenPort(8123)) === 8123, 'llamaPort 8123 is used as set');
    const auto = await llama.chosenPort(0); ok(auto >= 8079 && !reserved.includes(auto), 'llamaPort 0 picks automatically (' + auto + ')');
  } else ok(false, 'llamacpp exports chosenPort(setting) that ignores reserved user ports');
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
