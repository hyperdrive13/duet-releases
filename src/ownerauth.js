'use strict';
/**
 * Owner sign-in (acceptance test Q). Opt-in: until an owner sets a PIN, the owner chosen in the window acts (as
 * before). Once any owner has a PIN, sign-in is required: owner actions and the acting owner of each message come
 * only from the signed-in session, and switching owner needs that owner's PIN.
 *
 *   const a = new OwnerAuth({ dir, isOwner });
 *   a.setPin(owner, pin, currentPin?) · a.resetPin(owner, byOwner, byPin) · a.hasPin(owner) · a.required()
 *   a.unlock(owner, pin) → { ok, reason } · a.lock() · a.current() · a.touch()
 *   a.actorFor(requested) → who acts for a message · a.allowed(by) → may `by` take an owner action now
 *
 * PINs are kept only as salted scrypt hashes in owner-auth.json (in the governance folder: protected and secret for
 * the model). Five wrong PINs lock that owner out for five minutes; a session ends after an hour without use.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadJson } = require('./jsonstore');

const SESSION_MS = 60 * 60000, LOCK_MS = 5 * 60000, MAX_TRIES = 5;
const hash = (pin, salt) => crypto.scryptSync(String(pin), Buffer.from(salt, 'hex'), 32).toString('hex');

class OwnerAuth {
  constructor({ dir, isOwner = () => false, now = () => Date.now() }) {
    this.dir = dir; this.isOwner = isOwner; this.now = now;
    this.file = path.join(dir, 'owner-auth.json');
    this.data = loadJson(this.file, { pins: {} });
    if (!this.data.pins) this.data.pins = {};
    this.session = null; this.tries = {};
  }
  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 1));
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
  required() { return Object.keys(this.data.pins).length > 0; }
  hasPin(owner) { return !!this.data.pins[owner]; }
  check(owner, pin) {
    const p = this.data.pins[owner];
    if (!p) return false;
    const h = Buffer.from(hash(pin, p.salt), 'hex');
    return crypto.timingSafeEqual(h, Buffer.from(p.hash, 'hex'));
  }
  setPin(owner, pin, currentPin = null) {
    if (!this.isOwner(owner)) throw new Error('Only an owner can have a PIN.');
    if (String(pin || '').length < 4) throw new Error('A PIN needs at least 4 characters.');
    if (this.hasPin(owner) && !this.check(owner, currentPin)) throw new Error('Enter the current PIN to change it.');
    const salt = crypto.randomBytes(16).toString('hex');
    this.data.pins[owner] = { algo: 'scrypt', salt, hash: hash(pin, salt), at: new Date(this.now()).toISOString() };
    this.save();
  }
  /** Equal owners: one may clear the other's forgotten PIN by proving their own. */
  resetPin(owner, byOwner, byPin) {
    if (!this.isOwner(owner) || !this.isOwner(byOwner) || owner === byOwner) throw new Error('One owner can reset the other owner\'s PIN.');
    if (!this.check(byOwner, byPin)) throw new Error('Your own PIN is needed to reset another owner\'s PIN.');
    delete this.data.pins[owner];
    if (this.session?.owner === owner) this.session = null;
    this.save();
  }

  unlock(owner, pin) {
    if (!this.isOwner(owner)) return { ok: false, reason: 'not an owner' };
    if (!this.required()) { this.session = { owner, at: this.now() }; return { ok: true }; }
    if (!this.hasPin(owner)) return { ok: false, reason: 'this owner has no PIN yet; set one first (sign-in is on because another owner has one)' };
    const tr = this.tries[owner] || { n: 0, until: 0 };
    if (tr.until > this.now()) return { ok: false, reason: `locked after ${MAX_TRIES} wrong PINs; try again in ${Math.ceil((tr.until - this.now()) / 60000)} min` };
    if (!this.check(owner, pin)) {
      tr.n++; if (tr.n >= MAX_TRIES) { tr.until = this.now() + LOCK_MS; tr.n = 0; }
      this.tries[owner] = tr;
      return { ok: false, reason: 'wrong PIN' };
    }
    this.tries[owner] = { n: 0, until: 0 };
    this.session = { owner, at: this.now() };
    return { ok: true };
  }
  lock() { this.session = null; }
  current() {
    if (!this.session) return null;
    if (this.now() - this.session.at > SESSION_MS) { this.session = null; return null; }
    return this.session.owner;
  }
  touch() { if (this.current()) this.session.at = this.now(); }
  actorFor(requested) {
    if (!this.required()) return requested && this.isOwner(requested) ? requested : null;
    const c = this.current();
    if (c) this.touch();
    return c;
  }
  allowed(by) {
    if (!this.isOwner(by)) return false;
    if (!this.required()) return true;
    const ok = this.current() === by;
    if (ok) this.touch();
    return ok;
  }
  status() { return { required: this.required(), signedIn: this.current(), pins: Object.keys(this.data.pins) }; }
}

module.exports = { OwnerAuth };
