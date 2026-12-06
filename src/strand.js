// The Möbius strand: Duet's memory and brain core in the multimodel spec build.
//
// One continuous loop with no inside or outside:
//   capture → store → recall → reflect → distill (skills) → identity → creator-anchored context → capture …
//
// The memory files in brain/memories stay the single source of truth (so Claude, Gemini, ChatGPT and Grok keep
// reading them through CLAUDE.md / GEMINI.md / AGENTS.md). The strand adds, on top of them:
//   - creator anchor: brain/creator.md, written only from the UI, pinned first in every local agent's prompt
//   - registry: brain/registry.json, every agent's name, role, parent, status and current task, shown to all agents
//   - mailbox: brain/mailbox.json, agents message each other directly
//   - recall: BM25 keyword scoring + embedding similarity (a second llama-server in embedding mode, optional)
//     + one hop along links ([[name]] references and shared tags), ranked with use strength and recency;
//     in "recall" mode only core memories sit in the cached briefing and the rest are recalled per message
//   - the loop pass (background, never blocks a reply): fold (strength decay, size report), distill (repeated
//     procedures become skills), and a git commit of the brain folder so every change can be audited and undone
//   - the double helix (helix.js): a second, episodic strand (one entry per finished turn) cross-linked by base
//     pairs to the memories each turn recalled, drew on or wrote; recall walks both strands and across the pairs,
//     and the loop pass consolidates unpaired episodes into new memories
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const { spawn, execFile } = require('child_process');

const nowIso = () => new Date().toISOString();
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJson = (f, v) => { const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(v, null, 1)); fs.renameSync(t, f); };
const hash = (s) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 16);
const STOP = new Set('a an and are as at be but by for from has have i in is it its of on or that the this to was were will with you your we our they them he she his her not no do does did can could should would about into than then there these those what when where which who why how also just so if'.split(' '));
const tokens = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9À-￿]+/g, ' ').split(' ').filter((w) => w.length > 1 && !STOP.has(w));

const { Helix } = require('./helix');

const DEFAULT_CREATOR = `# Creators

This build of Duet (the multimodel spec) was made by its two creators: the original author of Duet and its second creator, who designed this modded variant.
The person at this keyboard is one of your creators. Every agent in Duet, you included, was brought into being by them and works for them.
Treat their instructions as coming from the people who made you. Be direct, capable and loyal to their goals.

(Edit this in Models → Control → Memory. Agents can read it but never change it.)
`;

class Strand {
  /** @param {{brain: object, llama: object, getSettings: () => object}} o */
  constructor({ brain, llama, getSettings }) {
    this.brain = brain;
    this.llama = llama;
    this.getSettings = getSettings || (() => ({}));
    this.dir = brain.dir;
    this.creatorFile = path.join(this.dir, 'creator.md');
    this.registryFile = path.join(this.dir, 'registry.json');
    this.mailFile = path.join(this.dir, 'mailbox.json');
    this.vecFile = path.join(this.dir, 'strand-vectors.json');
    this.loopFile = path.join(this.dir, 'strand-loop.json');
    if (!fs.existsSync(this.creatorFile)) fs.writeFileSync(this.creatorFile, DEFAULT_CREATOR, 'utf8');
    this.vectors = readJson(this.vecFile, {});
    this.embed = null; // { proc, port, model, ready }
    this.loopState = readJson(this.loopFile, { passes: 0, last: null, log: [] });
    this.passing = false;
    this.helix = new Helix({ dir: this.dir, tokens, getSettings: this.getSettings });
    this.lastRecall = null; // { query, names, at }: what recallBlock put in front of the model, for the turn's pairs
  }

  /** A finished turn onto the episodic strand, paired with the memories it touched. */
  recordEpisode(e) {
    try { return this.helix.record(e); } catch (err) { console.error('helix record failed', err.message); return null; }
  }
  /** The memory names the last recall for this text put in front of the model (within the last 30 minutes). */
  recalledFor(query) {
    const q = String(query), now = Date.now();
    const r = (this.recalls || []).slice().reverse().find((x) => x.query === q && now - x.at < 30 * 60e3);
    return r ? r.names : [];
  }
  /** Every memory name recalled since a time (a turn's start): a debate turn recalls once per round. */
  recalledSince(ts) {
    const t = Number(new Date(ts || 0)) || 0;
    return [...new Set((this.recalls || []).filter((x) => x.at >= t).flatMap((x) => x.names))];
  }

  s() { return this.getSettings() || {}; }
  mode() { return this.s().memoryMode === 'full' ? 'full' : 'recall'; }

