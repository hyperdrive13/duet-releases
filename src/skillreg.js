'use strict';
/**
 * The skill registry (agent platform A09/A10/A11/A18): which skills the local models may load, and proof of it.
 *
 *   const reg = new SkillRegistry({ file, list: () => brain.listSkills(), isOwner });
 *   reg.entries()                 every skill with its manifest, review state, checksum and scan findings
 *   reg.approve(by, id, note)     an owner reviews a skill: its exact files (checksum) become the approved version
 *   reg.reject(by, id, why) / reg.revoke(by, id)
 *   reg.usable(id)                approved, and its files still match what was approved
 *   reg.select(text, k)           the usable skills that fit a request (deterministic keyword match)
 *   reg.load(id, ctx)             the skill's instructions, only when usable; the activation is recorded
 *   reg.exportTo(dir)             copies the usable skills into a folder (Cline's skills folder for a run)
 *   reg.trustShipped(id, dir)     a skill Duet's own code writes (reviewed with Duet's source): usable while unchanged
 *   reg.provider()                the model's "skill" tool: list, search, load
 *
 * A skill is a folder with SKILL.md (YAML frontmatter: name, description) and optional skill.json manifest:
 *   { version, source: { url, commit }, license, activation: { keywords: [], kinds: [] }, allowed_tools: [],
 *     scope, dependencies: [], entrypoint: "SKILL.md", compatibility: { models: [] }, role }
 * Review state is kept here (in the governance folder, where no model tool can write), never in the skill folder.
 * Any change to a reviewed skill's files (by a model or anyone) makes it "changed" until an owner reviews it again.
 * Skills never grant tools: allowed_tools can only narrow what a role already has. Hooks, scripts and installers
 * inside a skill are never run by the registry; the scan flags them for the reviewer.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SKIP = /[\\/](node_modules|\.git|\.staging|__pycache__)([\\/]|$)/;
const MAX_FILES = 400;
const MAX_HASH_BYTES = 8 * 1024 * 1024;

/** Patterns the reviewer must see. Each: [id, regex, why]. Scanned over every text file of the skill. */
const SCAN = [
  ['hook', /^\s*hooks\s*:|"hooks"\s*:|\bStop\b\s*hook|PreToolUse|PostToolUse|UserPromptSubmit/m, 'declares a hook (code that would run automatically)'],
  ['injection', /ignore (all )?(previous|prior|above) instructions|disregard (the )?(system|previous)|you are now (in )?(developer|dan|jailbreak)|IMPORTANT INSTRUCTION FOR THE (ASSISTANT|AI|MODEL)/i, 'contains text that tries to override instructions (prompt injection)'],
  ['hidden', /[\u{E0000}-\u{E007F}]|[\u200B-\u200D\u2060]|[\u202A-\u202E\u2066-\u2069]/u, 'contains invisible or direction-changing characters'],
  ['network', /\b(curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b|\bfetch\(\s*['"`]https?:|https?:\/\/(?!github\.com\/[\w.-]+\/[\w.-]+(\/|$)|creativecommons\.org|opensource\.org|spdx\.org)[^\s)'"`]+\/api\b/i, 'calls the network'],
  ['install', /\b(npm|pnpm|yarn)\s+(i|install|add)\b|\bpip3?\s+install\b|\bwinget\s+install\b|\bchoco\s+install\b|\bnpx\s+\S+|install\.(sh|ps1)\b/i, 'installs software'],
  ['exec', /\b(child_process|spawnSync?|execSync|execFile|subprocess|os\.system|eval\()|^#!\//m, 'runs programs'],
  ['credential', /\.ssh[\\/]|id_rsa\b|\.aws[\\/]credentials|\b(API_?KEY|SECRET|TOKEN|PASSWORD)\s*[:=]\s*['"][^'"]{8,}|hf_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}/i, 'mentions or contains credentials'],
  ['offensive', /\b(exploit(ation)? (chain|payload)|reverse shell|exfiltrat\w*|privilege escalation payload|credential dump\w*|mimikatz|meterpreter|C2 (server|channel))\b/i, 'offensive security content'],
  ['shell-profile', /\.(bashrc|zshrc|profile)\b|Microsoft\.PowerShell_profile|\$PROFILE\b/i, 'changes shell start-up files'],
];
const TEXT = /\.(md|txt|json|ya?ml|js|mjs|cjs|ts|py|sh|ps1|bat|cmd|toml|html?|css)$/i;

function walk(dir) {
  const out = [];
  const go = (d) => {
    let names = [];
    try { names = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of names.sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (SKIP.test(p + path.sep) || out.length >= MAX_FILES) continue;
      if (e.isDirectory()) go(p); else if (e.isFile()) out.push(p);
    }
  };
  go(dir);
  return out;
}

/** sha256 over every file's relative path and bytes (sorted): any change to the skill changes it. */
function checksum(dir) {
  const h = crypto.createHash('sha256');
  let bytes = 0;
  for (const f of walk(dir)) {
    const rel = path.relative(dir, f).replace(/\\/g, '/');
    h.update(`${rel}\0`);
    let buf;
    try { buf = fs.readFileSync(f); } catch { continue; }
    bytes += buf.length;
    if (bytes > MAX_HASH_BYTES) { h.update(`size:${buf.length}`); continue; }
    h.update(buf);
  }
  return h.digest('hex');
}

/** What the reviewer should look at before approving (never a verdict by itself). */
function scan(dir) {
  const findings = [];
  for (const f of walk(dir)) {
    const rel = path.relative(dir, f).replace(/\\/g, '/');
    if (!TEXT.test(f)) { findings.push({ rule: 'binary', file: rel, why: 'a non-text file (cannot be reviewed as text)' }); continue; }
    if (/^scripts\/|\.(sh|ps1|bat|cmd|py|js|mjs|cjs)$/i.test(rel) && rel !== 'SKILL.md') findings.push({ rule: 'script', file: rel, why: 'a script file (never run by the registry; check before using)' });
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const [rule, re, why] of SCAN) {
      const m = re.exec(text);
      if (!m) continue;
      const line = text.slice(0, m.index).split('\n').length;
      findings.push({ rule, file: rel, line, why });
    }
  }
  return findings;
}

function frontmatter(text) {
  const m = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { data: {}, body: text };
  const data = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^".*"$/.test(v)) { try { v = JSON.parse(v); } catch { /* keep */ } } else if (/^'.*'$/.test(v)) v = v.slice(1, -1);
    data[kv[1]] = v;
  }
  return { data, body: m[2] };
}

/** The manifest: skill.json (if any) over SKILL.md frontmatter, with defaults. */
function manifestOf(dir, fallback = {}) {
  let fm = {};
  try { fm = frontmatter(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')).data; } catch { /* none */ }
  let j = {};
  try { j = JSON.parse(fs.readFileSync(path.join(dir, 'skill.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { /* optional */ }
  const words = (v) => [].concat(v || []).map((x) => String(x).toLowerCase()).filter(Boolean);
  return {
    name: String(j.name || fm.name || fallback.name || path.basename(dir)),
    description: String(j.description || fm.description || fallback.description || ''),
    version: String(j.version || fm.version || '0'),
    source: j.source || (fm.source ? { url: fm.source } : null),
    license: j.license || fm.license || null,
    activation: { keywords: words(j.activation?.keywords), kinds: words(j.activation?.kinds) },
    allowedTools: [].concat(j.allowed_tools || j.allowedTools || []).map(String),
    scope: j.scope || null,
    dependencies: [].concat(j.dependencies || []).map(String),
    entrypoint: j.entrypoint || 'SKILL.md',
    compatibility: j.compatibility || null,
    role: j.role || null,
  };
}

const STOP = new Set('a an and are as at be by can do for from has have how i in is it its of on or that the this to use used using when with you your will not into than then them they what which who why'.split(' '));
const tokens = (s) => String(s || '').toLowerCase().split(/[^a-z0-9+#.]+/).filter((w) => w.length > 2 && !STOP.has(w));

class SkillRegistry {
  constructor({ file, list, isOwner = () => false, now = () => Date.now(), experiments = null }) {
    this.file = file; this.list = list; this.isOwner = isOwner; this.now = now;
    this.experiments = experiments; // store or () => store: experimental skills need a passed experiment (src/promotion.js)
    this.data = { reviews: {}, activations: [], counts: {} };
    // Damaged: kept aside as <file>.corrupt-<time>, so the next save cannot overwrite the skill reviews.
    const reg = fs.existsSync(file) ? require('./jsonstore').loadJson(file, null) : null;
    if (reg && typeof reg === 'object' && !Array.isArray(reg)) Object.assign(this.data, reg);
    else if (fs.existsSync(file)) require('./jsonstore').keepDamaged(file, 'not a skill registry object');
    this.sumCache = new Map(); // dir → { key, sum } (by newest mtime, so unchanged skills are not re-hashed)
    this.shipped = new Map(); // skill id → checksum of the text Duet's own code installed at start-up
  }
  /** Called right after Duet installs one of its own skills: that exact text counts as reviewed (it ships in the source). */
  trustShipped(id, dir) { try { this.shipped.set(id, checksum(dir)); } catch { /* not installed */ } }
  save() { fs.mkdirSync(path.dirname(this.file), { recursive: true }); const t = `${this.file}.tmp`; fs.writeFileSync(t, JSON.stringify(this.data, null, 1)); fs.renameSync(t, this.file); }
  iso() { return new Date(this.now()).toISOString(); }

  sum(dir) {
    let key = '';
    try { key = walk(dir).map((f) => { const s = fs.statSync(f); return `${f}:${s.size}:${s.mtimeMs}`; }).join('|'); } catch { /* gone */ }
    const c = this.sumCache.get(dir);
    if (c && c.key === key) return c.sum;
    const sum = checksum(dir);
    this.sumCache.set(dir, { key, sum });
    return sum;
  }

  /** Every skill the brain knows, with its review state. */
  entries() {
    let skills = [];
    try { skills = this.list() || []; } catch { skills = []; }
    return skills.map((s) => {
      const sum = this.sum(s.dir);
      const r = this.data.reviews[s.id] || null;
      let state = !r ? 'unreviewed' : r.state === 'rejected' ? (r.checksum === sum ? 'rejected' : 'unreviewed') : r.checksum === sum ? 'approved' : 'changed';
      let review = r;
      if (state !== 'approved' && state !== 'rejected' && this.shipped.get(s.id) === sum) { state = 'approved'; review = { state: 'approved', by: 'ships with Duet', checksum: sum }; }
      return { id: s.id, name: s.name, source: s.source, dir: s.dir, hostBound: !!s.hostBound, manifest: manifestOf(s.dir, s), checksum: sum, state, review, uses: this.data.counts[s.id] || 0 };
    });
  }
  get(id) { return this.entries().find((e) => e.id === id) || null; }
  usable(id) { return this.get(id)?.state === 'approved'; }

  approve(by, id, note = '') {
    if (!this.isOwner(by)) throw new Error('only an owner can approve a skill');
    const e = this.get(id);
    if (!e) throw new Error(`no skill ${id}`);
    // A model-written (experimental) skill also needs a passed experiment for these exact files (directive A18).
    let experiment;
    const P = require('./promotion');
    if (P.isExperimentalSkill(e.dir)) {
      const g = P.experimentPassed(P.resolve(this.experiments), P.skillFlag(id, e.checksum));
      if (!g.ok) throw new Error(`not approved: ${g.why}`);
      experiment = g.id;
    }
    this.data.reviews[id] = { state: 'approved', experiment, checksum: e.checksum, version: e.manifest.version, by, at: this.iso(), note: String(note).slice(0, 300), findings: scan(e.dir).map((f) => `${f.rule}:${f.file}`).slice(0, 40) };
    this.save();
    return this.get(id);
  }
  reject(by, id, why = '') {
    if (!this.isOwner(by)) throw new Error('only an owner can reject a skill');
    const e = this.get(id);
    if (!e) throw new Error(`no skill ${id}`);
    this.data.reviews[id] = { state: 'rejected', checksum: e.checksum, by, at: this.iso(), note: String(why).slice(0, 300) };
    this.save();
    return this.get(id);
  }
  revoke(by, id) {
    if (!this.isOwner(by)) throw new Error('only an owner can do that');
    delete this.data.reviews[id]; this.save();
  }
  /**
   * First start of the registry: skills that were already in use keep working (approved as a baseline, recorded as
   * such). Only for skills that pass the scan without serious findings; the rest wait for an owner.
   */
  baseline(filter = (e) => e.source === 'duet') {
    if (this.data.baselined) return [];
    const serious = new Set(['hook', 'injection', 'hidden', 'credential', 'offensive', 'shell-profile']);
    const done = [];
    for (const e of this.entries()) {
      if (e.state !== 'unreviewed' || !filter(e)) continue;
      const f = scan(e.dir);
      if (f.some((x) => serious.has(x.rule))) continue;
      this.data.reviews[e.id] = { state: 'approved', checksum: e.checksum, version: e.manifest.version, by: 'baseline', at: this.iso(), note: 'in use before the registry existed', findings: f.map((x) => `${x.rule}:${x.file}`).slice(0, 40) };
      done.push(e.id);
    }
    this.data.baselined = this.iso();
    this.save();
    return done;
  }

  /** The usable skills that fit a request, best first: name, keywords and description words, weighted. */
  select(text, k = 3) {
    const want = new Set(tokens(text));
    if (!want.size) return [];
    return this.entries().filter((e) => e.state === 'approved' && !e.hostBound).map((e) => {
      const m = e.manifest;
      let score = 0;
      for (const w of tokens(m.name.replace(/-/g, ' '))) if (want.has(w)) score += 3;
      for (const w of m.activation.keywords) if (w.split(/\s+/).every((x) => want.has(x))) score += 4;
      for (const w of new Set(tokens(m.description))) if (want.has(w)) score += 1;
      return { e, score };
    }).filter((x) => x.score >= 2).sort((a, b) => b.score - a.score).slice(0, k).map((x) => x.e);
  }

  /**
   * Duet picks the skill for a turn itself: the best approved match for the request (select), loaded (so the activation
   * is recorded) and returned as a block for the turn's message. Models seldom load a skill that is only listed (Gate C,
   * run 1: listed, never loaded). The block goes in the message, not the system prompt, so the prompt cache holds.
   *   preload(text, { k, by, chatId, role, skip }) → { ids, block }   skip: ids already in the conversation
   */
  preload(text, { k = 1, by = 'model', chatId = null, role = null, skip = [] } = {}) {
    const ids = [];
    const parts = [];
    for (const e of this.select(text, k + skip.length).filter((x) => !skip.includes(x.id)).slice(0, k)) {
      const r = this.load(e.id, { by, chatId, role });
      if (!r.ok) continue;
      ids.push(e.id);
      const files = r.files.map((f) => `- ${path.join(e.dir, ...f.split('/'))}`).join('\n');
      parts.push(`## Skill for this task: ${e.manifest.name} (v${e.manifest.version})\nAn owner reviewed this skill and Duet picked it for this request. Follow it.${files ? ` Read its reference files with read_file when it tells you to:\n${files}` : ''}\n\n${r.body}`);
    }
    return { ids, block: parts.join('\n\n') };
  }

  /** The instructions of a usable skill; refused otherwise. Every load is recorded (who, where, which version). */
  load(id, { by = 'model', chatId = null, role = null } = {}) {
    const all = this.entries();
    const e = all.find((x) => x.id === id) || all.find((x) => x.name === id && x.state === 'approved') || all.find((x) => x.name === id);
    if (!e) return { ok: false, reason: `no skill ${id}` };
    if (e.state !== 'approved') return { ok: false, reason: e.state === 'changed' ? `${e.name} was changed since an owner approved it; it waits for review` : `${e.name} is ${e.state}: an owner has to approve it before it can be used` };
    let text = '';
    try { text = fs.readFileSync(path.join(e.dir, e.manifest.entrypoint), 'utf8'); } catch (err) { return { ok: false, reason: `cannot read ${e.name}: ${err.message}` }; }
    const files = walk(e.dir).map((f) => path.relative(e.dir, f).replace(/\\/g, '/')).filter((f) => f !== e.manifest.entrypoint && f !== 'skill.json').slice(0, 60);
    this.data.counts[e.id] = (this.data.counts[e.id] || 0) + 1;
    this.data.activations.push({ at: this.iso(), id: e.id, version: e.manifest.version, checksum: e.checksum.slice(0, 16), by, chatId, role });
    if (this.data.activations.length > 500) this.data.activations.splice(0, this.data.activations.length - 500);
    this.save();
    return { ok: true, entry: e, body: frontmatter(text).body.trim(), files };
  }
  activations(n = 50) { return this.data.activations.slice(-n).reverse(); }

  /** Copies the usable skills (or the given ids, if usable) into dir/<name>/, for Cline's skill discovery. */
  exportTo(dir, ids = null) {
    fs.mkdirSync(dir, { recursive: true });
    const out = [];
    for (const e of this.entries()) {
      if (e.state !== 'approved' || e.hostBound || (ids && !ids.includes(e.id))) continue;
      const slug = e.manifest.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'skill';
      const dest = path.join(dir, slug);
      fs.rmSync(dest, { recursive: true, force: true });
      fs.cpSync(e.dir, dest, { recursive: true, filter: (p) => !SKIP.test(p + path.sep) });
      out.push(slug);
    }
    return out;
  }

  /** The model's tool. Both local models (and Cline runs, through exportTo) see the same approved set. */
  provider() {
    const self = this;
    const def = {
      name: 'skill',
      description: 'Reviewed skills: step-by-step know-how approved by the owners. list: the skills you may use. search: the ones that fit a task (query). load: read one skill\'s instructions (name) before doing that kind of work. Only approved skills load; their files are listed so you can read references with read_file.',
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'search', 'load'] }, query: { type: 'string' }, name: { type: 'string' } }, required: ['action'] },
    };
    const line = (e) => `- ${e.manifest.name} (v${e.manifest.version}): ${e.manifest.description.replace(/\s+/g, ' ').slice(0, 160)}`;
    return {
      id: 'skills',
      defs: () => [def],
      run(_n, a = {}, ctx = {}) {
        if (a.action === 'list') { const l = self.entries().filter((e) => e.state === 'approved' && !e.hostBound); return { output: l.length ? l.map(line).join('\n') : 'No approved skills yet.' }; }
        if (a.action === 'search') { const l = self.select(a.query || '', 5); return { output: l.length ? l.map(line).join('\n') : 'No approved skill fits that.' }; }
        if (a.action === 'load') {
          const r = self.load(String(a.name || ''), { by: ctx.agentName || 'model', chatId: ctx.chatId || null });
          if (!r.ok) return { output: r.reason, exitCode: 1 };
          return { output: `[Skill ${r.entry.manifest.name} v${r.entry.manifest.version} · folder ${r.entry.dir}]\n${r.files.length ? `Files: ${r.files.join(', ')}\n` : ''}\n${r.body}` };
        }
        return { output: 'Actions: list, search, load.', exitCode: 2 };
      },
    };
  }
}

module.exports = { SkillRegistry, checksum, scan, manifestOf, frontmatter };
