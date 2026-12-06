'use strict';
/**
 * The double helix: Duet's memory as two strands joined by base pairs.
 *
 *  - Semantic strand: the memories and skills (brain/memories/*.md), what is known.
 *  - Episodic strand: one entry per finished turn (brain/episodes.jsonl), what happened, where and when.
 *  - Base pairs (brain/helix.json): an episode <-> every memory it recalled, drew on or wrote. A pair that keeps
 *    forming gets stronger, so recall on either strand pulls in its partners on the other.
 *
 * The background pass consolidates: episodes no memory is paired with yet, and that keep coming back, are written
 * into new memories (like sleep turning days into knowledge), and those episodes are paired to them.
 */
const fs = require('fs');
const path = require('path');

const KIND_W = { wrote: 1.5, used: 1, recalled: 0.6, consolidated: 1.2 };

class Helix {
  /** @param {{dir: string, tokens: (t: string) => string[], getSettings: () => object}} o */
  constructor({ dir, tokens, getSettings }) {
    this.dir = dir;
    this.tokens = tokens;
    this.getSettings = getSettings || (() => ({}));
    this.epFile = path.join(dir, 'episodes.jsonl');
    this.pairFile = path.join(dir, 'helix.json');
    this.eps = null;   // loaded lazily
    this.idx = null;   // tokens per episode, for search
    const j = readJson(this.pairFile, {});
    this.pairs = j.pairs || {};            // `${episodeId}|${memory}` -> { w, kinds: [], last }
    this.consolidated = new Set(j.consolidated || []); // episode ids already offered to consolidation
  }

  s() { return this.getSettings() || {}; }
  on() { return this.s().memoryHelix !== false; }

