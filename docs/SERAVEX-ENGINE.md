# SERAVEX engine map: how Duet is built

Read this before changing the engine. Paths are relative to the app folder (`resources/app`).

## The pieces

| Layer | Where | What it does |
|---|---|---|
| Desktop shell | `electron/main.cjs` | Starts the server on a free port, shows the window |
| Server | `server/index.js`, `server/routes.js` | HTTP API, chat, memory, agents, network |
| Agents | `server/agents.js`, `server/tools.js`, `server/seravex*.js` | Crew, tools, SERAVEX |
| Hardware | `server/hardware.js` | Scan, tuning options (apply / revert), link tests |
| Network | `server/network.js`, `server/dmx.js` | Pairing, compute nodes, multi-path links, DMX/1 protocol |
| Engine host | `server/host.js` -> `engine/host.py` | Starts the Python engine process, DMX/1 on 127.0.0.1:8091 |
| Duet Core 2 | `engine/duet/` | The inference engine (Python + CUDA via NVRTC, no nvcc, no Visual Studio) |

## Duet Core 2 (`engine/duet/`)

- `cu.py`: CUDA driver API through ctypes. `Device()` picks the GPU with the most memory (`DUET_GPU` overrides).
  Kernels are compiled by NVRTC at load for the card in use and cached in `engine/duet/cache/`.
- `kernels.cu`: every GPU kernel. Build flags: `-DDUET_KV8=1` (8-bit KV cache). `__CUDA_ARCH__ >= 800` code uses
  int8 tensor cores (mma); older cards (GTX 10xx, sm_61) use dp4a kernels. Kernel names to compile are listed in
  `knames.py` (add a name there when you add a kernel template instance).
- `dcore.py`: the `Engine` (load, buffers, decode step, verify windows, sampling, adaptive expert placement, state
  slots) and the `Lib` facade the host calls (`dc_*`).
- `prefill.py`: prompt reading in chunks (auto 2048 on tensor-core cards). Dense weights: `k_mmq` (tensor cores) or
  `k_mmvq_t` (dp4a). Experts: `k_mmq_g` (tensor cores, chunks >= 512 tokens) or `k_grp_gu`/`k_grp_down`.
- `core.py`: chat template, tokenizer, generation loop, tiered state cache (RAM/SSD) for conversations.
- `gguf.py`, `hf.py`: model readers (GGUF; safetensors folders converted on the fly).

### Decode, per token
1. Embedding row -> for each layer: RMS norm, attention (full) or Gated DeltaNet (linear), then MoE: router -> top-k
   experts through a pointer table (`d_eptr`; experts not in VRAM are read from pinned RAM) -> combine.
2. Head -> sampling on the GPU. The whole step is one CUDA graph.
3. MTP models: a 2-row verify window (sampled token + 1 draft from the MTP head). Prompt lookup: up to 4 rows when
   the reply copies earlier text; it is used only while it measures faster than MTP (`lk_sum` vs `mtp_sum`).

### Memory layout
- KV cache: one row per (position, KV head). int8: hd values + float scale (hd+4 bytes); fp16: 2*hd bytes.
  `Engine.kvpb` = bytes per position per layer. Offsets: `layer_full_index * ctx * kvpb`.
- Experts: `expert_slots` of them in a VRAM pool (hot ones, `adapt()` swaps by routing counts), the rest pinned RAM.
  VRAM left for experts = total - `vram_reserve_gb` - buffers (prompt chunk buffers grow with the chunk).

