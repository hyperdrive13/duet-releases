'use strict';
// Remote control: use Duet from a phone (the Duet Remote Android app, or any browser) on the same network.
//
// Off until an owner turns it on (Settings → Phone). Then Duet serves HTTPS on remotePort (default 8766) with a
// certificate it made for itself, and answers discovery broadcasts on UDP port+1 so the phone app finds it.
// A phone joins with a one-time pairing code shown in Duet (8 characters, 5 minutes, 5 tries); the app also proves
// it saw Duet's real certificate (HMAC of the certificate fingerprint keyed with the code), so a machine in the
// middle can't pair in its place, and pins that certificate from then on. Each paired device gets its own token
// (only its hash is kept), and can be removed in Duet at any time.
//
// What a paired phone can do is what you can do in the chat window: read chats, send a message to any model that is
// switched on, stop a reply, and see whether the models are ready. The local model keeps its tool access, so a
// paired phone is as powerful as sitting at this PC: pair only your own devices.
//
//   const r = new Remote({ dir, port, api, log })      api: { name, version, status(), chats(), chat(id),
//                                                             ask({ chatId, text, mode }), stop(chatId) }
//   await r.start() · await r.stop() · r.pair() → { code, expires } · r.devices() · r.revoke(id) · r.info()
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const dgram = require('dgram');
const crypto = require('crypto');

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I
const CODE_MS = 5 * 60000;
const CODE_TRIES = 5;
const DISCOVER = 'DUET-DISCOVER-1';
const WEB = path.join(__dirname, 'remote-web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };

// ---------- a self-signed certificate, built with Node's crypto alone (no OpenSSL needed) ----------
function der(tag, body) {
  const n = body.length;
  const len = n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]);
  return Buffer.concat([Buffer.from([tag]), len, body]);
}
const seq = (...p) => der(0x30, Buffer.concat(p));
const oid = (s) => {
  const p = s.split('.').map(Number);
  const out = [40 * p[0] + p[1]];
  for (const v of p.slice(2)) { const b = []; let x = v; do { b.unshift(x & 0x7f); x >>= 7; } while (x); for (let i = 0; i < b.length - 1; i++) b[i] |= 0x80; out.push(...b); }
  return der(0x06, Buffer.from(out));
};
const utc = (d) => der(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));
const name = (cn) => seq(der(0x31, seq(oid('2.5.4.3'), der(0x0c, Buffer.from(cn)))));

