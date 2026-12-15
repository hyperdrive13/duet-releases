'use strict';
/**
 * The tool galaxy: how the local model reaches and uses its tools, and how its toolset grows by itself.
 *
 * Every tool is a star. The core orbit (files and shell, memory, agents, jobs, plan, and the galaxy itself) is
 * declared to the model on every request. Every other star (system, self-update, UI, artifacts, and every tool the
 * model forged) is reached through one tool, `galaxy`: search the galaxy, inspect a star, use it, forge a new one.
 * So the toolset can grow without limit while the declared list (and the engine's cached prompt prefix) stays small.
 *
 * It organises itself:
 *  - gravity: every call strengthens its star (decaying over days); the strongest outer stars are pulled into the
 *    core orbit (declared directly), and stars that fall out of use drift back out;
 *  - growth: every few answers, if tools kept failing or the same sequence of tools keeps repeating, the model is
 *    asked in the background whether one new tool would make it better, and forges it; self-grown tools that are
 *    never used retire after two weeks.
 *
 *   const g = new Galaxy({ dir, getSettings, emit });
 *   g.attach(toolbox)            adds the forged tools and the galaxy tool, the declared-list lens and usage tracking
 *   g.noteAnswer(); g.growDue(); await g.grow(ask, toolbox)
 *   g.snapshot(toolbox)          every star with its stats, for the Galaxy view
 *
 * Stored in brain/galaxy: galaxy.json (stats, pins, events) and tools/<name>/ (tool.json + main.ps1|js|py).
 */
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const BASE = new Set(['core', 'memory', 'agents', 'jobs', 'plan', 'objectives', 'creations', 'galaxy']);
const CONSTELLATION = { core: 'Hands', memory: 'Helix', agents: 'Agents', jobs: 'Build', plan: 'Build', system: 'Senses', 'self-update': 'Self', evolve: 'Self', ui: 'Interface', artifacts: 'Interface', galaxy: 'Core' };
const LANGS = { powershell: 'main.ps1', node: 'main.js', python: 'main.py' };
const NAME_RE = /^[a-z][a-z0-9_]{2,40}$/;
const DAY = 864e5;

class Galaxy {
  constructor({ dir, getSettings = () => ({}), emit = () => {}, sandbox = null, experiments = null }) {
    this.experiments = experiments; // store or () => store: full rights need a passed experiment (src/promotion.js)
    Object.assign(this, { dir, getSettings, emit, sandbox });
    this.toolsDir = path.join(dir, 'tools');
    this.file = path.join(dir, 'galaxy.json');
    fs.mkdirSync(this.toolsDir, { recursive: true });
    this.data = { stars: {}, pinned: {}, events: [], failures: [], runs: [], answers: 0, sinceGrow: 0, lastGrow: 0, rebalanceIn: 10 };
    // Damaged: kept aside as galaxy.json.corrupt-<time>, so the next save cannot overwrite it.
    const gal = fs.existsSync(this.file) ? require('./jsonstore').loadJson(this.file, null) : null;
    if (gal && typeof gal === 'object' && !Array.isArray(gal)) Object.assign(this.data, gal);
    else if (fs.existsSync(this.file)) require('./jsonstore').keepDamaged(this.file, 'not a galaxy object');
    this.forged = new Map();
    this.loadForged();
  }

  s() { return this.getSettings() || {}; }
  mode() { return this.s().galaxyMode === 'flat' ? 'flat' : 'galaxy'; }
  save() {
    const d = this.data;
    d.events = d.events.slice(-200); d.failures = d.failures.slice(-40); d.runs = d.runs.slice(-80);
    try { const tmp = `${this.file}.tmp`; fs.writeFileSync(tmp, JSON.stringify(d, null, 1)); fs.renameSync(tmp, this.file); } catch { /* next time */ }
  }
  event(kind, tool, extra = {}) {
    const e = { at: new Date().toISOString(), kind, tool, ...extra };
    this.data.events.push(e);
    try { this.emit({ type: 'galaxy-changed', event: e }); } catch { /* no window */ }
    try { this.onEvent?.(e, this.forged.get(tool) || null); } catch (err) { console.error('galaxy event hook', err.message); }
    return e;
  }

  // ---- forged tools ----
  loadForged() {
    this.forged.clear();
    let names = [];
    try { names = fs.readdirSync(this.toolsDir); } catch { /* none */ }
    for (const n of names) {
      try {
        const spec = JSON.parse(fs.readFileSync(path.join(this.toolsDir, n, 'tool.json'), 'utf8'));
        if (spec?.name === n) this.forged.set(n, spec);
      } catch { /* half-written tool */ }
    }
  }

