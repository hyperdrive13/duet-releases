---
name: Duet Engine Improve
description: Make Duet's own inference engines faster or more accurate (the GPU engine Duet Core 2, the Rust CPU engine duet-cpu, the agent and memory pipeline) with a measured keep-or-rollback loop. Use for engine speed, tokens per second, prefill, decode, kernels, settings sweeps, benchmarks, profiling.
requires: [cabinet, workbench]
author: Duet
license: MIT
version: 1.0.0
---

## How the system is built (paths relative to the app folder)
- GPU engine, Duet Core 2 (Python host + CUDA kernels compiled at load with NVRTC, no Visual Studio):
  engine/duet/core.py (tokenizer, chat template, generate loop, thinking budget, slot scheduler),
  dcore.py (model load, expert placement in VRAM, MTP speculative decoding, CUDA graphs, settings via DUET_* env),
  prefill.py (prompt path: int8 tensor-core matmuls, flash attention, expert staging/prefetch), kernels.cu (all kernels),
  knames.py (kernel list), cu.py (CUDA driver + NVRTC), cpumoe.c (CPU expert tier, built with the MinGW GCC).
  Served by engine/host.py over DMX/1 on 127.0.0.1:8091.
- CPU engine, duet-cpu (Rust, engine/duet-rs, built to engine/duet/duet-cpu.exe): gguf.rs (reader), tok.rs (BPE),
  kernels.rs (AVX2 Q4_K/Q5_K/Q6_K/Q8_0/IQ4_XS rows vs int8 activations), pool.rs (spinning thread pool),
  model.rs (forward: GQA flash-decoding attention, MoE routing, fp16 KV), stream.rs (NVMe expert streaming,
  DUET_CPU_STREAM=1, DUET_CPU_CACHE_GB), main.rs (line-JSON serve protocol). Runs the CPU helper (server/guard.js).
- Server (Node, server/): providers.js (model sources, background jobs yield to replies), agents.js (agent loop,
  retrieval query, auto thinking), remember.js (memory learned from each turn, working-memory summaries),
  memory.js (SQLite memory, versioned, supersede), guard.js (CPU helper + network guard).
- Desktop: shell-rs (WebView2 shell) and ui-rs (native egui window). Build: tools/build-rust-app.ps1
  (Rust GNU toolchain; put D:\DuetMatrixGrid\tools\mingw64\bin on PATH for dlltool).

## Baselines measured 2026-12-22 (RTX 3090, i9-10900K, DDR4-3200, Samsung 990 PRO)
- GPU, Qwen3.6-35B-A3B Q4_K_M: decode 202 tok/s, prompt 2419 tok/s (4954-token prompt), first token ~55 ms.
  Defaults won the sweep: MTP drafts 2/3, fp16 KV, adapt 32, split 1024, mmq 128, chunk 1024/4096 were slower or equal.
- CPU, Qwen3-30B-A3B Q4_K_M, 8 threads: decode 15-16 tok/s short context, 14.3 at 1.1k context, prompt 47 tok/s.
  Memory-bound (~28 GB/s of ~40 GB/s). Threads past 8, pinning, priority: no gain. Fewer experts (top-6): +16% speed
  but 5% of tokens change (rejected).
- NVMe streaming (CPU): 8 GB cache 12.8 tok/s at 8.6 GB RAM (93% hits); 4 GB 6.9 tok/s; 2 GB 4.8 tok/s.
- Agent first text: ~0.6-0.8 s for chat-sized prompts.

## The loop (one change at a time)
1. Pick ONE idea with a reason (a profile, a phase timing, a known technique). Say it in one line.
2. Code: in the copy of the app (duet-self-evolve skill), never in place. Change the smallest thing. Settings first (DUET_* env, Matrix values), code second, kernels last.
3. Correctness gate: greedy output (temperature 0) on the fixed prompts must be byte-identical to before
   (compare a hash of the text). Kernel changes: run test/engine_kernels_test.py; CPU engine: test/cpu_engine_test.py.
   Any change of output = reject, unless the owner asked for a speed/accuracy trade and approved it.
4. Speed gate: best of 3 runs, after a 3 s warm-up. Keep only if faster by more than the run-to-run noise
   (GPU decode noise is about plus or minus 10 tok/s; CPU about plus or minus 0.5 tok/s).
5. Keep: self_propose with the numbers (the owner decides). Reject: self_rollback. Either way write the result to the engine journal so
   nobody tries the same thing twice.
6. GPU benchmarks need the GPU free: only when no reply or task is running (the owner's work always goes first).

## Rules
- Never trade accuracy for speed silently. Never auto-load a model. Keep the VRAM reserve at 2.5 GB or more.
- Never touch the owner's data folder, models or memory. Do not use llama.cpp or any outside engine, not even to compare.
- A model file whose hash read through the file cache differs from a direct (unbuffered) read means RAM errors on this
  PC: report it to the owner, do not tune around it.
