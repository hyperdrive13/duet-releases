// Vendored from EXO packages/nexus/index.js (NEXUS/1 reference library 0.2.0). Keep in sync; spec: EXO docs/NEXUS.md.
'use strict';
/**
 * NEXUS/1 reference library 0.2. Zero dependencies (node:crypto: Ed25519 signatures, X25519 + HKDF-SHA256 +
 * AES-256-GCM end-to-end encryption). CommonJS so Duet (Electron, CommonJS) and EXO (ESM) load the same file.
 * Spec: EXO docs/NEXUS.md.
 */
const crypto = require('crypto');

const NEXUS_VERSION = 1;
const LIB_VERSION = '0.2.0';
const MAX_ENVELOPE_BYTES = 256 * 1024;
const MAX_SKEW_MS = 120000;
const MAX_TTL_MS = 10 * 60000;
const INVITE_MAX_TTL_MS = 30 * 60000;
const ENC_ALG = 'x25519-hkdf-sha256-aes-256-gcm';

/** Message type -> scope a peer must hold. Types not listed are rejected. */
const TYPE_SCOPES = {
  'ping': 'presence', 'capabilities': 'presence', 'peer.revoke': 'presence', 'peer.keyupdate': 'presence',
  'chat.message': 'chat', 'room.message': 'chat',
  'knowledge.share': 'knowledge.share',
  'task.propose': 'task.propose', 'task.accept': 'task.propose', 'task.reject': 'task.propose',
  'task.progress': 'task.propose', 'task.result': 'task.propose', 'task.cancel': 'task.propose',
  'inference.request': 'compute.inference', 'inference.result': 'compute.inference',
};
/** Types that may travel without encryption (they carry only public key material or nothing). */
const PLAINTEXT_OK = new Set(['ping', 'peer.revoke', 'peer.keyupdate']);
const ALL_SCOPES = ['presence', 'chat', 'knowledge.share', 'task.propose', 'compute.inference'];

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest();

function canonical(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('non-finite number'); return JSON.stringify(v); }
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (typeof v === 'object') return '{' + Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
  throw new Error('unsupported type ' + typeof v);
}

function peerIdFromPublicKey(pubB64u) { return 'nx1_' + b64u(sha256(Buffer.from(pubB64u, 'base64url'))).slice(0, 32); }
const keyId = (encPub) => b64u(sha256(Buffer.from(encPub, 'base64url'))).slice(0, 16);

function newEncKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const pub = b64u(publicKey.export({ type: 'spki', format: 'der' }));
  return { kid: keyId(pub), publicKey: pub, privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }), created: Date.now() };
}

/** Installation identity: Ed25519 signing key + X25519 encryption key(s). Keep it in protected storage. */
function generateIdentity(name) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const pub = b64u(publicKey.export({ type: 'spki', format: 'der' }));
  return { peerId: peerIdFromPublicKey(pub), name: String(name || ''), publicKey: pub, privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }), encKeys: [newEncKey()] };
}
/** Adds an encryption key to an identity created by library 0.1 (no encKeys). Returns true when changed. */
function upgradeIdentity(id) { if (Array.isArray(id.encKeys) && id.encKeys.length) return false; id.encKeys = [newEncKey()]; return true; }
const currentEnc = (id) => id.encKeys[id.encKeys.length - 1];

/**
 * Key rotation hook: makes a new encryption key current. Old private keys are kept (keepOld most recent) so messages
 * already in flight still decrypt. Returns the new public key; announce it with a peer.keyupdate message.
 */
function rotateEncryptionKey(id, keepOld = 2) {
  id.encKeys.push(newEncKey());
  while (id.encKeys.length > keepOld + 1) id.encKeys.shift();
  const k = currentEnc(id);
  return { kid: k.kid, encPublicKey: k.publicKey };
}

const pubKeyObj = (pub) => crypto.createPublicKey({ key: Buffer.from(pub, 'base64url'), format: 'der', type: 'spki' });

function sas(pubA, pubB) {
  const h = sha256([pubA, pubB].sort().join('|'));
  return String(h.readUInt32BE(0) % 1000000).padStart(6, '0');
}

/** Header fields bound into both the AEAD tag (as AAD) and the signature. */
const header = (env) => ({ v: env.v, id: env.id, type: env.type, from: env.from, to: env.to, ts: env.ts, exp: env.exp, nonce: env.nonce, scope: env.scope, room: env.room, corr: env.corr });

function deriveKey(shared, epk, recipientPub, h) {
  return Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.from(epk + '|' + recipientPub), Buffer.from('nexus1-e2e|' + h.from + '|' + h.to + '|' + h.id), 32));
}

