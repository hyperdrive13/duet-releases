'use strict';
/**
 * The living blueprint (directive section 13): an incrementally indexed map of Duet's own source.
 *
 *   const bp = new Blueprint({ root, cacheFile });
 *   bp.index()                 → { files, parsed }   only new or changed files are parsed (size + mtime)
 *   bp.file('src/x.js')        → { lines, exports, classes, functions, requires, ipc, settings }
 *   bp.impact(['src/x.js'])    → { changed, dependents, tests, ipc }   who is affected and which tests cover it
 *   bp.impactText(files) · bp.search(q) · bp.summary() · bp.provider()  (the model's "blueprint" tool)
 *
 * Paths are relative to root with forward slashes. Parsing is by pattern (fast, no dependencies): good for
 * the questions it answers (what depends on what, what tests cover it), not a full JavaScript parser.
 */
const fs = require('fs');
const path = require('path');

const DIRS = ['src', 'test'];
const SKIP = /[\\/](node_modules|\.git|dist|stage)([\\/]|$)/;

class Blueprint {
  constructor({ root, cacheFile }) {
    this.root = root; this.cacheFile = cacheFile;
    this.files = {};
    try { this.files = JSON.parse(fs.readFileSync(cacheFile, 'utf8')).files || {}; } catch { /* first index */ }
  }
  rel(p) { return path.relative(this.root, p).split(path.sep).join('/'); }

