// Hand-off: when a paid model (Claude, Gemini, ChatGPT, Grok) is nearly out of its subscription limit, its work moves
// to the local model with a structured brief, so nothing is lost and you keep going.
//   - levels: per model, the percent of a limit or budget at which its steps go to the local model
//   - log: every hand-off that happened (handoffs.json)
//   - inbox: briefs Claude Code (or anything else) drops in a folder; Duet turns each into a chat the local model continues
const fs = require('fs');
const path = require('path');
const os = require('os');

const PAID = ['claude', 'gemini', 'chatgpt', 'grok'];
const DEFAULT_LEVEL = 90;

/** What a hand-off brief must hold, so the local model can continue without asking. */
const BRIEF_PROMPT =
  'Write a hand-off brief so another engineer can continue this work immediately without asking anything. Use exactly these sections:\n' +
  '## Goal\nWhat the user wants in the end, in their terms.\n' +
  '## Done so far\nWhat has been built, changed or decided, as short bullets with results.\n' +
  '## Facts and decisions\nEvery fact about the user, their setup and constraints, and every decision with its reason.\n' +
  '## Files, commands and code\nExact paths, commands, settings, identifiers and numbers that matter.\n' +
  '## Open problems\nWhat failed or is unverified, with the exact error text when there was one.\n' +
  '## Next step\nThe single next action to take, then the ones after it.\n' +
  'At most 600 words. Keep exact paths, numbers and names; drop pleasantries and repetition. Output only the brief.';

/** A Duet skill the local model follows when it takes over. Installed into the brain's skills folder. */
const TAKEOVER_SKILL = `---
name: taking-over-a-handoff
description: How to continue work handed over from Claude, Gemini, ChatGPT, Grok or Claude Code when their subscription limit runs low. Use whenever a message starts with a hand-off brief or says you are taking over.
---

# Taking over a hand-off

A paid model ran low on its subscription limit, so its work came to you with a brief (Goal, Done so far, Facts and decisions, Files, Open problems, Next step).

1. Read the whole brief first. If it names a transcript file, read the end of it with read_file when the brief leaves something unclear.
2. Check the real state before acting: list_dir / read_file the files it names, run the status commands it mentions. The brief can be out of date; the files are the truth.
3. Continue from **Next step**. Do the work yourself with your tools (write files, run, test, fix) until it works.
4. Keep the user's decisions and constraints from the brief. Don't redo finished work and don't ask questions the brief already answers.
5. Finish with: what you continued, what now works (and how you checked), and what is still open.
`;

/** Percent of a limit at which a model's steps go to the local model (0 = only when it really runs out). */
function levelFor(s, model) {
  const v = s.handoffAt && s.handoffAt[model];
  if (v != null && v !== '') return Math.max(0, Math.min(100, Number(v) || 0));
  if (Number(s.claudeHandoffPct) > 0) return Number(s.claudeHandoffPct);
  return DEFAULT_LEVEL;
}

class Handoff {
  constructor({ dataDir, getSettings, brainDir, emit }) {
    Object.assign(this, { dataDir, getSettings, brainDir, emit });
    this.logFile = path.join(dataDir, 'handoffs.json');
    // Damaged: kept aside as handoffs.json.corrupt-<time>, so the next save cannot overwrite it.
    this.log = require('./jsonstore').loadJson(this.logFile, []);
    if (!Array.isArray(this.log)) { if (fs.existsSync(this.logFile)) require('./jsonstore').keepDamaged(this.logFile, 'not a list'); this.log = []; }
    this.watcher = null;
  }

  inboxDir() {
    const s = this.getSettings();
    return s.handoffInbox || path.join(os.homedir(), 'Documents', 'Duet Handoffs', 'inbox');
  }

  level(model) { return levelFor(this.getSettings(), model); }
  levels() { return Object.fromEntries(PAID.map((m) => [m, this.level(m)])); }

  record(ev) {
    this.log.unshift({ at: Date.now(), chatId: ev.chatId, chatTitle: ev.chatTitle || '', from: ev.from, reason: String(ev.reason || '').slice(0, 200), manual: !!ev.manual, before: ev.before || 0, after: ev.after || 0, by: ev.by || '' });
    this.log = this.log.slice(0, 100);
    try { fs.writeFileSync(this.logFile, JSON.stringify(this.log)); } catch { /* best-effort */ }
  }

  /** Puts the take-over skill in the brain so the local model knows how to continue a hand-off. */
  installSkill() {
    try {
      const dir = path.join(this.brainDir, 'skills', 'taking-over-a-handoff');
      const file = path.join(dir, 'SKILL.md');
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === TAKEOVER_SKILL) return false;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, TAKEOVER_SKILL, 'utf8');
      return true;
    } catch { return false; }
  }

  // ---- inbox ----
  static parse(text) {
    const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
    const meta = {};
    if (m) for (const line of m[1].split(/\r?\n/)) { const i = line.indexOf(':'); if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim().replace(/^["']|["']$/g, ''); }
    return { meta, body: (m ? m[2] : text).trim() };
  }

  inbox() {
    const dir = this.inboxDir();
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => /\.md$/i.test(f)); } catch { return []; }
    return files.map((f) => {
      const full = path.join(dir, f);
      try {
        const st = fs.statSync(full);
        const { meta, body } = Handoff.parse(fs.readFileSync(full, 'utf8'));
        return { file: f, title: meta.title || f.replace(/\.md$/i, ''), from: meta.from || 'Claude Code', project: meta.project || '', transcript: meta.transcript || '',
          created: meta.created || new Date(st.mtimeMs).toISOString(), size: body.length, preview: body.slice(0, 280) };
      } catch { return null; }
    }).filter(Boolean).sort((a, b) => String(b.created).localeCompare(String(a.created)));
  }

  read(file) {
    const full = path.join(this.inboxDir(), path.basename(String(file)));
    return { full, ...Handoff.parse(fs.readFileSync(full, 'utf8')) };
  }

  /** Moves a brief out of the inbox once it has been used or dismissed. */
  archive(file) {
    const dir = this.inboxDir();
    const src = path.join(dir, path.basename(String(file)));
    const doneDir = path.join(path.dirname(dir), 'done');
    fs.mkdirSync(doneDir, { recursive: true });
    const dst = path.join(doneDir, `${Date.now()}-${path.basename(src)}`);
    try { fs.renameSync(src, dst); } catch { fs.copyFileSync(src, dst); fs.unlinkSync(src); }
    return dst;
  }

  /** Watches the inbox and tells the window when a new brief arrives. */
  watch() {
    const dir = this.inboxDir();
    try { fs.mkdirSync(dir, { recursive: true }); } catch { return; }
    try { this.watcher?.close(); } catch { /* none */ }
    let timer = null;
    try {
      this.watcher = fs.watch(dir, () => { clearTimeout(timer); timer = setTimeout(() => this.emit({ type: 'handoff-inbox', items: this.inbox() }), 400); });
    } catch { /* folder on a drive that can't be watched: the window still checks when it opens */ }
  }
}

module.exports = { Handoff, BRIEF_PROMPT, PAID, DEFAULT_LEVEL, levelFor };
