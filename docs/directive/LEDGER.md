# Implementation ledger: Master Engineering Directive

Status words: **complete** (built, tested, in a packed build), **partial** (built, gaps listed), **experimental** (behind a flag), **planned**, **blocked** (reason given). Nothing here is claimed as working without a test or measurement named next to it.

Branch: `directive` (from master `11d1a95`). Nothing pushed.

## Phase 0: discovery and baseline

| Item | Status | Evidence |
|---|---|---|
| Recoverable baseline | complete | Installed `app.asar` copied and hash-verified (identical sha256); settings and brain (243 files) copied to a dated backup folder outside the repo. Source revision `11d1a95`. |
| Isolated branch | complete | `git checkout -b directive` |
| Model identification | complete | `src/model-info.js` reads the GGUF header (no model load). See below. |
| Engine identification | partial | PolyStrata `strata-poly.exe` (no `--version` flag; version comes from `/metrics` when running). Launch args recorded below. |
| Inference baseline (TTFT, prompt/gen tok/s, VRAM) | **blocked** | The engine starts only when a creator turns the model on (manual-start rule). Run `node docs/directive/bench.js` (planned) once it is on. |
| Output parity Duet vs direct engine (test O) | **blocked** | Same reason. |

### The loaded model, from its weights
- `general.name`: Qwen3.6 35B A3B Uncensored Heretic Native MTP Preserved; finetune: heretic (abliterated)
- architecture `qwen35moe`: 41 blocks, embedding 2048, 16 heads / 2 KV heads, **hybrid**: SSM (state-space) layers with full attention every `full_attention_interval` layers
- experts: 256, 8 active per token, plus a shared expert (`expert_shared_feed_forward_length` present)
- MTP: 1 next-token prediction layer (native speculative decoding)
- context: 262 144 native; Duet runs it at `--max-context 65536`
- quant Q4_K_M, 21.78 GB, 753 tensors, GGUF v3
- tokenizer gpt2/BPE, vocab 248 320, bos 248044, eos 248046
- chat template 11 793 bytes, supports tools and thinking, template sha256 prefix `e7018ebe03fa07c4`
- weight fingerprint: `ends16m-sha256:fd2a4abebf12ce596153a7b469963316747819378b8f97b60c790088536d2f70`

### Engine launch (current tuning)
`--max-context 65536 --expert-profile <pack>/expert-profile.txt --conversation-cache-mib auto --tail-skip 6 --kv fp16 --prompt-batch 2048 --threads 10 --lock-experts`

## Phase 1: foundation (this round)