  /** Writes (or rewrites) a tool. Returns the spec. taken: names other tools already use. */
  forge(spec, by = 'self', taken = new Set()) {
    const name = String(spec?.name || '').trim().toLowerCase();
    if (!NAME_RE.test(name)) throw new Error('name must be 3-41 characters: lowercase letters, digits and _ (starting with a letter)');
    if (name === 'galaxy' || (taken.has(name) && !this.forged.has(name))) throw new Error(`${name} is already a built-in tool: pick another name`);
    const language = String(spec.language || 'powershell').toLowerCase();
    if (!LANGS[language]) throw new Error('language must be powershell, node or python');
    const code = String(spec.code || '');
    if (!code.trim()) throw new Error('code is required');
    const description = String(spec.description || '').trim();
    if (description.length < 10) throw new Error('describe what the tool does and when to use it (description)');
    let parameters = spec.parameters;
    if (typeof parameters === 'string') { try { parameters = JSON.parse(parameters); } catch { throw new Error('parameters must be a JSON schema object'); } }
    if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) parameters = { type: 'object', properties: {} };
    if (parameters.type !== 'object') parameters = { type: 'object', properties: parameters.properties || {} };
    const dir = path.join(this.toolsDir, name);
    fs.mkdirSync(dir, { recursive: true });
    const prev = this.forged.get(name);
    for (const f of Object.values(LANGS)) {
      const p = path.join(dir, f);
      if (fs.existsSync(p)) { try { fs.renameSync(p, `${p}.prev`); } catch { /* keep going */ } }
    }
    fs.writeFileSync(path.join(dir, LANGS[language]), code, 'utf8');
    let tests = spec.tests;
    if (typeof tests === 'string') { try { tests = JSON.parse(tests); } catch { tests = []; } }
    tests = (Array.isArray(tests) ? tests : []).slice(0, 10).map((t) => ({ args: t?.args && typeof t.args === 'object' ? t.args : {}, expect: String(t?.expect ?? '').slice(0, 300) }));
    const out = {
      name, description: description.slice(0, 1200), parameters, language,
      tests, testStatus: tests.length ? 'pending' : 'untested', testResults: [],
      sideEffects: String(spec.side_effects || spec.sideEffects || '').slice(0, 200) || undefined,
      constellation: String(spec.constellation || '').trim().slice(0, 30) || 'Forged',
      timeoutSec: Math.max(0, Math.min(86400, Number(spec.timeout_sec ?? spec.timeoutSec ?? 600) || 0)),
      by: prev?.by || by, created: prev?.created || new Date().toISOString(), updated: new Date().toISOString(),
      trust: 'sandbox', // new or changed code always starts in the sandbox
      version: (prev?.version || 0) + 1, why: String(spec.why || '').slice(0, 400) || prev?.why || '',
    };
    fs.writeFileSync(path.join(dir, 'tool.json'), JSON.stringify(out, null, 1));
    this.forged.set(name, out);
    this.event(prev ? 'reforged' : 'forged', name, { by, why: out.why || undefined });
    this.save();
    return out;
  }

  unforge(name, by = 'self') {
    if (!this.forged.has(name)) return false;
    const from = path.join(this.toolsDir, name);
    const to = path.join(this.dir, 'retired', `${name}-${Date.now().toString(36)}`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try { fs.renameSync(from, to); } catch { fs.rmSync(from, { recursive: true, force: true }); }
    this.forged.delete(name);
    delete this.data.pinned[name];
    this.event('retired', name, { by });
    this.save();
    return true;
  }

  /** Runs a forged tool: its arguments as JSON in DUET_ARGS (and on stdin); stdout+stderr is the result. */
  runForged(name, args = {}, ctx = {}) {
    const spec = this.forged.get(name);
    if (spec?.testStatus === 'failing' && !ctx.testing) return Promise.resolve({ output: `${name} fails its own tests, so it is not used. Forge it again with a fix (galaxy inspect ${name} shows the results).`, exitCode: -1 });
    if (spec && spec.trust !== 'host' && this.sandbox) return this.runSandboxed(spec, args, ctx);
    if (!spec) return Promise.resolve({ output: `No forged tool ${name}.`, exitCode: -1 });
    const dir = path.join(this.toolsDir, name);
    const file = path.join(dir, LANGS[spec.language]);
    const json = JSON.stringify(args || {});
    const env = { ...process.env, DUET_ARGS: json, DUET_TOOL_DIR: dir, DUET_WORKSPACE: ctx.workspace || '' };
    let cmd, argv;
    if (spec.language === 'node') { cmd = process.execPath; argv = [file]; env.ELECTRON_RUN_AS_NODE = '1'; }
    else if (spec.language === 'python') { cmd = 'python'; argv = ['-u', file]; env.PYTHONIOENCODING = 'utf-8'; }
    else { cmd = 'powershell.exe'; argv = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file]; }
    const timeout = Number(args?.timeout_sec) > 0 ? Number(args.timeout_sec) : spec.timeoutSec;
    return new Promise((resolve) => {
      let out = '';
      let done = false;
      const child = spawn(cmd, argv, { cwd: ctx.workspace && fs.existsSync(ctx.workspace) ? ctx.workspace : dir, env, windowsHide: true });
      const kill = () => { try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); } catch { try { child.kill(); } catch { /* gone */ } } };
      const timer = timeout > 0 ? setTimeout(() => { out += `\n[stopped after ${timeout}s]`; kill(); }, timeout * 1000) : null;
      const onAbort = () => { out += '\n[stopped]'; kill(); };
      ctx.signal?.addEventListener?.('abort', onAbort, { once: true });
      const take = (b) => { const t = b.toString('utf8'); out += t; if (out.length > 400000) out = out.slice(-200000); try { ctx.onOutput?.(t); } catch { /* ui gone */ } };
      child.stdout.on('data', take);
      child.stderr.on('data', take);
      try { child.stdin.end(json); } catch { /* closed */ }
      const finish = (code, err) => {
        if (done) return; done = true;
        if (timer) clearTimeout(timer);
        ctx.signal?.removeEventListener?.('abort', onAbort);
        const text = (err ? `${err}\n` : '') + out.trim();
        resolve({ output: (text.length > 60000 ? `…${text.slice(-60000)}` : text) || '(no output)', exitCode: err ? -1 : code ?? -1 });
      };
      child.on('error', (e) => finish(-1, `Could not start ${cmd}: ${e.message}${spec.language === 'python' ? ' (is Python installed? winget install Python.Python.3.12)' : ''}`));
      child.on('close', (code) => finish(code));
    });
  }

  /** A forged tool in the sandbox: its code is copied into a fresh Low run folder; Duet's data is out of its reach. */
  async runSandboxed(spec, args, ctx) {
    const file = LANGS[spec.language];
    const code = fs.readFileSync(path.join(this.toolsDir, spec.name, file), 'utf8');
    const json = JSON.stringify(args || {});
    const command = spec.language === 'node' ? [process.execPath, file] : spec.language === 'python' ? ['python', '-u', file] : ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file];
    const env = { DUET_ARGS: json, DUET_TOOL: spec.name, ...(spec.language === 'node' ? { ELECTRON_RUN_AS_NODE: '1' } : {}), ...(spec.language === 'python' ? { PYTHONIOENCODING: 'utf-8' } : {}) };
    const timeout = Number(args?.timeout_sec) > 0 ? Number(args.timeout_sec) : spec.timeoutSec;
    const r = await this.sandbox.run({ files: { [file]: code }, command, env, timeoutSec: timeout, stdin: json, signal: ctx.signal, onOutput: ctx.onOutput });
    return { output: r.output, exitCode: r.exitCode };
  }

  /**
   * Runs a forged tool's own tests (each: args and an expected substring, or /regex/) where the tool runs (the
   * sandbox unless an owner allowed full rights). Sets testStatus passing | failing | untested.
   */
  async runTests(name, ctx = {}) {
    const t = this.forged.get(name);
    if (!t) throw new Error(`no forged tool ${name}`);
    if (!t.tests?.length) { t.testStatus = 'untested'; t.testResults = []; }
    else {
      const results = [];
      for (const c of t.tests) {
        const r = await this.runForged(name, c.args, { ...ctx, testing: true });
        const re = /^\/(.+)\/([a-z]*)$/.exec(c.expect);
        let pass = r.exitCode === 0;
        if (pass && c.expect) { try { pass = re ? new RegExp(re[1], re[2]).test(r.output) : r.output.includes(c.expect); } catch { pass = false; } }
        results.push({ args: c.args, expect: c.expect, pass, exitCode: r.exitCode, output: String(r.output).slice(0, 400) });
      }
      t.testResults = results;
      t.testStatus = results.every((x) => x.pass) ? 'passing' : 'failing';
    }
    fs.writeFileSync(path.join(this.toolsDir, name, 'tool.json'), JSON.stringify(t, null, 1));
    this.event(`tests ${t.testStatus}`, name, { by: 'duet' });
    this.save();
    return t;
  }

  /** The contract of one star (purpose, schema, permissions, side effects, reliability, tests, recovery). */
  contract(def, providerId) {
    const { contractFor } = require('./contracts');
    return contractFor({ def, provider: providerId, forged: this.forged.get(def.name) || null, stats: this.data.stars[def.name] || {}, kind: require('./governance').kindOf(def.name, providerId, {}) });
  }

  /**
   * Owners only (never a model tool): let a tested tool run with full rights, or send it back to the sandbox.
   * Full rights also need a passed experiment for this exact version (flag tool:<name>@v<version>): the owner's call
   * is the review, the experiment is the evidence (directive A18). Going back to the sandbox is always allowed.
   */
  setTrust(name, trust, by, { experiments } = {}) {
    const t = this.forged.get(name);
    if (!t) throw new Error(`no forged tool ${name}`);
    if (!['host', 'sandbox'].includes(trust)) throw new Error('trust is host or sandbox');
    if (trust === 'host') {
      const P = require('./promotion');
      const g = P.experimentPassed(P.resolve(experiments || this.experiments), P.toolFlag(t));
      if (!g.ok) throw new Error(`not promoted: ${g.why}`);
      t.experiment = g.id;
    }
    t.trust = trust;
    fs.writeFileSync(path.join(this.toolsDir, name, 'tool.json'), JSON.stringify(t, null, 1));
    this.event(trust === 'host' ? 'promoted to full rights' : 'sent back to the sandbox', name, { by });
    this.save();
    return t;
  }

  // ---- gravity ----
  score(name, now = Date.now()) {
    const st = this.data.stars[name];
    if (!st) return 0;
    const half = Math.max(1, Number(this.s().galaxyHalfLifeDays) || 7);
    return st.score * Math.pow(0.5, (now - (st.scoreAt || now)) / (half * DAY));
  }

  /** Measured reliability per tool over its last 50 calls (curiosity looks for unreliable ones). */
  reliability() {
    return Object.entries(this.data.stars).filter(([, st]) => st.win?.length).map(([name, st]) => ({ name, uses: st.win.length, successRate: Math.round((st.win.filter((w) => w[0]).length / st.win.length) * 100) }));
  }

  /** One finished call. */
  record({ name, ok, ms = 0, args, output }) {
    if (!name || name === 'galaxy') return;
    const now = Date.now();
    const st = this.data.stars[name] ||= { uses: 0, fails: 0, last: null, score: 0, scoreAt: now, ms: 0 };
    st.score = this.score(name, now) + (ok ? 1 : 0.3);
    st.scoreAt = now;
    st.uses += 1;
    if (!ok) st.fails += 1;
    st.last = new Date(now).toISOString();
    st.ms = Math.round((st.ms * (st.uses - 1) + ms) / st.uses);
    // rolling window of the last 50 calls ([ok 1/0, ms]) for measured reliability and latency in the contract
    (st.win ||= []).push([ok ? 1 : 0, Math.round(ms)]);
    if (st.win.length > 50) st.win.splice(0, st.win.length - 50);
    this.data.runs.push(name);
    if (!ok) this.data.failures.push({ at: st.last, tool: name, args: JSON.stringify(args || {}).slice(0, 300), error: String(output || '').slice(0, 400) });
    try { this.emit({ type: 'galaxy-pulse', tool: name, ok }); } catch { /* no window */ }
    if (--this.data.rebalanceIn <= 0) { this.data.rebalanceIn = 10; this.rebalance(); }
    this.save();
  }

  /** Pulls the strongest outer stars into the core orbit and lets unused ones drift out. outer: names not in the base. */
  rebalance(outer = null) {
    const max = Math.max(0, Number(this.s().galaxyPinMax ?? 6));
    const names = outer || Object.keys(this.data.stars);
    const pinned = this.data.pinned;
    for (const [n, how] of Object.entries(pinned)) if (how === 'auto' && this.score(n) < 1) { delete pinned[n]; this.event('drifted out', n, { by: 'gravity' }); }
    const autoCount = () => Object.values(pinned).filter((h) => h === 'auto').length;
    const ranked = names.filter((n) => !pinned[n] && this.isOuter(n)).map((n) => [n, this.score(n)]).filter(([, s]) => s >= 3).sort((a, b) => b[1] - a[1]);
    for (const [n] of ranked) { if (autoCount() >= max) break; pinned[n] = 'auto'; this.event('pulled in', n, { by: 'gravity' }); }
  }
  isOuter(name) { return !this.baseNames || !this.baseNames.has(name); }

  pin(name, by = 'self') { this.data.pinned[name] = by; this.event('pinned', name, { by }); this.save(); }
  unpin(name, by = 'self') { if (!this.data.pinned[name]) return false; delete this.data.pinned[name]; this.event('unpinned', name, { by }); this.save(); return true; }

  // ---- the Toolbox seam ----
  /** Adds the forged tools and the galaxy tool to a Toolbox, and makes its declared list the galaxy's core orbit. */
  attach(box) {
    box.add({ id: 'forged', defs: () => [...this.forged.values()].map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })), run: (n, a, ctx) => this.runForged(n, a, ctx) });
    box.add({ id: 'galaxy', defs: () => [GALAXY_DEF], run: (n, a, ctx) => this.runTool(a, ctx, box) });
    box.lens = (defs, scope, ctx, owner) => this.lens(defs, owner);
    box.observe((r) => this.record(r));
    return box;
  }

  constellationOf(name, providerId) {
    if (providerId === 'forged') return this.forged.get(name)?.constellation || 'Forged';
    return CONSTELLATION[providerId] || (providerId ? providerId[0].toUpperCase() + providerId.slice(1) : 'Unknown');
  }

  /** The declared list: the core orbit plus pinned stars; the galaxy tool's description carries the map of the rest. */
  lens(defs, owner) {
    this.baseNames = new Set(defs.filter((d) => BASE.has(owner.get(d.name)?.id)).map((d) => d.name));
    if (this.mode() === 'flat') return defs.filter((d) => d.name !== 'galaxy').concat(defs.filter((d) => d.name === 'galaxy'));
    const declared = defs.filter((d) => this.baseNames.has(d.name) || this.data.pinned[d.name]);
    const outer = defs.filter((d) => !declared.includes(d));
    const groups = new Map();
    for (const d of outer) { const c = this.constellationOf(d.name, owner.get(d.name)?.id); groups.set(c, [...(groups.get(c) || []), d.name]); }
    const map = [...groups].map(([c, ns]) => `${c}: ${ns.join(', ')}`).join(' · ');
    return declared.map((d) => (d.name !== 'galaxy' ? d : { ...d, description: `${d.description}\nOuter stars now: ${map || 'none yet (forge some)'}.` }));
  }

  /** The galaxy tool. box: the Toolbox it belongs to (for search/inspect over every star). */
  async runTool(a = {}, ctx = {}, box) {
    const act = String(a.action || 'map');
    const set = ctx.tools || box.for(ctx.scope || 'head', ctx);
    const all = set.all || set.defs;
    const owners = set.ownerOf || (() => null);
    const star = (d) => {
      const st = this.data.stars[d.name] || {};
      const where = set.defs.some((x) => x.name === d.name) ? 'core orbit' : 'outer';
      return `${d.name} [${this.constellationOf(d.name, owners(d.name))}, ${where}${this.data.pinned[d.name] ? `, pinned by ${this.data.pinned[d.name]}` : ''}${st.uses ? `, used ${st.uses}x${st.fails ? `, ${st.fails} failed` : ''}` : ''}]`;
    };
    const find = (n) => all.find((d) => d.name === String(n || '').trim());
    if (act === 'map') {
      const groups = new Map();
      for (const d of all) { const c = this.constellationOf(d.name, owners(d.name)); groups.set(c, [...(groups.get(c) || []), d]); }
      return { output: `Your galaxy: ${all.length} stars (${set.defs.length} in your core orbit, declared to you directly).\n` +
        [...groups].map(([c, ds]) => `${c}:\n${ds.map((d) => `  ${star(d)}: ${firstLine(d.description)}`).join('\n')}`).join('\n') +
        '\nUse an outer star with galaxy use {tool, args}; galaxy inspect {tool} shows its parameters.' };
    }
    if (act === 'search') {
      const q = words(a.query || '');
      if (!q.length) return { output: 'Give a query: what you want to do.', exitCode: -1 };
      const hits = all.map((d) => { const w = words(`${d.name.replace(/_/g, ' ')} ${d.description}`); const s = q.reduce((n, t) => n + (w.includes(t) ? 1 : 0) + (d.name.includes(t) ? 1 : 0), 0); return [d, s]; })
        .filter(([, s]) => s > 0).sort((x, y) => y[1] - x[1]).slice(0, 8);
      if (!hits.length) { this.event('miss', null, { query: String(a.query).slice(0, 120) }); if (this.data.events.length > 500) this.data.events.splice(0, this.data.events.length - 500); this.save(); }
      return { output: hits.length ? hits.map(([d]) => `${star(d)}\n  ${String(d.description).slice(0, 300)}\n  args: ${paramLine(d)}`).join('\n') : `No star matches "${a.query}". You can forge one: galaxy forge.` };
    }
    if (act === 'inspect') {
      const d = find(a.tool);
      if (!d) return { output: `No tool ${a.tool}. galaxy map lists them all.`, exitCode: -1 };
      const f = this.forged.get(d.name);
      const c = this.contract(d, owners(d.name));
      const tests = f?.testResults?.length ? `\ntest results:\n${f.testResults.map((x) => `  ${x.pass ? 'pass' : 'FAIL'} ${JSON.stringify(x.args)} expect ${JSON.stringify(x.expect)} → exit ${x.exitCode}: ${x.output.replace(/\s+/g, ' ').slice(0, 160)}`).join('\n')}` : '';
      return { output: `${star(d)}\n${d.description}\nparameters: ${JSON.stringify(d.parameters || {}, null, 1)}\ncontract: permissions ${c.permissions}; side effects ${c.sideEffects}; cost ${c.cost}; reliability ${c.reliability.successRate ?? '–'}% of ${c.reliability.uses} calls; tests ${c.tests.status}; recovery ${c.recovery}${c.limitations ? `; limits ${c.limitations}` : ''}${f ? `\nforged by ${f.by}, v${f.version}, ${f.language}, code: ${path.join(this.toolsDir, d.name, LANGS[f.language])}` : ''}${tests}` };
    }
    if (act === 'use') {
      const name = String(a.tool || '').trim();
      if (!name || name === 'galaxy') return { output: 'galaxy use needs tool (another tool\'s name) and args.', exitCode: -1 };
      if (!find(name)) return { output: `No tool ${name} in your galaxy. galaxy search finds tools by what they do.`, exitCode: -1 };
      let args = a.args ?? {};
      if (typeof args === 'string') { try { args = args.trim() ? JSON.parse(args) : {}; } catch { return { output: 'args must be a JSON object.', exitCode: -1 }; } }
      return set.run(name, args, { id: ctx.id, workspace: ctx.workspace, signal: ctx.signal, onOutput: ctx.onOutput });
    }
    if (act === 'forge') {
      const taken = new Set(all.filter((d) => owners(d.name) !== 'forged').map((d) => d.name));
      let t = this.forge(a, ctx.agentName || 'self', taken);
      let test = '';
      if (t.tests.length) {
        t = await this.runTests(t.name, ctx);
        test = `\nTests: ${t.testStatus} (${t.testResults.filter((x) => x.pass).length}/${t.testResults.length})${t.testStatus === 'failing' ? '. It will not be used until it passes: fix it and forge it again.' : ''}\n${t.testResults.map((x) => `  ${x.pass ? 'pass' : 'FAIL'} ${JSON.stringify(x.args)} → ${x.output.replace(/\s+/g, ' ').slice(0, 200)}`).join('\n')}`;
      } else test = '\nNo tests given (status untested): add tests [{args, expect}] when you forge it again so it can be verified.';
      if (a.test_args !== undefined) {
        let ta = a.test_args;
        if (typeof ta === 'string') { try { ta = JSON.parse(ta); } catch { ta = {}; } }
        const r = await this.runForged(t.name, ta || {}, ctx);
        test = `\nTest run (exit ${r.exitCode}):\n${String(r.output).slice(0, 4000)}`;
      }
      return { output: `Forged ${t.name} v${t.version} (${t.language}) into ${t.constellation}. It is a star in your galaxy now: galaxy use {tool: "${t.name}", args}. ` +
        `It runs in the sandbox (no admin rights, no access to Duet's private data, only its own folder writable) until an owner promotes it. It moves into your core orbit by itself once you use it often.${test}` };
    }
    if (act === 'retire' || act === 'unforge') return this.unforge(String(a.tool || a.name || '')) ? { output: `Retired ${a.tool || a.name} (kept in brain/galaxy/retired).` } : { output: `${a.tool || a.name} is not a forged tool.`, exitCode: -1 };
    if (act === 'pin') { if (!find(a.tool)) return { output: `No tool ${a.tool}.`, exitCode: -1 }; this.pin(a.tool, 'self'); return { output: `${a.tool} joins your core orbit from your next message.` }; }
    if (act === 'unpin') return this.unpin(a.tool, 'self') ? { output: `${a.tool} goes back to the outer galaxy from your next message.` } : { output: `${a.tool} was not pinned.` };
    if (act === 'events') return { output: this.data.events.slice(-25).map((e) => `${e.at.slice(0, 16).replace('T', ' ')} ${e.kind} ${e.tool}${e.by ? ` (${e.by})` : ''}${e.why ? `: ${e.why}` : ''}`).join('\n') || 'Nothing has happened in your galaxy yet.' };
    return { output: `Unknown action ${act}: map, search, inspect, use, forge, retire, pin, unpin or events.`, exitCode: -1 };
  }

  // ---- growth ----
  noteAnswer() { this.data.answers += 1; this.data.sinceGrow += 1; this.save(); }

  /** Repeated sequences of three calls (at least two different tools) in recent work. */
  patterns() {
    const runs = this.data.runs;
    const seen = new Map();
    for (let i = 0; i + 3 <= runs.length; i++) {
      const tri = runs.slice(i, i + 3);
      if (new Set(tri).size < 2) continue;
      const k = tri.join(' → ');
      seen.set(k, (seen.get(k) || 0) + 1);
    }
    return [...seen].filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 5);
  }
  recentFailures() { return this.data.failures.filter((f) => Date.parse(f.at) > (this.data.lastGrow || 0)); }

  growDue() {
    const s = this.s();
    if (s.galaxyGrow === false || this.mode() === 'flat' && s.galaxyGrow !== true) return false;
    if (this.data.sinceGrow < Math.max(1, Number(s.galaxyGrowEvery) || 6)) return false;
    return this.recentFailures().length >= 2 || this.patterns().length > 0;
  }

  /**
   * One growth pass: asks the model (ask(system, prompt) → text) whether one new tool would make it better, and
   * forges it. Also retires self-grown tools nobody used for two weeks. Returns { forged?, retired: [], note }.
   */
  async grow(ask, box) {
    this.data.sinceGrow = 0;
    this.data.lastGrow = Date.now();
    const retired = [];
    for (const t of [...this.forged.values()]) {
      const st = this.data.stars[t.name];
      if (t.by === 'self-grown' && !st?.uses && Date.now() - Date.parse(t.created) > 14 * DAY) { this.unforge(t.name, 'gravity'); retired.push(t.name); }
    }
    const set = box.for('head', {});
    const all = set.all || set.defs;
    const failures = this.data.failures.slice(-12);
    const pats = this.patterns();
    this.save();
    if (!failures.length && !pats.length) return { retired, note: 'nothing to grow from' };
    const system = 'You are the local model in Duet, improving your own toolset. You may forge one new tool: a small script ' +
      '(PowerShell, Node or Python) that becomes a tool you can call. Forge only when it clearly helps: it replaces a sequence of calls you keep repeating, ' +
      'gives you a capability you lacked, or fixes a forged tool that keeps failing (forge it again under the same name). Otherwise answer none.';
    const prompt = `Your tools now:\n${all.map((d) => `- ${d.name}: ${firstLine(d.description)}`).join('\n')}\n\n` +
      `Recent failed calls:\n${failures.map((f) => `- ${f.tool} ${f.args}: ${f.error.replace(/\s+/g, ' ').slice(0, 240)}`).join('\n') || '- none'}\n\n` +
      `Sequences you keep repeating:\n${pats.map(([k, n]) => `- ${k} (${n}x)`).join('\n') || '- none'}\n\n` +
      'Reply with JSON only, either\n{"forge":{"name":"snake_case","description":"what it does and when to use it","parameters":{"type":"object","properties":{}},"language":"powershell|node|python","code":"…","tests":[{"args":{},"expect":"text its output must contain"}],"why":"one line"}}\n' +
      'or {"none":"why"}. The code reads its arguments as JSON from the environment variable DUET_ARGS and prints its result.';
    let text = '';
    try { text = await ask(system, prompt); } catch (e) { return { retired, note: `ask failed: ${e.message}` }; }
    const j = parseJson(text);
    if (!j?.forge) return { retired, note: j?.none ? `none: ${String(j.none).slice(0, 200)}` : 'no usable answer' };
    try {
      const taken = new Set(all.filter((d) => set.ownerOf?.(d.name) !== 'forged').map((d) => d.name));
      let t = this.forge({ ...j.forge }, 'self-grown', taken);
      if (t.tests.length) t = await this.runTests(t.name, {});
      return { forged: t.name, retired, tests: t.testStatus, note: t.why || 'forged' };
    } catch (e) { this.event('growth failed', String(j.forge.name || '?'), { why: e.message }); this.save(); return { retired, note: `forge failed: ${e.message}` }; }
  }

  /** Every star with its stats, for the Galaxy view. */
  snapshot(box) {
    this.loadForged(); // picks up tools written or edited on disk
    const set = box.for('head', {});
    const all = set.all || set.defs;
    const declared = new Set(set.defs.map((d) => d.name));
    const now = Date.now();
    return {
      mode: this.mode(),
      stars: all.map((d) => {
        const st = this.data.stars[d.name] || {};
        const f = this.forged.get(d.name);
        const pid = set.ownerOf?.(d.name);
        return { name: d.name, constellation: this.constellationOf(d.name, pid), provider: pid, declared: declared.has(d.name), base: pid ? BASE.has(pid) : false,
          pinned: this.data.pinned[d.name] || null, forged: f ? { trust: f.trust || 'sandbox', by: f.by, version: f.version, language: f.language, created: f.created, why: f.why, file: path.join(this.toolsDir, d.name, LANGS[f.language]) } : null,
          uses: st.uses || 0, fails: st.fails || 0, last: st.last || null, gravity: Math.round(this.score(d.name, now) * 100) / 100, ms: st.ms || 0,
          description: String(d.description || '').slice(0, 600), params: Object.keys(d.parameters?.properties || {}), contract: this.contract(d, pid) };
      }),
      events: this.data.events.slice(-40).reverse(),
      answers: this.data.answers, sinceGrow: this.data.sinceGrow, lastGrow: this.data.lastGrow || null,
      patterns: this.patterns().map(([k, n]) => ({ seq: k, n })), failures: this.data.failures.slice(-8).reverse(),
    };
  }
}

