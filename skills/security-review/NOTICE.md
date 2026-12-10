# Notice

`references/triage.md`, `references/evidence.md`, `references/agent-hardening.md` and
`references/ci-workflows.md` are adapted from **Claude-BugHunter** by Sachin Sharma
(https://github.com/elementalsouls/Claude-BugHunter, commit 5d1c9f319cc0a669ebc2066561b1a08aade72cba).
That project's skill content is licensed under Creative Commons Attribution 4.0 International
(https://creativecommons.org/licenses/by/4.0/). Changes: rewritten and shortened for defensive review of our own
code; bug-bounty, platform and submission material removed; only mitigations kept from the LLM material.

Not included, by design (reviewed 2026-12-08/10): every offensive or external-targeting skill (the `hunt-*`
attack skills, recon, OSINT, enterprise attack chains, mobile red-team pipelines, exploit completion), all slash
commands, the MCP server, the install scripts, `scripts/`, `engine/`, `cbh/`, and every payload or
prompt-injection string. `SKILL.md` and `references/node-electron.md` are Duet's own.
