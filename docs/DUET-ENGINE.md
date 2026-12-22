# Duet Core — Duet Matrix's own inference engine

Status: v1 in the tree (`engine/duet/`). Owner: Duet Matrix. No llama.cpp, PolyStrata, Strata or Basalt
code is used; those projects were studied for *ideas* only (expert offload, page-cache streaming, expert
profiles, conversation checkpoints).

## 1. Requirements

**Functional**
- Load a model file (GGUF, single or split `-0000N-of-0000M`) chosen by the owner; never auto-load.
- Run models **larger than VRAM, and larger than VRAM + RAM**, on one consumer card (target: RTX 3090 24 GB,
  64 GB RAM, NVMe SSD, Windows 11).
- Stream tokens over DMX/1 (`engine/host.py`), so every Duet lane, agent, pod and peer can use it.
- Keep conversation state between turns (no re-reading the whole chat every turn).
- Switching or unloading a model never touches Duet memory (memory lives in the Node server; backups are
  taken before every load).

**Non-functional**
- Decode speed limited by memory bandwidth, not by the engine: hot weights in VRAM, cold weights read once.
- Predictable VRAM: a fixed budget with a reserve; no out-of-memory in the middle of an answer.
- One process, one DLL, no Python ML stack (no torch) needed to run.

**Constraints**: CUDA (nvcc 13.x + MSVC) on the owner's PC; sm_86 first; Windows file mapping.

## 2. High-level design

```
 Duet server (Node) ──DMX/1──▶ engine/host.py ──ctypes──▶ duet_core.dll (CUDA)
   lanes, agents,               kind "duet":               ┌──────────────────────────────┐
   memory, mind                 tokenizer (BPE)            │ GGUF reader + file mapping   │
                                chat template (jinja)      │ dense weights ─▶ VRAM        │
                                sampler settings           │ expert cache (LRU) ─▶ VRAM   │
                                conversation checkpoints   │ experts ◀─ page cache ◀─ SSD │
                                                           │ kernels: K-quant matvec,     │
                                                           │ DeltaNet, attention, router  │
                                                           └──────────────────────────────┘
```

### Memory tiers ("strata")
| Tier | Holds | Why |
| --- | --- | --- |
| VRAM | embeddings, attention/SSM weights, norms, router, shared experts, KV cache, SSM state, **hot experts** | read every token |
| RAM (OS page cache) | warm experts, via read-only file mapping | Windows keeps recently read file pages cached for free |
| SSD | the model file itself, cold experts | only the experts the router picks are ever read |

A MoE token uses a few experts per layer (Qwen3.6: 8 of 256; DeepSeek V4: 6 of 256), so only ~3% of the
expert bytes move per token, and routing is heavily skewed: an LRU cache in VRAM catches most of them.

## 3. Deep dive

**Weights.** Quantized blocks are used as-is (no conversion step, no second copy on disk). Kernels dequantize
in registers: F32, F16, BF16, Q8_0, Q4_K, Q5_K, Q6_K in v1.

**Expert cache.** One VRAM pool of equal slots; a slot holds one expert's gate+up+down. `slot_of[layer][expert]`,
LRU clock, eviction never removes an expert used by the current layer. If the whole expert set fits, it is
preloaded at load time (all-VRAM mode). Misses are copied from the mapped file (page cache or SSD).

**Families.** Each architecture is a forward function over shared kernels. v1: `qwen35moe` (Qwen3.5/3.6 MoE:
Gated DeltaNet layers + gated full attention every 4th layer, 256 experts, shared expert, partial RoPE).

**Conversation cache.** The engine keeps the live token history; host.py reuses it when the next prompt
extends it. A checkpoint of the recurrent (DeltaNet) state is saved at the end of each prompt, so a turn whose
template rewrote the last answer still resumes from the previous prompt instead of from zero.

**Sampling.** temperature, top-k, top-p, min-p, repetition penalty, seed — mapped from DMX tune fields
(`heat, keep, nucleus, floor, echo, seed`).

**Errors.** Every DLL entry point catches and returns an error string (`dc_error`); host.py reports it as a
DMX `fault`, and a failed load leaves Duet on its previous source.

## 4. Scale and load estimates (3090, 936 GB/s; PCIe 4.0 x16 ≈ 25 GB/s; NVMe ≈ 5–7 GB/s)

| Model | File | Active bytes / token | Fits | Expected decode |
| --- | --- | --- | --- | --- |
| Qwen3.6-35B-A3B Q4_K_M | 21 GB | ~1.7 GB | all in VRAM | bandwidth-bound; v1 kernels ~30–60 tok/s |
| DeepSeek V4.1-Flash Mix-128G | 225 GB | ~5–7 GB of experts | VRAM + page cache hold ~80 GB | SSD-bound on misses: ~1–3 tok/s cold, faster as the cache warms |

## 5. Trade-offs

| Decision | Chosen | Alternative | Why |
| --- | --- | --- | --- |
| Engine language | CUDA C++ DLL + thin Python host | PyTorch | no 3 GB ML stack, direct control of memory tiers |
| Weight format | GGUF blocks in place | own pack format (Strata/Basalt style) | no 25–40 GB conversion, no 60-minute wait; own pack can come later for speed |
| Expert placement | LRU slots + page cache | static profile only | adapts to each owner's use; a saved profile is v2 |
| Prefill | token by token (v1) | batched GEMM | correctness first; batched prefill is the top v2 item |

