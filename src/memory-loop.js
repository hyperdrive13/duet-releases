// The memory loop (a Möbius strip: one continuous surface). Every memory travels the same loop:
//   captured (saved in a chat, imported, reflected) → linked (tagged, related to others) → recalled (a reply used it)
//   → refined (edited, corrected, merged) → back into conversation.
// Private and shared memories sit on the same strip; each model reads it from its own side.
//
// This module is pure: it works on lists of memories and texts, with no files or Electron.
//   signatures(mems)        the distinctive words and numbers of each memory (rare across the others)
//   usedIn(text, index)     which memories a reply drew on (their signature words appear in it), with scores
//   links(index)            related memories (shared signature words or tags)
//   stageOf(mem, use, now)  where a memory is on the loop right now
//   suggestTags(mem, index) tags worth adding

const STOP = new Set(('a an and are as at be been but by can could did do does doing done for from had has have having he her here hers him his how i if in into is it its just like me more most my no not now of off on once only or other our out over own same she should so some such than that the their them then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours about above after again against all am any because before being below between both down during each few further also via per use used uses using user users want wants make makes made get gets got keep keeps etc one two three new old way ways thing things time times work works working always often usually prefer prefers rather instead').split(/\s+/));

/** Words (3+ letters, not common), numbers and measurements like 400x400, 1234, 3mm, 10w. */
function terms(text) {
  const out = [];
  const s = String(text || '').toLowerCase().replace(/[×✕]/g, 'x').replace(/[’']/g, '');
  for (const m of s.matchAll(/\d+(?:[.,]\d+)?(?:x\d+(?:[.,]\d+)?)?[a-z]{0,4}|[a-z][a-z0-9_-]{2,}/g)) {
    let t = m[0].replace(/[-_]+$/, '');
    if (/^[a-z]/.test(t)) {
      if (STOP.has(t)) continue;
      t = t.replace(/(?<=[a-z]{3})(ies|es|s)$/, (x) => (x === 'ies' ? 'y' : '')); // light stemming: cards → card
    } else if (/^\d{1,2}$/.test(t)) continue; // bare small numbers say little
    out.push(t);
  }
  return out;
}

/**
 * Builds the index: each memory's signature (up to 14 distinctive terms with weights) from its name, description,
 * body and tags. A term that appears in many memories weighs little.
 * @param {{name: string, description?: string, body?: string, tags?: string[]}[]} mems
 */
function signatures(mems) {
  const docs = mems.map((m) => {
    const all = terms(`${String(m.name).replace(/-/g, ' ')} ${m.description || ''} ${m.body || ''} ${(m.tags || []).join(' ')}`);
    const tf = new Map();
    for (const t of all) tf.set(t, (tf.get(t) || 0) + 1);
    return { name: m.name, tf, tags: (m.tags || []).map((x) => String(x).toLowerCase()) };
  });
  const df = new Map();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  const N = Math.max(1, docs.length);
  const idf = (t) => Math.log(1 + N / (df.get(t) || 1));
  for (const d of docs) {
    const ranked = [...d.tf.entries()]
      .filter(([t]) => (df.get(t) || 0) <= Math.max(2, N * 0.3)) // too common to identify anything
      .map(([t, n]) => [t, idf(t) * (1 + Math.log(n)) * (/\d/.test(t) ? 1.6 : 1)]) // numbers and sizes are telling
      .sort((a, b) => b[1] - a[1])
      .slice(0, 14);
    d.sig = new Map(ranked);
    d.sigTotal = ranked.reduce((n, [, w]) => n + w, 0) || 1;
  }
  return { docs, byName: new Map(docs.map((d) => [d.name, d])) };
}

/**
 * Which memories a reply drew on: the share of each memory's signature weight found in the text. A memory counts
 * when at least two of its signature terms appear (or one number or measurement) and the share is high enough.
 * @returns {{name: string, score: number, matched: string[]}[]} best first
 */
function usedIn(text, index, { min = 0.2, max = 10 } = {}) {
  const seen = new Set(terms(text));
  if (!seen.size) return [];
  const out = [];
  for (const d of index.docs) {
    const matched = [...d.sig.keys()].filter((t) => seen.has(t));
    if (!matched.length) continue;
    const w = matched.reduce((n, t) => n + d.sig.get(t), 0);
    const score = w / d.sigTotal;
    const strong = matched.length >= 2 || matched.some((t) => /\d/.test(t) && t.length >= 3);
    if (strong && score >= min) out.push({ name: d.name, score: Math.round(score * 100) / 100, matched: matched.slice(0, 6) });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, max);
}

/** Related memories: shared signature terms (weighted) plus shared tags. name → [{name, score}] (up to 4). */
function links(index, { min = 0.12, max = 4 } = {}) {
  const out = new Map();
  const { docs } = index;
  for (const a of docs) {
    const rel = [];
    for (const b of docs) {
      if (a === b) continue;
      let w = 0;
      for (const [t, wa] of a.sig) if (b.sig.has(t)) w += Math.min(wa, b.sig.get(t));
      const shared = a.tags.filter((t) => b.tags.includes(t)).length;
      const score = w / Math.min(a.sigTotal, b.sigTotal) + shared * 0.25;
      if (score >= min) rel.push({ name: b.name, score: Math.round(score * 100) / 100 });
    }
    out.set(a.name, rel.sort((x, y) => y.score - x.score).slice(0, max));
  }
  return out;
}

const DAY = 86400000;
/** Where a memory is on the loop now. use: { last } from use stats; history: its change log. */
function stageOf(mem, use, now = Date.now()) {
  const t = (iso) => (iso ? Date.parse(iso) || 0 : 0);
  const lastEdit = Math.max(0, ...(mem.history || []).filter((h) => h.what === 'changed' || h.what === 'merged' || h.how === 'edited').map((h) => t(h.at)));
  const created = t(mem.created);
  const recalled = t(use?.last);
  // The most recent thing that happened to it decides, if it was within three days.
  const recent = [['refined', lastEdit], ['recalled', recalled], ['captured', created]].filter(([, at]) => at && now - at < 3 * DAY).sort((a, b) => b[1] - a[1]);
  return recent.length ? recent[0][0] : 'linked';
}

/**
 * One turn of the loop (after replies have been counted):
 *   - The twist: a memory only some models can read crosses to the other side (all models) once it has kept
 *     proving useful: recalled at least 3 times, on at least 2 different days. Not the local model's own name, and
 *     not one you moved back.
 *   - Refining: pairs of memories that say nearly the same thing (strongly linked, same kind) are suggested for
 *     merging. Nothing is merged without you.
 * @returns {{crossings: string[], merges: {a: string, b: string, score: number}[]}}
 */
function advance({ memories, use = {}, links = new Map(), crossed = {}, dismissed = [], allModels = ['claude', 'gemini', 'local'] }) {
  const crossings = [];
  for (const m of memories) {
    if ((m.scope || []).length >= allModels.length) continue;
    if (m.name === 'local-model-name' || crossed[m.name]?.kept) continue;
    const u = use[m.name];
    if (u && u.count >= 3 && (u.days || []).length >= 2) crossings.push(m.name);
  }
  const byName = new Map(memories.map((m) => [m.name, m]));
  const seen = new Set(dismissed.map((p) => [p.a, p.b].sort().join('|')));
  const merges = [];
  for (const [name, rel] of links) {
    for (const r of rel) {
      const key = [name, r.name].sort().join('|');
      if (seen.has(key) || r.score < 0.3) continue;
      seen.add(key);
      const a = byName.get(name), b = byName.get(r.name);
      if (!a || !b || a.type !== b.type || a.name === 'local-model-name' || b.name === 'local-model-name') continue;
      // The older one keeps its name; the newer one folds into it.
      const [keep, fold] = String(a.created || '') <= String(b.created || '') ? [a, b] : [b, a];
      merges.push({ a: keep.name, b: fold.name, score: r.score });
    }
  }
  return { crossings, merges: merges.sort((x, y) => y.score - x.score).slice(0, 20) };
}

/**
 * Unlinked mentions: memory A's text names memory B (B's name as words, or one of its aliases) but A doesn't link to
 * B yet. Each one is a suggested [[link]]; nothing is linked without you. Phrases shorter than 5 letters, or a
 * single common word, are skipped so suggestions stay meaningful.
 * @returns {{from: string, to: string, phrase: string}[]}
 */
function suggestLinks(memories, dismissed = [], { max = 20 } = {}) {
  const seen = new Set(dismissed.map((p) => `${p.from}>${p.to}`));
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const targets = memories.filter((m) => m.name !== 'local-model-name').map((m) => ({
    name: m.name,
    phrases: [m.name.replace(/-/g, ' '), ...(m.aliases || [])].map((p) => String(p).trim()).filter((p) => p.length >= 5 && (/\s/.test(p) || !STOP.has(p.toLowerCase()))),
  }));
  const out = [];
  for (const a of memories) {
    const text = `${a.description || ''}\n${String(a.body || '').replace(/!?\[\[[^\]]*\]\]/g, ' ')}`; // text outside existing links
    const linked = new Set(a.outlinks || []);
    for (const b of targets) {
      if (b.name === a.name || linked.has(b.name) || seen.has(`${a.name}>${b.name}`)) continue;
      const hit = b.phrases.find((p) => new RegExp(`(^|[^\\w-])${esc(p).replace(/\\? /g, '[\\s-]+')}($|[^\\w-])`, 'i').test(text));
      if (hit) out.push({ from: a.name, to: b.name, phrase: hit });
      if (out.length >= max) return out;
    }
  }
  return out;
}

/** Tags worth adding: the memory's kind and its most distinctive words. */
function suggestTags(mem, index, existing = []) {
  const d = index.byName.get(mem.name);
  const have = new Set(existing.map((x) => String(x).toLowerCase()));
  const words = d ? [...d.sig.keys()].filter((t) => /^[a-z][a-z-]{3,}$/.test(t)) : [];
  return [mem.type, ...words].filter((t) => t && !have.has(t)).slice(0, 6);
}

/** Tags as typed: lowercase words, dashes for spaces, no duplicates. */
function cleanTags(list) {
  const arr = Array.isArray(list) ? list : String(list || '').split(/[,;]+/);
  return [...new Set(arr.map((x) => String(x).toLowerCase().trim().replace(/^#/, '').replace(/\s+/g, '-').replace(/[^a-z0-9.+-]/g, '')).filter((x) => x && x.length <= 40))].slice(0, 20);
}

module.exports = { terms, signatures, usedIn, links, stageOf, advance, suggestTags, suggestLinks, cleanTags };
