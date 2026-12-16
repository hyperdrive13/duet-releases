'use strict';
// Outside access without Tailscale (opt-in, Settings → Phone → "Allow access from outside my home").
// Asks the home router to forward Duet's phone port to this PC, with no cloud service and no account:
//   1. NAT-PMP (RFC 6886), UDP 5351 on the default gateway
//   2. UPnP IGD (SSDP discovery, then SOAP AddPortMapping on WANIPConnection / WANPPPConnection)
// Mappings are requested for a limited time and renewed while outside access stays on; they are removed when it is
// turned off or Duet quits. If the router refuses both, Duet shows manual port-forward instructions instead.
// Every child process is hidden (windowsHide) and started without a shell.
const dgram = require('dgram');
const http = require('http');
const { execFile } = require('child_process');

const LIFETIME = 3600; // seconds; renewed well before it runs out

function defaultGateway() {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null);
    execFile('route.exe', ['print', '-4', '0.0.0.0'], { windowsHide: true, timeout: 8000, encoding: 'utf8' }, (e, out) => {
      if (e) return resolve(null);
      // "0.0.0.0  0.0.0.0  192.168.1.1  192.168.1.20  25"
      const rows = String(out).split(/\r?\n/).map((l) => /^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+\.\d+\.\d+\.\d+)\s+(\d+)/.exec(l)).filter(Boolean);
      rows.sort((a, b) => +a[3] - +b[3]);
      resolve(rows[0] ? { gateway: rows[0][1], local: rows[0][2] } : null);
    });
  });
}

const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|169\.254\.)/.test(String(ip));

// ---------- NAT-PMP ----------
function natpmp(gateway, opcode, body, expectLen, timeout = 1500) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(t); try { s.close(); } catch { /* closed */ } resolve(v); };
    const t = setTimeout(() => finish(null), timeout);
    s.on('error', () => finish(null));
    s.on('message', (m) => { if (m.length >= expectLen && m[0] === 0 && m[1] === 128 + opcode) finish(m); });
    s.send(Buffer.concat([Buffer.from([0, opcode]), body || Buffer.alloc(0)]), 5351, gateway, (e) => { if (e) finish(null); });
  });
}

async function natpmpMap(gateway, port, lifetime = LIFETIME) {
  const ext = await natpmp(gateway, 0, null, 12);
  const b = Buffer.alloc(10);
  b.writeUInt16BE(port, 2); b.writeUInt16BE(port, 4); b.writeUInt32BE(lifetime, 6);
  const r = await natpmp(gateway, 2, b, 16);
  if (!r || r.readUInt16BE(2) !== 0) return null;
  return { method: 'NAT-PMP', externalPort: r.readUInt16BE(8), lifetime: r.readUInt32BE(12), externalIp: ext && ext.readUInt16BE(2) === 0 ? ext[8] + '.' + ext[9] + '.' + ext[10] + '.' + ext[11] : '' };
}

// ---------- UPnP ----------
function ssdpDiscover(timeout = 2500) {
  return new Promise((resolve) => {
    const found = new Set();
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const finish = () => { clearTimeout(t); try { s.close(); } catch { /* closed */ } resolve([...found]); };
    const t = setTimeout(finish, timeout);
    s.on('error', finish);
    s.on('message', (m) => { const loc = /^location:\s*(\S+)/im.exec(String(m)); if (loc) found.add(loc[1].trim()); });
    const msg = Buffer.from('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n');
    s.bind(() => { try { s.send(msg, 1900, '239.255.255.250'); } catch { finish(); } });
  });
}

