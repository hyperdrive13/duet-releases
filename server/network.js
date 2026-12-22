/* Network: phone bridge, Duet-to-Duet peers on the LAN, and outside access.

   - The LAN listener (0.0.0.0:<port>, default 4174) serves the same app to
     paired phones and browsers, and DMX/1 (Duet Matrix Exchange, see dmx.js)
     to paired Duet peers. Nothing on it works without pairing.
   - Pairing: the six-digit code shown in Settings (plus the owner PIN when one
     is set and outside access is on) buys a session token. Five wrong codes
     from one address lock it out for 15 minutes; 30 wrong codes in an hour
     rotate the code and stop pairing for 15 minutes.
   - Discovery: every Duet announces itself by UDP broadcast on port 4175.
   - Outside access: UPnP port mapping on the router + a Windows firewall rule. */
import http from 'node:http';
import dgram from 'node:dgram';
import os from 'node:os';
import { randomBytes, randomInt, createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { linuxFirewall } from './platform.js';
import { store, audit, readBody, sendJson, bus } from './core.js';
import { verifyPin, hasPin, pinWhy, gov } from './governance.js';
import { ownerProof } from './owner.js';
import { DMX_HEADER } from './dmx.js';
import * as GUARD from './guard.js';

const DISCOVERY_PORT = 4175;
const net = store('network.json', {
  id: randomUUID(),
  name: os.hostname(),
  lan: { enabled: false, port: 4174 },
  outside: { enabled: false, externalIp: '', mapped: false, firewall: false, lastError: '' },
  code: String(randomInt(0, 1_000_000)).padStart(6, '0'),
  codeAt: Date.now(),
  sessions: [],            // { id, hash, name, kind: 'device'|'peer', at, seen, ip }
  peers: []                // paired remote Duets: { id, name, host, port, token, at }
});
// started by the window, the code lives in memory only: a script could read it from the file, pair as a phone and decide
const newPairCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');
let pairCode = ownerProof() ? newPairCode() : net.value.code;
if (ownerProof()) delete net.value.code;
net.save();

const hashToken = (t) => createHash('sha256').update(String(t)).digest('hex');

/* ------------------------------------------------------------------ LAN IP */
export function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && !/^169\.254\./.test(a.address)) out.push({ iface: name, address: a.address, netmask: a.netmask });
    }
  }
  // prefer private ranges, and Wi-Fi / Ethernet over virtual adapters
  const score = (x) => (/^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(x.address) ? 2 : 0) + (/vethernet|virtual|vmware|vbox|hyper-v|wsl|tailscale/i.test(x.iface) ? -3 : 0);
  return out.sort((a, b) => score(b) - score(a));
}
const primaryIp = () => lanAddresses()[0]?.address || '127.0.0.1';

/* ---------------------------------------------------------------- lockout */
const fails = new Map(); // ip -> { n, until }
let globalFails = [];
let pairingBlockedUntil = 0;

function rotateCode(reason) {
  pairCode = newPairCode(); if (!ownerProof()) net.value.code = pairCode;
  net.value.codeAt = Date.now();
  net.save();
  audit('system', 'pair code rotated', reason);
}

export function pairInfo() {
  const ip = primaryIp();
  const port = net.value.lan.port;
  return {
    id: net.value.id, name: net.value.name, code: pairCode, lan: net.value.lan, outside: net.value.outside,
    url: `http://${ip}:${port}/`, addresses: lanAddresses(), pinRequired: net.value.outside.enabled && hasPin(),
    sessions: net.value.sessions.map(({ hash, ...s }) => s),
    peers: net.value.peers.map(({ token, ...p }) => ({ ...p, paired: true, online: Boolean(seen.get(p.id)) })),
    discovered: [...seen.values()].filter((p) => !net.value.peers.some((x) => x.id === p.id)),
    pairingBlocked: Date.now() < pairingBlockedUntil
  };
}

