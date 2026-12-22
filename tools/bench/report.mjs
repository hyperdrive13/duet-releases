/* Duet benchmark, part 3: the comparison. Opens the sealed answers, compares models on exactly the same questions, adds the
   published answers of major models to the same maths problems (MathArena), and seals a summary for the owner's page.
     node tools/bench/report.mjs            print and seal the summary
     node tools/bench/report.mjs --regrade  grade the kept answers again first (after a fix in the grader) */
import { unseal, seal, sealed } from '../../server/vault.js';
import { grade } from '../../server/exam-grade.js';

const Q = unseal('bench-questions'), all = Object.entries(Q.suites).flatMap(([s, qs]) => qs.map((q) => ({ ...q, suite: s }))), byId = new Map(all.map((q) => [q.id, q]));
const names = sealed().filter((n) => n.startsWith('bench-') && !['bench-questions', 'bench-summary', 'bench-published'].includes(n));
const runs = names.map((n) => unseal(n));
if (process.argv.includes('--regrade')) for (const [i, r] of runs.entries()) { let ch = 0; for (const [id, a] of Object.entries(r.answers)) { const q = byId.get(id); if (!q || q.suite === 'desk' || !a.text) continue; const g = await grade(q.suite === 'program' ? 'coding' : q.suite === 'long' ? 'fresh' : q.suite, q, a.text); if (g.pass !== a.pass) { ch++; Object.assign(a, { pass: g.pass, part: g.part ?? Number(g.pass), got: g.got }); } } seal(names[i], r); console.log(r.name, 'regraded,', ch, 'changed'); }
const wilson = (k, n) => { if (!n) return [0, 1]; const z = 1.96, p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), e = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [(c - e) / d, (c + e) / d].map((x) => Math.max(0, Math.min(1, x))); };
const pct = (x) => `${Math.round(100 * x)}%`, suites = Object.keys(Q.suites);
const score = (r, ids) => { const o = {}; let mean = 0, m = 0; for (const s of suites) { const a = Object.entries(r.answers).filter(([id, x]) => x.suite === s && (!ids || ids.has(id)) && byId.has(id)); const k = a.filter(([, x]) => x.pass).length; o[s] = { right: k, of: a.length, range: wilson(k, a.length) }; if (a.length) { mean += k / a.length; m++; } } return { suites: o, mean: m ? mean / m : 0, right: Object.values(o).reduce((a, x) => a + x.right, 0), of: Object.values(o).reduce((a, x) => a + x.of, 0) }; };
/* Chance that two models are equally good, from the questions only one of them got right (exact sign test). */
const signP = (a, b) => { const n = a + b, k = Math.min(a, b); if (!n) return 1; let s = 0, c = 1; for (let i = 0; i <= k; i++) { s += c; c = c * (n - i) / (i + 1); } return Math.min(1, 2 * s / 2 ** n); };

const out = { at: new Date().toISOString(), suites: Object.fromEntries(suites.map((s) => [s, Q.suites[s].length])), full: {}, shared: {}, pairs: [], math: {} };
for (const r of runs) out.full[r.name] = { model: r.model || r.kind, kind: r.kind, ...score(r), tokens: Object.values(r.answers).reduce((a, x) => a + (x.tokens || 0), 0), minutes: Math.round(Object.values(r.answers).reduce((a, x) => a + (x.ms || 0), 0) / 60000) };
const cloud = runs.filter((r) => r.kind !== 'local'), common = new Set(all.map((q) => q.id).filter((id) => runs.every((r) => r.answers[id])));
for (const r of runs) out.shared[r.name] = score(r, common);
for (let i = 0; i < runs.length; i++) for (let j = i + 1; j < runs.length; j++) { const ids = Object.keys(runs[i].answers).filter((id) => runs[j].answers[id] && byId.has(id)), a = ids.filter((id) => runs[i].answers[id].pass && !runs[j].answers[id].pass).length, b = ids.filter((id) => !runs[i].answers[id].pass && runs[j].answers[id].pass).length; out.pairs.push({ a: runs[i].name, b: runs[j].name, same: ids.length, onlyA: a, onlyB: b, p: signP(a, b) }); }

