// The engine loses the graphics card in the middle of a reply: `node test/recover.test.mjs` (echo engine, no model).
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
const dir = process.env.DUET_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-rec-'));
process.env.DUET_NO_WARM = '1';
const die = process.env.DUET_TEST_DIE = path.join(dir, 'die');
process.env.DUET_HOST_PORT = String(await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); }));
let pass = 0, fail = 0;
const ok = (n, c, x = '') => { if (c) { pass++; console.log('ok ', n); } else { fail++; console.log('FAIL', n, typeof x === 'string' ? x : JSON.stringify(x)); } };

const H = await import('../server/host.js');
const P = await import('../server/providers.js');
H.initHost({ detectPython: async () => ({ ok: true, exe: process.platform === 'win32' ? 'python' : 'python3' }), getSettings: () => ({}) });
P.initProviders({ getState: () => ({ provider: 'host', endpoints: [], lanes: {} }) });
await H.loadModel({ model: 'echo', kind: 'echo' });
ok('the engine is up', (await H.waitReady(30_000)).state === 'ready', H.hostStatus());
const say = (q) => P.complete({ source: 'main', messages: [{ role: 'user', content: q }] });
ok('it answers', /hello there/.test((await say('hello there')).text));

fs.writeFileSync(die, 'before'); let t0 = Date.now();
let r = await say('are you still there').catch((e) => ({ text: `ERROR ${e.message}` }));
ok('a reply asked for while the card is lost still comes', /are you still there/.test(r.text), r.text);
ok('the engine is ready again', H.hostStatus().state === 'ready', H.hostStatus());
console.log(`    back after ${Date.now() - t0} ms`);

fs.writeFileSync(die, 'middle');
r = await P.asCrew(() => say('one two three four')).catch((e) => ({ text: `ERROR ${e.message}` }));
ok('an agent\'s reply that was cut in the middle is whole and not doubled', (r.text.match(/three/g) || []).length === 1 && !/ERROR/.test(r.text), r.text);

fs.writeFileSync(die, 'middle');
r = await say('one two three four').catch((e) => ({ text: `ERROR ${e.message}` }));
ok('a half-shown reply to a person is reported, not repeated on top', /ERROR/.test(r.text), r.text);
await new Promise((s) => setTimeout(s, 700)); await H.waitReady(30_000);       // the old process needs a moment to go
ok('and the engine is back for the next one', /and now/.test((await say('and now')).text));

fs.writeFileSync(die, 'before');
r = await say('fourth time').catch((e) => ({ text: `ERROR ${e.message}` }));
ok('after three restarts in half an hour it stays down and says why', /ERROR/.test(r.text) && H.hostStatus().state === 'failed' && /illegal memory/.test(H.hostStatus().why), { text: r.text, ...H.hostStatus() });

H.shutdownHost();
console.log(`\n${pass} passed, ${fail} failed`);
setTimeout(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ } process.exit(fail ? 1 : 0); }, 200);