async function handlePair(req, res, ip) {
  const now = Date.now();
  const f = fails.get(ip);
  if (f && f.until > now) return sendJson(res, 429, { error: `too many wrong codes · try again in ${Math.ceil((f.until - now) / 60000)} min` });
  if (now < pairingBlockedUntil) return sendJson(res, 429, { error: 'pairing is paused after repeated wrong codes · try again later' });
  const body = await readBody(req, 4096).catch(() => ({}));
  const okCode = String(body.code || '').replace(/\D/g, '') === pairCode;
  const pinNeeded = net.value.outside.enabled && hasPin();
  const okPin = !pinNeeded || (okCode && verifyPin(body.pin));      // without the code nobody outside may use up the owner's five tries
  if (!okCode || !okPin) {
    const rec = fails.get(ip) || { n: 0, until: 0 };
    rec.n += 1;
    if (rec.n >= 5) { rec.until = now + 15 * 60_000; rec.n = 0; audit('system', 'pair lockout', ip); }
    fails.set(ip, rec);
    GUARD.noteEvent('phone bridge', ip, 'pair_fail', { path: '/pair', ua: req.headers['user-agent'] });
    globalFails = globalFails.filter((t) => t > now - 3_600_000);
    globalFails.push(now);
    if (globalFails.length >= 30) { pairingBlockedUntil = now + 15 * 60_000; globalFails = []; rotateCode('30 wrong codes in an hour'); }
    return sendJson(res, 401, { error: pinNeeded && okCode ? (/too many/.test(pinWhy()) ? pinWhy() : 'wrong PIN') : 'wrong code' });
  }
  fails.delete(ip);
  const token = randomBytes(32).toString('base64url');
  const kind = body.kind === 'peer' ? 'peer' : 'device';
  const s = { id: randomUUID().slice(0, 8), hash: hashToken(token), name: String(body.name || (kind === 'peer' ? 'Duet peer' : 'phone')).slice(0, 60), kind, at: new Date().toISOString(), seen: new Date().toISOString(), ip };
  net.value.sessions.push(s);
  net.save();
  audit('system', 'paired', `${s.kind} · ${s.name} · ${ip}`);
  bus.emit('paired', s);
  res.writeHead(200, {
    'content-type': 'application/json', 'cache-control': 'no-store',
    ...(kind === 'device' ? { 'set-cookie': `duet_sess=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${req.headers['cf-connecting-ip'] ? '; Secure' : ''}` } : {})
  });
  res.end(JSON.stringify({ ok: true, token, id: net.value.id, name: net.value.name }));
}

function sessionFor(req) {
  let token = req.headers[DMX_HEADER] ? String(req.headers[DMX_HEADER]).trim() : null;
  if (!token) {
    const m = String(req.headers.cookie || '').match(/(?:^|;\s*)duet_sess=([^;]+)/);
    if (m) token = m[1];
  }
  if (!token) return null;
  const h = hashToken(token);
  const s = net.value.sessions.find((x) => x.hash === h);
  if (s) { s.seen = new Date().toISOString(); }
  return s || null;
}

export function revokeSession(id) {
  net.value.sessions = net.value.sessions.filter((s) => s.id !== id);
  net.save();
  audit('owner', 'session revoked', id);
}