  walk() {
    const out = [];
    const go = (d) => {
      let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of es) {
        const p = path.join(d, e.name);
        if (SKIP.test(p)) continue;
        if (e.isDirectory()) go(p); else if (/\.(js|cjs|mjs)$/.test(e.name)) out.push(p);
      }
    };
    for (const d of DIRS) go(path.join(this.root, d));
    return out;
  }

  parse(abs, text) {
    const rel = this.rel(abs);
    const uniq = (a) => [...new Set(a)].slice(0, 400);
    const requires = [];
    for (const m of text.matchAll(/require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
      let r = path.resolve(path.dirname(abs), m[1]);
      if (!/\.(js|cjs|mjs|json)$/.test(r)) r += fs.existsSync(`${r}.js`) ? '.js' : fs.existsSync(path.join(r, 'index.js')) ? '/index.js' : '.js';
      requires.push(this.rel(r));
    }
    // tests load modules as require(S + 'name.js') with S pointing at src/
    for (const m of text.matchAll(/require\(\s*[A-Za-z_$][\w$]*\s*\+\s*['"]([\w./-]+\.js)['"]\s*\)/g)) requires.push(`src/${m[1]}`);
    const exportsBlock = /module\.exports\s*=\s*\{([^}]*)\}/.exec(text);
    const exports = exportsBlock ? exportsBlock[1].split(',').map((s) => s.split(':')[0].trim()).filter((s) => /^[A-Za-z_$][\w$]*$/.test(s)) : [];
    for (const m of text.matchAll(/(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) exports.push(m[1]);
    return {
      rel, lines: text.split('\n').length,
      exports: uniq(exports),
      classes: uniq([...text.matchAll(/^\s*class\s+([A-Za-z_$][\w$]*)/gm)].map((m) => m[1])),
      functions: uniq([
        ...[...text.matchAll(/^\s*(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/gm)].map((m) => m[1]),
        ...[...text.matchAll(/^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/gm)].map((m) => m[1]),
        ...[...text.matchAll(/^ {2}(?:async\s+)?(?:static\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm)].map((m) => m[1]).filter((n) => !['if', 'for', 'while', 'switch', 'catch', 'function', 'return'].includes(n)),
      ]),
      requires: uniq(requires),
      ipc: uniq([...text.matchAll(/ipc(?:Main|Renderer)\.(?:handle|on|invoke|send|once)\(\s*['"]([\w:.-]+)['"]/g)].map((m) => m[1])),
      settings: uniq([...text.matchAll(/\b(?:settings|s|st|cfg|s\(\)|getSettings\(\))\??\.([a-z]+[A-Z]\w*)/g)].map((m) => m[1])),
    };
  }

  /** Re-parses only files that are new or changed since the last index; drops deleted ones. */
  index() {
    if (!this.root) return { files: 0, parsed: 0 };
    const seen = new Set();
    let parsed = 0;
    for (const abs of this.walk()) {
      const rel = this.rel(abs);
      seen.add(rel);
      let st; try { st = fs.statSync(abs); } catch { continue; }
      const old = this.files[rel];
      if (old && old.size === st.size && old.mtime === st.mtimeMs) continue;
      try { this.files[rel] = { ...this.parse(abs, fs.readFileSync(abs, 'utf8')), size: st.size, mtime: st.mtimeMs }; parsed++; } catch { /* unreadable */ }
    }
    for (const rel of Object.keys(this.files)) if (!seen.has(rel)) delete this.files[rel];
    if (this.cacheFile) { try { fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true }); fs.writeFileSync(this.cacheFile, JSON.stringify({ at: new Date().toISOString(), files: this.files })); } catch { /* cache only */ } }
    this.reverse = null;
    return { files: Object.keys(this.files).length, parsed };
  }

  file(rel) { return this.files[String(rel).replace(/\\/g, '/')] || null; }

  /** Everything that depends on the changed files (transitively), and the tests that reach any of them. */
  impact(changed) {
    if (!this.reverse) {
      this.reverse = {};
      for (const [f, info] of Object.entries(this.files)) for (const r of info.requires) (this.reverse[r] ||= []).push(f);
    }
    const start = changed.map((c) => String(c).replace(/\\/g, '/'));
    const seen = new Set(start), queue = [...start];
    while (queue.length) for (const d of this.reverse[queue.shift()] || []) if (!seen.has(d)) { seen.add(d); queue.push(d); }
    const all = [...seen];
    return {
      changed: start,
      dependents: all.filter((f) => !start.includes(f) && f.startsWith('src/')).sort(),
      tests: all.filter((f) => f.startsWith('test/')).sort(),
      ipc: [...new Set(start.flatMap((f) => this.file(f)?.ipc || []))],
    };
  }
  impactText(changed) {
    const i = this.impact(changed);
    return `Changed: ${i.changed.join(', ')}\nAffects: ${i.dependents.join(', ') || 'nothing else'}\nCovered by tests: ${i.tests.join(', ') || 'none (consider adding one)'}${i.ipc.length ? `\nIPC channels: ${i.ipc.join(', ')}` : ''}`;
  }

  search(q, k = 20) {
    const s = String(q || '').toLowerCase();
    if (!s) return [];
    const out = [];
    for (const [file, f] of Object.entries(this.files)) {
      for (const kind of ['exports', 'classes', 'functions', 'ipc', 'settings']) for (const n of f[kind]) if (n.toLowerCase().includes(s)) out.push({ file, kind, name: n });
      if (file.toLowerCase().includes(s)) out.push({ file, kind: 'file', name: file });
    }
    return out.slice(0, k);
  }

  summary() {
    return Object.entries(this.files).sort(([a], [b]) => a.localeCompare(b))
      .map(([f, i]) => `${f}: ${i.lines} lines, ${i.functions.length} functions${i.classes.length ? `, classes ${i.classes.join(' ')}` : ''}, requires ${i.requires.length}${i.ipc.length ? `, ${i.ipc.length} IPC` : ''}`).join('\n');
  }

  provider() {
    const self = this;
    const def = {
      name: 'blueprint',
      description: "Duet's own architecture, indexed from its source. Consult it before changing Duet: impact (files) lists what depends on them and which tests cover them; file shows a module's exports, classes, functions, dependencies, IPC and settings; search finds a symbol; map lists every module.",
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['impact', 'file', 'search', 'map'] },
        files: { type: 'array', items: { type: 'string' }, description: 'impact: paths like src/brain.js' },
        file: { type: 'string' }, query: { type: 'string' },
      }, required: ['action'] },
    };
    return {
      id: 'blueprint',
      defs: () => (self.root ? [def] : []),
      run(name, a) {
        self.index();
        if (a.action === 'impact') return { output: self.impactText([].concat(a.files || a.file || [])) };
        if (a.action === 'file') { const f = self.file(a.file); return f ? { output: `${f.rel}: ${f.lines} lines\nexports: ${f.exports.join(', ')}\nclasses: ${f.classes.join(', ')}\nfunctions: ${f.functions.join(', ')}\nrequires: ${f.requires.join(', ')}\nIPC: ${f.ipc.join(', ')}\nsettings: ${f.settings.join(', ')}` } : { output: `No file ${a.file} in the blueprint.`, exitCode: -1 }; }
        if (a.action === 'search') return { output: self.search(a.query).map((h) => `${h.file} ${h.kind} ${h.name}`).join('\n') || 'Nothing found.' };
        return { output: self.summary() };
      },
    };
  }
}

module.exports = { Blueprint };
