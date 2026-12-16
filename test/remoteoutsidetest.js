// Outside access without a VPN (src/remote.js, src/portmap.js): off by default, LAN/Tailscale-only filter unchanged when
// off, internet clients accepted only when on, discovery stays LAN-only, lockout after repeated failures, router
// mapping through a fake mapper, and the outside pairing link.
// Run: node test/remoteoutsidetest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { Remote, clientAllowed, proofFor } = require(S + 'remote.js');
const portmap = require(S + 'portmap.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

function req(port, method, p, { body, token } = {}) {
  return new Promise((resolve, reject) => {
    const h = {};
    if (method === 'POST') h['x-duet'] = '1';
    if (token) h.authorization = 'Bearer ' + token;
    const data = body ? Buffer.from(JSON.stringify(body)) : null;
    if (data) { h['content-type'] = 'application/json'; h['content-length'] = data.length; }
    const r = https.request({ host: '127.0.0.1', port, method, path: p, headers: h, rejectUnauthorized: false }, (res) => {
      let s = ''; res.setEncoding('utf8'); res.on('data', (d) => { s += d; });
      res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { /* */ } resolve({ status: res.statusCode, json: j }); });
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
}
const api = { name: 'TESTPC', version: '9.9.9', status: async () => ({ models: [], local: {} }), chats: async () => [], chat: async () => null, ask: async () => ({}), stop: async () => 0, powerOn: async () => true };
const noTs = async () => ({ code: -1, out: '', err: 'Tailscale is not installed' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'duet-outside-'));

(async () => {
  // ---- the filter ----
  for (const ip of ['8.8.8.8', '203.0.113.9', '2001:4860:4860::8888', '::ffff:8.8.8.8']) {
    ok(!clientAllowed(ip), 'outside off: internet address refused: ' + ip);
    ok(clientAllowed(ip, true), 'outside on: internet address accepted: ' + ip);
  }
  for (const ip of ['192.168.1.5', '10.0.0.2', '100.99.98.72', '127.0.0.1', 'fd7a:115c:a1e0::1']) ok(clientAllowed(ip) && clientAllowed(ip, true), 'LAN/Tailscale/this PC still accepted: ' + ip);
  ok(!clientAllowed('not-an-ip', true) && !clientAllowed('', true), 'garbage is refused even with outside access on');

  // ---- default off; turning it on maps the port through the router ----
  const calls = [];
  const fakeMapper = {
    isPrivate: portmap.isPrivate,
    mapPort: async (port) => { calls.push('map ' + port); return { ok: true, method: 'UPnP', externalPort: port, externalIp: '203.0.113.50', lifetime: 3600, localIp: '192.168.1.20' }; },
    unmapPort: async (m) => { calls.push('unmap ' + m.externalPort); },
  };
  const r = new Remote({ firewall: null, dir: tmp(), port: 0, api, discovery: false, tailscaleRun: noTs, mapper: fakeMapper });
  await r.start();
  ok(!r.info().outside.enabled && calls.length === 0, 'outside access is off by default and the router is not asked');
  r.setOutside(true, '');
  await new Promise((res) => setTimeout(res, 50));
  const o = r.info().outside;
  ok(calls[0] === 'map ' + r.info().port && o.enabled && o.mapped && o.method === 'UPnP' && o.externalIp === '203.0.113.50', 'turning it on asks the router to open the port and reports the public address');
  ok(o.url === 'https://203.0.113.50:' + r.info().port + '/', 'the outside URL uses the public address');
  r.setOutside(true, 'home.example-dns.test');
  ok(r.info().outside.host === 'home.example-dns.test' && r.info().outside.url.startsWith('https://home.example-dns.test:'), 'a dynamic-DNS name replaces the public IP when entered');
  const { code } = r.pair();
  ok(r.info().pairLinks.some((l) => /outside address/.test(l.label) && l.url === 'https://home.example-dns.test:' + r.info().port + '/#pair=' + code), 'pairing offers an outside-address link and QR while outside access is on');

  // ---- pairing and token still required from outside; lockout after repeated failures ----
  const port = r.info().port;
  ok((await req(port, 'GET', '/api/status')).status === 401, 'no token, no access');
  for (let i = 0; i < 20; i++) await req(port, 'POST', '/api/pair', { body: { code: 'WRONGCOD' } });
  const locked = await req(port, 'POST', '/api/pair', { body: { code } });
  ok(locked.status === 429, 'after 20 wrong codes the address is locked out, even with the right code (429)');
    r.bad.clear(); r.fails = [];
  const { code: c2 } = r.pair();
  const pr = await req(port, 'POST', '/api/pair', { body: { code: c2, name: 'Outside phone', proof: proofFor(c2, r.info().fingerprint) } });
  ok(pr.status === 200 && pr.json.token, 'after the lockout is cleared, pairing with the code and certificate proof works');
  ok((await req(port, 'GET', '/api/chats', { token: pr.json.token })).status === 200, 'the paired device token works');
  ok((await req(port, 'GET', '/api/status')).status === 401, 'requests with no token at all do not trigger the lockout');

  r.setOutside(false);
  await new Promise((res) => setTimeout(res, 30));
  ok(calls.includes('unmap ' + port) && !r.info().outside.enabled, 'turning it off removes the router mapping');
  await r.stop();

  // ---- router refuses: manual instructions ----
  const refusing = { isPrivate: portmap.isPrivate, mapPort: async () => ({ ok: false, localIp: '192.168.1.20', note: 'The router did not accept an automatic port mapping (NAT-PMP and UPnP).' }), unmapPort: async () => {} };
  const r2 = new Remote({ firewall: null, dir: tmp(), port: 0, api, discovery: false, tailscaleRun: noTs, mapper: refusing, outside: true });
  await r2.start();
  await new Promise((res) => setTimeout(res, 50));
  const o2 = r2.info().outside;
  ok(o2.enabled && !o2.mapped && /forward external TCP port/.test(o2.manual) && /192\.168\.1\.20/.test(o2.manual), 'when the router refuses, manual port-forward instructions name the port and this PC');
  await r2.stop();

  // ---- CGNAT detection and UPnP description parsing ----
  ok(portmap.isPrivate('100.99.1.1') && portmap.isPrivate('192.168.0.1') && !portmap.isPrivate('203.0.113.5'), 'private / carrier-grade NAT external addresses are recognised');
  const xml = '<root><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:WANCommonInterfaceConfig:1</serviceType><controlURL>/c</controlURL></service></serviceList>' +
    '<deviceList><device><serviceList><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl/IPConn</controlURL></service></serviceList></device></deviceList></device></root>';
  const svc = portmap.findWanService(xml, 'http://192.168.1.1:5000/rootDesc.xml');
  ok(svc && svc.controlUrl === 'http://192.168.1.1:5000/ctl/IPConn' && /WANIPConnection/.test(svc.serviceType), 'the UPnP WAN connection service is found in the router description');

  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
