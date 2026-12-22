/* Friends: a private chat site for people the owner invites, reachable at the owner's own domain through a
   Cloudflare Tunnel, with Duet's own user names and passwords (not Cloudflare Access).

   - Its own listener on 127.0.0.1:<port> (default 4176). Loopback only: nothing is opened on the router or the
     firewall; cloudflared (an outbound connection to Cloudflare) is the only way in from outside, and Cloudflare
     terminates HTTPS for the domain.
   - It serves exactly: the friend page, its script, login / logout / me, and chat. Never the owner app, its API,
     tools, files, memories, rules, settings or other friends' chats. Friend conversations are not stored on the
     PC (they live in the friend's browser); only per-friend usage counts are kept.
   - Passwords: scrypt (N=2^15) with a per-user salt; sessions are random 32-byte tokens kept as SHA-256 hashes,
     HttpOnly + Secure + SameSite=Strict cookies, 14 days. Five wrong passwords for a user name lock it for
     15 minutes; 20 failures from one address in an hour lock that address.
   - Fair use: at most `max_parallel` replies run at once (the rest wait in line and see their place), each friend
     has an hourly message limit and a reply length cap.
   - The tunnel: the owner pastes the tunnel token from the Cloudflare dashboard (Zero Trust -> Networks ->
     Tunnels -> public hostname, e.g. chat.example.com -> http://localhost:4176); Duet runs
     `cloudflared tunnel --no-autoupdate run --token ...` and restarts it if it exits. */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, scryptSync, timingSafeEqual, createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { store, audit, DATA } from './core.js';
import * as GUARD from './guard.js';
import * as FM from './friend-memory.js';

const FR = store('friends.json', {
  enabled: false,
  port: 4176,
  hostname: '',              // the public name friends use (shown to the owner; the tunnel decides the real routing)
  max_parallel: 2,           // replies generated at once
  per_hour: 60,              // messages per friend per hour
  max_tokens: 1500,          // reply length cap
  temperature: 0.3,          // low: precise answers
  system: 'You are a helpful, precise assistant. Answer accurately and concisely. If you are not sure, say so.',
  users: [],                 // { id, username, salt, hash, created, disabled, last, used: { hour, n, total } }
  sessions: [],              // { hash, uid, at, exp, ip }
  tunnel: { token: '', exe: '', autostart: false }
});
FR.save();

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, '..', 'public', 'friend');
const hashToken = (t) => createHash('sha256').update(String(t)).digest('hex');
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const USER_RX = /^[a-z0-9][a-z0-9._-]{2,31}$/;
let chatImpl = null;          // ({ messages, params, signal }) => async iterable of { delta }
let readyImpl = () => false;  // a model is loaded

/* ----------------------------------------------------------------- accounts */
function hashPw(pw, salt) { return scryptSync(String(pw), salt, 64, SCRYPT).toString('hex'); }
function checkPassword(pw) {
  const s = String(pw || '');
  if (s.length < 10) throw new Error('password: at least 10 characters');
  if (s.length > 200) throw new Error('password: at most 200 characters');
}
const pub = (u) => {
  let mem = null;
  try { mem = FM.stats(u.id); } catch { /* no memory yet */ }
  // the owner sees counts only, never what a friend's memory holds
  return { id: u.id, username: u.username, created: u.created, disabled: Boolean(u.disabled), last: u.last || null, total: u.used?.total || 0, memory: mem };
};

export function listFriends() { return FR.value.users.map(pub); }

export function addFriend(username, password) {
  const name = String(username || '').trim().toLowerCase();
  if (!USER_RX.test(name)) throw new Error('user name: 3-32 characters, a-z 0-9 . _ -');
  if (FR.value.users.some((u) => u.username === name)) throw new Error('that user name exists');
  checkPassword(password);
  const salt = randomBytes(16).toString('hex');
  const u = { id: randomUUID().slice(0, 8), username: name, salt, hash: hashPw(password, salt), created: new Date().toISOString(), disabled: false, used: { hour: 0, n: 0, total: 0 } };
  FR.value.users.push(u);
  FR.save();
  audit('owner', 'friend added', name);
  return pub(u);
}

export function setFriendPassword(id, password) {
  const u = FR.value.users.find((x) => x.id === id);
  if (!u) throw new Error('unknown friend');
  checkPassword(password);
  u.salt = randomBytes(16).toString('hex');
  u.hash = hashPw(password, u.salt);
  FR.value.sessions = FR.value.sessions.filter((s) => s.uid !== id);   // signed out everywhere
  FR.save();
  audit('owner', 'friend password changed', u.username);
  return pub(u);
}

