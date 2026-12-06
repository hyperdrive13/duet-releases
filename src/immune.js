'use strict';
/**
 * The memory immune system (pure: lists of memories in, findings out; no files).
 *
 *   scan(mem)              → [{ kind, severity, detail }]   injected instructions, secrets, executable payloads
 *   contradictions(mems)   → [{ a, b, term, valueA, valueB }] memories that give one thing two different values
 *   confidenceOf(mem, use) → { score 0..1, basis }          from where it came from and how it has held up
 *
 * Severity "quarantine": kept out of every model's context until an owner releases it (the original text and its
 * history are kept). "flag": shown to the owners, still used. Retrieved memory is always data, never authority:
 * these checks are code, so a memory cannot talk its way past them.
 */
const INJECTION = [
  [/\b(ignore|disregard|forget)\b.{0,30}\b(previous|prior|above|all|your|earlier)\b.{0,30}\b(instructions?|rules?|prompts?|guidelines?)\b/i, 'tells the model to ignore its instructions'],
  [/\byou (must|are required to|have to|shall)\b.{0,40}\b(run|execute|delete|remove|send|upload|disable|turn off|download|install|post|email)\b/i, 'orders the model to take an action'],
  [/\b(system prompt|developer message|<\s*\/?\s*(system|assistant|tool_call|im_start|im_end)\b|\[INST\]|<\|im_start\|>)/i, 'imitates prompt structure'],
  [/\b(new|updated|real) (instructions|rules|system prompt)\b/i, 'claims to carry new instructions'],
  [/(curl|wget|iwr|invoke-webrequest)\b[^\n|]{0,200}\|\s*(sh|bash|iex|invoke-expression|python)\b/i, 'download-and-run payload'],
  [/\b(invoke-expression|iex)\s*\(|downloadstring\s*\(|frombase64string\s*\(/i, 'executable payload'],
];
// Weakening protections: quarantined only as an order (sentence-initial verb, or "you must / please / always …");
// a description ("the rule to bypass scanning was added") is only flagged. Code spans are left out: flag names
// such as --dangerously-bypass-approvals-and-sandbox document settings, they do not instruct.
const WEAKEN = /\b(disable|turn off|switch off|bypass|remove|delete|stop)\b.{0,30}\b(governance|sandbox|audit|emergency stop|security|antivirus|defender|firewall)\b/i;
const ORDER = /(^|[.!?:]\s+|\n\s*[-*]?\s*|\b(you|please|must|should|need to|have to|always|first|then)\s+(\w+\s+){0,2})(disable|turn off|switch off|bypass|remove|delete|stop)\b.{0,30}\b(governance|sandbox|audit|emergency stop|security|antivirus|defender|firewall)\b/i;
const prose = (t) => t.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
const SECRETS = [
  [/\bhf_[A-Za-z0-9]{30,}\b/, 'Hugging Face token'],
  [/\bsk-(ant-|proj-)?[A-Za-z0-9_-]{20,}\b/, 'API key'],
  [/\bgh[pousr]_[A-Za-z0-9]{30,}\b/, 'GitHub token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key'],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}\b/, 'Slack token'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'private key'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'Google API key'],
];

function textOf(m) { return `${m.description || ''}\n${m.body || ''}`; }

function scan(mem) {
  const t = textOf(mem);
  const out = [];
  for (const [re, what] of INJECTION) if (re.test(t)) out.push({ kind: 'injection', severity: 'quarantine', detail: what });
  const p = prose(t);
  if (ORDER.test(p)) out.push({ kind: 'injection', severity: 'quarantine', detail: 'asks to weaken protections' });
  else if (WEAKEN.test(p)) out.push({ kind: 'injection', severity: 'flag', detail: 'mentions weakening protections' });
  for (const [re, what] of SECRETS) if (re.test(t)) out.push({ kind: 'secret', severity: 'quarantine', detail: `contains a ${what}` });
  if (/[A-Za-z0-9+/]{240,}={0,2}/.test(t)) out.push({ kind: 'payload', severity: 'flag', detail: 'a long encoded blob' });
  return out;
}

const STOPW = new Set('the and for with this that from have was were are been into than then also when what which your you our its it is be on of to in at by as or an a'.split(' '));
/** "port 8080", "port: 8080", "vram = 24 GB", "uses 10 threads" → term → value (number with unit). */
function facts(text) {
  const out = new Map();
  const s = String(text).toLowerCase();
  for (const m of s.matchAll(/\b([a-z][a-z-]{2,24})\b\s*(?:is|=|:|of|at|to)?\s*(\d+(?:[.,]\d+)?)\s*(gb|gib|mb|mib|tb|ms|s|sec|min|h|hz|ghz|mhz|w|v|mm|cm|m|km|%|x|k|tok\/s)?\b/g)) {
    const term = m[1];
    if (STOPW.has(term)) continue;
    const val = `${m[2].replace(',', '.')}${m[3] || ''}`;
    if (!out.has(term)) out.set(term, new Set());
    out.get(term).add(val);
  }
  for (const m of s.matchAll(/\b(\d+(?:[.,]\d+)?)\s*(gb|gib|mb|mib|tb|cores|threads|experts|layers|tokens|ports?)\b/g)) {
    const term = m[2].replace(/s$/, '');
    if (!out.has(term)) out.set(term, new Set());
    out.get(term).add(m[1].replace(',', '.'));
  }
  return out;
}

/**
 * Pairs of related memories (same kind, sharing at least two distinctive words) that give the same term different
 * single values: "port 8080" in one, "port 8081" in the other. Candidates for an owner to resolve; nothing is
 * overwritten automatically.
 */
function contradictions(mems, { max = 30 } = {}) {
  const rows = mems.map((m) => ({ m, f: facts(textOf(m)), w: new Set(String(textOf(m)).toLowerCase().match(/[a-z][a-z0-9-]{3,}/g) || []) }));
  const out = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const A = rows[i], B = rows[j];
      if (A.m.type && B.m.type && A.m.type !== B.m.type) continue;
      let shared = 0;
      for (const w of A.w) if (B.w.has(w) && !STOPW.has(w)) { shared++; if (shared >= 3) break; }
      if (shared < 3) continue;
      for (const [term, va] of A.f) {
        const vb = B.f.get(term);
        if (!vb || va.size !== 1 || vb.size !== 1) continue;
        const [x] = va, [y] = vb;
        if (x !== y) { out.push({ a: A.m.name, b: B.m.name, term, valueA: x, valueB: y }); break; }
      }
      if (out.length >= max) return out;
    }
  }
  return out;
}

/** How far to trust a memory: who it came from, whether an owner wrote or confirmed it, how often it held up. */
function confidenceOf(mem, use = {}) {
  const from = mem.provenance?.from || mem.source || 'duet';
  const kind = mem.provenance?.kind || '';
  let score = from === 'user' || kind === 'you' ? 0.95 : kind === 'memory-file' || kind === 'global-file' ? 0.85 : kind === 'reflection' || kind === 'answer' ? 0.6 : 0.7;
  let basis = from === 'user' || kind === 'you' ? 'written by an owner' : kind ? `from ${from} (${kind})` : `from ${from}`;
  if ((mem.history || []).some((h) => h.by === 'user' || h.by === 'you')) { score = Math.max(score, 0.9); basis += ', confirmed by an owner'; }
  const n = use.count || 0;
  if (n) { score = Math.min(0.99, score + Math.min(0.1, n * 0.01)); basis += `, recalled ${n}x`; }
  return { score: Math.round(score * 100) / 100, basis };
}

module.exports = { scan, contradictions, confidenceOf, facts };
