// Remote control over Tailscale (src/remote.js): who may connect, the Tailscale certificate for the *.ts.net name,
// pairing with that certificate, pairing links with QR codes, and the phone web app files.
// Run: node test/remotetailscaletest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs');
const os = require('os');
const path = require('path');
const tls = require('tls');
const https = require('https');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const noMap = { isPrivate: () => false, mapPort: async () => ({ ok: false }), unmapPort: async () => {} };
const { Remote, proofFor, clientAllowed, isTailscaleAddress } = require(S + 'remote.js');
const { qrSvg } = require(S + 'qr.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

function req(port, method, p, { body, token, servername } = {}) {
  return new Promise((resolve, reject) => {
    const h = {};
    if (method === 'POST') h['x-duet'] = '1';
    if (token) h.authorization = `Bearer ${token}`;
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    if (data) { h['content-type'] = 'application/json'; h['content-length'] = data.length; }
    const opts = { host: '127.0.0.1', port, method, path: p, headers: h, rejectUnauthorized: false };
    if (servername) opts.servername = servername;
    const r = https.request(opts, (res) => {
      const peer = res.socket.getPeerCertificate();
      let s = ''; res.setEncoding('utf8'); res.on('data', (d) => { s += d; });
      res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { /* not json */ } resolve({ status: res.statusCode, json: j, text: s, headers: res.headers, peer, fp: (peer.fingerprint256 || '').replace(/:/g, '').toLowerCase() }); });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  // ---- who may connect ----
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.254', '192.168.1.20', '169.254.10.10', '100.64.0.1', '100.100.1.2', '100.127.255.254',
    '::1', '::ffff:192.168.1.5', '::ffff:100.100.1.2', 'fd7a:115c:a1e0::5a37:6249', 'fd00::1', 'fe80::1%eth0']) ok(clientAllowed(ip), `allowed: ${ip}`);
  for (const ip of ['8.8.8.8', '1.1.1.1', '100.63.255.255', '100.128.0.0', '172.15.0.1', '172.32.0.1', '192.167.1.1', '11.0.0.1', '203.0.113.9',
    '::ffff:8.8.8.8', '2001:4860:4860::8888', '2606:4700::1111', '', undefined, 'not-an-ip']) ok(!clientAllowed(ip), `refused: ${ip}`);
  ok(isTailscaleAddress('100.100.1.2') && !isTailscaleAddress('192.168.1.2') && isTailscaleAddress('fd7a:115c:a1e0::1'), 'Tailscale addresses are recognised');

  const api = { name: 'TESTPC', version: '9.9.9', status: async () => ({ models: [{ id: 'local', name: 'Local' }], local: { ready: true } }), chats: async () => [], chat: async () => null,
    ask: async () => ({ chatId: 'n', turnId: 't' }), stop: async () => 0, powerOn: async () => true };

  // ---- Tailscale name + certificate (a fake tailscale CLI writes a certificate for the name) ----
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-remote-ts-'));
  const name = 'mypc.tailnet-example.ts.net';
  const calls = [];
  const fakeTs = async (args) => {
    calls.push(args.join(' '));
    if (args[0] === 'status') return { code: 0, out: JSON.stringify({ BackendState: 'Running', Self: { DNSName: name + '.', TailscaleIPs: ['100.100.1.2'] } }), err: '' };
    if (args[0] === 'cert') {
      const certFile = args[args.indexOf('--cert-file') + 1], keyFile = args[args.indexOf('--key-file') + 1];
      execFileSync(fs.existsSync('C:\\Program Files\\Git\\usr\\bin\\openssl.exe') ? 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe' : 'openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', keyFile, '-out', certFile, '-days', '80', '-subj', `/CN=${name}`, '-addext', `subjectAltName=DNS:${name}`], { stdio: 'ignore' });
      return { code: 0, out: '', err: '' };
    }
    return { code: 1, out: '', err: 'unexpected' };
  };
  const r = new Remote({ firewall: null, dir, port: 0, api, discovery: false, tailscaleRun: fakeTs, mapper: noMap });
  r.requestCert = true; // the opt-in path; by default Duet never runs 'tailscale cert'
  await r.start();
  await r.refreshTailscale();
  const port = r.info().port;
  const selfFp = r.info().fingerprint;
  const ts = r.info().tailscale;
  ok(ts.running && ts.name === name && ts.https && ts.url === `https://${name}:${port}/`, 'Tailscale name and certificate are picked up');
  ok(calls.some((c) => c.startsWith('cert --cert-file')), 'the certificate is requested with "tailscale cert"');
  {
    const before = calls.length;
    const rd = new Remote({ firewall: null, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'duet-remote-nocert-')), port: 0, api, discovery: false, tailscaleRun: fakeTs, mapper: noMap });
    await rd.refreshTailscale();
    ok(!calls.slice(before).some((c) => c.startsWith('cert')) && !rd.info().tailscale.https, 'by default Duet does not run tailscale cert (no change to Tailscale) and uses its own certificate');
  }
  const tsFp = new crypto.X509Certificate(fs.readFileSync(path.join(dir, 'tailscale-cert.pem'))).fingerprint256.replace(/:/g, '').toLowerCase();

  const byName = await req(port, 'GET', '/api/hello', { servername: name });
  ok(byName.fp === tsFp && byName.fp !== selfFp, 'a client asking for the ts.net name is served the Tailscale certificate');
  ok(byName.json.fp === tsFp, 'hello reports the certificate that was actually served');
  ok(/DNS:mypc\.tailnet-example\.ts\.net/.test(byName.peer.subjectaltname || ''), 'that certificate names the ts.net host (so browsers trust it for that name)');
  const byIp = await req(port, 'GET', '/api/hello');
  ok(byIp.fp === selfFp && byIp.json.fp === selfFp, 'a client connecting by IP (no name) is served Duet\'s own certificate, which the Android app pins');
  const other = await req(port, 'GET', '/api/hello', { servername: 'other.tail0000.ts.net' });
  ok(other.fp === selfFp, 'another ts.net name gets Duet\'s own certificate');

  // pairing with proof of the Tailscale certificate
  let { code } = r.pair();
  const p1 = await req(port, 'POST', '/api/pair', { servername: name, body: { code, name: 'iPhone app', proof: proofFor(code, tsFp) } });
  ok(p1.status === 200 && p1.json.token && p1.json.fp === tsFp, 'the app can pair over the ts.net name with proof of the Tailscale certificate');
  ({ code } = r.pair());
  const p2 = await req(port, 'POST', '/api/pair', { body: { code, name: 'Pixel', proof: proofFor(code, selfFp) } });
  ok(p2.status === 200 && p2.json.fp === selfFp, 'the app can still pair by IP with proof of Duet\'s own certificate');
  ({ code } = r.pair());
  const p3 = await req(port, 'POST', '/api/pair', { servername: name, body: { code, proof: proofFor(code, 'a'.repeat(64)) } });
  ok(p3.status === 403, 'proof of some other certificate is still refused');
  ok((await req(port, 'GET', '/api/status', { token: p1.json.token, servername: name })).status === 200, 'a paired phone can use the API over the ts.net name');

  // pairing links + QR
  ({ code } = r.pair());
  const links = r.info().pairLinks;
  ok(links.length >= 1 && links[0].url === `https://${name}:${port}/#pair=${code}` && links[0].qr.startsWith('<svg'), 'while pairing, the ts.net link and its QR code are offered');
  ok(links.every((l) => l.url.includes('#pair=')), 'the code is in the URL fragment, which browsers never send to a server');
  await r.stop();

  // ---- HTTPS certificates not enabled: keep working with Duet's own certificate ----
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-remote-ts2-'));
  const noCert = async (args) => args[0] === 'status'
    ? { code: 0, out: JSON.stringify({ BackendState: 'Running', Self: { DNSName: name + '.', TailscaleIPs: ['100.100.1.2'] } }), err: '' }
    : { code: 1, out: '', err: '500 Internal Server Error: your Tailscale account does not support getting TLS certs' };
  const r2 = new Remote({ firewall: null, dir: dir2, port: 0, api, discovery: false, tailscaleRun: noCert });
  await r2.start();
  await r2.refreshTailscale();
  const i2 = r2.info();
  ok(i2.tailscale.name === name && !i2.tailscale.https && /No Tailscale HTTPS certificate is cached/.test(i2.tailscale.note), 'without HTTPS certificates, the name is known and the reason is reported');
  ok((await req(i2.port, 'GET', '/api/hello', { servername: name })).fp === i2.fingerprint, 'and the ts.net name is served Duet\'s own certificate');
  await r2.stop();

  // ---- cached certificate is reused, tailscale cert not called again ----
  let certCalls = 0;
  const counting = async (a) => { if (a[0] === 'cert') certCalls++; return fakeTs(a); };
  const r3 = new Remote({ firewall: null, dir, port: 0, api, discovery: false, tailscaleRun: counting });
  await r3.start(); await r3.refreshTailscale();
  ok(certCalls === 0 && r3.info().tailscale.https, 'a cached certificate that is still valid is reused');
  await r3.stop();

  // ---- phone web app files ----
  const W = path.join(__dirname, '..', 'src', 'remote-web');
  const man = JSON.parse(fs.readFileSync(path.join(W, 'manifest.json'), 'utf8'));
  ok(man.display === 'standalone' && man.start_url === '/' && man.icons.some((i) => i.sizes === '512x512') && man.icons.some((i) => i.purpose === 'maskable'), 'the web manifest is a standalone app with 512px and maskable icons');
  for (const ic of man.icons) ok(fs.existsSync(path.join(W, ic.src)), `manifest icon exists: ${ic.src}`);
  const html = fs.readFileSync(path.join(W, 'index.html'), 'utf8');
  const splash = [...html.matchAll(/apple-touch-startup-image" href="([^"]+)"/g)].map((m) => m[1]);
  ok(splash.length >= 8 && splash.every((f) => fs.existsSync(path.join(W, f))), `${splash.length} iPhone launch screens are linked and exist`);
  ok(/viewport-fit=cover/.test(html) && /id="splash"/.test(html) && /apple-mobile-web-app-capable/.test(html), 'the page has viewport-fit=cover, a splash and home-screen app tags');
  ok(/env\(safe-area-inset-top\)/.test(fs.readFileSync(path.join(W, 'app.css'), 'utf8')) && /env\(safe-area-inset-bottom\)/.test(fs.readFileSync(path.join(W, 'app.css'), 'utf8')), 'the layout respects the notch and home indicator');
  ok(fs.existsSync(path.join(W, 'sw.js')) && /serviceWorker/.test(fs.readFileSync(path.join(W, 'app.js'), 'utf8')), 'the offline service worker exists and is registered');
  ok(/<svg/.test(qrSvg('https://mypc.tailnet-example.ts.net:8766/#pair=ABCD2345')), 'QR codes render as SVG');


  // ---- a shared tailnet: being on the Tailscale network (or arriving over the ts.net name) gives no access by itself ----
  {
    const dirS = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-remote-shared-'));
    const rs = new Remote({ firewall: null, dir: dirS, port: 0, api, discovery: false, tailscaleRun: fakeTs });
    await rs.start(); await rs.refreshTailscale();
    const seenFrom = [];
    rs.server.on('secureConnection', (s) => seenFrom.push(String(s.remoteAddress || '').replace(/^::ffff:/, '')));
    const ps = rs.info().port;
    const tsLocal = Object.values(os.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && isTailscaleAddress(a.address));
    const viaTs = (method, p, o = {}) => new Promise((resolve, reject) => {
      const h = { ...(o.headers || {}) };
      if (method === 'POST') h['x-duet'] = '1';
      if (o.token) h.authorization = `Bearer ${o.token}`;
      if (o.cookie) h.cookie = o.cookie;
      const data = o.body ? Buffer.from(JSON.stringify(o.body)) : null;
      if (data) { h['content-type'] = 'application/json'; h['content-length'] = data.length; }
      const q = https.request({ host: tsLocal.address, localAddress: tsLocal.address, port: ps, method, path: p, headers: h, rejectUnauthorized: false, servername: o.servername }, (res) => {
        const remote = res.socket.remoteAddress; // the server address this client reached, a Tailscale address
        let s = ''; res.setEncoding('utf8'); res.on('data', (d) => { s += d; });
        res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { /* */ } resolve({ status: res.statusCode, json: j, remote }); });
      });
      q.on('error', reject); if (data) q.write(data); q.end();
    });
    if (!tsLocal) {
      console.log('skip  no Tailscale address on this machine; shared-tailnet checks run over loopback only');
    } else {
      const a = await viaTs('GET', '/api/status');
      ok(seenFrom.some((x) => isTailscaleAddress(x)) && a.status === 401, `a client on the Tailscale network (${a.remote}) with no token is refused (401)`);
      ok((await viaTs('GET', '/api/chats', { token: 'made-up' })).status === 401, 'a Tailscale client with a made-up token is refused');
      ok((await viaTs('GET', '/api/status', { headers: { 'tailscale-user-login': 'someone@example.com', 'x-forwarded-for': tsLocal.address } })).status === 401, 'Tailscale identity headers do not grant access');
      ok((await viaTs('POST', '/api/ask', { body: { text: 'hi' } })).status === 401, 'a Tailscale client cannot send a message before pairing');
      ok((await viaTs('POST', '/api/pair', { body: { code: 'ABCDEFGH' } })).status === 403, 'pairing from Tailscale still needs a code made in Duet');
      const { code: c1 } = rs.pair();
      const pr = await viaTs('POST', '/api/pair', { body: { code: c1, name: 'Tailscale phone' } });
      ok(pr.status === 200 && pr.json.token, 'a Tailscale client pairs with the one-time code');
      ok((await viaTs('GET', '/api/status', { token: pr.json.token })).status === 200, 'and then its own device token works');
      ok((await viaTs('GET', '/api/status', { servername: name })).status === 401, 'arriving over the ts.net name with no token is refused too');
      const id = rs.devices().find((d) => d.name === 'Tailscale phone').id;
      ok(rs.revoke(id) && (await viaTs('GET', '/api/status', { token: pr.json.token })).status === 401, 'removing the device in Duet locks that Tailscale phone out');
    }
    // Same rule regardless of where the connection comes from (the check is per request, on the token).
    ok((await req(ps, 'GET', '/api/status', { servername: name })).status === 401, 'no token, no access, even with the ts.net name');
    await rs.stop();
    fs.rmSync(dirS, { recursive: true, force: true });
  }

  fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(dir2, { recursive: true, force: true });
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
