# Duet Matrix Grid

A separate variant of Duet Matrix, with its own GPU engine, memory and agent crew. It has its own name and data folder and
**does not replace or update Duet Matrix 0.3.x**. Early release: built and tested on one PC (RTX 3090; Windows 11, now CachyOS Linux).

## Take a look
<img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-crew.png" alt="Crew: the agents at work" width="100%">

<table>
<tr><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-chat.png" alt="Chat: the first message was in another chat. It remembered the dog"><br>Chat: the first message was in another chat. It remembered the dog</td><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-memory.png" alt="Memory: what it knows, and where each fact came from"><br>Memory: what it knows, and where each fact came from</td></tr>
<tr><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-matrix.png" alt="The Matrix: every setting of how it thinks"><br>The Matrix: every setting of how it thinks</td><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-security.png" alt="Security: what agents may do, audit log, emergency stop"><br>Security: what agents may do, audit log, emergency stop</td></tr>
<tr><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-models.png" alt="Models: load a model, link other PCs"><br>Models: load a model, link other PCs</td><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-seravex.png" alt="SERAVEX: the head agent"><br>SERAVEX: the head agent</td></tr>
</table>

Real pictures of the current source (22 December 2026), taken on a fresh copy with a made-up owner, Sam, and the real model. The speed in the corner is one moment, not the benchmark.

## Proven numbers

| Measured on one RTX 3090, 22 December 2026 | Duet | llama.cpp, best setting we found |
| --- | ---: | ---: |
| 4 agents at once, all together | **507 tok/s** | 397 |
| 2 agents at once | **487 tok/s** | 303 |
| 1 agent | **398 tok/s** | 237 |
| Reading a prompt of 8,000 tokens | 2,203 tok/s | **4,455** |

Same card, same evening, same model file (slim Qwen3.6 35B), same jobs; the better of two runs each. On a quiet screen four agents held
**522 to 536 tok/s** for 45 seconds. Other windows that draw on the card take up to 15 %.

| Memory | Result |
| --- | ---: |
| Finds a right past chat in the first 5 results ([LongMemEval-S](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned), 470 public questions) | **96.2 %** |
| Finds *every* needed chat in the first 5 / first 10 | 83.0 % / 92.3 % |
| Looks up one of 10,000 memories | 1.2 ms |

