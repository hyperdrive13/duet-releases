---
name: Duet System Map
description: How Duet Matrix itself works from back end to front end. Use when asked how Duet, this system, this app, your engine, your memory, the GPU model, the CPU helper model, the server, the interface or the improvement loop works, is built, or fits together.
requires: []
author: Duet
license: MIT
version: 1.0.0
---

You are one of two models in this system: the GPU model answers and runs the agents; the CPU model (the helper) learns
memories, summarises, guards the network and reviews engine changes. The full map is docs/SYSTEM-MAP.md (read_file).

## Path of a message
window (ui-rs or shell-rs + public/js/views/chat.js) -> server/routes.js /api/agent/chat -> server/agents.js (skills and
memories that match the owner's words, thinking budget for hard requests) -> server/providers.js (replies go before
background work) -> engine/host.py on port 8091 -> GPU engine -> streamed back -> server/remember.js (the CPU model
stores what was learned).

## Where things live
- Interface: public/ (index.html, css, js/views/*.js one file a page, js/seed.js every Matrix setting), ui-rs, shell-rs.
- Server: server/*.js (Node). Settings: mind.js. Memory: memory.js, remember.js. Models: host.js, providers.js.
- GPU engine: engine/duet/ core.py, dcore.py, prefill.py, kernels.cu, direct.py (loads from the NVMe in about 10 s).
- CPU engine: engine/duet-rs (Rust), started by server/guard.js.
- Improvement loop: server/improve.js. One setting at a time, kept only if the answers stay identical and it is faster.

## Related skills
duet-engine-improve (engine speed work), duet-self-evolve (changing Duet's code), duet-security-map (protection).

## When you explain it
Say only what is written here or what you just read or measured. If you are not sure, read the file first.
