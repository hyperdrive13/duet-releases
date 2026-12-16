// Saved prompts: reusable messages you start with "/" in the message box (for example /review-gcode).
// {{input}} in a prompt is replaced by whatever you type after the command; otherwise that text is added at the end.
// "who" optionally picks who answers: claude, gemini, chatgpt, grok, local or all.
const fs = require('fs');
const path = require('path');

const STARTERS = [
  { name: 'explain', description: 'Explain something simply, step by step', text: 'Explain this simply, step by step, with a short example:\n\n{{input}}' },
  { name: 'summarize', description: 'Five bullet points plus action items', text: 'Summarize this in 5 bullet points, then list any action items:\n\n{{input}}' },
  { name: 'review-gcode', description: 'Check G-code for problems and suggest fixes', text: 'Review this G-code for problems (temperatures, speeds, retraction, start and end sequence, anything risky for the printer) and suggest fixes:\n\n{{input}}' },
  { name: 'checklist', description: 'An interactive checklist you can tick off', text: 'Make me an interactive checklist (as an artifact) for: {{input}}' },
  { name: 'compare', description: 'All models argue the options, then agree', text: 'Compare the options below. Each of you argue for the choice you think is best, then agree on one recommendation and why:\n\n{{input}}', who: 'all' },
];
const slug = (s) => String(s || '').toLowerCase().replace(/^\//, '').replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

class Prompts {
  constructor(userDataDir) {
    this.file = path.join(userDataDir, 'prompts.json');
    // Damaged: kept aside as prompts.json.corrupt-<time>, so writing the starters cannot overwrite the saved prompts.
    const { loadJson, keepDamaged } = require('./jsonstore');
    this.items = fs.existsSync(this.file) ? loadJson(this.file, null) : null;
    if (this.items !== null && !Array.isArray(this.items)) { keepDamaged(this.file, 'not a list of prompts'); this.items = null; }
    if (!Array.isArray(this.items)) {
      const now = Date.now();
      this.items = STARTERS.map((p, i) => ({ ...p, uses: 0, createdAt: now + i }));
      this.write();
    }
  }
  write() { fs.writeFileSync(this.file, JSON.stringify(this.items, null, 2)); }
  list() { return [...this.items].sort((a, b) => (b.uses || 0) - (a.uses || 0) || a.name.localeCompare(b.name)); }
  /** Creates or updates a prompt. `previous` is its old name when renaming. */
  save({ name, description = '', text, who = '', previous = null }) {
    const n = slug(name);
    if (!n) throw new Error('Give the prompt a command name, like review-gcode.');
    if (!String(text || '').trim()) throw new Error('The prompt needs some text.');
    if (who && !['claude', 'gemini', 'chatgpt', 'grok', 'local', 'all'].includes(who)) who = '';
    const clash = this.items.find((p) => p.name === n && p.name !== previous);
    if (clash) throw new Error(`/${n} already exists. Pick another name.`);
    const old = this.items.find((p) => p.name === (previous || n));
    const item = { ...(old || { uses: 0, createdAt: Date.now() }), name: n, description: String(description).slice(0, 120), text: String(text).slice(0, 20000), who };
    this.items = [...this.items.filter((p) => p !== old), item];
    this.write();
    return item;
  }
  remove(name) { this.items = this.items.filter((p) => p.name !== name); this.write(); return true; }
  used(name) { const p = this.items.find((x) => x.name === name); if (p) { p.uses = (p.uses || 0) + 1; p.lastUsed = Date.now(); this.write(); } return true; }
}

/** "/name rest" -> the prompt text with {{input}} filled in (or rest added at the end). Returns null if no such prompt. */
function expand(items, value) {
  const m = /^\/([a-z0-9-]+)(?:\s+([\s\S]*))?$/i.exec(String(value).trim());
  if (!m) return null;
  const p = items.find((x) => x.name === m[1].toLowerCase());
  if (!p) return null;
  const rest = (m[2] || '').trim();
  const text = p.text.includes('{{input}}') ? p.text.split('{{input}}').join(rest) : (rest ? `${p.text}\n\n${rest}` : p.text);
  return { prompt: p, text: text.trim() };
}

module.exports = { Prompts, expand, slug };
