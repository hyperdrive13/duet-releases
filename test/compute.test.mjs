/* Compute capacity (server/compute.js): what a node reports so a controller can place models on it,
   where a model of a given size would live, and split-shard sizes. No GPU needed. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { computeCaps, fitModel, modelBytes } from '../server/compute.js';

let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log('ok -', name); };

t('caps report cpu, ram, disk and a model-size ceiling', () => {
  const c = computeCaps(os.tmpdir());
  assert.ok(c.cpu.threads >= 1);
  assert.ok(c.ram_gb >= 1 && c.ram_free_gb >= 0 && c.ram_free_gb <= c.ram_gb + 1);
  assert.ok(Array.isArray(c.gpus));
  assert.ok(c.fits_model_gb >= 0);
  assert.ok(c.disk_free_gb === null || c.disk_free_gb >= 0);
});

t('fit: vram, vram+ram (CPU tier), vram+ram+nvme, too big without AVX2', () => {
  const caps = { gpus: [{ vram_gb: 8 }], ram_free_gb: 40 };
  assert.equal(fitModel(5 * 2 ** 30, caps).where, 'vram');
  assert.equal(fitModel(20 * 2 ** 30, caps).where, 'vram+ram');
  assert.equal(fitModel(60 * 2 ** 30, caps).where, 'vram+ram+nvme');
  assert.equal(fitModel(60 * 2 ** 30, { ...caps, cpu: { avx2: false } }).where, 'too-big');
  assert.equal(fitModel(20 * 2 ** 30, { gpus: [], ram_free_gb: 30 }).where, 'vram+ram');
});

t('model bytes add up split shards from any shard', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-shards-'));
  fs.writeFileSync(path.join(d, 'm-00001-of-00002.gguf'), Buffer.alloc(1000));
  fs.writeFileSync(path.join(d, 'm-00002-of-00002.gguf'), Buffer.alloc(500));
  fs.writeFileSync(path.join(d, 'single.gguf'), Buffer.alloc(300));
  assert.equal(modelBytes(path.join(d, 'm-00001-of-00002.gguf')), 1500);
  assert.equal(modelBytes(path.join(d, 'm-00002-of-00002.gguf')), 1500);
  assert.equal(modelBytes(path.join(d, 'single.gguf')), 300);
  assert.equal(modelBytes(path.join(d, 'missing.gguf')), 0);
  fs.rmSync(d, { recursive: true, force: true });
});

console.log(`\n${passed} passed`);
