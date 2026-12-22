---
name: Test-First Fix
description: Fix a bug by first writing a test that fails because of it, then making it pass. Use for any reported bug in code on this PC.
requires: [cabinet, workbench]
author: Duet
license: MIT
version: 1.0.0
---

## Steps
1. Reproduce the bug with the smallest command you can. Save the exact output.
2. Write a test that fails for that reason. Run it and confirm it fails the same way.
3. Make the smallest change that fixes the cause, not the symptom.
4. Run the new test and the existing suite.
5. If anything else broke, fix it or revert and report.

## Checks before finishing
- The new test failed before the fix and passes after.
- The full test suite was run, with the counts reported.

## Output
Cause (one line) · files changed · test name · suite result (passed/failed counts).
