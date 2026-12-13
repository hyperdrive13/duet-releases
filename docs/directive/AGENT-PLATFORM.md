# Local agent platform: checklist and status

Second owner directive (2026-12-08): turn Duet's local models into a working agent platform. This file is the
durable checklist; resume from it. Status words as in `LEDGER.md`: **pass** (measured with the real models, evidence
named), **partial**, **missing**, **blocked** (reason). Unit tests with stub models are labelled *(stub)*.

Rule for this work: extend what exists (toolbox, governance, workers, objectives, galaxy, sandbox, helper, duo),
do not replace it. Upstream code (Cline, Taste Skill, BugHunter) is installed only after review and owner approval.

## Phase 0: audit (2026-12-08)

Runtime found: PolyStrata 0.1.66 on `http://127.0.0.1:8080/v1` (Qwen3.6-35B-A3B heretic, native MTP, 64K context,
2 slots, all 10,496 experts in VRAM, 18.7 GiB), CPU helper llama.cpp b12927 on `:8091` (Qwen3.5-4B heretic, 16K, 1 slot).
Hardware: RTX 3090 24 GB, i9-10900K, 64 GB RAM. Note: 3 memory-type bug checks in 10 days (0x50, 0x1A, 0x50);
the engine runs a stability-first profile (`../engine-tuning-research.md` in the build root) and heavy load tests wait.

Baseline (2026-12-08, stability profile): generation 151 tok/s, first token 66 ms; 1,423-token prompt 141 tok/s;
alone 158 tok/s / with one background stream 92 tok/s (`docs/directive/bench.js`, `loadlat.js`).
Idle: GPU 1.6 GB without the engine, CPU 14 %, RAM 21 / 64 GB.

| ID | Status | What exists | Gap to close |
|---|---|---|---|
| A01 | partial | Chat modes, TurnRunner, local agent loop; 46 suites; inference baseline | Output parity Duet vs engine direct; chat-window regression check |
| A02 | pass (Gate A) | Native OpenAI tool calls + text fallback parser, schema check, governance guard (`local.js`, `toolbox.js`) | A test driving the real engine through a tool call |
| A03 | pass (Gate A) | Both runtimes, real GPU model, hidden test 5/5 (below) | Make it a repeatable acceptance run; trim Duet's redundant re-verification |
| A04 | pass (Gate B) | Helper takes background/quick work, falls back to main on error | Difficulty/uncertainty routing and escalation, routing reasons recorded |
| A05 | pass (Gate B) | Duo review (helper critiques, main revises), one resident copy each | A split shared objective; check no second weight load |
| A06 | pass (workflows) | create/run/spawn_agent, Workers limits, parent cancel, 25-step default, narrowing across all providers | Nested delegation stays off (workers have no agent tools) |
| A07 | pass (workflows) | Objectives state machine, restart requeue, intent-before-effect, uncertain calls, milestones before done, jobs outlive Duet | Live restart of the real Duet not yet exercised (unit + real-process tests only) |
| A08 | pass *(unit)* | Emergency stop, turn stop, risk-graded approval (ask in chat, refuse unattended), owner-only objective control | Live approval prompt in the installed Duet not yet clicked through |
| A09 | pass *(unit)* | Memories on disk; skill reviews, checksums and activations persist (governance folder) | Restart of the installed Duet not yet exercised |
| A10 | partial | Reviewed design skill `duet-design-taste` (Taste MIT, adapted, Duet tokens measured), selected for UI tasks | Gate C live run (a real component, measured checks, activation recorded) |
| A11 | partial | Defensive `security-review` skill (own workflow + CC BY 4.0 adapted triage/evidence/CI/agent-hardening), no offensive content | Gate D live run on a flawed fixture, Security Center record |
| A12 | pass *(unit)* | Protected paths, schema checks, malformed JSON refused, unoffered tools ignored, project-folder write scope, risk classifier | Shell commands are judged by pattern (best effort); skill import scanning is the skills phase |
| A13 | partial | Low-integrity sandbox, update test gate, rollback (restart + live window) | Sandbox network/user-file reads; restart rollback unit test |
| A14 | partial *(unit)* | Galaxy panel sections, Skills tab, e-stop banner; **Security Center** (rail → Security, `src/securitycenter.js`, `src/renderer/security-ui.js`): live agent view (answers in progress, activity, sub-agents with budgets, background jobs, open objectives; polled every 2 s and refreshed on events), skill review status, mode/cloud/holds/grants/pending, emergency stop (the existing governance stop); `test/securitycentertest.js` *(unit, real Governance and Workers)* | Not yet checked visually in a running Duet; no findings/regression list in the Security Center yet (A11, Gate D); workflow manager view |
| A15 | pass *(unit)* | Owner-only "cloud models off" switch in Governance: only the local model, retries and teachers included; fails closed | Full local workflow with it off not yet run end to end in the installed Duet |
| A16 | pass *(unit + measured)* | Resources.admit, SlotGate, worker queue; loadlat numbers | SlotGate queue bound |
| A17 | partial *(unit)* | Two equal owners, owner-only hold release, hash-chained audit, PIN; **audit list in the Security Center**: newest first, filter by tool/agent/decision/action and search, 50 per page, secrets masked in the main process, chain verify | Dual-owner actions where required; audit list not yet checked visually in a running Duet |
| A18 | partial | Forge as before; skills: quarantine until owner review, scan, checksum, re-review on any change, baseline, export to Cline | Forged tools/skills through experiments before promotion |

