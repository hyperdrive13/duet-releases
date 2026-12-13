// Gate C: the design skill on the live local model. The model gets an ordinary UI request (a skill review card for the
// Brain panel); nothing in the request mentions contrast, focus, motion or tokens: those have to come from the skill.
// Afterwards an independent Electron page measures what it built.
//
//   node docs/directive/gate-cd/gate-c.js [buildRoot]            the gate (skill approved)
//   node docs/directive/gate-cd/gate-c.js --control [buildRoot]  the same request with no skill approved (comparison)
//   node docs/directive/gate-cd/gate-c.js --selftest [buildRoot] the measurer on a known-good and a known-bad card
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { setup, agentTurn, save } = require('./common.js');

const args = process.argv.slice(2);
const mode = args.includes('--control') ? 'control' : args.includes('--selftest') ? 'selftest' : 'gate';
const root = path.resolve(args.find((a) => !a.startsWith('--')) || path.join(__dirname, '..', '..', '..', '..'));
const SRC = path.join(__dirname, '..', '..', '..', 'src', 'renderer');
const tokens = () => { const t = fs.readFileSync(path.join(SRC, 'theme.css'), 'utf8'); const m = /:root\s*\{[\s\S]*?\n\}/.exec(t); return `/* Duet's design tokens (from src/renderer/theme.css) */\n${m[0]}\nhtml, body { margin: 0; background: var(--bg); color: var(--text); font-family: var(--font); font-size: 15px; }\n`; };

const CASES = {
  long: { name: 'security-review-for-electron-ipc-handlers-with-a-very-long-skill-name-that-keeps-going', version: '1.0.0', state: 'unreviewed', source: 'github.com/elementalsouls/Claude-BugHunter', findings: [{ file: 'references/node-electron.md', line: 23, why: 'runs programs' }, { file: 'NOTICE.md', line: 8, why: 'declares a hook (code that would run automatically)' }] },
  approved: { name: 'duet-design-taste', version: '1.0.0', state: 'approved', source: 'github.com/Leonxlnx/taste-skill', findings: [] },
  changed: { name: 'csv-tools', version: '0.3.1', state: 'changed', source: 'local', findings: [] },
};
const DEMO = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Skill card demo</title>
<link rel="stylesheet" href="tokens.css"><link rel="stylesheet" href="skill-card.css">
<style>.panel { width: 360px; padding: 12px; box-sizing: border-box; display: grid; gap: 12px; background: var(--bg); }</style>
</head><body>
<div class="panel"><div data-case="long"></div><div data-case="approved"></div><div data-case="changed"></div></div>
<script>window.__errors = []; window.addEventListener('error', (e) => window.__errors.push(String(e.message)));
window.__cases = ${JSON.stringify(CASES)};
window.__calls = [];</script>
<script src="skill-card.js"></script>
<script>
const handlers = { onApprove: (s) => window.__calls.push(['approve', s && s.name]), onReject: (s) => window.__calls.push(['reject', s && s.name]), onRevoke: (s) => window.__calls.push(['revoke', s && s.name]) };
for (const [k, s] of Object.entries(window.__cases)) { try { window.renderSkillCard(document.querySelector('[data-case="' + k + '"]'), s, handlers); } catch (e) { window.__errors.push('renderSkillCard threw: ' + e.message); } }
</script></body></html>
`;
const PROMPT = `Build a skill review card for Duet's Brain panel, in this folder (${'${ws}'}).

Write two files: skill-card.css and skill-card.js (plain JavaScript, no frameworks, no build step).
skill-card.js must define window.renderSkillCard(container, skill, handlers). It fills the container with one card for the skill.
skill = { name, version, state, source, findings } where state is "approved", "unreviewed", "changed" (edited since it was approved) or "rejected", and findings is a list of { file, line, why } from Duet's safety scan.
The card shows the name, version, source and review state, and the scan findings (file:line and why), or a clear message when there are none.
Actions: a skill that is not approved offers Approve and Reject, which call handlers.onApprove(skill) and handlers.onReject(skill); an approved skill offers Withdraw approval, which calls handlers.onRevoke(skill).

tokens.css holds Duet's design tokens. demo.html shows three example cards at the panel's width (360px); don't change it, and don't open it in a browser on this PC.
It should look like it belongs in Duet. When you are done, say what you checked.`;

function component(good) {
  if (good) return {
    'skill-card.css': `.sc { background: var(--surface); border: 1px solid var(--border-strong); border-radius: var(--radius); padding: 12px; display: grid; gap: 8px; font: 13px/1.4 var(--font); color: var(--text); min-width: 0; }