/** Encrypts body for the recipient's X25519 key with a fresh ephemeral key (sender-side forward secrecy). */
function encryptBody(h, body, recipient) {
  const eph = crypto.generateKeyPairSync('x25519');
  const epk = b64u(eph.publicKey.export({ type: 'spki', format: 'der' }));
  const shared = crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: pubKeyObj(recipient.encPublicKey) });
  const key = deriveKey(shared, epk, recipient.encPublicKey, h);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(canonical(h)));
  const ct = Buffer.concat([c.update(Buffer.from(canonical(body === undefined ? {} : body))), c.final()]);
  return { enc: { alg: ENC_ALG, kid: recipient.encKid || keyId(recipient.encPublicKey), epk, iv: b64u(iv), ct: b64u(ct), tag: b64u(c.getAuthTag()) } };
}

/** Decrypts an envelope body addressed to identity. Throws on any mismatch (wrong key, tampering). */
function decryptBody(env, identity) {
  const e = env.body && env.body.enc;
  if (!e || e.alg !== ENC_ALG) throw new Error('unsupported encryption');
  const k = identity.encKeys.find((x) => x.kid === e.kid);
  if (!k) throw new Error('unknown key id');
  const h = header(env);
  const shared = crypto.diffieHellman({ privateKey: crypto.createPrivateKey(k.privateKeyPem), publicKey: pubKeyObj(e.epk) });
  const d = crypto.createDecipheriv('aes-256-gcm', deriveKey(shared, e.epk, k.publicKey, h), Buffer.from(e.iv, 'base64url'));
  d.setAAD(Buffer.from(canonical(h)));
  d.setAuthTag(Buffer.from(e.tag, 'base64url'));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(e.ct, 'base64url')), d.final()]).toString('utf8'));
}

/**
 * Builds and signs an envelope. When recipient (with encPublicKey) is given, the body is encrypted first and the
 * signature covers the ciphertext (encrypt-then-sign); the AEAD also authenticates the header.
 */
function seal(identity, { type, to, body, scope, room, corr, ttlMs, now, recipient }) {
  const ts = now != null ? now : Date.now();
  const env = {
    v: NEXUS_VERSION, id: crypto.randomUUID(), type, from: identity.peerId, to, ts,
    exp: ts + Math.min(ttlMs || 120000, MAX_TTL_MS), nonce: b64u(crypto.randomBytes(16)),
    scope: scope || TYPE_SCOPES[type], room: room || undefined, corr: corr || undefined,
  };
  env.body = recipient && recipient.encPublicKey ? encryptBody(header(env), body, recipient) : (body === undefined ? {} : body);
  env.sig = b64u(crypto.sign(null, Buffer.from(canonical(env)), crypto.createPrivateKey(identity.privateKeyPem)));
  return env;
}

function checkSig(env, pub) {
  const { sig, ...rest } = env;
  if (typeof sig !== 'string') return false;
  try { return crypto.verify(null, Buffer.from(canonical(rest)), pubKeyObj(pub), Buffer.from(sig, 'base64url')); } catch { return false; }
}

/** In-memory replay guard. Durable stores implement the same check(env, now). */
class ReplayGuard {
  constructor() { this.seen = new Map(); }
  check(env, now) {
    for (const [k, exp] of this.seen) if (exp < now) this.seen.delete(k);
    const k = env.from + '|' + env.id;
    if (this.seen.has(k)) return false;
    this.seen.set(k, env.exp + MAX_SKEW_MS);
    return true;
  }
}

/** In-memory peer registry. Durable stores implement get/list/upsert/setState/remove. */
class PeerRegistry {
  constructor(opts = {}) { this.peers = new Map(); this.save = opts.save || (() => {}); if (opts.load) for (const p of opts.load() || []) this.peers.set(p.peerId, p); }
  get(id) { return this.peers.get(id) || null; }
  list() { return [...this.peers.values()]; }
  upsert(p) { const cur = this.peers.get(p.peerId) || {}; const next = { ...cur, ...p, updated: Date.now() }; this.peers.set(p.peerId, next); this.save(this.list()); return next; }
  setState(id, state) { const p = this.get(id); if (!p) throw new Error('unknown peer'); return this.upsert({ peerId: id, state }); }
  remove(id) { const ok = this.peers.delete(id); this.save(this.list()); return ok; }
}

/** In-memory invite store. Durable stores implement add/findByHash/markUsed. */
class InviteStore {
  constructor() { this.items = []; }
  add(rec) { this.items.push(rec); }
  findByHash(h) { return this.items.find((i) => i.codeHash === h) || null; }
  markUsed(h) { const i = this.findByHash(h); if (i) i.used = true; }
}

