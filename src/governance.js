'use strict';
/**
 * Governance: the rules every tool call passes, enforced in Duet's code (the Toolbox seam), never by the model.
 *
 *   const gov = new Governance({ dir, protectedPaths });
 *   gov.check({ tool, args, scope, actor, provider })   → { allow, reason, kind }   (also writes the audit log)
 *   gov.stop(by, reason) / gov.resume(by)              emergency stop: every tool call is refused while stopped
 *   gov.hold(by, kind, reason) / gov.release(by, kind) an owner pauses a kind of action (exec, write, network,
 *                                                       self, forge, agents); it stays paused until the owner who
 *                                                       held it releases it (the other owner's release is recorded as agreement)
 *   gov.verify()                                        → { ok, entries, brokenAt? }   the audit chain is intact
 *   gov.attach(toolbox)                                 sets box.guard
 *   gov.mode() / setMode(by, mode)                      the autonomy mode (src/modes.js); owners only
 *   gov.grant(by, spec) / revoke(by, id)                durable scoped permissions for risky actions
 *   gov.pending() / dismiss(by, id)                     risky steps refused in the background, waiting for an owner
 *
 * A call the mode says to ask about comes back as { allow: false, ask: { reason, risks }, answer(ok) }: the Toolbox
 * asks an owner in the chat (and records the answer through answer()); with nobody to ask it is refused.
 *
 * Owners are equal: there is no primary creator. Model actions are attributed to the agent that made them.
 * Protected paths (governance, audit log, credentials, backups, the evaluator) cannot be written by any model tool,
 * and the sandbox labels them unreadable for sandboxed code.
 *
 * Limits (stated, not hidden): there is no login yet, so "who" is whoever acts in the UI; and a model with an
 * unrestricted admin shell (run_command) could still alter files outside this check by obfuscation. The audit log
 * is tamper-evident (a hash chain with an anchored head), not tamper-proof.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { canonical, within } = require('./toolpath');

const KINDS = ['read', 'write', 'exec', 'network', 'self', 'forge', 'agents', 'memory', 'ui'];
const TOOL_KIND = {
  read_file: 'read', list_dir: 'read', system: 'read',
  write_file: 'write', edit_file: 'write',
  run_command: 'exec', job: 'exec',
  web_search: 'network', fetch_url: 'network',
  duet_self_update: 'self', duet_evolve: 'self',
  create_agent: 'agents', run_agent: 'agents', spawn_agent: 'agents', run_team: 'agents', list_agents: 'read',
  duet_ui: 'ui', artifact: 'ui', plan: 'memory',
  curiosity: 'memory', experiment: 'exec', skill: 'read',
};
const SEGMENT_BYTES = 8 * 1024 * 1024;

/**
 * Whether a shell command names the path q (best effort; the sandbox's data labels are the hard boundary).
 * Matches the full path (also written with $env:VAR or %VAR%), its last two folders (sandbox\bin, brain\private),
 * or, next to the word "duet", its own name when that name is distinctive (keys.json, evaluator, owner-auth.json).
 * Generic names alone (bin, test, sync, private) never match: running duetctl from Duet\bin or the test suites
 * from the source folder used to be refused.
 */
