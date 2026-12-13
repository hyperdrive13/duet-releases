// The Hugging Face token is sealed (DPAPI via safeStorage) in settings.json and never in a backup. Run: node test/sealtokentest.js
const fs = require('fs'); const path = require('path');
const { sealSettings, openSettings } = require('../src/store.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const ss = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from('SEAL:' + Buffer.from(s).toString('hex')), decryptString: (b) => { const t = b.toString(); if (!t.startsWith('SEAL:')) throw new Error('bad'); return Buffer.from(t.slice(5), 'hex').toString(); } };
const disk = sealSettings({ hfToken: 'hf_abcdefghijklmnop', theme: 'dark' }, ss);
ok(disk.hfToken === '' && !JSON.stringify(disk).includes('hf_abcdefghijklmnop'), 'no plain-text token on disk');
ok(typeof disk.hfTokenSealed === 'string' && disk.theme === 'dark', 'sealed copy kept, other settings unchanged');
const mem = JSON.parse(JSON.stringify(disk)); ok(openSettings(mem, ss) === true && mem.hfToken === 'hf_abcdefghijklmnop', 'opened in memory for llama.cpp downloads');
ok(!('hfTokenSealed' in sealSettings({ hfToken: '', hfTokenSealed: 'x' }, ss, true)), 'clearing the token removes the sealed copy');
ok(sealSettings({ hfToken: '', hfTokenSealed: 'x' }, ss, false).hfTokenSealed === 'x', 'a sealed copy that could not be opened is kept');
const bad = { hfTokenSealed: Buffer.from('junk').toString('base64') }; ok(openSettings(bad, ss) === false && !bad.hfToken, 'unreadable seal (other user or PC): no token, no crash');
ok(sealSettings({ hfToken: 'x' }, null).hfToken === 'x' && openSettings({}, null) === false, 'without safeStorage: unchanged');
const b = fs.readFileSync(path.join(__dirname, '..', 'src', 'backup.js'), 'utf8'); ok(b.includes("SECRET_SETTINGS = ['hfToken', 'hfTokenSealed']"), 'backups drop the sealed token too');
const s = fs.readFileSync(path.join(__dirname, '..', 'src', 'store.js'), 'utf8'); ok(s.includes('if (file === this.settingsFile) data = sealSettings'), 'every settings write goes through the seal');
const j = fs.readFileSync(path.join(__dirname, '..', 'src', 'jobs.js'), 'utf8'); ok(!/detached: true, stdio: 'ignore', windowsHide: true/.test(j) && /Get-FileHash/.test(j), 'jobs: no detached+windowsHide; command hash-checked');
console.log(pass + ' passed, ' + fail + ' failed'); process.exitCode = fail ? 1 : 0;
