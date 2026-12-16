// Self-evolution: the local model improves itself and keeps only what works.
//
// Every change it makes is a trial with a measured before and after:
//  - rules: how it works, how it writes its answers, how it uses its memory (written into its own system prompt);
//  - tunes: its own settings (sampling per role, step limits, self-check, memory recall and loop, compaction…),
//    inside safe bounds;
//  - code: changes to Duet's own source, done by the model itself in a background "Self-evolution" chat with the
//    updating-duet skill (build, apply, automatic rollback if the new version won't start).
// After a trial has run for a few replies, its score (success, tool errors, user corrections, steps) is compared
// with the score before it. Worse → reverted automatically; otherwise kept. Everything is logged and can be undone
// from the Evolution panel. Stored in brain\evolution (the brain folder is a git repo, so history is kept too).
const fs = require('fs');
const path = require('path');

// Settings the model may tune, with bounds. Nothing about keys, logins, the creator anchor, updates or model files.
const SAMPLING = { temperature: [0, 2], top_p: [0.05, 1], top_k: [0, 200], min_p: [0, 0.5], repeat_penalty: [0.8, 1.5], presence_penalty: [-1, 2], frequency_penalty: [-1, 2] };
const TUNABLE = {
  ...Object.fromEntries(Object.entries(SAMPLING).flatMap(([k, r]) => [[`llamaRequest.head.${k}`, r], [`llamaRequest.background.${k}`, r]])),
  selfCheckSteps: [3, 40], localSelfCheck: 'bool',
  localReflect: 'bool', localReflectEvery: [1, 30],
  compactRatio: [0.2, 0.8], compactKeep: [2, 12], historyClip: [2000, 30000], recapChars: [4000, 60000],
  memoryRecallK: [2, 20], memoryRecallBytes: [1000, 20000], memoryHalfLifeDays: [3, 365], memoryFollowLinks: 'bool',
  memoryWeightKeyword: [0, 3], memoryWeightVector: [0, 3], memoryWeightStrength: [0, 3],
  memoryLoopEvery: [1, 20], memoryDistill: 'bool', contextBudgetBig: [20000, 200000],
};
// Beyond TUNABLE (bounded), the model may tune any other setting (owner's choice, setting evolveTuneAny, on by default),
// except secrets, its own permissions, network exposure and pushing: those stay with the owners. Still a trial each.
// Owner-only settings are matched by whole words of the key (camelCase, dots), so showTokenStats or memoryDistill stay open
// while grokApiKey, telegramToken or ownerPin do not.
const OWNER_ONLY = /^owner|governance|^localTools$|^claudeAccess$|FullAccess$|^autonomy|^mode$|^selfUpdate|^duetSourceDir$|^evolveTuneAny$|^evolveEvalGate$|^updateEvalRollback$|^remote|^nexus|^channel|^exoGpuLock$|^userSet$|^chatFolders$/i;
const SECRET_ANY = new Set(['secret', 'secrets', 'password', 'passwd', 'credential', 'credentials', 'cookie', 'cookies', 'auth', 'oauth']);
const SECRET_LAST = new Set(['key', 'keys', 'apikey', 'token', 'pin']);
const keyWords = (seg) => seg.split(/[_-]|(?<=[a-z0-9])(?=[A-Z])/).filter(Boolean).map((w) => w.toLowerCase());
const ownersOnly = (key) => {
  const k = String(key);
  if (OWNER_ONLY.test(k)) return true;
  return k.split('.').some((seg) => { const w = keyWords(seg); return w.some((x) => SECRET_ANY.has(x)) || SECRET_LAST.has(w[w.length - 1]); });
};
const isOpenKey = (key) => typeof key === 'string' && /^[A-Za-z_][\w.]*$/.test(key) && key.length < 80 && !ownersOnly(key);
const KINDS = { work: 'How I work', output: 'How I write my answers', memory: 'How I use my memory' };
const CORRECTION = /^\s*(no\b|nope|wrong|that'?s not|not what|it (still )?(doesn'?t|didn'?t|isn'?t)|still (broken|not|doesn'?t)|you (didn'?t|forgot|broke)|broken|fix (it|this) again|undo|revert)/i;
const getPath = (o, p) => p.split('.').reduce((x, k) => (x == null ? undefined : x[k]), o);

