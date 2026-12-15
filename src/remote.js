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
const tls = require('tls');
const net = require('net');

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

/** Tailscale's IPv4 range (CGNAT 100.64.0.0/10) and IPv6 range (fd7a:115c:a1e0::/48). */
function isTailscaleAddress(ip) {
  ip = String(ip || '').toLowerCase().replace(/^::ffff:/, '');
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(ip);
  if (m) return +m[1] === 100 && +m[2] >= 64 && +m[2] <= 127;
  return /^fd7a:115c:a1e0:/.test(ip);
}

function lanAddresses() {
  const out = [];
  for (const [ifname, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal && !/^169\.254\./.test(a.address)) out.push({ ifname, address: a.address, tailscale: isTailscaleAddress(a.address) });
  }
  // Tailscale first when present: that is the address that works from anywhere.
  return out.sort((a, b) => (b.tailscale ? 1 : 0) - (a.tailscale ? 1 : 0));
}

/**
 * Who may talk to the phone server. The socket listens on every interface, so this check is what keeps the public
 * internet out: only this PC, the local network (private and link-local ranges) and the Tailscale network are let in.
 * Anything else (a public address reaching a forwarded or exposed port) is dropped before TLS starts.
 */
function clientAllowed(addr, outside = false) {
  let ip = String(addr || '').toLowerCase();
  if (!ip) return false;
  const zone = ip.indexOf('%'); if (zone > 0) ip = ip.slice(0, zone);
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) ip = ip.slice(7);
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 127 || a === 10) return true;                       // this PC, private
    if (a === 172 && b >= 16 && b <= 31) return true;             // private
    if (a === 192 && b === 168) return true;                      // private
    if (a === 169 && b === 254) return true;                      // link-local
    if (isTailscaleAddress(ip)) return true;                      // 100.64.0.0/10
    return !!outside && net.isIPv4(ip);                           // the internet, only with outside access on
  }
  if (net.isIPv6(ip)) {
    if (ip === '::1') return true;                                 // this PC
    if (/^f[cd][0-9a-f]{2}:/.test(ip)) return true;                // unique local (includes Tailscale's fd7a:115c:a1e0::/48)
    if (/^fe[89ab][0-9a-f]:/.test(ip)) return true;                // link-local
    return !!outside;
  }
  return false;
}

// ---------- Tailscale: the MagicDNS name and its free HTTPS certificate ----------
function tailscaleExe() {
  const cands = process.platform === 'win32'
    ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe'), 'tailscale.exe']
    : process.platform === 'darwin' ? ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'tailscale'] : ['tailscale', '/usr/bin/tailscale'];
  for (const c of cands) if (!path.isAbsolute(c) || fs.existsSync(c)) return c;
  return null;
}

/** Runs the Tailscale CLI without a window. Resolves { code, out, err }. */
function runTailscale(args, timeout = 20000) {
  const { execFile } = require('child_process');
  const exe = tailscaleExe();
  if (!exe) return Promise.resolve({ code: -1, out: '', err: 'Tailscale is not installed' });
  return new Promise((resolve) => {
    execFile(exe, args, { windowsHide: true, timeout, encoding: 'utf8', maxBuffer: 4 << 20 }, (e, out, err) => {
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : -1) : 0, out: String(out || ''), err: String(err || (e && e.message) || '') });
    });
  });
}

/** Reads Tailscale status: { installed, running, state, name, ips }. */
async function tailscaleStatus(run = runTailscale) {
  const r = await run(['status', '--json'], 8000);
  if (!r.out.trim().startsWith('{')) return { installed: !/not installed|ENOENT/i.test(r.err), running: false, state: '', name: '', ips: [], note: (r.err || r.out).trim().slice(0, 200) };
  try {
    const j = JSON.parse(r.out);
    const name = String(j.Self?.DNSName || '').replace(/\.$/, '').toLowerCase();
    return { installed: true, running: j.BackendState === 'Running', state: j.BackendState || '', name: /^[a-z0-9.-]+\.ts\.net$/.test(name) ? name : '', ips: j.Self?.TailscaleIPs || [] };
  } catch { return { installed: true, running: false, state: '', name: '', ips: [], note: 'Could not read Tailscale status' }; }
}

