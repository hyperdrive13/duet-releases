/* Skills (HOW), recipes (WHAT) and routines (WHEN: schedules that run a recipe).
   A skill is text only: a SKILL.md with front matter (name, description, requires) plus plain-text notes.
   Skills are capability-gated: one that needs gear (tools) an agent does not have stays dormant.
   The market reads any registry in the starnet-skill-registry/v1 format; every file is checked against
   its published sha256 and only text files are accepted. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { ROOT, DATA, store, audit } from './core.js';

const BUILTIN = path.join(ROOT, 'skills');
const INSTALLED = path.join(DATA, 'skills');
fs.mkdirSync(INSTALLED, { recursive: true });

// station gear → the tools it grants (the same vocabulary market skills use in "requires")
export const GEAR = {
  dish: ['web_search', 'fetch_url', 'research'],
  cabinet: ['read_file', 'write_file', 'edit_file', 'list_dir', 'search_files'],
  workbench: ['run_command'],
  orchestrator: ['spawn_agent'],
  memory: ['search_memory', 'save_memory']
};
// approved: the fingerprint of every skill the owner said yes to. One that is not in it, or not the same any more, is off
const state = store('skills.json', { disabled: [], approved: null, registries: ['https://starnetos.com/.well-known/starnet-skills.json'] });
export const recipes = store('recipes.json', { items: [] });

const TEXT_EXT = /\.(md|txt|markdown)$|(^|\/)(LICENSE|NOTICE|README)(\.\w+)?$/i;
const DANGER = /(rm\s+-rf\s+\/|format\s+c:|curl[^\n]*\|\s*(ba)?sh|iex\s*\(|invoke-expression|disable[^\n]{0,30}(defender|antivirus|firewall)|exfiltrat|send[^\n]{0,40}(password|api[_ -]?key|token)s?\s+to)/i;
const slugOf = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

function frontMatter(text) {
  const m = /^---\s*\n([\s\S]*?)\n---\s*\n?/.exec(text);
  const meta = {};
  if (m) for (const line of m[1].split('\n')) {
    const kv = /^([\w-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    let v = kv[2].trim().replace(/^["']|["']$/g, '');
    if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    meta[kv[1]] = v;
  }
  return { meta, body: m ? text.slice(m[0].length) : text };
}

/* Every file of a skill, the marks (.mine, .used) aside: the other files are read by the models, too. */
const seen = new Map();      // file -> { mark, sha }: the library is listed often
const sum = (b) => createHash('sha256').update(b).digest('hex');
function print(dir, files) {
  return sum(files.filter((f) => !f.startsWith('.')).sort().map((f) => {
    const p = path.join(dir, f), st = fs.statSync(p), mark = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
    if (seen.get(p)?.mark !== mark) seen.set(p, { mark, sha: sum(fs.readFileSync(p)) });
    return `${f}:${seen.get(p).sha}`;
  }).join('\n'));
}
const same = (s) => { try { return !s.mark || print(s.dir, s.files) === s.mark; } catch { return false; } };
function readSkill(dir, source) {
  const file = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const { meta, body } = frontMatter(text);
  const slug = path.basename(dir);
  let requires = Array.isArray(meta.requires) ? meta.requires : meta.requires ? [meta.requires] : [];
  const reqFile = path.join(dir, '.requires');
  if (!requires.length && fs.existsSync(reqFile)) requires = fs.readFileSync(reqFile, 'utf8').split(',').map((x) => x.trim()).filter(Boolean);
  const files = [];
  const walk = (d, rel = '') => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(path.join(d, e.name), rel + e.name + '/'); else files.push(rel + e.name); } };
  walk(dir);
  const mark = source === 'builtin' ? '' : print(dir, files), known = source === 'builtin' || state.value.approved?.[slug] === mark;
  const prov = fs.existsSync(path.join(dir, 'SOURCE.txt')) ? fs.readFileSync(path.join(dir, 'SOURCE.txt'), 'utf8').split('\n')[0] : '';
  const pm = /^(.*) (\S+) · (.*) · (.*)$/.exec(prov) || [];
  // whose text it is, shown before the owner says yes: only what was written here or brought in from this PC counts as the owner's own
  const from = source !== 'installed' || / local · /.test(prov) ? '' : /^\s*> (?:Imported|Adapted) from ([\w.-]+\/[\w.-]+)/.exec(body)?.[1] || String(meta.category || meta.author || 'other people');
  return { slug, from, name: meta.name && meta.name !== slug ? meta.name : source === 'imported' ? slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()) : pm[1] || meta.name || slug, description: meta.description || '', category: meta.category || '', requires, author: meta.author || (source === 'imported' ? 'this PC' : pm[3]) || (source === 'builtin' ? 'Duet' : source === 'mine' ? 'you' : ''), license: meta.license || pm[4] || '', version: meta.version || (source === 'imported' ? '' : pm[2]) || '', source, files: files.filter((f) => !f.startsWith('.')), enabled: known && !state.value.disabled.includes(slug), ...(known ? {} : { news: state.value.approved?.[slug] ? 'changed since your yes' : 'waits for your yes' }), mark, dir };
}

