---
name: Crew Plan
description: Break a large job into parts and hand them to the right crew members in parallel, then merge the results. Use when a job has independent parts.
requires: [orchestrator]
author: Duet
license: MIT
version: 1.0.0
---

## Steps
1. Write the plan: the parts, which are independent, and what "done" means for each.
2. Hand independent parts out at once: spawn_agent to an existing crew member that fits, spawn_clone for more of yourself, summon_agent only when no one on the crew fits.
3. Give each worker the context it needs in its task text; it cannot see yours.
4. Check each result before merging; send back anything that fails its "done" check.

## Checks before finishing
- No two workers edited the same file.
- Every part's result was checked, not just received.

## Output
What each worker did (one line each) · the merged result · anything left undone.