function shellNames(command, q) {
  const env = (name, m) => process.env[name] ?? m;
  const cmd = String(command || '').replace(/\$env:([a-z_][a-z0-9_]*)/gi, (m, n) => env(n, m)).replace(/%([a-z_][a-z0-9_]*)%/gi, (m, n) => env(n, m))
    .toLowerCase().replace(/\//g, '\\');
  q = String(q).toLowerCase();
  if (cmd.includes(q)) return true;
  const parts = q.split(/[\\/]+/).filter(Boolean);
  const name = parts.at(-1) || '';
  if (parts.length >= 2 && new RegExp(`(^|[\\\\\\s"'])${escapeRe(parts.slice(-2).join('\\'))}($|[\\\\\\s"';])`).test(cmd)) return true;
  const distinctive = /[.\-]/.test(name) || name.length >= 9;
  return distinctive && cmd.includes('duet') && new RegExp(`(^|[\\\\\\s"'])${escapeRe(name)}($|[\\\\\\s"';])`).test(cmd);
}
/**
 * Git commands that throw away uncommitted work (a creator's edits in progress): stash (push/save/drop/clear),
 * reset --hard, checkout -- / checkout ., restore (except --staged alone), clean -f. Duet's self-evolution once
 * stashed a creator's uncommitted work to commit its own change. Reading and restoring (stash list/show/pop/apply)
 * stay allowed; committing is always the safe way.
 */
function discardsWork(command) {
  const cmd = String(command || '').toLowerCase();
  for (const m of cmd.matchAll(/\bgit\b((?:\s+-c\s+\S+|\s+-C\s+\S+)*)\s+([a-z-]+)([^;&|\n]*)/gi)) {
    const sub = m[2], rest = m[3] || '';
    if (sub === 'stash' && !/^\s+(list|show|pop|apply|branch)\b/.test(rest)) return true;
    if (sub === 'reset' && /--hard\b/.test(rest)) return true;
    if (sub === 'checkout' && /(^|\s)(--|\.)(\s|$)/.test(rest)) return true;
    if (sub === 'restore' && !/^\s+--staged\s+(?!.*--worktree)/.test(rest)) return true;
    if (sub === 'clean' && /(^|\s)-[a-z]*f/.test(rest)) return true;
  }
  return false;
}
function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

class Governance {
  constructor({ dir, protectedPaths = [], secretPaths = [], now = () => Date.now() }) {
    this.secretPaths = secretPaths.map((p) => path.resolve(p).toLowerCase());
    this.dir = dir; this.now = now;
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'governance.json');
    this.headFile = path.join(dir, 'audit-head.json');
    this.state = {
      owners: [{ id: 'creator-a', name: 'Creator A', role: 'owner' }, { id: 'creator-b', name: 'Creator B', role: 'owner' }],
      stopped: null, holds: {}, policy: {}, mode: null, grants: [], pending: [],
    };
    // Set by Duet: its settings (for the mode a Duet without one gets) and the project folders (the workspace scope).
    this.settings = () => ({});
    this.roots = () => [];
    // Damaged: kept aside as governance.json.corrupt-<time> before the defaults are written.
    const { loadJson, keepDamaged } = require('./jsonstore');
    const missing = !fs.existsSync(this.file);
    let saved = missing ? null : loadJson(this.file, null);
    if (saved !== null && (typeof saved !== 'object' || Array.isArray(saved))) { keepDamaged(this.file, 'not a governance object'); saved = null; }
    if (saved) Object.assign(this.state, saved); else this.saveState();
    this.protectedPaths = [dir, ...protectedPaths].map((p) => path.resolve(p).toLowerCase());
    this.head = this.readHead();
  }

  saveState() { const tmp = `${this.file}.tmp`; fs.writeFileSync(tmp, JSON.stringify(this.state, null, 1)); fs.renameSync(tmp, this.file); }
  owners() { return this.state.owners.map((o) => ({ ...o })); }
  isOwner(id) { return this.state.owners.some((o) => o.id === id && o.role === 'owner'); }
  renameOwner(by, id, name) {
    if (!this.isOwner(by)) throw new Error('only an owner can do that');
    const o = this.state.owners.find((x) => x.id === id); if (!o) throw new Error(`no owner ${id}`);
    o.name = String(name || '').trim().slice(0, 60) || o.name; this.saveState();
    this.audit({ actor: by, action: 'owner-renamed', detail: id });
  }

  // ---- what a call is ----
  kindOf(tool, provider, args = {}) { return kindOf(tool, provider, args); }
  // Paths compare in one canonical form (toolpath.js): the same resolution the tools use, so "~/…", device prefixes,
  // admin shares, short names, junctions, trailing dots and data streams can't slip past.
  canonList(list) { return (this._canon ||= new Map()).get(list) || (this._canon.set(list, list.map((q) => canonical(q))), this._canon.get(list)); }
  isProtected(p, workspace) {
    if (!p) return false;
    const r = canonical(String(p), workspace);
    return this.canonList(this.protectedPaths).some((q) => within(r, q));
  }
  /** Paths a call would write (best effort for shell commands: any protected path named in the command). */
  touchesProtected(tool, args = {}, workspace) {
    if (tool === 'write_file' || tool === 'edit_file') return this.isProtected(String(args.path || args.file || ''), workspace || '.');
    if (tool === 'run_command' || tool === 'job') return this.protectedPaths.some((q) => shellNames(args.command, q));
    if (tool === 'galaxy' && args.action === 'use') return this.touchesProtected(String(args.tool || ''), args.args || {}, workspace);
    return false;
  }

  /** A path inside a secret folder (the model may not read it). */
  isSecretPath(p, workspace) {
    if (!p || !this.secretPaths.length) return false;
    const r = canonical(String(p), workspace);
    return this.canonList(this.secretPaths).some((q) => within(r, q));
  }

  /** Secret paths (the evaluator's held-out tests and history): the model may not even read them. Best effort for shell commands. */
  touchesSecret(tool, args = {}, workspace) {
    if (!this.secretPaths.length) return false;
    const inSecret = (p) => this.isSecretPath(String(p || '') || '.', workspace || '.');
    if (['read_file', 'list_dir', 'write_file', 'edit_file', 'search_files', 'grep'].includes(tool)) return inSecret(args.path || args.file || args.dir || args.root);
    if (tool === 'run_command' || tool === 'job') return this.secretPaths.some((q) => shellNames(args.command, q));
    if (tool === 'galaxy' && args.action === 'use') return this.touchesSecret(String(args.tool || ''), args.args || {}, workspace);
    return false;
  }

  // ---- cloud models: an owner can switch every external model off (A15); a model cannot switch them back on ----
  external() { return this.state.external !== false; }
  setExternal(by, on) {
    if (!this.isOwner(by)) throw new Error('only an owner can switch cloud models');
    this.state.external = !!on; this.saveState(); this.audit({ actor: by, action: 'external', detail: on ? 'cloud models allowed' : 'cloud models off' });
    return this.state.external;
  }

  // ---- autonomy mode, grants, pending requests (owners only; kept here, where no model tool can write) ----
  mode() { return this.state.mode || require('./modes').modeFromSettings(this.settings() || {}); }
  setMode(by, mode) {
    if (!this.isOwner(by)) throw new Error('only an owner can change the mode');
    if (!require('./modes').MODES.includes(mode)) throw new Error(`mode must be one of ${require('./modes').MODES.join(', ')}`);
    const was = this.mode(); this.state.mode = mode; this.saveState(); this.audit({ actor: by, action: 'mode', detail: `${was} → ${mode}` });
    return mode;
  }
  grants() { return (this.state.grants || []).map((g) => ({ ...g })); }
  grant(by, { cats = [], tool = null, match = null, dir = null, until = null, note = '' } = {}) {
    if (!this.isOwner(by)) throw new Error('only an owner can grant');
    cats = [].concat(cats || []).filter((c) => require('./modes').CATS.includes(c));
    if (!cats.length && !tool) throw new Error('a grant names the risk categories or the tool it covers');
    if (match) new RegExp(match); // must be a valid pattern
    const g = { id: `grant-${Date.now().toString(36)}`, cats, tool: tool || null, match: match || null, dir: dir || null, until: until || null, note: String(note).slice(0, 200), by, at: new Date(this.now()).toISOString() };
    (this.state.grants ||= []).push(g); this.saveState(); this.audit({ actor: by, action: 'grant', detail: JSON.stringify({ cats, tool, match, dir, until }).slice(0, 400) });
    return g;
  }
  revoke(by, id) {
    if (!this.isOwner(by)) throw new Error('only an owner can revoke');
    const n = (this.state.grants || []).length; this.state.grants = (this.state.grants || []).filter((g) => g.id !== id);
    this.saveState(); this.audit({ actor: by, action: 'revoke', detail: id });
    return this.state.grants.length < n;
  }
  pending() { return (this.state.pending || []).map((p) => ({ ...p })); }
  dismiss(by, id) {
    if (!this.isOwner(by)) throw new Error('only an owner can do that');
    this.state.pending = (this.state.pending || []).filter((p) => p.id !== id); this.saveState();
    this.audit({ actor: by, action: 'pending-dismissed', detail: id });
  }
  addPending({ tool, args, reason, risks, actor }) {
    const list = (this.state.pending ||= []);
    const brief = digest(args).brief;
    const same = list.find((p) => p.tool === tool && p.brief === brief);
    if (same) { same.count = (same.count || 1) + 1; same.last = new Date(this.now()).toISOString(); }
    else list.push({ id: `req-${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`, tool, brief, reason: String(reason).slice(0, 300), cats: (risks || []).map((r) => r.cat), actor, at: new Date(this.now()).toISOString(), count: 1 });
    if (list.length > 50) list.splice(0, list.length - 50);
    this.saveState();
  }
  /** The project folders a call may write in without asking: the call's workspace and Duet's project folders. */
  scopeRoots(workspace) { let r = []; try { r = this.roots() || []; } catch { /* none */ } return [...new Set([workspace, ...r].filter(Boolean).map(String))]; }

  /** The decision for one call. Owners' own UI actions don't come through here; model tool calls do. */
  check({ tool, args = {}, scope = 'head', actor = 'model', provider = null, workspace = null, background = false }) {
    const kind = this.kindOf(tool, provider, args);
    let allow = true, reason = '';
    if (this.state.stopped) { allow = false; reason = `emergency stop by ${this.ownerName(this.state.stopped.by)}${this.state.stopped.reason ? `: ${this.state.stopped.reason}` : ''}`; }
    else if (this.touchesSecret(tool, args, workspace)) { allow = false; reason = 'it would read the independent evaluator (held-out tests are kept from the model under test)'; }
    else if (this.touchesProtected(tool, args, workspace)) { allow = false; reason = 'it would change a protected path (governance, audit, credentials, backups or the evaluator)'; }
    else if ((tool === 'run_command' || tool === 'job') && actor === 'model' && discardsWork(args.command)) { allow = false; reason = 'it would throw away uncommitted work (git stash, reset --hard, checkout --, restore, clean -f). Commit the changes you want to keep instead (git add, git commit); nobody\'s work in progress is discarded'; }
    else if (this.state.holds[kind]?.length) { const h = this.state.holds[kind][0]; allow = false; reason = `${kind} actions are on hold by ${this.ownerName(h.by)}${h.reason ? `: ${h.reason}` : ''}`; }
    else if (this.state.policy[kind] === 'deny') { allow = false; reason = `${kind} actions are switched off by the owners`; }
    let ask = null, mode = null;
    if (allow) {
      mode = this.mode();
      const d = require('./modes').decide({ mode, tool, kind, args, workspace, roots: this.scopeRoots(workspace), grants: this.state.grants || [], background });
      if (d.verdict === 'deny') { allow = false; reason = d.reason; if (d.pending) this.addPending({ tool, args, reason: d.reason, risks: d.risks, actor }); }
      else if (d.verdict === 'ask') { allow = false; ask = { reason: d.reason, risks: d.risks, mode }; reason = `it needs an owner's approval: ${d.reason}`; }
      else if (d.reason) reason = d.reason;
    }
    const entry = this.audit({ actor, action: 'tool', tool, kind, scope, mode: mode || undefined, decision: ask ? 'ask' : allow ? 'allow' : 'deny', reason: reason || undefined, args: digest(args) });
    if (!ask) return { allow, reason, kind };
    return { allow: false, ask, reason, kind, answer: (ok, by = 'owner') => { this.audit({ actor: by, action: 'approval', tool, kind, decision: ok ? 'approved' : 'declined', detail: `for entry ${entry.seq}` }); } };
  }

  ownerName(id) { return this.state.owners.find((o) => o.id === id)?.name || id; }

  // ---- emergency stop and holds ----
  stop(by, reason = '') {
    if (!this.isOwner(by)) throw new Error('only an owner can stop');
    this.state.stopped = { by, reason: String(reason).slice(0, 300), at: new Date(this.now()).toISOString() };
    this.saveState(); this.audit({ actor: by, action: 'emergency-stop', detail: reason });
    return this.state.stopped;
  }
  resume(by) {
    if (!this.isOwner(by)) throw new Error('only an owner can resume');
    const was = this.state.stopped; this.state.stopped = null;
    this.saveState(); this.audit({ actor: by, action: 'resume', detail: was ? `stopped by ${was.by}` : 'was not stopped' });
    return true;
  }
  stopped() { return this.state.stopped; }
  hold(by, kind, reason = '') {
    if (!this.isOwner(by)) throw new Error('only an owner can hold');
    if (!KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(', ')}`);
    const list = this.state.holds[kind] ||= [];
    if (!list.some((h) => h.by === by)) list.push({ by, reason: String(reason).slice(0, 300), at: new Date(this.now()).toISOString(), agree: [] });
    this.saveState(); this.audit({ actor: by, action: 'hold', kind, detail: reason });
  }
  /** The owner who placed a hold lifts it; another owner's release is recorded as agreement (a dispute stays paused, neither owner overrides the other). */
  release(by, kind) {
    if (!this.isOwner(by)) throw new Error('only an owner can release');
    const list = this.state.holds[kind] || [];
    for (const h of [...list]) {
      if (h.by === by) list.splice(list.indexOf(h), 1);
      else if (!h.agree.includes(by)) h.agree.push(by); // agreement is recorded; the hold ends when its owner lifts it
    }
    if (!list.length) delete this.state.holds[kind];
    this.saveState(); this.audit({ actor: by, action: 'release', kind, detail: list.length ? 'agreement recorded, still held' : 'released' });
    return !this.state.holds[kind];
  }
  setPolicy(by, kind, value) {
    if (!this.isOwner(by)) throw new Error('only an owner can change the policy');
    if (!KINDS.includes(kind) || !['allow', 'deny'].includes(value)) throw new Error('bad policy');
    this.state.policy[kind] = value; this.saveState(); this.audit({ actor: by, action: 'policy', kind, detail: value });
  }

  // ---- the audit log: a hash chain over segments, with the head anchored in audit-head.json ----
  segFile(n) { return path.join(this.dir, `audit-${String(n).padStart(5, '0')}.jsonl`); }
  readHead() { try { return JSON.parse(fs.readFileSync(this.headFile, 'utf8')); } catch { return { seq: 0, hash: 'genesis', segment: 1 }; } }
  audit(entry) {
    const h = this.head;
    let seg = h.segment;
    try { if (fs.statSync(this.segFile(seg)).size > SEGMENT_BYTES) seg += 1; } catch { /* new segment */ }
    const e = { seq: h.seq + 1, at: new Date(this.now()).toISOString(), ...entry, prev: h.hash };
    e.hash = sha(JSON.stringify(e));
    fs.appendFileSync(this.segFile(seg), JSON.stringify(e) + '\n');
    this.head = { seq: e.seq, hash: e.hash, segment: seg };
    fs.writeFileSync(this.headFile, JSON.stringify(this.head));
    return e;
  }
  /** Re-walks the whole chain: every entry's hash, every link, the sequence, and the anchored head. */
  verify() {
    let prev = 'genesis', seq = 0, n = 0;
    const segs = fs.readdirSync(this.dir).filter((f) => /^audit-\d{5}\.jsonl$/.test(f)).sort();
    for (const f of segs) {
      for (const line of fs.readFileSync(path.join(this.dir, f), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let e; try { e = JSON.parse(line); } catch { return { ok: false, entries: n, brokenAt: { segment: f, seq: seq + 1, why: 'unreadable line' } }; }
        const { hash, ...rest } = e;
        if (e.prev !== prev || e.seq !== seq + 1 || sha(JSON.stringify({ ...rest })) !== hash) return { ok: false, entries: n, brokenAt: { segment: f, seq: e.seq, why: e.prev !== prev ? 'link broken' : e.seq !== seq + 1 ? 'sequence gap' : 'entry changed' } };
        prev = hash; seq = e.seq; n++;
      }
    }
    const head = this.readHead();
    if (head.seq !== seq || head.hash !== prev) return { ok: false, entries: n, brokenAt: { why: 'entries removed from the end (head does not match)' } };
    return { ok: true, entries: n, head: prev };
  }
  recent(n = 50) {
    const segs = fs.readdirSync(this.dir).filter((f) => /^audit-\d{5}\.jsonl$/.test(f)).sort().slice(-2);
    const lines = segs.flatMap((f) => fs.readFileSync(path.join(this.dir, f), 'utf8').split('\n').filter(Boolean));
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean).reverse();
  }

  /** The Toolbox seam: every call is checked before its provider runs. */
  attach(box) {
    // Governance must be the first guard (attach it before anything else that guards), so nothing bypasses it.
    // Fail closed: if the check itself crashes, the call is refused.
    const fn = (name, args, ctx) => { try { return this.check({ tool: name, args, scope: ctx.scope, actor: ctx.agentName || 'model', provider: ctx.provider, workspace: ctx.workspace, background: !!ctx.background }); } catch (e) { return { allow: false, reason: `governance check failed (${e.message}), so the call was not run` }; } };
    const prev = box.guard;
    box.guard = prev ? (n, a, c) => { const g = fn(n, a, c); return g && !g.allow ? g : prev(n, a, c); } : fn;
    return box;
  }

  status() { return { owners: this.owners(), stopped: this.state.stopped, holds: this.state.holds, policy: this.state.policy, kinds: KINDS, mode: this.mode(), modeSet: !!this.state.mode, external: this.external(), grants: this.grants(), pending: this.pending(), audit: { entries: this.head.seq } }; }
}

/** The kind of action a call is (what holds and policy act on). */
function kindOf(tool, provider, args = {}) {
  if (tool === 'galaxy') return args.action === 'forge' || args.action === 'retire' ? 'forge' : args.action === 'use' ? kindOf(String(args.tool || ''), null, args.args || {}) : 'read';
  if (provider === 'forged') return 'exec';
  if (provider === 'memory') return 'memory';
  return TOOL_KIND[tool] || (provider === 'agents' ? 'agents' : 'exec');
}

function sha(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
/** Audit keeps a fingerprint of the arguments and their short shape, not the full text (privacy, size). */
function digest(args) {
  const s = JSON.stringify(args || {});
  const keys = Object.keys(args || {}).slice(0, 8);
  const brief = keys.map((k) => `${k}=${String(typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]).slice(0, 60)}`).join(' ');
  return { sha: sha(s).slice(0, 16), brief: brief.slice(0, 240) };
}

module.exports = { Governance, KINDS, kindOf, discardsWork };
