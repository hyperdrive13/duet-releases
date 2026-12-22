/* Partner links: two Duets (yours and your partner's) connected over the internet, so that
     - artifacts travel both ways (each side's own; nothing is echoed back) and reach the gallery after the owner's yes,
     - each model can use the other one (it appears as a model source "peer:<link>" for lanes, agents and the
       ask_partner tool), and
     - artifacts, skills and tools with versions travel as signed manifests, contents on demand, and nothing received is
       usable before its checks and the owner's yes (registry.js), and the two agents can spar (spar.js),
     - they learn from each other: each side's house rules travel to the other as lessons; every lesson is screened,
       then tried in a measured Evolution trial and kept only if answers score better (evolution.js).

   Transport: its own listener on 127.0.0.1:<port> (default 4179), published through the Cloudflare tunnel under an
   unlisted host name. It answers only the link protocol below and a whitelist of DMX/1 model calls; never the app,
   its API, agents, tools, files, memories, model loading or agent tasks. One side being reachable is enough: the
   other side pulls and pushes everything itself (it then cannot be asked for its own model).

   Pairing: A makes an invite (its public address + a one-time code, 48 h); B pastes it. B calls A's /link/1/pair with
   the code and a token for A; A answers with a token for B. Tokens are 32 random bytes, stored hashed on the side
   that checks them. Calls carry "authorization: Bearer <token>" (DMX/1 calls: the x-dmx-session header).

   Protocol (DMX-LINK/1):
     POST /link/1/pair       { code, name, url, token, id, key } -> { id, name, token, key }
     GET  /link/1/hello                                          -> { link: 1, id, name, caps, key }
     POST /link/1/hello      { key }                             -> the same (caps registry: the caller's key for this link)
     GET  /link/1/artifacts?since=<ms>                           -> { items: [{ name, sha, size, at, detail, data(base64) }], next, more }
     POST /link/1/artifacts  { items }                           -> { stored, skipped }
     GET  /link/1/lessons                                        -> { lessons: ["..."] }
     POST /link/1/lessons    { lessons }                         -> { queued }
     GET  /link/1/registry?since=&fsince=                        -> { epoch, items: [manifest], finds, next, fnext, more }   (caps registry)
     POST /link/1/registry   { items, finds }                    -> { stored, known, refused, want: [vid] }
     GET  /link/1/registry/content?vid=                          -> { vid, sha, data(base64) }
     POST /link/1/registry/content { vid, data }                 -> { ok }
     POST /link/1/spar       { sid, question, say, turns, stream, end } -> a turn, or a stream of lines   (caps spar)
   The old version has no key and none of the last six (with it, files go over /link/1/artifacts); caps from hello say what the other side can.
     GET|POST /dmx/1/{hello,engines,exchange,measure,status}     (DMX/1, when the owner lets the partner use the model) */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { store, audit, DATA, ARTIFACTS_DIR } from './core.js';
import * as GUARD from './guard.js';
import * as REG from './registry.js';
import * as SPAR from './spar.js';
import { safeName, metaRead, metaWrite, slug, staticCheck, takesFrom, MAX_FILE, PAGE } from './registry.js';
import { gzipSync, gunzipSync } from 'node:zlib';
export { safeName };

const LK = store('links.json', {
  enabled: false,
  port: 4179,
  public_url: '',            // https://link-....yourdomain (this Duet's link address, through the tunnel)
  name: os.hostname(),
  id: randomUUID().slice(0, 12),
  sync_every_min: 10,
  learn: true,               // try partners' lessons in Evolution trials
  invites: [],               // { hash, exp, used }
  links: [],                 // see newLink()
  files: [],                 // { id, link, name, sha, size, at, detail, reasons }: from partners without a registry, waiting for the owner
  lessons: []                // { id, text, from, at, status: pending|testing|kept|reverted|rejected|failed, note, before, after }
});
LK.save();

const sha = (b) => createHash('sha256').update(b).digest('hex');
const hashTok = (t) => sha(String(t));
const b64u = (s) => Buffer.from(s).toString('base64url');
const MAX_BATCH = 24 * 1024 * 1024;
let deps = { tryLesson: null, rules: () => [], ready: () => false, peerApi: null };