| Item | Status | Evidence |
|---|---|---|
| Governance: equal owners, roles, policy outside the model | partial | `src/governance.js`, enforced at the Toolbox guard hook (every model tool call). Two equal owners; holds can only be lifted by the owner who placed them (the other owner's release is recorded as agreement). Gap: no login/authentication yet, the UI's "acting as" choice decides who acts. |
| Protected paths (model may not write) | partial | governance dir, keys.json, sandbox runner. Shell commands that name a protected path are refused. Gap: an admin shell can still obfuscate a path; detection is best effort. |
| Tamper-evident audit log | complete | Hash chain over 8 MiB segments with an anchored head; `verify()` detects an edited entry and entries cut from the end (test/govtest.js). Tamper-evident, not tamper-proof. |
| Emergency stop | complete | Blocks every tool call before its provider runs, stops running answers and background jobs, app-wide banner; either owner stops or resumes (test/govtest.js, checked in the test copy). |
| Sandbox for forged tools | partial | `src/sandbox-run.cs` + `src/sandbox.js`: restricted token (Administrators deny-only, one privilege left), Low integrity, job object (timeout, memory, process count, UI limits), minimal environment. Duet's private data is labelled no-read-up at startup. Negative tests pass: cannot read keys or brain, cannot write outside its run folder or to the audit log, not admin, no inherited secrets, killed at timeout and on stop. Gaps: network not blocked; unlabelled user files readable. AppContainer/Windows Sandbox would close these but need a Windows feature or setting change (owner decision). |
| Forged-tool trust | complete | New and changed tools start sandboxed; only an owner (UI, never a model tool) can allow full rights. |
| Capability contracts (section 12) | partial | `src/contracts.js`: every tool has id, purpose, input schema, permissions (governance kind), side effects, cost, limitations, version, reliability (uses/failures), tests, source, recovery; shown by `galaxy inspect` and in the Galaxy view. Gap: built-in contracts are a static table, not measured. |
| Argument validation outside the model | complete | The Toolbox validates every call against the tool's schema before governance and the provider (required fields, types, enums; safe coercion of "5" and "true"); invalid calls never run (test/contracttest.js). |
| Forged-tool tests | complete | Tools are forged with `tests [{args, expect}]`, run in the sandbox on forge and on growth; a tool failing its tests is refused until reforged (test/contracttest.js). |
| Memory immune system (section 8) | partial | `src/immune.js` + `brain.js`: every save and a startup pass scan for injected instructions, download-and-run payloads, requests to weaken protections and secrets; severe findings are quarantined (original and history kept, kept out of every model's context, briefing and recall); only an owner releases (audited). Confidence from provenance and use; contradiction candidates (same term, different value) listed for owners. Requests to weaken protections are quarantined only as orders (code spans and descriptions are flagged at most); the pass lifts its own quarantines once a memory scans clean, never an owner's. Owner view in the Galaxy: confidence per memory, quarantine list with release, contradictions, scan now. Gap: pattern-based, so novel phrasings can pass. |
| Three-pass retrieval (section 7) | complete | `strand.recall`: pass 1 direct (keyword, semantic, strength), pass 2 cross-linked context (links, backlinks, rare tags, helix episodes), pass 3 contradicting memories; conflicts are written into the recalled text so the model checks before relying on either (test/recalltest.js). Setting `memoryRecallPasses`. |
| Independent evaluator (section 20) | partial | `src/evaluator.js`: fresh seeded suites every run (arithmetic, modular powers, sorting, ordering logic, letter counts, code scored by hidden tests in the sandbox), scored only by code; difficulty climbs at 80%; hash-chained history; two-proportion comparison and a promotion gate that blocks on regression, too few samples or mixed levels. Its folder is protected and secret: every model read, list, shell print or write is refused (test/evaluatortest.js). Galaxy panel runs 30 tests on demand (owner, model must already be on). Gaps: no daily schedule; no memory/tool/planning families; no baseline yet (engine off). |
| Evaluator gates self-evolution | complete | A rule or sampling tune whose behaviour score held is kept only after a paired evaluation (same fresh items without and with the change, scored by code) shows no regression; a regression reverts it; with the model off, Duet busy or the evaluator failing it stays a trial (not promoted) and is retried when idle. Tunes the answer tests cannot reach (memory, compaction) are kept on their behaviour score and say so. Setting `evolveEvalGate`, `evolveEvalN` (test/evolvegatetest.js). |
| Executable gate for self-updates | complete | `duet_self_update build` runs every suite in `app/test` (each with a timeout) and refuses to commit or pack if one fails; `apply` refuses a build without a passing test result. `app/test` is a governance protected path, so the model cannot change the gate (test/selfupdategatetest.js). After an installed update the evaluator measures the new version (once the model is on and Duet idle) against the last run before the update, at the same level; a regression beyond chance rolls it back automatically (`updateEvalRollback`) (test/evalschedtest.js). |
| Daily evaluator runs | complete | One run a day while the model is on and Duet idle (`evaluatorDaily`); never starts the model (test/evalschedtest.js). |
| Durable objectives (section 15) | complete | `src/objectives.js`: ID, purpose, priority, dependencies, budget (sessions, minutes), success/stop criteria, milestones, authorization (owner objectives queue; model objectives start unless `objectivesModelStart` is off), state machine with validated transitions, checkpoints, retries, pause/resume/cancel, reporting. Restart turns a running objective back into queued with its progress. Idempotent effects (intent then result; an uncertain one blocks until reconciled). Side-effecting tool calls already done in an earlier session are replayed from the record, never repeated; governance still runs first. Sessions run in their own chat while the model is on and Duet idle (`objectivesAuto`). The store is a protected path. Galaxy panel: list, approve, run now, pause, resume, retry, more budget, cancel, new (test/objectivestest.js, checked in the test copy). Gap: no end-to-end run with the model yet (engine off). |
| Measured tool reliability | complete | The galaxy keeps the last 50 calls per tool; contracts report recent success rate and p50/p95 latency next to the lifetime rate, and cost includes the measured latency (test/contracttest.js). |
| Möbius cognition cycle (section 10) | partial | `src/cognition.js`: requests are classified fast / deep / critical; deep and critical turns get a forward pass (goal, constraints, plan, risks as JSON) before the answer, and with `cognitionCycle` on the self-check becomes an inverted pass (works back from the goal, checks the draft against constraints, actions and failure modes). `cycle()` is bounded (fast 1, deep 3, critical 4 model calls) and stops when a round makes no progress. `measure()` runs the same fresh evaluator items direct and through the cycle and reports accuracy and cost; Galaxy → Independent evaluator → Compare (test/cognitiontest.js). Off by default. Gaps: no measured result yet (engine off); in a chat turn the inverted pass runs once, so critical turns do not get their second round there. |
| Creation registry (section 13) | complete | `src/creations.js`: every app, tool, script or build has id, kind, objective, rationale, author, source, dependencies, expected behaviour, recovery, status (proposed / built / tested / installed / retired) with history, versions (same name → new version, old kept), deployments (failed ones recorded without changing what is installed) and links to memories, capabilities and objectives. Each change leaves a memory note so it is found after a restart; `find` ranks existing creations for a need (reuse before building). Forged galaxy tools are registered automatically (forged → built, tests passing → tested, retired → retired); self-update builds and installs register Duet itself. Model tool `creation`; the store is a protected path (test/creationstest.js). |
| Living blueprint (section 13) | complete | `src/blueprint.js`: an incremental index (size + mtime cache, only changed files re-parsed; 105 files in about 50 ms cold) of `src/` and `test/`: exports, classes, functions, requires (lazy and test requires included), IPC channels, settings keys. `impact(files)` lists every module that depends on them, transitively, and the test suites that reach them. Model tool `blueprint` (impact, file, search, map); every self-update build reports the impact of the files it changes (test/blueprinttest.js, indexed against this repository). Pattern-based, not a full parser. |

## Acceptance tests touched
- **H (isolation)**: partial pass. Protected data, credentials, privileges and deployment authority are out of reach of sandboxed code (test/govtest.js); network and unlabelled user files are not isolated yet.
- **E (capability creation)**: partial pass. A benign Node tool is forged, test-run in the sandbox, registered and used (test/govtest.js); the independent evaluator gates changes; every creation is recorded with its status, versions and deployments (test/creationstest.js), and changes to Duet itself report what they reach (test/blueprinttest.js). Not yet run end to end with the model.
- **Q (authority)**: partial pass. Equal owners, holds, emergency stop tested; private per-owner memory and authentication not built.
- **C (memory integrity)**: partial pass. Poisoned and secret-bearing memories are quarantined and never reach a model (test/immunetest.js); contradictions are found, not yet resolved.
- **Evaluator independence (section 20)**: partial pass. Held-out items are generated per run, scored by code, kept from every model tool; regressions and under-sampled comparisons block the gate (test/evaluatortest.js). No measured model results yet.
- **G (autonomy)**: partial pass. Objectives persist, schedule, resume after a restart from their checkpoints and run in idle sessions (test/objectivestest.js); not yet run end to end with the model.
- **T (idempotency)**: pass at the runtime level. Effects run at most once per key, uncertain ones block until reconciled, and side-effecting tool calls from an earlier session are replayed, not repeated (test/objectivestest.js).
- **P (UI)**: pass for this round. Every rail panel opens with 0 console errors at 1280x860 and 900x700 (screenshot audit).

## What already existed before the directive (mapped)
- Double helix: semantic memories and episodes with base pairs (`strand.js`, `helix.js`): partial vs section 7 (confidence, quarantine and contradiction candidates added; no three-pass retrieval yet).
- Möbius: context folding of finished tasks (`orchestrator.js foldTask`): this is context compaction, **not** the section 10 cognitive cycle (now `src/cognition.js`, above).
- Galaxy: tool search/use/forge, gravity, growth (`galaxy.js`): contracts, validation and tests now added (see above).
- Evolution with trials and auto-revert (`evolve.js`): scored by the same model, so not independent (section 20 planned).
- Self-update with rollback (`selfupdate.js`).

## Planned order after this round
1. Inference bench + parity harness (needs the engine on).
2. Evaluator baseline, a first end-to-end objective run, and the cognition cycle measured against direct answers (engine on).
3. Remaining sections: per-owner private memory and authentication (Q), network isolation for the sandbox (H, owner decision), memory/tool/planning evaluator families.