const sourceOf = (dir) => fs.existsSync(path.join(dir, '.mine')) ? 'mine' : fs.existsSync(path.join(dir, '.imported')) ? 'imported' : 'installed';
/* One skill as listSkills has it, without reading the thousands of others (170 ms of a busy server). An installed one stands before a built-in one. */
function skillOf(slug) {
  const sl = slugOf(slug); if (!sl) return null;
  const own = path.join(INSTALLED, sl);
  return readSkill(own, sourceOf(own)) || readSkill(path.join(BUILTIN, sl), 'builtin');
}
const publicSkill = (slug) => { const s = skillOf(slug); if (!s) return undefined; const { dir, mark, ...pub } = s; return pub; };
/* onlyOn: just the ones in use. One without the owner's yes cannot be on, so it is not read: with 3,600 of those waiting, that was most of the time. */
export function listSkills({ onlyOn = false } = {}) {
  const out = new Map();
  for (const [base, src] of [[BUILTIN, 'builtin'], [INSTALLED, null]]) {
    if (!fs.existsSync(base)) continue;
    for (const d of fs.readdirSync(base, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      if (onlyOn && !src && !out.has(d.name) && (!state.value.approved?.[d.name] || state.value.disabled.includes(d.name))) continue;      // a built-in one of the same name must still give way
      const dir = path.join(base, d.name), s = readSkill(dir, src || sourceOf(dir));
      if (s) out.set(s.slug, s);
    }
  }
  return [...out.values()].filter((s) => !onlyOn || s.enabled).sort((a, b) => a.name.localeCompare(b.name));
}
export const publicSkills = () => listSkills().map(({ dir, mark, ...s }) => s);
// once, when this list is new: what is in use now stays in use
if (!state.value.approved) { state.value.approved = {}; for (const s of listSkills()) if (s.source !== 'builtin' && !state.value.disabled.includes(s.slug)) state.value.approved[s.slug] = s.mark; state.save(); }
const changed = () => { indexCache.at = 0; state.save(); };      // the index below is made anew
const one = (slug) => { const dir = path.join(INSTALLED, path.basename(String(slug))); return fs.existsSync(dir) ? readSkill(dir, 'installed') : null; };      // without reading thousands of others
const approve = (slug) => { const s = one(slug); if (s?.mark) state.value.approved[slug] = s.mark; changed(); };

/* Which tools a requirement list needs; a skill is dormant for an agent missing any of them. */
export function toolsFor(requires) {
  return requires.flatMap((r) => GEAR[r] || [r]);
}
export function skillsFor(allowedTools) {
  const have = new Set(allowedTools);
  return listSkills({ onlyOn: true }).map((s) => {
    const missing = s.requires.filter((r) => !(GEAR[r] || [r]).some((t) => have.has(t)));
    return { slug: s.slug, name: s.name, description: s.description, dormant: missing.length > 0, missing };
  });
}
export function skillsBlock(allowedTools) {
  const ok = skillsFor(allowedTools).filter((s) => !s.dormant);
  if (!ok.length) return '';
  return `Skills you can load (call load_skill with the slug before doing that kind of work):\n${ok.map((s) => `- ${s.slug}: ${s.description}`).join('\n')}`;
}
/* any: also one that is off, for the owner to read before the yes. */
export function loadSkill(slug, file = 'SKILL.md', { any = false } = {}) {
  const s = skillOf(slug);
  if (!s || !(s.enabled || any)) throw new Error(`no enabled skill named ${slug}`);
  touchSkill(s);
  const rel = String(file || 'SKILL.md').replace(/\\/g, '/');
  if (!s.files.includes(rel)) throw new Error(`${slug} has no file ${rel} · files: ${s.files.join(', ')}`);
  const text = fs.readFileSync(path.join(s.dir, rel), 'utf8');
  const more = s.files.filter((f) => f !== rel && !f.startsWith('.'));
  return text + (more.length && rel === 'SKILL.md' ? `\n\n(Other files in this skill, load with load_skill and file: ${more.join(', ')})` : '');
}

export function setSkillEnabled(slug, on) {
  const d = new Set(state.value.disabled);
  if (on) { d.delete(slug); fs.rmSync(path.join(INSTALLED, slugOf(slug), '.draft'), { force: true }); approve(slug); } else d.add(slug);
  state.value.disabled = [...d];
  changed();
}
export function saveOwnSkill(skill) { const sl = writeSkill(skill); approve(sl); audit('owner', 'skill saved', sl); return publicSkill(sl); }
function writeSkill({ slug, name, description, requires = [], body }) {
  const sl = slugOf(slug || name);
  if (!sl) throw new Error('a skill needs a name');
  if (fs.existsSync(path.join(BUILTIN, sl))) throw new Error(`${sl} is a built-in skill · pick another name`);
  const text = String(body || '');
  if (DANGER.test(text)) throw new Error('that skill text contains an instruction Duet refuses to store');
  const dir = path.join(INSTALLED, sl);
  fs.mkdirSync(dir, { recursive: true });
  const req = (Array.isArray(requires) ? requires : String(requires).split(',')).map((x) => x.trim()).filter(Boolean);
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${String(name || sl).replace(/\n/g, ' ')}\ndescription: ${String(description || '').replace(/\n/g, ' ')}\nrequires: [${req.join(', ')}]\n---\n\n${text.trim()}\n`);
  fs.writeFileSync(path.join(dir, '.mine'), '');
  return sl;
}
/* A playbook an agent wrote from its own work. It stays off until the owner switches it on: an enabled skill is put in
   front of the model on every matching request, so text an agent picked up somewhere must not get there by itself. */
export function draftSkill({ name, when, steps, pitfalls = '', check = '' }, actor = 'agent') {
  const sl = slugOf(name);
  if (sl.length < 3) throw new Error('a skill needs a name');
  if (String(steps || '').trim().length < 80) throw new Error('write the steps out: enough that another agent could follow them');
  const dir = path.join(INSTALLED, sl);
  if (fs.existsSync(path.join(BUILTIN, sl)) || (fs.existsSync(dir) && !fs.existsSync(path.join(dir, '.draft')))) throw new Error(`a skill named ${sl} is already in use · pick another name`);
  const body = [`## When to use\n${when}`, `## Steps\n${steps}`, pitfalls && `## Pitfalls\n${pitfalls}`, check && `## How to check the result\n${check}`].filter(Boolean).join('\n\n').slice(0, 12000);
  writeSkill({ slug: sl, name: String(name).slice(0, 80), description: String(when).slice(0, 300), body });
  fs.writeFileSync(path.join(dir, '.draft'), actor); fs.writeFileSync(path.join(dir, '.agent'), actor);
  setSkillEnabled(sl, false);
  audit(actor, 'skill drafted', sl);
  return publicSkill(sl);
}
/* A skill version the owner approved in the registry (registry.js). An own skill goes back to its place; one from a
   partner gets its own folder, never the place of a skill that is already here. Returns the slug it is stored under. */
export function putSkill({ name, text, mine, by = '', version = '' }) {
  if (DANGER.test(text)) throw new Error('that skill text contains an instruction Duet refuses to store');
  const taken = (s) => fs.existsSync(path.join(BUILTIN, s)) || (fs.existsSync(path.join(INSTALLED, s)) && !fs.existsSync(path.join(INSTALLED, s, mine ? '.mine' : '.registry')));
  let sl = slugOf(name);
  if (!mine && taken(sl)) sl = slugOf(`${by}-${sl}`);
  if (!sl || taken(sl)) throw new Error(`a skill named ${sl} is already here`);
  const dir = path.join(INSTALLED, sl);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), text);
  if (mine) fs.writeFileSync(path.join(dir, '.mine'), '');
  else { fs.writeFileSync(path.join(dir, '.registry'), by); fs.writeFileSync(path.join(dir, 'SOURCE.txt'), `${name} ${version} · ${by} · partner\nfrom the registry\n`); }
  setSkillEnabled(sl, true);
  return sl;
}
/* Upkeep of agent-written skills: one that was approved but not used for 60 days is switched off (never deleted), a draft
   nobody approved in 60 days stays off and is listed as stale. The owner's own and built-in skills are left alone. */