/**
 * Verifies an inbound envelope: size, shape, version, recipient, peer trusted, signature, time window, scope,
 * encryption policy, replay. Returns { ok: true, peer } or { ok: false, code, error }.
 */
function verifyEnvelope(env, ctx) {
  const now = ctx.now != null ? ctx.now : Date.now();
  const fail = (code, error) => ({ ok: false, code, error });
  let size;
  try { size = Buffer.byteLength(JSON.stringify(env)); } catch { return fail('malformed', 'not JSON-serializable'); }
  if (size > MAX_ENVELOPE_BYTES) return fail('too_large', size + ' bytes');
  if (!env || typeof env !== 'object' || typeof env.id !== 'string' || typeof env.from !== 'string' || typeof env.type !== 'string' || typeof env.ts !== 'number' || typeof env.exp !== 'number') return fail('malformed', 'missing fields');
  if (env.v !== NEXUS_VERSION) return fail('version', 'unsupported version ' + env.v);
  if (env.to !== ctx.self.peerId) return fail('wrong_recipient', 'not addressed to this node');
  const peer = ctx.registry.get(env.from);
  if (!peer) return fail('unknown_peer', 'sender not enrolled');
  if (peer.state !== 'trusted') return fail('not_trusted', 'peer is ' + peer.state);
  if (!checkSig(env, peer.publicKey)) return fail('bad_signature', 'signature does not verify');
  if (Math.abs(now - env.ts) > MAX_SKEW_MS) return fail('clock_skew', 'timestamp outside window');
  if (env.exp < now || env.exp - env.ts > MAX_TTL_MS) return fail('expired', 'expired or ttl too long');
  const need = TYPE_SCOPES[env.type];
  if (!need) return fail('unknown_type', env.type);
  if (env.scope !== need || !(peer.scopes || []).includes(need)) return fail('scope_denied', 'peer lacks ' + need);
  const encrypted = !!(env.body && env.body.enc);
  if (!encrypted && ctx.requireEncryption !== false && !PLAINTEXT_OK.has(env.type)) return fail('plaintext_refused', 'message must be encrypted');
  if (!ctx.replay.check(env, now)) return fail('replay', 'duplicate message id');
  return { ok: true, peer };
}

function createInvite(identity, { endpoint, ttlMs, scopes, now }) {
  const t = now != null ? now : Date.now();
  const code = b64u(crypto.randomBytes(16));
  const enc = identity.encKeys && identity.encKeys.length ? currentEnc(identity) : null;
  const invite = { v: NEXUS_VERSION, inviter: identity.peerId, name: identity.name, pub: identity.publicKey, encPub: enc ? enc.publicKey : undefined, endpoint, scopes: scopes || ['presence', 'chat'], exp: t + Math.min(ttlMs || 15 * 60000, INVITE_MAX_TTL_MS), code };
  return { text: 'nexus1:' + b64u(Buffer.from(JSON.stringify(invite))), record: { codeHash: b64u(sha256(code)), exp: invite.exp, used: false, scopes: invite.scopes, code } };
}
function parseInvite(text) {
  if (typeof text !== 'string' || !text.trim().startsWith('nexus1:')) throw new Error('not a NEXUS invite');
  const inv = JSON.parse(Buffer.from(text.trim().slice(7), 'base64url').toString('utf8'));
  if (inv.v !== NEXUS_VERSION || peerIdFromPublicKey(inv.pub) !== inv.inviter) throw new Error('invite identity mismatch');
  return inv;
}
const pairProof = (code, joinerPub, inviterId) => b64u(crypto.createHmac('sha256', code).update(joinerPub + '|' + inviterId).digest());

function pairRequest(identity, invite, endpoint) {
  const enc = identity.encKeys && identity.encKeys.length ? currentEnc(identity) : null;
  const body = { pub: identity.publicKey, encPub: enc ? enc.publicKey : undefined, name: identity.name, endpoint, proof: pairProof(invite.code, identity.publicKey, invite.inviter), codeHash: b64u(sha256(invite.code)) };
  return seal(identity, { type: 'pair.request', to: invite.inviter, body, scope: 'pair' });
}

