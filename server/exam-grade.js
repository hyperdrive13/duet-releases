/* Duet benchmark, part 2: grading. Everything is decided by code: no model grades a model. */
import { spawn } from 'node:child_process';

/* The value of a maths answer (LaTeX or plain), or null when it is not one number. */
export function number(s) {
  let t = String(s ?? '').trim().replace(/^\$+|\$+$/g, '').replace(/\\(left|right|displaystyle|,|;|!|:| )/g, '').replace(/\\(d|t)frac/g, '\\frac').replace(/\\boxed\{(.*)\}$/s, '$1').replace(/^[a-zA-Z]\s*=\s*/, '').replace(/(\d)[,\s](?=\d{3}(\D|$))/g, '$1');
  for (let i = 0; i < 6 && /\\(frac|sqrt)/.test(t); i++) t = t.replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '(($1)/($2))').replace(/\\frac\s*(\d)\s*(\d)/g, '($1/$2)').replace(/\\sqrt\s*\{([^{}]*)\}/g, '(($1)^(0.5))').replace(/\\sqrt\s*(\d)/g, '(($1)^(0.5))');
  t = t.replace(/\\pi|π/g, '(3.141592653589793)').replace(/\\(cdot|times)|×|·/g, '*').replace(/√\(?(\d+)\)?/g, '(($1)^(0.5))').replace(/[{}]/g, (c) => (c === '{' ? '(' : ')')).replace(/−/g, '-').replace(/\s+/g, '').replace(/\.$/, '').replace(/([\d)])(?=\()/g, '$1*').replace(/\)(?=\d)/g, ')*').replace(/\^/g, '**');
  if (!t || t.length > 300 || !/^[\d.+\-*/()]+$/.test(t)) return null;
  try { const v = Function(`"use strict";return (${t.replace(/(^|[(*/+-])-(\d+(?:\.\d+)?)\*\*/g, '$1-1*$2**')})`)(); return Number.isFinite(v) ? v : null; } catch { return null; }
}
/* What the reply gives as its answer: the last ANSWER line, else the last box, else its last line. */
export function answerOf(text) {
  const t = String(text || '').replace(/\*\*/g, ''), a = [...t.matchAll(/answer\s*(?:is)?\s*[:：]\s*(.+)/gi)].at(-1)?.[1]; if (a) return a.trim();
  const i = t.lastIndexOf('\\boxed{'); if (i >= 0) { let d = 0; for (let j = i + 6; j < t.length; j++) { if (t[j] === '{') d++; else if (t[j] === '}' && --d === 0) return t.slice(i + 7, j); } }
  return t.trim().split('\n').at(-1)?.trim() || '';
}
const plain = (s) => String(s).toLowerCase().replace(/\\text\{([^}]*)\}/g, '$1').replace(/[`"'“”‘’$*_]/g, '').replace(/[()[\]{}<>]/g, ' ').replace(/\s*([,|=])\s*/g, '$1').replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim();
const box = (s) => { const m = /\\boxed\{(.*)\}/s.exec(s); return m ? m[1] : s; };

/* Runs a function written by a model: its own Node process with no files, network or other programs. */
export function sandbox(js, input = '', ms = 20_000) {
  return new Promise((res) => {
    const env = {}; for (const k of ['SystemRoot', 'PATH', 'TEMP']) if (process.env[k]) env[k] = process.env[k];
    const c = spawn(process.execPath, ['--permission', '--max-old-space-size=1024', '--stack-size=3900', '-e', js], { env, windowsHide: true }); let out = '', err = '';
    const t = setTimeout(() => c.kill(), ms); c.stdout.on('data', (d) => { if (out.length < 5e6) out += d; }); c.stderr.on('data', (d) => { err = (err + d).slice(-600); }); c.stdin.on('error', () => {}); c.on('error', (e) => { clearTimeout(t); res({ out, err: e.message }); }); c.on('close', () => { clearTimeout(t); res({ out, err }); }); c.stdin.end(input);
  });
}
const codeOf = (text) => { const m = [...String(text).matchAll(/```[\w+-]*\n([\s\S]*?)```/g)].map((x) => x[1]); return (m.filter((x) => /solve/.test(x)).at(-1) || m.at(-1) || text).replace(/^\s*(export\s+(default\s+)?|module\.exports\s*=.*$)/gm, ''); };
const toks = (s) => String(s).trim().split(/\s+/).join(' ');
async function coding(q, text) {
  const js = `let b='';process.stdin.on('data',(d)=>b+=d).on('end',()=>{const T=JSON.parse(b);let r=[];try{const console={log(){},error(){}};${codeOf(text)}\n;for(const i of T){const t=Date.now();let o;try{o=String(solve(i))}catch(e){o='\\u0000'+e}r.push([o.length>2e6?'':o,Date.now()-t]);process.stdout.write(JSON.stringify(r.at(-1))+'\\n')}}catch(e){process.stdout.write('"E"\\n')}});`;
  const { out } = await sandbox(js, JSON.stringify(q.tests.map((t) => t[0].replace(/\r/g, ''))), Math.min(120_000, 4000 + q.tests.length * q.limit * 2500)); let ok = 0; const lim = Math.max(2000, q.limit * 2500);   // JavaScript gets 2.5 times the C++ limit
  out.split('\n').filter(Boolean).forEach((l, i) => { try { const [o, ms] = JSON.parse(l); if (q.tests[i] && toks(o).toLowerCase() === toks(q.tests[i][1]).toLowerCase() && ms <= lim) ok++; } catch { /* cut off */ } });
  return { pass: ok === q.tests.length, part: ok / q.tests.length, got: `${ok}/${q.tests.length} tests` };
}
/* IFEval's rules, written from their descriptions. */
const count = (t, w) => (t.toLowerCase().match(new RegExp(`(?<![\\w])${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`, 'g')) || []).length;
const rel = (n, r, k) => (r === 'less than' ? n < k : n >= k);
export const RULES = {
  'punctuation:no_comma': (t) => !t.includes(','),
  'detectable_format:number_highlighted_sections': (t, k) => (t.match(/\*[^\n*]+\*/g) || []).filter((x) => x.replace(/\*/g, '').trim()).length >= k.num_highlights,
  'length_constraints:number_words': (t, k) => rel((t.match(/\w+/g) || []).length, k.relation, k.num_words),
  'length_constraints:number_sentences': (t, k) => rel(t.split(/(?<=[.!?])["')\]]*\s+(?=[A-Z0-9"'(*#-])/).filter((x) => /\w/.test(x)).length, k.relation, k.num_sentences),
  'length_constraints:number_paragraphs': (t, k) => t.split(/\s?\*\*\*\s?/).filter((x) => x.trim()).length === k.num_paragraphs,
  'length_constraints:nth_paragraph_first_word': (t, k) => { const p = t.split(/\n\n/).filter((x) => x.trim()); return p.length === k.num_paragraphs && (p[k.nth_paragraph - 1] || '').trim().replace(/^["'*(]+/, '').split(/\s/)[0].replace(/[^\w'-]/g, '').toLowerCase() === String(k.first_word).toLowerCase(); },
  'keywords:existence': (t, k) => k.keywords.every((w) => t.toLowerCase().includes(w.toLowerCase())), 'keywords:forbidden_words': (t, k) => k.forbidden_words.every((w) => !count(t, w)),
  'keywords:frequency': (t, k) => rel(count(t, k.keyword), k.relation, k.frequency), 'keywords:letter_frequency': (t, k) => rel(t.toLowerCase().split(k.letter.toLowerCase()).length - 1, k.let_relation, k.let_frequency),
  'change_case:english_lowercase': (t) => t === t.toLowerCase(), 'change_case:english_capital': (t) => t === t.toUpperCase(), 'change_case:capital_word_frequency': (t, k) => rel((t.match(/\b[A-Z][A-Z0-9'-]*\b/g) || []).length, k.capital_relation, k.capital_frequency),
  'detectable_content:postscript': (t, k) => new RegExp(k.postscript_marker === 'P.P.S' ? '^\\W*p\\.\\s?p\\.\\s?s' : '^\\W*p\\.\\s?s\\.?', 'im').test(t), 'detectable_content:number_placeholders': (t, k) => (t.match(/\[.*?\]/g) || []).length >= k.num_placeholders,
  'detectable_format:json_format': (t) => { try { JSON.parse(t.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')); return true; } catch { return false; } }, 'detectable_format:title': (t) => (t.match(/<<[^\n]+?>>/g) || []).some((x) => x.replace(/[<>]/g, '').trim()),
  'detectable_format:multiple_sections': (t, k) => (t.match(new RegExp(`\\s?${k.section_spliter}\\s?\\d+\\s?`, 'g')) || []).length >= k.num_sections, 'detectable_format:number_bullet_lists': (t, k) => (t.match(/^\s*(\*[^*\n].*|-.*)$/gm) || []).length === k.num_bullets,
  'startend:end_checker': (t, k) => t.trim().replace(/^"|"$/g, '').toLowerCase().endsWith(k.end_phrase.trim().toLowerCase()), 'startend:quotation': (t) => /^".*"$/s.test(t.trim()) && t.trim().length > 1, 'combination:two_responses': (t) => { const p = t.split('******').filter((x) => x.trim()); return p.length === 2 && p[0].trim() !== p[1].trim(); }
};
export async function grade(suite, q, text) {
  if (!String(text || '').trim()) return { pass: false, got: '(empty)' };
  if (suite === 'coding') return coding(q, text);
  if (suite === 'follow') { const bad = q.rules.filter(([i, k]) => !RULES[i](text, k)).map(([i]) => i.split(':')[1]); return { pass: !bad.length, part: 1 - bad.length / q.rules.length, got: bad.length ? `broke ${bad.join(', ')}` : 'all rules kept' }; }
  const a = box(answerOf(text));
  if (suite === 'math') { const x = number(a.replace(/^\\\(|\\\)$/g, '')), g = number(q.gold); return { pass: x !== null && Math.abs(x - g) <= 1e-6 * Math.max(1, Math.abs(g)), got: a.slice(0, 80) }; }
  if (suite === 'graduate' || suite === 'knowledge') { const m = /^\W*([A-P])\b/.exec(a.replace(/^(option|choice)\s*/i, '').trim().toUpperCase()); return { pass: m?.[1] === q.gold, got: m?.[1] || a.slice(0, 40) }; }
  const x = plain(a), g = plain(q.gold); if (x === g) return { pass: true, got: a.slice(0, 120) };
  const nx = number(a), ng = number(q.gold); if (nx !== null && ng !== null && Math.abs(nx - ng) < 1e-9) return { pass: true, got: a.slice(0, 120) };
  return { pass: suite === 'reasoning' && /^[a-z]$/.test(g) && x.split(' ')[0] === g, got: a.slice(0, 120) };
}
