// Curiosity: finding and ranking what is worth investigating (directive section 14). Run: node test/curiositytest.js
const S = require('path').join(__dirname, '..', 'src') + '/';
const fs = require('fs'); const os = require('os'); const path = require('path');
const { Curiosity, defaultSources } = require(S + 'curiosity.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };
const throws = (fn) => { try { fn(); return false; } catch { return true; } };

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'curiosity-'));
  let clock = Date.parse('2026-12-01T10:00:00Z');
  const now = () => clock;

  // ---- the default sources read Duet's own records (stand-ins with the same shape) ----
  const sh = {
    failures: { patterns: () => [
      { name: 'run_command', category: 'environment', count: 7, samples: ['gradle: command not found'], lessons: [] },
      { name: 'fetch_url', category: 'integration', count: 3, samples: ['timeout'], lessons: ['retry with a longer timeout'] },
    ] },
    world: {
      stale: () => [{ subject: 'pc', attribute: 'free disk', value: '120 GB', source: 'system tool', at: clock - 9e8 }],
      accuracy: () => ({ n: 12, hits: 4, rate: 0.33, bySource: { model: { n: 10, hits: 2 }, 'system tool': { n: 2, hits: 2 } } }),
    },
    strategies: { domains: () => ['math'], stats: () => ({ direct: {}, cycle: {} }), shouldStop: (d, s) => (s === 'cycle' ? { stop: true, why: 'cycle failed 5 of the last 6 math items' } : { stop: false }) },
    galaxy: { data: { events: [
      { kind: 'miss', query: 'flash phone firmware', at: '2026-12-01T09:00:00Z' },
      { kind: 'miss', query: 'flash the phone firmware', at: '2026-12-01T09:10:00Z' },
      { kind: 'miss', query: 'flash firmware to phone', at: '2026-12-01T09:20:00Z' },
      { kind: 'use', tool: 'x' },
    ] }, reliability: () => [{ name: 'web_search', uses: 20, successRate: 45 }, { name: 'read_file', uses: 50, successRate: 100 }] },
    objectives: { list: () => [
      { id: 'o1', title: 'Build a phone flashlight app', purpose: 'android phone torch', by: 'creator-a', state: 'queued', priority: 8 },
      { id: 'o2', title: 'Clean logs', by: 'model', state: 'failed', priority: 3, why: 'permission denied' },
    ] },
  };
  const brain = { state: { immune: { contradictions: [{ a: 'home-ip', b: 'network-notes', term: 'router ip', valueA: '192.168.1.1', valueB: '10.0.0.1' }] } } };
  const sources = defaultSources({ sh, brain });
  const cands = sources.flatMap((s) => s.fn());
  const kinds = new Set(cands.map((c) => c.kind));
  ok(['failure', 'contradiction', 'stale', 'prediction', 'missing-capability', 'strategy', 'unreliable-tool', 'failed-objective'].every((k) => kinds.has(k)),
    'gaps come from failures, contradictions, stale facts, poor predictions, missing capabilities, failing strategies, unreliable tools and failed objectives');
  ok(!cands.some((c) => c.kind === 'failure' && /fetch_url/.test(c.key)), 'a failure pattern that already has a lesson is not a gap');
  ok(cands.filter((c) => c.kind === 'missing-capability').length === 1 && /flash/.test(cands.find((c) => c.kind === 'missing-capability').title), 'similar failed galaxy searches are one missing capability');
  ok(!cands.some((c) => c.kind === 'unreliable-tool' && /read_file/.test(c.key)), 'a reliable tool is not a gap');
  ok(cands.every((c) => c.key && c.title && c.why && c.usefulness >= 0 && c.usefulness <= 1 && c.feasibility >= 0 && c.feasibility <= 1 && c.cost >= 0 && c.cost <= 1), 'every candidate has a key, title, reason and 0..1 usefulness, feasibility and cost');
  ok(!cands.some((c) => c.kind === 'prediction' && /system tool/.test(c.key)), 'only sources whose predictions are often wrong are gaps');

  // ---- ranking ----
  const made = [];
  const createObjective = (o) => { const id = `obj-${made.length + 1}`; made.push({ id, ...o }); return { id, state: 'queued' }; };
  let cu = new Curiosity({ dir, now, sources, creatorFocus: () => sh.objectives.list().filter((o) => o.by !== 'model').map((o) => `${o.title} ${o.purpose || ''}`), createObjective });
  const r1 = cu.scan();
  ok(r1.length >= 8 && r1.every((c, i) => i === 0 || r1[i - 1].score >= c.score), 'scan ranks every candidate, best first');
  ok(r1.every((c) => c.novelty === 1), 'everything is novel the first time');
  const flash = r1.find((c) => c.kind === 'missing-capability');
  const strat = r1.find((c) => c.kind === 'strategy');
  ok(flash.priority > 0 && strat.priority === 0, 'a gap that matches what the creators asked for gets creator priority');
  ok(flash.score > strat.score, 'creator priority lifts it above a similar gap nobody asked about');
  ok(r1[0].parts && 'usefulness' in r1[0].parts && 'novelty' in r1[0].parts && 'feasibility' in r1[0].parts && 'cost' in r1[0].parts && 'priority' in r1[0].parts, 'the score explains itself (usefulness, novelty, feasibility, cost, creator priority)');

  clock += 3600e3;
  const r2 = cu.scan();
  ok(r2.find((c) => c.key === flash.key).novelty < 1, 'something seen before and still open is less novel');

  // ---- dismiss and investigate ----
  const top = r2[0];
  ok(throws(() => cu.dismiss('nope', { by: 'model' })), 'dismissing an unknown key is refused');
  cu.dismiss(strat.key, { by: 'creator-a', why: 'not worth it' });
  ok(!cu.scan().some((c) => c.key === strat.key), 'a dismissed gap stays out of the list');
  const inv = cu.investigate(top.key, { by: 'model' });
  ok(inv.objective === 'obj-1' && made[0].by === 'model' && made[0].title && made[0].purpose.includes(top.why) && made[0].success && made[0].stop, 'investigating creates a model objective with purpose, success and stop criteria');
  ok(throws(() => cu.investigate(top.key, { by: 'model' })), 'the same gap is not investigated twice while its objective is open');
  ok(!cu.scan().some((c) => c.key === top.key), 'a gap under investigation leaves the list');

  // ---- restart and auto ----
  cu = new Curiosity({ dir, now, sources, creatorFocus: () => [], createObjective });
  ok(cu.get(top.key)?.objective === 'obj-1' && cu.get(strat.key)?.dismissed, 'dismissals and investigations survive a restart');
  ok(!cu.scan().some((c) => c.key === strat.key || c.key === top.key), 'and still apply after it');

  const auto1 = cu.auto({ mode: 'off' });
  ok(auto1.skipped && made.length === 1, 'auto off proposes nothing');
  const auto2 = cu.auto({ mode: 'propose', openCount: () => 1, minScore: 0 });
  ok(auto2.skipped && /open/.test(auto2.skipped) && made.length === 1, 'auto waits while a curiosity objective is still open');
  const auto3 = cu.auto({ mode: 'propose', openCount: () => 0, minScore: 0 });
  ok(auto3.objective && made.length === 2, 'auto proposes the best gap as an objective when none is open');
  const auto4 = cu.auto({ mode: 'propose', openCount: () => 0, minScore: 0 });
  ok(auto4.skipped && /day/.test(auto4.skipped) && made.length === 2, 'at most one proposal a day');
  clock += 25 * 3600e3;
  const auto5 = cu.auto({ mode: 'propose', openCount: () => 0, minScore: 2 });
  ok(auto5.skipped && /score/.test(auto5.skipped), 'nothing worth enough is not proposed (idle when no useful work exists)');

  // ---- a broken source does not stop the others ----
  const cu2 = new Curiosity({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'curiosity-')), now, sources: [{ id: 'bad', fn: () => { throw new Error('boom'); } }, ...sources], createObjective });
  const r3 = cu2.scan();
  ok(r3.length >= 8 && cu2.status().errors.bad === 'boom', 'a failing source is reported and the others still count');

  // ---- the model's tool ----
  const p = cu2.provider();
  ok(p.defs('head').some((t) => t.name === 'curiosity') && !p.defs('sub').length, 'curiosity is a head-model tool');
  const l = await p.run('curiosity', { action: 'list' }, {});
  ok(/score/.test(l.output) && l.output.split('\n').length >= 3, 'list shows the ranked gaps');
  const d = await p.run('curiosity', { action: 'dismiss', key: r3.at(-1).key, why: 'later' }, {});
  ok(/dismissed/i.test(d.output), 'the model can dismiss a gap with a reason');
  const iv = await p.run('curiosity', { action: 'investigate', key: r3[0].key }, {});
  ok(/objective/i.test(iv.output), 'and turn one into an objective');

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
