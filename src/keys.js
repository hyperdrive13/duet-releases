// API keys for ChatGPT, Grok and other web APIs. Encrypted with Windows' own protection (DPAPI via Electron's
// safeStorage), so only this Windows account on this PC can read them. They never go to the window, into backups
// or into settings.json; the window only learns whether a key is set.
const fs = require('fs');
const path = require('path');

class Keys {
  /** @param {string} dir userData folder @param {{isEncryptionAvailable(): boolean, encryptString(s: string): Buffer, decryptString(b: Buffer): string}} safe */
  constructor(dir, safe) {
    this.file = path.join(dir, 'keys.json');
    this.safe = safe;
    // Damaged: kept aside as keys.json.corrupt-<time>, so saving a key cannot overwrite the saved keys.
    const { loadJson, keepDamaged } = require('./jsonstore');
    this.data = loadJson(this.file, {});
    if (!this.data || typeof this.data !== 'object' || Array.isArray(this.data)) { if (fs.existsSync(this.file)) keepDamaged(this.file, 'not a keys object'); this.data = {}; }
  }

  save() { fs.writeFileSync(this.file, JSON.stringify(this.data)); }

  set(id, key) {
    const k = String(key || '').trim();
    if (!k) { delete this.data[id]; this.save(); return false; }
    if (!this.safe?.isEncryptionAvailable()) throw new Error('Windows could not protect the key on this PC, so it was not saved.');
    this.data[id] = { enc: this.safe.encryptString(k).toString('base64'), tail: k.slice(-4), at: Date.now() };
    this.save();
    return true;
  }

  get(id) {
    const e = this.data[id];
    if (!e) return '';
    try { return this.safe.decryptString(Buffer.from(e.enc, 'base64')); } catch { return ''; }
  }

  /** What the window may know: which keys are set and their last 4 characters. */
  status() {
    return Object.fromEntries(Object.entries(this.data).map(([id, e]) => [id, { set: true, tail: e.tail }]));
  }
}

module.exports = { Keys };
