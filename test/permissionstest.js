// Permission and open-file hardening. Run: node test/permissionstest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const { allowPermission, safeToOpen, install, trustedSender, guardIpc } = require(S + 'permissions.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const page = { requestingUrl: 'file:///C:/Program%20Files/Duet/resources/app.asar/src/renderer/index.html', isMainFrame: true };

ok(allowPermission('clipboard-sanitized-write', page), 'Duet page may write the clipboard');
ok(allowPermission('fullscreen', page), 'Duet page may go fullscreen');
for (const p of ['media', 'geolocation', 'notifications', 'clipboard-read', 'midiSysex', 'openExternal', 'pointerLock', 'hid', 'serial', 'usb', 'display-capture', 'unknown'])
  ok(!allowPermission(p, page), p + ' is denied even for the Duet page');
ok(!allowPermission('clipboard-sanitized-write', { requestingUrl: 'about:srcdoc', isMainFrame: false }), 'artifact iframe cannot write the clipboard');
ok(!allowPermission('fullscreen', { requestingUrl: 'file:///x.html', isMainFrame: false }), 'subframes are denied');
ok(!allowPermission('clipboard-sanitized-write', { requestingUrl: 'https://example.com', isMainFrame: true }), 'web pages are denied');
ok(!allowPermission('fullscreen', {}), 'no origin: denied');

ok(safeToOpen('C:\\work\\notes.md').ok, 'a document opens');
ok(safeToOpen('C:\\work\\photo.PNG').ok, 'an image opens');
for (const f of ['C:\\x\\evil.exe', 'C:\\x\\run.CMD', 'C:\\x\\a.bat', 'C:\\x\\s.ps1', 'C:\\x\\s.vbs', 'C:\\x\\s.js', 'C:\\x\\i.msi', 'C:\\x\\l.lnk', 'C:\\x\\u.url', 'C:\\x\\h.hta', 'C:\\x\\evil.exe.', 'C:\\x\\evil.exe  ', 'C:\\x\\r.reg', 'C:\\x\\j.jar', 'C:\\x\\a.scr'])
  ok(!safeToOpen(f).ok, 'refuses ' + JSON.stringify(f));
ok(!safeToOpen('\\\\server\\share\\doc.txt').ok, 'refuses UNC paths');
ok(!safeToOpen('relative\\doc.txt').ok, 'refuses relative paths');
ok(!safeToOpen('').ok && !safeToOpen(null).ok && !safeToOpen(42).ok, 'refuses empty and non-string input');
ok(!safeToOpen('C:\\x\\a.txt\nC:\\x\\b.exe').ok, 'refuses newlines');

const calls = {};
install({ setPermissionRequestHandler: (f) => { calls.req = f; }, setPermissionCheckHandler: (f) => { calls.chk = f; } });
let got = null; calls.req(null, 'media', (v) => { got = v; }, page);
ok(got === false, 'installed request handler denies media');
calls.req(null, 'clipboard-sanitized-write', (v) => { got = v; }, page);
ok(got === true, 'installed request handler allows clipboard write for the page');
ok(calls.chk(null, 'clipboard-sanitized-write', 'file:///', { isMainFrame: true, requestingUrl: page.requestingUrl }) === true, 'check handler allows the page');
ok(calls.chk(null, 'media', 'file:///', { isMainFrame: true }) === false, 'check handler denies media');

const top = { senderFrame: { url: 'file:///C:/app/src/renderer/index.html', parent: null } };
ok(trustedSender(top), 'top-level file:// page is trusted');
ok(!trustedSender({ senderFrame: { url: 'about:srcdoc', parent: {} } }), 'artifact subframe is not trusted');
ok(!trustedSender({ senderFrame: { url: 'https://evil.example/', parent: null } }), 'a page that navigated to the web is not trusted');
ok(!trustedSender({ senderFrame: null }) && !trustedSender({}) && !trustedSender(null), 'missing frame is not trusted');
ok(!trustedSender({ get senderFrame() { throw new Error('disposed'); } }), 'a disposed frame is not trusted');
const reg = {}; const fake = { handle: (c, f) => { reg['h:' + c] = f; }, on: (c, f) => { reg['o:' + c] = f; } };
guardIpc(fake); guardIpc(fake);
fake.handle('x', (_e, a) => a * 2); let onCalls = 0; fake.on('y', () => { onCalls++; });
ok(reg['h:x'](top, 21) === 42, 'guarded handle passes trusted calls through');
let threw = false; try { reg['h:x']({ senderFrame: { url: 'about:srcdoc', parent: {} } }, 1); } catch { threw = true; }
ok(threw, 'guarded handle throws for an untrusted frame');
reg['o:y'](top); reg['o:y']({ senderFrame: { url: 'https://x/', parent: null } });
ok(onCalls === 1, 'guarded on ignores untrusted senders');

console.log(pass + ' passed, ' + fail + ' failed');
process.exitCode = fail ? 1 : 0;
