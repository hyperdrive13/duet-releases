// duetctl settings: secrets stay hidden and locked; settings that only mention a token or key (counts, a hotkey, a
// weight) are readable and settable. Run: node test/ctlsecrettest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const { makeTools, isSecret } = require(S + 'ctl-tools.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

for (const k of ['hfToken', 'apiKey', 'openaiApiKey', 'githubToken', 'ownerPassword', 'authHeader', 'sessionCookie', 'credentials', 'clientSecret', 'accessTokens'])
  ok(isSecret(k), `${k} is a secret`);
for (const k of ['evaluatorMaxTokens', 'contextBudgetTokens', 'showTokenStats', 'quickKey', 'memoryWeightKeyword', 'backgroundModelSlots'])
  ok(!isSecret(k), `${k} is not a secret`);

const settings = { hfToken: 'hf_example_value', evaluatorMaxTokens: 1024, contextBudgetTokens: 8000 };
const store = { settings, saveSettings: (o) => Object.assign(settings, o) };
const t = makeTools({ store, emit: () => {} }).settings;
ok(t.run({ action: 'get', key: 'evaluatorMaxTokens' }) === '1024', 'a token count can be read');
ok(!/hf_example/.test(t.run({ action: 'get' })) && /evaluatorMaxTokens = 1024/.test(t.run({ action: 'get' })), 'the full list shows counts, never the secret');
ok(t.run({ action: 'get', key: 'hfToken' }).exitCode === 1, 'the secret itself stays hidden');
t.run({ action: 'set', key: 'evaluatorMaxTokens', value: '2048' });
ok(settings.evaluatorMaxTokens === 2048, 'a token count can be set');
ok(t.run({ action: 'set', key: 'hfToken', value: '"x"' }).exitCode === 1 && settings.hfToken === 'hf_example_value', 'the secret stays locked');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
