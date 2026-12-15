'use strict';
// prompts.json, keys.json and governance.json that are damaged (power cut mid-save) or saved with a UTF-8 BOM were read
// as empty, and the defaults or the next save wrote over them: saved prompts, API keys and governance state were lost
// with no copy. Run: node test/storeskeeptest.js
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Prompts } = require('../src/prompts.js');
const { Keys } = require('../src/keys.js');
const { Governance } = require('../src/governance.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
console.error = () => {};
const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), n + ' '));
const keptCopy = (d, name, needle) => fs.readdirSync(d).some((n) => n.startsWith(name + '.corrupt-') && fs.readFileSync(path.join(d, n), 'utf8').includes(needle));
const safe = { isEncryptionAvailable: () => true, encryptString: (x) => Buffer.from(x), decryptString: (b) => b.toString() };
const prompts = '[{"name":"mine","description":"","text":"my saved prompt","uses":3}]';
const keys = '{"openai":{"enc":"AAAA","tail":"1234","at":1}}';
const gov = '{"owners":[{"id":"x","name":"keepme","role":"owner"}]}';

// prompts: damaged -> kept aside on startup (starters are written at once)
let d = tmp('prompts dmg'); fs.writeFileSync(path.join(d, 'prompts.json'), prompts.slice(0, -1));
new Prompts(d);
ok(keptCopy(d, 'prompts.json', 'my saved prompt'), 'a damaged prompts.json is kept as prompts.json.corrupt-<time>');
// prompts: BOM -> loaded, not replaced
d = tmp('prompts bom'); fs.writeFileSync(path.join(d, 'prompts.json'), '\uFEFF' + prompts);
const p = new Prompts(d);
ok(p.items.some((x) => x.name === 'mine') || keptCopy(d, 'prompts.json', 'my saved prompt'), 'prompts.json with a UTF-8 BOM keeps its saved prompts');
d = tmp('prompts ok'); fs.writeFileSync(path.join(d, 'prompts.json'), prompts);
ok(new Prompts(d).items.some((x) => x.name === 'mine'), 'a normal prompts.json loads');
d = tmp('prompts none');
ok(new Prompts(d).items.length > 0 && fs.existsSync(path.join(d, 'prompts.json')), 'a missing prompts.json gets the starters');

// keys: damaged, then a new key is saved
for (const [label, text] of [['damaged', keys.slice(0, -1)], ['BOM', '\uFEFF' + keys]]) {
  d = tmp('keys ' + label); fs.writeFileSync(path.join(d, 'keys.json'), text);
  const k = new Keys(d, safe);
  k.set('grok', 'abcd');
  ok(k.data.openai || keptCopy(d, 'keys.json', '"openai"'), 'a ' + label + ' keys.json keeps the saved keys when a new key is saved');
}
d = tmp('keys ok'); fs.writeFileSync(path.join(d, 'keys.json'), keys);
ok(!!new Keys(d, safe).status().openai, 'a normal keys.json loads');

// governance: damaged or BOM -> defaults written on startup
for (const [label, text] of [['damaged', gov.slice(0, -1)], ['BOM', '\uFEFF' + gov]]) {
  d = tmp('gov ' + label); fs.writeFileSync(path.join(d, 'governance.json'), text);
  const g = new Governance({ dir: d });
  ok(g.state.owners.some((o) => o.name === 'keepme') || keptCopy(d, 'governance.json', 'keepme'), 'a ' + label + ' governance.json is not overwritten by the defaults');
}
d = tmp('gov ok'); fs.writeFileSync(path.join(d, 'governance.json'), gov);
ok(new Governance({ dir: d }).state.owners.some((o) => o.name === 'keepme'), 'a normal governance.json loads');

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
