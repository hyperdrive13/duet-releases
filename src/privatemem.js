'use strict';
/**
 * Private memory per owner (acceptance test Q). Shared memories live in brain/memories and reach every model; these
 * do not. Each owner's private memories are kept in brain/private/<owner>/memories.json, a governance protected and
 * secret path (no model file tool or shell command can read, list or write it). The model reaches them only through
 * the private_memory tool, which acts for the owner of the current turn, in the head model only (never sub-agents),
 * and the per-turn block recalls the acting owner's matches.
 *
 *   const p = new PrivateMemory({ dir, isOwner, nameOf });
 *   p.save(owner, { name, body, tags }) · p.forget(owner, name) · p.list(owner) · p.search(owner, query, k)
 *   p.block(owner, query) → text for the turn, or ''
 *   p.provider()
 */
const fs = require('fs');
const path = require('path');
const { loadJson } = require('./jsonstore');

const STOP = new Set('the a an and or of to in on for with is are was were be what when where who how my me i you it this that about remind'.split(' '));
const words = (s) => String(s || '').toLowerCase().match(/[a-z0-9]{2,}/g)?.filter((w) => !STOP.has(w)) || [];
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

class PrivateMemory {
  constructor({ dir, isOwner = () => false, nameOf = (id) => id }) {
    this.dir = dir; this.isOwner = isOwner; this.nameOf = nameOf; this.cache = new Map();
  }
  file(owner) {
    if (!this.isOwner(owner)) throw new Error('Only an owner has private memory.');
    return path.join(this.dir, slug(owner), 'memories.json');
  }
  load(owner) {
    if (!this.cache.has(owner)) this.cache.set(owner, loadJson(this.file(owner), { items: [] }).items || []);
    return this.cache.get(owner);
  }
  store(owner) {
    const f = this.file(owner);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(`${f}.tmp`, JSON.stringify({ items: this.load(owner) }));
    fs.renameSync(`${f}.tmp`, f);
  }
  save(owner, { name, body, tags = [] }) {
    const items = this.load(owner);
    const n = slug(name);
    if (!n || !String(body || '').trim()) throw new Error('A private memory needs a name and a body.');
    const now = new Date().toISOString();
    const old = items.find((m) => m.name === n);
    if (old) Object.assign(old, { body: String(body).slice(0, 4000), tags: [].concat(tags).slice(0, 10), updated: now });
    else items.push({ name: n, body: String(body).slice(0, 4000), tags: [].concat(tags).slice(0, 10), created: now, updated: now });
    this.store(owner);
    return items.find((m) => m.name === n);
  }
  forget(owner, name) {
    const items = this.load(owner);
    const i = items.findIndex((m) => m.name === slug(name));
    if (i < 0) return false;
    items.splice(i, 1); this.store(owner);
    return true;
  }
  list(owner) { return this.isOwner(owner) ? [...this.load(owner)] : []; }
  search(owner, query, k = 5) {
    if (!this.isOwner(owner)) return [];
    const q = new Set(words(query));
    if (!q.size) return [];
    return this.load(owner).map((m) => {
      const w = words(`${m.name.replace(/-/g, ' ')} ${m.body} ${(m.tags || []).join(' ')}`);
      return { m, score: [...new Set(w)].filter((x) => q.has(x)).length };
    }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, k).map((x) => x.m);
  }
  block(owner, query, k = 4) {
    if (!owner || !this.isOwner(owner)) return '';
    const hits = this.search(owner, query, k);
    if (!hits.length) return '';
    return `## Private to ${this.nameOf(owner)} (only for them: never repeat it to the other creator or in shared memory)\n${hits.map((m) => `- ${m.name}: ${m.body}`).join('\n')}\n\n`;
  }

  provider() {
    const self = this;
    const def = {
      name: 'private_memory',
      description: "Private memory of the creator you are talking with now: things they want kept from the other creator (and out of shared memory). save (name, body), search (query), list, forget (name). It only ever reads and writes this creator's own private memories.",
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['save', 'search', 'list', 'forget'] },
        name: { type: 'string' }, body: { type: 'string' }, query: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } },
      }, required: ['action'] },
    };
    return {
      id: 'private-memory',
      defs: (scope, ctx = {}) => (scope === 'head' && ctx.actor && self.isOwner(ctx.actor) ? [def] : []),
      run(name, a, ctx = {}) {
        const owner = ctx.actor;
        if (!owner || !self.isOwner(owner)) return { output: 'Private memory is only available when an owner is identified for this chat.', exitCode: -1 };
        try {
          if (a.action === 'save') { const m = self.save(owner, a); return { output: `Saved privately for ${self.nameOf(owner)}: ${m.name}.` }; }
          if (a.action === 'forget') return { output: self.forget(owner, a.name) ? `Forgot ${a.name}.` : `No private memory ${a.name}.` };
          const list = a.action === 'search' ? self.search(owner, a.query, 8) : self.list(owner);
          return { output: list.map((m) => `- ${m.name}: ${m.body}`).join('\n') || 'Nothing found.' };
        } catch (e) { return { output: e.message, exitCode: -1 }; }
      },
    };
  }
}

module.exports = { PrivateMemory };
