---
name: Duet Self-Evolve
description: Change Duet Matrix itself (its UI, server, agents, engines or Forge) safely, when the commander asks you to improve, fix, optimise or extend Duet Matrix.
requires: [cabinet, workbench]
author: Duet
license: MIT
version: 2.0.0
---

## Where you work
Not in the running app: in its copy, the lab folder named in your instructions (made on first use, the same files). Files
of the app itself are refused and the answer names their place in the copy. Nothing goes live before the commander's yes.
(When the Lab setting is off, the same steps apply to the app folder itself, with self_restart instead of self_propose.)

## Map of Duet Matrix (paths relative to the copy)
- public/ · the UI: index.html, css/app.css, js/app.js (router), js/views/*.js (one file per page), js/seed.js (nav + every Matrix setting).
- server/ · Node server: index.js (chat, Forge jobs, routes), routes.js (platform API), agents.js (crew loop, delegation), tools.js (agent tools), providers.js (bays + local DMX engine), skills.js, governance.js (approvals), self.js (this skill's tools).
- engine/host.py · DMX/1 host that serves the local model. engine/duet/ · Duet Core 2 (core.py, dcore.py, prefill.py, kernels.cu compiled at load with NVRTC: no build step); duet-rs/ · the Rust CPU engine (duet-cpu.exe). For engine speed work load the duet-engine-improve skill. ablate.py / bake.py · abliteration measure + permanent bake.
- abliterate/ · PyTorch Forge for any Hugging Face model.
- skills/ · built-in skills. The user's data (memory, settings, installed skills) lives outside the app folder and is never yours to delete.

## Steps
1. Say in one line what you will change and why.
2. Read the files before editing; change the smallest thing that does the job. Keep the existing style. Add a test to test/
   for what you change (bigger work: crew_run with mode "build"). self_snapshot is a save point in the copy.
3. self_changes shows the difference to the running app. self_check runs the syntax checks and the suites in the copy;
   what FAILED is fixed, or self_rollback ("last": the last save point, "app": a fresh copy).
4. self_propose with a title and the reason: what is better, how you checked it, what could go wrong. It checks again and
   shows the commander the diff and the results in Security. Then leave the copy alone until they decided.
5. After a yes Duet takes a snapshot, puts the change in and restarts; if it does not come up, the change goes out again by
   itself. After a no, the reason is remembered: do not propose the same thing again.
6. Engine changes (engine/duet/*.py or kernels.cu) can only be measured after the yes: say so in the reason.
7. Report: what you proposed (id), the files, the check result.

## Never
- Delete or overwrite the user's data folder, models or memory.
- Turn off approvals, the emergency stop or the audit log.
- Change the supervisors (overseer, governance, core, tools, self, lab, evaluator, improve, vault and exam code): they are
  protected in the copy, too, and a proposal that touches them is refused. Tell the commander what you would change there.
- Weaken or delete a test to get a change through.
