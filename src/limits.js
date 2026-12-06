// Usage limits: how close each model is to running out, and warnings before it does.
//   Claude: each reply reports the plan's 5-hour and weekly windows (percent used, reset time).
//   ChatGPT (Codex CLI): Codex saves the same kind of windows in its session file after each reply.
//   Gemini, Grok, and ChatGPT/Grok with an API key report nothing, so they are measured against a daily token
//   budget: the one you set in Models → Limits, or else an estimate Duet learns the first time the model runs out.
// Warnings fire once per window and threshold (your warn level, then 95%), and the latest figures are kept
// in limits.json so they still show after a restart.
const fs = require('fs');
const path = require('path');

const NAMES = { claude: 'Claude', gemini: 'Gemini', chatgpt: 'ChatGPT', grok: 'Grok' };
const BUDGET_MODELS = Object.keys(NAMES);
const CLAUDE_WINDOWS = { fiveHour: '5-hour', week: 'weekly' };
const LEARN_DAYS = 14;
const dayKey = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }; // local day, like the usage counts

function fmtReset(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return sameDay ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** Reported limits in one shape: [{key, label, pct, resetsAt}]. Accepts Claude's {fiveHour, week} too. */
function windowsOf(l) {
  if (!l) return [];
  if (Array.isArray(l.windows)) return l.windows.filter((w) => w && typeof w.pct === 'number');
  return Object.entries(CLAUDE_WINDOWS).filter(([k]) => l[k]).map(([key, label]) => ({ key, label, pct: l[key].pct, resetsAt: l[key].resetsAt || null }));
}

/**
 * When a limit error says the model is back: "Resets in 74h13m28s" (Gemini), "try again in 2 hours", "resets in 45 minutes".
 * Returns a time in ms, or null.
 */
function resetFromError(text, now = Date.now()) {
  const m = /(?:resets?|try again|available again|retry)\s+in\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|min(?:ute)?s?|m|sec(?:ond)?s?|s)(?![a-z])\s*,?\s*(?:and\s+)?)+)/i.exec(String(text || ''));
  if (!m) return null;
  let ms = 0;
  for (const [, n, u] of m[1].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
    const unit = u.toLowerCase();
    ms += Number(n) * (unit.startsWith('d') ? 86400e3 : unit.startsWith('h') ? 3600e3 : unit.startsWith('m') ? 60e3 : 1e3);
  }
  return ms > 0 && ms < 31 * 86400e3 ? now + ms : null;
}