export function setFriendDisabled(id, disabled) {
  const u = FR.value.users.find((x) => x.id === id);
  if (!u) throw new Error('unknown friend');
  u.disabled = Boolean(disabled);
  if (u.disabled) FR.value.sessions = FR.value.sessions.filter((s) => s.uid !== id);
  FR.save();
  audit('owner', disabled ? 'friend disabled' : 'friend enabled', u.username);
  return pub(u);
}

export function removeFriend(id) {
  const u = FR.value.users.find((x) => x.id === id);
  if (u) { try { FM.forgetAll(u.id); } catch { /* nothing stored */ } }
  FR.value.users = FR.value.users.filter((x) => x.id !== id);
  FR.value.sessions = FR.value.sessions.filter((s) => s.uid !== id);
  FR.save();
  if (u) audit('owner', 'friend removed', u.username);
}

/* ------------------------------------------------------------------ settings */
export function friendSettings() {
  const v = FR.value;
  return {
    enabled: v.enabled, port: v.port, hostname: v.hostname, max_parallel: v.max_parallel, per_hour: v.per_hour,
    max_tokens: v.max_tokens, temperature: v.temperature, system: v.system, listening: Boolean(srv),
    consolidate_hour: v.consolidate_hour ?? 3, last_consolidation: v.last_consolidation || null, consolidating,
    tunnel: { hasToken: Boolean(v.tunnel.token), config: v.tunnel.config || '', exe: v.tunnel.exe || findCloudflared() || '', found: Boolean(findCloudflared()), autostart: v.tunnel.autostart, ...tunnelState() },
    active: running, waiting: queue.length, friends: v.users.length
  };
}

export async function setFriendSettings(b = {}) {
  const v = FR.value;
  if (b.hostname !== undefined) {
    const h = String(b.hostname).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (h && !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)) throw new Error('hostname: like chat.example.com');
    v.hostname = h;
  }
  if (b.port !== undefined) { const p = Number(b.port); if (!(p >= 1024 && p <= 65535)) throw new Error('port: 1024-65535'); v.port = p; }
  if (b.max_parallel !== undefined) v.max_parallel = Math.max(1, Math.min(8, Number(b.max_parallel) || 1));
  if (b.per_hour !== undefined) v.per_hour = Math.max(1, Math.min(10000, Number(b.per_hour) || 60));
  if (b.max_tokens !== undefined) v.max_tokens = Math.max(64, Math.min(8192, Number(b.max_tokens) || 1500));
  if (b.temperature !== undefined) v.temperature = Math.max(0, Math.min(1.5, Number(b.temperature)));
  if (b.system !== undefined) v.system = String(b.system).slice(0, 4000);
  if (b.tunnel_token !== undefined) {
    const t = String(b.tunnel_token).trim();
    if (t && !/^[A-Za-z0-9_\-=+/.]{40,4096}$/.test(t)) throw new Error('that does not look like a tunnel token');
    v.tunnel.token = t;
  }
  if (b.tunnel_exe !== undefined) v.tunnel.exe = String(b.tunnel_exe).trim();
  if (b.tunnel_config !== undefined) v.tunnel.config = String(b.tunnel_config).trim();
  if (b.consolidate_hour !== undefined) v.consolidate_hour = Math.max(0, Math.min(23, Number(b.consolidate_hour) || 0));
  if (b.tunnel_autostart !== undefined) v.tunnel.autostart = Boolean(b.tunnel_autostart);
  const wasOn = v.enabled;
  if (b.enabled !== undefined) v.enabled = Boolean(b.enabled);
  FR.save();
  if (v.enabled && (!wasOn || b.port !== undefined)) { await stopListener(); await startListener(); }
  if (!v.enabled && wasOn) { stopTunnel(); await stopListener(); }
  if (b.enabled !== undefined) audit('owner', 'friend site', v.enabled ? 'on' : 'off');
  return friendSettings();
}

/* ------------------------------------------------------------------- tunnel */
let tun = null;            // child process
let tunLog = [];
let tunWanted = false;
let tunRestarts = 0;
function tunnelState() { return { running: Boolean(tun), log: tunLog.slice(-12), restarts: tunRestarts }; }