function httpReq(url, { method = 'GET', headers = {}, body = null, timeout = 4000 } = {}) {
  return new Promise((resolve) => {
    let u; try { u = new URL(url); } catch { return resolve(null); }
    if (u.protocol !== 'http:') return resolve(null); // routers serve IGD over plain HTTP on the LAN
    const req = http.request(u, { method, headers: { ...headers, ...(body ? { 'content-length': Buffer.byteLength(body) } : {}) }, timeout }, (res) => {
      let s = ''; res.setEncoding('utf8'); res.on('data', (d) => { if (s.length < 1e6) s += d; }); res.on('end', () => resolve({ status: res.statusCode, text: s }));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    if (body) req.write(body);
    req.end();
  });
}

/** Finds the WAN connection service in a device description: { controlUrl, serviceType }. */
function findWanService(xml, base) {
  const re = /<service>([\s\S]*?)<\/service>/gi;
  let m;
  while ((m = re.exec(xml))) {
    const type = /<serviceType>\s*([^<]+?)\s*<\/serviceType>/i.exec(m[1])?.[1] || '';
    const ctrl = /<controlURL>\s*([^<]+?)\s*<\/controlURL>/i.exec(m[1])?.[1] || '';
    if (/WAN(IP|PPP)Connection:\d/i.test(type) && ctrl) {
      try { return { controlUrl: new URL(ctrl, base).href, serviceType: type }; } catch { /* bad url */ }
    }
  }
  return null;
}

async function soap(svc, action, args) {
  const inner = Object.entries(args).map(([k, v]) => '<' + k + '>' + String(v).replace(/[<>&]/g, '') + '</' + k + '>').join('');
  const body = '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:' + action + ' xmlns:u="' + svc.serviceType + '">' + inner + '</u:' + action + '></s:Body></s:Envelope>';
  return httpReq(svc.controlUrl, { method: 'POST', headers: { 'content-type': 'text/xml; charset="utf-8"', soapaction: '"' + svc.serviceType + '#' + action + '"' }, body });
}

async function upnpService() {
  for (const loc of await ssdpDiscover()) {
    const r = await httpReq(loc);
    if (!r || r.status !== 200) continue;
    const base = /<URLBase>\s*([^<]+?)\s*<\/URLBase>/i.exec(r.text)?.[1] || loc;
    const svc = findWanService(r.text, base);
    if (svc) return svc;
  }
  return null;
}

async function upnpMap(svc, port, localIp, lifetime = LIFETIME, description = 'Duet Matrix phone access') {
  const r = await soap(svc, 'AddPortMapping', { NewRemoteHost: '', NewExternalPort: port, NewProtocol: 'TCP', NewInternalPort: port, NewInternalClient: localIp, NewEnabled: 1, NewPortMappingDescription: description, NewLeaseDuration: lifetime });
  if (!r || r.status !== 200) return null;
  const ip = await soap(svc, 'GetExternalIPAddress', {});
  const externalIp = /<NewExternalIPAddress>\s*([^<\s]*)\s*<\/NewExternalIPAddress>/i.exec(ip?.text || '')?.[1] || '';
  return { method: 'UPnP', externalPort: port, lifetime, externalIp, svc };
}

async function upnpUnmap(svc, port) {
  if (!svc) return;
  await soap(svc, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: port, NewProtocol: 'TCP' });
}

/**
 * Tries to open the port on the router. Resolves { ok, method, externalIp, externalPort, lifetime, svc?, gateway?, note }.
 * Never throws.
 */
async function mapPort(port, hooks = {}) {
  const gw = hooks.gateway !== undefined ? hooks.gateway : await defaultGateway();
  if (gw?.gateway) {
    try { const r = await (hooks.natpmpMap || natpmpMap)(gw.gateway, port); if (r) return { ok: true, ...r, gateway: gw.gateway, localIp: gw.local }; } catch { /* try UPnP */ }
  }
  try {
    const svc = await (hooks.upnpService || upnpService)();
    if (svc && gw?.local) { const r = await (hooks.upnpMap || upnpMap)(svc, port, gw.local); if (r) return { ok: true, ...r, localIp: gw.local }; }
  } catch { /* manual */ }
  return { ok: false, localIp: gw?.local || '', gateway: gw?.gateway || '', note: gw ? 'The router did not accept an automatic port mapping (NAT-PMP and UPnP).' : 'Could not find the router on this network.' };
}

async function unmapPort(m) {
  if (!m?.ok) return;
  try {
    if (m.method === 'NAT-PMP' && m.gateway) await natpmpMap(m.gateway, m.externalPort, 0);
    else if (m.method === 'UPnP') await upnpUnmap(m.svc, m.externalPort);
  } catch { /* the lease runs out by itself */ }
}

module.exports = { mapPort, unmapPort, defaultGateway, findWanService, natpmpMap, isPrivate, LIFETIME };
