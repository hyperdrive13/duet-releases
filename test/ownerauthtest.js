// Owner sign-in (acceptance test Q: authority): a PIN per owner, hashed, with lock-out; once any owner has a PIN,
// owner actions and the acting owner of a message come from the signed-in session only. Run: node test/ownerauthtest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { OwnerAuth } = require(S + 'ownerauth.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re ? re.test(e.message) : true; } };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ownerauth-'));
let t = 1e12;
const owners = ['creator-a', 'creator-b'];
let a = new OwnerAuth({ dir, isOwner: (id) => owners.includes(id), now: () => t });

// before any PIN: works as before (no sign-in), and says so
ok(!a.required() && a.actorFor('creator-b') === 'creator-b' && a.allowed('creator-a'), 'no PINs set: the chosen owner acts (sign-in not required)');

// test PINs only (generated here, never real credentials)
const PIN_A = '4821', PIN_B = '7306';
a.setPin('creator-a', PIN_A);
ok(a.required() && a.hasPin('creator-a') && !a.hasPin('creator-b'), 'setting a PIN turns sign-in on');
const raw = fs.readFileSync(path.join(dir, 'owner-auth.json'), 'utf8');
ok(!raw.includes(`"${PIN_A}"`) && !Object.values(JSON.parse(raw).pins).some((p) => p.hash === PIN_A || p.salt === PIN_A) && /scrypt/.test(raw), 'the PIN is stored only as a salted scrypt hash');
ok(throws(() => a.setPin('creator-a', '9999'), /current PIN/), 'changing a PIN needs the current one');
ok(throws(() => a.setPin('creator-a', '12'), /4/), 'a PIN has at least 4 digits or characters');
ok(throws(() => a.setPin('stranger', '1234')), 'only owners have PINs');

// sessions
ok(a.actorFor('creator-a') === null && !a.allowed('creator-a'), 'sign-in required: nobody acts until someone signs in');
ok(!a.unlock('creator-a', '0000').ok, 'a wrong PIN does not sign in');
ok(a.unlock('creator-a', PIN_A).ok && a.current() === 'creator-a', 'the right PIN signs in');
ok(a.actorFor('creator-b') === 'creator-a', 'the window cannot claim another owner: messages act as the signed-in owner');
ok(a.allowed('creator-a') && !a.allowed('creator-b'), 'owner actions are allowed only for the signed-in owner');
ok(!a.unlock('creator-b', '').ok, 'an owner without a PIN cannot be switched to once sign-in is on');
a.setPin('creator-b', PIN_B);
ok(a.unlock('creator-b', PIN_B).ok && a.current() === 'creator-b', 'switching owner needs that owner\'s PIN');
a.lock();
ok(a.current() === null, 'signing out');

// expiry
a.unlock('creator-a', PIN_A);
t += 61 * 60000;
ok(a.current() === null, 'a session ends after an hour without use');
a.unlock('creator-a', PIN_A); t += 30 * 60000; a.touch(); t += 40 * 60000;
ok(a.current() === 'creator-a', 'use keeps it alive');

// lock-out
a.lock();
for (let i = 0; i < 5; i++) a.unlock('creator-b', 'wrong');
const r = a.unlock('creator-b', PIN_B);
ok(!r.ok && /locked/.test(r.reason), `five wrong PINs lock that owner out for a while (${r.reason})`);
t += 6 * 60000;
ok(a.unlock('creator-b', PIN_B).ok, 'and it lifts after the lock-out');

// persistence; the other owner can clear a forgotten PIN only with their own PIN
a = new OwnerAuth({ dir, isOwner: (id) => owners.includes(id), now: () => t });
ok(a.required() && a.current() === null, 'after a restart: PINs kept, nobody signed in');
ok(throws(() => a.resetPin('creator-a', 'creator-b', 'wrong'), /PIN/), 'resetting another owner\'s PIN needs your own');
a.resetPin('creator-a', 'creator-b', PIN_B);
ok(!a.hasPin('creator-a') && a.hasPin('creator-b'), 'one owner can clear the other\'s forgotten PIN with their own PIN (equal owners)');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