export function tidySkills(now = Date.now()) {
  const off = [];
  for (const s of listSkills()) {
    const by = path.join(s.dir, '.agent'), used = path.join(s.dir, '.used');
    if (!fs.existsSync(by) || !s.enabled) continue;
    const last = Math.max(...[by, used].filter((f) => fs.existsSync(f)).map((f) => fs.statSync(f).mtimeMs));
    if (now - last > 60 * 86_400_000) { setSkillEnabled(s.slug, false); off.push(s.slug); }
  }
  if (off.length) audit('system', 'unused skills switched off', off.join(', '));
  return off;
}
const touchSkill = (s) => { try { if (fs.existsSync(path.join(s.dir, '.agent'))) fs.writeFileSync(path.join(s.dir, '.used'), ''); } catch { /* read-only */ } };
export function deleteSkill(slug) {
  const dir = path.join(INSTALLED, slugOf(slug));
  if (!dir.startsWith(INSTALLED) || !fs.existsSync(dir)) throw new Error('only installed or your own skills can be removed');
  fs.rmSync(dir, { recursive: true, force: true });
  delete state.value.approved[slugOf(slug)]; changed();
  audit('owner', 'skill removed', slug);
}

/* ------------------------------------------------------------ market */
export const registries = () => state.value.registries;
export function setRegistries(list) {
  state.value.registries = (Array.isArray(list) ? list : []).map(String).filter((u) => /^https:\/\//.test(u)).slice(0, 10);
  state.save();
  return state.value.registries;
}
export async function marketCatalog() {
  const have = new Map(listSkills().map((s) => [s.slug, s]));
  const out = [];
  for (const url of state.value.registries) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(10000) });
      const j = await r.json();
      for (const s of j.skills || []) out.push({ registry: url, slug: s.slug, name: s.name, description: s.description, version: s.version, author: s.author, license: s.license, category: s.category, requires: s.requires || [], files: (s.files || []).length, installed: have.has(s.slug) ? have.get(s.slug).version || true : false });
    } catch (err) { out.push({ registry: url, error: err.message }); }
  }
  return out;
}
export async function installSkill(registry, slug) {
  if (!state.value.registries.includes(registry)) throw new Error('that registry is not on your list');
  const j = await (await fetch(registry, { signal: AbortSignal.timeout(10000) })).json();
  const s = (j.skills || []).find((x) => x.slug === slug);
  if (!s) throw new Error('not in that catalog');
  const sl = slugOf(s.slug);
  if (fs.existsSync(path.join(BUILTIN, sl))) throw new Error('a built-in skill already uses that name');
  const base = new URL(s.sourceUrl.replace(/[^/]+$/, ''), registry);
  const files = {};
  for (const f of s.files || []) {
    const rel = String(f.path).replace(/\\/g, '/');
    if (rel.includes('..') || rel.startsWith('/')) throw new Error(`unsafe path ${rel}`);
    if (!TEXT_EXT.test(rel)) throw new Error(`${rel} is not a text file · skills are text only`);
    const buf = Buffer.from(await (await fetch(new URL(rel, base), { signal: AbortSignal.timeout(15000) })).arrayBuffer());
    const sha = createHash('sha256').update(buf).digest('hex');
    if (f.sha256 && sha !== f.sha256) throw new Error(`${rel} does not match its published fingerprint`);
    const text = buf.toString('utf8');
    if (DANGER.test(text)) throw new Error(`${rel} contains an instruction Duet refuses to install`);
    files[rel] = text;
  }
  if (!files['SKILL.md']) throw new Error('the skill has no SKILL.md');
  const dir = path.join(INSTALLED, sl);
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [rel, text] of Object.entries(files)) { const p = path.join(dir, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); }
  // keep provenance in the front matter-free notes file
  fs.writeFileSync(path.join(dir, '.requires'), (s.requires || []).join(','));
  fs.writeFileSync(path.join(dir, 'SOURCE.txt'), `${s.name} ${s.version} · ${s.author} · ${s.license}\nfrom ${registry}\n`);
  approve(sl);
  audit('owner', 'skill installed', `${sl} ${s.version} from ${new URL(registry).host}`);
  return publicSkill(sl);
}