const PAIR_PAGE = (name) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pair · Duet Matrix</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#131219;color:#e9e6f2;font:15px system-ui,sans-serif}
.c{width:min(340px,90vw);padding:26px;border:1px solid #2c2840;border-radius:16px;background:#1b1828}
h1{font-size:20px;margin:0 0 4px}p{color:#9b95b0;font-size:13px;margin:0 0 16px}
input{width:100%;box-sizing:border-box;padding:12px;margin-bottom:10px;border-radius:10px;border:1px solid #3a3452;background:#12101a;color:#fff;font-size:20px;letter-spacing:.3em;text-align:center}
button{width:100%;padding:12px;border:0;border-radius:10px;background:linear-gradient(90deg,#46e8ff,#ff2e9a);color:#0d0b12;font-weight:700;font-size:14px}
#e{color:#ff6b7d;font-size:13px;min-height:18px;margin-top:8px}</style></head><body><form class="c" id="f">
<h1>DUET MATRIX</h1><p>Pair this device with <b>${name.replace(/[<>&"]/g, '')}</b>. The code is in Settings → Phone bridge on the PC.</p>
<input id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="000000" required>
<input id="pin" inputmode="numeric" type="password" maxlength="8" placeholder="owner PIN (if asked)">
<button>PAIR</button><div id="e"></div></form>
<script>f.onsubmit=async(ev)=>{ev.preventDefault();e.textContent='';const r=await fetch('/pair',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:code.value,pin:pin.value,name:navigator.userAgent.match(/\\(([^;)]+)/)?.[1]||'phone'})});const j=await r.json().catch(()=>({}));if(r.ok)location.href='/';else e.textContent=j.error||'failed'}</script></body></html>`;

/* ------------------------------------------------------------ LAN listener */
let lanServer = null;
let appHandler = null;
let peerApi = null;

/* handler(req, res, { remote: true, session }) is the app's own router. */
export function initNetwork({ handler, peerHandler }) {
  appHandler = handler;
  peerApi = peerHandler;
  startDiscovery();
  // headless compute node (Linux server, no window): DUET_NODE=1 turns the bridge on and prints the pairing code
  if (process.env.DUET_NODE === '1' && !net.value.lan.enabled) { net.value.lan.enabled = true; net.save(); }
  if (net.value.lan.enabled) startLan().then(() => {
    if (process.env.DUET_NODE === '1') console.log(`\n  DUET COMPUTE NODE "${net.value.name}" · pair it from the main PC with code ${pairCode}\n  addresses: ${lanAddresses().map((a) => `${a.address} (${a.iface})`).join(', ')}\n`);
  }).catch((err) => console.error('LAN listener:', err.message));
  if (net.value.outside.enabled) openOutside().catch(() => {});
}

function startLan() {
  return new Promise((resolve, reject) => {
    if (lanServer) return resolve();
    const srv = http.createServer(async (req, res) => {
      const sockIp = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
      // through the Cloudflare tunnel every request comes from this PC: the visitor is in CF-Connecting-IP (believed
      // only then), so wrong pair codes lock out that visitor, not everyone
      const viaTunnel = (sockIp === '127.0.0.1' || sockIp === '::1') && Boolean(req.headers['cf-connecting-ip']);
      const ip = viaTunnel ? String(req.headers['cf-connecting-ip']).slice(0, 64) : sockIp;
      const url = new URL(req.url, 'http://lan');
      try {
        if (GUARD.isBlocked(ip)) { res.writeHead(404); return res.end(); }   // network guard (guard.js)
        if (url.pathname === '/pair' && req.method === 'POST') return await handlePair(req, res, ip);
        if (url.pathname === '/duet/hello') return sendJson(res, 200, { duet: true, id: net.value.id, name: net.value.name });
        const s = sessionFor(req);
        if (!s) {
          if (req.method === 'GET' && !url.pathname.startsWith('/api/') && !url.pathname.startsWith('/dmx/')) {
            if (url.pathname !== '/' && !/^\/(favicon|apple-touch|manifest|icons?\/)/.test(url.pathname)) GUARD.noteEvent('phone bridge', ip, 'not_found', { path: url.pathname, ua: req.headers['user-agent'] });
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            return res.end(PAIR_PAGE(net.value.name));
          }
          GUARD.noteEvent('phone bridge', ip, req.headers.cookie || req.headers[DMX_HEADER] ? 'bad_token' : 'not_found', { path: url.pathname, ua: req.headers['user-agent'] });
          return sendJson(res, 401, { error: 'pair first' });
        }
        GUARD.noteTrusted(ip);
        if (url.pathname.startsWith('/dmx/')) return await peerApi(req, res, url, s);
        if (s.kind === 'peer') return sendJson(res, 403, { error: 'peers may only use DMX/1' });
        // a browser on another site must not ride the cookie (CSRF)
        const origin = req.headers.origin;
        if (origin && origin !== `http://${req.headers.host}` && !(viaTunnel && origin === `https://${req.headers.host}`)) return sendJson(res, 403, { error: 'forbidden origin' });
        return await appHandler(req, res, { remote: true, session: s, url });
      } catch (err) {
        if (!res.headersSent) sendJson(res, 500, { error: err.message });
        else res.end();
      }
    });
    srv.on('error', (err) => { lanServer = null; reject(err); });
    srv.listen(net.value.lan.port, '0.0.0.0', () => { lanServer = srv; console.log(`phone bridge on http://${primaryIp()}:${net.value.lan.port}`); resolve(); });
  });
}

function stopLan() {
  return new Promise((resolve) => { if (!lanServer) return resolve(); lanServer.close(() => resolve()); lanServer.closeAllConnections?.(); lanServer = null; });
}

export async function setLan(enabled) {
  net.value.lan.enabled = Boolean(enabled);
  net.save();
  audit('owner', 'phone bridge', enabled ? 'on' : 'off');
  if (enabled) await startLan();
  else { if (net.value.outside.enabled) await setOutside(false); await stopLan(); }
  return pairInfo();
}

export function setName(name) {
  net.value.name = String(name || os.hostname()).slice(0, 40);
  net.save();
}

export function newCode() { rotateCode('owner asked'); return pairCode; }