/* Published: how often each model solved each of these problems. */
let pub = unseal('bench-published', null);
if (!pub || process.argv.includes('--fetch')) {
  pub = {}; const E = encodeURIComponent, want = ['GPT-5.5 (xhigh)', 'Claude-Opus-4.8 (max)', 'Claude-Opus-4.7 (xhigh)', 'Gemini 3.1 Pro Preview', 'Gemini 3.6 Flash', 'Grok 4.1 Fast (Reasoning)', 'DeepSeek-v4-Pro (Max)', 'Kimi K3 (Think)', 'GLM 5.2', 'Qwen3.5-397b-a17b', 'Qwen3.5-35B-A3B', 'Qwen3-30B-A3B-2507-Think'];
  for (const [tag, id] of [['aime26', 'MathArena/aime_2026_outputs'], ['hmmt26', 'MathArena/hmmt_feb_2026_outputs'], ['apex', 'MathArena/apex-shortlist_outputs']]) for (const m of want) for (let o = 0; o < 400; o += 50) {
    let j = null; for (let k = 0; k < 4 && !j; k++) { try { const r = await fetch(`https://datasets-server.huggingface.co/filter?dataset=${E(id)}&config=default&split=train&where=${E(`"model_name"='${m}'`)}&offset=${o}&length=50`, { signal: AbortSignal.timeout(60_000) }); if (r.ok) j = await r.json(); else if (r.status === 404) break; } catch { /* again */ } if (!j) await new Promise((r) => setTimeout(r, 2500 * (k + 1))); }
    for (const { row } of j?.rows || []) { const q = `math-${tag}-${row.problem_idx}`; ((pub[m] ||= {})[q] ||= []).push(row.correct ? 1 : 0); } if (!j || j.rows.length < 50) break;
  }
  if (Object.keys(pub).length) seal('bench-published', pub);
}
for (const tag of ['aime26', 'hmmt26', 'apex']) {
  const ids = Q.suites.math.filter((q) => q.set === tag).map((q) => q.id), row = {}; for (const [m, a] of Object.entries(pub)) { const x = ids.filter((id) => a[id]?.length); if (x.length > ids.length * 0.6) row[m] = { rate: x.reduce((s, id) => s + a[id].reduce((p, v) => p + v, 0) / a[id].length, 0) / x.length, of: x.length, published: true }; }
  for (const r of runs) { const x = ids.filter((id) => r.answers[id]); if (x.length) row[r.name] = { rate: x.filter((id) => r.answers[id].pass).length / x.length, of: x.length }; }
  out.math[tag] = Object.fromEntries(Object.entries(row).sort((a, b) => b[1].rate - a[1].rate));
}
seal('bench-summary', out);
const line = (n, s) => `${n.padEnd(22)} ${suites.map((k) => (s.suites[k].of ? pct(s.suites[k].right / s.suites[k].of) : '-').padStart(9)).join('')}   mean ${pct(s.mean)}  (${s.right}/${s.of})`;
console.log(`\nEverything each model answered\n${''.padEnd(22)} ${suites.map((s) => s.padStart(9)).join('')}`); for (const [n, s] of Object.entries(out.full)) console.log(line(n, s), ` ${Math.round(s.tokens / 1000)}k tokens, ${s.minutes} min`);
if (cloud.length && common.size) { console.log(`\nOnly the ${common.size} questions all of them answered`); for (const [n, s] of Object.entries(out.shared).sort((a, b) => b[1].mean - a[1].mean)) console.log(line(n, s)); }
console.log('\nHead to head'); for (const p of out.pairs) console.log(`  ${p.a} vs ${p.b}: on ${p.same} questions only ${p.a} right ${p.onlyA}, only ${p.b} right ${p.onlyB}, chance of a tie ${p.p.toFixed(3)}`);
for (const [t, row] of Object.entries(out.math)) { console.log(`\nMaths ${t} (same problems, published by MathArena or measured here *)`); for (const [m, x] of Object.entries(row)) console.log(`  ${pct(x.rate).padStart(5)}  ${m}${x.published ? '' : ' *'} (${x.of})`); }
process.exit(0);
