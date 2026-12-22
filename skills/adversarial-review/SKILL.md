---
name: Adversarial Review
description: Try to break finished work, then try to refute each finding, before reporting anything. Use before handing back code, a plan or a claim.
requires: [cabinet]
author: Duet
license: MIT
version: 1.0.0
---

## When to use
Before you report that work is done, or when asked to review someone else's work.

## Steps
1. State in one line what the work claims to do.
2. List the ways it could fail: wrong inputs, edge cases, missing files, wrong assumptions, things that only work on this PC.
3. For each, look for evidence in the actual files or output. No evidence, no finding.
4. Then argue against each finding: is it really reachable? Does something else already handle it?
5. Keep only findings that survive step 4.

## Checks before finishing
- Every finding names the file and line, or the exact command and output.
- Nothing is reported from memory or guesswork.

## Output
A short list: finding · where · why it breaks · the fix. If nothing survived, say "no confirmed problems" and what you checked.
