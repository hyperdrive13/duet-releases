// Station (src/renderer/station-ui.js): wired into the window, driven only by real events, and drawing only while open.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
let failed = 0;
const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) failed++; };
const R = path.join(__dirname, '..', 'src', 'renderer');
const html = fs.readFileSync(path.join(R, 'index.html'), 'utf8');
const src = fs.readFileSync(path.join(R, 'station-ui.js'), 'utf8');
const css = fs.readFileSync(path.join(R, 'cyber.css'), 'utf8');

ok(html.includes('id="openStation"') && html.includes('<script src="station-ui.js"></script>'), 'rail button and script are in the window');
ok(!/ipcRenderer|require\(/.test(src), 'uses only the bridge (api), never ipcRenderer or require');
ok(/api\.onTurnEvent\(/.test(src) && /api\.activity\?\.\(/.test(src), 'listens to the real turn events and reads the live activity list');
ok(/if \(!dlg\.open\) \{ raf = 0; return; \}/.test(src), 'the animation loop stops when the Station is closed');
ok(/escH\(l\.text\)/.test(src) && /escH\(l\.who\)/.test(src), 'log text is escaped');
ok(/\.st-modal/.test(css) && /image-rendering: pixelated/.test(css) && /var\(--neon\)/.test(css), 'styled in the cyber theme');
ok(/@media \(prefers-reduced-motion: reduce\)[^}]*\.ch\.on/.test(css), 'the live channel effects respect reduced motion');
ok(/api\.governance\.hold\(actor\(\), kind/.test(src) && /api\.governance\.release\(actor\(\), kind\)/.test(src), 'gear is real capability: switching it off places a governance hold, on releases it');
ok(/kind: 'network', gear: 'dish'/.test(src) && /kind: 'write', gear: 'files'/.test(src) && /kind: 'exec', gear: 'bench'/.test(src) && /kind: 'agents', gear: 'pods'/.test(src), 'dish = web, cabinet = file writes, workbench = commands, pods = sub-agents');
ok(/ev\.type === 'governance-changed'/.test(src), 'holds placed elsewhere (Galaxy) show in the Station');
ok(/send\.click\(\)/.test(src) && !/api\.(send|startTurn)\(/.test(src), 'comms sends through the normal message box (same chat, keys, tools and approvals)');

// Channel and schedule tasks: no owner's identity (private memories) and no approval prompt that nobody can answer.
const mainSrc = fs.readFileSync(path.join(R, '..', 'main.js'), 'utf8');
const orchSrc = fs.readFileSync(path.join(R, '..', 'orchestrator.js'), 'utf8');
ok(/unattended: true, noActor: true/.test(mainSrc) && /isBackgroundChat\(chat\) \|\| noActor \? null/.test(mainSrc), 'crew tasks (channels, schedules) speak for no owner: no private memories, no owner session kept alive');
ok(/this\.turn\?\.unattended \? async \(\) => false/.test(orchSrc), 'an unattended task never waits on an approval prompt; a step that needs one is declined');
ok(/if \(Array\.isArray\(a\?\.tools\) && !a\.tools\.length\) throw/.test(mainSrc) && /Tick at least one tool/.test(src), 'recruiting with no tools ticked is refused, not turned into every tool');

// Run the module against a tiny fake window to check the event handling.
const els = new Map();
const el = (id) => { if (!els.has(id)) els.set(id, { id, textContent: '', innerHTML: '', classList: { toggle() {} }, addEventListener() {}, querySelector: (s) => el(s.replace('#', '')) }); return els.get(id); };
let turnHandler = null;
const ctx2d = new Proxy({}, { get: (t, k) => (k in t ? t[k] : () => {}), set: (t, k, v) => { t[k] = v; return true; } });
const dialog = { className: '', id: '', innerHTML: '', open: false, querySelector: (s) => (s === '#stCanvas' ? { getContext: () => ctx2d } : el(s.replace('#', ''))), addEventListener() {}, showModal() { this.open = true; }, close() { this.open = false; } };
const sandbox = {
  api: { onTurnEvent: (fn) => { turnHandler = fn; }, activity: async () => [] },
  document: { createElement: () => dialog, body: { appendChild() {} }, getElementById: () => null, documentElement: {} },
  window: {}, getComputedStyle: () => ({ getPropertyValue: () => '' }), requestAnimationFrame: () => 1, cancelAnimationFrame() {},
  Date, Math, String, Object, Map, Array, Number, JSON,
};
vm.runInNewContext(src, sandbox);
ok(typeof turnHandler === 'function' && typeof sandbox.window.stationFeed === 'function', 'subscribes once and exposes the same handler for previews');
const now = Date.now();
turnHandler({ type: 'activity', list: [{ id: 1, model: 'claude', label: 'Claude is writing', startedAt: now }, { id: 2, model: 'local', label: 'Agent scout is working', startedAt: now }] });
turnHandler({ type: 'entry-start', entry: { id: 'e1', model: 'local' } });
turnHandler({ type: 'tool', entryId: 'e1', tool: { id: 't1', name: '<img src=x onerror=alert(1)>', status: 'running' } });
turnHandler({ type: 'activity', list: [] });
dialog.open = true;
sandbox.window.openStation && sandbox.window.openStation();
ok(true, 'activity, tool and end events are handled without errors');
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
