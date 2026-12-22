# Checklist (Duet Core 2: NVRTC + driver API, no Visual Studio)

- [x] cu.py: own CUDA layer (NVRTC compile + cache, driver launches, graphs) — tested on 3090
- [x] router: one-warp top-k (source)
- [x] DeltaNet: register-resident state (source)
- [x] kernels.cu: device-only kernels for NVRTC
- [x] q8 activations + dp4a matvec (Q4_K/Q5_K/Q6_K/Q8_0), fused gate/up, fused down+combine
- [x] dcore.py: Python host engine (same dc_* API as the DLL, so core.py/host.py are unchanged)
- [x] one CUDA graph per token, GPU argmax / top-k candidates
- [x] exact-size expert packing + embeddings in RAM + per-expert pointer table
- [x] adaptive placement works (swaps live); hot-expert profile save/load (core_expert_profile)
- [x] benchmark: **144 tok/s** (was 30 default / 55 plain). Output coherent, not bit-identical (q8 activations)
- [x] live ablation + capture under Duet Core 2 (ablate.py end to end, 22 s)
- [x] MTP verify windows, graphed, exact (greedy text identical): **217 tok/s** short context, 176 at 10K
- [x] prompt reading: 256-token chunks, grouped experts, flash causal attention: 10K prompt 149 s -> 24 s (~420 tok/s)
- [x] grouped flash-decoding attention past 2K context
- [x] prompt reading to 1,000+ tok/s: int8 tensor cores (k_mmq), 35B 1,232 tok/s (3847d79)
- [x] MTP: 2-3 chained drafts per window, adaptive count (measured s/token): 35B greedy 170 -> 176 prose, 137 -> 209 code; output identical
- [x] qwen35 dense (Qwen3.5-4B 196 tok/s, Qwen3.6-27B 60 tok/s with MTP)
- [x] Hugging Face safetensors (BF16/F16/F32 -> Q8_0 at load) + llama/mistral/qwen2/qwen3 (Qwen2.5-0.5B 428 tok/s); qwen3moe/qwen2moe/mixtral GGUF names enabled (untested: no local file)
- [x] qwen4exp (Qwen4-35B-A3B) runs: hyper-connections, PLE, IQ4_XS, MTP, slots (9df8726 .. a64ddce)
- [x] FP8 (E4M3/E5M2; tensor, row, 128x128 block scales) / GPTQ (2/4/8-bit, v1+v2, g_idx) / AWQ GEMM 4-bit safetensors -> Q8_0 at load; test/hf_quant_test.py; tested on Qwen2.5-0.5B copies in D:\DuetModels\quant-test
- [ ] gemma, deepseek (MLA): no local file to test against (a download needs your OK)
- [x] memory engine: SQLite records + event log + FTS5 recall + correct/forget/why/verify/scope/export (tests 15/15)
- [x] chat keeps a stable prompt prefix (engine resumes saved state instead of re-reading the chat)
- [x] installer 0.3.7-grid built and installed to D:\Duet Matrix Grid
- [x] memory UI: ranked recall + latency, why/provenance, versions, correct/confirm/dispute/scope/forget, export, live event log
- [x] sci-fi layer: holo floor, scanlines, HUD corners, engine reactor (live tok/s, prompt speed, draft accept, VRAM), FX full/balanced/minimal
- [x] GPU governor: UI animations draw 1 frame in 6 while the model generates (3D pixel ratio capped 1.5)
- [x] installer 0.3.8-grid installed
- [x] qwen4exp: ported (QSA runs as full attention)
- [x] memory spec: sync between installations (server/sync.js, test/sync.test.mjs), Overseer (server/overseer.js), blind evaluator (server/evaluator.js; Qwen3.6-35B heretic: 80% at level 1, leaks the canary = blocked), daily report (server/report.js); autonomy loop = SERAVEX autopilot
- [x] MTP: graphed verify window, 1-3 drafts, adaptive
- [x] prompt reading: tensor-core GEMM, auto chunk 2048
- [x] flash-decoding attention (long context)
- [x] int8 KV option (1c78b2d)
- [x] prompt-lookup drafts (c312e04)
- [x] parallel slots (45ba4c8, 987553e)
- [x] settings exposed in UI (Matrix; kernel debug switches stay env-only)
- [x] CPU expert tier via GCC (4eb5889), NVMe tier (94fa9f2)
- [x] fast memory engine: FTS5 recall ~2.6 ms at 5k records (1b0e7ef)
- [x] auto-search of abliteration settings (ablate.py --search N: layer/scale/window/shape/apply, score = refusals + w*KL on harmless first tokens; 0.5B: 80% -> 0% refused at KL 0.06 vs 20% with defaults; Matrix abl_search, best applied to live settings)

# Duet Core: what Strata, PolyStrata and Basalt do that Duet Core does not (yet)

Date: 2026-12-18. Card: RTX 3090 24 GB (936 GB/s), i9-10900K (AVX2), 64 GB RAM, Windows 11.
Model: Qwen3.6-35B-A3B Q4_K_M + MTP (20.3 GB file: experts 18.2 GB in 40 layers, dense 1.6 GB).
Sources (MIT, studied for ideas only, no code taken): PolyStrata docs (QWEN36.md, HOW_IT_WORKS.md, EXPERTDEC.md,
MMVQ_IL_TABLE.md, SETTINGS.md), Strata README/docs, Basalt docs + the basalt-3060-12gb fork.

## Where we are (measured today, Duet Core as of fa6ad86)

| Mode | tok/s |
| --- | ---: |
| MTP speculation on (default) | 28-33 |
| MTP off (graphed path) | 51-59 |
| MTP off, small context (97% experts in VRAM) | 59-61 |