## 6. Roadmap (what to revisit)

1. **v1 (now):** qwen35moe; decode; expert LRU; page-cache streaming; checkpoints; DMX/1 host kind `duet`.
2. **v2:** batched prefill; async expert prefetch on a copy stream with pinned staging; saved expert profile
   per model (hot set preloaded at start); CUDA graphs for decode.
3. **v3:** `deepseek4` family (compressed attention + indexer, hyper-connections, Engram tables on SSD) — needs
   the model's GGUF header to pin tensor layouts; MTP/next-n speculative decoding; IQ quant kernels.
4. **v4:** more cards (layer split), AMD (HIP) build, own `.duet` pack with pre-tiled weights.

## Shipped (2026-12-18)

- **Tiers:** GPU (dense + adaptive expert pool, VRAM reserve verified after allocation), RAM (all experts, CPU tier computes misses in parallel), SSD (mmap of the GGUF; spilled agent states).
- **Batched prompt reading:** 16 tokens per layer pass; every (token, expert) pair in three grouped launches. Output identical to token-by-token.
- **MTP speculative decoding:** the model's nextn head drafts one token, the model verifies [token, draft] in one pass with DeltaNet snapshot rollback. Output identical; ~94% drafts accepted on Qwen3.6.
- **Tiered agent state cache:** each agent/conversation's state is saved at its turn boundary; hot in RAM, cold on SSD. Switching agents: 0.7 s (RAM) / 2.4 s (SSD) instead of a full re-read.
- **GPU usage limit:** duty cycle 10-100 %, live from the Matrix.
- **Abliteration:** live projection (per-layer weights, attention/experts) and permanent bake (GGUF requantized in place, safetensors), any model via the PyTorch measurer.

## Shipped (2026-12-21): prompt reading 2-30x, decode +44 % on the 35B

Measured on the RTX 3090 (PCIe 3.0 x8 here: ~6 GB/s host to GPU), prompt tok/s at 2k / 12k tokens:

| Model | Before | After |
| --- | --- | --- |
| Qwen3.6-35B-A3B Q4_K_M | 553 / 375 (7.8k) | 2,173 / 2,085 |
| Qwen3.5-4B Q4_K_M | 1,517 / 960 | 3,170 / 2,672 |
| Qwen3.5-4B UD-Q4_K_XL (unsloth) | 133 / 80 (6k) | 2,755 / 2,534 (6k) |
| Qwen3.6-27B Q4_K_M | 443 (2k) | 559 (2k) |

Decode, 35B, plain: 114 -> 164 tok/s at the default 2.5 GB reserve (MTP auto: 196 / 221 prose / code).

- **Cold experts staged, never read over PCIe inside a kernel.** A 7 % cold set used to cost 8x the prompt. Small spills get
  a two-half staging area; for chunks of 384+ rows each layer's cold experts are copied on the copy stream while the
  previous layer computes (`DUET_STAGE`, `DUET_PREFETCH`, `DUET_PREFETCH_MIN`).
- **Tensor-core attention for prompts** (`k_attn_tc`, fp16 mma, flash-attention 2 layout; GQ 2/4/6/8): 800 -> 92 ms at
  4k on the 35B. `DUET_ATTN_TC=0` returns to `k_attn_pf`.
- **Tensor-core matmuls**: Q4_K, Q5_K, Q6_K, Q8_0; Q4_K/Q5_K on m16n8k32 with the next block prefetched into registers.
  Experts use them from 256 rows (`DUET_MMQ_MIN`).
- **UD files**: F32/F16/BF16 plain projections (ssm_beta/alpha) no longer switch the chunked prompt path off.
- **One phase-aliased prompt scratch arena** (attention / DeltaNet / MoE are never live together): 622 -> 229 MB on the
  35B; the expert pool gets the difference (`DUET_PF_ALIAS=0` for separate buffers).
- **MTP layer placed like any layer** while speculation is on (it used to be the first to go cold).
- Checks: `python test/engine_kernels_test.py [model.gguf]` (attention vs reference, every matmul type vs dp4a, aliased
  scratch gives the same text).

## Next at kernel level

- Qwen4 (`q4.py`) still reads prompts 8 rows per pass (~280 tok/s): port it to the chunked path.
- Prompt matmuls reach ~40 TOPS of the card's ~280: a full int8 GEMM redesign (ldmatrix, larger warp tiles,
  multi-stage pipeline) is the next 2x for dense models (27B).
- Decode: ~600 launches per token on the 4B; fusing RMS norm + q8 quantize and the attention prologue saves ~5-10 %.
- Short prompts on the 35B are bound by the PCIe link (x8 Gen3 here); a full x16 slot doubles that path.

### Older list

Tensor-core GEMM prefill for large chunks, CUDA Graphs / device-side routing (fewer launches and syncs per token), pinned + prefetched expert streaming, INT8 KV, int8 CPU kernels, multi-sequence decode, more native architectures (llama-dense, Mixtral, DeepSeek MLA, i-quants).