class Remote {
  constructor(opts) {
    const { dir, port = 8766, api, log = () => {}, now = () => Date.now(), discovery = true, webDir = () => null } = opts;
    Object.assign(this, { dir, port: Number(port) || 8766, api, log, now, discovery, webDir });
    fs.mkdirSync(dir, { recursive: true });
    this.certFile = path.join(dir, 'remote-cert.json');
    this.devFile = path.join(dir, 'remote-devices.json');
    this.code = null; this.server = null; this.udp = null; this.error = '';
    this.fails = [];
    this.refused = 0;
    this.ts = { installed: false, running: false, state: '', name: '', ips: [] };
    this.tsFp = ''; this.tsNote = ''; this.tsCtx = null; this.selfCtx = null; this.tsTimer = null;
    this.tsRun = opts.tailscaleRun || runTailscale; // tests pass a fake
    this.tsEnabled = opts.tailscale !== false;
    // Outside access (the internet, through the router's port forward). Off unless the owner turns it on.
    this.outside = !!opts.outside;
    this.outsideHost = String(opts.outsideHost || '').trim();
    this.mapper = opts.mapper || require('./portmap');
    this.mapping = null; this.mapTimer = null; this.mappingBusy = false;
    // Windows Firewall rule for the phone port, added only while outside access is on (tests pass a fake).
    this.firewall = opts.firewall === undefined ? require('./firewall') : opts.firewall;
    this.firewallProgram = opts.firewallProgram || process.execPath;
    this.fw = null; this.fwPort = null;
    // Failed pairing codes and bad device tokens, per client address, for lockout.
    this.bad = new Map();
  }

  setOutside(on, host) {
    this.outsideHost = String(host ?? this.outsideHost).trim();
    on = !!on;
    if (on === this.outside) return;
    this.outside = on;
    if (!on) { this.closeFirewall().catch(() => {}); }
    if (!this.server) return;
    if (on) this.openOutside().catch(() => {});
    else this.closeOutside().catch(() => {});
  }

  async openFirewall() {
    if (!this.firewall || !this.server || !this.outside) return;
    const port = this.port;
    const r = await this.firewall.addRule(port, this.firewallProgram);
    if (!this.outside || !this.server) { if (r.ok) await this.firewall.removeRule(port); return; }
    this.fw = r; this.fwPort = port;
    this.log(r.ok ? 'remote: outside access, firewall rule in place for port ' + port : 'remote: outside access, firewall rule not added: ' + r.note);
  }

  async closeFirewall() {
    const port = this.fwPort ?? this.port;
    this.fw = null; this.fwPort = null;
    if (!this.firewall) return;
    const r = await this.firewall.removeRule(port);
    if (!r.ok) this.log('remote: could not remove the firewall rule for port ' + port + ': ' + r.note);
  }

  async openOutside() {
    if (this.mappingBusy || !this.server) return;
    this.openFirewall().catch(() => {});
    this.mappingBusy = true;
    try {
      const m = await this.mapper.mapPort(this.port);
      if (!this.outside || !this.server) { if (m.ok) await this.mapper.unmapPort(m); return; }
      this.mapping = m;
      this.log(m.ok ? `remote: outside access, router opened port ${m.externalPort} (${m.method})` : `remote: outside access, no automatic port mapping: ${m.note}`);
    } finally { this.mappingBusy = false; }
    clearTimeout(this.mapTimer);
    const every = this.mapping?.ok ? Math.max(60, Math.floor((this.mapping.lifetime || 3600) / 2)) * 1000 : 10 * 60000;
    this.mapTimer = setTimeout(() => { this.mapping = null; this.openOutside().catch(() => {}); }, every);
    this.mapTimer.unref?.();
  }

  async closeOutside() {
    clearTimeout(this.mapTimer); this.mapTimer = null;
    const m = this.mapping; this.mapping = null;
    if (m?.ok) { await this.mapper.unmapPort(m); this.log('remote: outside access off, router port mapping removed'); }
    await this.closeFirewall();
  }

