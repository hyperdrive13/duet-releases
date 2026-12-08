# Handoff

**Branch** `directive` · **Base** master `11d1a95` · nothing pushed · see `LEDGER.md` for status of every item.

## Last verified (2026-12-06)
- Every suite in `test/` passes: govtest 32, galaxytest 35, toolboxtest 27, contracttest 23, immunetest 22, recalltest 7, evaluatortest 35, evolvegatetest 11, selfupdategatetest 8, evalschedtest 11, objectivestest 29, cognitiontest 17, creationstest 22, blueprinttest 17, failurestest 28, worldtest 23, backuptest 11, workerstest 24, resourcestest 14, strategiestest 13, degradetest 15, privatememtest 21, endurancetest 7, ownerauthtest 21, contexttest 13, curiositytest 29, experimentstest 52, identitytest 30, notifytest 22, synctest 21, slotgatetest 13, filetoolstest 10, helpertest 29, govgittest 34, ptyhosttest 11, watchdogtest 11, emptyreplytest 6, searchfilestest 10, updatequittest 6, duotest 32, remotetest 37, liveupdatetest 24 (self-update builds run all of them first)
- Older suites (kept outside the repo during this round): 106/106
- With the model on (PolyStrata, Qwen3.6-35B-A3B heretic): inference baseline, evaluator baselines, cognition comparison, a first objective end to end, latency under background load and endurance with the model, all in `LEDGER.md`
- UI: every rail panel opens with 0 console errors at 1280x860 and 900x700, in an isolated test copy (`DUET_USER_DATA=<test folder>`)

## Commands
- Run the tests: `node test/<name>.js` for each file in `test/` (Windows; the sandbox tests need the .NET Framework compiler that ships with Windows)
- Isolated test copy: set `DUET_USER_DATA` to a test folder, then `electron app --remote-debugging-port=9334` from the build root
- Pack: `node -e "require('./src/selfupdate').run({action:'build'})"` in `app/` → `dist/app.asar` (runs the test gate first; prints the blueprint impact of the changed files)
- Undo the sandbox's data labels: `sandbox-run-*.exe --unprotect <path>` (in `<data>/sandbox/bin`)

## Measure again
- Inference: `node docs/directive/bench.js http://127.0.0.1:8080 3` (the model must be on)
- Latency under background load: `node docs/directive/loadlat.js http://127.0.0.1:8080 <background streams> 5 [background slot limit]`
- Endurance with the model: `DUET_ENDURANCE_SEC=1800 DUET_ENDURANCE_MODEL=http://127.0.0.1:8080 node test/endurancetest.js`

## Watch out
- Duet's self-evolution edits and commits this source folder by itself when the model is on and Duet is idle. Once it stashed uncommitted work to commit its own change (the work was restored with `git stash pop`). Commit often, or turn self-evolution off while working here. Governance now refuses the model's git commands that discard uncommitted work (stash, reset --hard, checkout --, restore, clean -f), but it can still commit on the branch.
- The CPU helper starts with the main model's power switch and uses port 8091 or the next free one; its log is `llama-helper.log`. Turn it off in Matrix → Resources → CPU helper model.
- Remote control (Settings → Phone) is off by default; paired devices and the certificate are in <data>/remote. The Android app builds on GitHub Actions; the APK is on the android-latest release.
- Live updates: a window-only update runs from `<data>/live/<commit>` (`current.json` says which, and on which installed version); the next full install retires it. Testing one from source: start the test copy with `DUET_INSTALLED_COMMIT=<HEAD>` and `DUET_CTL_FILE=<test folder>/duet-ctl.json` for duetctl. The helper's review of updates is advisory only (it guessed too often to gate).
- Crash restart: `watchdog.log`, `run-state.json` and `watchdog-restarts.txt` in the data folder. A deliberate quit writes `watchdog-clean.json`; anything else counts as a crash.

## Next actions
1. Duet-vs-direct parity at equal settings (tests O); objectives that require every milestone before done; keep self-evolution from stashing a creator's uncommitted work.
2. Sandbox network isolation (needs an owner decision on a Windows feature); sync of creations, world facts and skills, and a live connection between the two computers; voice (needs speech models downloaded: owner decision); learning from profiles, context sizes and tools; Windows Hello sign-in instead of a PIN.
