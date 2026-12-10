# Hardening an app that runs a model with tools

Mitigations adapted from Claude-BugHunter `skills/hunt-llm-ai` by Sachin Sharma (CC BY 4.0, modified: only the
defensive guidance is kept; no attack text or payload of any kind is included here).

1. Everything the model reads from outside (documents, web pages, files, tickets, code comments, tool output,
   retrieved memory, imported skills) is untrusted data, even inside the model's own context.
2. Keep instructions and data separate in the prompt; retrieved content may never override the system or owner
   instructions. Label tool results as tool output.
3. Tool output can't trigger tool calls on its own: each call is the model's proposal and passes the same
   checks (schema, governance, mode) as any other.
4. Each tool gets the narrowest scope it needs; an agent never holds credentials broader than its owner's.
5. Risky actions need a human: new outbound destinations, writes outside the work folder, deletes, payments,
   permission changes, publishing, running downloaded code. Enforce it in code (Duet: modes + governance),
   not in the prompt.
6. Fetch tools: allowlist hosts where possible; refuse private, loopback and link-local ranges and cloud metadata
   addresses; re-check after redirects; resolve then connect to the checked address (no rebinding).
7. Rendering model output: no remote images or other auto-loading resources (they can carry data out in the
   URL); strip raw HTML; CSP blocks unexpected origins.
8. Memory and retrieval are scoped per owner/project in the data layer, and tested: owner A's query never returns
   owner B's private notes.
9. No secrets in system prompts or anything the model can see; assume context can be repeated back.
10. A model's refusal is not a security control; authorization happens in the tool/data layer.
11. Strip or reject invisible characters in untrusted input before the model sees it:
    Unicode tag characters `/[\u{E0000}-\u{E007F}]/u`, zero-width `/[\u200B-\u200D\u2060\uFEFF]/`,
    bidi controls `/[\u202A-\u202E\u2066-\u2069]/`. Flag rather than silently drop when reviewing.
12. Log every tool call with its arguments' fingerprint and a correlation id; alert on repeated refused calls
    and unusual egress.
13. Cap steps, retries and loop depth so a runaway agent stops.
14. Code-execution tools run sandboxed: no network by default, limited filesystem, non-admin.
15. Validate tool arguments against the schema and reject unknown fields.
16. Code the agent writes reaches a build or release only through tests and an independent check.
17. Test these properties with fixed regression prompts in a fixture, twice in fresh sessions; one odd output is
    not a result. A claimed leak needs a planted canary to count.
