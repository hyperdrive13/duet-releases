# Duet Matrix × SERAVEX — phase roadmap and status

> **Kept for the record, 17 December 2026.** This describes an early build. Many statements are no longer true: see the
> [README](../README.md), [HOW-IT-WORKS.md](HOW-IT-WORKS.md) and [SYSTEM-MAP.md](SYSTEM-MAP.md) for today.

Statuses: planned · in progress · implemented · tested · verified · production ready.
Nothing below is marked verified without an executed test or a produced artifact.

| # | Phase | Status | Evidence | Next action |
|---|---|---|---|---|
| 1 | Project audit | **verified** | `docs/PHASE1-AUDIT.md`, 191 original checks, 21 new checks | Re-audit after backend integration |
| 2 | Core architecture | **in progress** | Grid server owns state, chat, matrix, Forge, bootstrap; Electron starts it | Add adapter to original memory/station/governance modules |
| 3 | SERAVEX model | **in progress** | `seravex/`: architecture, tokenizer, training loop, checkpoint (1.67M, val 6.26→4.55), OpenAI server | Real corpus + 350M training run on the 3090 |
| 4 | Capabilities | **in progress** | Chat via PolyStrata/OpenAI; SERAVEX seed answers; capability registry not yet | Build capability registry + measured tasks |
| 5 | Agent ecosystem | **planned (UI exists)** | Station bays/pods/roster visual | Wire pods to a real worker/orchestrator |
| 6 | Persistent memory | **implemented (basic)** | Server `memory.json`, add/delete/fold/search, survivor across restart; UI wired | Retrieval ranking + encrypted sync |
| 7 | Ablation research lab | **planned** | Experiment ledger in Evolution (visual); Forge runs single method | Add variant matrix: architecture, dataset, quant, context |
| 8 | Abliteration engine | **in progress** | Harvest, direction, orthogonalise, before/after eval, safetensors + direction + report + build card; real 135M runs | Method registry, hidden eval set, red-team, rollback/branching |
| 9 | Autonomous development | **planned** | Evolution view + self-built registry | Experiment runner with keep/revert gate |
| 10 | Cross-platform | **in progress** | Windows x64 + Linux x64 portable Electron builds | macOS build, Android client, iOS PWA |
| 11 | UI / control centre | **implemented** | 13-view Grid UI, theme B | Replace representative data with live subsystem data |
| 12 | Security & infrastructure | **partial** | Loopback-only server, Electron sandbox, graceful child shutdown; original app has full governance | Auth/tokens for local API, audit in Grid |
| 13 | Hardware optimisation | **partial** | CPU/RAM/GPU detection, bfloat16, `device_map:auto`, 24 GB guidance | Run CUDA path on the 3090 and record tok/s |
| 14 | Testing / QA | **partial** | 191 original + 12 core + 9 SERAVEX + 2 real abliteration runs | Integration, API, regression, performance suites |
| 15 | Documentation | **in progress** | README, audit, roadmap, Forge/SERAVEX docs | Build/release/dependency/licensing inventory |

## What “first boot” does now

1. Electron starts the local server with `DUET_DATA` in the OS app-data folder.
2. The UI asks `/api/bootstrap`.
3. Server discovers local safetensors, checks Python/torch/CUDA, reads CPU/RAM.
4. If no local model: `Qwen2.5-7B-Instruct` when a ≥16 GB GPU is present,
   otherwise `SmolLM2-135M-Instruct` as a starter.
5. A 7-second wizard auto-starts the Forge:
   - real pass when CUDA torch is present and *Simulate* is unchecked;
   - labelled simulation otherwise.
6. Server writes `report.json`, `refusal_direction.npz`, `model-abliterated/`,
   `model-card.json`, `BUILD.md`, registers the build in **Models → Self-built**,
   and writes `first-run.json`.
7. Failure never loops the wizard: skip or completion writes the marker; Settings
   → **Rebuild core** clears it.

## Known honest gaps

- SERAVEX is **not** a production model: 1.67M params, 9.8 KB corpus.
- Station, memory, galaxy, evolution and security in the Grid are representative
  UI, not yet connected to the original electron backend.
- The 3090 CUDA path is designed but was only exercised on CPU in this workspace.
- The original app remains Windows-first; macOS/Android/iOS are outstanding.
- Ablation research (Phase 7) is not implemented; only abliteration (Phase 8) is.
- Evaluation is regex-based refusal scoring plus usage metrics, not a benchmark
  suite.

## Immediate next build order

1. Duet Matrix backend adapter: live memory, station state, governance.
2. SERAVEX corpus + 350M training on the 3090; checkpoint registry + comparison.
3. Forge v2: methods registry, branch/version, red-team set, rollback.
4. Ablation research matrix on top of the experiment ledger.
5. macOS build, then Android/iOS clients.