class Evolution {
  constructor({ dir, getSettings, saveSettings, emit = () => {} }) {
    Object.assign(this, { dir, getSettings, saveSettings, emit });
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'evolution.json');
    this.logFile = path.join(dir, 'log.md');
    this.data = { rules: [], tunes: [], code: [], records: [], passes: 0, lastPass: 0 };
    // Damaged: kept aside as evolution.json.corrupt-<time>, so the next save cannot overwrite it.
    const evo = fs.existsSync(this.file) ? require('./jsonstore').loadJson(this.file, null) : null;
    if (evo && typeof evo === 'object' && !Array.isArray(evo)) Object.assign(this.data, evo);
    else if (fs.existsSync(this.file)) require('./jsonstore').keepDamaged(this.file, 'not an evolution object');
    if (!fs.existsSync(this.logFile)) try { fs.writeFileSync(this.logFile, '# Self-evolution log\n\nEvery change the model made to itself, and whether it was kept.\n\n', 'utf8'); } catch { /* ignore */ }
  }

  s() { return this.getSettings() || {}; }
  mode() { return this.s().evolve || 'auto'; }
  save() { try { fs.writeFileSync(this.file, JSON.stringify(this.data, null, 1), 'utf8'); } catch { /* next time */ } this.emit({ type: 'evolve-changed' }); }
  log(line) { try { fs.appendFileSync(this.logFile, `- ${new Date().toISOString().slice(0, 16).replace('T', ' ')} ${line}\n`, 'utf8'); } catch { /* ignore */ } }
  id(prefix) { return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`; }

  // ---- measuring ----
  /** One local answer's outcome. A user message that reads like a correction marks the answer before it. */
  record({ ok, steps = 0, toolCalls = 0, toolErrors = 0, ms = 0, prompt = '', chatId = '', evolution = false, problems = [] }) {
    const recs = this.data.records;
    const prev = [...recs].reverse().find((r) => r.chatId === chatId);
    // Self-evolution prompts are Duet's, not the user's: they never count as a correction.
    if (!evolution && prev && CORRECTION.test(String(prompt)) && Date.now() - prev.at < 6 * 3600e3) prev.corrected = true;
    const probs = (this.data.problems ||= []);
    if (prev?.corrected && !prev.noted) { prev.noted = true; probs.push({ at: Date.now(), text: `The user corrected an answer: "${String(prompt).slice(0, 300)}"` }); }
    for (const p of problems.slice(0, 4)) probs.push({ at: Date.now(), text: String(p).slice(0, 600) });
    if (probs.length > 20) probs.splice(0, probs.length - 20);
    // Its own self-evolution runs (reviews, code changes) count towards its score too, unless switched off.
    if (evolution && this.s().evolveCountSelf === false) { this.save(); return; }
    recs.push({ n: (this.data.seq = (this.data.seq || 0) + 1), at: Date.now(), ok: !!ok, steps, toolCalls, toolErrors, ms, chatId, ...(evolution ? { self: true } : {}) });
    if (recs.length > 400) recs.splice(0, recs.length - 400);
    this.evaluate();
    this.save();
  }

  /** 0…1: answers that finished, weren't corrected and didn't trip over their tools. */
  score(recs) {
    if (!recs.length) return null;
    const one = (r) => (r.ok ? 1 : 0) - (r.corrected ? 0.6 : 0) - (r.toolCalls ? 0.3 * (r.toolErrors / r.toolCalls) : 0) - Math.min(0.15, (r.steps || 0) / 400);
    return Math.max(0, Math.min(1, recs.reduce((n, r) => n + one(r), 0) / recs.length));
  }
  since(t) { return this.data.records.filter((r) => r.at > t); }
  /** Answers recorded after a change was made (by sequence number, so answers in the same millisecond still count). */
  after(c) { return c.seq != null ? this.data.records.filter((r) => (r.n || 0) > c.seq) : this.since(c.at); }
  recent(n = 12) { return this.data.records.slice(-n); }
  trialLength() { return Math.max(3, Number(this.s().evolveTrial) || 8); }

  // ---- changes (all start as trials) ----
  trials() { return [...this.data.rules, ...this.data.tunes].filter((c) => c.status === 'trial'); }

  addRule({ kind = 'work', text, why = '' }, by = 'model') {
    text = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    if (!text) throw new Error('A rule needs text.');
    if (!KINDS[kind]) kind = 'work';
    const live = this.data.rules.filter((r) => r.status !== 'reverted' && r.status !== 'removed');
    if (live.some((r) => r.text.toLowerCase() === text.toLowerCase())) throw new Error('That rule is already there.');
    if (live.length >= 40) throw new Error('There are 40 rules already: remove or merge one first.');
    const r = { id: this.id('r'), kind, text, why: String(why).slice(0, 300), by, at: Date.now(), seq: this.data.seq || 0, status: 'trial', baseline: this.score(this.recent()) };
    this.data.rules.push(r);
    this.log(`rule added (${KINDS[kind]}): ${text}${why ? ` — ${why}` : ''}`);
    this.save();
    return r;
  }

  removeRule(id, why = '') {
    const r = this.data.rules.find((x) => x.id === id);
    if (!r) throw new Error(`No active rule ${id}.`);
    if (r.status === 'removed' || r.status === 'reverted') return r;
    r.status = 'removed'; r.endedAt = Date.now(); r.endWhy = why;
    this.log(`rule removed: ${r.text}${why ? ` — ${why}` : ''}`);
    this.save();
    return r;
  }

  tune({ key, value, why = '' }, by = 'model') {
    const spec = TUNABLE[key] || (this.s().evolveTuneAny !== false && isOpenKey(key) ? 'any' : null);
    if (!spec) throw new Error(`${key} can't be tuned${ownersOnly(key) ? ' (secrets, permissions, network exposure and pushing stay with the owners)' : ''}. Bounded: ${Object.keys(TUNABLE).join(', ')}${this.s().evolveTuneAny !== false ? '; any other setting is open' : ''}`);
    let v = value;
    if (spec === 'bool') v = value === true || value === 'true' || value === 1;
    else if (spec === 'any') {
      // JSON values allowed ("true", "5", "[1,2]"); a setting that has a type keeps it.
      if (typeof v === 'string') { try { v = JSON.parse(v); } catch { /* plain text */ } }
      const cur = getPath(this.s(), key);
      if (cur !== undefined && cur !== null && typeof cur !== typeof v) throw new Error(`${key} is a ${typeof cur}; give a ${typeof cur}.`);
      if (v === undefined) throw new Error(`${key} needs a value.`);
    } else {
      v = Number(value);
      if (!Number.isFinite(v)) throw new Error(`${key} needs a number.`);
      v = Math.max(spec[0], Math.min(spec[1], v));
      if (!/temperature|_p$|penalty|Ratio|Weight/.test(key)) v = Math.round(v);
    }
    const from = getPath(this.s(), key);
    if (from === v) throw new Error(`${key} is already ${v}.`);
    if (this.data.tunes.some((t) => t.key === key && t.status === 'trial')) throw new Error(`${key} is already on trial.`);
    this.setValue(key, v);
    const t = { id: this.id('t'), key, from: from === undefined ? null : from, to: v, why: String(why).slice(0, 300), by, at: Date.now(), seq: this.data.seq || 0, status: 'trial', baseline: this.score(this.recent()) };
    this.data.tunes.push(t);
    this.log(`tuned ${key}: ${from ?? 'default'} → ${v}${why ? ` — ${why}` : ''}`);
    this.save();
    return t;
  }

  setValue(key, v) {
    const s = this.s();
    const parts = key.split('.');
    if (parts.length === 1) return this.saveSettings({ [key]: v });
    const top = JSON.parse(JSON.stringify(s[parts[0]] || {}));
    let o = top;
    for (const k of parts.slice(1, -1)) o = o[k] ||= {};
    if (v === null || v === undefined) delete o[parts.at(-1)]; else o[parts.at(-1)] = v;
    return this.saveSettings({ [parts[0]]: top });
  }

  revert(id, why = 'reverted by hand') {
    const t = this.data.tunes.find((x) => x.id === id);
    if (t && (t.status === 'trial' || t.status === 'kept')) {
      if (getPath(this.s(), t.key) === t.to) this.setValue(t.key, t.from);
      Object.assign(t, { status: 'reverted', endedAt: Date.now(), endWhy: why });
      this.log(`reverted ${t.key} → ${t.from ?? 'default'} (${why})`);
      this.save();
      return t;
    }
    if (t && t.status === 'reverted') return t;
    const r = this.data.rules.find((x) => x.id === id);
    if (r && (r.status === 'trial' || r.status === 'kept')) {
      Object.assign(r, { status: 'reverted', endedAt: Date.now(), endWhy: why });
      this.log(`rule reverted: ${r.text} (${why})`);
      this.save();
      return r;
    }
    if (r && r.status === 'reverted') return r;
    throw new Error(`Nothing active with id ${id}.`);
  }

  /** Trials that ran long enough: kept if the score held up, reverted if it got worse. */
  evaluate() {
    const n = this.trialLength();
    for (const c of this.trials()) {
      const after = this.after(c);
      if (after.length < n) continue;
      const now = this.score(after.slice(0, n * 2));
      c.score = now;
      if (c.baseline != null && now != null && now < c.baseline - 0.08) {
        if (c.key) { if (getPath(this.s(), c.key) === c.to) this.setValue(c.key, c.from); }
        Object.assign(c, { status: 'reverted', endedAt: Date.now(), endWhy: `score fell ${Math.round(c.baseline * 100)} → ${Math.round(now * 100)}` });
        this.log(`auto-reverted ${c.key ? `${c.key} → ${c.from ?? 'default'}` : `rule "${c.text}"`}: ${c.endWhy}`);
      } else {
        const why = c.baseline == null ? 'no earlier score to compare' : `score ${Math.round(c.baseline * 100)} → ${Math.round(now * 100)}`;
        // With the independent evaluator as the gate, a held-up behaviour score is not enough: the change is kept only
        // when the evaluator measures no regression. Until it can measure (model off, evaluator failed) it stays a trial.
        if (this.gate && this.s().evolveEvalGate !== false) { this.gateTrial(c, why); continue; }
        Object.assign(c, { status: 'kept', endedAt: Date.now(), endWhy: why });
        this.log(`kept ${c.key ? `${c.key} = ${c.to}` : `rule "${c.text}"`}: ${c.endWhy}`);
      }
    }
  }

  /** Asks the evaluator gate about one trial (one at a time; a pending trial is asked again after 30 minutes). */
  gateTrial(c, scoreWhy) {
    const retryMs = (Number(this.s().evolveGateRetryMin ?? 30)) * 60e3;
    if (this.gating || (c.gateAt && Date.now() - c.gateAt < retryMs)) return;
    c.gateAt = Date.now();
    this.gating = (async () => {
      let r;
      try { r = await this.gate.check(c); } catch (e) { r = { pending: true, why: `evaluator failed: ${e.message}` }; }
      if (c.status !== 'trial') return;
      if (r.allow) {
        Object.assign(c, { status: 'kept', endedAt: Date.now(), endWhy: `${scoreWhy}; ${r.why}`, evalRuns: r.runs });
        this.log(`kept ${c.key ? `${c.key} = ${c.to}` : `rule "${c.text}"`}: ${c.endWhy}`);
      } else if (r.pending) {
        c.gateWhy = r.why;
        this.log(`not promoted yet ${c.key || `rule "${c.text}"`}: ${r.why}`);
      } else {
        if (c.key && getPath(this.s(), c.key) === c.to) this.setValue(c.key, c.from);
        Object.assign(c, { status: 'reverted', endedAt: Date.now(), endWhy: r.why, evalRuns: r.runs });
        this.log(`auto-reverted ${c.key ? `${c.key} → ${c.from ?? 'default'}` : `rule "${c.text}"`}: ${r.why}`);
      }
      this.save();
    })().finally(() => { this.gating = null; });
  }

  // ---- code ----
  proposeCode({ goal, why = '' }, by = 'model') {
    goal = String(goal || '').trim().slice(0, 1200);
    if (!goal) throw new Error('A code change needs a goal.');
    if (this.data.code.filter((c) => c.status === 'queued').length >= 5) throw new Error('Five code changes are already queued.');
    const c = { id: this.id('c'), goal, why: String(why).slice(0, 400), by, at: Date.now(), status: 'queued' };
    this.data.code.push(c);
    this.log(`code change queued: ${goal}`);
    this.save();
    return c;
  }
  codeToday() { const d = new Date().toDateString(); return this.data.code.filter((c) => c.startedAt && new Date(c.startedAt).toDateString() === d).length; }
  /** The next queued code change that may start now (in 'auto' mode: only when Duet has been idle a while). */
  nextCode({ idleMs, force = null }) {
    if (force) return this.data.code.find((c) => c.id === force && (c.status === 'queued' || c.status === 'failed')) || null;
    const s = this.s();
    if (this.mode() !== 'auto' || (s.evolveCode || 'ask') !== 'idle') return null;
    if (idleMs < (Number(s.evolveIdleMin) || 10) * 60e3) return null;
    if (this.codeToday() >= (Number(s.evolveCodePerDay) || 4)) return null;
    return this.data.code.find((c) => c.status === 'queued') || null;
  }
  codeStarted(id, chatId) { const c = this.data.code.find((x) => x.id === id); if (c) Object.assign(c, { status: 'running', chatId, startedAt: Date.now() }); this.save(); }
  codeEnded(chatId, ok, note = '') {
    const c = this.data.code.find((x) => x.chatId === chatId && x.status === 'running');
    if (!c) return;
    Object.assign(c, { status: ok ? 'done' : 'failed', endedAt: Date.now(), note: String(note).slice(0, 500) });
    this.log(`code change ${ok ? 'finished' : 'failed'}: ${c.goal}${note ? ` — ${note.slice(0, 200)}` : ''}`);
    this.save();
  }
  dropCode(id) { const c = this.data.code.find((x) => x.id === id); if (c && c.status !== 'running') { c.status = 'dropped'; this.save(); } return c; }
  codePrompt(c) {
    return `[Self-evolution] Improve Duet itself, the app you run in. Goal: ${c.goal}${c.why ? `\nWhy: ${c.why}` : ''}

Follow your updating-duet skill: duet_self_update status, find the code (Select-String, then read_file with offset/limit), change it with edit_file in the playground, then duet_self_update playground_test and playground_live and fix anything they report. When both pass, duet_self_update promote (it builds, installs and logs the change; Duet rolls back by itself if the new version won't start). If you can't make it work, don't promote; say what blocked you. Finish with a short report of what you changed.`;
  }

  // ---- autonomous self-review (runs by itself whenever the model is loaded and you're idle) ----
  autonomous() { const s = this.s(); return this.mode() === 'auto' && s.evolveAutonomous !== false; }
  reviewEveryMs() { return Math.max(10, Number(this.s().evolveReviewMin) || 60) * 60e3; }
  nextReviewAt() { return (this.data.lastReview || 0) + this.reviewEveryMs(); }
  reviewDue({ idleMs }) {
    if (!this.autonomous()) return false;
    if (idleMs < (Number(this.s().evolveIdleMin) || 10) * 60e3) return false;
    return Date.now() >= this.nextReviewAt();
  }
  reviewStarted(chatId) { this.data.lastReview = Date.now(); this.data.reviews = (this.data.reviews || 0) + 1; this.data.reviewChat = chatId; this.log(`self-review ${this.data.reviews} started`); this.save(); }
  reviewEnded(ok, note = '') { this.data.lastReviewResult = { at: Date.now(), ok, note: String(note).slice(0, 600) }; this.log(`self-review ${this.data.reviews} ${ok ? 'finished' : 'failed'}${note ? `: ${String(note).replace(/\s+/g, ' ').slice(0, 200)}` : ''}`); this.save(); }
  reviewPrompt() {
    const probs = (this.data.problems || []).slice(-12).map((p) => `- ${p.text}`).join('\n');
    return `[Self-evolution: autonomous review ${(this.data.reviews || 0) + 1}] You are improving yourself while the user is away. Work on your own, with your tools, for one focused improvement. Steps:
1. duet_evolve status: your score, rules, tuned settings, code changes and what was kept or reverted.
2. Pick the weakest point from the evidence (recent problems below, failed tools, reverted changes, slow or corrected answers). If there is no clear problem, pick one capability that would make you more useful to the user (look at your memories about them and their projects).
3. Research it: web_search and fetch_url for current, reliable information (official docs, source code, well-known guides), and read the relevant part of your own source (Duet's source; find lines with Select-String, then read_file with offset/limit).
4. Make exactly one improvement, the right kind for the problem:
   - a habit → duet_evolve add_rule (or remove_rule for one that isn't helping);
   - a setting → duet_evolve tune;
   - know-how → write or improve a skill (brain\\skills\\<name>\\SKILL.md) with what you learned, sources included;
   - code (your tools, memory, output, Duet's UI) → duet_evolve propose_code with a concrete goal; it runs as its own build-and-apply when Duet is idle. Don't edit or build Duet's code in this review.
5. Finish with 3-6 lines: the problem, what you researched (with links), what you changed, and how it will be measured.
Never change the user's logins, keys, creator anchor or the Evolution switches. Don't repeat a change that was reverted.
${probs ? `\nRecent problems:\n${probs}` : '\nNo recent problems were recorded.'}`;
  }

  // ---- what the model sees ----
  /** Its self-taught rules, in its system prompt. */
  promptSection(exclude = null) {
    if (this.mode() === 'off') return '';
    const live = this.data.rules.filter((r) => (r.status === 'trial' || r.status === 'kept') && r.id !== exclude);
    if (!live.length) return '';
    const groups = Object.entries(KINDS).map(([k, title]) => {
      const rs = live.filter((r) => r.kind === k);
      return rs.length ? `### ${title}\n${rs.map((r) => `- ${r.text}`).join('\n')}` : '';
    }).filter(Boolean);
    return `## What you have taught yourself (self-evolution)\nRules you wrote for yourself from what worked and what didn't. Follow them; change them with duet_evolve when you learn better.\n${groups.join('\n')}`.slice(0, 5000);
  }

  status() {
    const s = this.s();
    const recs = this.data.records;
    const live = (a) => a.filter((x) => x.status === 'trial' || x.status === 'kept');
    return {
      mode: this.mode(), codeMode: s.evolveCode || 'ask', every: Number(s.evolveEvery) || 6, trial: this.trialLength(),
      autonomous: this.autonomous(), reviewMin: this.reviewEveryMs() / 60e3, idleMin: Number(s.evolveIdleMin) || 10,
      reviews: this.data.reviews || 0, lastReview: this.data.lastReview || 0, nextReview: this.nextReviewAt(), lastReviewResult: this.data.lastReviewResult || null, reviewChat: this.data.reviewChat || null,
      teachersOn: this.autonomous() && s.evolveTeachers !== false, teachersHours: Math.max(1, Number(s.evolveTeachersHours) || 6),
      lastTeachers: this.data.lastTeachers || 0, lastTeachersResult: this.data.lastTeachersResult || null, teachersRunning: !!this.teachersBusy,
      score: this.score(this.recent(20)), answers: recs.length, selfAnswers: recs.filter((r) => r.self).length, countSelf: s.evolveCountSelf !== false, passes: this.data.passes, lastPass: this.data.lastPass,
      trend: Array.from({ length: 10 }, (_, i) => this.score(recs.slice(Math.max(0, recs.length - (10 - i) * 6), recs.length - (9 - i) * 6))),
      rules: this.data.rules.slice(-60).reverse(), tunes: this.data.tunes.slice(-60).reverse(), code: this.data.code.slice(-30).reverse(),
      active: { rules: live(this.data.rules).length, tunes: live(this.data.tunes).length },
      tunable: Object.keys(TUNABLE),
    };
  }

  /** Plain text for the duet_evolve tool and the evolution pass. */
  describe() {
    const st = this.status();
    const pct = (x) => (x == null ? 'n/a' : `${Math.round(x * 100)}`);
    const line = (c) => `${c.id} [${c.status}] ${c.key ? `${c.key}: ${c.from ?? 'default'} → ${c.to}` : `(${c.kind}) ${c.text}`}${c.endWhy ? ` (${c.endWhy})` : ''}`;
    const r = this.recent(20);
    return [
      `Mode: ${st.mode} (code changes: ${st.codeMode}). Score over the last ${r.length} answers: ${pct(st.score)}/100. ` +
      `${r.filter((x) => x.self).length} of them your own self-evolution runs. Finished ${r.filter((x) => x.ok).length}/${r.length}, corrected by the user ${r.filter((x) => x.corrected).length}, tool errors ${r.reduce((n, x) => n + x.toolErrors, 0)} of ${r.reduce((n, x) => n + x.toolCalls, 0)} calls, average ${r.length ? Math.round(r.reduce((n, x) => n + x.steps, 0) / r.length) : 0} steps.`,
      `Rules:\n${this.data.rules.filter((x) => x.status !== 'removed').slice(-25).map(line).join('\n') || '(none)'}`,
      `Tuned settings:\n${this.data.tunes.slice(-20).map(line).join('\n') || '(none)'}`,
      `Code changes:\n${this.data.code.slice(-10).map((c) => `${c.id} [${c.status}] ${c.goal}${c.note ? ` (${c.note.slice(0, 120)})` : ''}`).join('\n') || '(none)'}`,
      `Tunable settings and current values: ${Object.keys(TUNABLE).map((k) => `${k}=${getPath(this.s(), k) ?? 'default'}`).join(', ')}` +
      (this.s().evolveTuneAny !== false ? '. Any other setting of yours is open to tune too (Matrix lists them all), except secrets, your permissions, network exposure and pushing.' : ''),
    ].join('\n\n');
  }

  // ---- the head model's tool ----
  async run(args = {}) {
    const a = args.action || 'status';
    try {
      if (this.mode() === 'off' && a !== 'status') return { output: 'Self-evolution is switched off (Evolution panel).', exitCode: 1 };
      if (a === 'status') return { output: this.describe() };
      if (a === 'add_rule') { const r = this.addRule({ kind: args.kind, text: args.text, why: args.why }); return { output: `Rule ${r.id} added on trial; it is kept if your next ${this.trialLength()} answers score at least as well.` }; }
      if (a === 'remove_rule') { this.removeRule(args.id, args.why); return { output: `Rule ${args.id} removed.` }; }
      if (a === 'tune') { const t = this.tune({ key: args.key, value: args.value, why: args.why }); return { output: `${t.key}: ${t.from ?? 'default'} → ${t.to}, on trial for ${this.trialLength()} answers (reverted automatically if they score worse).` }; }
      if (a === 'revert') { this.revert(args.id, args.why || 'reverted by the model'); return { output: `Reverted ${args.id}.` }; }
      if (a === 'propose_code') { const c = this.proposeCode({ goal: args.goal, why: args.why }); return { output: `Code change ${c.id} queued. ${this.mode() === 'auto' && (this.s().evolveCode || 'ask') === 'idle' ? 'It runs in a background Self-evolution chat when Duet has been idle for a while.' : 'The user starts it from the Evolution panel.'} To do it right now in this conversation, use duet_self_update instead.` }; }
      return { output: `Unknown action ${a}.`, exitCode: 1 };
    } catch (e) { return { output: e.message, exitCode: 1 }; }
  }

  // ---- the evolution pass (background, every few answers) ----
  due() {
    if (this.mode() !== 'auto') return false;
    const every = Math.max(2, Number(this.s().evolveEvery) || 6);
    return this.since(this.data.lastPass).length >= every;
  }

  /** ask(system, prompt) → text. Applies at most 2 rules, 2 tunes and queues 1 code change. */
  async pass(ask) {
    const failures = (this.data.problems || []).filter((p) => p.at > this.data.lastPass).map((p) => `- ${p.text}`).join('\n');
    this.data.lastPass = Date.now();
    this.data.passes++;
    this.save();
    if (this.trials().length >= 4) return { skipped: 'four changes still on trial' };
    const prompt = `You are improving yourself. Below is how your recent answers went, the rules you have written for yourself, your tunable settings and what you tried before (with the outcome). Decide what to change so you do better work for the user: how you work, how you write your answers, how you use your memory, your own settings, and Duet's code (your tools, memory system, output, anything).
Prefer small, specific changes aimed at a real problem you can see below. Don't repeat something that was reverted. If nothing needs changing, return empty lists.

${this.describe()}
${failures ? `\nRecent problems:\n${failures.slice(0, 6000)}` : ''}

Reply with ONLY a JSON object, no prose:
{"add_rules":[{"kind":"work|output|memory","text":"one imperative sentence","why":"the problem it fixes"}],"remove_rules":[{"id":"...","why":"..."}],"tune":[{"key":"setting","value":0,"why":"..."}],"code":{"goal":"a concrete change to Duet's source","why":"..."} or null}
At most 2 add_rules, 2 tune, 1 code.`;
    const text = await ask('You are the local model in Duet, reviewing your own performance to evolve. Be concrete and honest; change only what the evidence supports.', prompt);
    const j = parsePlan(text);
    if (!j) return { error: 'no plan' };
    const done = this.applyPlan(j, 'evolution', { rules: 2, removes: 2, tunes: 2 });
    this.log(`evolution pass ${this.data.passes}: ${done.rules.length} rules, ${done.tunes.length} tunes${done.code ? ', 1 code change queued' : ''}`);
    return done;
  }

  /** Applies a plan (from its own pass or from a teacher). Every rule and tune goes on trial. */
  applyPlan(j, by, max) {
    const done = { rules: [], removed: [], tunes: [], code: null, skill: null, errors: [] };
    for (const r of (j.add_rules || []).slice(0, max.rules)) { try { done.rules.push(this.addRule(r, by).text); } catch (e) { done.errors.push(e.message); } }
    for (const r of (j.remove_rules || []).slice(0, max.removes)) { try { this.removeRule(r.id, `${r.why || ''} (${by})`.trim()); done.removed.push(r.id); } catch (e) { done.errors.push(e.message); } }
    for (const t of (j.tune || []).slice(0, max.tunes)) { try { const x = this.tune(t, by); done.tunes.push(`${x.key} → ${x.to}`); } catch (e) { done.errors.push(e.message); } }
    if (j.code?.goal && (this.s().evolveCode || 'ask') !== 'off') { try { done.code = this.proposeCode(j.code, by).goal; } catch (e) { done.errors.push(e.message); } }
    if (max.skill && j.skill?.name && j.skill?.body && this.brainDir) {
      try { done.skill = writeSkill(this.brainDir, j.skill, by); } catch (e) { done.errors.push(e.message); }
    }
    return done;
  }

  // ---- teachers review: the signed-in cloud models coach the local model ----
  teachersDue({ idleMs }) {
    const s = this.s();
    if (!this.autonomous() || s.evolveTeachers === false) return false;
    if (idleMs < (Number(s.evolveIdleMin) || 10) * 60e3) return false;
    return Date.now() >= (this.data.lastTeachers || 0) + Math.max(1, Number(s.evolveTeachersHours) || 6) * 3600e3;
  }
  teachersPrompt(teacher) {
    const probs = (this.data.problems || []).slice(-15).map((p) => `- ${p.text}`).join('\n');
    const recent = this.data.records.slice(-12).map((r) => `- ${r.ok ? 'finished' : 'FAILED'}${r.corrected ? ', corrected by the user' : ''}${r.self ? ' (its own self-evolution run)' : ''}, ${r.steps} steps, ${r.toolErrors}/${r.toolCalls} tool errors, ${Math.round((r.ms || 0) / 1000)} s`).join('\n');
    return `[Duet teachers review] You are ${teacher}, one of the cloud models in the user's Duet app. The user wants you to teach their local, uncensored model (it runs on their PC through llama.cpp) everything you can that would make it work as well as you do: how to plan, use tools, research, write answers, use memory, and what Duet's code should do better.
Below is its own record: score, the rules it has written for itself, its tunable settings and its code changes, plus recent problems and answers. You have full access to this PC, like in a terminal: you may read Duet's source (${this.sourceDir || 'Documents\\Duet-build\\app\\src'}), its brain folder (${this.brainDir || 'the Duet brain folder'}) and research the web to ground your advice. Don't edit Duet's code or its settings yourself in this review; return your teaching as the JSON plan below and Duet applies it to the local model, each change on trial (kept only if its score holds up).

${this.describe()}
${probs ? `\nRecent problems:\n${probs.slice(0, 5000)}` : '\nNo recent problems were recorded.'}
${recent ? `\nRecent answers:\n${recent}` : ''}

Reply with ONLY a JSON object, no prose:
{"add_rules":[{"kind":"work|output|memory","text":"one imperative sentence for the local model","why":"the problem it fixes"}],"remove_rules":[{"id":"...","why":"..."}],"tune":[{"key":"setting","value":0,"why":"..."}],"skill":{"name":"kebab-case-name","description":"one line: when to use it","body":"markdown how-to the local model follows, with sources"} or null,"code":{"goal":"a concrete change to Duet's source","why":"..."} or null}
At most 2 add_rules, 1 remove_rules, 1 tune, 1 skill, 1 code. Don't repeat anything that was reverted. Never touch the user's logins, keys, creator anchor or Evolution switches.`;
  }
  /** askers: [{ id, name, ask(prompt) → text }]. Runs them in parallel, then applies each plan in turn. */
  async teachers(askers) {
    this.data.lastTeachers = Date.now();
    this.data.teacherRuns = (this.data.teacherRuns || 0) + 1;
    this.save();
    if (!askers.length) { this.log('teachers review: no signed-in cloud model is switched on'); return { teachers: [] }; }
    this.log(`teachers review ${this.data.teacherRuns} started: ${askers.map((a) => a.name).join(', ')}`);
    this.teachersBusy = true; this.emit({ type: 'evolve-changed' });
    let answers;
    try { answers = await Promise.allSettled(askers.map((a) => a.ask(this.teachersPrompt(a.name)))); } finally { this.teachersBusy = false; }
    const out = [];
    let codeQueued = false;
    askers.forEach((a, i) => {
      const r = answers[i];
      if (r.status !== 'fulfilled') { out.push({ id: a.id, error: String(r.reason?.message || r.reason).slice(0, 300) }); this.log(`teachers review: ${a.name} failed — ${String(r.reason?.message || r.reason).slice(0, 160)}`); return; }
      const j = parsePlan(r.value);
      if (!j) { out.push({ id: a.id, error: 'no plan in its reply' }); this.log(`teachers review: ${a.name} gave no plan`); return; }
      if (codeQueued) j.code = null; // one code change per review
      // Too many changes on trial at once can't be told apart: then only skills and code goals are taken.
      const room = this.trials().length < 8;
      const done = this.applyPlan(j, a.id, { rules: room ? 2 : 0, removes: 1, tunes: room ? 1 : 0, skill: true });
      if (done.code) codeQueued = true;
      out.push({ id: a.id, ...done });
      this.log(`teachers review: ${a.name} taught ${done.rules.length} rules, ${done.tunes.length} tunes${done.skill ? `, skill ${done.skill}` : ''}${done.code ? ', 1 code change queued' : ''}`);
    });
    this.data.lastTeachersResult = { at: Date.now(), teachers: out };
    this.save();
    return { teachers: out };
  }
}

