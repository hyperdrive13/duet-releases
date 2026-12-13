'use strict';
/**
 * Promotion gate for experimental skills and tools (directive A18): something the model made must pass a recorded
 * experiment (src/experiments.js) AND an owner's review before it gets full rights or becomes an approved skill.
 *
 *   toolFlag(tool)            -> 'tool:<name>@v<version>'      (a new version needs a new experiment)
 *   skillFlag(id, checksum)   -> 'skill:<id>@<checksum12>'     (changed files need a new experiment)
 *   experimentPassed(ex, flag) -> { ok, why, id }
 * An experiment counts as passed when it was already promoted past experimental (and not concluded negative), or when
 * it has at least minRuns measured runs at or above the threshold, every mandatory check passed, and a passing
 * independent evaluation. The owner's call to setTrust / approve is the review.
 */
const fs = require('fs');
const path = require('path');
const { STAGES, CHECKS } = require('./experiments');

const toolFlag = (t) => `tool:${t.name}@v${t.version || 1}`;
const skillFlag = (id, checksum) => `skill:${id}@${String(checksum || '').slice(0, 12)}`;

function experimentPassed(ex, flag) {
  const how = `create an experiment with flag "${flag}", record measured runs, pass the ${CHECKS.join('/')} checks and get a passing evaluation`;
  if (!ex || !ex.data) return { ok: false, why: `no experiment store is available, so nothing proves it works: ${how}` };
  const e = ex.data.items.filter((x) => x.flag === flag).at(-1);
  if (!e) return { ok: false, why: `no recorded experiment for ${flag}: ${how}` };
  if (e.outcome === 'negative' || e.outcome === 'inconclusive' || e.state === 'rolled-back') return { ok: false, id: e.id, why: `experiment ${e.id} ended ${e.outcome || e.state}` };
  if (STAGES.indexOf(e.stage) > 0) return { ok: true, id: e.id, why: `experiment ${e.id} was promoted to ${e.stage}` };
  const s = ex.stats(e.id);
  if (s.n < ex.minRuns) return { ok: false, id: e.id, why: `experiment ${e.id} needs at least ${ex.minRuns} measured runs (has ${s.n})` };
  if (s.rate < ex.threshold) return { ok: false, id: e.id, why: `experiment ${e.id} succeeded ${s.ok} of ${s.n}, below the ${Math.round(ex.threshold * 1000) / 10}% threshold` };
  const missing = CHECKS.filter((k) => !e.checks?.[k]?.pass);
  if (missing.length) return { ok: false, id: e.id, why: `experiment ${e.id}: mandatory checks not passed: ${missing.join(', ')}` };
  if (!e.evaluation?.pass) return { ok: false, id: e.id, why: `experiment ${e.id} has no passing independent evaluation` };
  return { ok: true, id: e.id, why: `experiment ${e.id} passed (${s.ok}/${s.n}, checks and evaluation)` };
}

/** A skill is experimental when the model wrote it (taught-by in SKILL.md) or its skill.json says stage experimental. */
function isExperimentalSkill(dir) {
  try { if (/^taught-by\s*:/mi.test(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8').split(/^---\s*$/m)[1] || '')) return true; } catch { /* no SKILL.md */ }
  try { return String(JSON.parse(fs.readFileSync(path.join(dir, 'skill.json'), 'utf8')).stage || '').toLowerCase() === 'experimental'; } catch { return false; }
}

const resolve = (x) => (typeof x === 'function' ? x() : x) || null;

module.exports = { toolFlag, skillFlag, experimentPassed, isExperimentalSkill, resolve };
