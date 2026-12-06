// Independent identity (directive section 16): structured behavioural state measured from its own replies, not a
// giant persona prompt; a name it chooses and explains, used only once a creator acknowledges it.
//
//   const id = new Identity({ dir, isOwner, now, maturityDays = 30, legacy })
//   id.observeReply(text, { tools, topics, model })   measures the reply (no model call) and updates the traits
//   id.noteStance('disagreed' | 'corrected-self' | 'uncertain' | 'checked-first', { note, by })
//   id.maturity() → { mature, days, target, consistency, why }
//   id.proposeName({ name, reason, model }) · id.acknowledge({ by }) · id.decline({ by, why })
//   id.displayName() → the acknowledged name, else the neutral identifier 'Local'
//   id.promptBlock() → a short summary of its measured tendencies for its system prompt
//   id.status()
//
// Traits are running means in -1..1 (or 0..1) with a count and a consistency (1 − normalised spread of the
// recent values). Identity is stored outside any model, so it survives restarts and engine changes.
const fs = require('fs');
const path = require('path');
const { loadJson } = require('./jsonstore');

const DAY = 864e5;
const STANCES = ['disagreed', 'corrected-self', 'uncertain', 'checked-first'];
const BANNED = /^(claude|gemini|chatgpt|gpt|grok|local|assistant|ai|bot|copilot|siri|alexa|cortana|hermes|qwen)$/i;
const MODELISH = /qwen|huihui|gguf|heretic|abliterat|uncensor|llama|mistral/i;
const MIN_REPLIES_PER_DAY = 3;