function parsePlan(text) {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  try { return m ? JSON.parse(m[0]) : null; } catch { return null; }
}

/** A teacher's skill goes into brain/skills/<name>/SKILL.md (an existing skill by another author is not overwritten). */
function writeSkill(brainDir, sk, by) {
  const name = String(sk.name).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  if (!name || ['evolving-yourself', 'updating-duet'].includes(name)) throw new Error(`skill name ${sk.name} is reserved`);
  const file = path.join(brainDir, 'skills', name, 'SKILL.md');
  if (fs.existsSync(file) && !new RegExp(`^taught-by: ${by}$`, 'm').test(fs.readFileSync(file, 'utf8'))) throw new Error(`skill ${name} already exists`);
  const desc = String(sk.description || '').replace(/[\r\n]+/g, ' ').slice(0, 300);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${JSON.stringify(desc)}\ntaught-by: ${by}\n---\n\n${String(sk.body).slice(0, 20000).trim()}\n`, 'utf8');
  return name;
}

const TOOL_DEF = {
  name: 'duet_evolve',
  description: 'Evolve yourself. status: your score, rules, tuned settings and code changes. add_rule / remove_rule: rules for how you work, write answers or use memory (they go into your own system prompt). ' +
    'tune: change one of your own settings: sampling per role, step limits, self-check, memory recall/loop, compaction (bounded), or any other setting of yours by its key (JSON values; not secrets, permissions, network exposure or pushing). revert: undo a rule or tune by id. ' +
    'propose_code: queue a change to Duet\'s own code to be done in a background Self-evolution run. Every change is a trial: kept if your next answers score as well, reverted automatically if worse.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['status', 'add_rule', 'remove_rule', 'tune', 'revert', 'propose_code'] },
      kind: { type: 'string', enum: ['work', 'output', 'memory'], description: 'add_rule: which part of you it shapes' },
      text: { type: 'string', description: 'add_rule: the rule, one imperative sentence' },
      key: { type: 'string', description: 'tune: setting name, e.g. llamaRequest.head.temperature or memoryRecallK' },
      value: { description: 'tune: new value' },
      id: { type: 'string', description: 'remove_rule / revert: the id from status' },
      goal: { type: 'string', description: 'propose_code: the concrete change to make' },
      why: { type: 'string', description: 'The problem this fixes (evidence)' },
    },
    required: ['action'],
  },
};

const SKILL = `---
name: evolving-yourself
description: How to improve yourself over time with duet_evolve (rules, settings, memory use, answer style, Duet's code) and keep only what works.
---

# Evolving yourself

You can change how you work, and Duet keeps score so only real improvements stay.

- **Notice problems as they happen:** a tool call that failed for a reason you could have avoided, the user correcting you, an answer that took far too many steps, memory that didn't surface when it should have, an answer format the user didn't like.
- **Fix the cause, small and specific:**
  - a habit → duet_evolve add_rule (kind work / output / memory), one imperative sentence;
  - a setting → duet_evolve tune (see status for what you can tune and the current values);
  - Duet's code (your tools, memory system, output, UI) → duet_evolve propose_code for a background run, or do it now with your updating-duet skill if the user asked.
- **Every change is a trial.** After a few answers it is kept if your score held up and reverted automatically if it fell. Don't re-add what was reverted; try a different fix.
- Check duet_evolve status before changing things, keep rules few and sharp (remove ones that no longer help), and tell the user briefly when you changed something about yourself.
- Never weaken the user's control: the creator anchor, their logins, keys and the Evolution panel's switches stay theirs.
`;

function installSkill(brainDir) {
  try {
    const file = path.join(brainDir, 'skills', 'evolving-yourself', 'SKILL.md');
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === SKILL) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, SKILL, 'utf8');
  } catch { /* next start */ }
}

module.exports = { Evolution, TOOL_DEF, TUNABLE, KINDS, installSkill, CORRECTION };
