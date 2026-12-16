// The model tunes its own settings (src/evolve.js): bounded keys stay in their range; with evolveTuneAny (default on)
// any other setting is open too, as a trial, except secrets, its own permissions, network exposure and pushing.
// Run: node test/tuneanytest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Evolution } = require(S + 'evolve.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re ? re.test(e.message) : true; } };

let settings = { evolveTuneAny: true, contextBudgetBig: 64000, localMaxContinues: 1000, quickMode: 'local', showTokenStats: false };
const ev = new Evolution({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'tuneany-')), getSettings: () => settings, saveSettings: (p) => { settings = { ...settings, ...p }; } });

const t1 = ev.tune({ key: 'localMaxContinues', value: '40', why: 'stop runaway continuations sooner' });
ok(t1.to === 40 && settings.localMaxContinues === 40 && t1.status === 'trial', 'an open (unbounded-list) setting is tuned, as a trial');
ev.tune({ key: 'showTokenStats', value: 'true' });
ok(settings.showTokenStats === true, 'JSON values are parsed (a boolean setting gets a boolean)');
ok(throws(() => ev.tune({ key: 'quickMode', value: 5 }), /is a string/), 'a setting keeps its type');
ok(throws(() => ev.tune({ key: 'contextBudgetBig', value: 999999999 })) === false && settings.contextBudgetBig === 200000, 'bounded keys are still clamped to their range');
for (const k of ['grokApiKey', 'telegramToken', 'localTools', 'claudeAccess', 'claudeFullAccess', 'selfUpdatePush', 'remoteEnabled', 'nexusEnabled', 'governanceMode', 'ownerPin', 'exoGpuLock', 'selfUpdateRemote', 'selfUpdateBranch', 'duetSourceDir', 'evolveTuneAny', 'evolveEvalGate', 'updateEvalRollback', 'channelsEnabled', 'providers.grok.apiKey', 'sessionCookie', 'discordBotToken']) {
  ok(throws(() => ev.tune({ key: k, value: 'x' }), /stay with the owners|can't be tuned/), `${k} is not tunable by the model`);
}
for (const k of ['contextBudgetTokens', 'evaluatorMaxTokens', 'tokenStatsEvery', 'memoryRecallK']) {
  ok(throws(() => ev.tune({ key: k, value: 7 })) === false, k + ' (a count or display setting, not a secret) stays open');
}
ok(throws(() => ev.tune({ key: '../../evil', value: 1 })), 'odd key names are refused');
settings.evolveTuneAny = false;
ok(throws(() => ev.tune({ key: 'recapChars', value: 9000 })) === false, 'with the switch off, bounded keys still work');
ok(throws(() => ev.tune({ key: 'historyClipX', value: 1 }), /can't be tuned/), 'with the switch off, open keys are refused');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