  // ---------- lockout ----------
  clientKey(req) {
    let ip = String(req.socket?.remoteAddress || '').toLowerCase();
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    return ip;
  }
  lockedOut(req) {
    const b = this.bad.get(this.clientKey(req));
    return !!(b && b.until > this.now());
  }
  noteBad(req) {
    const k = this.clientKey(req);
    const t = this.now();
    let b = this.bad.get(k);
    if (!b || t - b.first > 10 * 60000) b = { n: 0, first: t, until: 0, strikes: b?.strikes || 0 };
    b.n++;
    if (b.n >= 20) { b.strikes++; b.until = t + Math.min(60, 5 * 2 ** (b.strikes - 1)) * 60000; b.n = 0; b.first = t; }
    this.bad.set(k, b);
    if (this.bad.size > 5000) for (const [kk, v] of this.bad) if (v.until < t && t - v.first > 10 * 60000) this.bad.delete(kk);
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
    this.selfCtx = tls.createSecureContext({ key, cert, minVersion: 'TLSv1.2' });
    // A phone that asks for the MagicDNS name (*.ts.net) gets Tailscale's publicly trusted certificate when we have
    // one, so Safari on iPhone trusts it with nothing installed. Every other client (LAN IP, Tailscale IP) gets
    // Duet's own certificate, which the Android app pins.
    this.server = https.createServer({
      key, cert, minVersion: 'TLSv1.2',
      SNICallback: (servername, cb) => {
        const n = String(servername || '').toLowerCase();
        if (this.tsCtx && n.endsWith('.ts.net') && (!this.ts.name || n === this.ts.name)) return cb(null, this.tsCtx);
        cb(null, this.selfCtx);
      },
    }, (req, res) => this.handle(req, res).catch((e) => this.send(res, 500, { error: e.message })));
    this.server.headersTimeout = 20000; this.server.requestTimeout = 60000;
    this.server.on('connection', (sock) => {
      if (!clientAllowed(sock.remoteAddress, this.outside)) {
        this.refused++;
        this.log('remote: refused a connection from ' + sock.remoteAddress + ' (not this PC, the local network or Tailscale; outside access is off)');
        sock.destroy();
      }
    });
    try {
      await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(this.port, '0.0.0.0', resolve); });
      this.port = this.server.address().port;
      this.error = '';
    } catch (e) { this.server = null; this.error = e.code === 'EADDRINUSE' ? `Port ${this.port} is in use; pick another in Settings → Phone.` : e.message; throw new Error(this.error); }
    if (this.discovery) this.startDiscovery();
    this.log(`remote: listening on ${this.port}`);
    if (this.outside) this.openOutside().catch(() => {});
    if (this.tsEnabled) {
      this.refreshTailscale().catch(() => {});
      this.tsTimer = setInterval(() => this.refreshTailscale().catch(() => {}), 12 * 3600000); // pick up a renewed certificate
      this.tsTimer.unref?.();
    }
    return this.info();
  }

  startDiscovery() {
    try {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      s.on('error', () => { try { s.close(); } catch { /* closed */ } if (this.udp === s) this.udp = null; });
      s.on('message', (msg, from) => {
        if (String(msg).trim() !== DISCOVER || !clientAllowed(from.address)) return; // LAN/Tailscale only, even with outside access on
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
    clearInterval(this.tsTimer); this.tsTimer = null;
    await this.closeOutside();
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
    const addresses = lanAddresses();
    const tsIp = addresses.find((a) => a.tailscale)?.address || (this.ts.ips || []).find((x) => net.isIPv4(x)) || '';
    return {
      running: !!this.server, port: this.port, fingerprint: this.fp || '', addresses, devices: this.devices(), pairing: live, error: this.error,
      refused: this.refused,
      outside: this.outsideInfo(),
      tailscale: {
        installed: !!this.ts.installed, running: !!this.ts.running, state: this.ts.state || '', name: this.ts.name || '', ip: tsIp,
        https: !!this.tsCtx, note: this.tsNote || '',
        url: this.ts.name ? `https://${this.ts.name}:${this.port}/` : '',
        ipUrl: tsIp ? `https://${tsIp}:${this.port}/` : '',
      },
      pairLinks: live ? this.pairLinksFor(live.code, { tsName: this.ts.name, tsIp, lan: addresses.filter((x) => !x.tailscale).map((x) => x.address) }) : [],
    };
  }

  outsideInfo() {
    const m = this.mapping;
    const port = m?.ok ? m.externalPort : this.port;
    const ip = m?.ok ? m.externalIp || '' : '';
    const host = this.outsideHost || ip;
    const lan = m?.localIp || lanAddresses().find((a) => !a.tailscale)?.address || '';
    return {
      enabled: this.outside,
      mapped: !!m?.ok, method: m?.ok ? m.method : '', pending: this.outside && !m,
      externalIp: ip, externalPort: port, host,
      privateExternal: !!(ip && this.mapper.isPrivate(ip)),
      url: this.outside && host ? 'https://' + host + ':' + port + '/' : '',
      note: this.outside && m && !m.ok ? m.note : '',
      manual: this.outside && m && !m.ok ? `On your router, forward external TCP port ${this.port} to ${lan || 'this PC'}:${this.port}. Then enter the PC's public IP address, or a free dynamic-DNS hostname that points to it, as the outside address.` : '',
      fingerprint: this.fp || '',
      firewall: this.outside ? {
        ok: !!this.fw?.ok, pending: !this.fw, rule: this.firewall ? this.firewall.ruleName(this.port) : '',
        note: this.fw && !this.fw.ok ? this.fw.note : '',
        manual: this.fw && !this.fw.ok ? 'Allow Duet Matrix through Windows Firewall for TCP port ' + this.port + ': open Windows Security → Firewall & network protection → Allow an app through firewall, or run as Administrator: netsh advfirewall firewall add rule name="Duet Matrix phone access (' + this.port + ')" dir=in action=allow protocol=TCP localport=' + this.port : '',
      } : { ok: false, pending: false, rule: '', note: '', manual: '' },
    };
  }

  /** Pairing links (with a QR code each) a phone can open or scan: Tailscale name, Tailscale IP, then the LAN. */
  pairLinksFor(code, { tsName, tsIp, lan }) {
    const { qrSvg } = require('./qr');
    const mk = (label, host) => { const hp = /:\d+$/.test(host) ? host : host + ':' + this.port; const url = 'https://' + hp + '/#pair=' + code; let qr = ''; try { qr = qrSvg(url, 200); } catch { /* too long */ } return { label, url, qr }; };
    const out = [];
    if (tsName) out.push(mk('Tailscale name (works from anywhere)', tsName));
    if (tsIp) out.push(mk('Tailscale IP (works from anywhere)', tsIp));
    for (const ip of lan.slice(0, 2)) out.push(mk('Same Wi-Fi', ip));
    const o = this.outsideInfo();
    if (o.enabled && o.host) out.push(mk('From anywhere (outside address)', o.externalPort === this.port ? o.host : `${o.host}:${o.externalPort}`));
    return out;
  }

  /**
   * Finds this PC's MagicDNS name and, when HTTPS certificates are enabled for the tailnet, gets Tailscale's free
   * certificate for it ("tailscale cert", run with no window). The certificate and key are cached in the remote
   * folder and reused until they are within 7 days of expiry. Never signs in or changes Tailscale settings.
   */
  async refreshTailscale() {
    const st = await tailscaleStatus(this.tsRun);
    this.ts = st;
    if (!st.running || !st.name) { this.tsCtx = null; this.tsFp = ''; this.tsNote = st.installed ? (st.running ? '' : 'Tailscale is ' + (st.state || 'not signed in') + '.') : 'Tailscale is not installed.'; return; }
    const certFile = path.join(this.dir, 'tailscale-cert.pem');
    const keyFile = path.join(this.dir, 'tailscale-key.pem');
    const load = () => {
      try {
        const cert = fs.readFileSync(certFile, 'utf8'), key = fs.readFileSync(keyFile, 'utf8');
        const x = new crypto.X509Certificate(cert);
        if (!String(x.subjectAltName || '').includes(st.name)) return null;
        if (new Date(x.validTo).getTime() - this.now() < 7 * 86400000) return null;
        return { cert, key, fp: fingerprint(cert) };
      } catch { return null; }
    };
    let c = load();
    if (!c && this.requestCert) {
      const r = await this.tsRun(['cert', '--cert-file', certFile, '--key-file', keyFile, st.name], 90000);
      c = load();
      if (!c) {
        const msg = (r.err || r.out || '').trim().split('\n').filter(Boolean).pop() || 'no certificate';
        this.tsNote = 'No Tailscale HTTPS certificate: ' + msg.slice(0, 200);
        this.tsCtx = null; this.tsFp = '';
        return;
      }
    }
    if (!c) {
      // No cached certificate. Duet does not ask Tailscale to issue one (that would change Tailscale state);
      // the ts.net name is served Duet's own certificate, which the Android app pins.
      this.tsCtx = null; this.tsFp = '';
      this.tsNote = "No Tailscale HTTPS certificate is cached; Duet's own certificate is used (the Android app pins it).";
      return;
    }
    try {
      this.tsCtx = tls.createSecureContext({ key: c.key, cert: c.cert, minVersion: 'TLSv1.2' });
      this.tsFp = c.fp; this.tsNote = '';
    } catch (e) { this.tsCtx = null; this.tsFp = ''; this.tsNote = e.message; }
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

    if (p.startsWith('/api/') && this.lockedOut(req)) return this.send(res, 429, { error: 'Too many failed tries from this address. Try again later.' }, { 'retry-after': '300' });
    if (p === '/api/pair' && req.method === 'POST') return this.pairRequest(req, res);
    if (p === '/api/hello') return this.send(res, 200, { duet: 1, name: this.api.name || os.hostname(), fp: this.servedFp(req) });

    const dev = this.device(req);
    if (!dev) {
      // Only a wrong token counts against the lockout; a phone that is simply not paired yet sends none.
      if (req.headers.authorization || /duet_device=/.test(String(req.headers.cookie || ''))) this.noteBad(req);
      return this.send(res, 401, { error: 'Not paired' });
    }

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
    if (!c || c.expires < t) { this.fails.push(t); this.noteBad(req); return this.send(res, 403, { error: 'No pairing code is active. In Duet open Settings → Phone and press "Pair a phone".' }); }
    if (!same(code, c.code)) {
      this.fails.push(t); this.noteBad(req);
      if (++c.tries >= CODE_TRIES) this.code = null;
      return this.send(res, 403, { error: this.code ? 'Wrong code.' : 'Wrong code too many times. Make a new one in Duet.' });
    }
    // The app sends proof that the certificate it saw is the one Duet has; a browser can't, and pairs on the code alone.
    // Either of Duet's certificates counts: its own, or Tailscale's for the MagicDNS name.
    const proofOk = b.proof == null || [this.fp, this.tsFp].filter(Boolean).some((f) => same(String(b.proof).toLowerCase(), proofFor(c.code, f)));
    if (!proofOk) {
      this.code = null;
      return this.send(res, 403, { error: 'The certificate your phone saw is not Duet\'s. Something on the network may be listening in. Pairing stopped.' });
    }
    this.code = null;
    const token = crypto.randomBytes(32).toString('base64url');
    const dev = { id: crypto.randomBytes(6).toString('hex'), name: String(b.name || 'Phone').replace(/[^\w .'()-]/g, '').slice(0, 40) || 'Phone', created: t, lastSeen: t, pinned: b.proof != null, hash: sha(token) };
    this.writeDevices([...this.readDevices(), dev]);
    this.log(`remote: paired ${dev.name}`);
    return this.send(res, 200, { token, deviceId: dev.id, name: this.api.name || os.hostname(), fp: this.servedFp(req) },
      { 'set-cookie': `duet_device=${token}; Path=/; Max-Age=315360000; Secure; HttpOnly; SameSite=Strict` });
  }

  /** Fingerprint of the certificate this connection was served: Duet's own, or Tailscale's for the ts.net name. */
  servedFp(req) {
    try {
      const c = req.socket.getCertificate?.();
      if (c && c.raw && this.tsFp) { const f = crypto.createHash('sha256').update(c.raw).digest('hex'); if (f === this.tsFp) return f; }
    } catch { /* fall back */ }
    return this.fp;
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

module.exports = { Remote, makeCert, fingerprint, proofFor, lanAddresses, DISCOVER, clientAllowed, isTailscaleAddress, tailscaleStatus };
