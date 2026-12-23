# Phase 1 — Complete project audit

> **Kept for the record, 17 December 2026.** This describes an early build. Many statements are no longer true: see the
> [README](../README.md), [HOW-IT-WORKS.md](HOW-IT-WORKS.md) and [SYSTEM-MAP.md](SYSTEM-MAP.md) for today.

**Date:** 2026-12-17
**Scope:** `/workspace/duet-releases` (original Duet Matrix 0.3.6 Electron project),
`/workspace/duet-matrix` (Grid UI / Forge build), and the SERAVEX work added here.
**Method:** source inventory, module read-through, dependency inspection, test
execution on this Linux host, and artifact verification.

---

## 1. Inventory

| Area | Evidence |
|---|---|
| Original source | 117 JavaScript files · 28,308 lines under `src/` |
| Largest modules | `main.js` 132 KB · `orchestrator.js` 111 KB · `local.js` 89 KB · `brain.js` 89 KB · `llamacpp.js` 54 KB |
| Renderer | 785 KB (Electron UI, ~30 modules) |
| Tests | 53 suites in `test/` |
| Dependencies | Electron, node-pty, xterm, marked, DOMPurify, adm-zip, electron-updater |
| Platforms | Windows 10/11 installer; `android/` and `remote-web/` present |
| Model assets | none in repo; engines and providers are driven at runtime |
| SERAVEX | no occurrence anywhere in the original repository |
| Grid build | 13 views, Node server, Forge pipeline, Windows/Linux Electron packages |
| Grid tests | `test/core.test.mjs` (12 checks) · `seravex/test_model.py` (9 checks) |

**Architecture map (current state)**

```
Windows / Linux desktop shell (Electron, new build)
        │ starts on loopback
        ▼
Duet Matrix server (Node)
  ├─ static Grid UI (13 views, theme B)
  ├─ /api/chat  ──► simulation  or  OpenAI-compatible endpoint
  ├─ /api/matrix ─► prompt × lane evaluation
  ├─ /api/abliterate ─► Forge job ─► abliterate/ablate.py
  ├─ /api/bootstrap ─► model discovery · python/torch/GPU check
  └─ build registry + first-run marker
        │
        ├─ PolyStrata / llama.cpp / LM Studio / vLLM (external)
        └─ SERAVEX seed server (python, :8090, own checkpoint)

Original Duet Matrix (separate Electron tree)
  main.js ── providers (Claude, Gemini, ChatGPT, Grok, Local)
          ├─ local engines: llama.cpp · PolyStrata · Strata · Ollama
          ├─ orchestrator / workers / jobs / hand-off
          ├─ memory-loop / identity / brain / recall
          ├─ governance / permissions / audit chain / sandbox
          ├─ evolution / evaluator / experiments
          ├─ station / galaxy / phone remote / sync
          └─ renderer (14 rail panels)
```

---

## 2. Test evidence (actually executed)

### Original project — 10 suites, 191 checks

| Suite | Result |
|---|---|
| duotest | 32 passed |
| strategiestest | 13 passed |
| texttoolstest | 28 passed |
| jobstest | 5 passed |
| identitytest | 30 passed |
| immunetest | 22 passed |
| recalltest | 7 passed |
| privatememtest | 21 passed |
| storetest | 9 passed |
| workerstest | 24 passed |

`govtest` ran 15+ governance checks successfully, then stopped at
`ERR Error: the sandbox needs Windows` — the .NET sandbox compiler is not
present on this Linux host. This is an environment limitation, not a logic
failure.

### Grid build — 12 checks

`node test/core.test.mjs`: server starts with isolated data, chat streams SSE,
Forge job completes, report has before/after, build card + BUILD.md written,
first-run marker written, state lists the build, first run cleared.

### SERAVEX — 9 checks + training

`python seravex/test_model.py`: forward shape, finite loss, gradients, generation,
tokenizer round-trip (including code), tokenizer reload.

Training run: 1.67M params, 80 steps, 37.4 s, **val loss 6.2616 → 4.5507**.

### Real abliteration runs

Two runs on `SmolLM2-135M-Instruct` (CPU, float32): 30 layers, 60 matrices
orthogonalised per run, model + direction + report saved. Second run used the
single-copy baseline evaluation order and selected layer 14.

---

## 3. Classification