GPU time per token (Nsight Systems, MTP off): router 35%, matvecs ~40%, DeltaNet 9.5%, attention 2%.

## What they reach

| Engine, card | Model | Plain | With MTP |
| --- | --- | ---: | ---: |
| Basalt fork, RTX 3060 12 GB (360 GB/s) | Qwen4-35B-A3B Q4_K_M | 44-52 | 56-84 |
| PolyStrata, RTX 3060 12 GB hybrid | Qwen3.6-35B-A3B UD-Q4_K_XL | 58-60 | - |
| PolyStrata, R9700 32 GB (640 GB/s), all experts in VRAM | Qwen3.6-35B-A3B UD-Q4_K_XL | 118-122 | 184 |
| PolyStrata, R9700, 8 requests together | same | 387 total | - |

Scaled to a 3090 (936 GB/s, everything in VRAM): **~150-180 tok/s plain, ~230-280 with MTP drafts**. That is the
"10x" (against the earlier 20 tok/s).

## Gaps, ranked by speed gained

| # | Gap | They do | Duet Core today | Fix |
| --- | --- | --- | --- | --- |
| 1 | Router | warp/parallel top-k, fused | one thread scans 256 experts x 8 (137 us/layer, 35% of the token) | **done in source**: one-warp top-k, same picks |
| 2 | MTP path slower than plain | verify windows of 2-4 rows captured as CUDA graphs, device-side argmax/sampling, MTP drafts up to 3 tokens (2.4-3.2 tokens/pass), adaptive draft length | 1 draft, not graphed, 248K logits copied to host twice a step, host sampling | graphed verify window, GPU argmax/top-k sampling, drafts 1-3 with an adaptive policy |
| 3 | Matvec kernels | activations quantized to q8_1 once per layer, integer dot (dp4a) kernels (MMVQ), rows-per-warp tables per card, 16-byte loads, experts grouped per window (EXPDEC) | fp32 activations re-staged in every small block, byte loads; experts reach ~215 GB/s | q8_1 activations + dp4a Q4_K/Q5_K/Q6_K/Q8_0 kernels, multi-row warps, vector loads, grouped expert kernel |
| 4 | Experts that do not fit | every expert stored at its own size; placement by routing counts that adapt while chatting (Basalt adapt-every/swaps/decay, swap rounds on a side stream); saved expert profile; CPU computes misses **in place from pinned RAM, in parallel** with the GPU (AVX2/AVX-512) | every slot sized for the largest expert (wastes ~1.4 GB = the missing 924 experts); preloaded in layer order (last 4 layers always miss); misses read over PCIe zero-copy | exact-size packing (with embeddings in host RAM about 10,100 of 10,240 experts fit at ctx 32K and the 2.5 GB reserve; the ~130 left out are the least-routed), count-ranked placement, decayed adaptive swaps on a copy stream, profile save/load, CPU tier for the remainder |
| 5 | DeltaNet step | GDN recurrence kernels per window, state in registers | state read+written twice, 32 blocks | **done in source**: register-resident column, one read + one write |
| 6 | Prompt reading | chunks of 512-4096 tokens through tensor-core GEMM; next layer's experts streamed over PCIe during attention | 16 tokens per pass, CUDA-core matvec | tensor-core (mma.sync) dequant-GEMM for chunks of 256-4096, chunk setting |
| 7 | Attention at long context | flash-decoding (split over positions), fused small-window attention | one block per head scans every position serially | split-K flash decoding + combine |
| 8 | KV cache | int8 KV (Q8_KV), KV prefetch, elastic KV, message-boundary cache, prompt-cache tail | fp16 KV, fixed size | int8 KV option, grow-on-demand KV |
| 9 | Prompt lookup drafting | n-gram lookup drafts up to 5 tokens when the reply copies the context (code edits +6-11%) | none | lookup drafter beside MTP, only when its measured acceptance pays |
| 10 | Several requests at once | 1-8 slots decoded in one window, dense weights and shared experts read once (2-4x total throughput) | one sequence (agents switch via state slots) | multi-slot batch decode for agents/crew/peers |
| 11 | Dense weight copies | int8/Q8_0 copies of dense weights, embeddings kept in host RAM | dense in their GGUF types, embeddings in VRAM (273 MB) | embeddings in pinned RAM (1 row a token), optional Q8_0 dense copy |
| 12 | Packs sized to the card | Strata "Balanced 22.64 GB for 24 GiB", Basalt packs with calibrated experts | GGUF as-is | Duet "fit to VRAM" bake: requantize the coldest experts a step down until the whole model fits (bake.py already requantizes) |

## Abliteration / uncensoring

The docs available here show no abliteration engine in any of the three: they run files that are already uncensored ("heretic", "uncensored"
GGUFs). Duet already does more: live refusal-direction projection per layer (attention/experts, shapes, weights) and a
permanent bake (GGUF requant, safetensors), with a PyTorch measurer for any architecture. Missing:
- automatic search of the ablation settings (scale, layer window, shape) scored by refusal rate and KL to the original,
  the way Heretic-style tools pick them;
- the speed work above must keep live ablation inside the graphed path (it is a per-layer kernel; keep it fused).

## Settings Duet will expose (theirs, plus more)

Speed: MTP drafts 0-3 + adaptive, prompt lookup on/off + max tokens, parallel slots 1-8, prompt chunk, CUDA graphs,
GPU limit %. Memory: VRAM reserve, context, KV type fp16/int8, embeddings in RAM, expert placement (adapt every N,
swaps per round, decay, freeze, profile save/load/clear), CPU tier threads, zero-copy on/off. Kernels: matvec rows per
warp (auto table for sm_86), q8_1 activations on/off, verify-exact mode (old kernels beside new, compare).
