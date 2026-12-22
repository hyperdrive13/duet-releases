# SERAVEX — reference architecture and seed checkpoint

SERAVEX is the locally owned intelligence engine. This folder contains a real,
inspectable implementation: a decoder-only transformer, a byte-level BPE
tokenizer, a training loop, a checkpoint, and a server that speaks DMX/1
(Duet Matrix Exchange, Duet's own protocol: `docs/DMX-1.md`).

It is **not** a wrapper around a hosted model and **not** a renamed third-party
checkpoint. The seed checkpoint was trained from random initialisation on this
repository's corpus (`data/seed.txt`). It is deliberately small; it proves the
full path, it is not a production-quality assistant yet.

## Architecture (`model.py`)

| Component | Implementation |
|---|---|
| Tokenizer | byte-level BPE, 512 vocab, own `tokenizer.json` |
| Blocks | pre-norm transformer, 4 layers |
| Attention | grouped-query (6 query, 2 KV heads), RoPE, `scaled_dot_product_attention` |
| FFN | SwiGLU (gate/up/down) |
| Norm | RMSNorm |
| Embeddings | tied input/output |
| Context | 128 tokens (config) |
| Params | 1,672,896 (1.67M) |

The same modules scale by editing `config.json`; nothing is hard-coded to the
seed size.

## Measured results (this machine, CPU only)

```
corpus_chars 9,818 · tokens 4,157
params       1,672,896
val loss     6.2616 → 4.5507  (80 steps, 37.4 s)
train loss   4.349 (last step)
```

Checkpoint: `checkpoints/seed/model.pt` with `tokenizer.json`, `config.json`,
`meta.json`. Sample after 80 steps:

```
SERAVEX is silowes a compaimites a the huos sthines, and lile.
```

It has learned token and word shape; it needs more data and steps (and the
3090) to become fluent. That limitation is stated, not hidden.

## Train

```bash
python seravex/train.py --steps 80 --out seravex/checkpoints/seed
# bigger run on the 3090: raise config first, then steps/batch
python seravex/train.py --steps 5000 --batch 32 --block 512 --lr 6e-4 --out seravex/checkpoints/3090
```

Training is next-token prediction with AdamW, warmup + cosine decay, gradient
clipping, a held-out validation split, and a checkpoint. No downloaded weights.

## Run the tokenizer/model tests

```bash
python seravex/test_model.py
# 9 passed, 0 failed · 82.2K params (tiny test config)
```

## Serve (DMX/1)

```bash
python seravex/serve.py --checkpoint seravex/checkpoints/seed --port 8090
```

```bash
curl -s http://127.0.0.1:8090/dmx/1/engines
curl -s http://127.0.0.1:8090/dmx/1/exchange \
  -H 'content-type: application/json' \
  -d '{"turns":[{"who":"owner","say":"SERAVEX is"}],"tune":{"span":32}}'
```

The server supports single replies and DMX flow streaming, `/dmx/1/hello`,
`/dmx/1/engines`, `/dmx/1/measure`, and `/health`. Point Duet Matrix at it:

**Models → Connection** → `http://127.0.0.1:8090/v1` → choose `seravex-seed` on
a lane. No cloud and no external runtime.

## Scaling on a 3090 (not yet trained)

| Name | d_model | layers | heads/KV | FFN | ctx | approx params |
|---|---|---|---|---|---|---|
| seed (done) | 192 | 4 | 6 / 2 | 512 | 128 | 1.67M |
| S-350M | 1024 | 16 | 16 / 4 | 2816 | 2048 | ~350M |
| S-1B | 2048 | 24 | 16 / 4 | 5632 | 4096 | ~1B |

Only the seed row has a trained checkpoint today. The larger rows are
configurations, not claims.

## Honest status

- Implemented: architecture, tokenizer, training loop, checkpoint, inference
  server, tests.
- Trained: 1.67M seed checkpoint on 9.8 KB of project text.
- Not yet: production corpus, instruction tuning, DPO, large-scale training,
  evaluation harness, CUDA throughput benchmark.