## Measuring (always measure before and after)
- `engine_bench` tool: prompt tok/s (~2,500-token prompt) and decode tok/s (256 tokens) on the loaded model.
- Playground benchmarks (owner's research copy, `D:\DuetMatrixGrid\playground\bench`):
  `bench.py <engine_dir> <model>` (decode), `prof_prefill.py <engine_dir> <model> [tokens]` (prompt, per-kernel times),
  `bench_lookup.py`, `bench_kv.py`. Correctness check: greedy output text must not change for an optimisation that
  is meant to be exact (compare the text sha printed by bench.py).

## Changing the engine safely
1. Work in the copy of the app (the lab folder in your instructions); `self_snapshot` is a save point there.
2. Edit. Kernel changes: keep both paths compiling (`sm_61` and `sm_86`); guard tensor-core code with
   `#if __CUDA_ARCH__ >= 800`.
3. `self_check` (syntax of every file + all test suites).
4. `self_propose`: the owner says yes or no. After a yes, `engine_tune` with `{}` reloads the model so the new code runs;
   `engine_bench` measures it.
5. Kept only if faster and the answers are unchanged; otherwise propose the way back.

## Settings SERAVEX may tune (`engine_tune`)
`core_chunk` (0 = auto), `core_draft_vocab`, `core_batch`, `core_cpu_threads`, `vram_reserve_gb` (under 2 thrashes on
Windows), `gpu_limit_pct`, `node_offload` (busy | prefer | off), and the other `core_*` keys in the Matrix.

## Hardware (`hardware_scan`, `hardware_apply`, `hardware_revert`, `link_test`)
Network cards (ConnectX-4 Lx CX4121A: 2 x 25 GbE): jumbo frames (both ends + switch), RSS, interrupt moderation,
buffers, RDMA. GPU power limit. Power plan. Every change records the old value; Windows asks the owner for admin
changes. `link_test` measures each network path to a node (Mbit/s, round trip).

## Parallel slots (built)
core_slots (DUET_SLOTS, 1-8): every slot has its own KV cache, DeltaNet state and history (pools in dcore.py,
activate(s) switches); step_multi decodes one token for up to 8 slots in one pass (exact: a row's output is the
same as running it alone). core.py SlotScheduler: one request alone runs the single-stream MTP path, two or more run
batched. Measured on the 35B (RTX 3090): 4 requests at once = 255 tok/s total vs 114 for one; 8 slots was slower
(VRAM taken from experts). Tune with engine_tune {"core_slots": n} and measure with several requests at once.

## CPU expert tier (built)
`engine/duet/cpumoe.c` (C, AVX2/FMA, built with GCC; Windows ships `cpumoe.dll`, Linux nodes build `libcpumoe.so`),
`engine/duet/cpu_tier.py` (Python side). Experts that do not fit in VRAM are computed by every CPU core straight
from RAM while the GPU computes the experts it holds: `k_moe_route` writes the cold experts' ids/weights to pinned
RAM and nulls their GPU pointers (the GPU kernels skip null pairs), the hidden rows are copied to pinned RAM, a CUDA
host node on a second stream runs `cm_run` (captured in the decode graphs: no Python per token), and the result is
added back to the residual after the GPU's own experts. `res[key]`: 1 = VRAM, 0 = RAM via CPU, 2 = RAM via GPU/PCIe.
Formats: Q4_K, Q5_K, Q6_K, Q8_0 (activations int8 per 256, exact vs reference to 1e-8). Thread pool claims items
dynamically (a worker parked on a busy core never stalls a layer).
Measured, 35B Q4_K_M with 6 GB of experts in VRAM (like an 8 GB card): code reply 15.6 -> 42.8 tok/s (2.7x),
short answers 27 -> 60 tok/s. CPU reaches ~25-29 GB/s on DDR4-3200 dual channel (the RAM limit).
Splitting cold experts between CPU and PCIe was slower here (share 1.0 best); try lower on PCIe 4/5 with a weak CPU.
Settings: `core_cpu_experts` auto|on|off (auto = on when 10%+ of experts are outside VRAM), `core_cpu_threads`
(-1 = 3/4 of logical CPUs), `core_cpu_share` (1 = CPU computes all cold experts). Env: DUET_CPU_EXPERTS,
DUET_CPU_THREADS, DUET_CPU_SHARE, DUET_CPU_MIN_SPILL. Engine info: `cpu_experts` {threads, calls, experts, us_per_call}.
Network: every node's `/dmx/1/status` carries `compute` {cpu threads/avx2, ram, free ram, gpus, disk free,
fits_model_gb} plus `cpu_tier` and `experts_in_vram`, so a controller picks the node that can hold a model;
`/dmx/1/load` refuses a model bigger than the node's VRAM + free RAM (409) and returns where it will live.
Prefill (long prompts) still reads cold experts over PCIe in big batches (efficient: each expert read once per chunk).

