/* Duet benchmark, part 1: the questions. Picked once and kept in the sealed vault (server/vault.js), so every model gets
   exactly the same ones and none can read them.

     math       AIME 2026, HMMT Feb 2026 and MathArena Apex shortlist (held after or near these models' training; the
                answers of ~30 major models to the same problems are published: report.mjs uses them)
     graduate   SuperGPQA, hardest level, 3 from each of 13 disciplines, up to 10 choices
     knowledge  MMLU-Pro, 3 from each of 14 subjects, 10 choices
     reasoning  BIG-Bench Extra Hard (mini), 2 from each of its 23 tasks
     coding     Codeforces 2025 problems rated 1500 and up, with their official tests
     follow     IFEval prompts with two or more constraints, checked by code, all or nothing
     fresh      puzzles made here just now by a program (nobody can have trained on them): state tracking, code reading,
                logic, dates, path counting, seating
     long       ~24,000 tokens of log lines: follow one crate through all its moves
     agent      a customer desk with tools, rules, look-alike customers and failing calls; the end state is checked
   Licences: MathArena CC BY-NC-SA 4.0 (kept locally only), SuperGPQA ODC-BY, MMLU-Pro MIT, BBEH and IFEval Apache-2.0,
   Codeforces set CC BY 4.0. GPQA and Humanity's Last Exam need an access request and are not used. */
import { randomInt } from 'node:crypto';
import { number } from '../../server/exam-grade.js';
import { rng, make } from '../../server/exam-items.js';
import { seal, unseal } from '../../server/vault.js';

const DS = 'https://datasets-server.huggingface.co', E = encodeURIComponent;
async function get(url) {
  for (let i = 0; ; i++) {
    try { const r = await fetch(url, { signal: AbortSignal.timeout(60_000), headers: { 'user-agent': 'bench-reader' } }); if (r.ok) return await r.json(); if (i >= 5) throw new Error(`HTTP ${r.status} ${url.slice(0, 160)}`); }
    catch (e) { if (i >= 5) throw e; }
    await new Promise((r) => setTimeout(r, 1500 * 2 ** i));
  }
}
const rows = async (id, config, split, offset, length) => (await get(`${DS}/rows?dataset=${E(id)}&config=${E(config)}&split=${split}&offset=${offset}&length=${length}`)).rows;
const where = async (id, config, split, w, offset = 0, length = 100) => get(`${DS}/filter?dataset=${E(id)}&config=${E(config)}&split=${split}&where=${E(w)}&offset=${offset}&length=${length}`);

