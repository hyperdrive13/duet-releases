// Sync between the creators' computers (directive section 23): authenticated, encrypted bundles of shared project
// knowledge, carried by any means (a file on a USB stick, a shared folder). No server and no network needed.
//
//   const s = new Sync({ dir, appVersion, adapters })      adapter: { id, items() → [{ key, data }], get(key), apply(key, data|null) }
//   s.createPairing() → one-time code shown to an owner · s.joinPairing(code) on the other computer · s.unpair()
//   s.exportBundle() → Buffer (AES-256-GCM, header authenticated) of what changed since the last exchange
//   s.importBundle(buf) → { applied, conflicts, skipped, duplicate? }   all-or-nothing (journal), replay-safe
//   s.conflicts() · s.resolve(id, 'local' | 'remote') · s.recover() (rolls back an import a crash interrupted)
//
// Private memories never leave: adapters only offer shared knowledge, and anything whose adapter or key looks private
// or secret is dropped here as well. Both sides changed the same item since the last exchange → the local version is
// kept and the other is set aside for an owner. Deletions are not synced. The pairing key is derived from the code
// with scrypt; the code itself is never stored.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadJson } = require('./jsonstore');

const FORMAT = 1;
const MAGIC = Buffer.from('DUETSYNC1');
const SECRET = /private|secret|owner-auth|keys?\b|evaluator|password|token/i;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const hashOf = (d) => crypto.createHash('sha256').update(JSON.stringify(d ?? null)).digest('hex').slice(0, 32);
const major = (v) => String(v || '0').split('.')[0];