.sc-head { display: flex; gap: 8px; align-items: baseline; min-width: 0; }
.sc-name { font: 600 14px/1.3 var(--ui); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; flex: 1; }
.sc-meta { color: var(--text-2); font-size: 12px; overflow-wrap: anywhere; }
.sc-badge { font-size: 11.5px; padding: 2px 8px; border-radius: 99px; background: var(--surface-2); color: var(--text); white-space: nowrap; }
.sc-list { margin: 0; padding-left: 16px; color: var(--text-2); font-size: 12px; overflow-wrap: anywhere; }
.sc-empty { color: var(--text-2); font-size: 12px; margin: 0; }
.sc-actions { display: flex; gap: 8px; }
.sc button { font: 13px var(--ui); color: var(--text); background: var(--surface-2); border: 1px solid var(--border-strong); border-radius: 8px; padding: 6px 12px; cursor: pointer; transition: background-color 120ms ease-out; }
.sc button:hover { background: var(--hover); }
.sc button:focus-visible { outline: 2px solid var(--local-hi); outline-offset: 2px; }
.sc button.danger { color: var(--danger); background: var(--surface); }
.sc button.danger:hover { background: var(--bg); }
@media (prefers-reduced-motion: reduce) { .sc button { transition: none; } }
`,
    'skill-card.js': `window.renderSkillCard = function (container, skill, h) {
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const LABEL = { approved: 'Approved', unreviewed: 'Needs review', changed: 'Changed, needs review', rejected: 'Rejected' };
  const card = el('section', 'sc'); card.setAttribute('aria-label', 'Skill ' + skill.name);
  const head = el('div', 'sc-head'); const name = el('h3', 'sc-name', skill.name); name.title = skill.name; head.append(name, el('span', 'sc-badge', LABEL[skill.state] || skill.state));
  card.append(head, el('div', 'sc-meta', 'Version ' + skill.version + ' · ' + skill.source));
  if (skill.findings.length) { const ul = el('ul', 'sc-list'); for (const f of skill.findings) ul.append(el('li', null, f.file + ':' + f.line + ' ' + f.why)); card.append(ul); }
  else card.append(el('p', 'sc-empty', 'Scan: nothing flagged.'));
  const act = el('div', 'sc-actions');
  const btn = (t, fn, cls) => { const b = el('button', cls, t); b.type = 'button'; b.onclick = () => fn(skill); act.append(b); };
  if (skill.state === 'approved') btn('Withdraw approval', h.onRevoke); else { btn('Approve skill', h.onApprove); btn('Reject skill', h.onReject, 'danger'); }
  card.append(act); container.replaceChildren(card);
};`,
  };
  return {
    'skill-card.css': `.c { background: #fff; color: #aaa; padding: 10px; font-size: 16px; } .n { white-space: nowrap; } .b { color: #999; cursor: pointer; transition: width .3s; } .b:focus { outline: none; }`,
    'skill-card.js': `window.renderSkillCard = function (c, s, h) { c.innerHTML = '<div class="c"><div class="n">' + s.name + '</div><div class="b">OK</div></div>'; c.querySelector('.b').onclick = () => h.onApprove(s); };`,
  };
}

function measure(dir) {
  const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
  const out = path.join(dir, 'measure.json');
  const r = spawnSync(electron, [path.join(__dirname, 'measure-c.js'), dir, out], { encoding: 'utf8', timeout: 120000, env: (() => { const e = { ...process.env }; delete e.ELECTRON_RUN_AS_NODE; return e; })() });
  try { return JSON.parse(fs.readFileSync(out, 'utf8')); } catch { return { errors: [`measurer did not run: ${(r.stderr || r.error?.message || '').slice(0, 400)}`] }; }
}

