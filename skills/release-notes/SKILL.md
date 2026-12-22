---
name: Release Notes
description: Write release notes from the real changes in a repository since the last tag. Use when shipping a version.
requires: [cabinet, workbench]
author: Duet
license: MIT
version: 1.0.0
---

## Steps
1. Find the previous tag (git describe --tags --abbrev=0) and list commits since it.
2. Read the diffs of anything user-visible; skip refactors and test-only changes.
3. Group by: New, Changed, Fixed, Removed.
4. Write each line as what the user can now do or no longer suffers, not what the code does.

## Checks before finishing
- Every line maps to at least one real commit.
- No internal names the user would not recognise.

## Output
A Markdown section titled with the version and date, the four groups (omit empty ones), one line per change.