class Sync {
  constructor({ dir, appVersion = '0.0.0', adapters = [] }) {
    this.dir = dir; this.appVersion = appVersion; this.adapters = adapters.filter((a) => !SECRET.test(a.id));
    fs.mkdirSync(dir, { recursive: true });
    this.pairFile = path.join(dir, 'pairing.json');
    this.stateFile = path.join(dir, 'sync-state.json');
    this.journalFile = path.join(dir, 'journal.json');
    this.pair = loadJson(this.pairFile, null);
    this.state = loadJson(this.stateFile, { deviceId: crypto.randomBytes(8).toString('hex'), base: {}, seen: [], conflicts: [], log: [] });
    this.saveState();
  }
  write(f, v) { const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(v, null, 1)); fs.renameSync(t, f); }
  saveState() { this.write(this.stateFile, this.state); }

  createPairing() {
    const bytes = crypto.randomBytes(15); let bits = '', code = '';
    for (const b of bytes) bits += b.toString(2).padStart(8, '0');
    for (let i = 0; i + 5 <= bits.length; i += 5) code += B32[parseInt(bits.slice(i, i + 5), 2)];
    code = code.match(/.{4}/g).join('-');
    this.joinPairing(code);
    return code;
  }
  joinPairing(code) {
    const c = String(code || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
    if (c.length < 24) throw new Error('That pairing code is too short.');
    const key = crypto.scryptSync(c, 'duet-sync-v1', 32).toString('hex');
    this.pair = { key, pairedAt: Date.now(), fingerprint: hashOf(key).slice(0, 8) };
    this.write(this.pairFile, this.pair);
    this.state.base = {}; this.saveState();
    return { fingerprint: this.pair.fingerprint };
  }
  unpair() { this.pair = null; try { fs.rmSync(this.pairFile, { force: true }); } catch { /* gone */ } this.state.base = {}; this.saveState(); }
  key() { if (!this.pair?.key) throw new Error('Not paired: pair the two computers first (Galaxy → Sync).'); return Buffer.from(this.pair.key, 'hex'); }

  exportBundle() {
    const key = this.key();
    const items = [];
    for (const a of this.adapters) {
      for (const { key: k, data } of a.items() || []) {
        if (SECRET.test(k)) continue;
        const h = hashOf(data);
        if (this.state.base[`${a.id}\n${k}`] === h) continue; // the other side already has this version
        items.push({ adapter: a.id, key: k, data, hash: h, base: this.state.base[`${a.id}\n${k}`] || null });
      }
    }
    const header = { format: FORMAT, app: this.appVersion, from: this.state.deviceId, id: `b-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`, at: Date.now(), items: items.length };
    const hb = Buffer.from(JSON.stringify(header));
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', key, iv); c.setAAD(hb);
    const body = Buffer.concat([c.update(JSON.stringify(items)), c.final()]);
    const len = Buffer.alloc(4); len.writeUInt32BE(hb.length);
    // what is sent is now what both sides have (if the other side imports it)
    for (const it of items) this.state.base[`${it.adapter}\n${it.key}`] = it.hash;
    this.log('export', header.id, items.length);
    return Buffer.concat([MAGIC, len, hb, iv, c.getAuthTag(), body]);
  }

  open(buf) {
    if (!Buffer.isBuffer(buf) || !buf.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Not a Duet sync bundle.');
    if (buf.length < MAGIC.length + 4) throw new Error('The bundle is damaged (too short).');
    const hl = buf.readUInt32BE(MAGIC.length);
    if (buf.length < MAGIC.length + 4 + hl + 28) throw new Error('The bundle is damaged (too short).');
    const hb = buf.subarray(MAGIC.length + 4, MAGIC.length + 4 + hl);
    let header; try { header = JSON.parse(hb.toString()); } catch { throw new Error('The bundle is damaged (header).'); }
    const off = MAGIC.length + 4 + hl;
    return { header, hb, iv: buf.subarray(off, off + 12), tag: buf.subarray(off + 12, off + 28), body: buf.subarray(off + 28) };
  }
  inspect(buf) { return this.open(buf).header; }

  importBundle(buf) {
    const { header, hb, iv, tag, body } = this.open(buf);
    if (header.format !== FORMAT || major(header.app) !== major(this.appVersion)) throw new Error(`Incompatible version: the bundle is from Duet ${header.app} (format ${header.format}); this is ${this.appVersion}. Update both to the same major version.`);
    let items;
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', this.key(), iv); d.setAAD(hb); d.setAuthTag(tag);
      items = JSON.parse(Buffer.concat([d.update(body), d.final()]).toString());
    } catch (e) {
      if (/Not paired/.test(e.message)) throw e;
      throw new Error('The bundle failed authentication: it was changed, damaged, or made with a different pairing key.');
    }
    if (this.state.seen.includes(header.id)) return { duplicate: true, applied: 0, conflicts: 0, skipped: items.length };
    const byId = new Map(this.adapters.map((a) => [a.id, a]));
    const changes = [], conflicts = [];
    let skipped = 0;
    for (const it of items) {
      const a = byId.get(it.adapter);
      if (!a || SECRET.test(it.adapter) || SECRET.test(it.key)) { skipped++; continue; }
      const local = a.get(it.key);
      const lh = local == null ? null : hashOf(local);
      const bk = `${it.adapter}\n${it.key}`;
      const base = this.state.base[bk] || it.base || null;
      if (lh === it.hash) { this.state.base[bk] = it.hash; skipped++; continue; }
      if (lh === null || lh === base) changes.push({ adapter: it.adapter, key: it.key, before: local, after: it.data, hash: it.hash });
      else conflicts.push({ id: `c-${crypto.randomBytes(4).toString('hex')}`, adapter: it.adapter, key: it.key, local, remote: it.data, remoteHash: it.hash, from: header.from, at: Date.now() });
    }
    // all or nothing: journal first, apply, then commit; a failure rolls back what was applied
    this.write(this.journalFile, { bundle: header.id, changes: changes.map(({ hash, ...c }) => c) });
    const done = [];
    try {
      for (const ch of changes) { byId.get(ch.adapter).apply(ch.key, ch.after); done.push(ch); }
    } catch (e) {
      for (const ch of done.reverse()) { try { byId.get(ch.adapter).apply(ch.key, ch.before); } catch { /* keep going */ } }
      fs.rmSync(this.journalFile, { force: true });
      throw e;
    }
    // Every change is applied: drop the journal before the state is saved, so a crash from here on can never make
    // recover() roll back a finished import. (If state is lost instead, re-importing finds the items already equal.)
    fs.rmSync(this.journalFile, { force: true });
    for (const ch of changes) this.state.base[`${ch.adapter}\n${ch.key}`] = ch.hash;
    this.state.conflicts.push(...conflicts);
    this.state.seen.push(header.id); if (this.state.seen.length > 500) this.state.seen.shift();
    this.log('import', header.id, changes.length, conflicts.length);
    return { applied: changes.length, conflicts: conflicts.length, skipped, from: header.from };
  }

  /** Rolls back an import a crash interrupted (call at start-up). */
  recover() {
    const j = loadJson(this.journalFile, null);
    if (!j) return { rolledBack: 0 };
    const byId = new Map(this.adapters.map((a) => [a.id, a]));
    let n = 0;
    for (const ch of [...(j.changes || [])].reverse()) { try { byId.get(ch.adapter)?.apply(ch.key, ch.before); n++; } catch { /* keep going */ } }
    fs.rmSync(this.journalFile, { force: true });
    this.log('recovered', j.bundle, n);
    return { rolledBack: n, bundle: j.bundle };
  }

  conflicts() { return this.state.conflicts.slice(); }
  resolve(id, take) {
    const i = this.state.conflicts.findIndex((c) => c.id === id);
    if (i < 0) throw new Error(`No conflict ${id}.`);
    const c = this.state.conflicts[i];
    if (take === 'remote') { this.adapters.find((a) => a.id === c.adapter)?.apply(c.key, c.remote); this.state.base[`${c.adapter}\n${c.key}`] = c.remoteHash; }
    else if (take !== 'local') throw new Error('take: local or remote');
    this.state.conflicts.splice(i, 1); this.saveState();
    return c;
  }

  log(kind, bundle, n, conflicts = 0) { this.state.log.push({ kind, bundle, n, conflicts, at: Date.now() }); if (this.state.log.length > 100) this.state.log.shift(); this.saveState(); }
  status() { return { paired: !!this.pair?.key, fingerprint: this.pair?.fingerprint || null, deviceId: this.state.deviceId, conflicts: this.state.conflicts.length, log: this.state.log.slice(-10).reverse() }; }
}

module.exports = { Sync };