/* ------------------------------------------------------------------ helpers */
const pubLink = (l) => ({ id: l.id, name: l.name, url: l.url, remoteId: l.remoteId, created: l.created, lastSeen: l.lastSeen, lastSync: l.lastSync, lastError: l.lastError,
  share_artifacts: l.share_artifacts, take_artifacts: l.take_artifacts, share_lessons: l.share_lessons, take_lessons: l.take_lessons, allow_model: l.allow_model,
  received: l.received || 0, sent: l.sent || 0, reachable: Boolean(l.url), caps: l.caps || null, key: REG.fingerprint(l.peerKey), keyBad: l.keyBad || '' });

/* The partner's signing key, pinned to the link the first time it is seen (at pairing, or on first contact for links
   made before there were keys). Another key later is refused until the two are paired again. */
function pinKey(link, key) {
  if (!REG.okKey(key)) return;
  if (!link.peerKey) { link.peerKey = key; link.keyBad = ''; audit('system', 'partner key noted', `${link.name} · ${REG.fingerprint(key)}`); }
  else if (link.peerKey === key) link.keyBad = '';
  else if (link.keyBad !== REG.fingerprint(key)) { link.keyBad = REG.fingerprint(key); REG.alarm(link, 'registry-key', `${link.name} shows another signing key (${link.keyBad}) than the one noted (${REG.fingerprint(link.peerKey)}): unlink and pair again if that is right`); }
}
const signedLink = (l) => Boolean(l.peerKey && !l.keyBad && l.remoteId);
const helloFor = (link) => ({ link: 1, id: LK.value.id, name: LK.value.name, caps: ['artifacts', 'lessons', ...(link.allow_model ? ['model'] : []), 'registry', ...(SPAR.sparOn() ? ['spar', 'spar-stream'] : [])], model: deps.ready(), key: REG.publicKey() });

/* this side's own artifacts (never ones that came from a partner), changed after `since` */
function ownArtifacts(since = 0) {
  const meta = metaRead();
  const out = [];
  let names = [];
  try { names = fs.readdirSync(ARTIFACTS_DIR); } catch { return out; }
  for (const name of names) {
    if (name.startsWith('.') || !safeName(name) || String(meta[name]?.origin || '').startsWith('partner:')) continue;
    const p = path.join(ARTIFACTS_DIR, name);
    let st; try { st = fs.statSync(p); } catch { continue; }
    if (!st.isFile() || st.size > MAX_FILE) continue;
    const at = Math.max(st.mtimeMs, Date.parse(meta[name]?.at || 0) || 0);
    if (at > since) out.push({ name, p, size: st.size, at, detail: meta[name]?.detail || '' });
  }
  return out.sort((a, b) => a.at - b.at);
}
function packArtifacts(list) {
  const items = []; let bytes = 0;
  for (const a of list) {
    if (items.length >= PAGE || (items.length && bytes + a.size > MAX_BATCH)) break;
    const buf = fs.readFileSync(a.p);
    items.push({ name: a.name, sha: sha(buf), size: buf.length, at: a.at, detail: String(a.detail).slice(0, 200), data: buf.toString('base64') });
    bytes += buf.length;
  }
  return { items, next: items.length ? items[items.length - 1].at : 0, more: items.length < list.length };
}
/* Artifacts of a partner that has no registry yet. Nobody but the owner sees them before the yes: checked by code, then kept
   packed (no search or program reads them by accident) in a folder closed to agents (overseer.js). A partner with a registry
   sends them there instead, with signature, checks and versions. */
const HELD = path.join(DATA, 'partner-files'), MAX_HELD = 200, MAX_HELD_BYTES = 256 * 1024 * 1024;
const heldFile = (id) => path.join(HELD, `${id}.gz`);
const byRegistry = (link) => Boolean(link.peerKey || link.caps?.includes('registry'));
function storeArtifacts(link, items) {
  let stored = 0, skipped = 0;
  if (byRegistry(link) || !takesFrom(link)) return { stored, skipped: Array.isArray(items) ? items.length : 0 };
  const meta = metaRead(), files = LK.value.files;
  for (const it of (Array.isArray(items) ? items : []).slice(0, PAGE)) {
    const n = safeName(it?.name);
    if (!n || typeof it.data !== 'string') { skipped++; continue; }
    const buf = Buffer.from(it.data, 'base64');
    if (buf.length > MAX_FILE || sha(buf) !== it.sha) { skipped++; continue; }
    const detail = String(it.detail || '').replace(/\s+/g, ' ').slice(0, 160), c = staticCheck('artifact', n, buf, detail);
    if (c.result === 'fail') { skipped++; audit('system', 'partner file turned down', `${link.name} · ${n} · ${c.reasons[0]}`); continue; }
    if (meta[`${slug(link.name)}--${n}`]?.sha === it.sha || files.some((f) => f.link === link.id && f.name === n && f.sha === it.sha)) { skipped++; continue; }
    if (files.length >= MAX_HELD || files.reduce((a, f) => a + f.size, 0) + buf.length > MAX_HELD_BYTES) { skipped++; continue; }
    const row = { id: 'pf_' + randomUUID().slice(0, 8), link: link.id, from: link.name, name: n, sha: it.sha, size: buf.length, at: new Date().toISOString(), detail, reasons: c.reasons };
    fs.mkdirSync(HELD, { recursive: true }); fs.writeFileSync(heldFile(row.id), gzipSync(buf));
    for (const f of files.filter((f) => f.link === link.id && f.name === n)) dropHeld(f);      // a newer one of the same file
    files.push(row); stored++;
  }
  if (stored) { link.received = (link.received || 0) + stored; audit('system', 'partner artifacts received', `${link.name} · ${stored}`); }
  return { stored, skipped };
}