/* --------------------------------------------------------------- discovery */
const seen = new Map(); // id -> { id, name, host, port, at }
let sock = null;
function startDiscovery() {
  if (sock) return;
  sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('error', (err) => { console.error('discovery:', err.message); try { sock.close(); } catch {} sock = null; });
  sock.on('message', (msg, rinfo) => {
    try {
      const j = JSON.parse(msg.toString());
      if (j.t !== 'duet' || j.id === net.value.id) return;
      // a node with two network ports announces on both: remember every address it is reachable at
      const hosts = [...new Set([...(seen.get(j.id)?.hosts || []), rinfo.address])].slice(-6);
      seen.set(j.id, { id: j.id, name: String(j.name).slice(0, 40), host: rinfo.address, hosts, port: Number(j.port) || 4174, at: Date.now(), lan: Boolean(j.lan) });
      const p = net.value.peers.find((x) => x.id === j.id);
      if (p) {
        const merged = [...new Set([...(p.hosts || [p.host]), rinfo.address])].slice(-6);
        if (merged.length !== (p.hosts || []).length || p.port !== Number(j.port)) { p.hosts = merged; p.port = Number(j.port) || p.port; net.save(); }
      }
    } catch { /* not ours */ }
  });
  sock.bind(DISCOVERY_PORT, () => {
    try { sock.setBroadcast(true); } catch {}
    const announce = () => {
      for (const [id, p] of seen) if (Date.now() - p.at > 30_000) seen.delete(id);
      if (!net.value.lan.enabled || !sock) return; // only advertise when the bridge is on
      const msg = Buffer.from(JSON.stringify({ t: 'duet', id: net.value.id, name: net.value.name, port: net.value.lan.port, lan: true }));
      for (const a of lanAddresses()) {
        const ip = a.address.split('.').map(Number), mask = a.netmask.split('.').map(Number);
        const bcast = ip.map((o, i) => (o | (~mask[i] & 255))).join('.');
        sock?.send(msg, DISCOVERY_PORT, bcast, () => {});
      }
    };
    announce();
    setInterval(announce, 5000).unref();
  });
}

/* Pairs this Duet with another one using that machine's code. */
export async function pairPeer({ id, host, port, code, pin, hosts: extra }) {
  const target = id ? seen.get(id) || net.value.peers.find((p) => p.id === id) : null;
  const h = host || target?.host;
  const p = Number(port || target?.port || 4174);
  if (!h) throw new Error('peer address unknown');
  const r = await fetch(`http://${h}:${p}/pair`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, pin, name: net.value.name, kind: 'peer' }), signal: AbortSignal.timeout(8000)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `peer answered ${r.status}`);
  net.value.peers = net.value.peers.filter((x) => x.id !== j.id);
  const hosts = [...new Set([h, ...(seen.get(j.id)?.hosts || []), ...String(extra || '').split(/[\s,]+/).filter(Boolean)])];
  net.value.peers.push({ id: j.id, name: j.name, host: h, hosts, port: p, token: j.token, at: new Date().toISOString() });
  net.save();
  audit('owner', 'peer paired', `${j.name} · ${h}:${p}`);
  return { id: j.id, name: j.name };
}

export function unpairPeer(id) {
  net.value.peers = net.value.peers.filter((p) => p.id !== id);
  net.save();
}

/* ------------------------------------------------------- multi-path links
   A compute node can be reached over several addresses (a two-port network
   card gives two). Every path is probed every 4 s; requests are spread over
   the healthy paths in turn (round robin among the fast ones), a failing path
   is skipped until it answers again, and the node's status is cached. */
const links = new Map(); // peerId -> { paths: [{ host, up, rtt, fails }], rr, status, statusAt }
function linkOf(p) {
  let L = links.get(p.id);
  if (!L) { L = { paths: [], rr: 0, status: null, statusAt: 0 }; links.set(p.id, L); }
  const hosts = [...new Set([...(p.hosts || []), p.host].filter(Boolean))];
  for (const h of hosts) if (!L.paths.some((x) => x.host === h)) L.paths.push({ host: h, up: null, rtt: 0, fails: 0 });
  L.paths = L.paths.filter((x) => hosts.includes(x.host));
  return L;
}