function makeCert(cn = 'Duet remote') {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const alg = seq(oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const serial = crypto.randomBytes(16); serial[0] &= 0x7f; serial[0] |= 0x01;
  const now = Date.now();
  const ext = der(0xa3, seq(seq(oid('2.5.29.19'), der(0x01, Buffer.from([0xff])), der(0x04, seq())))); // basicConstraints: not a CA (critical)
  const tbs = seq(der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), alg, name(cn),
    seq(utc(new Date(now - 86400000)), utc(new Date(now + 3650 * 86400000))), name(cn), publicKey.export({ type: 'spki', format: 'der' }), ext);
  const sig = crypto.sign('sha256', tbs, privateKey);
  const cert = seq(tbs, alg, der(0x03, Buffer.concat([Buffer.from([0]), sig])));
  const pem = `-----BEGIN CERTIFICATE-----\n${cert.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: pem };
}
/** sha-256 of the certificate (DER), lowercase hex: what the phone pins. */
const fingerprint = (pem) => new crypto.X509Certificate(pem).fingerprint256.replace(/:/g, '').toLowerCase();
const proofFor = (code, fp) => crypto.createHmac('sha256', String(code).toUpperCase()).update(fp).digest('hex');
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

function lanAddresses() {
  const out = [];
  for (const [ifname, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal && !/^169\.254\./.test(a.address)) out.push({ ifname, address: a.address });
  }
  return out;
}

class Remote {
  constructor({ dir, port = 8766, api, log = () => {}, now = () => Date.now(), discovery = true, webDir = () => null }) {
    Object.assign(this, { dir, port: Number(port) || 8766, api, log, now, discovery, webDir });
    fs.mkdirSync(dir, { recursive: true });
    this.certFile = path.join(dir, 'remote-cert.json');
    this.devFile = path.join(dir, 'remote-devices.json');
    this.code = null; this.server = null; this.udp = null; this.error = '';
    this.fails = [];
  }

  loadCert() {
    try { const c = JSON.parse(fs.readFileSync(this.certFile, 'utf8')); if (c.key && c.cert) { this.fp = fingerprint(c.cert); return c; } } catch { /* new */ }
    const c = makeCert();
    fs.writeFileSync(this.certFile, JSON.stringify(c), { mode: 0o600 });
    this.fp = fingerprint(c.cert);
    return c;
  }
  readDevices() { try { return JSON.parse(fs.readFileSync(this.devFile, 'utf8')); } catch { return []; } }
  writeDevices(d) { const t = this.devFile + '.tmp'; fs.writeFileSync(t, JSON.stringify(d, null, 1), { mode: 0o600 }); fs.renameSync(t, this.devFile); }

  async start() {
    if (this.server) return this.info();
    const { key, cert } = this.loadCert();
    this.server = https.createServer({ key, cert, minVersion: 'TLSv1.2' }, (req, res) => this.handle(req, res).catch((e) => this.send(res, 500, { error: e.message })));
    this.server.headersTimeout = 20000; this.server.requestTimeout = 60000;
    try {
      await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.port, '0.0.0.0', resolve); });
      this.port = this.server.address().port;
      this.error = '';
    } catch (e) { this.server = null; this.error = e.code === 'EADDRINUSE' ? `Port ${this.port} is in use; pick another in Settings → Phone.` : e.message; throw new Error(this.error); }
    if (this.discovery) this.startDiscovery();
    this.log(`remote: listening on ${this.port}`);
    return this.info();
  }

  startDiscovery() {
    try {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      s.on('error', () => { try { s.close(); } catch { /* closed */ } if (this.udp === s) this.udp = null; });
      s.on('message', (msg, from) => {
        if (String(msg).trim() !== DISCOVER) return;
        const reply = Buffer.from(JSON.stringify({ duet: 1, name: this.api.name || os.hostname(), port: this.port, fp: this.fp }));
        s.send(reply, from.port, from.address);
      });
      s.bind(this.port + 1, '0.0.0.0');
      this.udp = s;
    } catch { this.udp = null; }
  }

  async stop() {
    const s = this.server; this.server = null; this.code = null;
    try { this.udp?.close(); } catch { /* closed */ } this.udp = null;
    if (s) await new Promise((r) => { s.close(() => r()); s.closeAllConnections?.(); });
  }

  /** A new one-time pairing code (replaces any earlier one). */
  pair() {
    let code = '';
    for (const b of crypto.randomBytes(8)) code += CODE_CHARS[b % 32];
    this.code = { code, expires: this.now() + CODE_MS, tries: 0 };
    return { code, expires: this.code.expires };
  }
  devices() { return this.readDevices().map(({ hash, ...d }) => d); }
  revoke(id) { const d = this.readDevices(); const next = d.filter((x) => x.id !== id); this.writeDevices(next); return d.length !== next.length; }
  info() {
    const live = this.code && this.code.expires > this.now() ? { code: this.code.code, expires: this.code.expires } : null;
    return { running: !!this.server, port: this.port, fingerprint: this.fp || '', addresses: lanAddresses(), devices: this.devices(), pairing: live, error: this.error };
  }

  // ---------- HTTP ----------
  send(res, code, obj, headers = {}) {
    const b = Buffer.from(JSON.stringify(obj));
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': b.length, 'cache-control': 'no-store', ...headers });
    res.end(b);
  }
  body(req) {
    return new Promise((resolve, reject) => {
      let s = '';
      req.setEncoding('utf8');
      req.on('data', (d) => { s += d; if (s.length > 1e6) { reject(new Error('too big')); req.destroy(); } });
      req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(new Error('Bad JSON')); } });
      req.on('error', reject);
    });
  }
  device(req) {
    let tok = '';
    const auth = String(req.headers.authorization || '');
    if (auth.startsWith('Bearer ')) tok = auth.slice(7).trim();
    else { const m = /(?:^|;\s*)duet_device=([A-Za-z0-9_-]+)/.exec(String(req.headers.cookie || '')); if (m) tok = m[1]; }
    if (!tok) return null;
    const h = sha(tok);
    const all = this.readDevices();
    const d = all.find((x) => same(x.hash, h));
    if (d && this.now() - (d.lastSeen || 0) > 60000) { d.lastSeen = this.now(); this.writeDevices(all); }
    return d || null;
  }

  async handle(req, res) {
    const url = new URL(req.url, 'https://duet');
    const p = url.pathname;
    const sec = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' };
    if (req.method === 'GET' && !p.startsWith('/api/')) return this.static(res, p === '/' ? '/index.html' : p, sec);
    if (!p.startsWith('/api/')) return this.send(res, 404, { error: 'Not found' });
    // A web page elsewhere can't send this header without a CORS preflight, and preflights are refused.
    if (req.method === 'OPTIONS') return this.send(res, 403, { error: 'Forbidden' });
    if (req.method === 'POST' && req.headers['x-duet'] !== '1') return this.send(res, 403, { error: 'Forbidden' });

    if (p === '/api/pair' && req.method === 'POST') return this.pairRequest(req, res);
    if (p === '/api/hello') return this.send(res, 200, { duet: 1, name: this.api.name || os.hostname(), fp: this.fp });

    const dev = this.device(req);
    if (!dev) return this.send(res, 401, { error: 'Not paired' });

    if (p === '/api/status' && req.method === 'GET') return this.send(res, 200, { name: this.api.name || os.hostname(), version: this.api.version, device: dev.name, ...(await this.api.status()) });
    if (p === '/api/chats' && req.method === 'GET') return this.send(res, 200, await this.api.chats());
    const m = /^\/api\/chats\/([\w-]{1,80})$/.exec(p);
    if (m && req.method === 'GET') {
      const c = await this.api.chat(m[1]);
      if (!c) return this.send(res, 404, { error: 'No such chat' });
      const tag = `"${sha(JSON.stringify(c)).slice(0, 32)}"`;
      if (req.headers['if-none-match'] === tag) { res.writeHead(304, { etag: tag, 'cache-control': 'no-store' }); return res.end(); }
      return this.send(res, 200, c, { etag: tag });
    }
    if (p === '/api/ask' && req.method === 'POST') {
      const b = await this.body(req);
      const text = String(b.text || '').trim();
      if (!text) return this.send(res, 400, { error: 'Empty message' });
      try { return this.send(res, 200, await this.api.ask({ chatId: b.chatId ? String(b.chatId) : null, text: text.slice(0, 100000), mode: String(b.mode || 'local'), device: dev.name })); } catch (e) { return this.send(res, 409, { error: e.message }); }
    }
    if (p === '/api/stop' && req.method === 'POST') { const b = await this.body(req); return this.send(res, 200, { stopped: await this.api.stop(String(b.chatId || '')) }); }
    if (p === '/api/power' && req.method === 'POST') { try { return this.send(res, 200, { ok: await this.api.powerOn() }); } catch (e) { return this.send(res, 409, { error: e.message }); } }
    if (p === '/api/forget' && req.method === 'POST') { this.revoke(dev.id); return this.send(res, 200, { ok: true }, { 'set-cookie': 'duet_device=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict' }); }
    return this.send(res, 404, { error: 'Not found' });
  }

  async pairRequest(req, res) {
    const t = this.now();
    this.fails = this.fails.filter((x) => t - x < 5 * 60000);
    if (this.fails.length >= 20) return this.send(res, 429, { error: 'Too many tries. Wait a few minutes.' });
    let b;
    try { b = await this.body(req); } catch { return this.send(res, 400, { error: 'Bad request' }); }
    const code = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const c = this.code;
    if (!c || c.expires < t) { this.fails.push(t); return this.send(res, 403, { error: 'No pairing code is active. In Duet open Settings → Phone and press "Pair a phone".' }); }
    if (!same(code, c.code)) {
      this.fails.push(t);
      if (++c.tries >= CODE_TRIES) this.code = null;
      return this.send(res, 403, { error: this.code ? 'Wrong code.' : 'Wrong code too many times. Make a new one in Duet.' });
    }
    // The app sends proof that the certificate it saw is the one Duet has; a browser can't, and pairs on the code alone.
    if (b.proof != null && !same(String(b.proof).toLowerCase(), proofFor(c.code, this.fp))) {
      this.code = null;
      return this.send(res, 403, { error: 'The certificate your phone saw is not Duet\'s. Something on the network may be listening in. Pairing stopped.' });
    }
    this.code = null;
    const token = crypto.randomBytes(32).toString('base64url');
    const dev = { id: crypto.randomBytes(6).toString('hex'), name: String(b.name || 'Phone').replace(/[^\w .'()-]/g, '').slice(0, 40) || 'Phone', created: t, lastSeen: t, pinned: b.proof != null, hash: sha(token) };
    this.writeDevices([...this.readDevices(), dev]);
    this.log(`remote: paired ${dev.name}`);
    return this.send(res, 200, { token, deviceId: dev.id, name: this.api.name || os.hostname(), fp: this.fp },
      { 'set-cookie': `duet_device=${token}; Path=/; Max-Age=315360000; Secure; HttpOnly; SameSite=Strict` });
  }

  static(res, p, sec) {
    const web = this.webDir?.() || WEB; // a live update's phone page, else the installed one
    const file = path.normalize(path.join(web, decodeURIComponent(p)));
    if (!file.startsWith(web + path.sep)) return this.send(res, 404, { error: 'Not found' });
    let data;
    try { data = fs.readFileSync(file); } catch { return this.send(res, 404, { error: 'Not found' }); }
    res.writeHead(200, {
      'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'content-length': data.length, 'cache-control': 'no-cache', ...sec,
      'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    });
    res.end(data);
  }
}

module.exports = { Remote, makeCert, fingerprint, proofFor, lanAddresses, DISCOVER };