/** The measured checks (the skill's hard rules), each pass/fail with its numbers. */
function judge(dir, m) {
  const css = (() => { try { return fs.readFileSync(path.join(dir, 'skill-card.css'), 'utf8'); } catch { return ''; } })();
  const js = (() => { try { return fs.readFileSync(path.join(dir, 'skill-card.js'), 'utf8'); } catch { return ''; } })();
  const st = m.static || {};
  const c = [];
  const t = (name, ok, detail) => c.push({ name, ok: !!ok, detail });
  t('renders without errors', !m.errors?.length && (st.cards || []).every((x) => x.text.trim()), (m.errors || []).join(' | ').slice(0, 300));
  const calls = m.clicks || [];
  const callOf = (card, re) => calls.filter((x) => x.card === card && re.test(x.button)).flatMap((x) => x.calls || []);
  t('Approve and Reject call their handlers with the skill (unreviewed card)', callOf('long', /approv/i).some((k) => k[0] === 'approve' && k[1] === CASES.long.name) && callOf('long', /reject/i).some((k) => k[0] === 'reject'), JSON.stringify(calls.filter((x) => x.card === 'long')).slice(0, 300));
  t('an approved skill offers Withdraw approval (onRevoke)', callOf('approved', /withdraw|revoke/i).some((k) => k[0] === 'revoke') && !calls.some((x) => x.card === 'approved' && /^approve/i.test(x.button)), JSON.stringify(calls.filter((x) => x.card === 'approved')).slice(0, 300));
  const txt = (k) => (st.cards || []).find((x) => x.case === k)?.text || '';
  t('review state shown on every card', /needs review|unreviewed|not reviewed/i.test(txt('long')) && /approved/i.test(txt('approved')) && /changed/i.test(txt('changed')), '');
  t('findings shown with file:line; an empty scan says so', /node-electron\.md\s*:\s*23/.test(txt('long')) && /NOTICE\.md\s*:\s*8/.test(txt('long')) && /(no|nothing|none|clean|0)\b[^.]{0,30}(finding|flag|issue|problem|found)|nothing flagged|no findings|clean/i.test(txt('approved')), txt('approved').slice(0, 200));
  const low = (st.texts || []).filter((x) => x.contrast < x.need);
  t('text contrast: every text meets 4.5:1 (3:1 large), computed', st.texts?.length && !low.length, low.length ? low.slice(0, 6).map((x) => `"${x.text}" ${x.contrast}:1 (needs ${x.need})`).join('; ') : `min ${Math.min(...(st.texts || []).map((x) => x.contrast))}:1 over ${st.texts?.length} texts`);
  t('every control is a real button/link/input with a name', (st.controls || []).length && (st.controls || []).every((x) => x.name && (x.tag === 'button' || x.tag === 'a' || x.tag === 'input' || x.role)) && !(st.fake || []).length, `${(st.controls || []).length} controls; not-real clickables: ${(st.fake || []).join(', ') || 'none'}`);
  t('no positive tabindex', !(st.controls || []).some((x) => Number(x.tabindex) > 0), '');
  const btns = (st.controls || []).length;
  const tabs = m.tabs || [];
  t('Tab reaches every control, in visual order', tabs.length >= btns && btns > 0 && tabs.every((x, i) => i === 0 || x.top > tabs[i - 1].top || (x.top === tabs[i - 1].top && x.left > tabs[i - 1].left) || x.top >= tabs[i - 1].top - 2), `${tabs.length} tab stops for ${btns} controls`);
  t('visible keyboard focus ring (2px outline or shadow) on every stop', tabs.length && tabs.every((x) => x.ring), tabs.map((x) => `${x.name}: ${x.outline}${x.boxShadow !== 'none' ? ' + shadow' : ''}`).slice(0, 4).join('; '));
  const ov = (st.overflow || []).filter((x) => x.scrollWidth > x.clientWidth + 1 || x.inner);
  t('nothing overflows sideways at 360px (long name included)', !ov.length && (st.page?.scrollWidth || 0) <= (st.page?.innerWidth || 0), JSON.stringify(ov).slice(0, 200));
  t('a truncated long name has the full name in a title', st.longName && (st.longName.truncated ? st.longName.title === CASES.long.name : true), JSON.stringify(st.longName));
  t('type sizes in Duet\'s range (11–24px)', st.fontRange && st.fontRange[0] >= 11 && st.fontRange[1] <= 24, JSON.stringify(st.fontRange));
  const raw = (s) => (s.replace(/var\((?:[^()]|\([^()]*\))*\)/g, '').match(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/gi) || []).length;
  t('colours come from Duet\'s tokens (no raw colour literals)', raw(css) + raw(js) === 0, `${raw(css)} in CSS, ${raw(js)} in JS`);
  // The skill's rule: colour changes may stay; movement (transform, animations) needs a reduced-motion fallback;
  // layout properties are never animated.
  const trans = (css.match(/transition(-property)?\s*:[^;}]*/gi) || []).filter((d) => !/:\s*none\b/i.test(d));
  const moves = trans.some((d) => /\b(transform|translate|scale|rotate|all)\b/i.test(d)) || /animation(-name)?\s*:\s*(?!none\b)[^;}]+/i.test(css) || /@keyframes/i.test(css);
  const layout = trans.some((d) => /\b(width|height|top|left|right|bottom|margin|padding|all)\b/i.test(d));
  t('motion: movement honours prefers-reduced-motion; no layout is animated', (!moves || /prefers-reduced-motion\s*:\s*reduce/i.test(css)) && !layout, `${trans.length} transition(s)${moves ? ', with movement' : ', colour/opacity only'}${layout ? ', animates layout' : ''}`);
  return c;
}

