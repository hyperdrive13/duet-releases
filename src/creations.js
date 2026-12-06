'use strict';
/**
 * The creation registry (directive section 13): everything Duet and its model make, so it is recognised, reused,
 * maintained, combined or retired after a restart instead of being rebuilt from scratch.
 *
 *   const c = new Creations({ dir, remember });   remember(memory) keeps a note in the brain (both strands)
 *   c.register(spec) → record (same kind+name again = a new version; the old one is kept)
 *   c.setStatus(id, 'proposed'|'built'|'tested'|'installed'|'retired', { note, by }) · c.deploy(id, { where, ok, note })
 *   c.link(id, { memory, capability, objective }) · c.retire(id, { why }) · c.find(query, { active }) · c.list(filter)
 *   c.provider()  the model's "creation" tool
 *
 * Fed automatically by the galaxy (forged and retired tools) and by self-update (builds, installs, rollbacks).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STATUSES = ['proposed', 'built', 'tested', 'installed', 'retired'];
const FIELDS = ['objective', 'rationale', 'source', 'implementation', 'expected', 'actual', 'tests', 'performance', 'limitations', 'security', 'recovery'];
const iso = () => new Date().toISOString();
const words = (s) => String(s || '').toLowerCase().match(/[a-z0-9]{3,}/g) || [];

class Creations {
  constructor({ dir, remember = null }) {
    this.dir = dir; this.remember = remember;
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'creations.json');
    this.data = { items: [] };
    this.data = require('./jsonstore').loadJson(this.file, { items: [] });
    if (!Array.isArray(this.data?.items)) this.data = { items: [] };
  }
  save() { const tmp = `${this.file}.tmp`; fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1)); fs.renameSync(tmp, this.file); }
  get(id) { return this.data.items.find((x) => x.id === id) || null; }
  must(id) { const x = this.get(id); if (!x) throw new Error(`no creation ${id}`); return x; }
  byName(kind, name) { return this.data.items.find((x) => x.kind === kind && x.name === name) || null; }
  list({ kind, status } = {}) { return this.data.items.filter((x) => (!kind || x.kind === kind) && (!status || x.status === status)); }

  register(spec = {}) {
    const name = String(spec.name || '').trim().slice(0, 120);
    if (!name) throw new Error('a creation needs a name');
    const kind = String(spec.kind || 'other').slice(0, 40);
    const status = STATUSES.includes(spec.status) ? spec.status : 'proposed';
    const fields = Object.fromEntries(FIELDS.map((k) => [k, spec[k] != null ? String(spec[k]).slice(0, 2000) : '']));
    const deps = [].concat(spec.dependencies || []).map(String).slice(0, 40);
    let x = this.byName(kind, name);
    if (x) {
      const { versions, history, deployments, links, ...prev } = x;
      x.versions.push({ ...prev, archived: iso() });
      Object.assign(x, fields, { version: x.version + 1, status, dependencies: deps.length ? deps : x.dependencies, by: String(spec.by || x.by), updated: iso() });
      x.history.push({ at: iso(), by: String(spec.by || 'model'), status, note: `version ${x.version} registered` });
    } else {
      x = {
        id: `cr-${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`, name, kind, ...fields, dependencies: deps,
        by: String(spec.by || 'model'), created: iso(), updated: iso(), version: 1, status,
        history: [{ at: iso(), by: String(spec.by || 'model'), status, note: 'registered' }], deployments: [], versions: [],
        links: { memories: [], capabilities: [], objectives: [] },
      };
      this.data.items.push(x);
    }
    this.save(); this.note(x);
    return x;
  }

  setStatus(id, status, { note = '', by = 'model', ...more } = {}) {
    if (!STATUSES.includes(status)) throw new Error(`status must be one of ${STATUSES.join(', ')}`);
    const x = this.must(id);
    for (const k of FIELDS) if (more[k] != null) x[k] = String(more[k]).slice(0, 2000);
    x.status = status; x.updated = iso();
    x.history.push({ at: iso(), by: String(by), status, note: String(note).slice(0, 500) });
    if (x.history.length > 100) x.history.splice(0, x.history.length - 100);
    this.save(); this.note(x);
    return x;
  }
  deploy(id, { where = '', ok = true, note = '', by = 'model' } = {}) {
    const x = this.must(id);
    x.deployments.push({ at: iso(), where: String(where).slice(0, 200), ok: !!ok, note: String(note).slice(0, 500), by: String(by), version: x.version });
    if (x.deployments.length > 50) x.deployments.splice(0, x.deployments.length - 50);
    if (ok) return this.setStatus(id, 'installed', { note: `deployed to ${where}${note ? `: ${note}` : ''}`, by });
    x.history.push({ at: iso(), by: String(by), status: x.status, note: `deployment to ${where} failed: ${note}` });
    this.save(); this.note(x);
    return x;
  }
  retire(id, { why = '', by = 'model' } = {}) { return this.setStatus(id, 'retired', { note: why, by }); }
  link(id, { memory, capability, objective } = {}) {
    const x = this.must(id);
    const add = (k, v) => { if (v && !x.links[k].includes(String(v))) x.links[k].push(String(v)); };
    add('memories', memory); add('capabilities', capability); add('objectives', objective);
    this.save(); this.note(x);
    return x;
  }

  /** Best matches for a need, by shared words in name, kind, objective, rationale and source. */
  find(query, { active = false, k = 8 } = {}) {
    const q = new Set(words(query));
    if (!q.size) return [];
    return this.data.items.filter((x) => !active || x.status !== 'retired').map((x) => {
      const w = words(`${x.name.replace(/[-_]/g, ' ')} ${x.name} ${x.kind} ${x.objective} ${x.rationale} ${x.source}`);
      let s = 0; for (const t of new Set(w)) if (q.has(t) || [...q].some((u) => u.length > 4 && (t.startsWith(u.slice(0, 5)) || u.startsWith(t.slice(0, 5))))) s++;
      return { x, s };
    }).filter((r) => r.s > 0).sort((a, b) => b.s - a.s).slice(0, k).map((r) => r.x);
  }

  /** A short memory note per creation, so recall finds it after a restart (kept current on every change). */
  note(x) {
    if (!this.remember) return;
    try {
      this.remember({
        name: `creation-${x.name}`.toLowerCase().replace(/[^a-z0-9-]+/g, '-').slice(0, 80), type: 'project', tags: ['creation', x.kind],
        description: `${x.kind} "${x.name}" v${x.version} (${x.status}): ${x.objective}`.slice(0, 200),
        body: `Creation ${x.id}: ${x.kind} "${x.name}", version ${x.version}, status ${x.status}.\nObjective: ${x.objective}\n${x.source ? `Source: ${x.source}\n` : ''}${x.recovery ? `Recovery: ${x.recovery}\n` : ''}${x.deployments.length ? `Last deployment: ${x.deployments.at(-1).where} (${x.deployments.at(-1).ok ? 'ok' : 'failed'})\n` : ''}Reuse or update it (creation get ${x.id}) instead of building it again.`,
      });
    } catch { /* memory is best effort */ }
  }

  text(x) {
    return [`${x.id} ${x.kind} "${x.name}" v${x.version} [${x.status}] by ${x.by}, created ${x.created.slice(0, 10)}`,
      ...FIELDS.filter((k) => x[k]).map((k) => `${k}: ${x[k]}`),
      x.dependencies.length && `dependencies: ${x.dependencies.join(', ')}`,
      Object.values(x.links).some((l) => l.length) && `links: ${Object.entries(x.links).filter(([, l]) => l.length).map(([k, l]) => `${k} ${l.join(', ')}`).join('; ')}`,
      x.deployments.length && `deployments: ${x.deployments.slice(-5).map((d) => `${d.at.slice(0, 10)} ${d.where} ${d.ok ? 'ok' : 'failed'}`).join('; ')}`,
      `history: ${x.history.slice(-6).map((h) => `${h.at.slice(0, 10)} ${h.status}${h.note ? ` (${h.note})` : ''}`).join('; ')}`,
      x.versions.length && `earlier versions: ${x.versions.map((v) => `v${v.version} ${v.status}`).join(', ')}`].filter(Boolean).join('\n');
  }

  provider() {
    const self = this;
    const def = {
      name: 'creation',
      description: 'The registry of everything you and Duet have made (apps, tools, scripts, firmware, Duet updates). Before building something, find it here and reuse or update it. register: record a new creation (or a new version of one). status: proposed, built, tested, installed or retired, with a note. deploy: where it was installed and whether it worked. link: memories, capabilities, objectives. find / get / list.',
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['register', 'status', 'deploy', 'link', 'retire', 'find', 'get', 'list'] },
        id: { type: 'string' }, name: { type: 'string' }, kind: { type: 'string', description: 'app, tool, script, firmware, document, duet-update, other' },
        objective: { type: 'string' }, rationale: { type: 'string' }, source: { type: 'string', description: 'path or URL of its source' },
        implementation: { type: 'string' }, dependencies: { type: 'array', items: { type: 'string' } }, expected: { type: 'string' }, actual: { type: 'string' },
        tests: { type: 'string' }, limitations: { type: 'string' }, security: { type: 'string' }, recovery: { type: 'string', description: 'how to undo or uninstall it' },
        status: { type: 'string', enum: STATUSES }, note: { type: 'string' }, where: { type: 'string' }, ok: { type: 'boolean' },
        memory: { type: 'string' }, capability: { type: 'string' }, objective_id: { type: 'string' }, query: { type: 'string' },
      }, required: ['action'] },
    };
    const line = (x) => `${x.id} ${x.kind} "${x.name}" v${x.version} [${x.status}] ${x.objective.slice(0, 100)}`;
    return {
      id: 'creations',
      defs: () => [def],
      run(name, a, ctx = {}) {
        const by = ctx.agentName || 'model';
        switch (a.action) {
          case 'register': { const x = self.register({ ...a, by }); return { output: `Creation registered: ${line(x)}` }; }
          case 'status': { const { action, id, status, note, ...more } = a; return { output: line(self.setStatus(id, status, { note, by, ...more })) }; }
          case 'deploy': return { output: line(self.deploy(a.id, { where: a.where, ok: a.ok !== false, note: a.note, by })) };
          case 'link': return { output: line(self.link(a.id, { memory: a.memory, capability: a.capability, objective: a.objective_id })) };
          case 'retire': return { output: line(self.retire(a.id, { why: a.note, by })) };
          case 'find': { const r = self.find(a.query || a.name || ''); return { output: r.length ? r.map(line).join('\n') : 'Nothing like that has been made yet.' }; }
          case 'get': return { output: self.text(self.must(a.id)) };
          case 'list': return { output: self.list({ kind: a.kind, status: a.status }).map(line).join('\n') || 'No creations yet.' };
          default: return { output: `unknown action ${a.action}`, exitCode: -1 };
        }
      },
    };
  }
}

module.exports = { Creations, STATUSES };