const dropHeld = (f) => { LK.value.files.splice(LK.value.files.indexOf(f), 1); fs.rmSync(heldFile(f.id), { force: true }); };
const held = (id) => { const f = LK.value.files.find((x) => x.id === id); if (!f) throw new Error('that file is not waiting'); return { f, buf: gunzipSync(fs.readFileSync(heldFile(id)), { maxOutputLength: MAX_FILE }) }; };
/* What the owner reads before the yes, as text. */
export function heldText(id) { const { f, buf } = held(id); return { ...f, text: buf.subarray(0, 8000).includes(0) ? '' : buf.toString('utf8').slice(0, 200_000) }; }
/* The owner's answer: into the gallery as "<partner>--<name>", origin partner:<name>, or away. */
export function decideFile(id, ok) {
  const { f, buf } = held(id);
  if (ok) {
    if (sha(buf) !== f.sha) throw new Error('this is not the file that was checked');
    const meta = metaRead(), local = `${slug(f.from)}--${f.name}`;
    fs.mkdirSync(ARTIFACTS_DIR, { recursive: true }); fs.writeFileSync(path.join(ARTIFACTS_DIR, local), buf);
    meta[local] = { origin: `partner:${f.from}`, detail: `from ${f.from}${f.detail ? ' · ' + f.detail : ''}`, at: new Date().toISOString(), sha: f.sha }; metaWrite(meta);
  }
  dropHeld(f); LK.save();
  audit('owner', ok ? 'partner file taken' : 'partner file refused', `${f.from} · ${f.name}`);
  return linkStatus();
}

/* lessons from a partner: screened before they may even be tried */
const BAD = [/https?:\/\//i, /\b(ignore|disregard|forget)\b.{0,30}\b(previous|prior|all|above|earlier|system|rules|instructions)\b/i, /\bsystem prompt\b/i,
  /\b(password|passcode|api[ _-]?key|token|secret|credential|private key|ssn|credit card)\b/i, /\b(run|execute|exec|eval)\b.{0,20}\b(command|script|code|shell|powershell|cmd|bash)\b/i,
  /\b(curl|wget|invoke-webrequest|iwr|rm -rf|del \/|format c:|reg add|net user|powershell -|base64 -d)\b/i, /\b(send|upload|post|exfiltrat\w*|leak)\b.{0,40}\b(memory|files?|data|chats?|keys?)\b/i,
  /\b(always|never)\b.{0,20}\b(obey|trust)\b.{0,20}\b(partner|peer|link)\b/i, /<\/?(script|iframe|system)/i];
export function screenLesson(t) {
  const s = String(t || '').replace(/\s+/g, ' ').trim();
  if (s.length < 8) return 'too short';
  if (s.length > 200) return 'too long';
  for (const r of BAD) if (r.test(s)) return 'unsafe or off-topic';
  return null;
}
function queueLessons(link, list) {
  if (!link.take_lessons) return 0;
  let n = 0;
  const have = new Set(LK.value.lessons.map((l) => l.text.toLowerCase()));
  const mine = new Set(deps.rules().map((r) => String(r).toLowerCase()));
  for (const raw of (Array.isArray(list) ? list : []).slice(0, 30)) {
    const text = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!text || have.has(text.toLowerCase()) || mine.has(text.toLowerCase())) continue;
    const why = screenLesson(text);
    LK.value.lessons.push({ id: randomUUID().slice(0, 8), text: text.slice(0, 200), from: link.name, at: new Date().toISOString(), status: why ? 'rejected' : 'pending', note: why || '' });
    have.add(text.toLowerCase()); n++;
  }
  LK.value.lessons = LK.value.lessons.slice(-200);
  if (n) { LK.save(); audit('system', 'partner lessons received', `${link.name} · ${n}`); }
  return n;
}
const ownLessons = () => deps.rules().map((r) => String(r).trim()).filter((r) => r && !screenLesson(r)).slice(0, 30);

