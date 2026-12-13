// Duet Matrix identity (side by side with the original Duet) and the crash watchdog standing down. Run: node test/appidtest.js
const fs = require('fs'); const os = require('os'); const path = require('path'); const { spawn } = require('child_process');
const root = path.join(__dirname, '..');
const id = require('../src/appid.js');
const { Watchdog, SCRIPT, SCRIPT_SHA256, shippedScript, scriptOk } = require('../src/watchdog.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const b = JSON.parse(fs.readFileSync(path.join(root, 'build', 'electron-builder.json'), 'utf8'));
  const pk = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  ok(id.NAME === 'Duet Matrix' && b.productName === id.NAME && pk.productName === id.NAME, 'product name is Duet Matrix everywhere');
  ok(b.appId === id.APP_ID && id.APP_ID !== 'app.duet.chat', 'own appId (so its own NSIS GUID and uninstall entry)');
  ok(path.basename(id.dataDir()) === 'Duet Matrix', 'data folder %APPDATA%\\Duet Matrix');
  ok(path.basename(id.originalDataDir()) === 'Duet' && id.originalDataDir() !== id.dataDir(), "original Duet's folder is separate");
  ok(b.nsis.shortcutName === 'Duet Matrix' && /Duet Matrix/.test(b.nsis.uninstallDisplayName) && /Duet-Matrix-Setup/.test(b.nsis.artifactName), 'own shortcuts, uninstall name and installer file');
  ok(b.nsis.deleteAppDataOnUninstall === false, 'uninstall never deletes user data');
  const pub = [].concat(b.publish)[0];
  ok(pub.channel === id.UPDATE_CHANNEL && pub.owner === 'hyperdrive13' && pub.repo === 'duet-releases', 'own update channel on the fork');
  const upd = fs.readFileSync(path.join(root, 'src', 'updater.js'), 'utf8');
  ok(/autoUpdater\.channel = require\('\.\/appid'\)\.UPDATE_CHANNEL/.test(upd) && /allowDowngrade = false/.test(upd), 'updater uses the matrix channel, no downgrades');
  const main = fs.readFileSync(path.join(root, 'src', 'main.js'), 'utf8');
  ok(/app\.setName\(require\('\.\/appid'\)\.NAME\)/.test(main) && !/app\.setName\('Duet'\)/.test(main), 'main sets the Duet Matrix name (userData and lock follow it)');
  const nsh = fs.readFileSync(path.join(root, b.nsis.include), 'utf8');
  ok(/customCheckAppRunning/.test(nsh) && /\$INSTDIR\\uninstalling/.test(nsh) && /taskkill\.exe" \/F \/T \/IM "\$\{PRODUCT_FILENAME\}\.exe"/.test(nsh), 'installer leaves the stop marker, then closes Duet Matrix and its tree');
  ok(/customInstall[\s\S]*Delete "\$INSTDIR\\uninstalling"/.test(nsh), 'installer removes the marker after installing');
  ok(!/"Duet\.exe"/.test(nsh.replace(/^;.*$/gm, '')), 'installer never closes the original Duet.exe');
  const shipped = path.join(root, 'build', 'extra', 'duet-watchdog.ps1');
  ok(fs.readFileSync(shipped, 'utf8') === SCRIPT, 'build/extra/duet-watchdog.ps1 is exactly the built-in script');
  ok(b.extraResources.some((e) => e.from === 'build/extra/duet-watchdog.ps1' && e.to === 'duet-watchdog.ps1'), 'it ships in resources');
  ok(scriptOk(shipped) && SCRIPT_SHA256.length === 64, 'hash matches');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wdid-'));
  const bad = path.join(tmp, 'bad.ps1'); fs.writeFileSync(bad, SCRIPT + '\nStart-Process calc'); ok(!scriptOk(bad), 'a changed script is refused');
  ok(!scriptOk(path.join(tmp, 'none.ps1')), 'a missing script is refused');
  let launched = 0; const wdBad = new Watchdog({ dir: tmp, pid: 1, script: bad, launch: async () => { launched++; return 9; } });
  ok((await wdBad.watch()) === 0 && launched === 0, 'watch() does not start a changed script');
  fs.writeFileSync(path.join(tmp, 'duet-watchdog.ps1'), 'old');
  let cmdSeen = '';
  const wdOk = new Watchdog({ dir: tmp, pid: 2, launch: async (cmd) => { cmdSeen = cmd; return 7; } });
  ok((await wdOk.watch()) === 7 && cmdSeen.includes(shippedScript()) && !fs.existsSync(path.join(tmp, 'duet-watchdog.ps1')), 'runs the shipped copy; old data-folder script removed');
  ok(new Watchdog({ dir: tmp, exe: 'C:\\x\\Duet Matrix.exe' }).name === 'Duet Matrix', 'watches for "Duet Matrix" processes, not the original "Duet"');
  if (process.platform === 'win32') {
    const appDir = path.join(tmp, 'app dir'); fs.mkdirSync(appDir);
    const exe = path.join(appDir, 'fakeapp.exe'); fs.copyFileSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), exe);
    const launch = async (cmd) => spawn(cmd, { shell: true, windowsHide: true, stdio: 'ignore' }).pid;
    const run = async (label, prep) => {
      const mark = path.join(tmp, label + '.txt');
      const stand = spawn('ping', ['-n', '60', '127.0.0.1'], { windowsHide: true, stdio: 'ignore' });
      const wd = new Watchdog({ dir: tmp, pid: stand.pid, exe, args: ['/c', 'echo x>>"' + mark + '"'], launch, name: 'no-such-app-' + label });
      wd.begin(); await wd.watch(); await sleep(2500); prep(); stand.kill(); await sleep(9000);
      return fs.existsSync(mark);
    };
    ok(await run('crash', () => {}), 'control: a crash is restarted');
    ok(!(await run('uninstall', () => fs.writeFileSync(path.join(appDir, 'uninstalling'), 'installer'))), 'with the installer marker: not restarted');
    fs.rmSync(path.join(appDir, 'uninstalling'), { force: true });
    ok(!(await run('gone', () => fs.rmSync(exe, { force: true }))), 'app removed: not restarted');
  }
  console.log(pass + ' passed, ' + fail + ' failed'); process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