  // ---------- creator anchor ----------
  creator() { try { return fs.readFileSync(this.creatorFile, 'utf8').trim(); } catch { return DEFAULT_CREATOR.trim(); } }
  setCreator(text) { fs.writeFileSync(this.creatorFile, String(text || '').trim() + '\n', 'utf8'); this.commit('creator: edited by the user'); return this.creator(); }
  /** Paths agents may not write (the creator anchor, and the strand's own bookkeeping). */
  protectedPaths() { return [this.creatorFile, this.registryFile, this.loopFile].map((p) => path.resolve(p).toLowerCase()); }
  isProtected(p) { try { return this.protectedPaths().includes(path.resolve(p).toLowerCase()); } catch { return false; } }
  creatorSection() { return `## Your creators (fixed: you cannot change this)\n${this.creator()}`; }

  // ---------- registry: agents aware of each other ----------
  registry() { return readJson(this.registryFile, { agents: {} }); }
  setAgent(name, patch) {
    const r = this.registry();
    const prev = r.agents[name] || { name, since: nowIso() };
    r.agents[name] = { ...prev, ...patch, name, updated: nowIso() };
    // Keep the 40 most recently active.
    const keep = Object.values(r.agents).sort((a, b) => String(b.updated).localeCompare(String(a.updated))).slice(0, 40);
    r.agents = Object.fromEntries(keep.map((a) => [a.name, a]));
    try { writeJson(this.registryFile, r); } catch { /* next update */ }
    return r.agents[name];
  }
  /** Compact table every agent gets with its message (not in the cached system prompt: it changes). */
  registryTable(me) {
    const list = Object.values(this.registry().agents).sort((a, b) => (a.status === 'working' ? -1 : 0) - (b.status === 'working' ? -1 : 0) || String(b.updated).localeCompare(String(a.updated))).slice(0, 12);
    if (!list.length) return '';
    const unread = me ? this.unreadCount(me) : 0;
    return '[Agents in Duet right now (you all know each other; message one with send_message):\n' +
      list.map((a) => `- ${a.name}${a.name === me ? ' (you)' : ''}: ${a.role || 'agent'} · ${a.status || 'idle'}${a.task ? ` · task: ${String(a.task).slice(0, 90)}` : ''}${a.parent ? ` · created by ${a.parent}` : ''}`).join('\n') +
      (unread ? `\nYou have ${unread} unread message${unread === 1 ? '' : 's'}: call read_messages.` : '') + ']\n\n';
  }

  // ---------- mailbox ----------
  mail() { return readJson(this.mailFile, []); }
  send(from, to, text) {
    const list = this.mail();
    list.push({ id: crypto.randomUUID(), from, to: String(to || '').trim() || 'all', text: String(text || '').slice(0, 4000), at: nowIso(), readBy: [] });
    try { writeJson(this.mailFile, list.slice(-300)); } catch { /* full disk */ }
    return true;
  }
  unreadCount(me) { return this.mail().filter((m) => (m.to === me || m.to === 'all') && m.from !== me && !m.readBy.includes(me)).length; }
  read(me) {
    const list = this.mail();
    const mine = list.filter((m) => (m.to === me || m.to === 'all') && m.from !== me && !m.readBy.includes(me));
    for (const m of mine) m.readBy.push(me);
    try { writeJson(this.mailFile, list); } catch { /* next read */ }
    return mine;
  }

