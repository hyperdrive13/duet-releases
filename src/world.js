'use strict';
/**
 * The world model (directive section 11): what Duet knows about creators, projects, apps, hardware, files, tools and
 * conditions, each fact with its provenance and freshness, and observations, assumptions and predictions kept apart.
 *
 *   const w = new World({ dir });
 *   w.observe(subject, attribute, value, { source, ttlHours })   a source is required
 *   w.assume(subject, attribute, value, { source, why })         used only while nothing is observed
 *   w.predict(subject, attribute, value, { source, basis, due }) never the current value; scored by later observations
 *   w.get(subject, attribute) → { value, kind, source, at, fresh, conflicts, predictions, history }
 *   w.about(subject) · w.subjects() · w.stale() · w.accuracy() · w.ingestSystem(gatherResult)
 *   w.view(prefix, fn(name) → {attr: value} | null, source)     registries answer for "prefix:name" subjects, live
 *   w.provider()                                                  the model's "world" tool
 */
const fs = require('fs');
const path = require('path');

const KINDS = ['observation', 'assumption', 'prediction'];
const DEFAULT_TTL_H = 24 * 7;
const same = (a, b) => {
  if (typeof a === 'number' && typeof b === 'number') return a === b || Math.abs(a - b) <= 0.1 * Math.max(Math.abs(a), Math.abs(b));
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
};
const show = (v) => (typeof v === 'string' ? v : JSON.stringify(v));