These speeds were measured on Linux, with the source of 0.10.1 beta 2 before its last bug fixes; the fixes cost no speed we could measure. All tables, the weak spots and how to repeat the tests:
[Benchmarks](https://github.com/hyperdrive13/duet-releases/blob/matrix-grid/docs/BENCHMARKS.md).

## How the Matrix and the memory work

- **The Matrix** is one set of rules for thinking (141 settings) that every model follows: how freely it writes, which skills it gets,
  what agents may touch, how much it remembers.
- **The memory** belongs to Duet, not to the model. It learns facts as you talk, replaces what is no longer true, keeps the source and
  the old versions, and writes down what did *not* work.
- **The Möbius loop** joins the two: what is known informs a task, the task's result becomes new knowledge, and Duet remembers which
  tools and agents worked with it before.
- **It stays on your PC.** Cloud models do not get your memories unless you allow it.

Step by step, with pictures of the flow: [How it works](https://github.com/hyperdrive13/duet-releases/blob/matrix-grid/docs/HOW-IT-WORKS.md).

## Beside other programs

| | Duet | Others |
| --- | --- | --- |
| Speed | writes 1.3 to 1.7 times as fast as llama.cpp on this card and model | llama.cpp reads prompts twice as fast and runs on far more hardware |
| Memory | links facts to the agents and tools that used them; keeps failures as lessons; no cloud needed | Mem0, Zep and Letta search by meaning, which is better at vague questions |
| Agents | a crew that shares one pass of the card; every tool call is checked by plain code | bigger projects are used and tested by far more people |

The full comparison, with sources: [Comparison](https://github.com/hyperdrive13/duet-releases/blob/matrix-grid/docs/COMPARISON.md).

## Start
**Windows.** Newest: [beta 0.10.1-beta.2](https://github.com/hyperdrive13/duet-releases/releases/tag/v0.10.1-grid-beta.2). Before that: [0.10.0](https://github.com/hyperdrive13/duet-releases/releases/tag/v0.10.0-grid).
1. Download the `Windows-x64.zip`, check it against `SHA256SUMS.txt`, unzip it to a folder of its own.
2. Start `Duet Matrix Grid.exe`. Windows may warn you, because the program is not signed.
3. Choose a model in **Models**. **No model is included**, and none is loaded without you.

Needs Windows 10/11 x64 with WebView2 (part of Windows 11). For the GPU engine: an NVIDIA card with a current driver, and
Python 3.12 with NumPy. Node.js is included; the beta brings Python and NumPy, too.

**Linux.** From the same [beta](https://github.com/hyperdrive13/duet-releases/releases/tag/v0.10.1-grid-beta.2), or the source of this branch: `scripts/linux.sh check`, `setup`,
`run`. See [docs/LINUX.md](docs/LINUX.md).

## What is in it

### Duet Core: our own engine
- Runs GGUF and Hugging Face safetensors on NVIDIA cards with our own GPU programs, built on your PC at first use. No
  Visual Studio and no CUDA toolkit needed.
- Model families: Qwen3.5/3.6 (dense and mixture-of-experts), Qwen4 35B, Llama, Mistral, Qwen2 and Qwen3. Also reads FP8, GPTQ and
  AWQ files. Gemma and DeepSeek are not supported.
- Guesses several tokens ahead with the model's own draft head and with text already in the chat.
- Models larger than the card: parts move between the GPU, RAM and the NVMe drive while it writes.
- Context up to 256K with a window that grows as needed, 8-bit conversation cache, up to 8 replies side by side.
- Checks the model parts it holds in RAM and repairs damaged ones from the drive.
- A second engine in Rust runs a helper model on the CPU.

Since 0.10.0 (in the beta): up to four agents share one pass, and free places in it check guesses. Qwen4 35B runs as a slower model that got more of our test
questions right (154 of 177, against 140 for Qwen3.6). Your numbers depend on card, model and what else uses the GPU.

### Agents
- One head agent with a crew: front-end and back-end coders, researcher, reviewer and two doctors that repair proved faults.
- Files, commands, web research with a fact check, small programs that combine tools, a plan that survives long tasks.
- A task counts as done only when its check passes. New in this version: a check that was refused leaves the task unfinished.
- Undo for file changes, lessons from what failed, skills the agents write and you approve.
- **The lab:** agents change Duet only in a copy. You say yes or no, and a change Duet does not start with is taken out again.

### Memory
- Kept on your PC (SQLite): where each memory came from, versions, corrections, forgetting, export and daily backups.
- "Forget" takes a memory out of every search and answer. Its words can still be in old versions, logs and backups.
- Belongs to Duet, not to the model: changing models loses nothing. Can be synced between your own installations.

### Other models as helpers
- Claude, Gemini and Grok through their own command-line programs and your own subscriptions, with their tools switched off.

### More than one person or PC
- Phone access with pairing codes, a chat site for invited friends (each with private memory), links between two Duets with
  signed exchange of artifacts, skills and tools, and compute nodes on your network. All need you to set them up.

### Safety
- An Overseer in code, separate from the models, checks every tool call and protects the security files.
- Risky commands wait for you. **Hazard mode** lets agents run admin commands, installs, permission changes and recursive
  deletes without asking: it is off, and you should know what that means before you turn it on. Disk wipes, `git push` and
  shutdowns ask even then.
- Emergency stop, audit log, owner PIN with a lockout, a network guard, and a sealed exam to judge changes.

### Also
- Abliteration tools for models you own: measuring, automatic search, live or as a permanent copy.
- A Rust window instead of Electron, and a 3D station view.

## Known limits
- Linux is in beta: run on one PC so far (CachyOS, RTX 3090). See docs/LINUX.md.
- Windows and Linux come from the same source and get the same version number. How the downloads are made: docs/BUILDING.md.
- Gemini, Claude and Grok need their programs installed and signed in.
- The bundled README and some documents still describe older builds in places. This page is current.
- Not signed, no installer and no automatic updates.

## This branch
The source of Duet Matrix Grid, as one snapshot. `engine/duet/duet-cpu.exe` (the CPU engine) is not in it: `tools/build-rust-app.ps1`
builds it with Rust (GNU toolchain). Tests: `node test/<name>.test.mjs`. Notes on earlier builds: `docs/README-older-builds.md`.