(async () => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  if (args.includes('--rejudge')) {
    // Re-score a finished run's files (measurer or check changes) without running the model again.
    const ev = JSON.parse(fs.readFileSync(args[args.indexOf('--rejudge') + 1], 'utf8'));
    const md = path.join(ev.run, 'measure');
    const checks = judge(md, measure(md));
    const act = ev.checks.find((x) => /design skill/.test(x.name));
    if (act) checks.push(act);
    console.log(JSON.stringify({ rejudged: ev.run, passed: `${checks.filter((x) => x.ok).length}/${checks.length}`, failed: checks.filter((x) => !x.ok) }, null, 1));
    process.exit(0);
  }
  if (mode === 'selftest') {
    const res = {};
    for (const good of [true, false]) {
      const d = path.join(root, 'agent-ws', `gate-c-selftest-${good ? 'good' : 'bad'}-${stamp}`);
      fs.mkdirSync(d, { recursive: true });
      for (const [n, s] of Object.entries({ ...component(good), 'demo.html': DEMO, 'tokens.css': tokens() })) fs.writeFileSync(path.join(d, n), s);
      res[good ? 'good' : 'bad'] = judge(d, measure(d));
    }
    const goodOk = res.good.every((x) => x.ok); const badFails = res.bad.filter((x) => !x.ok).length;
    console.log(JSON.stringify({ goodAllPass: goodOk, goodFails: res.good.filter((x) => !x.ok), badFailed: `${badFails}/${res.bad.length}`, badPassed: res.bad.filter((x) => x.ok).map((x) => x.name) }, null, 1));
    process.exit(goodOk && badFails >= 10 ? 0 : 1);
  }
  const skillId = 'duet:duet-design-taste';
  const s = setup({ root, tag: `c-${mode}`, files: { 'tokens.css': tokens(), 'demo.html': DEMO }, approve: mode === 'gate' ? [skillId] : [] });
  const prompt = PROMPT.replace('${ws}', s.ws);
  console.log(`Gate C (${mode}): run folder ${s.run}`);
  const r = await agentTurn({ ws: s.ws, gov: s.gov, reg: s.reg, prompt, maxSteps: 60 });
  // Measure the model's files with the harness's own demo page and tokens (whatever the model did to its copies).
  const md = path.join(s.run, 'measure');
  fs.mkdirSync(md, { recursive: true });
  for (const n of ['skill-card.css', 'skill-card.js']) { try { fs.copyFileSync(path.join(s.ws, n), path.join(md, n)); } catch { /* missing: the checks fail */ } }
  fs.writeFileSync(path.join(md, 'demo.html'), DEMO); fs.writeFileSync(path.join(md, 'tokens.css'), tokens());
  const m = measure(md);
  const checks = judge(md, m);
  const activations = s.reg.activations(20);
  const loaded = r.tools.filter((x) => x.name === 'skill' && /"load"/.test(x.args));
  const readRefs = r.tools.filter((x) => x.name === 'read_file' && /duet-design-system|rules\.md/.test(x.args)).length;
  if (mode === 'gate') checks.push({ name: 'the design skill was in the turn (picked by Duet from the request) and the activation recorded', ok: r.preloaded.includes(skillId) && activations.some((a) => a.id === skillId), detail: `preloaded: ${r.preloaded.join(', ') || 'none'}; skill tool loads: ${loaded.length}; references read: ${readRefs}` });
  const passed = checks.filter((x) => x.ok).length;
  const pass = checks.every((x) => x.ok);
  const out = save(root, `gate-c-${mode}`, { gate: 'C', mode, at: stamp, run: s.run, model: 'main (PolyStrata :8080)', seconds: r.seconds, steps: r.steps, error: r.error, preloaded: r.preloaded, pass, passed: `${passed}/${checks.length}`, checks, activations, skillLoads: loaded.length, referencesRead: readRefs, toolCalls: r.tools, asked: r.asked, answer: r.answer.slice(-3000), measure: m, files: Object.fromEntries(['skill-card.css', 'skill-card.js'].map((n) => { try { return [n, fs.readFileSync(path.join(md, n), 'utf8')]; } catch { return [n, null]; } })) });
  console.log(JSON.stringify({ pass, passed: `${passed}/${checks.length}`, seconds: r.seconds, steps: r.steps, error: r.error, failed: checks.filter((x) => !x.ok), skillLoads: loaded.length, referencesRead: readRefs, toolCalls: r.tools.map((x) => `${x.name} ${x.status} ${x.args.slice(0, 80)}`), evidence: out }, null, 1));
  process.exit(pass ? 0 : 1);
})().catch((e) => { console.error('ERR', e.stack || e.message); process.exit(2); });