Also found: autonomy modes (Chat/Assisted/Agent/Autonomous/Development) don't exist as such (pieces: `localTools`
full/ask/off, evolve, objectivesAuto); no skill manifest registry (SKILL.md with name/description only); after an
unclean exit the watchdog says it switches the model on, but the engine did not start (seen 2026-12-08 17:01).

## Upstream review (2026-12-08, read only; details with citations in the build root `docs/upstream-cline.md`, `docs/upstream-skills.md`)
- **Cline**: ``cline/sdk` 0.2.2 (Apache-2.0, Node 22+, 0.x churn) and CLI `cline` 3.0.76 (native Windows binary ~148 MB,
  `--json` line events, `-c` workspace, `--data-dir`, `--plan`, `--worktree`). Native OpenAI function calling; provider
  `openai-compatible` with a base URL fits PolyStrata. Risks: `--auto-approve` defaults to true with no command allow
  list; telemetry on by default (`CLINE_TELEMETRY_DISABLED=1`). Only the 35B model qualifies (64K); not the 4B helper.
  Plan: CLI subprocess adapter first (process isolation, no Node 22 inside Electron), confined to a Duet-owned
  workspace and data dir, behind Duet's governance; Duet's own loop stays the default runtime.
- **Taste Skill** (Leonxlnx/taste-skill, MIT, `952435f`): provenance confirmed. Its Stop hook runs a script every turn
  and its scripts fetch from the network. Plan: a Duet-written design skill from its references, palettes and type
  data, no hooks or scripts, MIT notice kept.
- **Claude-BugHunter** (elementalsouls, MIT code + CC BY 4.0 docs, `5d1c9f3`): no skill reviews your own code; most
  target external hosts; autopilot scanning; literal prompt-injection strings in `hunt-llm-ai`. Plan: rewrite only
  triage-validation, evidence-hygiene, the CI-workflow review part of hunt-cicd and the LLM mitigations into defensive
  skills with attribution; import no commands, MCP servers, scripts or install steps.

## Gate A (2026-12-08, evidence JSON in the build root `docs/gate-a-*.json`; harness `docs/directive/gate-a/gate-a.js`)
Task: a Node project with a planted bug (parseInt drops decimals, blank lines become NaN). The agent writes report.js,
runs the given check, sees it fail, fixes parse.js, re-runs; then a hidden test it never saw grades the folder.
- **Cline 3.0.76** (`gate-a.js cline`), inside Duet's Low-integrity sandbox, provider `openai-compatible` → PolyStrata,
  telemetry off, state in the run folder: **pass**, 17 s, 10 tool calls: check fails (no report.js), writes report.js,
  runs it (NaN), fixes parse.js (parseFloat + skip blanks), 4.75, check PASS, hidden 5/5. Earlier runs, kept: one
  failed on prompt quoting (harness bug); one fixed the bug by reading before running (hidden 4/5, then 5/5 with a
  clearer spec) — the task now requires running the check before changing parse.js.
- **Duet's own loop** (`gate-a.js duet`, a real chat in the running Duet, local model, tools on, not sandboxed):
  **pass**, 166 s, 18 tool calls: check fails ("NaN"), edits parse.js, check PASS, hidden 5/5. Calls 8–17 re-read every
  file twice (self-check / duo re-verification after the work was done): an efficiency gap to fix.
- **CPU helper** (`gate-a.js helper`): judges the Cline run's tool timeline as JSON: **pass**, 3 s, outcome and fix match
  the recorded result. The first try returned nothing in 60 s (thinking on, 200 tokens) and was flagged to escalate;
  thinking is now off for this call.
- Cline runs need its `--auto-approve` (default true, no allow list), so it runs only inside the sandbox; the sandbox
  does not block network or reading unlabelled files (stated limits).

## Gate B (2026-12-08; harness `docs/directive/gate-b/gate-b.js`, evidence `docs/gate-b-*.json` in the build root)
New `src/router.js` (+ `test/routertest.js`, 20 checks *(stub)*): routes by kind, tools, risk, prompt length, helper
availability and the helper's measured success per kind, recording reasons; helper answers must pass the task's
validator, and UNSURE, low confidence, invalid output or an error escalate to the main model with the reason; main-model
work has a bounded queue (refused at once when full); background tasks ask the resource budget; a signal stops a task
wherever it is. Wired into Duet (`duetctl route run|status`, stats in the data folder).
Live run on both engines (one resident copy each): **pass**.
- Shared task: the helper classified 10 failing-test reports (8/8 correct on the ones with a known answer, ~7 s each);
  report #9 ("Test failed.") came back at confidence 0.5, escalated, and the main model answered UNSURE; report #10
  ("exit code 1") the helper labelled env with high confidence — a wrong-confidence miss the validator can't catch.
  The main model then wrote the fix for the logic bug: passes 4 executed test cases, 0.8 s.
- Cancellation: a long main-model answer stopped 7 ms after the stop; first token on the next request 233 ms
  (baseline 295 ms), so the engine was free.
- Backpressure: 6 main-model tasks at once with 1 running / 2 waiting allowed: 3 completed, 3 refused within 0 ms.
- Found: the helper's single slot is shared with Duet's own background jobs (first token 104 s while they ran) and
  it read prompts at ~30 tok/s with 2 threads. Now `helperThreadsBatch` (default 4) sets `-tb` apart from `-t`.
  Gap: the router doesn't see the helper's queue yet; Duet's background path (`local.chatOnce`) still uses its own
  helper-or-fallback logic rather than the router.

## Workflows (2026-12-10; `test/workflowtest.js`, 22 checks, with real PowerShell/WMI processes for jobs)
- Intent before effect: a side-effecting tool call inside an objective is written to disk as intent before it runs.
  After a restart a call left at intent is uncertain: the brief lists it, and the identical call is not repeated
  blindly the first time (the model is told to check whether it happened); done calls are replayed in later sessions.
- Done needs every milestone ticked (an owner can still close it); failing is always allowed and retries.
- An objective an owner created or approved can be paused, resumed or cancelled only by an owner.
- Sub-agents get only the tools their parent answer has (all providers, not just the built-in tools), plus read-only
  memory/mailbox tools, and always a step budget (`subAgentSteps`, or 25 when it is 0); a worker whose tools the
  parent lacks is not started.
- Background jobs run as their own script started through WMI (parent WmiPrvSE, outside Duet's job object), append
  output to their log and write their exit code to a file, so a restart neither kills them nor loses the result.
- Gap: not yet exercised by restarting the installed Duet mid-objective (needs an install).

## Modes, scope and cloud switch (2026-12-10; `src/modes.js`, `test/modestest.js`, 58 checks)
- Five modes, chosen by an owner in Galaxy → Governance and kept in governance state (no model tool can write it):
  Chat (no tools but memory), Assisted (reads run, everything else asks), Agent (routine work inside the project
  folders runs; Duet starts nothing by itself), Autonomous (as Agent, plus objectives/evolution/curiosity in the
  background), Development (as Autonomous, plus Duet's own code and writes outside the project folders).
  A Duet that never picked one keeps what its old tool switch did (full → Development, ask → Assisted, off → Chat).
- Risk categories need an owner in every mode: privileged (flashing, disks, registry, services, elevation),
  destructive (recursive deletes, force push, history rewrite, dropping data), external (push, publish, email,
  sending data), credential, permission (ACLs, policy, firewall, accounts), install (system-wide), and writes
  outside the project folders. In a chat the owner gets the approval prompt with the reason; in a turn Duet started
  by itself the step is refused and listed as a request ("grant like this" / dismiss). Approvals and refusals are
  in the audit chain.
- Durable grants: categories or a tool, optionally a pattern, a folder and an end date (e.g. privileged commands
  matching ^(adb|fastboot) for 30 days). Owners add and revoke them; a model cannot.
- Cloud models off (A15): one owner switch; enabledModels then returns only the local model, new and retried
  cloud turns are refused, teachers stop; if the check fails, cloud stays off.
- Limits: commands are classified by pattern, so an obfuscated command can slip past (the sandbox and protected
  paths remain the hard boundaries); not yet exercised in the installed Duet.

## Skill registry (2026-12-10; `src/skillreg.js`, `src/skill-pack.js`, `test/skillregtest.js`, 42 checks)
- Every skill Duet knows (Duet, Claude, Gemini, Codex folders) gets a manifest (SKILL.md + optional skill.json:
  version, pinned source, licence, activation keywords/kinds, allowed tools, scope, role, compatibility), a
  checksum over all its files, and a scan for hooks, injection text, invisible characters, network calls,
  installers, scripts, credentials and offensive content (shown to the reviewer; never a verdict by itself).
- Local models load only skills an owner approved, and only while the files match the approved checksum; any
  edit makes it "changed" until re-reviewed. Reviews live in the governance folder (no model tool can write it).
  The `skill` tool (list / search / load) records each activation; the system prompt lists approved skills only.
- First start: skills already in use and clean on the scan are approved once as a baseline (on this PC: all 17
  Duet skills pass); Duet's own three skills stay trusted while their text matches the release. Claude/Gemini/
  Codex plugin skills wait for review before the local models see them.
- `exportTo(dir)` copies approved skills for a Cline run (its skills folder), so both runtimes use the same set.
- Packaged skills (`app/skills`, installed into the brain, refreshed on update, local edits kept):
  `duet-design-taste` (Taste Skill MIT `952435f, rewritten for a desktop app; Duet's tokens and measured
  contrast: `--muted` is 4.33:1 on the background, under 4.5) and `security-review` (Duet's workflow and
  Electron/Node checklist; triage, evidence hygiene, CI review and agent hardening adapted from Claude-BugHunter
  `5d1c9f3, CC BY 4.0). Both install as "needs review". Excluded: all hooks, scripts, network fetches,
  installers, offensive skills, payloads and prompt-injection strings.
- Brain → Skills shows each skill's review state, scan, version, licence and source, with Approve / Reject /
  Withdraw (owner-gated, audited).

## Security Center (2026-12-12; `src/securitycenter.js`, `test/securitycentertest.js`, 67 checks)
- Read-only IPC only: `security:audit` (one query object, checked: known keys, types, limit 1–200, decision from a fixed list; anything else is refused), `security:agents` and `security:summary` (no arguments). The window reaches them through `window.duet.security` (invoke only). Owner actions (emergency stop, resume, mode, grants) stay on the existing governance handlers.
- The audit list reads the segments newest first and stops after 20,000 entries; hash fields are not sent; tokens, keys, passwords, Bearer values, URL passwords and private keys are masked in arguments, reasons and details before they leave the main process. Reading never repairs a broken chain (Verify still reports it).
- Live agents: running answers (chat, models, how long, started by Duet or an owner), activity, sub-agents (role, budget, steps, parent), background jobs, open objectives; each source is read on its own, so one failing is reported and the rest still shows.
- Not yet: checked visually in a running Duet; findings and regression results (A11 Gate D); dual-owner actions.

## Plan (in order; each gate before the next)
1. [x] Upstream review (above)
2. [x] Gate A with the real GPU model: workspace-scoped agent writes a program, runs it, sees a planted failure,
       fixes it, an independent test passes; events recorded. Helper completes one bounded task.
3. [x] Routing (A04/A05): difficulty/uncertainty router with recorded reasons, escalation, cancellation
4. [x] Workflows (A06/A07): durable intent-before-effect, budgets, nested limits, restart test
5. [x] Modes and scope (A08/A12/A15): five modes mapped onto existing switches, workspace scope, external-off
6. [~] Skill registry (A09/A18) [x], Taste and security skills written [x], Gates C and D [ ]: manifest, quarantine, review, checksum, promotion; Taste (A10) and BugHunter (A11)
7. [~] UI (A14/A17): Security Center with live agents and the audit list [x] *(unit; not yet checked in a running Duet)*, skills manager [x] (Brain → Skills), workflow manager [ ]
8. [ ] Acceptance run A01–A18 with evidence
