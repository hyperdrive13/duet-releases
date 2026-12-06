# Handoff

**Branch** `directive` · **Base** master `11d1a95` · nothing pushed · see `LEDGER.md` for status of every item.

## Last verified (2026-12-06)
- `node test/govtest.js` 32/32 (governance, audit chain, emergency stop, sandbox negative tests, sandboxed forged tools)
- `node test/galaxytest.js` 35/35, `node test/toolboxtest.js` 27/27, `node test/contracttest.js` 20/20, `node test/immunetest.js` 17/17
- Older suites (kept outside the repo during this round): 106/106 (rerun after the contract and immune work)
- UI: every rail panel opens with 0 console errors at 1280x860 and 900x700, in an isolated test copy (`DUET_USER_DATA=<test folder>`)

## Commands
- Run the tests: `node test/govtest.js`, `node test/galaxytest.js`, `node test/toolboxtest.js`, `node test/contracttest.js`, `node test/immunetest.js` (Windows; the sandbox tests need the .NET Framework compiler that ships with Windows)
- Isolated test copy: set `DUET_USER_DATA` to a test folder, then `electron app --remote-debugging-port=9334` from the build root
- Pack: `node -e "require('./src/selfupdate').run({action:'build'})"` in `app/` → `dist/app.asar`
- Undo the sandbox's data labels: `sandbox-run-*.exe --unprotect <path>` (in `<data>/sandbox/bin`)

## Blocked
- Inference baseline and output parity (tests O, scorecard): the engine starts only when an owner turns the model on.

## Next actions
1. With the engine on: TTFT / prompt / generation tok/s / VRAM baseline, then Duet-vs-direct parity at equal settings.
2. Owner view in the Galaxy for quarantined memories, confidence and contradictions (IPC `memory:immune`, `memory:release` exists).
3. Three-pass memory retrieval.
4. Bounded Möbius cognition cycle behind a flag, measured against direct answers.