/* ------------------------------------------------------------ recipes */
export function saveRecipe(patch) {
  let r = recipes.value.items.find((x) => x.id === patch.id);
  if (!r) { r = { id: 'rc_' + randomUUID().slice(0, 6), name: 'New recipe', inputs: [], steps: '', output: '', skills: [], pod: '', bay: 'local', runs: 0 }; recipes.value.items.push(r); }
  for (const k of ['name', 'steps', 'output', 'pod', 'bay']) if (patch[k] !== undefined) r[k] = String(patch[k]).slice(0, 8000);
  if (patch.inputs !== undefined) r.inputs = (Array.isArray(patch.inputs) ? patch.inputs : String(patch.inputs).split(',')).map((x) => String(x).trim()).filter(Boolean).slice(0, 12);
  if (patch.skills !== undefined) r.skills = (Array.isArray(patch.skills) ? patch.skills : String(patch.skills).split(',')).map((x) => slugOf(x)).filter(Boolean);
  recipes.save();
  return r;
}
export function deleteRecipe(id) { recipes.value.items = recipes.value.items.filter((r) => r.id !== id); recipes.save(); }
export function composeRecipe(id, values = {}) {
  const r = recipes.value.items.find((x) => x.id === id);
  if (!r) throw new Error('unknown recipe');
  const ins = r.inputs.map((k) => `- ${k}: ${values[k] ?? '(not given · use your judgement)'}`).join('\n');
  return {
    recipe: r,
    text: [`Recipe: ${r.name}`, ins ? `Inputs:\n${ins}` : '', r.skills.length ? `Load these skills first: ${r.skills.join(', ')}` : '', r.steps ? `Steps:\n${r.steps}` : '', r.output ? `Deliver exactly this:\n${r.output}` : ''].filter(Boolean).join('\n\n')
  };
}