## NVMe tier and prompt staging (built)
Models bigger than VRAM + free RAM: `_want_nvme` (DUET_NVME / setting `core_nvme` auto|on|off; auto = cold experts
would not fit in free RAM minus 6 GiB, or pinning is refused) leaves cold experts unpinned: they are file pages the
OS reads from NVMe and keeps cached while RAM allows. Decode: the CPU tier computes them (the GPU never touches them).
Long prompts (`prefill._stage`): after each layer's router, the used cold experts are copied into a one-layer VRAM
staging area and the layer's pointer table points at them, then the table is restored (no pointer into staging may
outlive the layer: a stale one crashed decode). Pinned spill mode uses the same staging from DUET_STAGE_MIN (64)
prompt tokens: 3775-token prompt on the 35B with 6 GB of experts in VRAM went 34.6 s -> 5.0 s.
Single-token/batch steps (`_layer_batch`) also use the CPU tier now (they read cold experts over PCIe before).
Measured (35B, cached pages): NVMe mode decodes as fast as pinned (57/41 vs 63/44 tok/s); DUET_PREFETCH=1
(PrefetchVirtualMemory / madvise per expert) halves speed when pages are cached, so it is off by default: try it
only with a model much bigger than RAM. A node's `fitModel` now answers vram | vram+ram | vram+ram+nvme.

## Qwen4 (qwen4exp) (built: decode)
`engine/duet/q4.py` (class Q4, picked by `_engine_for` from the GGUF arch). 4 hyper-connection streams, GatedResidual
around every block (`k_rms_g`, `k_silu_div`, `k_hc_mix`, `k_hc_inject`), PLE on block 1 (n-gram hashes on the host,
`k_ple_gather/gate/conv`), QSA attention run as full attention (exact up to the 2048-token indexer budget), DeltaNet
with a SIGMOID output gate (`k_gnorm_sig`; official config docs/qwen4-35b-a3b-config.json says output_gate_type
sigmoid - using silu as for Qwen3.5/3.6 was why every earlier Qwen4 attempt printed garbage). MoE goes through `_moe`
with the shared expert (Q8_0) beside the routed experts, so the CPU expert tier works: 35B UD-Q4_K_XL (36 GB) on a
3090 = 58-64 tok/s decode with 20% of experts on the CPU.
Not yet: batched prompt reading (token by token: ~60 tok/s), the MTP head (blk.40 nextn), lookup/verify windows,
parallel slots, the QSA indexer past 2048 tokens of context.

## Where the next big gains are (ideas backlog, biggest first)
1. DeepSeek architecture (MLA attention + DeepSeek MoE) in Duet Core. Not built yet.
1b. IQ2_XXS / IQ2_S / IQ1_M / IQ4_XS expert formats in the GPU q8 kernels and the CPU tier. The 63 GB Swift model is
   arch qwen4exp (hyper-connections x4, compressed sparse indexer attention, PLE) and its down experts use an unknown
   type 42 (custom GSQ-RCO quant): it needs that quantizer's spec before it can run.
1c. AMD GPUs: a HIP backend (hiprtc + HIP module API mirror cu.py; kernels.cu needs HIP replacements for its inline
   PTX: fp16 cvt, mma, globaltimer, dp4a). Needs an AMD card to test.
2. Use a second GPU in this PC as an expert tier (experts that do not fit the main card computed there).
3. Split one model across two PCs over the 25 GbE links (layers or experts per node), for models too big for one PC;
   a remote node's CPU tier could serve experts over DMX (25 GbE ~ 3 GB/s: only for prefill-sized batches).
4. Decode kernels: the 35B runs at ~40% of the memory-bandwidth limit (~550 tok/s on a 3090); fused expert kernels
   and fewer launches per layer close that gap.