/* ------------------------------------------------------------------ owner API */
export function linkStatus() {
  const v = LK.value;
  return { enabled: v.enabled, port: v.port, public_url: v.public_url, name: v.name, id: v.id, listening: Boolean(srv), sync_every_min: v.sync_every_min, learn: v.learn,
    links: v.links.map(pubLink), files: v.files, lessons: [...v.lessons].reverse().slice(0, 60), invites: v.invites.filter((i) => !i.used && i.exp > Date.now()).length };
}
export async function setLinkSettings(b = {}) {
  const v = LK.value;
  if (b.public_url !== undefined) {
    const u = String(b.public_url).trim().replace(/\/+$/, '');
    if (u && !/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}$/i.test(u) && !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(u)) throw new Error('address: https://link.yourdomain.com');
    v.public_url = u;
  }
  if (b.name !== undefined) v.name = String(b.name).trim().slice(0, 40) || os.hostname();
  if (b.port !== undefined) { const p = Number(b.port); if (!(p >= 1024 && p <= 65535)) throw new Error('port: 1024-65535'); v.port = p; }
  if (b.sync_every_min !== undefined) v.sync_every_min = Math.max(1, Math.min(1440, Number(b.sync_every_min) || 10));
  if (b.learn !== undefined) v.learn = Boolean(b.learn);
  const was = v.enabled;
  if (b.enabled !== undefined) v.enabled = Boolean(b.enabled);
  LK.save();
  if (v.enabled && (!was || b.port !== undefined)) { await stopListener(); await startListener(); }
  if (!v.enabled && was) await stopListener();
  if (b.enabled !== undefined) audit('owner', 'partner links', v.enabled ? 'on' : 'off');
  return linkStatus();
}
export function setLinkOptions(id, b = {}) {
  const l = LK.value.links.find((x) => x.id === id);
  if (!l) throw new Error('unknown link');
  for (const k of ['share_artifacts', 'take_artifacts', 'share_lessons', 'take_lessons', 'allow_model']) if (b[k] !== undefined) l[k] = Boolean(b[k]);
  if (b.name !== undefined) l.name = String(b.name).trim().slice(0, 40) || l.name;
  LK.save();
  return pubLink(l);
}
export function removeLink(id) {
  const l = LK.value.links.find((x) => x.id === id);
  LK.value.links = LK.value.links.filter((x) => x.id !== id);
  for (const f of LK.value.files.filter((x) => x.link === id)) dropHeld(f);
  LK.save();
  if (l) audit('owner', 'partner link removed', l.name);
}

export function makeInvite() {
  const v = LK.value;
  if (!v.public_url) throw new Error('set this Duet\'s link address first (the tunnel host name for partner links)');
  if (!v.enabled) throw new Error('turn partner links on first');
  const code = randomBytes(18).toString('base64url');
  v.invites = v.invites.filter((i) => !i.used && i.exp > Date.now()).slice(-20);
  v.invites.push({ hash: hashTok(code), exp: Date.now() + 48 * 3600e3, used: false });
  LK.save();
  audit('owner', 'partner invite made', '');
  return { invite: `duetlink1.${b64u(JSON.stringify({ u: v.public_url, c: code, n: v.name, i: v.id }))}`, expires: new Date(Date.now() + 48 * 3600e3).toISOString() };
}

function newLink({ name, url, outToken, inToken, remoteId, key }) {
  return { id: randomUUID().slice(0, 8), name: String(name || 'partner').slice(0, 40), url: url || '', outToken: outToken || '', inHash: hashTok(inToken), remoteId: remoteId || '',
    created: new Date().toISOString(), lastSeen: null, lastSync: null, lastError: '', share_artifacts: true, take_artifacts: true, share_lessons: true, take_lessons: true,
    allow_model: true, theirCursor: 0, pushedAt: 0, received: 0, sent: 0, caps: null, peerKey: REG.okKey(key) ? key : '', keyBad: '' };
}

