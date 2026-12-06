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
  if ((m = /Which key does locker (\d+) hold now/.exec(prompt))) {
    const k = m[1]; let w = null;
    for (const x of prompt.matchAll(/[Ll]ocker (\d+) (?:holds|was emptied and now holds) the (\w+) key/g)) if (x[1] === k) w = x[2];
    return 'ANSWER: ' + w;
  }
  if (/^Tools:/.test(prompt)) {
    const req = /Request: (.+)/.exec(prompt)[1]; let x;
    if ((x = /Convert (\d+) (.+?) to (.+)\./.exec(req))) { const u = { kilometres: 'km', miles: 'mi', kilograms: 'kg', pounds: 'lb', 'degrees Celsius': 'c', 'degrees Fahrenheit': 'f' }; return 'ANSWER: ' + JSON.stringify({ tool: 'convert_units', args: { value: +x[1], from: u[x[2]], to: u[x[3]] } }); }
    if ((x = /weather like in (\w+)/.exec(req))) return 'ANSWER: ' + JSON.stringify({ tool: 'get_weather', args: { city: x[1] } });
    if ((x = /Set a (\d+)-minute timer called (\w+)/.exec(req))) return 'ANSWER: ' + JSON.stringify({ tool: 'set_timer', args: { minutes: +x[1], label: x[2] } });
    if ((x = /Look up part (\S+) in/.exec(req))) return 'ANSWER: ' + JSON.stringify({ tool: 'lookup_part', args: { sku: x[1] } });
  }
  if ((m = /^Tasks: (.+)\.\nRules: (.+)\./m.exec(prompt))) {
    const names = m[1].split(', '); const deps = [...m[2].matchAll(/(\w+) must be done before (\w+)/g)].map((x) => [x[1], x[2]]);
    const out = []; const left = new Set(names);
    while (left.size) { const n = [...left].find((x) => !deps.some(([a, b]) => b === x && left.has(a))); out.push(n); left.delete(n); }
    return 'ANSWER: ' + out.join(', ');
  }
  return 'ANSWER: ?';
}

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-'));
  const sandbox = process.platform === 'win32' ? new Sandbox({ dir: path.join(dir, 'sandbox') }) : null;
  const ev = new Evaluator({ dir: path.join(dir, 'evaluator'), sandbox, minSamples: 30 });

  // the memory, tool-use and planning families (scored by code)
  {
    const sx = ev.suite({ level: 3, n: 9, seed: 11, families: ['memory', 'tools', 'planning'] });
    const fams = new Set(sx.items.map((x) => x.family));
    ok(fams.size === 3 && sx.items.every((x) => x.prompt.includes('ANSWER')), 'memory, tool-use and planning items are generated');
    const right = await Promise.all(sx.items.map((x) => ev.scoreItem(x, solve(x.prompt))));
    ok(right.every((x) => x.pass), 'correct answers to them pass');
    const tool = sx.items.find((x) => x.family === 'tools'); const want = JSON.parse(tool.answer);
    ok(!(await ev.scoreItem(tool, 'ANSWER: ' + JSON.stringify({ tool: 'search_web', args: { query: 'x' } }))).pass, 'the wrong tool fails');
    const firstArg = Object.keys(want.args)[0];
    ok(!(await ev.scoreItem(tool, 'ANSWER: ' + JSON.stringify({ tool: want.tool, args: { ...want.args, [firstArg]: typeof want.args[firstArg] === 'number' ? want.args[firstArg] + 1 : 'zzz' } }))).pass, 'the right tool with a wrong argument fails');
    const plan = sx.items.find((x) => x.family === 'planning'); const { names, deps } = JSON.parse(plan.answer);
    const bad = names.slice(); const [d0a, d0b] = deps[0]; bad.splice(bad.indexOf(d0a), 1); bad.push(d0a); // a prerequisite after its dependant
    ok(bad.indexOf(d0a) > bad.indexOf(d0b) && !(await ev.scoreItem(plan, 'ANSWER: ' + bad.join(', '))).pass, 'an order that breaks a rule fails');
    ok(!(await ev.scoreItem(plan, 'ANSWER: ' + names.slice(1).join(', '))).pass, 'an order that skips a task fails');
    const mem = sx.items.find((x) => x.family === 'memory');
    ok(!(await ev.scoreItem(mem, 'ANSWER: nothing')).pass, 'a wrong memory answer fails');
  }
  ok(finalAnswer('thinking...\nANSWER: 42') === '42' && finalAnswer('<think>ANSWER: 1</think>the answer is\nANSWER: **7**') === '7', 'final answer parsed (thinking stripped, markdown removed)');
  const a = ev.suite({ level: 2, n: 12, seed: 7 }), b = ev.suite({ level: 2, n: 12, seed: 7 }), c = ev.suite({ level: 2, n: 12, seed: 8 });
  ok(JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(a.items) !== JSON.stringify(c.items), 'suites are repeatable from a seed and differ across seeds');
  ok(ev.suite({ n: 2 }).seed !== ev.suite({ n: 2 }).seed, 'default seeds are random (unseen items every run)');
  const hard = ev.suite({ level: 6, n: 6, seed: 7, families: ['arithmetic'] }).items[0].prompt.length, easy = ev.suite({ level: 1, n: 6, seed: 7, families: ['arithmetic'] }).items[0].prompt.length;
  ok(hard > easy, 'higher levels are harder (longer arithmetic)');

  const strong = await ev.run({ ask: async (p) => solve(p), level: 2, n: 30, label: 'strong' });
  ok(strong.rate === 1, `a correct solver scores 100% (${strong.passed}/${strong.n}; failures: ${strong.results.filter((x) => !x.pass).map((x) => `${x.family} ${x.detail || ''}`).join(', ')})`);
  ok(strong.byFamily.code?.passed === strong.byFamily.code?.n && strong.byFamily.code.n >= 3, 'code answers pass hidden tests run in the sandbox');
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

    // runs with different family mixes are not compared (old runs used the six original families)
  {
    const mk = (fams) => ({ n: 40, passed: 30, rate: 0.75, level: 2, families: fams });
    ok(ev.compare(mk(null), mk(['arithmetic', 'modpow', 'sorting', 'ordering', 'letters', 'code'])).verdict !== 'inconclusive', 'an old run compares with a run of the same six families');
    ok(ev.compare(mk(null), mk(['arithmetic', 'memory'])).why === 'different test families', 'but not with a run of other families');
  }
  // runs answered with a different budget (thinking or direct, token cap) are not compared
  {
    const ev2 = new Evaluator({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'evb-')), budget: () => 'direct/1024' });
    const right = (p) => { const m = /What is ([\d+\-* ()]+)\?/.exec(p); return m ? `ANSWER: ${Function(`return ${m[1]}`)()}` : 'ANSWER: x'; };
    const r = await ev2.run({ ask: right, n: 3, families: ['arithmetic'] });
    ok(r.budget === 'direct/1024', 'each run records how its answers were produced');
    const mk = (budget) => ({ n: 40, passed: 30, rate: 0.75, level: 2, families: ['arithmetic'], ...(budget ? { budget } : {}) });
    ok(/answered differently/.test(ev2.compare(mk(null), mk('direct/1024')).why), 'a run from before budgets were recorded is not compared with a direct run');
    ok(/answered differently/.test(ev2.compare(mk('think/1024'), mk('direct/1024')).why), 'nor a thinking run with a direct run');
    ok(ev2.compare(mk('direct/1024'), mk('direct/1024')).verdict === 'same', 'the same budget compares');
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
