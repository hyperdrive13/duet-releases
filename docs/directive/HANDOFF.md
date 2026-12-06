# Handoff

**Branch** `directive` · **Base** master `11d1a95` · nothing pushed · see `LEDGER.md` for status of every item.

## Last verified (2026-12-06)
- Every suite in `test/` passes: govtest 32, galaxytest 35, toolboxtest 27, contracttest 23, immunetest 22, recalltest 7, evaluatortest 22, evolvegatetest 11, selfupdategatetest 8, evalschedtest 10, objectivestest 29, cognitiontest 17, creationstest 22, blueprinttest 17, failurestest 28, worldtest 23, backuptest 11, workerstest 24, resourcestest 14, strategiestest 13, degradetest 15, privatememtest 21, endurancetest 7, ownerauthtest 21, contexttest 13, curiositytest 29, experimentstest 52, identitytest 30, notifytest 22, synctest 21; evaluatortest now 31, evalschedtest 11 (self-update builds run all of them first)
- Older suites (kept outside the repo during this round): 106/106
- UI: every rail panel opens with 0 console errors at 1280x860 and 900x700, in an isolated test copy (`DUET_USER_DATA=<test folder>`)

## Commands
- Run the tests: `node test/<name>.js` for each file in `test/` (Windows; the sandbox tests need the .NET Framework compiler that ships with Windows)
- Isolated test copy: set `DUET_USER_DATA` to a test folder, then `electron app --remote-debugging-port=9334` from the build root
- Pack: `node -e "require('./src/selfupdate').run({action:'build'})"` in `app/` → `dist/app.asar` (runs the test gate first; prints the blueprint impact of the changed files)
- Undo the sandbox's data labels: `sandbox-run-*.exe --unprotect <path>` (in `<data>/sandbox/bin`)

## Blocked
- Inference baseline and output parity (tests O, scorecard): the engine starts only when an owner turns the model on.
- Evaluator baseline and the cognition-cycle comparison: same reason (Galaxy → Independent evaluator → Run 30 tests / Compare Möbius cycle vs direct, once the model is on).

## Next actions
1. With the engine on: TTFT / prompt / generation tok/s / VRAM baseline, evaluator baseline, cognition cycle vs direct, a first objective run end to end, then Duet-vs-direct parity at equal settings.
2. Sandbox network isolation (needs an owner decision on a Windows feature); sync of creations, world facts and skills, and a live connection between the two computers; voice (needs speech models downloaded: owner decision); learning from profiles, context sizes and tools; Windows Hello sign-in instead of a PIN; endurance with the model running (`DUET_ENDURANCE_SEC=1800 node test/endurancetest.js`).
