// The HUD layer (src/renderer/hud.css, hud-ui.js): loaded after the theme, each model channel has its own action,
// a click on a channel works through the same key as under the message box, and nothing moves with reduced motion.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
let failed = 0;
const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) failed++; };
const R = path.join(__dirname, '..', 'src', 'renderer');
const html = fs.readFileSync(path.join(R, 'index.html'), 'utf8');
const css = fs.readFileSync(path.join(R, 'hud.css'), 'utf8');
const js = fs.readFileSync(path.join(R, 'hud-ui.js'), 'utf8');

ok(html.indexOf('href="hud.css"') > html.indexOf('href="cyber.css"'), 'hud.css loads after the cyber theme');
ok(html.indexOf('src="hud-ui.js"') > html.indexOf('src="shell-ui.js"'), 'hud-ui.js loads after the channel keys exist');
for (const m of ['claude', 'gemini', 'chatgpt', 'grok', 'local']) ok(new RegExp(`\\.ch\\[data-ch="${m}"\\]\\.on`).test(css), `${m} has its own action while it works`);
const kf = (css.match(/@keyframes fx-[a-z]+/g) || []);
ok(new Set(kf).size >= 8, `distinct effect animations (${new Set(kf).size})`);
ok(/@media \(prefers-reduced-motion: reduce\)[\s\S]*\.ch-fx[\s\S]*animation: none !important/.test(css), 'reduced motion stops every HUD animation');
ok(/html\.cyber \.ch > \.ch-fx/.test(css), 'the effect layer stays absolutely placed despite the theme\'s .ch > * rule');
ok(!/body::after\s*\{/.test(css.replace(/\/\*[\s\S]*?\*\//g, '')), 'does not take over body::after (the administrator strip)');
ok(!/api\.|ipcRenderer|require\(/.test(js), 'the channel click needs no new powers: it presses the existing key');

// Run hud-ui.js against a tiny fake page: a click on a channel presses its key; a disabled key is not pressed.
const mk = (attrs) => { const ls = {}; const el = { ...attrs, classList: { s: new Set(), toggle(c, on) { on ? this.s.add(c) : this.s.delete(c); }, contains(c) { return this.s.has(c); } }, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener(t, f) { ls[t] = f; }, fire(t, e) { ls[t]?.(e || {}); }, querySelector: () => null, insertAdjacentHTML() { this.fx = true; } }; return el; };
const chs = ['claude', 'local'].map((m) => mk({ dataset: { ch: m } }));
const keys = { claude: mk({ dataset: { k: 'claude' }, disabled: false }), local: mk({ dataset: { k: 'local' }, disabled: true }) };
let pressed = [], toasts = 0;
keys.claude.click = () => pressed.push('claude'); keys.local.click = () => pressed.push('local');
keys.claude.classList.toggle('lit', true);
const doc = { querySelectorAll: () => chs, querySelector: (s) => keys[/data-k="(\w+)"/.exec(s)?.[1]] || null, getElementById: () => ({}) };
vm.runInNewContext(js, { document: doc, MutationObserver: class { observe() {} }, toast: () => toasts++, String });
ok(chs.every((c) => c.fx) && chs.every((c) => c.attrs.role === 'button'), 'every channel gets its effect layer and acts as a button');
chs[0].fire('click'); chs[1].fire('click'); chs[0].fire('keydown', { key: 'Enter', preventDefault() {} });
ok(pressed.join(',') === 'claude,claude', 'click and Enter press the model\'s key; a model that is not set up is not pressed');
ok(toasts === 1, 'and says why instead');
ok(chs[0].classList.contains('picked') && !chs[1].classList.contains('picked'), 'a channel shows it is picked while its key is lit');
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