export function findCloudflared() {
  const cands = [FR.value.tunnel.exe, path.join(DATA, 'bin', 'cloudflared.exe'), path.join(DATA, 'bin', 'cloudflared'),
    'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe', 'C:\\Program Files\\cloudflared\\cloudflared.exe'].filter(Boolean);
  for (const c of cands) { try { if (fs.statSync(c).isFile()) return c; } catch { /* next */ } }
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    for (const n of ['cloudflared.exe', 'cloudflared']) { const p = path.join(dir, n); try { if (fs.statSync(p).isFile()) return p; } catch { /* next */ } }
  }
  return '';
}

export function startTunnel() {
  if (tun) return tunnelState();
  const exe = findCloudflared();
  if (!exe) throw new Error('cloudflared not found · install it (Cloudflare) or set its path');
  const cfg = FR.value.tunnel.config && fs.existsSync(FR.value.tunnel.config) ? FR.value.tunnel.config : '';
  if (!FR.value.tunnel.token && !cfg) throw new Error('paste the tunnel token from the Cloudflare dashboard first');
  if (!FR.value.enabled) throw new Error('turn the friend site on first');
  tunWanted = true;
  // a named tunnel made on this PC (config.yml + credentials file), or a dashboard tunnel's token; the token goes
  // through the environment, not the command line (other programs can read command lines)
  tun = cfg
    ? spawn(exe, ['tunnel', '--no-autoupdate', '--config', cfg, 'run'], { windowsHide: true })
    : spawn(exe, ['tunnel', '--no-autoupdate', 'run'], { windowsHide: true, env: { ...process.env, TUNNEL_TOKEN: FR.value.tunnel.token } });
  const grab = (d) => {
    for (const line of String(d).split(/\r?\n/)) {
      const l = line.replace(/\x1b\[[0-9;]*m/g, '').trim();
      if (l) tunLog.push((FR.value.tunnel.token ? l.split(FR.value.tunnel.token).join('[token]') : l).slice(0, 300));
    }
    tunLog = tunLog.slice(-60);
  };
  tun.stdout.on('data', grab); tun.stderr.on('data', grab);
  tun.on('error', (e) => { tunLog.push(`start failed: ${e.message}`); });
  tun.on('close', (code) => {
    tun = null;
    tunLog.push(`cloudflared exited (${code})`);
    if (tunWanted && FR.value.enabled && tunRestarts < 50) { tunRestarts += 1; setTimeout(() => { try { if (tunWanted && !tun) startTunnel(); } catch { /* shown in the log */ } }, 5000).unref(); }
  });
  audit('owner', 'tunnel', 'started');
  return tunnelState();
}

export function stopTunnel() {
  tunWanted = false;
  if (tun) { try { tun.kill(); } catch { /* gone */ } tun = null; audit('owner', 'tunnel', 'stopped'); }
  return tunnelState();
}

/* --------------------------------------------------------------- the server */
let srv = null;
const fails = new Map();   // key -> { n, until }
function locked(key) { const f = fails.get(key); return f && f.until > Date.now() ? Math.ceil((f.until - Date.now()) / 60000) : 0; }
function fail(key, max, mins) {
  const f = fails.get(key) || { n: 0, until: 0, first: Date.now() };
  if (Date.now() - f.first > 3600e3) { f.n = 0; f.first = Date.now(); }
  f.n += 1;
  if (f.n >= max) { f.until = Date.now() + mins * 60e3; f.n = 0; f.first = Date.now(); }
  fails.set(key, f);
}

function clientIp(req) {
  const sock = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  // cloudflared connects from this PC: only then is Cloudflare's header about the real visitor believed
  if ((sock === '127.0.0.1' || sock === '::1') && req.headers['cf-connecting-ip']) return String(req.headers['cf-connecting-ip']).slice(0, 64);
  return sock;
}

const SEC = {
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'permissions-policy': 'camera=(), microphone=(), geolocation=()', 'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow, noarchive, nosnippet', 'strict-transport-security': 'max-age=31536000',
  'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin'
};
function json(res, code, obj, extra = {}) {
  res.writeHead(code, { 'content-type': 'application/json', ...SEC, ...extra });
  res.end(JSON.stringify(obj));
}
function readJson(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on('data', (d) => { n += d.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else parts.push(d); });
    req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch { reject(new Error('bad JSON')); } });
    req.on('error', reject);
  });
}

function sessionOf(req) {
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)duet_friend=([A-Za-z0-9_-]{20,})/);
  if (!m) return null;
  const h = hashToken(m[1]);
  const s = FR.value.sessions.find((x) => x.hash === h);
  if (!s || s.exp < Date.now()) return null;
  const u = FR.value.users.find((x) => x.id === s.uid && !x.disabled);
  return u ? { s, u } : null;
}

