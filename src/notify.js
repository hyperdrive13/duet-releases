// Notification policy (directive section 23): meaningful progress, discoveries and issues, without unnecessary
// interruption.
//
//   const n = new Notifier({ dir, now, getSettings, deliver })
//   n.notify({ kind, importance: low|normal|high|critical, title, body, key }) → { decision: now|digest|duplicate|logged|failed }
//   n.digest()       one notification listing everything that waited (or null) · n.digestDue()
//   n.recent(k) · n.pending() · n.inQuiet()
//
// Settings: notifyLevel (low | normal | high | off: the least important that interrupts), notifyQuietStart / End
// ("22:00" / "07:00", wraps midnight), notifyMaxPerHour (3), notifyDigestMin (120). Critical always interrupts.
const fs = require('fs');
const path = require('path');
const { loadJson } = require('./jsonstore');

const LEVELS = { low: 0, normal: 1, high: 2, critical: 3 };
const DEDUPE_MS = 30 * 60e3;
const minutes = (hhmm) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

class Notifier {
  constructor({ dir, now = () => Date.now(), getSettings = () => ({}), deliver = () => {} }) {
    this.now = now; this.getSettings = getSettings; this.deliver = deliver;
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'notifications.json');
    this.data = loadJson(this.file, { log: [], pending: [], lastDigest: 0, shownAt: [] });
  }
  save() { const t = this.file + '.tmp'; fs.writeFileSync(t, JSON.stringify(this.data, null, 1)); fs.renameSync(t, this.file); }
  s() { return { notifyLevel: 'normal', notifyQuietStart: '22:00', notifyQuietEnd: '07:00', notifyMaxPerHour: 3, notifyDigestMin: 120, ...(this.getSettings() || {}) }; }

  inQuiet() {
    const s = this.s();
    const a = minutes(s.notifyQuietStart), b = minutes(s.notifyQuietEnd);
    if (a == null || b == null || a === b) return false;
    const d = new Date(this.now()); const m = d.getHours() * 60 + d.getMinutes();
    return a < b ? m >= a && m < b : m >= a || m < b;
  }

  show(item) {
    try { this.deliver(item); return true; } catch (e) { item.error = e.message; return false; }
  }

  notify({ kind = 'info', importance = 'normal', title = '', body = '', key = null } = {}) {
    const s = this.s(), now = this.now();
    const imp = LEVELS[importance] ?? 1;
    const item = { kind: String(kind), importance: Object.keys(LEVELS)[imp], title: String(title).slice(0, 120), body: String(body).slice(0, 400), key: key ? String(key) : null, at: now };
    let decision;
    const dup = item.key && this.data.log.some((x) => x.key === item.key && (x.decision === 'now' || x.decision === 'digest') && now - x.at < DEDUPE_MS);
    this.data.shownAt = (this.data.shownAt || []).filter((x) => now - x < 3600e3);
    if (dup) decision = 'duplicate';
    else if (imp === 3) decision = this.show(item) ? 'now' : 'failed';
    else if (s.notifyLevel === 'off') decision = 'logged';
    else if (imp < (LEVELS[s.notifyLevel] ?? 1) || this.inQuiet() || this.data.shownAt.length >= Math.max(0, Number(s.notifyMaxPerHour) || 0)) decision = 'digest';
    else decision = this.show(item) ? 'now' : 'failed';
    if (decision === 'now') this.data.shownAt.push(now);
    if (decision === 'digest') this.data.pending.push(item);
    this.data.log.push({ ...item, decision });
    if (this.data.log.length > 300) this.data.log.splice(0, this.data.log.length - 300);
    if (this.data.pending.length > 100) this.data.pending.splice(0, this.data.pending.length - 100);
    this.save();
    return { decision };
  }

  digestDue() {
    if (!this.data.pending.length || this.inQuiet()) return false;
    return this.now() - (this.data.lastDigest || 0) >= (Number(this.s().notifyDigestMin) || 120) * 60e3;
  }

  digest() {
    const p = this.data.pending;
    if (!p.length) return null;
    const item = { kind: 'digest', importance: 'normal', title: `Duet: ${p.length} update${p.length === 1 ? '' : 's'} while you were busy`, body: p.slice(-8).map((x) => `• ${x.title}`).join('\n') + (p.length > 8 ? `\n…and ${p.length - 8} more (Galaxy → Notifications)` : ''), at: this.now() };
    const ok = this.show(item);
    this.data.log.push({ ...item, decision: ok ? 'now' : 'failed', count: p.length });
    this.data.pending = []; this.data.lastDigest = this.now(); this.save();
    return item;
  }

  recent(k = 20) { return this.data.log.slice(-k).reverse(); }
  pending() { return this.data.pending.slice(); }
}

module.exports = { Notifier, LEVELS };
