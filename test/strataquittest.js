'use strict';
// Strata on quit: will-quit stops llama.cpp, PolyStrata and the helper, but not a Strata preset Duet started, so with
// "release on quit" off (or when the release in before-quit takes over 4 s) the Strata server keeps the graphics card.
// Run: node test/strataquittest.js
const fs = require('fs'); const os = require('os'); const path = require('path');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const root = path.join(__dirname, '..');
const main = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
const willQuit = (main.match(/app\.on\('will-quit',[^\n]*/) || [''])[0];
ok(/llama\?\.stopNow\(\)/.test(willQuit) && /polystrata\?\.stop\(\)/.test(willQuit), 'will-quit stops llama.cpp and PolyStrata (sanity)');
ok(/strata\?\.stopNow\(\)/.test(willQuit), 'will-quit also stops a Strata preset Duet started');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strata quit '));
process.env.FAKE_STRATA_DIR = dir;
process.env.FAKE_STRATA_PORT = String(18900 + Math.floor(Math.random() * 90));
process.env.DUET_STRATA_SETTINGS_CMD = path.join(root, 'scripts', 'fake-strata-settings.js');
const FAKE = path.join(root, 'scripts', 'fake-strata.cmd');
const { Strata } = require(path.join(root, 'src', 'strata.js'));
const settings = { localKind: 'strata', localModel: 'Duet Abliterated 128K', strataPath: FAKE };
const strata = new Strata({ getSettings: () => settings });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

(async () => {
  if (process.platform !== 'win32') { console.log('(fake strata.cmd is Windows only)'); }
  else {
    ok(typeof strata.stopNow === 'function', 'Strata has stopNow() for quit');
    if (typeof strata.stopNow === 'function') {
      fs.writeFileSync(path.join(dir, 'presets.json'), JSON.stringify([{ name: 'Duet Abliterated 128K', context: 131072 }]));
      await strata.ensure('Duet Abliterated 128K');
      const st = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
      ok(alive(st.pid), 'the fake Strata server is running (pid ' + st.pid + ')');
      strata.stopNow();
      let gone = false;
      for (let i = 0; i < 100 && !gone; i++) { await sleep(100); gone = !alive(st.pid); }
      ok(gone, 'stopNow() stops the Strata server Duet started');
      if (!gone) { try { process.kill(st.pid); } catch { /* gone */ } }
      const s2 = new Strata({ getSettings: () => settings });
      ok(s2.stopNow() === false, 'stopNow() does nothing when Duet did not start a Strata preset');
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
