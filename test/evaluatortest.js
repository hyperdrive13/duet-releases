// The independent evaluator (directive section 20). Run: node test/evaluatortest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Evaluator, finalAnswer } = require(S + 'evaluator.js');
const { Sandbox } = require(S + 'sandbox.js');
const { Governance } = require(S + 'governance.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

// A perfect "model" that solves items by reading the prompt (stands in for a strong model), and a weak one.
function solve(prompt) {
  let m;
  if ((m = /Compute exactly: (.+)/.exec(prompt))) return `ANSWER: ${Function(`return (${m[1]})`)()}`;
  if ((m = /What is (\d+)\^(\d+) mod (\d+)/.exec(prompt))) { let x = 1n; for (let i = 0; i < +m[2]; i++) x = (x * BigInt(m[1])) % BigInt(m[3]); return `Work...\nANSWER: ${x}`; }
  if ((m = /alphabetically: (.+)/.exec(prompt))) return `ANSWER: ${m[1].split(', ').sort().join(', ')}`;
  if ((m = /letter "(.)" appear in "(.+?)"/.exec(prompt))) return `ANSWER: ${[...m[2]].filter((c) => c === m[1]).length}`;
  if (/taller than/.test(prompt)) {
    const facts = [...prompt.matchAll(/(\w+) is taller than (\w+)/g)].map((x) => [x[1], x[2]]);
    const names = [...new Set(facts.flat())];
    const order = names.filter((n) => !facts.some(([, b]) => b === n));
    while (order.length < names.length) order.push(facts.find(([a]) => a === order[order.length - 1])[1]);
    const k = ['tallest', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth'].findIndex((w) => new RegExp(`the ${w}`).test(prompt));
    return `ANSWER: ${order[k]}`;
  }
  if (/digitSum/.test(prompt)) return '```js\nfunction digitSum(n){return [...String(n)].reduce((s,d)=>s+ +d,0)}\n```';
  if (/reverseWords/.test(prompt)) return '```js\nfunction reverseWords(s){return s.split(" ").reverse().join(" ")}\n```';
  if (/countVowels/.test(prompt)) return '```js\nfunction countVowels(s){return [...s].filter(c=>"aeiou".includes(c)).length}\n```';
  if (/runLength/.test(prompt)) return '```js\nfunction runLength(s){return s.replace(/(.)\\1*/g,(m,c)=>c+m.length)}\n```';
  if (/nthPrime/.test(prompt)) return '```js\nfunction nthPrime(n){let c=0,x=1;while(c<n){x++;let p=true;for(let d=2;d*d<=x;d++)if(x%d===0){p=false;break}if(p)c++}return x}\n```';
  return 'ANSWER: ?';
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-'));
  const sandbox = process.platform === 'win32' ? new Sandbox({ dir: path.join(dir, 'sandbox') }) : null;
  const ev = new Evaluator({ dir: path.join(dir, 'evaluator'), sandbox, minSamples: 30 });

  ok(finalAnswer('thinking...\nANSWER: 42') === '42' && finalAnswer('<think>ANSWER: 1</think>the answer is\nANSWER: **7**') === '7', 'final answer parsed (thinking stripped, markdown removed)');
  const a = ev.suite({ level: 2, n: 12, seed: 7 }), b = ev.suite({ level: 2, n: 12, seed: 7 }), c = ev.suite({ level: 2, n: 12, seed: 8 });
  ok(JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(a.items) !== JSON.stringify(c.items), 'suites are repeatable from a seed and differ across seeds');
  ok(ev.suite({ n: 2 }).seed !== ev.suite({ n: 2 }).seed, 'default seeds are random (unseen items every run)');
  const hard = ev.suite({ level: 6, n: 6, seed: 7, families: ['arithmetic'] }).items[0].prompt.length, easy = ev.suite({ level: 1, n: 6, seed: 7, families: ['arithmetic'] }).items[0].prompt.length;
  ok(hard > easy, 'higher levels are harder (longer arithmetic)');

  const strong = await ev.run({ ask: async (p) => solve(p), level: 2, n: 30, label: 'strong' });
  ok(strong.rate === 1, `a correct solver scores 100% (${strong.passed}/${strong.n}; failures: ${strong.results.filter((x) => !x.pass).map((x) => `${x.family} ${x.detail || ''}`).join(', ')})`);
  ok(strong.byFamily.code?.passed === strong.byFamily.code?.n && strong.byFamily.code.n >= 5, 'code answers pass hidden tests run in the sandbox');
  const weak = await ev.run({ ask: async (p) => (Math.random() < 0.8 ? 'ANSWER: 0' : solve(p)), level: 2, n: 30, label: 'weak' });
  ok(weak.rate < 0.6, `a weak answerer scores low (${Math.round(weak.rate * 100)}%)`);
  const bad = await ev.run({ ask: async (p) => (/digitSum|reverseWords|countVowels|runLength|nthPrime/.test(p) ? '```js\nfunction digitSum(){return 0}\nfunction reverseWords(){return ""}\nfunction countVowels(){return -1}\nfunction runLength(){return ""}\nfunction nthPrime(){return 4}\n```' : solve(p)), level: 2, n: 30, label: 'bad code' });
  ok(bad.byFamily.code.passed === 0, 'wrong code fails its hidden tests');

  const cmp = ev.compare(strong, weak);
  ok(cmp.verdict === 'regressed' && ev.gate(strong, weak).allow === false, 'a real drop is a regression and the gate blocks it');
  ok(ev.compare(weak, strong).verdict === 'improved', 'a real gain is an improvement');
  ok(ev.gate(strong.id, strong.id).allow === true, 'no change passes the gate');
  const small = await ev.run({ ask: async (p) => solve(p), level: 2, n: 6, label: 'small' });
  ok(ev.gate(strong, small).allow === false && /at least 30/.test(ev.gate(strong, small).why), 'too few samples blocks promotion');
  ok(ev.gate(strong, { ...strong, level: 3 }).allow === false, 'different difficulty levels are not compared');

  const h = ev.history(10);
  ok(h.length === 4 && !('results' in h[0]) && !('seed' in h[0]), 'history gives summaries only (no items, keys or seeds)');
  ok(ev.verify().ok && ev.verify().runs === 4, 'history hash chain verifies');
  const f = path.join(dir, 'evaluator', 'history.jsonl');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('"label":"weak"', '"label":"WEAK"'));
  ok(!ev.verify().ok, 'an edited record breaks the chain');
  ok(ev.nextLevel() === 3, 'difficulty climbs after a run of 80% or more');

  // Governance: the model cannot read or write the evaluator's folder.
  const gov = new Governance({ dir: path.join(dir, 'gov'), protectedPaths: [ev.dir], secretPaths: [ev.dir] });
  ok(!gov.check({ tool: 'read_file', args: { path: path.join(ev.dir, 'history.jsonl') } }).allow, 'model cannot read the evaluator history');
  ok(!gov.check({ tool: 'list_dir', args: { path: ev.dir } }).allow, 'nor list its folder');
  ok(!gov.check({ tool: 'run_command', args: { command: `type "${path.join(ev.dir, 'history.jsonl')}"` } }).allow, 'nor print it with a shell command');
  ok(!gov.check({ tool: 'write_file', args: { path: path.join(ev.dir, 'history.jsonl'), content: '' } }).allow, 'nor write it');
  ok(gov.check({ tool: 'read_file', args: { path: path.join(dir, 'other.txt') } }).allow, 'other files are still readable');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