/* ------------------------------------------------------------ import + auto-knowledge */
// Every SKILL.md skill on this PC (Claude Code skills, plugin skills, bundled skills) joins the library,
// so local models know the same playbooks without being re-taught. Text files only; scanned like market installs. New and
// changed ones are off until the owner switches them on: any program can put a file into those folders.
export function importLocalSkills(roots) {
  const home = os.homedir();
  roots ||= [path.join(home, '.claude', 'skills'), path.join(home, '.claude', 'plugins'), path.join(os.tmpdir(), 'claude', 'bundled-skills')];
  const found = new Map(); // slug -> { dir, mtime }
  const walk = (d, depth) => {
    if (depth > 9) return;
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    if (ents.some((e) => e.isFile() && e.name === 'SKILL.md')) {
      const slug = slugOf(path.basename(d));
      const mt = fs.statSync(path.join(d, 'SKILL.md')).mtimeMs;
      if (slug && (!found.has(slug) || found.get(slug).mtime < mt)) found.set(slug, { dir: d, mtime: mt });
      return;
    }
    for (const e of ents) if (e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules') walk(path.join(d, e.name), depth + 1);
  };
  for (const r of roots) if (fs.existsSync(r)) walk(r, 0);
  let added = 0, updated = 0, skipped = 0;
  for (const [slug, { dir, mtime }] of found) {
    if (fs.existsSync(path.join(BUILTIN, slug))) { skipped++; continue; }
    const dst = path.join(INSTALLED, slug);
    const mark = path.join(dst, '.imported');
    if (fs.existsSync(dst) && !fs.existsSync(mark)) { skipped++; continue; } // yours or a market install: leave it
    if (fs.existsSync(mark) && Number(fs.readFileSync(mark, 'utf8')) >= mtime) continue;
    const files = {};
    let bad = false;
    const grab = (d, rel = '') => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const r = rel + e.name;
        if (e.isDirectory()) { if (!e.name.startsWith('.') && (rel.split('/').length < 3)) grab(path.join(d, e.name), r + '/'); continue; }
        if (!TEXT_EXT.test(r)) continue;
        const st = fs.statSync(path.join(d, e.name));
        if (st.size > 200_000) continue;
        const text = fs.readFileSync(path.join(d, e.name), 'utf8');
        if (DANGER.test(text)) { bad = true; return; }
        files[r] = text;
      }
    };
    grab(dir);
    if (bad || !files['SKILL.md']) { skipped++; continue; }
    const existed = fs.existsSync(dst);
    fs.rmSync(dst, { recursive: true, force: true });
    for (const [rel, text] of Object.entries(files)) { const p = path.join(dst, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); }
    fs.writeFileSync(mark, String(mtime));
    fs.writeFileSync(path.join(dst, 'SOURCE.txt'), `${slug} local · imported · \nfrom ${dir}\n`);
    existed ? updated++ : added++;
  }
  if (added || updated) indexCache.at = 0;
  if (added || updated) audit('system', 'skills imported', `${added} new · ${updated} updated · from this PC`);
  return { found: found.size, added, updated, skipped };
}