async function probeLinks() {
  await Promise.all(net.value.peers.map(async (p) => {
    const L = linkOf(p);
    await Promise.all(L.paths.map(async (x) => {
      const t0 = performance.now();
      try {
        const r = await fetch(`http://${x.host}:${p.port}/duet/hello`, { signal: AbortSignal.timeout(1500) });
        if (!r.ok) throw new Error(String(r.status));
        const ms = performance.now() - t0;
        x.rtt = x.rtt ? x.rtt * 0.6 + ms * 0.4 : ms; x.up = true; x.fails = 0;
      } catch { x.fails += 1; if (x.fails >= 2) x.up = false; }
    }));
    const base = pickPath(p.id, false);
    try {
      const r = await fetch(`${base}/dmx/1/status`, { headers: { [DMX_HEADER]: p.token }, signal: AbortSignal.timeout(2000) });
      if (r.ok) { L.status = await r.json(); L.statusAt = Date.now(); }
    } catch { /* an older node without status is still usable */ }
  }));
}
setInterval(() => { if (net.value.peers.length) probeLinks().catch(() => {}); }, 4000).unref();

function pickPath(id, rotate = true) {
  const p = net.value.peers.find((x) => x.id === id);
  if (!p) return null;
  const L = linkOf(p);
  const live = L.paths.filter((x) => x.up !== false);
  if (!live.length) return `http://${p.host}:${p.port}`;
  const best = Math.min(...live.map((x) => x.rtt || 1));
  const fast = live.filter((x) => (x.rtt || 1) <= best * 3 + 2);   // two ports of one card are about equal: use both
  const x = fast[(rotate ? L.rr++ : L.rr) % fast.length];
  return `http://${x.host}:${p.port}`;
}

/* A request on a path failed: skip that path until a probe sees it again. */
export function reportPathFailure(baseUrl) {
  for (const L of links.values()) for (const x of L.paths) if (String(baseUrl).includes(`//${x.host}:`)) { x.up = false; x.fails = 2; }
}

export function resolvePeer(id) {
  const p = net.value.peers.find((x) => x.id === id);
  if (!p) return null;
  return { name: p.name, baseUrl: pickPath(id), token: p.token, id };
}
const isOnline = (p) => seen.has(p.id) || (links.get(p.id)?.paths || []).some((x) => x.up);
export const pairedPeers = () => net.value.peers.map(({ token, ...p }) => ({ ...p, online: isOnline(p) }));

/* Compute nodes: every paired peer with its paths and last status. */
export function nodeLinks() {
  return net.value.peers.map((p) => {
    const L = linkOf(p);
    return { id: p.id, name: p.name, port: p.port, online: isOnline(p), paths: L.paths.map(({ host, up, rtt }) => ({ host, up, rtt: Math.round(rtt * 10) / 10 })), status: L.status, statusAge: L.statusAt ? Date.now() - L.statusAt : null };
  });
}

/* The node that should take the next job: online, a model loaded, fewest jobs running, then fastest. */
export function pickNode() {
  const c = nodeLinks().filter((n) => n.online && n.status?.ready && n.statusAge !== null && n.statusAge < 15000);
  c.sort((a, b) => ((a.status.busy || 0) - (b.status.busy || 0)) || ((b.status.tps || 0) - (a.status.tps || 0)));
  return c[0] || null;
}

/* Adds an address (for example the second port's IP) to a paired node by hand. */
export function addNodeAddress(id, host) {
  const p = net.value.peers.find((x) => x.id === id);
  if (!p) throw new Error('unknown node');
  const h = String(host || '').trim();
  if (!/^[\w.:-]+$/.test(h)) throw new Error('not an address');
  p.hosts = [...new Set([...(p.hosts || [p.host]), h])];
  net.save();
  return nodeLinks().find((n) => n.id === id);
}

/* ---------------------------------------------------------- outside access */
function ssdpFindGateway(timeout = 3000) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    const found = [];
    const msg = Buffer.from(['M-SEARCH * HTTP/1.1', 'HOST: 239.255.255.250:1900', 'MAN: "ssdp:discover"', 'MX: 2', 'ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1', '', ''].join('\r\n'));
    s.on('message', (m) => { const loc = m.toString().match(/^location:\s*(.+)$/im); if (loc) found.push(loc[1].trim()); });
    s.on('error', () => {});
    s.bind(() => { try { s.send(msg, 1900, '239.255.255.250'); } catch {} });
    setTimeout(() => { try { s.close(); } catch {} resolve([...new Set(found)]); }, timeout);
  });
}

