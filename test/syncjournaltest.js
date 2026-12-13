// Sync: a crash right after an import is committed must not roll it back; short bundles are refused clearly. Run: node test/syncjournaltest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Sync } = require(S + 'sync.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re ? re.test(e.message) : true; } };
function store(init = {}) {
  const m = new Map(Object.entries(init));
  return { m, adapter: (id = 'memories') => ({ id, items: () => [...m].map(([key, data]) => ({ key, data })), get: (k) => (m.has(k) ? m.get(k) : null), apply: (k, d) => { if (d == null) m.delete(k); else m.set(k, d); } }) };
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'syncj-'));

const A = store({ note: { body: 'from a' } });
const B = store({});
const a = new Sync({ dir: tmp(), appVersion: '0.2.35', adapters: [A.adapter()] });
const bDir = tmp();
const b = new Sync({ dir: bDir, appVersion: '0.2.35', adapters: [B.adapter()] });
b.joinPairing(a.createPairing());
const bundle = a.exportBundle();

// The import applies its change and commits; then the process dies while saving the log (simulated by a throw).
const realLog = b.log.bind(b);
b.log = () => { throw new Error('crash while saving'); };
ok(throws(() => b.importBundle(bundle), /crash/), 'the simulated crash happens after the change is applied');
ok(B.m.get('note')?.body === 'from a', 'the change was applied');
b.log = realLog;
const rec = b.recover();
ok(B.m.get('note')?.body === 'from a', 'recovery after the commit does not roll back an import that finished');
ok(!fs.existsSync(path.join(bDir, 'journal.json')), 'no journal is left behind');
const again = b.importBundle(bundle);
ok(again.applied === 0 && B.m.get('note')?.body === 'from a', 're-importing the same bundle afterwards changes nothing');

ok(throws(() => b.importBundle(Buffer.from('DUETSYNC1')), /damaged|not a duet/i), 'a bundle cut off after its magic is refused as damaged');
ok(throws(() => b.importBundle(bundle.subarray(0, 20)), /damaged|not a duet/i), 'a truncated bundle is refused as damaged');
ok(throws(() => b.inspect(Buffer.from('DUETSYNC1\xff\xff\xff\xff', 'latin1')), /damaged/i), 'a header length past the end is refused as damaged');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