// relevance: weighted keyword overlap between the request and each skill's name + description
const STOP = new Set(('the a an and or of to in on for with is are be it this that you your my me i we use using when how what do does from by at as into about can will should ' +
  'one two three four five why who which where there here sentence sentences short long answer question please explain tell give some any more most just very like also only').split(' '));
const stem = (w) => (w.length > 5 ? w.replace(/(ings|ing|ers|er|ed|es|s)$/, '') : w.length > 3 ? w.replace(/s$/, '') : w);
const words = (t) => String(t || '').toLowerCase().match(/[a-z0-9][a-z0-9+#-]{1,}/g)?.filter((w) => !STOP.has(w)).map(stem) || [];
let indexCache = { at: 0, list: [], idf: new Map() };
/* Kept until a skill is approved, switched, removed or imported: making it reads every file of every skill, half a second
   with 450 of them, and a chat would wait for it. What changes behind Duet's back is caught when a skill is used. */
export function index() {
  if (indexCache.at) return indexCache.list;
  const list = listSkills({ onlyOn: true }).map((s) => ({ s, name: new Set(words(s.name + ' ' + s.slug.replace(/-/g, ' '))), desc: new Set(words(s.description)), seq: words(s.slug.replace(/-/g, ' ') + ' . ' + s.description).join(' ') }));
  const df = new Map();
  for (const x of list) for (const w of new Set([...x.name, ...x.desc])) df.set(w, (df.get(w) || 0) + 1);
  const idf = new Map([...df].map(([w, n]) => [w, Math.log((list.length + 1) / n)]));
  indexCache = { at: Date.now(), list, idf };
  return list;
}
export function relevantSkills(text, allowedTools, k = 3) {
  const q = [...new Set(words(text))];
  if (!q.length) return [];
  const list = index();
  const { idf } = indexCache;
  const have = allowedTools ? new Set(allowedTools) : null;
  const qs = words(text);
  const pairs = qs.slice(1).map((w, i) => `${qs[i]} ${w}`);
  const scored = list.map(({ s, name, desc, seq }) => {
    let sc = 0, strong = 0, hits = 0, pairHit = false;
    for (const pr of pairs) if (seq.includes(pr)) { sc += 6; strong++; pairHit = true; }
    for (const w of q) {
      const wt = idf.get(w) || 0;
      if (name.has(w)) { sc += 2.5 * wt; hits++; if (wt > 2.2) strong++; } else if (desc.has(w)) { sc += wt; hits++; if (wt > 3) strong++; }
    }
    const dormant = have && s.requires.some((r) => !(GEAR[r] || [r]).some((t) => have.has(t)));
    // one shared word is chance (a 'two' in a description); a skill needs two words or a matching phrase
    return { s, sc: dormant || !strong || (hits < 2 && !pairHit) ? 0 : sc };
  }).filter((x) => x.sc >= 4).sort((a, b) => b.sc - a.sc);
  if (!scored.length) return [];
  const best = scored[0].sc;
  return scored.filter((x) => x.sc >= best * 0.45).slice(0, k).map((x) => x.s);
}
/* What a model is told: the full text of the most relevant skills, plus a short index of the rest. */
export function knowledgeBlock(text, allowedTools, { inject = 3, budget = 14000 } = {}) {
  const top = relevantSkills(text, allowedTools, inject);
  let used = 0;
  const parts = [];
  for (const s of top) {
    if (!same(s)) continue;      // changed or gone since the index was made
    let body = fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8').replace(/^---[\s\S]*?---\s*/, '');
    body = body.slice(0, Math.max(0, Math.min(6000, budget - used)));
    if (!body) break;
    used += body.length; touchSkill(s);
    parts.push(`## Skill: ${s.name}\n${body}`);
  }
  const head = top.length ? `You already know these playbooks for this request; follow them:\n\n${parts.join('\n\n')}` : '';
  const tail = allowedTools ? `More know-how is available: call search_skills with a few words to find a skill, then load_skill to read it.` : '';
  return [head, tail].filter(Boolean).join('\n\n');
}
export function searchSkills(query, allowedTools) {
  const hits = relevantSkills(query, allowedTools, 8);
  const list = hits.length ? hits : listSkills({ onlyOn: true }).filter((s) => (s.name + ' ' + s.description).toLowerCase().includes(String(query).toLowerCase())).slice(0, 8);
  return list.length ? list.map((s) => `- ${s.slug}: ${s.description}`).join('\n') : 'no matching skill';
}
