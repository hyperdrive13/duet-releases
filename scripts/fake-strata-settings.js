// Stand-in for src/strata-settings.py (Strata's own Python) in test-strata.js: `read NAME` / `save NAME` (changes on stdin).
// Keeps each preset's saved changes in FAKE_STRATA_DIR/settings-<name>.json.
const fs = require('fs');
const path = require('path');
const [action, name] = process.argv.slice(2);
const file = path.join(process.env.FAKE_STRATA_DIR || '.', `settings-${name.replace(/\W+/g, '_')}.json`);
const saved = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const out = (o) => { process.stdout.write(JSON.stringify(o)); process.exit(o.ok ? 0 : 1); };
if (action === 'read') {
  if (name === 'Missing') out({ ok: false, error: "There is no saved preset called 'Missing'." });
  out({ ok: true, preset: { name, context: 65536, extra: {}, ...saved }, tune: { state: 'done', speeds: [{ label: 'base', tok_s: 148.7 }] },
    rows: [{ name: '--kv', default: 'int8', tuned: 'int8', yours: (saved.extra || {})['--kv'] || '', description: 'memory format', experimental: false, known: true }],
    engineNote: '', engineFlags: ['--kv'], command: 'strata-engine --kv int8', flags: 'strata launch --preset x' });
}
const fdir = process.env.FAKE_STRATA_DIR || '.';
const readOr = (f, d) => { try { return fs.readFileSync(path.join(fdir, f), 'utf8').trim(); } catch { return d; } };
if (action === 'info') out({ ok: true, url: null, key: readOr('key', '') || null, model: 'strata', context: Number(readOr('runcontext', '')) || null, running: true });
if (action === 'catalog') {
  out({ ok: true, computer: 'Test GPU 24 GB · 64 GB RAM', models: [
    { family: 'qwen4-35b-a3b', familyTitle: 'Qwen Qwen4-35B-A3B', model: 'Compact', title: 'Qwen Qwen4-35B-A3B Compact', downloadGb: 34.5, verdict: 'fits', words: 'fits', recommended: true, installed: false, contexts: [32768, 65536, 131072, 262144], maxContext: 131072 },
    { family: 'qwen', familyTitle: 'Qwen3.8-Flash-Next', model: 'Q8_0', title: 'Qwen3.8-Flash-Next Q8_0', downloadGb: 188.2, verdict: 'disk', words: 'Not enough disk space', recommended: false, installed: false, contexts: [32768], maxContext: 131072 },
  ] });
}
let changes = '';
process.stdin.on('data', (d) => (changes += d)).on('end', () => {
  const c = JSON.parse(changes || '{}');
  if (c.kv === 'bogus') out({ ok: false, error: 'kv must be one of int8, q4_0' });
  const target = c.save_as || name;
  delete c.save_as;
  fs.writeFileSync(path.join(process.env.FAKE_STRATA_DIR || '.', `settings-${target.replace(/\W+/g, '_')}.json`), JSON.stringify({ ...saved, ...c }));
  out({ ok: true, saved: target, warnings: [] });
});
