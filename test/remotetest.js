// Remote control (src/remote.js): certificate, pairing, device tokens, the phone API and discovery.
// Run: node test/remotetest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const dgram = require('dgram');
const crypto = require('crypto');
const { Remote, makeCert, fingerprint, proofFor, DISCOVER } = require(S + 'remote.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

function req(port, method, p, { body, token, cookie, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (method === 'POST' && h['x-duet'] === undefined) h['x-duet'] = '1';
    if (token) h.authorization = `Bearer ${token}`;
    if (cookie) h.cookie = cookie;
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    if (data) { h['content-type'] = 'application/json'; h['content-length'] = data.length; }
    const r = https.request({ host: '127.0.0.1', port, method, path: p, headers: h, rejectUnauthorized: false }, (res) => {
      const peer = res.socket.getPeerCertificate?.()?.fingerprint256; let s = ''; res.setEncoding('utf8'); res.on('data', (d) => { s += d; });
      res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { /* not json */ } resolve({ status: res.statusCode, json: j, text: s, headers: res.headers, fp: peer }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  // ---- the certificate ----
  const c = makeCert();
  const x = new crypto.X509Certificate(c.cert);
  ok(x.verify(crypto.createPublicKey(c.key)), 'the self-made certificate is valid and signed by its own key');
  ok(/CN=Duet remote/.test(x.subject) && new Date(x.validTo) > new Date(Date.now() + 9 * 365 * 86400000), 'it names Duet and lasts ten years');
  ok(/^[0-9a-f]{64}$/.test(fingerprint(c.cert)), 'its fingerprint is a sha-256 in hex');

  // ---- the server ----
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-remote-'));
  const asked = [], stopped = [];
  let powered = 0;
  let t = 1_000_000;
  const chat = { id: 'c1', title: 'Hello', running: false, turns: [{ id: 't1', prompt: 'hi', entries: [{ model: 'local', text: 'Hi!' }] }] };
  const api = {
    name: 'TESTPC', version: '9.9.9',
    status: async () => ({ models: [{ id: 'local', name: 'Local' }], local: { ready: true } }),
    chats: async () => [{ id: 'c1', title: 'Hello' }],
    chat: async (id) => (id === 'c1' ? chat : null),
    ask: async (a) => { asked.push(a); if (a.mode === 'busy') throw new Error('This chat is already busy'); return { chatId: a.chatId || 'new1', turnId: 't2' }; },
    stop: async (id) => { stopped.push(id); return true; },
    powerOn: async () => { powered++; return true; },
  };
  const r = new Remote({ firewall: null, dir, port: 0, api, now: () => t, discovery: false, tailscale: false });
  await r.start();
  const port = r.info().port;
  ok(r.info().running && port > 0, 'it starts on a port');
  const fp = r.info().fingerprint;
  const hello = await req(port, 'GET', '/api/hello');
  ok(hello.json?.fp === fp && hello.fp.replace(/:/g, '').toLowerCase() === fp, 'the phone sees the same certificate Duet reports');

  ok((await req(port, 'GET', '/api/status')).status === 401, 'nothing is readable before pairing');
  ok((await req(port, 'GET', '/api/chats', { token: 'made-up' })).status === 401, 'a made-up token is refused');
  ok((await req(port, 'POST', '/api/pair', { body: { code: 'AAAAAAAA' } })).status === 403, 'pairing needs a code made in Duet');

  // ---- pairing ----
  let { code } = r.pair();
  ok(/^[A-HJ-NP-Z2-9]{8}$/.test(code), 'the pairing code is 8 easy-to-read characters');
  for (let i = 0; i < 4; i++) await req(port, 'POST', '/api/pair', { body: { code: 'WRONG' + i } });
  ok(r.info().pairing?.code === code, 'four wrong tries keep the code');
  await req(port, 'POST', '/api/pair', { body: { code: 'WRONG5' } });
  ok(!r.info().pairing, 'the fifth wrong try burns it');
  ok((await req(port, 'POST', '/api/pair', { body: { code } })).status === 403, 'a burned code no longer works');

  ({ code } = r.pair());
  t += 5 * 60000 + 1;
  ok((await req(port, 'POST', '/api/pair', { body: { code } })).status === 403, 'a code expires after five minutes');

  ({ code } = r.pair());
  ok((await req(port, 'POST', '/api/pair', { body: { code, proof: proofFor(code, 'f'.repeat(64)) } })).status === 403 && !r.info().pairing, 'a phone that saw another certificate (a machine in the middle) can\'t pair, and the code is burned');

  ({ code } = r.pair());
  const pr = await req(port, 'POST', '/api/pair', { body: { code: code.toLowerCase(), name: 'Pixel <script>', proof: proofFor(code, fp) } });
  ok(pr.status === 200 && pr.json.token && pr.json.fp === fp, 'the app pairs with the code and proof of the certificate');
  ok(/HttpOnly/.test(pr.headers['set-cookie']) && /SameSite=Strict/.test(pr.headers['set-cookie']), 'the device cookie is HttpOnly and same-site only');
  const token = pr.json.token;
  ok((await req(port, 'POST', '/api/pair', { body: { code } })).status === 403, 'a code works once');
  const devs = r.devices();
  ok(devs.length === 1 && devs[0].name === 'Pixel script' && devs[0].pinned && !('hash' in devs[0]), 'the device is listed, its name cleaned, its token not shown');
  ok(!fs.readFileSync(path.join(dir, 'remote-devices.json'), 'utf8').includes(token), 'only a hash of the token is stored');

  // ---- the API ----
  const st = await req(port, 'GET', '/api/status', { token });
  ok(st.status === 200 && st.json.name === 'TESTPC' && st.json.local.ready && st.json.device === 'Pixel script', 'status after pairing');
  ok((await req(port, 'GET', '/api/chats', { cookie: `duet_device=${token}` })).json[0].id === 'c1', 'the cookie works too (the app\'s web view)');
  const one = await req(port, 'GET', '/api/chats/c1', { token });
  ok(one.json.turns[0].entries[0].text === 'Hi!' && one.headers.etag, 'a chat with its replies');
  ok((await req(port, 'GET', '/api/chats/c1', { token, headers: { 'if-none-match': one.headers.etag } })).status === 304, 'an unchanged chat costs the phone nothing (304)');
  ok((await req(port, 'GET', '/api/chats/nope', { token })).status === 404, 'an unknown chat');
  const a = await req(port, 'POST', '/api/ask', { token, body: { text: '  what is 2+2  ', mode: 'local' } });
  ok(a.json.chatId === 'new1' && asked[0].text === 'what is 2+2' && asked[0].device === 'Pixel script', 'a message from the phone starts a new chat');
  ok((await req(port, 'POST', '/api/ask', { token, body: { text: 'x', mode: 'busy', chatId: 'c1' } })).json.error === 'This chat is already busy', 'a busy chat says so');
  ok((await req(port, 'POST', '/api/ask', { token, body: { text: '   ' } })).status === 400, 'an empty message is refused');
  ok((await req(port, 'POST', '/api/ask', { token, body: { text: 'x' }, headers: { 'x-duet': '' } })).status === 403, 'a POST without the Duet header (a form on another site) is refused');
  ok((await req(port, 'OPTIONS', '/api/ask')).status === 403, 'CORS preflights are refused');
  await req(port, 'POST', '/api/stop', { token, body: { chatId: 'c1' } });
  ok(stopped[0] === 'c1', 'stop');
  ok((await req(port, 'POST', '/api/power', { token })).json.ok && powered === 1, 'the phone can switch the local model on');
  ok((await req(port, 'POST', '/api/power')).status === 401 && powered === 1, 'but only a paired phone');

  // ---- static files ----
  const idx = await req(port, 'GET', '/');
  ok(idx.status === 200 && /<html/i.test(idx.text) && /frame-ancestors 'none'/.test(idx.headers['content-security-policy']), 'the phone page is served with a strict content policy');
  ok((await req(port, 'GET', '/..%2f..%2fpackage.json')).status === 404, 'no path escapes the phone page folder');

  // ---- removing a device ----
  ok(r.revoke(devs[0].id) && (await req(port, 'GET', '/api/status', { token })).status === 401, 'a removed device is locked out at once');

  // ---- the certificate survives a restart, so the phone's pin still matches ----
  await r.stop();
  const r2 = new Remote({ firewall: null, dir, port: 0, api, discovery: false, tailscale: false });
  await r2.start();
  ok(r2.info().fingerprint === fp, 'same certificate after a restart');
  await r2.stop();

  // ---- discovery ----
  const r3 = new Remote({ firewall: null, dir, port: 18866, api, discovery: true, tailscale: false });
  await r3.start();
  const found = await new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    const timer = setTimeout(() => { s.close(); resolve(null); }, 3000);
    s.on('message', (m) => { clearTimeout(timer); s.close(); resolve(JSON.parse(String(m))); });
    s.send(Buffer.from(DISCOVER), 18867, '127.0.0.1');
  });
  ok(found && found.port === 18866 && found.fp === fp && found.name === 'TESTPC', 'the app finds Duet on the network (name, port, certificate)');
  await r3.stop();

  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