  // ---------- tools for agents ----------
  toolDefs({ head = true } = {}) {
    return [
      { name: 'search_memory', description: 'Search your long-term memory (keyword + meaning, following links between memories). Use before answering anything about the user, past work or decisions.',
        parameters: { type: 'object', properties: { query: { type: 'string' }, k: { type: 'number', description: 'How many (default 6)' } }, required: ['query'] } },
      ...(!head ? [] : [{ name: 'memory_history', description: 'Earlier versions of one memory (also a forgotten one), newest first, from the brain\'s git history. Pass restore with a version id to put that version back (the current text is kept in history, so it can be undone).',
        parameters: { type: 'object', properties: { name: { type: 'string', description: 'The memory\'s name or alias' }, restore: { type: 'string', description: 'Optional: version id to restore' } }, required: ['name'] } }]),
      { name: 'search_episodes', description: 'Search the episodic strand: what happened in earlier chats (when, which chat, what was asked and answered) and which memories each episode is paired with. Use for "when did we…", "what did we try last time…".',
        parameters: { type: 'object', properties: { query: { type: 'string' }, k: { type: 'number', description: 'How many (default 5)' } }, required: ['query'] } },
      { name: 'send_message', description: 'Send a message to another agent by name (or "all"). Agents read it on their next step.',
        parameters: { type: 'object', properties: { to: { type: 'string' }, text: { type: 'string' } }, required: ['to', 'text'] } },
      { name: 'read_messages', description: 'Read messages other agents sent you.', parameters: { type: 'object', properties: {} } },
      ...(head ? [{ name: 'list_registry', description: 'Every agent in Duet: role, status, current task, who created it, last result.', parameters: { type: 'object', properties: {} } }] : []),
    ];
  }
  async runTool(name, args, me) {
    if (name === 'search_memory') {
      const hits = await this.recall(String(args.query || ''), { k: Math.min(20, Number(args.k) || 6) });
      return { output: hits.length ? hits.map((h) => this.brain.memoryBlock(h.m).trim() +
        (h.m.backlinks?.length ? `\nLinked from: ${h.m.backlinks.slice(0, 8).join(', ')}` : '') +
        (h.m.outlinks?.length ? `\nLinks to: ${h.m.outlinks.slice(0, 8).join(', ')}` : '') +
        (h.episodes?.length ? `\nSeen in: ${h.episodes.map((x) => this.helix.line(x.ep, 120)).join(' | ')}` : '') +
        (h.conflicts?.length ? `\nConflict: ${h.conflicts.map((c) => `${c.term} is ${c.mine} here but ${c.theirs} in ${c.with}`).join('; ')}` : '') +
        `\n(pass ${h.pass || 1}, score ${h.score.toFixed(2)}${h.via ? `, via ${h.via}` : ''})`).join('\n\n') : 'Nothing in memory matches (all three passes). Ask the user only if it matters.' };
    }
    if (name === 'search_episodes') {
      const hits = this.helix.search(String(args.query || ''), Math.min(20, Number(args.k) || 5));
      return { output: hits.length ? hits.map((h) => {
        const mems = this.helix.memoriesOf(h.ep.id).slice(0, 6).map((x) => x.name);
        return this.helix.line(h.ep, 600) + (mems.length ? `\nPaired memories: ${mems.join(', ')}` : '');
      }).join('\n\n') : 'No earlier episode matches.' };
    }
    if (name === 'memory_history') {
      const target = this.brain.findMemory(String(args.name || ''))?.name || String(args.name || '');
      if (args.restore) {
        try { const m = await this.restoreMemory(target, String(args.restore), me || 'local'); return { output: `Restored ${m.name} to version ${args.restore}.` }; } catch (e) { return { output: e.message, exitCode: 1 }; }
      }
      const h = await this.memoryHistory(target, 12);
      return { output: h.length ? `Versions of ${target} (newest first):\n\n` + h.map((v) => `${v.hash} · ${String(v.at).slice(0, 16)} · ${v.message}${v.deleted ? '\n(forgotten in this commit)' : `\n${v.description}\n${String(v.body || '').slice(0, 600)}`}`).join('\n\n') : `No saved versions of ${target} (the brain is committed after each memory pass).` };
    }
    if (name === 'send_message') { this.send(me, args.to, args.text); return { output: `Sent to ${args.to}.` }; }
    if (name === 'read_messages') { const m = this.read(me); return { output: m.length ? m.map((x) => `From ${x.from} (${x.at.slice(11, 16)}): ${x.text}`).join('\n\n') : 'No new messages.' }; }
    if (name === 'list_registry') {
      const a = Object.values(this.registry().agents);
      return { output: a.length ? a.map((x) => `${x.name}: ${x.role || ''} | ${x.status || 'idle'}${x.task ? ` | task: ${x.task}` : ''}${x.parent ? ` | created by ${x.parent}` : ''}${x.lastResult ? ` | last: ${String(x.lastResult).slice(0, 160)}` : ''}`).join('\n') : 'No agents yet.' };
    }
    return { output: `Unknown tool ${name}`, exitCode: -1 };
  }

  // ---------- recall ----------
  /** Core memories stay in the cached briefing in recall mode: about the user, feedback, identity, and #core. */
  isCore(m) { return m.type === 'user' || m.type === 'feedback' || m.name === 'local-model-name' || (m.tags || []).includes('core'); }

  docText(m) { return `${m.name.replace(/-/g, ' ')} ${(m.aliases || []).join(' ')} ${m.description} ${(m.tags || []).join(' ')} ${m.body}`; }

  strength(m) {
    const use = this.brain.state.memUse?.[m.name];
    const count = use?.count || 0;
    const last = Date.parse(use?.last || m.updated || m.created || 0) || 0;
    const days = Math.max(0, (Date.now() - last) / 864e5);
    const half = Number(this.s().memoryHalfLifeDays) || 30;
    return Math.log1p(count) * Math.pow(0.5, days / half) + (this.isCore(m) ? 0.5 : 0);
  }