/** Inviter side. Success adds the joiner as pending_owner; the owner must approve before other messages count. */
function acceptPairRequest(self, invites, registry, env, now) {
  const t = now != null ? now : Date.now();
  if (!env || env.type !== 'pair.request' || env.to !== self.peerId || !env.body) return { ok: false, code: 'malformed' };
  const b = env.body;
  if (typeof b.pub !== 'string' || peerIdFromPublicKey(b.pub) !== env.from) return { ok: false, code: 'identity_mismatch' };
  if (!checkSig(env, b.pub)) return { ok: false, code: 'bad_signature' };
  if (Math.abs(t - env.ts) > MAX_SKEW_MS || env.exp < t) return { ok: false, code: 'expired' };
  const inv = invites.findByHash(String(b.codeHash));
  if (!inv) return { ok: false, code: 'unknown_invite' };
  if (inv.used) return { ok: false, code: 'invite_used' };
  if (inv.exp < t) return { ok: false, code: 'invite_expired' };
  const want = Buffer.from(pairProof(inv.code, b.pub, self.peerId)), got = Buffer.from(String(b.proof));
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return { ok: false, code: 'bad_proof' };
  invites.markUsed(inv.codeHash);
  const peer = registry.upsert({ peerId: env.from, name: String(b.name || ''), publicKey: b.pub, encPublicKey: b.encPub || null, encKid: b.encPub ? keyId(b.encPub) : null, endpoint: b.endpoint, state: 'pending_owner', scopes: inv.scopes, sas: sas(self.publicKey, b.pub) });
  return { ok: true, peer };
}

/**
 * A NEXUS node: HTTP inbox handler + signed, encrypted sends. Transport: POST <endpoint>/nexus/v1/inbox over LAN or
 * Tailscale. Stores (registry, replay, invites) are pluggable so apps can persist them.
 */
