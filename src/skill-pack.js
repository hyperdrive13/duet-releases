'use strict';
/**
 * Skills that ship with Duet's source (app/skills/<name>/): the Taste-based design skill and the defensive security
 * skill. They are copied into brain/skills at start-up so every model sees them, but unlike the skills Duet's own code
 * writes (updating-duet, building-anything, evolving-yourself) they are NOT trusted automatically: an owner approves
 * them in the skill registry like any imported skill. When a Duet update changes one, the copy is refreshed and the
 * registry marks it "changed" until it is reviewed again.
 *
 *   installPacked(brainDir, { from }) → [{ name, action: 'installed' | 'updated' | 'same' | 'kept' }]
 * A brain copy that differs from both the old and the new packaged text was edited locally: it is kept (and reported),
 * never overwritten.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PACKED = path.join(__dirname, '..', 'skills');

/** Relative path → file contents (Buffer). Works inside app.asar (plain reads only). */
function readTree(dir) {
  const out = new Map();
  const go = (d, rel) => {
    for (const name of fs.readdirSync(d).sort()) {
      const p = path.join(d, name);
      const r = rel ? `${rel}/${name}` : name;
      if (fs.statSync(p).isDirectory()) go(p, r); else out.set(r, fs.readFileSync(p));
    }
  };
  if (fs.existsSync(dir)) go(dir, '');
  return out;
}
const digest = (tree) => { const h = crypto.createHash('sha256'); for (const [k, v] of [...tree].sort(([a], [b]) => a.localeCompare(b))) { h.update(`${k}\0`); h.update(v); } return h.digest('hex'); };

function installPacked(brainDir, { from = PACKED } = {}) {
  const results = [];
  let names = [];
  try { names = fs.readdirSync(from).filter((n) => fs.existsSync(path.join(from, n, 'SKILL.md'))); } catch { return results; }
  const stateFile = path.join(brainDir, 'skills', '.packed.json');
  let state = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first time */ }
  for (const name of names) {
    const src = readTree(path.join(from, name));
    const want = digest(src);
    const dest = path.join(brainDir, 'skills', name);
    const have = fs.existsSync(dest) ? digest(readTree(dest)) : null;
    let action;
    if (have === want) action = 'same';
    else if (have && state[name] && have !== state[name]) action = 'kept'; // edited in the brain since we installed it
    else {
      fs.rmSync(dest, { recursive: true, force: true });
      for (const [rel, buf] of src) { const f = path.join(dest, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, buf); }
      action = have ? 'updated' : 'installed';
    }
    if (action !== 'kept') state[name] = want;
    results.push({ name, action });
  }
  try { fs.mkdirSync(path.dirname(stateFile), { recursive: true }); fs.writeFileSync(stateFile, JSON.stringify(state, null, 1)); } catch { /* next start */ }
  return results;
}

module.exports = { installPacked, PACKED };