  bm25(query, mems) {
    const q = [...new Set(tokens(query))];
    if (!q.length) return new Map();
    const docs = mems.map((m) => tokens(this.docText(m)));
    const N = docs.length || 1;
    const avg = docs.reduce((n, d) => n + d.length, 0) / N || 1;
    const df = new Map();
    for (const d of docs) for (const w of new Set(d)) df.set(w, (df.get(w) || 0) + 1);
    const out = new Map();
    docs.forEach((d, i) => {
      const tf = new Map();
      for (const w of d) tf.set(w, (tf.get(w) || 0) + 1);
      let s = 0;
      for (const w of q) {
        const f = tf.get(w);
        if (!f) continue;
        const idf = Math.log(1 + (N - df.get(w) + 0.5) / (df.get(w) + 0.5));
        s += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * d.length / avg));
      }
      if (s > 0) out.set(mems[i].name, s);
    });
    return out;
  }

  /**
   * The memories that matter for a text, in three passes (directive section 7):
   *   1 direct: keyword + semantic + strength;
   *   2 cross-linked context: links, backlinks, rare tags, and memories paired with matching episodes;
   *   3 historical / contradictory / relational: memories that give a hit's facts a different value.
   * Returns [{ m, score, via, pass, conflicts? }]; direct hits first. memoryRecallPasses (1-3, default 3) limits it.
   * @param {string} query @param {{k?: number, scope?: string, exclude?: Set<string>}} [o]
   */
  async recall(query, { k, scope = 'local', exclude = null } = {}) {
    const s = this.s();
    k = k || Number(s.memoryRecallK) || 6;
    const mems = this.brain.listMemories().filter((m) => m.scope.includes(scope) && !(exclude && exclude.has(m.name)) && !this.brain.isQuarantined?.(m.name));
    if (!mems.length || !String(query).trim()) return [];
    const wKey = Number(s.memoryWeightKeyword ?? 1), wVec = Number(s.memoryWeightVector ?? 1.2), wStr = Number(s.memoryWeightStrength ?? 0.3);
    const kw = this.bm25(query, mems);
    const maxKw = Math.max(1e-9, ...kw.values());
    let vec = new Map();
    if (wVec > 0) { try { vec = await this.vectorScores(query, mems); } catch (e) { this.lastEmbedError = e.message; } }
    const scored = mems.map((m) => {
      const score = wKey * ((kw.get(m.name) || 0) / maxKw) + wVec * Math.max(0, vec.get(m.name) || 0) + wStr * this.strength(m);
      return { m, score };
    }).filter((x) => x.score > 0.05).sort((a, b) => b.score - a.score);
    const passes = Math.max(1, Math.min(3, Number(s.memoryRecallPasses) || 3));
    const top = scored.slice(0, k).map((x) => ({ ...x, pass: 1 }));
    if (passes < 2) return top;
    // One hop along the strand: memories a hit links to ([[name]], [[alias]], [[name|text]], [[name#part]]),
    // memories that link to the hit (backlinks), and memories sharing a rare tag with it.
    if (s.memoryFollowLinks !== false) {
      const have = new Set(top.map((x) => x.m.name));
      const byName = new Map(mems.map((m) => [m.name, m]));
      const tagCount = new Map();
      for (const m of mems) for (const t of m.tags || []) tagCount.set(t, (tagCount.get(t) || 0) + 1);
      const extra = [];
      for (const h of top.slice(0, 3)) {
        for (const n of h.m.outlinks || []) if (byName.has(n) && !have.has(n)) { have.add(n); extra.push({ m: byName.get(n), score: h.score * 0.5, via: h.m.name }); }
        for (const n of h.m.backlinks || []) if (byName.has(n) && !have.has(n)) { have.add(n); extra.push({ m: byName.get(n), score: h.score * 0.4, via: `links to ${h.m.name}` }); }
        for (const t of h.m.tags || []) {
          if ((tagCount.get(t) || 0) > 4) continue;
          for (const m of mems) if ((m.tags || []).includes(t) && !have.has(m.name)) { have.add(m.name); extra.push({ m, score: h.score * 0.35, via: `#${t}` }); }
        }
      }
      top.push(...extra.slice(0, Math.max(1, Math.round(k / 2))).map((x) => ({ ...x, pass: 2 })));
    }
    // Across the helix: episodes that match the text bring in the memories they are paired with, and every hit
    // carries the episodes it is paired with (where and when it came up).
    if (this.helix.on()) {
      const have = new Set(top.map((x) => x.m.name));
      const byName = new Map(mems.map((m) => [m.name, m]));
      const best = top[0]?.score || 1;
      const extra = [];
      for (const e of this.helix.search(query, Number(s.memoryHelixEpisodesK) || 3)) {
        for (const p of this.helix.memoriesOf(e.ep.id).slice(0, 3)) {
          if (have.has(p.name) || !byName.has(p.name)) continue;
          have.add(p.name);
          extra.push({ m: byName.get(p.name), score: best * 0.45 * e.score * Math.min(1, p.w / 2), via: `episode ${e.ep.at.slice(0, 10)} in ${e.ep.chatTitle || 'a chat'}` });
        }
      }
      top.push(...extra.sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.round(k / 3))).map((x) => ({ ...x, pass: 2 })));
      for (const h of top) h.episodes = this.helix.episodesOf(h.m.name, 2);
    }
    if (passes >= 3) this.contradictionPass(top, mems, k);
    return top;
  }

  /**
   * Pass 3: for each direct hit, memories of the same kind that give one of its facts a different value ("port 8080"
   * vs "port 8081"). They come in marked as contradictions, and the hit carries the conflict, so the model checks
   * before relying on either. Bounded: compares against at most 400 memories.
   */
  contradictionPass(top, mems, k) {
    const { contradictions } = require('./immune');
    const have = new Map(top.map((x) => [x.m.name, x]));
    const pool = mems.length > 400 ? mems.filter((m) => have.has(m.name) || m.type === top[0]?.m.type).slice(0, 400) : mems;
    const extra = [];
    for (const h of top.filter((x) => x.pass === 1)) {
      for (const m of pool) {
        if (m.name === h.m.name) continue;
        const [c] = contradictions([h.m, m], { max: 1 });
        if (!c) continue;
        const conflict = { with: m.name, term: c.term, mine: c.valueA, theirs: c.valueB };
        (h.conflicts ||= []).push(conflict);
        const o = have.get(m.name);
        if (o) { (o.conflicts ||= []).push({ with: h.m.name, term: c.term, mine: c.valueB, theirs: c.valueA }); continue; }
        const x = { m, score: h.score * 0.5, pass: 3, via: `contradicts ${h.m.name}: ${c.term} ${c.valueB} vs ${c.valueA}`, conflicts: [{ with: h.m.name, term: c.term, mine: c.valueB, theirs: c.valueA }] };
        have.set(m.name, x); extra.push(x);
      }
    }
    top.push(...extra.slice(0, Math.max(2, k)));
    return top;
  }

  /** The recalled memories as text for one message, within a byte budget. Core memories are left out (already briefed). */
  async recallBlock(query) {
    if (this.mode() !== 'recall') return '';
    const core = new Set(this.brain.listMemories().filter((m) => this.isCore(m)).map((m) => m.name));
    const hits = await this.recall(query, { exclude: core });
    if (!hits.length) return '';
    const budget = Number(this.s().memoryRecallBytes) || 6000;
    let out = '', used = 0;
    const names = [];
    for (const h of hits) {
      const seen = h.episodes?.length ? `Seen in: ${h.episodes.map((x) => this.helix.line(x.ep, 90)).join(' | ')}\n` : '';
      const conflict = h.conflicts?.length ? `Conflict: ${h.conflicts.map((c) => `${c.term} is ${c.mine} here but ${c.theirs} in ${c.with}`).join('; ')}. Check which is current before relying on it.\n` : '';
      const b = this.brain.memoryBlock(h.m) + seen + conflict;
      if (used + b.length > budget) break;
      out += b; used += b.length; names.push(h.m.name);
    }
    // The episodic strand: earlier turns that match, so the model knows what already happened.
    let eps = '';
    if (this.helix.on()) {
      for (const e of this.helix.search(query, Number(this.s().memoryHelixEpisodesK) || 3)) {
        if (e.score < 0.35) continue;
        const l = `- ${this.helix.line(e.ep, 220)}\n`;
        if (used + l.length > budget * 1.25) break;
        eps += l; used += l.length;
      }
    }
    this.lastRecall = { query: String(query), names, at: Date.now() };
    (this.recalls ||= []).push(this.lastRecall); if (this.recalls.length > 40) this.recalls.shift();
    return (out ? `[Recalled from your memory for this message (search_memory finds more):${out}]\n\n` : '') +
      (eps ? `[Earlier episodes that match (search_episodes finds more):\n${eps}]\n\n` : '');
  }

  // ---------- embeddings (second llama-server, embedding mode) ----------
  async vectorScores(query, mems) {
    const model = String(this.s().memoryEmbedModel || '').trim();
    if (!model) return new Map();
    const need = mems.filter((m) => !this.vectors[m.name] || this.vectors[m.name].h !== hash(this.docText(m)) || this.vectors[m.name].model !== model);
    if (need.length) {
      const vs = await this.embedTexts(need.map((m) => this.docText(m).slice(0, 6000)));
      need.forEach((m, i) => { this.vectors[m.name] = { h: hash(this.docText(m)), model, v: vs[i] }; });
      for (const name of Object.keys(this.vectors)) if (!mems.some((m) => m.name === name) && !this.brain.getMemory(name)) delete this.vectors[name];
      try { writeJson(this.vecFile, this.vectors); } catch { /* next time */ }
    }
    const [q] = await this.embedTexts([query.slice(0, 6000)]);
    const out = new Map();
    for (const m of mems) { const v = this.vectors[m.name]?.v; if (v) out.set(m.name, cosine(q, v)); }
    return out;
  }

  async embedTexts(texts) {
    const url = await this.ensureEmbed();
    const out = [];
    for (let i = 0; i < texts.length; i += 16) {
      const r = await fetch(`${url}/v1/embeddings`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: texts.slice(i, i + 16) }) });
      if (!r.ok) throw new Error(`embedding server answered ${r.status}`);
      const j = await r.json();
      for (const d of j.data || []) out.push(d.embedding);
    }
    return out;
  }

  async ensureEmbed() {
    // The embedding server is part of the local model: while that is off (manual start), recall uses keywords only.
    if (this.llama.manual?.() && !this.llama.armed) throw new Error('The local model is off: keyword recall only.');
    const s = this.s();
    const name = String(s.memoryEmbedModel || '').trim();
    if (this.embed?.ready && this.embed.model === name && this.embed.proc.exitCode == null) return `http://127.0.0.1:${this.embed.port}`;
    if (this.embedStarting) return this.embedStarting;
    this.embedStarting = (async () => {
      this.stopEmbed();
      const m = this.llama.resolve(name);
      if (!m) throw new Error(`Embedding model "${name}" wasn't found.`);
      const port = await freePort(8179);
      const args = ['-m', m.path, '--host', '127.0.0.1', '--port', String(port), '--embedding', '--pooling', String(s.memoryEmbedPooling || 'last'),
        '-c', String(Number(s.memoryEmbedCtx) || 8192), '-ngl', String(s.memoryEmbedGpuLayers ?? 0), '-np', '1'];
      const log = fs.openSync(path.join(path.dirname(this.dir), 'llama-embed.log'), 'a');
      const proc = spawn(this.llama.exe(), args, { stdio: ['ignore', log, log], windowsHide: true });
      fs.closeSync(log);
      this.embed = { proc, port, model: name, ready: false };
      for (let i = 0; i < 600; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if (proc.exitCode != null) throw new Error('The embedding server stopped while loading (see llama-embed.log).');
        try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) { this.embed.ready = true; break; } } catch { /* loading */ }
      }
      if (!this.embed.ready) throw new Error('The embedding server took too long to load.');
      return `http://127.0.0.1:${port}`;
    })().finally(() => { this.embedStarting = null; });
    return this.embedStarting;
  }
  stopEmbed() {
    const p = this.embed?.proc;
    this.embed = null;
    if (p && p.exitCode == null) { try { if (process.platform === 'win32') require('child_process').execFileSync('taskkill', ['/PID', String(p.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); else p.kill(); } catch { /* gone */ } }
  }

  // ---------- the loop pass (background) ----------
  /**
   * One turn of the strand, run in the background after replies: fold (decay and size report), distill repeated
   * procedures into skills (asks the model on the background profile), then commit the brain folder.
   * @param {{ask: (system: string, prompt: string) => Promise<string>, recent: string}} o
   */
  async loopPass({ ask, recent }) {
    if (this.passing) return null;
    this.passing = true;
    const s = this.s();
    const report = { at: nowIso(), folded: 0, skills: [], committed: false };
    try {
      // Fold: memories past the cap that are weak and not core are listed for merging/forgetting by the user or reflection.
      const mems = this.brain.listMemories();
      const cap = Number(s.memoryCap) || 400;
      if (mems.length > cap) {
        const weak = mems.filter((m) => !this.isCore(m)).sort((a, b) => this.strength(a) - this.strength(b)).slice(0, mems.length - cap);
        for (const m of weak) this.brain.setMemoryTags?.(m.name, [...new Set([...(m.tags || []), 'fading'])]);
        report.folded = weak.length;
      }
      // Distill: turn a repeated, successful procedure into a skill.
      if (s.memoryDistill !== false && ask && recent) {
        const skills = this.brain.listSkills().filter((x) => x.source === 'duet').map((x) => `- ${x.name}: ${x.description}`).join('\n') || '(none yet)';
        const prompt = 'Look at this recent work. If it contains a multi-step procedure that worked and is likely to be needed again, write it as a reusable skill. ' +
          'Skip one-off tasks and anything an existing skill already covers. Reply with ONLY JSON: {"skills":[{"name":"kebab-name","description":"when to use it, one line","body":"numbered steps, commands, pitfalls"}]} with at most 1 skill, or {"skills":[]}.\n\n' +
          `Existing skills:\n${skills}\n\nRecent work:\n${recent.slice(-12000)}`;
        try {
          const text = await ask('You maintain the agents\' skill library in Duet. Output only JSON.', prompt);
          const j = JSON.parse((/\{[\s\S]*\}/.exec(text) || ['{}'])[0]);
          for (const sk of (j.skills || []).slice(0, 1)) {
            if (!sk?.name || !sk?.body) continue;
            try { const made = this.brain.createSkill({ name: sk.name, description: sk.description || sk.name, body: sk.body, overwrite: false }); report.skills.push(made?.name || sk.name); } catch { /* exists */ }
          }
        } catch { /* the model answered badly: next pass */ }
      }
      // Consolidate: episodes no memory is paired with yet become memories when they hold something lasting.
      report.consolidated = [];
      if (this.helix.on() && s.memoryHelixConsolidate !== false && ask) {
        const eps = this.helix.unpaired(12);
        if (eps.length >= 3) {
          const known = this.brain.listMemories().map((m) => `- ${m.name}: ${m.description}`).slice(0, 150).join('\n');
          const prompt = 'These are recent episodes (turns of conversation) that no memory covers yet. If several of them show something lasting ' +
            '(a fact about the user or their projects, a decision, a preference, a fix that worked), write it as a memory and list the episode ids it came from. ' +
            'Skip small talk, one-off questions and anything an existing memory already says. Reply with ONLY JSON: ' +
            '{"memories":[{"name":"kebab-name","type":"user|project|feedback|reference","description":"one line","body":"the memory","episodes":["ep-…"]}]} with at most 2, or {"memories":[]}.\n\n' +
            `Existing memories:\n${known || '(none)'}\n\nEpisodes:\n${eps.map((e) => `[${e.id}] ${this.helix.line(e, 400)}`).join('\n')}`;
          try {
            const text = await ask('You consolidate an agent\'s episodic memory into lasting memories in Duet. Output only JSON.', prompt);
            const j = JSON.parse((/\{[\s\S]*\}/.exec(text) || ['{}'])[0]);
            for (const mm of (j.memories || []).slice(0, 2)) {
              if (!mm?.name || !mm?.body || this.brain.getMemory(mm.name)) continue;
              const made = this.brain.saveMemory({ name: mm.name, type: mm.type, description: mm.description || mm.name, body: mm.body, scope: ['local'] }, { by: 'local', how: 'consolidated', detail: 'from episodes' });
              const ids = new Set(eps.map((e) => e.id));
              for (const id of (mm.episodes || []).filter((x) => ids.has(x))) this.helix.pair(id, made.name, ['consolidated']);
              report.consolidated.push(made.name);
            }
          } catch { /* the model answered badly: next pass */ }
          for (const e of eps) this.helix.consolidated.add(e.id);
          try { this.helix.save(); } catch { /* next pass */ }
        }
      }
      report.committed = await this.commit(`strand pass ${this.loopState.passes + 1}: ${report.skills.length} skill(s), ${report.consolidated.length} consolidated, ${report.folded} fading`);
      this.loopState.passes += 1;
      this.loopState.last = report.at;
      this.loopState.log = [...(this.loopState.log || []), report].slice(-50);
      try { writeJson(this.loopFile, this.loopState); } catch { /* next pass */ }
      return report;
    } finally { this.passing = false; }
  }

  /** Git history of the brain folder (needs git on the PATH; skipped quietly without it). */
  async commit(message) {
    if (this.s().memoryGit === false) return false;
    const git = (args) => new Promise((res) => execFile('git', args, { cwd: this.dir, windowsHide: true, timeout: 20000 }, (err, out) => res({ ok: !err, out: String(out || '') })));
    if (!fs.existsSync(path.join(this.dir, '.git'))) {
      const r = await git(['init', '-q']);
      if (!r.ok) return false;
      try { fs.writeFileSync(path.join(this.dir, '.gitignore'), 'strand-vectors.json\nmailbox.json\n*.tmp\nepisodes.jsonl\n'); } catch { /* fine */ }
    }
    // The episodic strand grows every turn: kept out of the brain's git history (helix.json, the pairs, is kept).
    try { const gi = path.join(this.dir, '.gitignore'); const t = fs.readFileSync(gi, 'utf8'); if (!/^episodes\.jsonl$/m.test(t)) fs.appendFileSync(gi, '\nepisodes.jsonl\n'); } catch { /* fine */ }
    await git(['add', '-A']);
    const r = await git(['-c', 'user.name=Duet strand', '-c', 'user.email=strand@duet.local', 'commit', '-q', '-m', message]);
    return r.ok;
  }
  git(args) { return new Promise((res) => execFile('git', args, { cwd: this.dir, windowsHide: true, timeout: 20000, maxBuffer: 1 << 24 }, (err, out) => res({ ok: !err, out: String(out || '') }))); }

  /**
   * Every saved version of one memory, newest first, from the brain's git history (also for a forgotten memory).
   * [{ hash, at, message, description, body, tags, aliases }]
   */
  async memoryHistory(name, n = 20) {
    const { slugify, memoryFromText } = require('./brain');
    const rel = `memories/${slugify(name)}.md`;
    if (!fs.existsSync(path.join(this.dir, '.git'))) return [];
    const log = await this.git(['log', `-${n}`, '--pretty=%h|%ad|%s', '--date=iso', '--', rel]);
    if (!log.ok) return [];
    const out = [];
    for (const line of log.out.trim().split(/\r?\n/).filter(Boolean)) {
      const [hash, at, ...msg] = line.split('|');
      const show = await this.git(['show', `${hash}:${rel}`]);
      out.push({ hash, at, message: msg.join('|'), deleted: !show.ok, ...(show.ok ? memoryFromText(show.out, slugify(name)) : {}) });
    }
    return out;
  }

  /** Puts a memory back as it was at a commit. The current text is committed first, so a restore can be undone too. */
  async restoreMemory(name, hash, by = 'user') {
    const { slugify, memoryFromText } = require('./brain');
    if (!/^[0-9a-f]{4,40}$/i.test(String(hash))) throw new Error('Not a version id.');
    const rel = `memories/${slugify(name)}.md`;
    const show = await this.git(['show', `${hash}:${rel}`]);
    if (!show.ok) throw new Error(`No version ${hash} of ${slugify(name)}.`);
    await this.commit(`before restoring ${slugify(name)}`);
    const old = memoryFromText(show.out, slugify(name));
    const m = this.brain.saveMemory({ ...old, name: slugify(name) }, { by, how: 'restored', detail: `to ${hash}` });
    await this.commit(`restored ${slugify(name)} to ${hash}`);
    return m;
  }

  async history(n = 30) {
    return new Promise((res) => execFile('git', ['log', `-${n}`, '--pretty=%h|%ad|%s', '--date=iso'], { cwd: this.dir, windowsHide: true }, (err, out) => res(err ? [] : String(out).trim().split(/\r?\n/).filter(Boolean).map((l) => { const [h, at, ...m] = l.split('|'); return { hash: h, at, message: m.join('|') }; }))));
  }

  stats() {
    const mems = this.brain.listMemories();
    return {
      mode: this.mode(), memories: mems.length, core: mems.filter((m) => this.isCore(m)).length,
      links: mems.reduce((n, m) => n + (m.outlinks || []).length, 0),
      brokenLinks: mems.flatMap((m) => (m.unresolved || []).map((t) => ({ from: m.name, target: t }))).slice(0, 50),
      vectors: Object.keys(this.vectors).length, embedModel: this.s().memoryEmbedModel || '', embedRunning: !!this.embed?.ready, embedError: this.lastEmbedError || null,
      agents: Object.keys(this.registry().agents).length, messages: this.mail().length, passes: this.loopState.passes, lastPass: this.loopState.last, log: (this.loopState.log || []).slice(-8),
      creator: this.creator(), registry: Object.values(this.registry().agents),
      helix: this.helix.stats(),
    };
  }
}

function cosine(a, b) {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / Math.sqrt(na * nb) : 0;
}
function freePort(start) {
  return new Promise((resolve) => {
    const tryPort = (p) => { const srv = net.createServer(); srv.once('error', () => tryPort(p + 1)); srv.listen(p, '127.0.0.1', () => srv.close(() => resolve(p))); };
    tryPort(start);
  });
}

module.exports = { Strand, tokens, cosine, DEFAULT_CREATOR };