const count = (re, s) => (String(s).match(re) || []).length;
/** Style measurements of one reply, 0..1 each (length is characters). */
function measureReply(text, { tools = [] } = {}) {
  const s = String(text || '');
  const words = Math.max(1, s.split(/\s+/).filter(Boolean).length);
  const per = (n) => Math.min(1, (n / words) * 25);
  return {
    length: s.length,
    uncertainty: per(count(/\b(not sure|unsure|i think|maybe|perhaps|might|could be wrong|not certain|probably|i suspect)\b/gi, s)),
    disagreement: per(count(/\b(i disagree|actually,|that's not right|that is not right|not quite|i don't think so|that's wrong|incorrect)\b/gi, s)),
    questions: Math.min(1, count(/\?/g, s) / 3),
    code: s.includes('```') ? 1 : 0,
    humor: Math.min(1, count(/(\bha(ha)?\b|\blol\b|😄|😅|😂|🙂|😉|\bfun\b)/gi, s) / 2),
    enthusiasm: Math.min(1, count(/!/g, s) / 4),
    tools: Math.min(1, (tools || []).length / 3),
  };
}

class Identity {
  constructor({ dir, isOwner = () => false, now = () => Date.now(), maturityDays = 30, legacy = null }) {
    this.dir = dir; this.isOwner = isOwner; this.now = now; this.maturityDays = Math.max(1, Number(maturityDays) || 30);
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'identity.json');
    this.data = loadJson(this.file, null) || { traits: {}, interests: {}, days: {}, engines: [], stances: {}, stanceLog: [], name: null, declined: [], since: this.now() };
    if (!this.data.name && legacy?.name) {
      this.data.name = { name: String(legacy.name).slice(0, 40), reason: String(legacy.reason || '').slice(0, 400), status: 'acknowledged', proposedAt: Date.parse(legacy.chosenAt) || this.now(), acknowledgedBy: ['(chosen before acknowledgment existed)'], chosenBy: legacy.chosenBy || 'model' };
      this.save();
    }
  }
  save() { const t = this.file + '.tmp'; fs.writeFileSync(t, JSON.stringify(this.data, null, 1)); fs.renameSync(t, this.file); }

  observeReply(text, { tools = [], topics = [], model = null } = {}) {
    const m = measureReply(text, { tools });
    for (const [k, v] of Object.entries(m)) {
      if (k === 'length') continue;
      const tr = this.data.traits[k] ||= { value: 0, n: 0, recent: [] };
      tr.n++; tr.value += (v - tr.value) / Math.min(tr.n, 200); // running mean, slowly forgetting after 200
      tr.recent.push(Math.round(v * 1000) / 1000); if (tr.recent.length > 60) tr.recent.shift();
    }
    const len = this.data.traits.length ||= { value: 0, n: 0, recent: [] };
    len.n++; len.value += (m.length - len.value) / Math.min(len.n, 200);
    for (const tp of topics || []) { const k = String(tp).toLowerCase().slice(0, 40); if (k) this.data.interests[k] = (this.data.interests[k] || 0) + 1; }
    const day = new Date(this.now()).toISOString().slice(0, 10);
    this.data.days[day] = (this.data.days[day] || 0) + 1;
    const keys = Object.keys(this.data.days).sort(); if (keys.length > 400) for (const k of keys.slice(0, keys.length - 400)) delete this.data.days[k];
    if (model && this.data.engines.at(-1)?.model !== model) this.data.engines.push({ model: String(model).slice(0, 120), since: this.now() });
    this.save();
    return m;
  }

  consistencyOf(tr) {
    const r = tr?.recent || [];
    if (r.length < 5) return null;
    const mean = r.reduce((a, b) => a + b, 0) / r.length;
    const sd = Math.sqrt(r.reduce((a, b) => a + (b - mean) ** 2, 0) / r.length);
    return Math.max(0, 1 - sd * 2); // sd 0 → 1, sd 0.5 (half the time 0, half 1) → 0
  }

  noteStance(kind, { note = '', by = 'model' } = {}) {
    if (!STANCES.includes(kind)) throw new Error(`Stances: ${STANCES.join(', ')}.`);
    this.data.stances[kind] = (this.data.stances[kind] || 0) + 1;
    this.data.stanceLog.push({ kind, note: String(note).slice(0, 200), by, at: this.now() });
    if (this.data.stanceLog.length > 200) this.data.stanceLog.shift();
    this.save();
  }

  meaningfulDays() { return Object.values(this.data.days).filter((n) => n >= MIN_REPLIES_PER_DAY).length; }

  maturity() {
    const days = this.meaningfulDays();
    const keys = ['uncertainty', 'disagreement', 'questions', 'humor', 'enthusiasm'];
    const cs = keys.map((k) => this.consistencyOf(this.data.traits[k])).filter((x) => x != null);
    const consistency = cs.length ? cs.reduce((a, b) => a + b, 0) / cs.length : 0;
    const r = (x) => Math.round(x * 100) / 100;
    if (days < this.maturityDays) return { mature: false, days, target: this.maturityDays, consistency: r(consistency), why: `${days} of ${this.maturityDays} meaningful days` };
    if (consistency < 0.7) return { mature: false, days, target: this.maturityDays, consistency: r(consistency), why: `behaviour not consistent yet (${r(consistency)} < 0.7)` };
    return { mature: true, days, target: this.maturityDays, consistency: r(consistency), why: 'enough days, consistent behaviour' };
  }

  proposeName({ name, reason = '', model = null } = {}) {
    const n = String(name || '').replace(/["'`*_]/g, '').trim();
    if (!n || n.length > 32 || BANNED.test(n) || MODELISH.test(n)) throw new Error(`Not a usable name: ${n || '(empty)'} (no assistant, product or model names).`);
    if (String(reason).trim().length < 5) throw new Error('Explain the choice: a name needs a reason.');
    this.data.name = { name: n, reason: String(reason).trim().slice(0, 400), model, status: 'proposed', proposedAt: this.now(), acknowledgedBy: [], chosenBy: 'model' };
    this.save();
    return this.data.name;
  }
  acknowledge({ by } = {}) {
    if (!this.isOwner(by)) throw new Error('Only an owner (a creator) acknowledges the name.');
    const nm = this.data.name;
    if (!nm) throw new Error('No name has been proposed.');
    nm.status = 'acknowledged';
    if (!nm.acknowledgedBy.includes(by)) nm.acknowledgedBy.push(by);
    nm.acknowledgedAt ||= this.now();
    this.save();
    return nm;
  }
  decline({ by, why = '' } = {}) {
    if (!this.isOwner(by)) throw new Error('Only an owner (a creator) declines the name.');
    const nm = this.data.name;
    if (!nm) throw new Error('No name has been proposed.');
    this.data.declined.push({ name: nm.name, reason: nm.reason, by, why: String(why).slice(0, 200), at: this.now() });
    this.data.name = null; this.save();
  }
  /** A creator named it in the old naming box: acknowledged as theirs. */
  nameByCreator({ name } = {}) {
    const n = String(name || '').trim().slice(0, 40);
    if (!n) throw new Error('A name is needed.');
    this.data.name = { name: n, reason: '', status: 'acknowledged', proposedAt: this.now(), acknowledgedBy: ['(named by a creator)'], chosenBy: 'user' };
    this.save();
    return this.data.name;
  }
  /** Forget the name (the model chooses again later). */
  clearName() { this.data.name = null; this.save(); }
  displayName() { return this.data.name?.status === 'acknowledged' ? this.data.name.name : 'Local'; }

  promptBlock() {
    const tr = this.data.traits;
    const lvl = (k) => { const v = tr[k]?.value; return v == null ? null : v > 0.5 ? 'often' : v > 0.15 ? 'sometimes' : 'rarely'; };
    const parts = [];
    const nm = this.displayName();
    parts.push(nm === 'Local' ? 'You have no name yet (Local is a neutral placeholder).' : `Your name is ${nm}${this.data.name?.reason ? ` (you chose it: ${this.data.name.reason.slice(0, 160)})` : ''}.`);
    const traits = [['uncertainty', 'say when you are unsure'], ['disagreement', 'disagree openly'], ['questions', 'ask questions'], ['humor', 'use light humour'], ['code', 'answer with code']]
      .map(([k, d]) => (lvl(k) ? `${lvl(k)} ${d}` : null)).filter(Boolean);
    // coarse on purpose (levels, not numbers; interests in a fixed order): this sits in the cached system prompt
    if (traits.length && (tr.uncertainty?.n || 0) >= 5) parts.push(`Measured tendencies from your past replies: you ${traits.join(', ')}.`);
    const ints = Object.entries(this.data.interests).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k).sort();
    if (ints.length) parts.push(`What you work on most: ${ints.join(', ')}.`);
    parts.push('These are measured habits, not feelings; do not claim feelings or consciousness. Truth comes before agreement: disagree when the evidence says so, and say what you do not know.');
    return parts.join(' ');
  }

  status() {
    const traits = {};
    for (const [k, v] of Object.entries(this.data.traits)) traits[k] = { value: Math.round(v.value * 1000) / 1000, n: v.n, consistency: this.consistencyOf(v) == null ? null : Math.round(this.consistencyOf(v) * 100) / 100 };
    return {
      name: this.data.name, displayName: this.displayName(), declined: this.data.declined, traits,
      interests: Object.entries(this.data.interests).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([topic, n]) => ({ topic, n })),
      meaningfulDays: this.meaningfulDays(), engines: this.data.engines, stances: this.data.stances, maturity: this.maturity(), since: this.data.since,
    };
  }
}

module.exports = { Identity, measureReply, STANCES };