| Subsystem | Original | Grid build | Status / note |
|---|---|---|---|
| Core orchestration | Functional | Partial | Grid server is independent; not integrated with original main.js |
| Provider routing (Claude/Gemini/ChatGPT/Grok) | Functional | Missing | Grid speaks OpenAI-compatible only |
| Local engines (llama.cpp, PolyStrata, Strata) | Functional | Partial | Proxy works; switching presets is manual |
| Chat / debate | Functional | Functional | Grid duet streams two lanes; simulation fallback |
| Persistent memory | Functional | Implemented (basic) | JSON store on server; add/delete/fold/search tested |
| Agent framework / Station | Functional | UI only | Grid pods are demonstrative |
| Evolution / evaluator | Functional | UI only | Grid charts are representative |
| Governance / security | Functional | UI only | Grid audit/toggles are demonstrative |
| **Ablation research lab** (Phase 7) | Missing | Missing | No architecture/dataset/quantisation comparison matrix yet |
| **Abliteration engine** (Phase 8) | Missing | Functional core | Harvest → direction → orthogonalise → evaluate → export |
| **SERAVEX model** (Phase 3) | Missing | Seed implemented | Architecture + tokenizer + trainer + server + checkpoint |
| Training infrastructure | Missing | Seed only | No SFT/DPO, no large corpus |
| Evaluation harness | Partial (evaluator module) | Partial | Refusal regex + usage stats only |
| Windows desktop | Functional (installer) | Functional (portable) | New build packaged x64 |
| Linux desktop | Missing | Functional (portable) | New build packaged x64 |
| macOS / iOS / iPadOS / Android | Android remote only | Missing | Phase 10 outstanding |
| Tests | 53 suites | 21 checks | Coverage incomplete |
| Documentation | README + handoff | READMEs + this audit | Phase 15 continuing |

---

## 4. Functional, partial, broken, missing

**Functional**
- Original provider CLIs and local engine lifecycle.
- Original memory, identity, governance, sandbox (on Windows), station, remote.
- Grid chat streaming, matrix run, live `/tokenize`, Forge job control.
- Real abliteration math and checkpoint export.
- SERAVEX forward/backward/training/serving at seed scale.
- Windows and Linux portable builds.

**Partially implemented**
- Grid UI data for Station, Memory, Galaxy, Evolution, Security (visual only).
- Hardware acceleration path (`device_map: auto`) — code present, only CPU tested.
- SERAVEX quality — 1.67M model on 9.8 KB corpus.
- Cross-device continuity; phone remote belongs to original app only.

**Broken**
- `govtest` on Linux due to missing Windows sandbox compiler (environment).
- No reproducible build for the original Electron app on Linux (Windows target).

**Missing**
- SERAVEX production checkpoint and corpus.
- Ablation research laboratory (Phase 7).
- Multi-agent execution in the new build (visual only).
- macOS/iOS/Android applications.
- Independent evaluation/red-team suites (Phase 8.7).
- Persistent memory implementation in the new build.

---

## 5. Reuse decisions

1. Keep the original Electron project untouched; it is the reference for feature
   semantics and already passes 191 unit checks.
2. The Grid build is the new Spline B-cyberpunk interface and Forge lab; it runs
   independently and can point at PolyStrata, llama.cpp, the SERAVEX seed server,
   or the original app's ports.
3. Abliteration is a real pipeline, not a mock; simulated mode is explicitly
   labelled.
4. SERAVEX starts as a genuine 1.67M seed so the full train → checkpoint →
   serve path is verifiable; larger configurations are documented but not
   claimed as trained.
5. No third-party weights are presented as SERAVEX.

---

## 6. Risks / limitations

- Grid UI ↔ original backend is not one process; two sources of truth exist.
- PolyStrata model switching is manual; the Grid cannot select a preset inside
  the engine.
- 3090/CUDA path is designed (`bfloat16`, `device_map=auto`, 20 s detection) but
  validated only on CPU here.
- Real Forge run requires Python + torch installed on the owner machine; first
  boot falls back to a labelled simulation otherwise.
- Refusal classification is regex-based; it is a relative signal, not a
  benchmark.

---

## 7. Next actions

1. Phase 2: expose a single backend contract so the Grid can call original
   subsystems (memory, station, governance) instead of representative data.
2. Phase 3: ingest a real corpus and train a 350M SERAVEX on the 3090.
3. Phase 7: add the ablation research matrix (architecture/dataset/quant
   comparisons) on top of the existing experiment ledger.
4. Phase 8: add method registry, version branches, hidden evaluation set,
   red-team prompts, checkpoint rollback to the Forge.
5. Phase 10: macOS build, then the Android app and iOS web/PWA client.
