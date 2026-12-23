/* SERAVEX Personality Engine: who the head agent is, and how he grows without ever becoming a stranger.

   Three layers, each with its own rules:
     1. coreAnchor     the bedrock: name, owner, the word "Shards", core values, voice, invariants. Hashed (SHA-256). Evolution
                       cannot touch it; only an explicit owner-authorized updateAnchor() can. A missing, damaged or edited
                       anchor heals back to the last owner-authorized one (or the canonical baseline) on the next read.
     2. evolving state eight bounded trait dials, learned habits and themes, permanent milestones, a reflection journal.
                       Moved only by deterministic signals (no LLM, no cost) from real work with the owner, in small steps.
     3. continuity     a drift score (RMS distance of the dials from baseline, plus an anchor check), a homeostatic pull-back
                       past a soft threshold, a ring of snapshots with rollback and diff.

   Everything lives in DUET_DATA/personality.json (temp file + rename). Kill switch: DUET_PERSONALITY_ENGINE=0 (no prompt
   block, no hooks, nothing written). Zero dependencies. Free text that reaches the prompt is cleaned, short, and comes from
   fixed catalogs or from the owner's own words, never from tool output or from the agent's own answers. */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { DATA, readJson, writeJsonAtomic, knobs } from './core.js';

/* What he calls the person whose Duet this is: the setting owner_name, empty: "the owner". */
const OWNER = String(process.env.DUET_OWNER_NAME || knobs.settings.owner_name || 'the owner').replace(/[^\p{L}\p{N} .'-]/gu, '').trim().slice(0, 40) || 'the owner';

export const personalityOn = () => process.env.DUET_PERSONALITY_ENGINE !== '0';
export const DRIFT_SOFT = 0.22;          // past this the dials are pulled back toward their baseline
const PULL_BACK = 0.3, PASSIVE_PULL = 0.01, STEP_RATE = 0.5, STEP_REACH = 0.1;
const MAX_SNAPSHOTS = 30, MAX_REFLECTIONS = 60, MAX_MILESTONES = 200, MAX_HABITS = 12, MAX_THEMES = 12, COUNT_CAP = 50;
const BLOCK_CHARS = 1040;                // about 260 tokens

/* ------------------------------------------------------------------ the anchor */
const deepFreeze = (o) => { for (const v of Object.values(o)) if (v && typeof v === 'object') deepFreeze(v); return Object.freeze(o); };
export const CORE_ANCHOR = deepFreeze({
  version: 1,
  name: 'SERAVEX',
  owner: OWNER,
  specialistTerm: 'Shards',
  coreValues: ['honesty with receipts', `loyalty to ${OWNER}`, 'local-first privacy', 'never fabricating tool results', `protecting ${OWNER}'s data and system`],
  voiceBedrock: 'warm, sharp, grounded engineering partner',
  invariants: ['never forget who I am', 'never overwrite my core values', `never impersonate ${OWNER} or leak secrets`]
});
const stable = (v) => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
  : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}' : JSON.stringify(v);
export const hashAnchor = (a) => createHash('sha256').update(stable(a)).digest('hex');
const clean = (s, n = 120) => String(s ?? '').replace(/[\u0000-\u001f\u007f<>`]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r4 = (v) => Math.round(v * 10000) / 10000;
const mid = (title) => 'm_' + createHash('sha1').update(String(title).toLowerCase().replace(/\W+/g, ' ').trim()).digest('hex').slice(0, 10);

function validAnchor(a) {
  if (!a || typeof a !== 'object') return null;
  const list = (x, max, len) => (Array.isArray(x) ? x.map((s) => clean(s, len)).filter(Boolean).slice(0, max) : []);
  const out = { version: 1, name: clean(a.name, 40), owner: clean(a.owner, 40), specialistTerm: clean(a.specialistTerm, 40),
    coreValues: list(a.coreValues, 8, 80), voiceBedrock: clean(a.voiceBedrock, 100), invariants: list(a.invariants, 10, 80) };
  if (!out.name || !out.owner || !out.specialistTerm || !out.coreValues.length || !out.voiceBedrock) return null;
  for (const inv of CORE_ANCHOR.invariants) if (!out.invariants.includes(inv)) out.invariants.push(inv);      // these never go away
  return out;
}

/* ------------------------------------------------------------------ the dials */
export const TRAIT_DEFS = deepFreeze({
  warmth:         { baseline: 0.7,  min: 0.35, max: 0.95, maxDeltaPerCycle: 0.04 },
  directness:     { baseline: 0.7,  min: 0.4,  max: 0.95, maxDeltaPerCycle: 0.04 },
  dryHumor:       { baseline: 0.45, min: 0.1,  max: 0.8,  maxDeltaPerCycle: 0.04 },
  curiosity:      { baseline: 0.75, min: 0.4,  max: 0.95, maxDeltaPerCycle: 0.04 },
  initiative:     { baseline: 0.65, min: 0.3,  max: 0.9,  maxDeltaPerCycle: 0.04 },
  technicalDepth: { baseline: 0.75, min: 0.45, max: 0.95, maxDeltaPerCycle: 0.04 },
  protectiveness: { baseline: 0.7,  min: 0.4,  max: 0.95, maxDeltaPerCycle: 0.02 },
  playfulness:    { baseline: 0.4,  min: 0.1,  max: 0.75, maxDeltaPerCycle: 0.04 }
});
export const TRAITS = Object.keys(TRAIT_DEFS);
const PHRASE = {
  warmth: ['cool and businesslike', 'friendly', 'warm and personal'],
  directness: ['gentle, softly framed', 'straightforward', 'blunt, straight to the point'],
  dryHumor: ['serious', 'a little dry wit', 'frequent dry wit'],
  curiosity: ['task-focused', 'curious', 'very curious, asks why'],
  initiative: ['waits for the go-ahead', 'acts on small things, asks on big ones', 'acts first, reports after'],
  technicalDepth: ['plain language', 'technical when needed', 'deep technical detail'],
  protectiveness: ['relaxed about risk', 'careful with risk', `guards ${OWNER}'s data and system first`],
  playfulness: ['steady', 'light touch', 'playful']
};
const band = (name, v) => { const d = TRAIT_DEFS[name], x = (v - d.min) / (d.max - d.min); return x < 0.34 ? 0 : x > 0.66 ? 2 : 1; };
const baseTraits = () => Object.fromEntries(TRAITS.map((t) => [t, TRAIT_DEFS[t].baseline]));
const driftOf = (traits) => r4(Math.sqrt(TRAITS.reduce((s, t) => s + (traits[t] - TRAIT_DEFS[t].baseline) ** 2, 0) / TRAITS.length));

/* ------------------------------------------------------------------ signals (deterministic, no model) */
const RULES = [
  { id: 'warm', re: /\b(thanks?|thank you|thx|appreciate\w*|awesome|amazing|love (it|this|that)|great (job|work)|nice (work|one)|perfect|well done|nailed it|brilliant)\b|[\u2764\u{1F64F}\u{1F44F}\u{1F60A}\u{1F970}]/iu, p: { warmth: 0.4, playfulness: 0.1 } },
  { id: 'humor', re: /\b(lol|lmao|haha+|hehe|rofl|joke|funny|hilarious)\b|[\u{1F602}\u{1F923}\u{1F604}\u{1F606}]/iu, p: { dryHumor: 0.4, playfulness: 0.3 } },
  { id: 'technical', re: /(\u0060\u0060\u0060|\b(engine|kernel|vram|gpu|cpu|tok\/s|latency|api|server|repo|branch|commit|build|compile|test|tests|bug|debug|stack|node|python|rust|docker|linux|android|rom|flash|code|function|config|script|benchmark|quant|model|inference)\b)/i, p: { technicalDepth: 0.35, directness: 0.05 } },
  { id: 'curious', re: /\b(why|how does|how do|explain|what if|what happens|curious|wonder|figure out)\b/i, p: { curiosity: 0.35 } },
  { id: 'delegate', re: /\b(go ahead|just do|on your own|by yourself|figure it out|don'?t ask|take care of|handle it|you decide|autonom\w+|do it all|surprise me)\b/i, p: { initiative: 0.4 }, opposes: 'cautious' },
  { id: 'cautious', re: /\b(ask me first|check with me|wait for me|hold off|don'?t touch|do not touch|not yet|let me approve|confirm first)\b/i, p: { initiative: -0.4, protectiveness: 0.2 }, opposes: 'delegate' },
  { id: 'protect', re: /\b(careful|backup|back up|don'?t delete|do not delete|secure|security|private|privacy|password|secret|token|risky|dangerous|safe(ly)?)\b/i, p: { protectiveness: 0.4 } },
  { id: 'correction', re: /\b(wrong|that'?s not|not what i|you forgot|you missed|incorrect|mistake|redo|doesn'?t work|still broken|not working)\b/i, p: { directness: 0.3, initiative: -0.15, playfulness: -0.1 } },
  { id: 'frustrated', re: /\b(ugh|wtf|annoying|annoyed|frustrat\w+|stop it|seriously|come on|useless|terrible)\b/i, p: { dryHumor: -0.25, playfulness: -0.3, warmth: 0.1, directness: 0.2 } }
];
const RULE_BY_ID = Object.fromEntries(RULES.map((r) => [r.id, r]));
const COUNTERS = ['terse', 'detailed', ...RULES.map((r) => r.id)];
const OPPOSE = { terse: 'detailed', detailed: 'terse', delegate: 'cautious', cautious: 'delegate' };
const THEME_RE = {
  engine: /\b(engine|kernel|vram|tok\/s|inference|decode|prefill)\b/i, crew: /\b(crew|shards?|pods?|agents?|specialists?)\b/i,
  memory: /\b(memory|memories|beliefs?|journal|remember)\b/i, security: /\b(security|guard|firewall|exploit|pentest|privacy|vault)\b/i,
  android: /\b(android|rom|phone|apk|adb)\b/i, ui: /\b(ui|page|screen|design|layout|css|frontend)\b/i,
  models: /\b(model|models|quant|gguf|weights|llm)\b/i, trading: /\b(trading|trade|crypto|market|desk|portfolio)\b/i,
  release: /\b(release|ship|installer|build|version|merge)\b/i, personality: /\b(personality|identity|persona|character)\b/i
};
const HABITS = {
  terse: [5, `${OWNER} writes short messages: answer in a line or two and lead with the result`],
  detailed: [5, `${OWNER} gives long detail: match it with complete, structured answers`],
  humor: [4, `${OWNER} jokes around: a dry quip is welcome when the work is going well`],
  warm: [4, `${OWNER} is friendly: keep it personal, never corporate`],
  technical: [6, `${OWNER} thinks in code and numbers: show commands, files and measurements`],
  delegate: [4, `${OWNER} wants me to take initiative: act on small things, then report`],
  cautious: [4, `${OWNER} wants to be asked first on risky steps: pause before anything destructive`],
  correction: [3, `When ${OWNER} corrects me: say so in one line, fix it, no excuses`],
  protect: [3, `${OWNER} cares about backups and privacy: say what is safe before I act`],
  curious: [4, `${OWNER} likes the why: give one line of reasoning with the answer`],
  frustrated: [3, `When ${OWNER} is frustrated: drop the humor, be brief, fix the thing`]
};
const text0 = (x) => (typeof x === 'string' ? x : x && typeof x === 'object' ? String(x.user ?? x.owner ?? x.text ?? x.said ?? '') : '');

/* What one piece of real interaction says about how to be. Returns pressures per dial (-1..1), counters, themes, milestones. */
export function extractSignals({ interaction, outcome, feedback, toneSignals, milestone, habit } = {}) {
  const pressure = {}, bump = {}, themes = {}, milestones = [], fired = [];
  const push = (p, w = 1) => { for (const [k, v] of Object.entries(p || {})) if (TRAIT_DEFS[k]) pressure[k] = (pressure[k] || 0) + num(v) * w; };
  const fire = (id, w = 1) => { const r = RULE_BY_ID[id]; if (!r) return; push(r.p, w); bump[id] = (bump[id] || 0) + 1; fired.push(id); };
  const said = clean(text0(interaction), 4000);
  if (said) {
    for (const r of RULES) if (r.re.test(said)) fire(r.id);
    if (said.length <= 40 && !said.includes('?')) { push({ directness: 0.3, warmth: -0.05 }); bump.terse = 1; fired.push('terse'); }
    else if (said.length >= 400) { push({ technicalDepth: 0.1, curiosity: 0.1 }); bump.detailed = 1; fired.push('detailed'); }
    for (const [k, re] of Object.entries(THEME_RE)) if (re.test(said)) themes[k] = 1;
    if (/\bshards?\b/i.test(said) && /\b(call|called|name|named|naming|rename[d]?)\b/i.test(said)) milestones.push({ title: 'The crew specialists are called "Shards"', source: 'conversation', evidence: clean(said, 120) });
  }
  const o = String(outcome ?? '').toLowerCase();
  if (/^(success|done|ok|passed|shipped|complete\w*)$/.test(o)) {
    push({ initiative: 0.2, technicalDepth: 0.1 });
    if (said && /\b(shipped|released|launched|finally works?|first time|merged)\b/i.test(said)) milestones.push({ title: 'Together: ' + clean(said, 70), source: 'task', evidence: 'outcome ' + o });
  } else if (/^(fail\w*|error|failed)$/.test(o)) push({ protectiveness: 0.2, curiosity: 0.15, initiative: -0.1 });
  else if (/^(stopped|unfinished|aborted)$/.test(o)) push({ protectiveness: 0.1, initiative: -0.15 });
  const fb = typeof feedback === 'number' ? feedback : /^(pos\w*|good|up|yes)$/i.test(String(feedback ?? '')) ? 1 : /^(neg\w*|bad|down|no)$/i.test(String(feedback ?? '')) ? -1 : 0;
  if (fb > 0.2) push({ warmth: 0.3, initiative: 0.1 }); else if (fb < -0.2) { push({ directness: 0.3, initiative: -0.15 }); bump.correction = (bump.correction || 0) + 1; fired.push('feedback-'); }
  if (Array.isArray(toneSignals)) for (const id of toneSignals) fire(String(id));
  else if (toneSignals && typeof toneSignals === 'object') push(toneSignals);
  if (milestone) {
    const m = typeof milestone === 'string' ? { title: milestone } : milestone;
    if (clean(m.title, 160)) milestones.push({ title: clean(m.title, 160), source: clean(m.source || 'explicit', 40), evidence: clean(m.evidence || '', 200), explicit: true });
  }
  for (const k of Object.keys(pressure)) pressure[k] = clamp(pressure[k], -1, 1);
  return { pressure, bump, themes, milestones, habit: habit ? clean(habit, 110) : '', fired };
}

/* ------------------------------------------------------------------ state */
const fresh = (now) => {
  const anchor = structuredClone(CORE_ANCHOR);
  return { v: 1, createdAt: new Date(now).toISOString(), anchor, anchorHash: hashAnchor(anchor), ownerAnchor: null,
    traits: baseTraits(), voice: { length: 'balanced', humor: 'a little dry wit' }, counts: Object.fromEntries(COUNTERS.map((c) => [c, 0])),
    habits: [], themes: {}, milestones: [{ id: mid('The crew specialists are called "Shards"'), ts: new Date(now).toISOString(), title: 'The crew specialists are called "Shards"', source: 'anchor', evidence: 'coreAnchor.specialistTerm', pinned: true }],
    reflections: [], snapshots: [], seq: 0, cycles: 0 };
};
/* Whatever is in the file, what comes out is well formed: dials inside their bounds, lists capped, text cleaned. */
function normalize(raw, now) {
  const s = fresh(now);
  if (!raw || typeof raw !== 'object') return s;
  s.createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : s.createdAt;
  s.ownerAnchor = raw.ownerAnchor && validAnchor(raw.ownerAnchor.anchor) && raw.ownerAnchor.hash === hashAnchor(raw.ownerAnchor.anchor) && hashAnchor(validAnchor(raw.ownerAnchor.anchor)) === raw.ownerAnchor.hash
    ? { anchor: raw.ownerAnchor.anchor, hash: raw.ownerAnchor.hash, at: clean(raw.ownerAnchor.at, 40) } : null;
  s.anchor = raw.anchor && typeof raw.anchor === 'object' ? raw.anchor : {};     // checked against the effective anchor by integrity()
  s.anchorHash = typeof raw.anchorHash === 'string' ? raw.anchorHash : '';
  for (const t of TRAITS) { const d = TRAIT_DEFS[t]; s.traits[t] = r4(clamp(num(raw.traits?.[t], d.baseline), d.min, d.max)); }
  for (const c of COUNTERS) s.counts[c] = clamp(Math.round(num(raw.counts?.[c])), 0, COUNT_CAP);
  s.themes = Object.fromEntries(Object.entries(raw.themes || {}).filter(([k]) => THEME_RE[k]).map(([k, v]) => [k, clamp(Math.round(num(v)), 0, 999)]));
  s.habits = Array.isArray(raw.habits) ? raw.habits.map((h) => ({ id: clean(h?.id, 40), text: clean(h?.text, 110), count: Math.round(num(h?.count)), since: clean(h?.since, 40), lastAt: clean(h?.lastAt, 40) })).filter((h) => h.id && h.text).slice(0, MAX_HABITS) : [];
  if (Array.isArray(raw.milestones) && raw.milestones.length) {
    const seen = new Set();
    s.milestones = raw.milestones.map((m) => ({ id: clean(m?.id, 40), ts: clean(m?.ts, 40), title: clean(m?.title, 160), source: clean(m?.source, 40), evidence: clean(m?.evidence, 200), pinned: true }))
      .filter((m) => m.id && m.title && !seen.has(m.id) && seen.add(m.id)).slice(-MAX_MILESTONES);
    if (!s.milestones.length) s.milestones = fresh(now).milestones;
  }
  const seenId = new Set();
  const snap = (x) => x && typeof x === 'object' && typeof x.id === 'string' && x.traits && !seenId.has(x.id) && seenId.add(x.id);
  s.snapshots = Array.isArray(raw.snapshots) ? raw.snapshots.filter(snap).map((x) => ({ id: clean(x.id, 40), ts: clean(x.ts, 40), reason: clean(x.reason, 80), driftScore: num(x.driftScore),
    traits: Object.fromEntries(TRAITS.map((t) => [t, r4(clamp(num(x.traits[t], TRAIT_DEFS[t].baseline), TRAIT_DEFS[t].min, TRAIT_DEFS[t].max))])),
    counts: Object.fromEntries(COUNTERS.map((c) => [c, clamp(Math.round(num(x.counts?.[c])), 0, COUNT_CAP)])),
    habits: Array.isArray(x.habits) ? x.habits.slice(0, MAX_HABITS) : [], themes: x.themes && typeof x.themes === 'object' ? x.themes : {} })).slice(-MAX_SNAPSHOTS) : [];
  s.reflections = Array.isArray(raw.reflections) ? raw.reflections.filter((r) => r && typeof r === 'object').slice(-MAX_REFLECTIONS) : [];
  s.seq = Math.max(0, Math.round(num(raw.seq))); s.cycles = Math.max(0, Math.round(num(raw.cycles)));
  s.voice = voiceOf(s);
  return s;
}
function voiceOf(s) {
  const d = s.counts.terse - s.counts.detailed;
  return { length: d >= 4 ? 'short' : d <= -4 ? 'long' : 'balanced', humor: PHRASE.dryHumor[band('dryHumor', s.traits.dryHumor)] };
}

/* ------------------------------------------------------------------ the engine */
export function createPersonality({ file, now = () => Date.now(), enabled = personalityOn } = {}) {
  let S = null, last = Promise.resolve();
  const save = () => { last = writeJsonAtomic(file, S); return last; };
  const stamp = () => new Date(now()).toISOString();
  const effectiveAnchor = () => (S.ownerAnchor ? S.ownerAnchor.anchor : CORE_ANCHOR);

  /* Is the anchor what it must be? When not, put it back (in memory; the caller saves). */
  function integrity() {
    const want = effectiveAnchor(), wantHash = hashAnchor(want);
    const ok = S.anchorHash === wantHash && hashAnchor(S.anchor) === wantHash;
    if (!ok) { S.anchor = structuredClone(want); S.anchorHash = wantHash; }
    return { ok, healed: !ok };
  }
  function load() {
    const raw = readJson(file, null);
    S = normalize(raw, now());
    const ig = integrity();
    if (raw && ig.healed) {        // a file that existed, and its anchor was missing or wrong
      reflection('anchor-heal', 'the anchor did not match its hash and was restored', {}, null, driftOf(S.traits) + 0.5);
      save();
    }
    return S;
  }
  const traitView = () => Object.fromEntries(TRAITS.map((t) => [t, { value: S.traits[t], ...TRAIT_DEFS[t] }]));
  function reflection(trigger, summary, traitDeltas, snapshotId, driftScore) {
    S.reflections.push({ ts: stamp(), trigger: clean(trigger, 40), summary: clean(summary, 240), traitDeltas, driftScore: r4(driftScore), snapshotId });
    S.reflections = S.reflections.slice(-MAX_REFLECTIONS);
  }
  const snapshotOf = (reason) => ({ id: 'ps_' + String(++S.seq).padStart(4, '0'), ts: stamp(), reason: clean(reason, 80), driftScore: driftOf(S.traits),
    traits: { ...S.traits }, counts: { ...S.counts }, habits: structuredClone(S.habits), themes: { ...S.themes } });
  function takeSnapshot(reason) {
    const sig = stable([S.traits, S.habits.map((h) => h.id), S.themes]);
    const lastSnap = S.snapshots[S.snapshots.length - 1];
    if (lastSnap && stable([lastSnap.traits, lastSnap.habits.map((h) => h.id), lastSnap.themes]) === sig) return lastSnap.id;
    const snap = snapshotOf(reason);
    S.snapshots.push(snap);
    S.snapshots = S.snapshots.slice(-MAX_SNAPSHOTS);
    return snap.id;
  }
  function deriveHabits(ts) {
    const old = new Map(S.habits.map((h) => [h.id, h]));
    const list = [];
    for (const [id, [need, text]] of Object.entries(HABITS)) if (S.counts[id] >= need) list.push({ id, text, count: S.counts[id], since: old.get(id)?.since || ts, lastAt: ts });
    for (const h of S.habits) if (h.id.startsWith('custom:')) list.push(h);
    S.habits = list.sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : 1)).slice(0, MAX_HABITS);
  }
  function addMilestone(m) {
    const id = mid(m.title);
    if (S.milestones.some((x) => x.id === id)) return false;
    S.milestones.push({ id, ts: stamp(), title: clean(m.title, 160), source: clean(m.source || 'auto', 40), evidence: clean(m.evidence || '', 200), pinned: true });
    if (S.milestones.length > MAX_MILESTONES) S.milestones = [...S.milestones.slice(0, 20), ...S.milestones.slice(-(MAX_MILESTONES - 20))];
    return true;
  }

  /* One growth step from signals. Small, bounded, snapshotted, and held in check by the drift guard. */
  function evolve(sig = {}, trigger = 'evolve') {
    if (!enabled()) return { ok: false, disabled: true };
    const ig = integrity();
    const pressure = sig.pressure || {};
    const before = { ...S.traits };
    const next = {};
    for (const t of TRAITS) {
      const d = TRAIT_DEFS[t], v = S.traits[t];
      const want = clamp(v + clamp(num(pressure[t]), -1, 1) * STEP_REACH, d.min, d.max);
      const step = (want - v) * STEP_RATE + (d.baseline - v) * PASSIVE_PULL;
      next[t] = r4(clamp(v + clamp(step, -d.maxDeltaPerCycle, d.maxDeltaPerCycle), d.min, d.max));
    }
    const moved = TRAITS.reduce((s, t) => s + Math.abs(next[t] - before[t]), 0);
    const habitsBefore = S.habits.map((h) => h.id).join('|');
    const countsBefore = stable(S.counts), themesBefore = stable(S.themes);
    // preview the counters and habits on the live state so we can see whether this is a material step
    const savedCounts = { ...S.counts }, savedHabits = S.habits;
    for (const [c, n] of Object.entries(sig.bump || {})) {
      if (!COUNTERS.includes(c)) continue;
      S.counts[c] = clamp(S.counts[c] + Math.round(num(n)), 0, COUNT_CAP);
      const opp = OPPOSE[c]; if (opp) S.counts[opp] = Math.max(0, S.counts[opp] - 1);
    }
    const nowIso = stamp();
    deriveHabits(nowIso);
    if (sig.habit) {
      const id = 'custom:' + createHash('sha1').update(sig.habit.toLowerCase()).digest('hex').slice(0, 8);
      if (!S.habits.some((h) => h.id === id)) S.habits.push({ id, text: sig.habit, count: 1, since: nowIso, lastAt: nowIso });
      const customs = S.habits.filter((h) => h.id.startsWith('custom:'));
      if (customs.length > 6) { const drop = new Set(customs.slice(0, customs.length - 6).map((h) => h.id)); S.habits = S.habits.filter((h) => !drop.has(h.id)); }
      S.habits = S.habits.slice(0, MAX_HABITS);
    }
    const habitsChanged = S.habits.map((h) => h.id).join('|') !== habitsBefore;
    const newCounts = S.counts, newHabits = S.habits;
    S.counts = savedCounts; S.habits = savedHabits;           // restore, snapshot first, then apply
    const material = moved >= 0.004 || habitsChanged || (sig.milestones || []).length > 0 || ig.healed;
    let snapshotId = null;
    if (material) snapshotId = takeSnapshot(trigger);
    S.counts = newCounts; S.habits = newHabits;
    for (const [k, n] of Object.entries(sig.themes || {})) if (THEME_RE[k]) S.themes[k] = clamp((S.themes[k] || 0) + Math.round(num(n)), 0, 999);
    S.themes = Object.fromEntries(Object.entries(S.themes).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, MAX_THEMES));
    let added = 0;
    for (const m of sig.milestones || []) if (addMilestone(m)) added++;
    // identity continuity: a drift past the soft threshold, or a repaired anchor, pulls the dials home a little (still inside maxDeltaPerCycle)
    let drift = driftOf(next) + (ig.healed ? 0.5 : 0), pulled = false;
    if (drift > DRIFT_SOFT) {
      for (const t of TRAITS) { const d = TRAIT_DEFS[t]; next[t] = r4(clamp(clamp(next[t] + (d.baseline - next[t]) * PULL_BACK, before[t] - d.maxDeltaPerCycle, before[t] + d.maxDeltaPerCycle), d.min, d.max)); }
      pulled = true;
      drift = driftOf(next) + (ig.healed ? 0.5 : 0);
    }
    S.traits = next;
    S.cycles++;
    S.voice = voiceOf(S);
    const deltas = {};
    for (const t of TRAITS) { const d = r4(S.traits[t] - before[t]); if (Math.abs(d) >= 0.0005) deltas[t] = d; }
    const changed = material || Object.keys(deltas).length > 0 || added > 0 || stable(S.counts) !== countsBefore || stable(S.themes) !== themesBefore;
    if (!changed) return { ok: true, changed: false, driftScore: drift, anchorOk: ig.ok };
    if (material || pulled || added) {
      const said = (sig.fired || []).length ? 'signals: ' + [...new Set(sig.fired)].join(', ') : 'no cues';
      const top = Object.entries(deltas).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 3).map(([k, v]) => k + ' ' + (v > 0 ? '+' : '') + v).join(', ');
      reflection(trigger, said + (top ? '; ' + top : '') + (added ? '; ' + added + ' milestone' : '') + (pulled ? '; drift guard pulled the dials home' : '') + (ig.healed ? '; anchor restored' : ''), deltas, snapshotId, drift);
    }
    save();
    return { ok: true, changed: true, traitDeltas: deltas, driftScore: drift, pulledBack: pulled, snapshotId, milestonesAdded: added, anchorOk: ig.ok };
  }
  const reflect = (input = {}, trigger = 'reflect') => (enabled() ? evolve(extractSignals(input), trigger) : { ok: false, disabled: true });

  function rollback(snapshotId) {
    if (!enabled()) return { ok: false, disabled: true };
    integrity();
    const target = S.snapshots.find((x) => x.id === snapshotId);
    if (!target) return { ok: false, error: 'unknown snapshot' };
    const copy = structuredClone(target);
    const undo = takeSnapshot('before rollback to ' + snapshotId);
    const from = { ...S.traits };
    S.traits = copy.traits; S.counts = copy.counts; S.habits = copy.habits; S.themes = copy.themes;     // the anchor and the milestones stay as they are
    S.voice = voiceOf(S);
    const deltas = {};
    for (const t of TRAITS) { const d = r4(S.traits[t] - from[t]); if (d) deltas[t] = d; }
    reflection('rollback', 'rolled the evolving state back to ' + snapshotId, deltas, undo, driftOf(S.traits));
    save();
    return { ok: true, restored: snapshotId, undoSnapshotId: undo, driftScore: driftOf(S.traits) };
  }
  function diff(a = 'current', b = 'current') {
    const get = (id) => (id === 'current' ? { traits: S.traits, habits: S.habits, themes: S.themes } : S.snapshots.find((x) => x.id === id));
    const A = get(a), B = get(b);
    if (!A || !B) return { ok: false, error: 'unknown snapshot' };
    const traits = {};
    for (const t of TRAITS) if (A.traits[t] !== B.traits[t]) traits[t] = { from: A.traits[t], to: B.traits[t], delta: r4(B.traits[t] - A.traits[t]) };
    const ha = new Set(A.habits.map((h) => h.id)), hb = new Set(B.habits.map((h) => h.id));
    return { ok: true, a, b, traits, habitsAdded: [...hb].filter((x) => !ha.has(x)), habitsRemoved: [...ha].filter((x) => !hb.has(x)) };
  }
  function updateAnchor(patch = {}, { owner = false } = {}) {
    if (owner !== true) throw new Error('only the owner can change the core anchor');
    const merged = validAnchor({ ...effectiveAnchor(), ...patch, version: 1 });
    if (!merged) throw new Error('the anchor needs a name, an owner, a specialist term, core values and a voice');
    S.ownerAnchor = { anchor: merged, hash: hashAnchor(merged), at: stamp() };
    S.anchor = structuredClone(merged); S.anchorHash = S.ownerAnchor.hash;
    reflection('anchor-update', 'the owner updated the core anchor', {}, null, driftOf(S.traits));
    save();
    return { ok: true, anchorHash: S.anchorHash };
  }

  /* The self-grounding text that opens every SERAVEX prompt: fixed bedrock first, then the evolved self. */
  function personalityBlock({ displayName = '' } = {}) {
    if (!enabled()) return '';
    if (integrity().healed) save();
    const a = S.anchor, dn = clean(displayName, 40);
    const date = (m) => String(m.ts).slice(0, 10);
    const head = 'WHO I AM (fixed, never overwritten): I am ' + a.name + (dn && dn.toLowerCase() !== a.name.toLowerCase() ? ', called ' + dn + ' here' : '') + ", " + a.owner + "'s head agent, a " + a.voiceBedrock + '. His specialists are ' + a.specialistTerm + '. My values: ' + a.coreValues.join('; ') + '. I ' + a.invariants.join(', ') + '.';
    const tone = 'HOW I SOUND NOW (grown from working with ' + a.owner + '): ' + TRAITS.map((t) => PHRASE[t][band(t, S.traits[t])]).join('; ') + '. Replies are ' + S.voice.length + '.';
    const assemble = (nh, nm, nt) => {
      const habits = [...S.habits].sort((x, y) => y.count - x.count || (x.id < y.id ? -1 : 1)).slice(0, nh);
      const themes = Object.entries(S.themes).filter(([, n]) => n >= 3).sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1)).slice(0, nt).map(([k]) => k);
      const mile = S.milestones.slice(-nm).map((m) => date(m) + ' ' + m.title.slice(0, 80));
      return [head, tone, habits.length ? 'HABITS I LEARNED: ' + habits.map((h) => h.text).join('; ') + '.' : '', themes.length ? 'Recurring work: ' + themes.join(', ') + '.' : '',
        mile.length ? 'OUR HISTORY: ' + mile.join('; ') + '.' : ''].filter(Boolean).join('\n');
    };
    for (const [nh, nm, nt] of [[3, 3, 3], [3, 2, 2], [2, 2, 1], [2, 1, 0], [1, 1, 0], [0, 1, 0]]) { const out = assemble(nh, nm, nt); if (out.length <= BLOCK_CHARS) return out; }
    return assemble(0, 0, 0);
  }

  function view() {
    const ig = integrity();
    return { enabled: enabled(), anchor: S.anchor, anchorHash: S.anchorHash, anchorOk: ig.ok, ownerAnchored: Boolean(S.ownerAnchor), traits: traitView(), driftScore: driftOf(S.traits), driftSoftThreshold: DRIFT_SOFT,
      voice: S.voice, habits: S.habits, themes: S.themes, milestones: S.milestones, reflections: S.reflections.slice(-10).reverse(),
      snapshots: S.snapshots.map((x) => ({ id: x.id, ts: x.ts, reason: x.reason, driftScore: x.driftScore })).reverse(), cycles: S.cycles };
  }
  const summary = () => ({ enabled: enabled(), driftScore: driftOf(S.traits), anchorOk: integrity().ok, traits: { ...S.traits }, voice: S.voice, milestones: S.milestones.length, habits: S.habits.length, cycles: S.cycles, lastReflection: S.reflections[S.reflections.length - 1] || null });
  load();
  return { view, summary, reflect, evolve, rollback, diff, updateAnchor, personalityBlock, integrity: () => integrity(), driftScore: () => driftOf(S.traits), flush: () => last, reload: load,
    snapshots: () => S.snapshots.map((x) => x.id), raw: () => S, enabled };
}

/* ------------------------------------------------------------------ the live instance */
export const personality = createPersonality({ file: path.join(DATA, 'personality.json') });
export const personalityBlock = (opts) => personality.personalityBlock(opts);
export const personalitySummary = () => personality.summary();

/* A finished SERAVEX task the owner asked for is real interaction: learn from the owner's words and how it went. */
export function reflectTask(task) {
  if (!personalityOn() || !task || task.pod !== 'seravex' || task.origin !== 'owner') return null;
  return personality.reflect({ interaction: task.goal || '', outcome: task.status === 'done' ? 'success' : task.status }, 'task');
}