const STATIC = { '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/app.css': ['app.css', 'text/css; charset=utf-8'] };

/* Unlisted: through the tunnel the site answers only requests for the exact host name the owner set (a random
   sub-domain nobody can guess); anything else gets an empty 404, as if nothing were there. Direct requests from
   this PC (no Cloudflare header) are allowed for testing. Search engines are told not to index or follow. */
function hostOk(req) {
  const want = FR.value.hostname;
  if (!want || !req.headers['cf-connecting-ip']) return true;
  const h = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');   // cloudflared keeps the visitor's Host
  return h === want;
}
function nothing(res) { res.writeHead(404, { 'content-type': 'text/plain', 'x-robots-tag': 'noindex, nofollow, noarchive', 'cache-control': 'no-store' }); res.end(); }

async function handle(req, res) {
  const gip = clientIp(req);
  if (GUARD.isBlocked(gip)) return nothing(res);   // network guard (guard.js)
  if (!hostOk(req)) { GUARD.noteEvent('friend site', gip, 'not_found', { path: '(wrong host)', ua: req.headers['user-agent'] }); return nothing(res); }
  const url = new URL(req.url, 'http://friend');
  const p = url.pathname;
  const M = req.method;
  if (!STATIC[p] && p !== '/robots.txt' && !p.startsWith('/f/api/')) GUARD.noteEvent('friend site', gip, 'not_found', { path: p, ua: req.headers['user-agent'] });
  if (M === 'GET' && p === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain', ...SEC }); return res.end('User-agent: *\nDisallow: /\n'); }
  if (M === 'GET' && STATIC[p]) {
    const [f, type] = STATIC[p];
    try {
      const body = fs.readFileSync(path.join(PUBLIC, f));
      res.writeHead(200, { 'content-type': type, ...SEC });
      return res.end(body);
    } catch { return json(res, 500, { error: 'friend page missing' }); }
  }
  if (!p.startsWith('/f/api/')) return nothing(res);
  // state-changing calls must come from this site's own page (the cookie is SameSite=Strict as well)
  if (M !== 'GET') {
    const origin = req.headers.origin;
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    let oh = '';
    try { oh = new URL(origin).host; } catch { /* missing or junk */ }
    // the page's own host, or the public name the owner set (in case the tunnel rewrites Host)
    if (!oh || (oh !== host && !(FR.value.hostname && oh === FR.value.hostname))) return json(res, 403, { error: 'forbidden origin' });
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: 'JSON only' });
  }
  const ip = clientIp(req);

  if (p === '/f/api/login' && M === 'POST') {
    const b = await readJson(req, 4096).catch(() => ({}));
    const name = String(b.username || '').trim().toLowerCase().slice(0, 64);
    const wait = locked(`ip:${ip}`) || locked(`u:${name}`);
    if (wait) return json(res, 429, { error: `too many tries · wait ${wait} min` });
    const u = FR.value.users.find((x) => x.username === name);
    // same work whether or not the user exists (no user-name probing by timing)
    const salt = u ? u.salt : '00000000000000000000000000000000';
    const got = Buffer.from(hashPw(String(b.password || '').slice(0, 200), salt), 'hex');
    const want = Buffer.from(u ? u.hash : '0'.repeat(128), 'hex');
    if (!u || u.disabled || !timingSafeEqual(got, want)) {
      fail(`u:${name}`, 5, 15); fail(`ip:${ip}`, 20, 60);
      GUARD.noteEvent('friend site', ip, 'login_fail', { path: '/f/api/login', ua: req.headers['user-agent'] });
      audit('system', 'friend login failed', `${name || '?'} · ${ip}`);
      return json(res, 401, { error: 'wrong user name or password' });
    }
    fails.delete(`u:${name}`);
    const token = randomBytes(32).toString('base64url');
    FR.value.sessions = FR.value.sessions.filter((s) => s.exp > Date.now()).slice(-500);
    FR.value.sessions.push({ hash: hashToken(token), uid: u.id, at: Date.now(), exp: Date.now() + 14 * 86400e3, ip });
    u.last = new Date().toISOString();
    FR.save();
    audit('system', 'friend signed in', `${u.username} · ${ip}`);
    const secure = req.headers['x-forwarded-proto'] === 'https' || Boolean(req.headers['cf-connecting-ip']);
    return json(res, 200, { ok: true, username: u.username }, { 'set-cookie': `duet_friend=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${14 * 86400}${secure ? '; Secure' : ''}` });
  }

  const who = sessionOf(req);
  if (!who) { if (p !== '/f/api/me') GUARD.noteEvent('friend site', ip, req.headers.cookie ? 'bad_token' : 'not_found', { path: p }); return json(res, 401, { error: 'sign in' }); }
  GUARD.noteTrusted(ip);
  const { s, u } = who;

  if (p === '/f/api/logout' && M === 'POST') {
    FR.value.sessions = FR.value.sessions.filter((x) => x !== s);
    FR.save();
    return json(res, 200, { ok: true }, { 'set-cookie': 'duet_friend=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  }
  if (p === '/f/api/me' && M === 'GET') {
    return json(res, 200, { username: u.username, ready: readyImpl(), per_hour: FR.value.per_hour, used: hourUse(u), max_tokens: FR.value.max_tokens, waiting: queue.length, active: running });
  }
  if (p === '/f/api/chat' && M === 'POST') return chat(req, res, u);
  // the friend's own memory: theirs to see, switch off, prune or erase
  if (p === '/f/api/memory' && M === 'GET') return json(res, 200, { on: FM.memoryOn(u.id), items: FM.listMemories(u.id), journal: FM.journal(u.id, 14), guidance: FM.guidance(u.id) });
  if (p === '/f/api/memory/delete' && M === 'POST') { const b = await readJson(req, 4096).catch(() => ({})); FM.deleteMemory(u.id, b.id); return json(res, 200, { ok: true }); }
  if (p === '/f/api/memory/settings' && M === 'POST') { const b = await readJson(req, 4096).catch(() => ({})); FM.setMemoryOn(u.id, Boolean(b.on)); return json(res, 200, { on: FM.memoryOn(u.id) }); }
  if (p === '/f/api/memory/forget' && M === 'POST') { FM.forgetAll(u.id); audit('system', 'friend erased their memory', u.username); return json(res, 200, { ok: true }); }
  return json(res, 404, { error: 'not found' });
}

function hourUse(u) {
  const h = Math.floor(Date.now() / 3600e3);
  if (!u.used || u.used.hour !== h) u.used = { hour: h, n: 0, total: u.used?.total || 0 };
  return u.used.n;
}

/* --------------------------------------------------------- the reply queue */
let running = 0;
const queue = [];   // { go, cancel, res }
function nextInLine() {
  while (running < FR.value.max_parallel && queue.length) { const j = queue.shift(); running += 1; j.go(); }
  queue.forEach((j, i) => j.place(i + 1));
}

async function chat(req, res, u) {
  const b = await readJson(req).catch(() => null);
  if (!b) return json(res, 400, { error: 'bad request' });
  if (!readyImpl()) return json(res, 503, { error: 'the host has no model loaded right now' });
  if (hourUse(u) >= FR.value.per_hour) return json(res, 429, { error: `limit of ${FR.value.per_hour} messages an hour reached` });
  const msgs = (Array.isArray(b.messages) ? b.messages : []).slice(-40)
    .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m) => ({ role: m.role, content: m.content.slice(0, 32000) }));
  if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return json(res, 400, { error: 'say something first' });
  const total = msgs.reduce((n, m) => n + m.content.length, 0);
  if (total > 120000) return json(res, 413, { error: 'this conversation is too long · start a new one' });
  const think = b.mode === 'think';
  u.used.n += 1; u.used.total = (u.used.total || 0) + 1;
  FR.save();

  res.writeHead(200, { 'content-type': 'text/event-stream', 'x-accel-buffering': 'no', connection: 'keep-alive', ...SEC });
  const send = (o) => { try { res.write(`data: ${JSON.stringify(o)}\n\n`); } catch { /* gone */ } };
  const ac = new AbortController();
  let started = false, done = false;
  const job = {
    place: (n) => send({ type: 'queue', place: n }),
    go: async () => {
      started = true;
      const t0 = Date.now(); let first = null, chars = 0, reply = '';
      try {
        // this friend's own memory and self-written guidance only (never the owner's or another friend's)
        let mem = '';
        try { mem = FM.recall(u.id, msgs[msgs.length - 1].content); } catch { /* memory unavailable: answer anyway */ }
        const messages = [{ role: 'system', content: mem ? `${FR.value.system}\n\n${mem}` : FR.value.system }, ...msgs];
        const params = { temperature: think ? Math.min(FR.value.temperature, 0.6) : FR.value.temperature, top_p: 0.9, max_tokens: FR.value.max_tokens * (think ? 3 : 1), think };
        for await (const ev of chatImpl({ messages, params, signal: ac.signal })) {
          if (ac.signal.aborted) break;
          if (ev.delta) { if (first === null) first = Date.now() - t0; chars += ev.delta.length; reply += ev.delta; send({ type: 'delta', text: ev.delta }); }
        }
        send({ type: 'done', ms: Date.now() - t0, firstMs: first });
        if (reply && !ac.signal.aborted) { try { FM.logTurn(u.id, msgs[msgs.length - 1].content, reply); } catch { /* not remembered */ } }
      } catch (err) {
        if (!ac.signal.aborted) send({ type: 'error', message: /abort/i.test(err.message) ? 'stopped' : 'the model could not answer · try again' });
      } finally {
        done = true; running -= 1; try { res.end(); } catch { /* gone */ }
        nextInLine();
      }
    }
  };
  res.on('close', () => {
    if (done) return;
    ac.abort();
    if (!started) { const i = queue.indexOf(job); if (i >= 0) queue.splice(i, 1); nextInLine(); }
  });
  queue.push(job);
  if (queue.length > 1 || running >= FR.value.max_parallel) send({ type: 'queue', place: queue.length });
  nextInLine();
}