class Limits {
  /**
   * @param {string} dir userData folder
   * @param {{getSettings: () => object, todayTokens: (model: string) => number, notify: (w: object) => void}} deps
   */
  constructor(dir, { getSettings, todayTokens, notify }) {
    this.file = path.join(dir, 'limits.json');
    Object.assign(this, { getSettings, todayTokens, notify });
    try { this.state = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch { this.state = {}; }
    this.state.warned ||= {};
    this.state.reported ||= {};
    this.state.learned ||= {};
    // Before 0.2.14 only Claude's figures were kept, under "claude".
    if (this.state.claude && !this.state.reported.claude) this.state.reported.claude = { ...this.state.claude, windows: windowsOf(this.state.claude) };
    delete this.state.claude;
  }

  save() { try { fs.writeFileSync(this.file, JSON.stringify(this.state)); } catch { /* optional */ } }

  thresholds() {
    const s = this.getSettings();
    if (s.limitWarnings === false) return [];
    const warn = Math.min(99, Math.max(1, Number(s.limitWarnPct) || 80));
    return warn < 95 ? [warn, 95] : [warn];
  }

  /** A window that has reset since it was reported counts as unknown (null). */
  static live(w, now = Date.now()) { return w && (!w.resetsAt || w.resetsAt > now) ? w : null; }

  liveWindows(model) { return windowsOf(this.state.reported[model]).filter((w) => Limits.live(w)); }

  /** A model reported its limits on a reply (Claude, ChatGPT through Codex). Returns the warnings that fired. */
  update(model, l) {
    if (!NAMES[model] || !l) return [];
    const windows = windowsOf(l);
    this.state.reported[model] = { status: l.status || null, at: l.at || Date.now(), windows };
    const fired = [];
    for (const w of windows) {
      for (const t of this.thresholds()) {
        if (w.pct < t) continue;
        // Keyed by the reset hour, so small drift in the reported reset time is still the same window.
        const id = `${model}|${w.key}|${Math.round((w.resetsAt || 0) / 3600000)}|${t}`;
        if (this.state.warned[id]) continue;
        this.state.warned[id] = Date.now();
        fired.push({
          model, window: w.key, label: w.label, pct: w.pct, threshold: t, resetsAt: w.resetsAt || null,
          text: `${NAMES[model]} has used ${Math.round(w.pct)}% of its ${w.label} limit${w.resetsAt ? `; it resets ${fmtReset(w.resetsAt)}` : ''}.`,
        });
      }
    }
    this.prune();
    this.save();
    // Only the highest threshold crossed is announced.
    const top = fired.sort((a, b) => b.pct - a.pct || b.threshold - a.threshold)[0];
    if (top) this.notify(top);
    return top ? [top] : [];
  }

  /** After a reply: checks the model against its daily token budget (set, or learned). */
  afterUsage(model) {
    if (!BUDGET_MODELS.includes(model)) return [];
    const b = this.budget(model);
    if (!b.budget) return [];
    // An estimate that turned out too low (the model kept working past it) moves up.
    if (b.estimated && b.used > b.budget * 1.05) { this.learn(model, b.used, { force: true }); return []; }
    const fired = [];
    for (const t of this.thresholds()) {
      if (b.pct < t) continue;
      const id = `${model}|budget|${dayKey()}|${t}`;
      if (this.state.warned[id]) continue;
      this.state.warned[id] = Date.now();
      fired.push({
        model, window: 'budget', pct: b.pct, threshold: t, estimated: b.estimated,
        text: b.estimated
          ? `${NAMES[model]} has used about ${Math.round(b.pct)}% of what it used on the day it last ran out (${b.used.toLocaleString()} of ${b.budget.toLocaleString()} tokens today).`
          : `${NAMES[model]} has used ${Math.round(b.pct)}% of today's token budget (${b.used.toLocaleString()} of ${b.budget.toLocaleString()}).`,
      });
    }
    if (!fired.length) return [];
    this.save();
    const top = fired[fired.length - 1];
    this.notify(top);
    return [top];
  }

  /** Today's budget: the one you set, else (for models that report no limits) the learned estimate. */
  budget(model) {
    let budget = Number(this.getSettings()[`${model}DailyBudget`]) || 0;
    let estimated = false;
    if (!budget && !this.liveWindows(model).length) {
      budget = this.learnedFor(model);
      estimated = budget > 0;
    }
    const used = budget ? this.todayTokens(model) : 0;
    return { budget, used, estimated, pct: budget ? Math.round((used / budget) * 1000) / 10 : 0 };
  }

  /**
   * A model hit a real usage limit: remember how much it had used today, as an estimate of its daily allowance.
   * Only for models that don't report their limits; the highest figure in the last two weeks is used.
   */
  learn(model, used, { force = false } = {}) {
    if (!BUDGET_MODELS.includes(model) || !(used > 0)) return;
    if (!force && this.liveWindows(model).length) return;
    const cut = Date.now() - LEARN_DAYS * 86400000;
    const list = (this.state.learned[model] || []).filter((x) => x.at > cut);
    list.push({ used, at: Date.now() });
    this.state.learned[model] = list.slice(-20);
    this.save();
  }

  learnedFor(model) {
    const cut = Date.now() - LEARN_DAYS * 86400000;
    return Math.max(0, ...(this.state.learned[model] || []).filter((x) => x.at > cut).map((x) => x.used));
  }

  /** A model ran out and said when it's back: show it as a used-up limit until then. */
  ranOut(model, resetsAt) {
    if (!NAMES[model] || !resetsAt) return [];
    const kept = this.liveWindows(model).filter((w) => w.key !== 'quota');
    if (kept.some((w) => w.pct >= 100)) return [];
    return this.update(model, { status: 'rejected', windows: [...kept, { key: 'quota', label: 'usage', pct: 100, resetsAt }] });
  }

  /** Stop sending to a model at its hand-off level (Hand-off panel; 0 = only when the real limit is hit). */
  over(model) {
    if (!NAMES[model]) return { over: false };
    const stop = require('./handoff').levelFor(this.getSettings(), model);
    if (!stop) return { over: false };
    for (const w of this.liveWindows(model)) {
      if (w.pct >= stop) return { over: true, reason: `${NAMES[model]}'s ${w.label} limit is ${Math.round(w.pct)}% used (hand-off at ${stop}%; resets ${fmtReset(w.resetsAt)})` };
    }
    const b = this.budget(model);
    if (b.budget && b.pct >= stop) {
      return { over: true, reason: `${NAMES[model]} has used ${Math.round(b.pct)}% of ${b.estimated ? 'its estimated daily limit' : "today's token budget"} (hand-off at ${stop}%)` };
    }
    return { over: false };
  }

  status() {
    const models = {};
    for (const m of BUDGET_MODELS) {
      const r = this.state.reported[m];
      if (r) models[m] = { windows: this.liveWindows(m), reported: windowsOf(r).length, status: r.status, at: r.at };
    }
    const c = this.state.reported.claude;
    const byKey = (k) => Limits.live(windowsOf(c).find((w) => w.key === k)) || null;
    return {
      claude: c ? { fiveHour: byKey('fiveHour'), week: byKey('week'), status: c.status, at: c.at } : null,
      models,
      budgets: Object.fromEntries(BUDGET_MODELS.map((m) => [m, this.budget(m)])),
      warnAt: this.thresholds()[0] || null,
      handoffPct: Number(this.getSettings().claudeHandoffPct) || 0,
      handoffAt: Object.fromEntries(BUDGET_MODELS.map((m) => [m, require('./handoff').levelFor(this.getSettings(), m)])),
    };
  }

  prune() {
    const cut = Date.now() - 9 * 86400000;
    for (const [k, t] of Object.entries(this.state.warned)) if (t < cut) delete this.state.warned[k];
  }
}

module.exports = { Limits, fmtReset, windowsOf, resetFromError };