class NexusNode {
  constructor({ identity, registry, replay, invites, onMessage, onAudit, fetchImpl, requireEncryption }) {
    upgradeIdentity(identity);
    this.identity = identity; this.registry = registry || new PeerRegistry(); this.replay = replay || new ReplayGuard();
    this.invites = invites || new InviteStore(); this.onMessage = onMessage || (() => {}); this.onAudit = onAudit || (() => {});
    this.fetch = fetchImpl || globalThis.fetch; this.audit = []; this.requireEncryption = requireEncryption !== false;
  }
  log(a) { const r = { t: Date.now(), ...a }; this.audit.push(r); if (this.audit.length > 500) this.audit.shift(); this.onAudit(r); }
  invite(endpoint, opts = {}) { const inv = createInvite(this.identity, { endpoint, ...opts }); this.invites.add(inv.record); return inv.text; }
  async join(inviteText, myEndpoint) {
    const inv = parseInvite(inviteText);
    if (inv.exp < Date.now()) throw new Error('invite expired');
    this.registry.upsert({ peerId: inv.inviter, name: inv.name, publicKey: inv.pub, encPublicKey: inv.encPub || null, encKid: inv.encPub ? keyId(inv.encPub) : null, endpoint: inv.endpoint, state: 'pending_owner', scopes: inv.scopes, sas: sas(this.identity.publicKey, inv.pub) });
    const r = await this.post(inv.endpoint, pairRequest(this.identity, inv, myEndpoint));
    return { inviter: inv.inviter, sas: sas(this.identity.publicKey, inv.pub), response: r };
  }
  approve(peerId, scopes) { const p = this.registry.setState(peerId, 'trusted'); return scopes ? this.registry.upsert({ peerId, scopes }) : p; }
  revoke(peerId) { return this.registry.setState(peerId, 'revoked'); }
  async post(endpoint, env) {
    const url = endpoint.replace(/\/$/, '') + '/nexus/v1/inbox';
    const once = () => this.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(env), signal: AbortSignal.timeout(15000) });
    let r, retried = false;
    try { r = await once(); } catch (e) {
      // A kept-alive connection to a peer that restarted fails before any response. Resending is safe: the receiver
      // drops duplicates by (from, id), so a 409 on the retry means the first attempt was delivered.
      const code = e && e.cause && e.cause.code;
      if (code !== 'UND_ERR_SOCKET' && code !== 'ECONNRESET') throw e;
      r = await once(); retried = true;
    }
    const j = await r.json().catch(() => ({}));
    if (retried && r.status === 409) return { status: 200, ok: true, duplicate: true };
    return { status: r.status, ...j };
  }
  async send(peerId, type, body, opts = {}) {
    const p = this.registry.get(peerId);
    if (!p || p.state !== 'trusted') throw new Error('peer not trusted: ' + peerId);
    const encrypt = opts.encrypt !== false && !!p.encPublicKey;
    if (!encrypt && this.requireEncryption && !PLAINTEXT_OK.has(type)) throw new Error('peer has no encryption key; refusing to send ' + type + ' in plaintext');
    const env = seal(this.identity, { type, to: peerId, body, room: opts.room, corr: opts.corr, ttlMs: opts.ttlMs, recipient: encrypt ? p : undefined });
    this.log({ dir: 'out', type, peer: peerId, id: env.id, encrypted: encrypt });
    return this.post(p.endpoint, env);
  }
  async sendRoom(room, members, body) {
    const out = {};
    for (const m of members) if (m !== this.identity.peerId) out[m] = await this.send(m, 'room.message', body, { room }).catch((e) => ({ status: 0, error: e.message }));
    return out;
  }
  /** Rotates this node's encryption key and tells every trusted peer (signed peer.keyupdate). */
  async rotateKey() {
    const k = rotateEncryptionKey(this.identity);
    const results = {};
    for (const p of this.registry.list()) if (p.state === 'trusted') results[p.peerId] = await this.send(p.peerId, 'peer.keyupdate', k, { encrypt: false }).catch((e) => ({ status: 0, error: e.message }));
    return { ...k, results };
  }
  receive(env) {
    if (env && env.type === 'pair.request') {
      const r = acceptPairRequest(this.identity, this.invites, this.registry, env);
      this.log({ dir: 'in', type: 'pair.request', peer: env.from, ok: r.ok, code: r.code });
      return r.ok ? { status: 202, body: { state: 'pending_owner', sas: r.peer.sas, peerId: this.identity.peerId } } : { status: 403, body: { error: r.code } };
    }
    const v = verifyEnvelope(env, { self: this.identity, registry: this.registry, replay: this.replay, requireEncryption: this.requireEncryption });
    if (!v.ok) { this.log({ dir: 'in', type: env && env.type, peer: env && env.from, ok: false, code: v.code }); return { status: v.code === 'replay' ? 409 : v.code === 'too_large' ? 413 : 403, body: { error: v.code } }; }
    let body = env.body;
    if (body && body.enc) {
      try { body = decryptBody(env, this.identity); }
      catch (e) { this.log({ dir: 'in', type: env.type, peer: env.from, ok: false, code: 'decrypt_failed' }); return { status: 403, body: { error: 'decrypt_failed' } }; }
    }
    this.log({ dir: 'in', type: env.type, peer: env.from, ok: true, id: env.id, encrypted: !!(env.body && env.body.enc) });
    if (env.type === 'peer.revoke') this.registry.setState(env.from, 'revoked');
    else if (env.type === 'peer.keyupdate') {
      if (typeof body.encPublicKey !== 'string' || keyId(body.encPublicKey) !== body.kid) return { status: 400, body: { error: 'bad_keyupdate' } };
      this.registry.upsert({ peerId: env.from, encPublicKey: body.encPublicKey, encKid: body.kid });
    } else this.onMessage({ ...env, body }, v.peer);
    return { status: 200, body: { ok: true, id: env.id } };
  }
  handler() {
    return (req, res) => {
      const send = (s, b) => { if (!res.headersSent) { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); } };
      if (req.method !== 'POST' || req.url !== '/nexus/v1/inbox') return send(404, { error: 'not found' });
      let size = 0; const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > MAX_ENVELOPE_BYTES) { send(413, { error: 'too_large' }); req.destroy(); } else chunks.push(c); });
      req.on('end', () => {
        if (res.headersSent) return;
        let env; try { env = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(400, { error: 'malformed' }); }
        const r = this.receive(env); send(r.status, r.body);
      });
    };
  }
}

/** Hosts a NEXUS listener may bind to without the app's explicit LAN opt-in. Wildcards are never allowed. */
function bindCheck(host, allowLan) {
  if (!host || host === '0.0.0.0' || host === '::' || host === '[::]') return 'NEXUS will not bind to all interfaces; use 127.0.0.1 or a specific LAN/Tailscale address';
  if (host === '127.0.0.1' || host === 'localhost' || host === '::1') return null;
  return allowLan ? null : 'binding to ' + host + ' needs LAN access turned on';
}

module.exports = {
  NEXUS_VERSION, LIB_VERSION, MAX_ENVELOPE_BYTES, MAX_SKEW_MS, MAX_TTL_MS, TYPE_SCOPES, ALL_SCOPES, ENC_ALG, PLAINTEXT_OK,
  canonical, generateIdentity, upgradeIdentity, rotateEncryptionKey, peerIdFromPublicKey, keyId, sas, seal, encryptBody, decryptBody,
  verifyEnvelope, ReplayGuard, PeerRegistry, InviteStore, createInvite, parseInvite, pairRequest, acceptPairRequest, NexusNode, bindCheck,
};