function startListener() {
  return new Promise((resolve) => {
    if (srv) return resolve();
    const s = http.createServer((req, res) => {
      handle(req, res).catch((err) => { if (!res.headersSent) json(res, 500, { error: 'server error' }); else res.end(); console.warn('friend site', err.message); });
    });
    s.requestTimeout = 0; s.headersTimeout = 20000;
    s.on('error', (err) => { console.warn('friend site:', err.message); srv = null; resolve(); });
    s.listen(FR.value.port, '127.0.0.1', () => { srv = s; console.log(`friend site on http://127.0.0.1:${FR.value.port} (reach it through the tunnel)`); resolve(); });
  });
}
function stopListener() {
  return new Promise((resolve) => { if (!srv) return resolve(); const s = srv; srv = null; s.close(() => resolve()); s.closeAllConnections?.(); });
}

/* ------------------------------------------------- end-of-day consolidation
   After consolidate_hour (local time, default 3 am) each friend's earlier days are reviewed by the local model,
   one friend at a time, only while no friend is waiting for a reply (friend-memory.js does the work). */
let consolidating = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function askModel(prompt) {
  let t = '';
  for await (const ev of chatImpl({ background: true, messages: [{ role: 'user', content: prompt }], params: { temperature: 0.2, top_p: 0.9, max_tokens: 1800, think: false }, signal: AbortSignal.timeout(900000) })) {
    if (ev.delta) t += ev.delta;
  }
  return t;
}
export async function consolidateAll({ includeToday = false } = {}) {
  if (consolidating) return { busy: true };
  if (!chatImpl || !readyImpl()) return { skipped: 'no model loaded' };
  consolidating = true;
  const done = [], failed = [];
  try {
    const upto = includeToday ? '9999-12-31' : FM.dayOf();
    for (const u of [...FR.value.users]) {
      let days = [];
      try { days = FM.pendingDays(u.id, upto); } catch { continue; }
      for (const day of days) {
        while (running > 0 || queue.length) await sleep(2000);   // friends' replies come first
        try {
          const r = await FM.consolidate(u.id, day, askModel);
          if (r) { done.push({ user: u.username, ...r }); audit('system', 'friend memory consolidated', `${u.username} · ${day} · +${r.added} ~${r.updated} -${r.removed}`); }
        } catch (err) { failed.push({ user: u.username, day, error: err.message }); }
      }
    }
  } finally { consolidating = false; FR.value.last_consolidation = new Date().toISOString(); FR.save(); }
  return { done, failed };
}
setInterval(() => {
  if (consolidating || new Date().getHours() < Number(FR.value.consolidate_hour ?? 3)) return;
  consolidateAll().catch(() => {});
}, 15 * 60e3).unref?.();

/* chat: ({ messages, params, signal }) => stream of { delta }; ready: () => boolean */
export function initFriends({ chat: c, ready }) {
  chatImpl = c; readyImpl = ready || readyImpl;
  if (FR.value.enabled) startListener().then(() => { if (FR.value.tunnel.autostart && (FR.value.tunnel.token || FR.value.tunnel.config)) { try { startTunnel(); } catch (e) { tunLog.push(e.message); } } });
}
export function shutdownFriends() { stopTunnel(); return stopListener(); }