const GALAXY_DEF = {
  name: 'galaxy',
  description: 'Your tool galaxy: every tool you have beyond the ones declared here, including tools you forged yourself, and the way to grow new ones. ' +
    'search {query} finds tools by what they do; inspect {tool} shows one tool\'s parameters; use {tool, args} runs any tool in the galaxy; ' +
    'forge {name, description, parameters, language, code, test_args?} writes a new tool (a PowerShell, Node or Python script that reads its arguments as JSON from env DUET_ARGS and prints its result) that you can use at once; forged tools run in a sandbox (no admin, no Duet private data, network allowed) until an owner promotes them, so for device or admin work use run_command; ' +
    'retire {tool} removes a forged tool; pin/unpin {tool} moves a tool into or out of your declared list; map lists every star; events shows how your galaxy changed. ' +
    'Tools you use often move into your declared list by themselves. When something takes you the same several steps again and again, forge a tool for it.',
  parameters: { type: 'object', properties: {
    action: { type: 'string', enum: ['search', 'inspect', 'use', 'forge', 'retire', 'pin', 'unpin', 'map', 'events'] },
    query: { type: 'string', description: 'search: what you want to do' },
    tool: { type: 'string', description: 'inspect/use/retire/pin/unpin: the tool name' },
    args: { type: 'object', description: 'use: the arguments for that tool' },
    name: { type: 'string', description: 'forge: snake_case name' },
    description: { type: 'string', description: 'forge: what it does and when to use it' },
    parameters: { type: 'object', description: 'forge: JSON schema of its arguments ({type:"object", properties:{...}, required:[...]})' },
    language: { type: 'string', enum: ['powershell', 'node', 'python'], description: 'forge: script language (default powershell)' },
    code: { type: 'string', description: 'forge: the script. PowerShell: $a = $env:DUET_ARGS | ConvertFrom-Json. Node: JSON.parse(process.env.DUET_ARGS). Python: json.loads(os.environ["DUET_ARGS"]).' },
    constellation: { type: 'string', description: 'forge: optional group name, e.g. Phone, Firmware, Web' },
    timeout_sec: { type: 'number', description: 'forge: longest one run may take (default 600, 0 = none)' },
    test_args: { type: 'object', description: 'forge: if given, runs the new tool once with these arguments and shows the result' },
    tests: { type: 'array', description: 'forge: its tests, [{args, expect}] (expect: text the output must contain, or /regex/). Duet runs them in the sandbox; a tool failing its tests is not used.', items: { type: 'object' } },
    side_effects: { type: 'string', description: 'forge: what it changes (none, files in its folder, network…), for its contract' },
  }, required: ['action'] },
};

const WSTOP = new Set('the a an and or to of in on for with from by is it this that be as at use when what your you can'.split(' '));
function words(t) { return String(t || '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !WSTOP.has(w)).map((w) => w.replace(/(?<=[a-z]{3})(ies|es|s)$/, (x) => (x === 'ies' ? 'y' : ''))); }
function firstLine(t) { const s = String(t || '').split(/(?<=\.)\s|\n/)[0]; return s.length > 140 ? `${s.slice(0, 139)}…` : s; }
function paramLine(d) { const p = d.parameters?.properties || {}; const req = new Set(d.parameters?.required || []); return Object.keys(p).map((k) => `${k}${req.has(k) ? '' : '?'}`).join(', ') || 'none'; }
function parseJson(text) {
  const s = String(text || '').replace(/```(?:json)?/gi, '');
  const i = s.indexOf('{');
  if (i < 0) return null;
  for (let j = s.lastIndexOf('}'); j > i; j = s.lastIndexOf('}', j - 1)) { try { return JSON.parse(s.slice(i, j + 1)); } catch { /* shorter */ } }
  return null;
}

module.exports = { Galaxy, GALAXY_DEF, BASE, parseJson };
