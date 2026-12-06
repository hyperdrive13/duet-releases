'use strict';
/**
 * Model identity from the weights themselves: reads a GGUF file's header (metadata key/values and tensor count)
 * without loading the model, and fingerprints the file. Used by the capability registry so features are exposed
 * from what the loaded model actually is, not from its marketing name.
 *
 *   const info = await readGguf(file)   { version, tensors, meta: { 'general.architecture': 'qwen35moe', ... } }
 *   summarize(info)                     the fields that matter: arch, experts, context, template, quant...
 *   await fingerprint(file)             sha256 of the first and last 16 MiB plus the size (fast, stable)
 */
const fs = require('fs');
const crypto = require('crypto');

const T = { U8: 0, I8: 1, U16: 2, I16: 3, U32: 4, I32: 5, F32: 6, BOOL: 7, STR: 8, ARR: 9, U64: 10, I64: 11, F64: 12 };

async function readGguf(file, { maxBytes = 64 * 1024 * 1024, maxArray = 64 } = {}) {
  const fd = await fs.promises.open(file, 'r');
  try {
    const size = (await fd.stat()).size;
    const buf = Buffer.alloc(Math.min(size, maxBytes));
    await fd.read(buf, 0, buf.length, 0);
    let o = 0;
    const need = (n) => { if (o + n > buf.length) throw new Error('GGUF header larger than the read window'); };
    const u32 = () => { need(4); const v = buf.readUInt32LE(o); o += 4; return v; };
    const u64 = () => { need(8); const v = Number(buf.readBigUInt64LE(o)); o += 8; return v; };
    const str = () => { const n = u64(); need(n); const s = buf.toString('utf8', o, o + n); o += n; return s; };
    if (buf.toString('ascii', 0, 4) !== 'GGUF') throw new Error('not a GGUF file');
    o = 4;
    const version = u32();
    const tensors = u64();
    const kvs = u64();
    const val = (t) => {
      switch (t) {
        case T.U8: need(1); return buf.readUInt8(o++);
        case T.I8: need(1); return buf.readInt8(o++);
        case T.U16: need(2); o += 2; return buf.readUInt16LE(o - 2);
        case T.I16: need(2); o += 2; return buf.readInt16LE(o - 2);
        case T.U32: return u32();
        case T.I32: need(4); o += 4; return buf.readInt32LE(o - 4);
        case T.F32: need(4); o += 4; return buf.readFloatLE(o - 4);
        case T.BOOL: need(1); return buf.readUInt8(o++) !== 0;
        case T.STR: return str();
        case T.U64: return u64();
        case T.I64: need(8); o += 8; return Number(buf.readBigInt64LE(o - 8));
        case T.F64: need(8); o += 8; return buf.readDoubleLE(o - 8);
        case T.ARR: {
          const et = u32(); const n = u64(); const out = [];
          for (let i = 0; i < n; i++) { const v = val(et); if (i < maxArray) out.push(v); }
          return n > maxArray ? { length: n, head: out } : out;
        }
        default: throw new Error(`unknown GGUF type ${t}`);
      }
    };
    const meta = {};
    for (let i = 0; i < kvs; i++) { const k = str(); meta[k] = val(u32()); }
    return { file, size, version, tensors, meta };
  } finally { await fd.close(); }
}

const FTYPE = { 0: 'F32', 1: 'F16', 2: 'Q4_0', 3: 'Q4_1', 7: 'Q8_0', 8: 'Q5_0', 9: 'Q5_1', 10: 'Q2_K', 11: 'Q3_K_S', 12: 'Q3_K_M', 13: 'Q3_K_L', 14: 'Q4_K_S', 15: 'Q4_K_M', 16: 'Q5_K_S', 17: 'Q5_K_M', 18: 'Q6_K', 30: 'BF16' };

function summarize(info) {
  const m = info.meta;
  const a = m['general.architecture'];
  const k = (s) => m[`${a}.${s}`];
  const tpl = String(m['tokenizer.chat_template'] || '');
  return {
    name: m['general.name'] || null, basename: m['general.basename'] || null, sizeLabel: m['general.size_label'] || null,
    architecture: a, quant: FTYPE[m['general.file_type']] ?? m['general.file_type'] ?? null, fileBytes: info.size, ggufVersion: info.version, tensors: info.tensors,
    contextLength: k('context_length') ?? null, blocks: k('block_count') ?? null, embedding: k('embedding_length') ?? null,
    heads: k('attention.head_count') ?? null, kvHeads: k('attention.head_count_kv') ?? null,
    experts: k('expert_count') ?? null, expertsUsed: k('expert_used_count') ?? null, sharedExperts: k('expert_shared_count') ?? null,
    mtpLayers: k('nextn_predict_layers') ?? null, ropeBase: k('rope.freq_base') ?? null,
    tokenizer: m['tokenizer.ggml.model'] || null, vocab: m['tokenizer.ggml.tokens']?.length ?? null,
    bos: m['tokenizer.ggml.bos_token_id'] ?? null, eos: m['tokenizer.ggml.eos_token_id'] ?? null,
    template: { bytes: tpl.length, tools: /tools/.test(tpl), thinking: /<think>|enable_thinking/.test(tpl), sha256: tpl ? crypto.createHash('sha256').update(tpl).digest('hex').slice(0, 16) : null },
    license: m['general.license'] || null,
  };
}

/** sha256 over the size and the first and last 16 MiB: identifies the exact file in a second, not a full hash. */
async function fingerprint(file) {
  const fd = await fs.promises.open(file, 'r');
  try {
    const size = (await fd.stat()).size;
    const h = crypto.createHash('sha256').update(String(size));
    const N = 16 * 1024 * 1024;
    for (const pos of [0, Math.max(0, size - N)]) { const b = Buffer.alloc(Math.min(N, size)); await fd.read(b, 0, b.length, pos); h.update(b); }
    return `ends16m-sha256:${h.digest('hex')}`;
  } finally { await fd.close(); }
}

module.exports = { readGguf, summarize, fingerprint };
