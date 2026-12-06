// Encrypted, authenticated sync between the creators' computers (directive section 23). Run: node test/synctest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Sync } = require(S + 'sync.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re ? re.test(e.message) : true; } };

// an in-memory store standing in for shared memories (and a private one that must never leave)
function store(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, adapter: (id = 'memories') => ({ id, items: () => [...m].map(([key, data]) => ({ key, data })), get: (k) => (m.has(k) ? m.get(k) : null), apply: (k, d) => { if (d == null) m.delete(k); else m.set(k, d); } }) };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sync-'));

(async () => {
  const A = store({ 'phone-setup': { body: 'adb over usb', updated: 1 }, 'router-ip': { body: '192.168.1.1', updated: 1 } });
  const B = store({ 'router-ip': { body: '192.168.1.1', updated: 1 } });
  const privA = store({ 'secret-note': { body: 'only for creator a' } });
  let a = new Sync({ dir: tmp(), appVersion: '0.2.18', adapters: [A.adapter(), privA.adapter('private')] });
  const bDir = tmp();
  let b = new Sync({ dir: bDir, appVersion: '0.2.30', adapters: [B.adapter()] });

  // ---- pairing ----
  ok(throws(() => a.exportBundle(), /pair/i), 'nothing is exported before the two computers are paired');
  const code = a.createPairing();
  ok(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){5}$/.test(code), 'pairing makes a one-time code (about 120 bits) to type on the other computer');
  b.joinPairing(code);
  ok(a.status().paired && b.status().paired && a.status().deviceId !== b.status().deviceId, 'both are paired, each with its own device id');
  ok(!fs.readFileSync(path.join(bDir, 'pairing.json'), 'utf8').includes(code), 'the code itself is not stored, only the key derived from it');

  // ---- export / import ----
  const bundle = a.exportBundle();
  ok(Buffer.isBuffer(bundle) && !bundle.toString('utf8').includes('adb over usb') && !bundle.toString('utf8').includes('192.168'), 'the bundle is encrypted');
  ok(!bundle.toString('latin1').includes('only for creator a'), 'private memories are never exported');
  const r1 = b.importBundle(bundle);
  ok(r1.applied === 1 && B.m.get('phone-setup')?.body === 'adb over usb' && r1.conflicts === 0, 'importing applies what the other side has (unchanged items are skipped)');
  ok(b.importBundle(bundle).duplicate === true, 'the same bundle twice is ignored (replay)');

  const tampered = Buffer.from(bundle); tampered[tampered.length - 5] ^= 0xff;
  ok(throws(() => b.importBundle(tampered), /authent|tamper|damaged/i), 'a changed bundle is refused (authenticated encryption)');
  const stranger = new Sync({ dir: tmp(), appVersion: '0.2.18', adapters: [store().adapter()] });
  stranger.createPairing();
  ok(throws(() => stranger.importBundle(a.exportBundle()), /authent|pair|key/i), 'a computer paired with someone else cannot read it');

  // ---- incremental and two-way ----
  B.m.set('vpn', { body: 'wireguard on port 51820', updated: 2 });
  const r2 = a.importBundle(b.exportBundle());
  ok(r2.applied === 1 && A.m.get('vpn')?.body.includes('wireguard'), 'it works both ways');
  const again = b.exportBundle();
  ok(b.inspect(again).items === 0, 'only what changed since the last exchange is sent');

  // ---- conflicts ----
  A.m.set('router-ip', { body: '10.0.0.1', updated: 3 });
  B.m.set('router-ip', { body: '10.0.0.254', updated: 4 });
  const r3 = b.importBundle(a.exportBundle());
  ok(r3.conflicts === 1 && B.m.get('router-ip').body === '10.0.0.254', 'both sides changed the same item: the local one is kept');
  const cf = b.conflicts();
  ok(cf.length === 1 && cf[0].key === 'router-ip' && cf[0].remote.body === '10.0.0.1' && cf[0].local.body === '10.0.0.254', 'and the other version is kept for an owner to choose');
  b.resolve(cf[0].id, 'remote');
  ok(B.m.get('router-ip').body === '10.0.0.1' && !b.conflicts().length, 'an owner resolves it (take the other version)');

  // ---- version compatibility ----
  const old = new Sync({ dir: tmp(), appVersion: '1.0.0', adapters: [store().adapter()] });
  old.joinPairing(code);
  ok(throws(() => old.importBundle(a.exportBundle()), /version/i), 'a bundle from an incompatible version (different major) is refused');

  // ---- interrupted import ----
  const C = store({ x: { body: 'c-x' } });
  let failAt = 2, n = 0;
  const flaky = { id: 'memories', items: () => [...C.m].map(([key, data]) => ({ key, data })), get: (k) => (C.m.has(k) ? C.m.get(k) : null), apply: (k, d) => { if (++n === failAt) throw new Error('disk full'); if (d == null) C.m.delete(k); else C.m.set(k, d); } };
  const cDir = tmp();
  let c = new Sync({ dir: cDir, appVersion: '0.2.18', adapters: [flaky] });
  c.joinPairing(code);
  A.m.set('one', { body: '1' }); A.m.set('two', { body: '2' }); A.m.set('three', { body: '3' });
  const bun = a.exportBundle();
  const thr = throws(() => c.importBundle(bun), /disk full/);
  ok(thr && !C.m.has('one') && !C.m.has('two') && C.m.get('x').body === 'c-x', 'a failure part-way rolls every change back (nothing half-applied)');
  failAt = -1;
  ok(c.importBundle(bun).applied >= 3 && C.m.get('three').body === '3', 'the same bundle imports once the problem is fixed');
  // a crash after the journal is written: the next start rolls it back
  const D = store({ y: { body: 'before' } });
  const dDir = tmp();
  const d = new Sync({ dir: dDir, appVersion: '0.2.18', adapters: [D.adapter()] });
  fs.writeFileSync(path.join(dDir, 'journal.json'), JSON.stringify({ bundle: 'b-1', changes: [{ adapter: 'memories', key: 'y', before: { body: 'before' }, after: { body: 'after' } }, { adapter: 'memories', key: 'z', before: null, after: { body: 'new' } }] }));
  D.m.set('y', { body: 'after' }); D.m.set('z', { body: 'new' });
  const rec = new Sync({ dir: dDir, appVersion: '0.2.18', adapters: [D.adapter()] }).recover();
  ok(rec.rolledBack === 2 && D.m.get('y').body === 'before' && !D.m.has('z') && !fs.existsSync(path.join(dDir, 'journal.json')), 'after a crash mid-import the next start rolls it back');

  // ---- restart keeps pairing and what was exchanged ----
  b = new Sync({ dir: bDir, appVersion: '0.2.30', adapters: [B.adapter()] });
  ok(b.status().paired && b.importBundle(bundle).duplicate, 'pairing and the exchange record survive a restart');
  b.unpair();
  ok(!b.status().paired && throws(() => b.exportBundle(), /pair/i), 'unpairing forgets the key');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
