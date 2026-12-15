// Schedules: tasks the crew runs by itself at set times. Each one is a message sent to the models you picked, in its
// own Duet chat, unattended: a risky step is refused and queued for an owner instead of asked about. The result can be
// posted to a channel (Telegram, Discord or Slack).
//
//   { id, name, prompt, models: ['local'], when: { kind: 'daily', time: '09:00', days: [1,2,3,4,5] }   (days: 0 = Sunday; empty = every day)
//                                      or  { kind: 'every', minutes: 60 },
//     enabled, sendTo: '' | 'telegram' | 'discord' | 'slack', chatId, lastRun, lastStatus, lastText, nextRun }
const fs = require('fs');
const crypto = require('crypto');

const MIN_EVERY = 5;              // minutes: the shortest repeat
const pad = (n) => String(n).padStart(2, '0');

/** The next time a schedule is due after `from` (ms), or null when it can never run. */
function nextRun(when, from = Date.now()) {
  if (!when) return null;
  if (when.kind === 'every') {
    const m = Math.max(MIN_EVERY, Number(when.minutes) || 0);
    return from + m * 60000;
  }
  if (when.kind === 'daily') {
    const [h, mi] = String(when.time || '').split(':').map(Number);
    if (!(h >= 0 && h < 24 && mi >= 0 && mi < 60)) return null;
    const days = Array.isArray(when.days) && when.days.length ? when.days.map(Number) : [0, 1, 2, 3, 4, 5, 6];
    const d = new Date(from);
    for (let i = 0; i < 8; i++) {
      const c = new Date(d.getFullYear(), d.getMonth(), d.getDate() + i, h, mi, 0, 0);
      if (c.getTime() > from && days.includes(c.getDay())) return c.getTime();
    }
    return null;
  }
  return null;
}

function describe(when) {
  if (!when) return 'never';
  if (when.kind === 'every') { const m = Math.max(MIN_EVERY, Number(when.minutes) || 0); return m % 60 === 0 ? `every ${m / 60} h` : `every ${m} min`; }
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const days = Array.isArray(when.days) && when.days.length && when.days.length < 7 ? ` on ${when.days.map((d) => names[d]).join(', ')}` : ' every day';
  return `${when.time}${days}`;
}

class Schedules {
  /**
   * @param {{file: string, runTask: (s: object) => Promise<{text: string, chatId: string, ok: boolean}>, post?: (kind: string, text: string) => Promise<void>, onEvent?: (ev: object) => void, now?: () => number}} o
   */
  constructor(o) {
    this.file = o.file; this.runTask = o.runTask; this.post = o.post || null; this.onEvent = o.onEvent || (() => {}); this.now = o.now || Date.now;
    this.running = new Set();
    // Damaged: jsonstore keeps the file aside as schedules.json.corrupt-<time> so the next save cannot overwrite it.
    const { loadJson, keepDamaged } = require('./jsonstore');
    this.items = loadJson(this.file, []);
    if (!Array.isArray(this.items)) { if (fs.existsSync(this.file)) keepDamaged(this.file, 'not a list of schedules'); this.items = []; }
    // After a restart, anything due while Duet was closed runs once at the next tick (not once per missed slot).
    for (const s of this.items) if (!s.nextRun) s.nextRun = nextRun(s.when, this.now());
  }

  save() { const tmp = this.file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(this.items, null, 1)); fs.renameSync(tmp, this.file); }
  list() { return this.items.map((s) => ({ ...s, running: this.running.has(s.id), whenText: describe(s.when) })); }

  /** Adds or changes one; validates everything that comes from the window. */
  upsert(input) {
    const name = String(input.name || '').trim().slice(0, 80);
    const prompt = String(input.prompt || '').trim().slice(0, 8000);
    if (!prompt) throw new Error('A schedule needs a task.');
    const models = [...new Set((Array.isArray(input.models) ? input.models : ['local']).map(String))].filter((m) => /^[a-z]+$/.test(m)).slice(0, 5);
    if (!models.length) throw new Error('Pick at least one model.');
    const w = input.when || {};
    const when = w.kind === 'every' ? { kind: 'every', minutes: Math.max(MIN_EVERY, Math.min(7 * 24 * 60, Math.round(Number(w.minutes) || 60))) }
      : { kind: 'daily', time: /^\d{1,2}:\d{2}$/.test(String(w.time || '')) ? String(w.time).replace(/^(\d):/, '0$1:') : '09:00', days: (Array.isArray(w.days) ? w.days : []).map(Number).filter((d) => d >= 0 && d <= 6) };
    if (!nextRun(when, this.now())) throw new Error('That time can never come round. Check the time.');
    const sendTo = ['telegram', 'discord', 'slack'].includes(input.sendTo) ? input.sendTo : '';
    let s = input.id ? this.items.find((x) => x.id === input.id) : null;
    if (!s) { s = { id: crypto.randomBytes(6).toString('hex'), created: this.now(), lastRun: 0, lastStatus: '', lastText: '', chatId: null }; this.items.push(s); }
    Object.assign(s, { name: name || prompt.slice(0, 40), prompt, models, when, sendTo, enabled: input.enabled !== false, nextRun: nextRun(when, this.now()) });
    this.save();
    return s;
  }

  remove(id) { const n = this.items.length; this.items = this.items.filter((s) => s.id !== id); if (this.items.length !== n) this.save(); return this.items.length !== n; }
  setEnabled(id, on) { const s = this.items.find((x) => x.id === id); if (!s) return false; s.enabled = !!on; if (on) s.nextRun = nextRun(s.when, this.now()); this.save(); return true; }

  /** Runs whatever is due. Called every 30 seconds; never runs one schedule twice at once. */
  async tick() {
    const now = this.now();
    for (const s of this.items) if (s.enabled && s.nextRun && s.nextRun <= now && !this.running.has(s.id)) this.run(s.id).catch(() => {});
  }

  async run(id) {
    const s = this.items.find((x) => x.id === id);
    if (!s) throw new Error('That schedule is gone.');
    if (this.running.has(id)) throw new Error('It is already running.');
    this.running.add(id);
    s.nextRun = nextRun(s.when, this.now()); s.lastRun = this.now(); this.save();
    this.onEvent({ type: 'schedule-event', what: 'start', id, name: s.name, at: this.now() });
    try {
      const r = await this.runTask(s);
      if (r?.chatId) s.chatId = r.chatId;
      s.lastStatus = r?.ok === false ? 'error' : 'done';
      s.lastText = String(r?.text || '').slice(0, 2000);
      if (s.sendTo && this.post) {
        try { await this.post(s.sendTo, `⏰ ${s.name}\n\n${r?.text || '(no answer)'}`); } catch (e) { s.lastStatus = 'done, not posted'; s.lastText = `Could not post to ${s.sendTo}: ${e.message}\n\n${s.lastText}`; }
      }
    } catch (e) {
      s.lastStatus = 'error'; s.lastText = String(e.message || e).slice(0, 500);
    } finally {
      // "Every N minutes" counts from when a run ends, so a run longer than its interval doesn't start again at once.
      if (s.when?.kind === 'every') s.nextRun = nextRun(s.when, this.now());
      else if (s.nextRun && s.nextRun <= this.now()) s.nextRun = nextRun(s.when, this.now());
      this.running.delete(id); this.save();
      this.onEvent({ type: 'schedule-event', what: 'end', id, name: s.name, status: s.lastStatus, at: this.now() });
    }
    return s;
  }
}

module.exports = { Schedules, nextRun, describe, MIN_EVERY };
