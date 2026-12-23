# Duet Matrix Grid: the whole system, front to back

Two models work together on this PC.
- GPU model (the main one): answers chats, runs the head agent and the crew, uses tools. Engine: Duet Core 2.
- CPU model (the helper): learns memories from each chat, summarises long chats, reviews network traffic for the guard,
  reviews engine changes the GPU model proposes. Engine: duet-cpu, written in Rust. Also a chat source of its own ("cpu").

## One chat message, end to end
1. Window: ui-rs (native Rust) or shell-rs (WebView2) shows public/ (js/views/chat.js); the phone uses the same page.
2. POST /api/agent/chat (server/routes.js). Older turns ride along as a rolling summary, the last 8 word for word.
3. server/agents.js builds the prompt: fixed system part (cached by the engine), then the skills and memories that match
   the owner's own words. Hard requests think first, within a token budget.
4. server/providers.js sends it to the engine host (engine/host.py, port 8091, protocol DMX/1). Replies always go before
   background work.
5. The engine reads the prompt, then writes tokens; text streams back into the window.
6. server/remember.js: the CPU model stores durable facts from the message; a correction replaces the old fact.

## GPU engine (engine/duet)
A mixture-of-experts model: each token uses 8 of 256 experts a layer. Weights load straight from the NVMe (direct.py).
The busiest experts sit in VRAM, the few cold ones in a small pinned RAM pool and trade places as topics change
(adapt_every, adapt_swaps, adapt_decay). Speed comes from: CUDA graphs (a whole decode step replayed in one launch),
MTP drafts (the model guesses the next token and checks it, same output), prompt-lookup drafts (copied text), int8
tensor-core prompt reading in chunks, flash attention, an 8-bit KV cache. VRAM kept free: 2.5 GB, 1.5 where the owner allows it.
The context window is elastic: it starts with room for 32K tokens and takes VRAM pages from the expert pool as a chat
grows, up to 256K, then gives them back (DUET_KV_ELASTIC, DUET_KV_START). Every expert has a checksum: RAM on this PC
flips bits, so an expert is checked whenever it passes through RAM and re-read from the drive when it is wrong
(health: ram_repairs). Qwen4 (q4.py) shares one pass between up to four chats and guesses up to three tokens ahead. It answers more test questions
right than Qwen3.6 but writes about half as fast (docs/BENCHMARKS.md), so Qwen3.6 stays the default.
Up to four chats are rows of one pass: every weight is read once for all of them; free rows check guesses (crewguess.py).
The CPU expert tier only helps when 10% or more of the experts are outside VRAM; forced on with fewer, it slows decoding.

## CPU engine (engine/duet-rs)
Reads GGUF, AVX2 int8 kernels, 8 threads at low priority, 16-bit KV cache. Its limit is RAM bandwidth, not threads.
On load it re-reads the file and repairs any byte that RAM got wrong.

## Memory (server/memory.js, SQLite)
Types: fact, preference, project, procedural, skill, episode. Every record has a source, a verification state, a version
and what it replaced. Search is full text, ranked by match, recency, verification and use. Idle time turns episodes into
lasting knowledge (mind.js).

## Security (details: the duet-security-map skill)
Governance (approvals, emergency stop), the Overseer (blocks and stops agents, protects its own files), the network
guard (blocks attacking addresses), the friend site and phone bridge behind a Cloudflare tunnel with their own logins.

## Long tasks (server/workcare.js)
A tool result too long for the model is saved whole and says so; read_file pages with from. A run that outgrows its
window is folded (old results shrink). write_file and edit_file check JS, Python and JSON at once and keep the old
version: undo_files puts it back. finish_check sets a command that must pass before the task counts as done. write_skill
saves a playbook as a draft the owner switches on. New rules (evolution.js) must win on unseen questions, beyond luck.

## Getting better
server/improve.js: while nobody is chatting, the GPU model proposes one engine setting, the CPU model reviews it, plain
code measures and decides: kept only if every answer is byte-identical and it is faster beyond the noise. Results become
memories both models read next time. Code changes are made in a copy of the app
(server/lab.js, <data>/lab), checked there and go live only with the owner's yes (Security, Changes to Duet).

## How an agent works (server/agents.js)
40 steps, then one without tools to say where things stand; out of steps or a failing finish check is "unfinished", not
"done". A call that failed twice the same way is not run a third time. The plan (tool plan) is kept beside the conversation.
The owner can say something to a running task (POST /api/tasks/<id>/say). Text from outside is marked as data
(server/foreign.js). What did not work is remembered as lesson_negative and withdrawn when it works (server/tethers.js).
crew_run mode "build": coders, reviewer, doctors for proved faults (two rounds at most), then the check.

## Linux
The same system, with the OS calls behind platform checks (server/platform.js, direct.py, duet-rs/src/drive.rs and sys.rs):
scripts/linux.sh, docs/LINUX.md.