async function gatewayControl() {
  const locations = await ssdpFindGateway();
  if (!locations.length) throw new Error('no UPnP router answered · turn on UPnP in the router, or forward the port by hand');
  for (const loc of locations) {
    try {
      const xml = await (await fetch(loc, { signal: AbortSignal.timeout(4000) })).text();
      for (const service of ['WANIPConnection:2', 'WANIPConnection:1', 'WANPPPConnection:1']) {
        const block = xml.split('<service>').find((b) => b.includes(`urn:schemas-upnp-org:service:${service}`));
        const ctrl = block?.match(/<controlURL>([^<]+)<\/controlURL>/)?.[1];
        if (ctrl) return { url: new URL(ctrl, loc).toString(), service: `urn:schemas-upnp-org:service:${service}` };
      }
    } catch { /* try the next one */ }
  }
  throw new Error('the router has no WAN connection service for port mapping');
}

async function soap(ctrl, action, args) {
  const body = `<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${ctrl.service}">${Object.entries(args).map(([k, v]) => `<${k}>${v}</${k}>`).join('')}</u:${action}></s:Body></s:Envelope>`;
  const r = await fetch(ctrl.url, { method: 'POST', headers: { 'content-type': 'text/xml; charset="utf-8"', soapaction: `"${ctrl.service}#${action}"` }, body, signal: AbortSignal.timeout(6000) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${action}: ${text.match(/<errorDescription>([^<]+)/)?.[1] || r.status}`);
  return text;
}

function netsh(args) {
  return new Promise((resolve) => {
    const c = spawn('netsh', args, { windowsHide: true });
    let out = '';
    c.stdout.on('data', (d) => { out += d; });
    c.stderr.on('data', (d) => { out += d; });
    c.on('error', (e) => resolve({ ok: false, out: e.message }));
    c.on('close', (code) => resolve({ ok: code === 0, out }));
  });
}

async function openOutside() {
  const port = net.value.lan.port;
  const o = net.value.outside;
  o.lastError = '';
  if (process.platform === 'win32') {
    await netsh(['advfirewall', 'firewall', 'delete', 'rule', 'name=Duet Matrix bridge']);
    const fw = await netsh(['advfirewall', 'firewall', 'add', 'rule', 'name=Duet Matrix bridge', 'dir=in', 'action=allow', 'protocol=TCP', `localport=${port}`, 'profile=any']);
    o.firewall = fw.ok;
    if (!fw.ok) o.lastError = 'firewall rule needs admin rights · run Duet Matrix as administrator once, or allow the port in Windows Firewall';
  } else if (process.platform === 'linux') {
    const fw = await linuxFirewall(true, port);
    o.firewall = fw.ok; o.lastError = fw.why;
  }
  try {
    const ctrl = await gatewayControl();
    await soap(ctrl, 'AddPortMapping', { NewRemoteHost: '', NewExternalPort: port, NewProtocol: 'TCP', NewInternalPort: port, NewInternalClient: primaryIp(), NewEnabled: 1, NewPortMappingDescription: 'Duet Matrix bridge', NewLeaseDuration: 0 });
    o.mapped = true;
    try { o.externalIp = (await soap(ctrl, 'GetExternalIPAddress', {})).match(/<NewExternalIPAddress>([^<]*)/)?.[1] || ''; } catch {}
  } catch (err) {
    o.mapped = false;
    o.lastError = [o.lastError, err.message].filter(Boolean).join(' · ');
  }
  net.save();
}

async function closeOutside() {
  const o = net.value.outside;
  try { const ctrl = await gatewayControl(); await soap(ctrl, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: net.value.lan.port, NewProtocol: 'TCP' }); } catch {}
  if (process.platform === 'win32') await netsh(['advfirewall', 'firewall', 'delete', 'rule', 'name=Duet Matrix bridge']);
  else if (process.platform === 'linux' && o.firewall) await linuxFirewall(false, net.value.lan.port);
  o.mapped = false; o.firewall = false; o.externalIp = '';
  net.save();
}

export async function setOutside(enabled) {
  if (enabled && !net.value.lan.enabled) await setLan(true);
  net.value.outside.enabled = Boolean(enabled);
  gov.value.perms.outside = Boolean(enabled);
  gov.save();
  net.save();
  audit('owner', 'outside access', enabled ? 'on' : 'off');
  if (enabled) await openOutside(); else await closeOutside();
  return pairInfo();
}

export function shutdownNetwork() {
  try { sock?.close(); } catch {}
  sock = null;
  lanServer?.close();
}