class World {
  constructor({ dir, now = () => Date.now() }) {
    this.dir = dir; this.now = now; this.file = path.join(dir, 'world.json');
    this.facts = {}; this.views = {};
    this.facts = require('./jsonstore').loadJson(this.file, {}).facts || {};
  }
  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ facts: this.facts }));
    fs.renameSync(tmp, this.file);
  }
  key(s, a) { return `${String(s).trim()}\n${String(a).trim()}`; }
  entries(s, a) { return (this.facts[this.key(s, a)] ||= []); }

  add(kind, subject, attribute, value, o = {}) {
    if (!subject || !attribute) throw new Error('A fact needs a subject and an attribute.');
    if (kind === 'observation' && !o.source) throw new Error('An observation needs a source (where it was seen).');
    const at = this.now();
    const e = { kind, value, source: String(o.source || 'model').slice(0, 120), at };
    if (kind === 'observation') e.ttl = (o.ttlHours ?? DEFAULT_TTL_H) * 3600000;
    if (o.why) e.why = String(o.why).slice(0, 300);
    if (kind === 'prediction') { e.basis = String(o.basis || '').slice(0, 300); e.due = o.due || null; e.status = 'pending'; }
    const list = this.entries(subject, attribute);
    if (kind === 'observation') for (const p of list) if (p.kind === 'prediction' && p.status === 'pending') { p.status = same(p.value, value) ? 'hit' : 'miss'; p.resolvedAt = at; p.actual = value; }
    list.push(e);
    // Keep the newest 50 per fact, but never drop a scored prediction (it is the accuracy history).
    if (list.length > 50) { const drop = list.findIndex((x) => x.kind !== 'prediction'); if (drop >= 0) list.splice(drop, 1); }
    this.save();
    return e;
  }
  observe(s, a, v, o) { return this.add('observation', s, a, v, o); }
  assume(s, a, v, o) { return this.add('assumption', s, a, v, o); }
  predict(s, a, v, o) { return this.add('prediction', s, a, v, o); }

  view(prefix, fn, source) { this.views[prefix] = { fn, source }; return this; }
  fromView(subject) {
    const i = String(subject).indexOf(':');
    if (i < 0) return null;
    const v = this.views[subject.slice(0, i)];
    if (!v) return null;
    try { return { attrs: v.fn(subject.slice(i + 1)) || null, source: v.source }; } catch { return null; }
  }

  get(subject, attribute) {
    const now = this.now();
    const v = this.fromView(subject);
    if (v?.attrs && attribute in v.attrs) return { subject, attribute, value: v.attrs[attribute], kind: 'observation', source: v.source, at: now, fresh: true, conflicts: [], predictions: [], history: [] };
    const list = this.facts[this.key(subject, attribute)] || [];
    const obs = list.filter((e) => e.kind === 'observation');
    const fresh = (e) => now - e.at < e.ttl;
    const top = obs.at(-1) || list.filter((e) => e.kind === 'assumption').at(-1) || null;
    return {
      subject, attribute,
      value: top?.value, kind: top?.kind || null, source: top?.source || null, at: top?.at || null,
      fresh: top ? (top.kind === 'observation' ? fresh(top) : false) : false,
      why: top?.why,
      conflicts: top?.kind === 'observation' ? obs.filter((e) => e !== top && fresh(e) && !same(e.value, top.value) && e.source !== top.source) : [],
      predictions: list.filter((e) => e.kind === 'prediction'),
      history: list.filter((e) => e !== top),
    };
  }
  about(subject) {
    const out = {};
    const v = this.fromView(subject);
    if (v?.attrs) for (const a of Object.keys(v.attrs)) out[a] = this.get(subject, a);
    for (const k of Object.keys(this.facts)) { const [s, a] = k.split('\n'); if (s === subject && !out[a]) out[a] = this.get(s, a); }
    return out;
  }
  /** Facts about the subjects a message mentions, for the context compiler: [{ text, source, at }]. */
  relevant(query, k = 6) {
    const STOP = new Set(['the', 'and', 'for', 'with', 'my', 'new', 'what', 'how', 'this', 'that', 'from', 'into', 'about']);
    const q = new Set((String(query || '').toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter((w) => !STOP.has(w)));
    if (!q.size) return [];
    const out = [];
    for (const s of this.subjects()) {
      const toks = s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
      if (!toks.some((t) => q.has(t))) continue;
      for (const g of Object.values(this.about(s))) {
        if (!g.kind) continue;
        out.push({ text: `${s} ${g.attribute} = ${show(g.value)} (${g.kind}${g.kind === 'observation' && !g.fresh ? ', stale' : ''}${g.conflicts.length ? `, conflicts with ${g.conflicts.map((c) => show(c.value)).join('/')}` : ''})`, source: g.source, at: g.at });
      }
    }
    return out.sort((a, b) => b.at - a.at).slice(0, k);
  }
  subjects() { return [...new Set(Object.keys(this.facts).map((k) => k.split('\n')[0]))].sort(); }
  stale() {
    const now = this.now();
    const out = [];
    for (const k of Object.keys(this.facts)) {
      const [subject, attribute] = k.split('\n');
      const top = this.facts[k].filter((e) => e.kind === 'observation').at(-1);
      if (top && now - top.at >= top.ttl) out.push({ subject, attribute, value: top.value, source: top.source, at: top.at });
    }
    return out;
  }
  accuracy() {
    const all = Object.values(this.facts).flat().filter((e) => e.kind === 'prediction' && e.status !== 'pending');
    const bySource = {};
    for (const p of all) { const b = (bySource[p.source] ||= { n: 0, hits: 0 }); b.n++; if (p.status === 'hit') b.hits++; }
    const hits = all.filter((p) => p.status === 'hit').length;
    return { n: all.length, hits, rate: all.length ? hits / all.length : null, bySource };
  }

  /** Turns the system tool's gather() result into observations. Returns how many. */
  ingestSystem(r, source = 'system tool') {
    if (!r || r.error) return 0;
    let n = 0;
    const o = r.overview;
    if (o) {
      for (const [a, ttl] of [['os', 24 * 30], ['cpu', 24 * 365], ['ramGB', 24 * 365], ['gpu', 24 * 90], ['admin', 24], ['freeRamGB', 1], ['drives', 24]]) {
        if (o[a] !== undefined && o[a] !== null) { this.observe('pc', a, o[a], { source, ttlHours: ttl }); n++; }
      }
    }
    for (const [tool, p] of Object.entries(r.toolchains || {})) { this.observe(`toolchain:${tool}`, 'path', p, { source, ttlHours: 24 * 7 }); n++; }
    const d = r.devices;
    if (d) {
      for (const a of ['serialPorts', 'removable', 'adb', 'fastboot']) if (d[a] !== undefined) { this.observe('devices', a, d[a], { source, ttlHours: 1 }); n++; }
    }
    return n;
  }

  provider() {
    const self = this;
    const def = {
      name: 'world',
      description: 'The world model: facts about creators, projects, apps, hardware, files, tools and conditions, each with its source and freshness. observe records what was actually seen (source required); assume records an unverified belief (with why); predict records an expected outcome (basis, optional due) that later observations score; get / about read facts labelled observation, assumption or prediction; stale lists facts to check again; accuracy shows how often predictions came true. Subjects like creation:<name> and objective:<id> are answered live by their registries.',
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['observe', 'assume', 'predict', 'get', 'about', 'subjects', 'stale', 'accuracy'] },
        subject: { type: 'string' }, attribute: { type: 'string' }, value: {},
        source: { type: 'string' }, why: { type: 'string' }, basis: { type: 'string' }, ttlHours: { type: 'number' },
      }, required: ['action'] },
    };
    const fmt = (g) => (g.kind ? `${g.attribute} = ${show(g.value)} (${g.kind}, ${g.source}, ${new Date(g.at).toISOString().slice(0, 16)}${g.kind === 'observation' ? (g.fresh ? ', fresh' : ', STALE') : ''}${g.why ? `, why: ${g.why}` : ''})${g.conflicts.length ? ` — conflicts: ${g.conflicts.map((c) => `${show(c.value)} from ${c.source}`).join('; ')}` : ''}${g.predictions.filter((p) => p.status === 'pending').map((p) => ` — predicted ${show(p.value)} (${p.basis || 'no basis'})`).join('')}`
      : `${g.attribute}: nothing known${g.predictions.length ? `; predicted ${g.predictions.map((p) => `${show(p.value)} [${p.status}]`).join(', ')}` : ''}`);
    return {
      id: 'world',
      defs: () => [def],
      run(name, a) {
        try {
          if (a.action === 'observe') { self.observe(a.subject, a.attribute, a.value, { source: a.source, ttlHours: a.ttlHours }); return { output: `Observed ${a.subject}.${a.attribute} = ${show(a.value)} (${a.source}).` }; }
          if (a.action === 'assume') { self.assume(a.subject, a.attribute, a.value, { source: a.source || 'model', why: a.why }); return { output: `Assumed ${a.subject}.${a.attribute} = ${show(a.value)} (unverified).` }; }
          if (a.action === 'predict') { self.predict(a.subject, a.attribute, a.value, { source: a.source || 'model', basis: a.basis }); return { output: `Predicted ${a.subject}.${a.attribute} = ${show(a.value)}; a later observation will score it.` }; }
          if (a.action === 'get') return { output: `${a.subject}: ${fmt(self.get(a.subject, a.attribute))}` };
          if (a.action === 'about') { const f = Object.values(self.about(a.subject)); return { output: f.length ? `${a.subject}:\n${f.map((g) => `- ${fmt(g)}`).join('\n')}` : `Nothing known about ${a.subject}.` }; }
          if (a.action === 'stale') return { output: self.stale().map((s) => `${s.subject}.${s.attribute} = ${show(s.value)} (${s.source}, ${new Date(s.at).toISOString().slice(0, 16)})`).join('\n') || 'Nothing stale.' };
          if (a.action === 'accuracy') { const x = self.accuracy(); return { output: x.n ? `Predictions: ${x.hits}/${x.n} came true. ${Object.entries(x.bySource).map(([s, b]) => `${s}: ${b.hits}/${b.n}`).join(', ')}` : 'No scored predictions yet.' }; }
          return { output: self.subjects().join(', ') || 'Nothing recorded yet.' };
        } catch (e) { return { output: e.message, exitCode: -1 }; }
      },
    };
  }
}

module.exports = { World, KINDS };