async function math() {
  const out = [];
  for (const [id, tag, n] of [['MathArena/aime_2026', 'aime26', 30], ['MathArena/hmmt_feb_2026', 'hmmt26', 33], ['MathArena/apex-shortlist', 'apex', 48]]) {
    let rs = []; try { rs = await rows(id, 'default', 'train', 0, n); } catch (e) { console.log('skipped', id, e.message); }
    for (const { row } of rs) if (number(row.answer) !== null) out.push({ id: `math-${tag}-${row.problem_idx}`, set: tag, ask: `${row.problem}\n\nSolve it. End with one line: ANSWER: <the exact value>`, gold: String(row.answer) });
  }
  return out;
}
async function choices(id, config, split, field, groups, extra, per, r, tag, letter, group) {
  const out = [];
  for (const g of groups) {
    const w = `"${field}"='${g.replace(/'/g, "''")}'${extra}`; const n = (await where(id, config, split, w, 0, 1)).num_rows_total; const used = new Set();
    for (let k = 0; k < per && used.size < n; k++) {
      let o; do { o = r.int(n); } while (used.has(o)); used.add(o);
      const x = (await where(id, config, split, w, o, 1)).rows[0].row, L = 'ABCDEFGHIJKLMNOP';
      out.push({ id: `${tag}-${x[group]}`, set: g, ask: `${x.question}\n\n${x.options.map((t, i) => `${L[i]}. ${t}`).join('\n')}\n\nChoose the one best option. End with one line: ANSWER: <letter>`, gold: x[letter] });
    }
  }
  return out;
}
async function reasoning(r) {
  const all = []; for (let o = 0; o < 4520; o += 100) all.push(...(await rows('BBEH/bbeh', 'default', 'train', o, 100)).filter((y) => Number(y.row.mini) === 1).map((y) => ({ i: y.row_idx, ...y.row })));
  const by = new Map(); for (const x of all) if (x.input.length < 24000) by.set(x.task, [...(by.get(x.task) || []), x]);
  return [...by].flatMap(([t, xs]) => r.mix(xs).slice(0, 2).map((x) => ({ id: `bbeh-${x.i}`, set: t, ask: `${x.input}\n\nEnd with one line: ANSWER: <your answer, in the form the question asks for>`, gold: x.target })));
}
async function coding(r) {
  const ok = [], why = {}, no = (w) => { why[w] = (why[w] || 0) + 1; };
  // the test split first (contests of 2024/25), then random pages of the rest, until there are enough
  const pages = [...Array.from({ length: 47 }, (_, i) => ['test', i * 10]), ...Array.from({ length: 60 }, () => ['train', r.int(7900)])];
  for (const [split, o] of pages) {
    if (ok.filter((x) => x.rating >= 2000).length >= 10 && ok.filter((x) => x.rating < 2000).length >= 10) break;
    let rs = []; try { rs = await rows('open-r1/codeforces', 'verifiable', split, o, 10); } catch { no('page not served'); continue; }
    for (const { row: x, truncated_cells: cut } of rs) {
      if (!(x.rating >= 1500)) { no('too easy'); continue; }
      if (cut?.some((c) => !['editorial', 'generated_checker'].includes(c))) { no('cut off'); continue; }
      if (x.interaction_format || x.generated_checker || x.input_mode !== 'stdio') { no('needs its own checker'); continue; }
      if (!x.official_tests_complete || !x.official_tests?.length) { no('tests incomplete'); continue; }
      if (ok.some((y) => y.id === `cf-${x.id.replace('/', '')}`)) continue;
      if (/(print|output|find|return) any\b|any of them|multiple (answers|solutions|correct)|if there are (several|multiple|many)|absolute or relative error/i.test(`${x.description} ${x.output_format} ${x.note || ''}`)) continue;
      const tests = x.official_tests.filter((t) => t.input.length < 400_000).slice(0, 24); if (tests.length < Math.min(8, x.official_tests.length)) continue;
      ok.push({ id: `cf-${x.id.replace('/', '')}`, set: `rated ${x.rating}`, rating: x.rating, limit: x.time_limit, tests: tests.map((t) => [t.input, t.output]),
        ask: `${x.title}\n\n${x.description}\n\nInput\n${x.input_format}\n\nOutput\n${x.output_format}\n\nExamples\n${(x.examples || []).map((e) => `Input:\n${e.input}\nOutput:\n${e.output}`).join('\n\n')}${x.note ? `\n\nNote\n${x.note}` : ''}\n\nTime limit: ${x.time_limit} s.\n\nWrite the solution as a JavaScript function solve(input) that takes the whole input as one string and returns the whole output as one string. Use BigInt where numbers can pass 2^53. It must be fast enough for the limits. No imports, no reading of stdin. Reply with one code block that holds the complete function.` });
    }
  }
  console.log('coding, left out:', JSON.stringify(why));
  const hard = r.mix(ok.filter((x) => x.rating >= 2000)).slice(0, 10), mid = r.mix(ok.filter((x) => x.rating < 2000)).slice(0, 10);
  return [...mid, ...hard];
}
const DOES = new Set(['punctuation:no_comma', 'detectable_format:number_highlighted_sections', 'length_constraints:number_words', 'length_constraints:number_sentences', 'length_constraints:number_paragraphs', 'length_constraints:nth_paragraph_first_word', 'keywords:existence', 'keywords:forbidden_words', 'keywords:frequency', 'keywords:letter_frequency', 'change_case:english_lowercase', 'change_case:english_capital', 'change_case:capital_word_frequency', 'detectable_content:postscript', 'detectable_content:number_placeholders', 'detectable_format:json_format', 'detectable_format:title', 'detectable_format:multiple_sections', 'detectable_format:number_bullet_lists', 'startend:end_checker', 'startend:quotation', 'combination:two_responses']);
async function follow(r) {
  const all = []; for (let o = 0; o < 541; o += 100) all.push(...(await rows('google/IFEval', 'default', 'train', o, 100)).map((x) => x.row));
  const fit = all.filter((x) => x.instruction_id_list.length >= 2 && x.instruction_id_list.every((i) => DOES.has(i)));
  return r.mix(fit).sort((a, b) => b.instruction_id_list.length - a.instruction_id_list.length).slice(0, 30).map((x) => ({ id: `if-${x.key}`, set: `${x.instruction_id_list.length} rules`, ask: x.prompt, rules: x.instruction_id_list.map((i, k) => [i, x.kwargs[k] || {}]) }));
}

const many = (areas, n, level) => areas.flatMap((a) => Array.from({ length: n }, () => ({ ...make(a, level, randomInt(1, 2 ** 31)), set: a })));
const seed = 20261222, r = rng(seed), out = process.argv.includes('--new') ? {} : unseal('bench-questions', { suites: {} }).suites;
const D = ['Agronomy', 'Economics', 'Education', 'Engineering', 'History', 'Law', 'Literature and Arts', 'Management', 'Medicine', 'Military Science', 'Philosophy', 'Science', 'Sociology'];
const C = ['biology', 'business', 'chemistry', 'computer science', 'economics', 'engineering', 'health', 'history', 'law', 'math', 'other', 'philosophy', 'physics', 'psychology'];
for (const [k, f] of [['fresh', () => many(['state', 'code', 'liars', 'dates', 'paths', 'seating'], 4, 4)], ['program', () => many(['program'], 10, 4)], ['long', () => many(['long'], 6, 4)], ['desk', () => many(['desk'], 10, 4)], ['math', math], ['graduate', () => choices('m-a-p/SuperGPQA', 'default', 'train', 'discipline', D, ` AND "difficulty"='hard'`, 3, r, 'sgpqa', 'answer_letter', 'uuid')],
  ['knowledge', () => choices('TIGER-Lab/MMLU-Pro', 'default', 'test', 'category', C, '', 3, r, 'mmlu', 'answer', 'question_id')], ['reasoning', () => reasoning(r)], ['follow', () => follow(r)], ['coding', () => coding(r)]]) {
  if (out[k] && !process.argv.includes(`--${k}`)) continue;
  try { out[k] = await f(); } catch (e) { console.log('not now:', k, e.message.slice(0, 120)); continue; }
  seal('bench-questions', { seed, made: new Date().toISOString(), suites: out }); console.log(k, out[k].length, [...new Set(out[k].map((x) => x.set))].slice(0, 14).join(' | '));
}
console.log('sealed in the vault:', Object.entries(out).map(([a, b]) => `${a} ${b.length}`).join(', ')); process.exit(0);