  episodes() {
    if (this.eps) return this.eps;
    this.eps = [];
    try {
      for (const line of fs.readFileSync(this.epFile, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { this.eps.push(JSON.parse(line)); } catch { /* a torn last line */ }
      }
    } catch { /* no episodes yet */ }
    return this.eps;
  }

  save() {
    const tmp = this.pairFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ pairs: this.pairs, consolidated: [...this.consolidated].slice(-5000) }), 'utf8');
    fs.renameSync(tmp, this.pairFile);
  }

  /**
   * One finished turn onto the episodic strand, paired with the memories it touched.
   * @param {{chatId: string, chatTitle?: string, turnId?: string, prompt: string, answers: {model: string, text: string}[],
   *   memories: {name: string, kind: 'wrote'|'used'|'recalled'}[]}} e
   */
  record(e) {
    if (!this.on() || !String(e.prompt || '').trim()) return null;
    const ep = {
      id: `ep-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      at: new Date().toISOString(),
      chatId: e.chatId || null, chatTitle: String(e.chatTitle || '').slice(0, 120), turnId: e.turnId || null,
      prompt: clip(e.prompt, 700),
      answers: (e.answers || []).filter((a) => a.text).slice(0, 5).map((a) => ({ model: a.model, gist: clip(a.text, 500) })),
    };
    fs.appendFileSync(this.epFile, JSON.stringify(ep) + '\n', 'utf8');
    this.episodes().push(ep);
    if (this.idx) this.idx.push(this.tokens(epText(ep)));
    const seen = new Map();
    for (const m of e.memories || []) if (m?.name) seen.set(m.name, [...new Set([...(seen.get(m.name) || []), m.kind || 'used'])]);
    for (const [name, kinds] of seen) this.pair(ep.id, name, kinds, ep.at);
    this.prune();
    this.save();
    return ep;
  }

  pair(epId, name, kinds, at = new Date().toISOString()) {
    const key = `${epId}|${name}`;
    const p = this.pairs[key] ||= { w: 0, kinds: [], last: at };
    for (const k of kinds) { p.w += KIND_W[k] || 1; if (!p.kinds.includes(k)) p.kinds.push(k); }
    p.last = at;
  }

  /** Keeps the newest memoryHelixCap episodes; pairs of dropped episodes go with them. */
  prune() {
    const cap = Math.max(100, Number(this.s().memoryHelixCap) || 3000);
    const eps = this.episodes();
    if (eps.length <= cap) return;
    const drop = new Set(eps.slice(0, eps.length - cap).map((x) => x.id));
    this.eps = eps.slice(eps.length - cap);
    this.idx = null;
    for (const k of Object.keys(this.pairs)) if (drop.has(k.split('|')[0])) delete this.pairs[k];
    for (const id of drop) this.consolidated.delete(id);
    fs.writeFileSync(this.epFile + '.tmp', this.eps.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
    fs.renameSync(this.epFile + '.tmp', this.epFile);
  }

  /** A memory was renamed or merged: its pairs move to the new name. Deleted: they go. */
  renameMemory(from, to) {
    let n = 0;
    for (const [k, p] of Object.entries(this.pairs)) {
      const [ep, name] = splitKey(k);
      if (name !== from) continue;
      delete this.pairs[k];
      if (to) { const nk = `${ep}|${to}`; const q = this.pairs[nk]; this.pairs[nk] = q ? { w: q.w + p.w, kinds: [...new Set([...q.kinds, ...p.kinds])], last: [q.last, p.last].sort().pop() } : p; }
      n++;
    }
    if (n) this.save();
  }

  /** Episodes paired with a memory, strongest and newest first. */
  episodesOf(name, n = 2) {
    const byId = new Map(this.episodes().map((e) => [e.id, e]));
    return Object.entries(this.pairs).map(([k, p]) => { const [ep, mem] = splitKey(k); return mem === name && byId.has(ep) ? { ep: byId.get(ep), w: p.w } : null; })
      .filter(Boolean).sort((a, b) => (b.w - a.w) || (b.ep.at > a.ep.at ? 1 : -1)).slice(0, n);
  }

  /** Memories paired with an episode, strongest first: [{ name, w }]. */
  memoriesOf(epId) {
    return Object.entries(this.pairs).map(([k, p]) => { const [ep, name] = splitKey(k); return ep === epId ? { name, w: p.w } : null; }).filter(Boolean).sort((a, b) => b.w - a.w);
  }

  /** Keyword search over the episodic strand, newer episodes a little ahead. Returns [{ ep, score }] (score 0..1). */
  search(query, k = 4) {
    const eps = this.episodes();
    const q = [...new Set(this.tokens(query))];
    if (!eps.length || !q.length) return [];
    if (!this.idx || this.idx.length !== eps.length) this.idx = eps.map((e) => this.tokens(epText(e)));
    const N = eps.length, avg = this.idx.reduce((n, d) => n + d.length, 0) / N || 1;
    const df = new Map();
    for (const d of this.idx) for (const w of new Set(d)) if (q.includes(w)) df.set(w, (df.get(w) || 0) + 1);
    const half = Math.max(1, Number(this.s().memoryHalfLifeDays) || 30);
    const out = [];
    this.idx.forEach((d, i) => {
      let s = 0;
      const tf = new Map();
      for (const w of d) if (df.has(w)) tf.set(w, (tf.get(w) || 0) + 1);
      for (const [w, f] of tf) {
        const idf = Math.log(1 + (N - df.get(w) + 0.5) / (df.get(w) + 0.5));
        s += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * d.length / avg));
      }
      if (s <= 0) return;
      const days = Math.max(0, (Date.now() - Date.parse(eps[i].at)) / 864e5);
      out.push({ ep: eps[i], raw: s * (0.75 + 0.25 * Math.pow(0.5, days / half)) });
    });
    out.sort((a, b) => b.raw - a.raw);
    const max = out[0]?.raw || 1;
    return out.slice(0, k).map((x) => ({ ep: x.ep, score: x.raw / max }));
  }

  /** Episodes no memory has been paired with and that weren't offered before, oldest first (for consolidation). */
  unpaired(n = 12, minAgeMs = 30 * 60e3) {
    const paired = new Set(Object.keys(this.pairs).map((k) => splitKey(k)[0]));
    const cutoff = Date.now() - minAgeMs;
    return this.episodes().filter((e) => !paired.has(e.id) && !this.consolidated.has(e.id) && Date.parse(e.at) < cutoff).slice(-n);
  }

  /** One line per episode, for prompts and tool output. */
  line(ep, max = 260) {
    const who = (ep.answers || []).map((a) => a.model).join(', ');
    return `${ep.at.slice(0, 16).replace('T', ' ')} · ${ep.chatTitle || 'a chat'}${who ? ` · ${who}` : ''}: ${clip(ep.prompt, max)}` +
      (ep.answers?.[0]?.gist ? ` → ${clip(ep.answers[0].gist, max)}` : '');
  }

  stats() {
    const eps = this.episodes();
    const pairedEps = new Set(Object.keys(this.pairs).map((k) => splitKey(k)[0]));
    return { on: this.on(), episodes: eps.length, pairs: Object.keys(this.pairs).length, pairedEpisodes: pairedEps.size, first: eps[0]?.at || null, last: eps[eps.length - 1]?.at || null };
  }
}

function epText(e) { return `${e.chatTitle || ''} ${e.prompt} ${(e.answers || []).map((a) => a.gist).join(' ')}`; }
function clip(t, n) { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : s; }
function splitKey(k) { const i = k.indexOf('|'); return [k.slice(0, i), k.slice(i + 1)]; }
function readJson(f, d) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } }

module.exports = { Helix, KIND_W };
