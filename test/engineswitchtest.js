'use strict';
// Engine switching: after the user picks another local engine (Models → Server type → Save), starting the new engine
// must stop the one Duet started before, or both hold the graphics card. Run: node test/engineswitchtest.js
const assert = require('assert');
const { LocalModel } = require('../src/local.js');
let pass = 0, fail = 0; const ok = (c, n) => { c ? pass++ : fail++; console.log((c ? 'ok   ' : 'FAIL ') + n); };

function fakes() {
  const log = [];
  const llama = { up: false, armed: true, manual: () => true, running() { return this.up; }, loaded() { return this.up ? [{ name: 'llama-model' }] : []; },
    async ensure(n) { log.push('llama.ensure ' + n); this.up = true; return 'http://l'; }, async stop() { log.push('llama.stop'); this.up = false; } };
  const ps = { up: false, url: 'http://p', ready: () => true, ours() { return this.up; }, async ensure() { log.push('ps.ensure'); this.up = true; return this.url; }, stop() { log.push('ps.stop'); this.up = false; } };
  const strata = { up: false, preset: null, url: '', contextOf: () => null,
    async ensure(p) { log.push('strata.ensure ' + p); this.up = true; this.preset = p; this.url = 'http://s'; return this.url; },
    async stop() { log.push('strata.stop'); this.up = false; this.preset = null; },
    async running() { return this.up ? [{ name: 'x', state: 'ready' }] : []; }, async presets() { return []; }, installed: () => true };
  return { log, llama, ps, strata };
}

async function scenario(from, to, check) {
  const f = fakes();
  const s = { localKind: from, localModel: 'm' };
  const lm = new LocalModel(() => s, { llama: f.llama, ps: f.ps, strata: f.strata });
  // Pretend the status checks never reach the network.
  lm.status = async () => ({ running: true });
  lm.loaded = async () => [];
  await lm.ensureServer().catch((e) => f.log.push('start error ' + e.message));
  s.localKind = to;
  await lm.ensureServer().catch((e) => f.log.push('start error ' + e.message));
  check(f);
}

(async () => {
  await scenario('llamacpp', 'polystrata', (f) => ok(!f.llama.up, 'llama.cpp -> PolyStrata: llama-server is stopped (' + f.log.join(', ') + ')'));
  await scenario('polystrata', 'llamacpp', (f) => ok(!f.ps.up, 'PolyStrata -> llama.cpp: PolyStrata is stopped (' + f.log.join(', ') + ')'));
  await scenario('llamacpp', 'strata', (f) => ok(!f.llama.up, 'llama.cpp -> Strata: llama-server is stopped (' + f.log.join(', ') + ')'));
  await scenario('strata', 'polystrata', (f) => ok(!f.strata.up, 'Strata -> PolyStrata: Strata is stopped (' + f.log.join(', ') + ')'));
  await scenario('polystrata', 'ollama', (f) => ok(!f.ps.up, 'PolyStrata -> Ollama: PolyStrata is stopped (' + f.log.join(', ') + ')'));
  await scenario('llamacpp', 'llamacpp', (f) => ok(!f.log.includes('llama.stop'), 'same engine again: nothing is stopped (' + f.log.join(', ') + ')'));
  console.log('\n' + pass + ' passed, ' + fail + ' failed');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