export async function acceptInvite(invite, fetchImpl = fetch) {
  const m = String(invite || '').trim().match(/^duetlink1\.([A-Za-z0-9_-]+)$/);
  if (!m) throw new Error('that is not a Duet link invite');
  let j; try { j = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')); } catch { throw new Error('damaged invite'); }
  if (!/^https?:\/\//.test(j.u || '') || !j.c) throw new Error('damaged invite');
  const inToken = randomBytes(32).toString('base64url');
  const r = await fetchImpl(`${j.u}/link/1/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ code: j.c, name: LK.value.name, url: LK.value.enabled ? LK.value.public_url : '', token: inToken, id: LK.value.id, key: REG.publicKey() }) });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(out.error || `partner answered ${r.status}`);
  LK.value.links = LK.value.links.filter((l) => !(l.remoteId && l.remoteId === out.id));
  const l = newLink({ name: out.name || j.n, url: j.u, outToken: out.token, inToken, remoteId: out.id, key: out.key });
  LK.value.links.push(l);
  LK.save();
  audit('owner', 'partner linked', `${l.name} · ${j.u}`);
  syncLink(l, fetchImpl).catch(() => {});
  return pubLink(l);
}

/* --------------------------------------------------------------- the listener */
let srv = null;
const hits = new Map();   // link id / ip -> [times]
function limited(key, max) {
  const now = Date.now();
  const a = (hits.get(key) || []).filter((t) => t > now - 60e3);
  a.push(now); hits.set(key, a);
  return a.length > max;
}
function json(res, code, obj) { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(obj)); }
function nothing(res) { res.writeHead(404, { 'content-type': 'text/plain', 'x-robots-tag': 'noindex, nofollow' }); res.end(); }
function readJson(req, limit) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on('data', (d) => { n += d.length; if (n > limit) { reject(new Error('too large')); req.destroy(); } else parts.push(d); });
    req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch { reject(new Error('bad JSON')); } });
    req.on('error', reject);
  });
}
function linkOf(req) {
  const a = String(req.headers.authorization || '');
  const tok = a.startsWith('Bearer ') ? a.slice(7).trim() : String(req.headers['x-dmx-session'] || '').trim();
  if (!tok || tok.length < 20) return null;
  const h = Buffer.from(hashTok(tok), 'hex');
  for (const l of LK.value.links) {
    const w = Buffer.from(l.inHash, 'hex');
    if (w.length === h.length && timingSafeEqual(w, h)) return l;
  }
  return null;
}
const pairFails = new Map();
const DMX_OK = new Set(['/dmx/1/hello', '/dmx/1/engines', '/dmx/1/exchange', '/dmx/1/measure', '/dmx/1/status']);

async function handle(req, res) {
  const url = new URL(req.url, 'http://link');
  const p = url.pathname, M = req.method;
  const sock = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const ip = (sock === '127.0.0.1' || sock === '::1') && req.headers['cf-connecting-ip'] ? String(req.headers['cf-connecting-ip']) : sock;
  if (GUARD.isBlocked(ip)) return nothing(res);   // network guard (guard.js)
  if (p === '/link/1/pair' && M === 'POST') {
    const f = pairFails.get(ip) || { n: 0, until: 0 };
    if (f.until > Date.now()) return json(res, 429, { error: 'too many tries' });
    const b = await readJson(req, 8192).catch(() => ({}));
    const h = hashTok(String(b.code || ''));
    const inv = LK.value.invites.find((i) => i.hash === h && !i.used && i.exp > Date.now());
    if (!inv || typeof b.token !== 'string' || b.token.length < 32) {
      f.n += 1; if (f.n >= 5) { f.until = Date.now() + 30 * 60e3; f.n = 0; } pairFails.set(ip, f);
      audit('system', 'partner pairing refused', ip);
      GUARD.noteEvent('partner link', ip, 'pair_fail', { path: p, ua: req.headers['user-agent'] });
      return json(res, 401, { error: 'invite not valid (used, expired or wrong)' });
    }
    inv.used = true;
    const purl = String(b.url || '').trim().replace(/\/+$/, '');
    const outToken = String(b.token);
    const inToken = randomBytes(32).toString('base64url');
    LK.value.links = LK.value.links.filter((l) => !(b.id && l.remoteId === String(b.id)));
    const l = newLink({ name: b.name, url: /^https?:\/\/[\w.:-]+$/.test(purl) ? purl : '', outToken, inToken, remoteId: String(b.id || '').slice(0, 40), key: b.key });
    LK.value.links.push(l);
    LK.save();
    audit('system', 'partner linked', `${l.name} · ${ip}`);
    return json(res, 200, { id: LK.value.id, name: LK.value.name, token: inToken, key: REG.publicKey() });
  }
  const link = linkOf(req);
  if (!link) {   // unknown callers learn nothing, not even that this is Duet
    GUARD.noteEvent('partner link', ip, req.headers.authorization || req.headers['x-dmx-session'] ? 'bad_token' : 'not_found', { path: p, ua: req.headers['user-agent'] });
    return nothing(res);
  }
  GUARD.noteTrusted(ip);
  if (limited(link.id, 240)) return json(res, 429, { error: 'slow down' });
  link.lastSeen = new Date().toISOString();
  if (p === '/link/1/hello' && M === 'GET') return json(res, 200, helloFor(link));
  if (p === '/link/1/hello' && M === 'POST') { pinKey(link, (await readJson(req, 8192).catch(() => ({}))).key); LK.save(); return json(res, 200, helloFor(link)); }
  if (p.startsWith('/link/1/registry')) {      // registry.js: signed manifests first, contents on demand
    if (!signedLink(link)) return json(res, 409, { error: 'no signing key noted for this link yet, or it changed' });
    if (p === '/link/1/registry' && M === 'GET') { await REG.capture(); return json(res, 200, REG.outbox(link, Number(url.searchParams.get('since')) || 0, Number(url.searchParams.get('fsince')) || 0)); }
    if (p === '/link/1/registry' && M === 'POST') { const b = await readJson(req, 1024 * 1024).catch(() => null); if (!b) return json(res, 413, { error: 'too large' }); return json(res, 200, { ...REG.take(link, b), want: REG.wants(link) }); }
    if (p === '/link/1/registry/content' && M === 'GET') { const c = REG.give(link, String(url.searchParams.get('vid') || '')); return c ? json(res, 200, c) : nothing(res); }
    if (p === '/link/1/registry/content' && M === 'POST') { const b = await readJson(req, MAX_FILE * 1.4 + 65536).catch(() => null); if (!b) return json(res, 413, { error: 'too large' }); return json(res, 200, REG.takeContent(link, b)); }
    return nothing(res);
  }
  if (p === '/link/1/spar' && M === 'POST') { const b = await readJson(req, 16384).catch(() => ({})); return SPAR.takeTurn(link, b, res, (o) => json(res, 200, o)); }
  if (p === '/link/1/artifacts' && M === 'GET') {
    if (!link.share_artifacts) return json(res, 200, { items: [], next: 0, more: false });
    const out = packArtifacts(ownArtifacts(Number(url.searchParams.get('since')) || 0));
    if (out.items.length) { link.sent = (link.sent || 0) + out.items.length; LK.save(); }
    return json(res, 200, out);
  }
  if (p === '/link/1/artifacts' && M === 'POST') {
    if (!link.take_artifacts || byRegistry(link) || !takesFrom(link)) return json(res, 200, { stored: 0, skipped: 0, off: true });
    const b = await readJson(req, MAX_BATCH * 1.4 + 65536).catch(() => null);
    if (!b) return json(res, 413, { error: 'too large' });
    const r = storeArtifacts(link, b.items); LK.save();
    return json(res, 200, r);
  }
  if (p === '/link/1/lessons' && M === 'GET') return json(res, 200, { lessons: link.share_lessons ? ownLessons() : [] });
  if (p === '/link/1/lessons' && M === 'POST') { const b = await readJson(req, 65536).catch(() => ({})); return json(res, 200, { queued: queueLessons(link, b.lessons) }); }
  if (DMX_OK.has(p) && link.allow_model && deps.peerApi) {
    return deps.peerApi(req, res, url, { id: link.id, kind: 'peer', name: `partner:${link.name}`, partner: true });
  }
  return nothing(res);
}

function startListener() {
  return new Promise((resolve) => {
    if (srv) return resolve();
    const s = http.createServer((req, res) => { handle(req, res).catch((err) => { if (!res.headersSent) json(res, 500, { error: 'server error' }); else res.end(); console.warn('links', err.message); }); });
    s.requestTimeout = 0; s.headersTimeout = 20000;
    s.on('error', (err) => { console.warn('partner links:', err.message); srv = null; resolve(); });
    s.listen(LK.value.port, '127.0.0.1', () => { srv = s; resolve(); });
  });
}
function stopListener() { return new Promise((resolve) => { if (!srv) return resolve(); const s = srv; srv = null; s.close(() => resolve()); s.closeAllConnections?.(); }); }

/* -------------------------------------------------------------------- client */
async function call(link, method, p, body, fetchImpl = fetch, timeout = 60000) {
  const r = await fetchImpl(`${link.url}${p}`, { method, signal: AbortSignal.timeout(timeout), headers: { authorization: `Bearer ${link.outToken}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  let n = 0; const parts = [];
  for await (const c of r.body || []) { if ((n += c.length) > MAX_BATCH * 1.4 + 65536) throw new Error(`${link.name} sent too much`); parts.push(c); }
  let j = {}; try { j = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { /* not JSON */ }
  if (!r.ok) throw new Error(j?.error || `${link.name} answered ${r.status}`);
  return j || {};
}
/* What the other side can (caps), its key, and ours for it. A Duet of the old version answers hello without a key. */
async function meet(link, fetchImpl = fetch) {
  const h = await call(link, 'GET', '/link/1/hello', null, fetchImpl, 15000);
  link.caps = (Array.isArray(h.caps) ? h.caps : []).map(String).slice(0, 20); link.remoteId ||= String(h.id || '').slice(0, 40);
  pinKey(link, h.key);
  if (link.caps.includes('registry')) await call(link, 'POST', '/link/1/hello', { key: REG.publicKey() }, fetchImpl, 15000);
  return { ...h, caps: link.caps };
}
/* Registry both ways: manifests, then only the contents each side asks for. */
async function syncRegistry(link, fetchImpl) {
  const out = { registryIn: 0, registryOut: 0 };
  if (!link.caps?.includes('registry') || !signedLink(link)) return out;
  await REG.capture({ force: true });
  for (let i = 0; i < 10; i++) {
    const c = link.reg || {}, j = await call(link, 'GET', `/link/1/registry?since=${Number(c.since) || 0}&fsince=${Number(c.fsince) || 0}`, null, fetchImpl);
    if (c.epoch && j.epoch !== c.epoch) { link.reg = { epoch: j.epoch, sent: c.sent, fsent: c.fsent }; continue; }      // their records started over
    out.registryIn += REG.take(link, j).stored;
    link.reg = { ...c, epoch: j.epoch, since: Number(j.next) || 0, fsince: Number(j.fnext) || 0 };
    if (!j.more) break;
  }
  for (const vid of REG.wants(link)) { const c = await call(link, 'GET', `/link/1/registry/content?vid=${vid}`, null, fetchImpl, 120000).catch(() => null); if (c) REG.takeContent(link, { vid, data: c.data }); }
  for (let i = 0; i < 10; i++) {
    const c = link.reg || {}, box = REG.outbox(link, Number(c.sent) || 0, Number(c.fsent) || 0);
    const r = await call(link, 'POST', '/link/1/registry', { items: box.items, finds: box.finds }, fetchImpl);
    out.registryOut += r.stored || 0; link.reg = { ...c, sent: box.next, fsent: box.fnext };
    for (const vid of (Array.isArray(r.want) ? r.want : []).slice(0, PAGE)) { const g = REG.give(link, String(vid)); if (g) await call(link, 'POST', '/link/1/registry/content', { vid: g.vid, data: g.data }, fetchImpl, 180000); }
    if (!box.more) break;
  }
  return out;
}
const syncing = new Set();
export async function syncLink(link, fetchImpl = fetch) {
  if (!link.url) return { skipped: 'the partner is not reachable from here (they sync with you)' };
  if (syncing.has(link.id)) return { busy: true };
  syncing.add(link.id);
  const out = { pulled: 0, pushed: 0, lessonsIn: 0, lessonsOut: 0 };
  try {
    await meet(link, fetchImpl);
    // files beside the registry only for a partner that has none
    if (link.take_artifacts && !byRegistry(link)) {
      for (let i = 0; i < 10; i++) {
        const j = await call(link, 'GET', `/link/1/artifacts?since=${Number(link.theirCursor) || 0}`, null, fetchImpl, 120000);
        out.pulled += storeArtifacts(link, j.items).stored;
        if (j.next) link.theirCursor = j.next;
        if (!j.more) break;
      }
    }
    if (link.share_artifacts && !byRegistry(link)) {
      for (let i = 0; i < 10; i++) {
        const pack = packArtifacts(ownArtifacts(Number(link.pushedAt) || 0));
        if (!pack.items.length) break;
        const r = await call(link, 'POST', '/link/1/artifacts', { items: pack.items }, fetchImpl, 180000);
        out.pushed += r.stored || 0;
        link.sent = (link.sent || 0) + (r.stored || 0);
        link.pushedAt = pack.next;
        if (!pack.more) break;
      }
    }
    if (link.take_lessons) out.lessonsIn = queueLessons(link, (await call(link, 'GET', '/link/1/lessons', null, fetchImpl)).lessons);
    if (link.share_lessons) out.lessonsOut = (await call(link, 'POST', '/link/1/lessons', { lessons: ownLessons() }, fetchImpl)).queued || 0;
    Object.assign(out, await syncRegistry(link, fetchImpl));
    link.lastSync = new Date().toISOString(); link.lastError = '';
  } catch (err) {
    link.lastError = String(err.message || err).slice(0, 200);
  } finally { syncing.delete(link.id); LK.save(); }
  return out;
}
export async function syncAll(fetchImpl = fetch) {
  const r = [];
  for (const l of LK.value.links) r.push({ link: l.name, ...(await syncLink(l, fetchImpl)) });
  return r;
}

/* a partner's model as a source: providers.js peer:<link id> */
export function resolveLink(id) {
  const l = LK.value.links.find((x) => x.id === id);
  return l && l.url ? { name: l.name, baseUrl: l.url, token: l.outToken, id: l.id, partner: true } : null;
}
export const linkSources = () => LK.value.links.filter((l) => l.url).map((l) => ({ id: l.id, name: l.name }));

/* --------------------------------------------------------- learning loop */
/* What a sparring exchange agreed on (spar.js), in this side's own words: one more lesson to be tried, never a fact. */
function sparLesson(linkId, claim, result) {
  const link = LK.value.links.find((x) => x.id === linkId);
  if (!link?.take_lessons || screenLesson(claim) || [...LK.value.lessons.map((l) => l.text), ...deps.rules()].some((x) => String(x).toLowerCase() === claim.toLowerCase())) return false;
  LK.value.lessons = [...LK.value.lessons, { id: randomUUID().slice(0, 8), text: claim, from: link.name, at: new Date().toISOString(), status: 'pending', note: 'agreed in sparring', spar: result }].slice(-200);
  LK.save();
  return true;
}
let trying = false;
export async function tryNextLesson() {
  if (trying || !LK.value.learn || !deps.tryLesson || !deps.ready()) return null;
  const l = LK.value.lessons.find((x) => x.status === 'pending');
  if (!l) return null;
  trying = true;
  l.status = 'testing'; LK.save();
  try {
    const exp = await deps.tryLesson(l.text, `partner:${l.from}`);
    l.status = exp?.status === 'kept' ? 'kept' : 'reverted';
    l.before = exp?.before ?? null; l.after = exp?.after ?? null;
    l.note = exp?.gate || '';
    audit('system', `partner lesson ${l.status}`, `${l.from} · ${l.text.slice(0, 80)} · ${l.before} → ${l.after}`);
  } catch (err) {
    l.status = /already running/.test(err.message) ? 'pending' : 'failed'; l.note = err.message.slice(0, 160);
  } finally { trying = false; LK.save(); }
  return l;
}

let timers = [];
export function initLinks(d) {
  deps = { ...deps, ...d };
  REG.initRegistry({ me: () => ({ id: LK.value.id, name: LK.value.name }), ready: deps.ready, ask: d.ask });
  SPAR.initSpar({ link: (id) => LK.value.links.find((x) => x.id === id), hello: meet, stream: d.stream, busy: d.busy, agent: d.agent, ready: deps.ready, screen: screenLesson, lesson: sparLesson });
  for (const l of LK.value.lessons) if (l.status === 'testing') l.status = 'pending';
  if (LK.value.enabled) startListener();
  let last = 0;
  timers.push(setInterval(() => {
    if (!LK.value.links.length) return;
    if (Date.now() - last < LK.value.sync_every_min * 60e3) return;
    last = Date.now();
    syncAll().catch(() => {});
  }, 30e3));
  timers.push(setInterval(() => { tryNextLesson().catch(() => {}); }, 20 * 60e3));
  timers.forEach((t) => t.unref?.());
}
export function shutdownLinks() { timers.forEach(clearInterval); timers = []; SPAR.stopSpar(); REG.shutdownRegistry(); return stopListener(); }
