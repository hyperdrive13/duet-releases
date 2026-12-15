'use strict';
/**
 * NEXUS peer for Duet (branch nexus-integration): enroll partners (EXO/SERAVEX or other Duets) and exchange signed,
 * end-to-end encrypted, scoped messages directly. Identity, partner list, pending invites and the replay cache live in
 * the folder you pass (Duet's userData\nexus), never in the repo. Secret files are limited to the current user (icacls).
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');
const nx = require('./nexus/protocol');

/** Windows: drop inherited ACEs and grant only the current user. Elsewhere: chmod 600. Returns true when applied. */
function protectFile(file) {
  try {
    if (process.platform === 'win32') {
      const user = process.env.USERNAME;
      if (!user) return false;
      execFileSync('icacls', [file, '/inheritance:r', '/grant:r', user + ':F'], { stdio: 'ignore', windowsHide: true });
    } else fs.chmodSync(file, 0o600);
    return true;
  } catch { return false; }
}
function writeJson(file, value, secret) {
  fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 1)); fs.renameSync(file + '.tmp', file);
  if (secret) protectFile(file);
}
const readJson = (file, dflt) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return dflt; } };

/** Replay cache that survives restarts. */
class FileReplay {
  constructor(file, skewMs = 120000) { this.file = file; this.skewMs = skewMs; this.seen = new Map(Object.entries(readJson(file, {}))); }
  check(env, now) {
    for (const [k, exp] of this.seen) if (exp < now) this.seen.delete(k);
    const key = env.from + '|' + env.id;
    if (this.seen.has(key)) return false;
    this.seen.set(key, env.exp + this.skewMs);
    writeJson(this.file, Object.fromEntries(this.seen), false);
    return true;
  }
}
/** One-time invites, kept so an invite still works after Duet restarts. Holds the codes, so it is a secret file. */
class FileInvites {
  constructor(file) { this.file = file; this.items = readJson(file, []); }
  save() { const now = Date.now(); this.items = this.items.filter((r) => r.exp > now - 86400000); writeJson(this.file, this.items, true); }
  add(r) { this.items.push(r); this.save(); }
  findByHash(h) { return this.items.find((r) => r.codeHash === h) || null; }
  markUsed(h) { const r = this.findByHash(h); if (r) { r.used = true; this.save(); } }
}

class NexusPeer {
  /** @param {{dir: string, name?: string, onMessage?: (env: object, peer: object) => void}} o */
  constructor({ dir, name, onMessage }) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.idFile = path.join(dir, 'identity.json');
    this.identity = readJson(this.idFile, null);
    if (!this.identity) { this.identity = nx.generateIdentity(name || 'Duet'); this.saveIdentity(); }
    else if (nx.upgradeIdentity(this.identity)) this.saveIdentity();
    else this.protected = protectFile(this.idFile);
    const peersFile = path.join(dir, 'peers.json');
    const registry = new nx.PeerRegistry({ load: () => readJson(peersFile, []), save: (list) => writeJson(peersFile, list, false) });
    this.inbox = [];
    this.node = new nx.NexusNode({
      identity: this.identity, registry,
      replay: new FileReplay(path.join(dir, 'replay.json')),
      invites: new FileInvites(path.join(dir, 'invites.json')),
      onMessage: (env, peer) => { this.inbox.push(env); if (this.inbox.length > 200) this.inbox.shift(); if (onMessage) onMessage(env, peer); },
    });
    this.server = null;
    this.endpoint = null;
  }
  saveIdentity() { writeJson(this.idFile, this.identity, true); this.protected = protectFile(this.idFile); }
  get peerId() { return this.identity.peerId; }

  /** Loopback always; a LAN/Tailscale address only with allowLan; never all interfaces. */
  start({ host = '127.0.0.1', port = 0, allowLan = false } = {}) {
    const why = nx.bindCheck(host, allowLan);
    if (why) return Promise.reject(new Error(why));
    return new Promise((resolve, reject) => {
      this.server = http.createServer(this.node.handler());
      this.server.once('error', (e) => { this.server = null; reject(e); });
      this.server.listen(port, host, () => { this.endpoint = 'http://' + host + ':' + this.server.address().port; resolve(this.endpoint); });
    });
  }
  stop() { if (this.server) { this.server.close(); this.server.closeAllConnections(); } this.server = null; this.endpoint = null; }

  invite(opts) { if (!this.endpoint) throw new Error('Turn partner connections on first.'); return this.node.invite(this.endpoint, opts); }
  join(inviteText) {
    if (!this.endpoint) throw new Error('Turn partner connections on first.');
    const t = String(inviteText || '').trim().replace(/\s+/g, '');
    if (!t.startsWith('nexus1:')) throw new Error('That is not a NEXUS connection code (it starts with nexus1:).');
    return this.node.join(t, this.endpoint);
  }
  approve(peerId, scopes) {
    const bad = (scopes || []).filter((s) => !nx.ALL_SCOPES.includes(s));
    if (bad.length) throw new Error('Unknown permission: ' + bad.join(', '));
    return this.node.approve(peerId, scopes);
  }
  revoke(peerId) { return this.node.revoke(peerId); }
  async rotateKey() { const r = await this.node.rotateKey(); this.saveIdentity(); return r; }
  peers() { return this.node.registry.list().map(({ peerId, name, endpoint, state, scopes, sas, encKid }) => ({ peerId, name, endpoint, state, scopes, sas, encrypted: !!encKid })); }
  /** Sends a message of a known NEXUS type (scope checked by the receiver). Body must be a plain JSON object. */
  send(peerId, type, body) {
    if (!Object.prototype.hasOwnProperty.call(nx.TYPE_SCOPES, type)) return Promise.reject(new Error('Unknown message type: ' + type));
    if (body == null || typeof body !== 'object' || Array.isArray(body)) return Promise.reject(new Error('Message body must be an object.'));
    return this.node.send(peerId, type, body);
  }
  sendChat(peerId, text) { return this.node.send(peerId, 'chat.message', { text: String(text) }); }
}

module.exports = { NexusPeer, protectFile, protocol: nx };
