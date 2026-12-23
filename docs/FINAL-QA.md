# Final build QA — 2026-12-17

> **Kept for the record, 17 December 2026.** This describes an early build. Many statements are no longer true: see the
> [README](../README.md), [HOW-IT-WORKS.md](HOW-IT-WORKS.md) and [SYSTEM-MAP.md](SYSTEM-MAP.md) for today.

Scope: Windows/Linux Electron packages, Node core, Grid UI, Forge, SERAVEX seed,
first-boot autopilot.

## Test matrix

| Area | Test | Result |
|---|---|---|
| Original repo | 10 suites (duo, strategies, text tools, jobs, identity, immune, recall, private memory, store, workers) | **191 passed, 0 failed** |
| Original repo | govtest | 15+ checks passed, then `ERR: the sandbox needs Windows` (Linux host) |
| Grid core | `node test/core.test.mjs` | **12 passed** |
| SERAVEX | `python seravex/test_model.py` | **9 passed** |
| SERAVEX training | 1.67M seed, 80 steps | val loss **6.2616 → 4.5507** |
| Abliteration (real) | SmolLM2-135M, CPU, two runs | 30 layers, 60 matrices each; checkpoint + report saved |
| First boot (packaged Linux) | fresh `--user-data-dir` | wizard → auto Forge → build registered, `firstRun=false` |
| Electron window | CDP load + render | title `DUET MATRIX // local grid`, hero rendered |
| UI views | all 13 routes | render without JS errors |
| Chat | dual-lane SSE | both lanes stream; usage/TTFT; stop works |
| Memory | add → 3→4 facts, persisted | passed |
| Forge UI | simulate run | DONE, 58% → 8%, 28 layer bars |
| Station | dispatch modal + log | passed |
| Models | SERAVEX start/stop | ready after ~8–10 s, status correct |
| No-Python fallback | `DUET_PYTHON=/no/such/python` | job DONE via Node fallback, report `"fallback":"node"` |
| Shutdown | `/api/shutdown` | server exits, first-run marker intact |
| Desktop packaging | electron-packager x64 | Windows 158 MB zip, Linux 125 MB zip |

## Issues found and fixed in this build

1. **Engine grid broke at five engines** — the fifth card dropped alone.
   → `repeat(auto-fit, minmax(...))`.
2. **Null refusal baseline displayed as 0%** — misleading when `--no-eval-before`.
   → report shows `—`.
3. **First-run countdown did not reset visibly** when the target was edited.
   → countdown and progress reset immediately on input.
4. **`--layers` was accepted but ignored** by the abliteration pipeline.
   → layer filter now applied to the weight edit.
5. **Child processes could survive app close on Windows** (SIGTERM is abrupt).
   → `/api/shutdown` kills SERAVEX/jobs, then the server exits; desktop shell
   calls it before quitting.
6. **Memory was session-only** in the Grid.
   → persistent `memory.json` + add/delete/fold/search API and wired UI.
7. **SERAVEX start looked stuck** while torch imported.
   → explicit STARTING state and 2.5 s polling (ready in ~8–10 s on CPU).

## Known limitations (not falsely marked complete)

- Windows package is cross-built and was not executed on a Windows host in this
  workspace; Linux packaged app was executed.
- CUDA path (`bfloat16`, `device_map=auto`) is designed for the 3090 but this
  host has no GPU, so the local evidence is CPU-only.
- First boot on the owner’s machine will be real only after Python + CUDA torch
  are installed (`scripts/install-forge.ps1`); otherwise it labels the build as
  simulated.
- SERAVEX is a 1.67M seed checkpoint trained on 9.8 KB, not a production model.
- Station/Galaxy/Evolution/Security remain representative UI; memory is live.
- Phase 7 ablation research matrix and macOS/iOS/Android clients are not built.
- `govtest` requires Windows for its sandbox section.

## Build artifacts

See `/workspace/SHA256SUMS.txt` for digests and `/workspace/Duet-Matrix-*` for
archives. `START-HERE.txt` is included in each package.
