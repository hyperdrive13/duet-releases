# Duet Matrix Grid 0.10.0 (Windows)

A separate variant of Duet Matrix, with its own GPU engine, memory and agent crew. It has its own name and data folder and
**does not replace or update Duet Matrix 0.3.x**. Early release: built and tested on one PC (RTX 3090, Windows 11).

## Take a look
<img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/grid-station.png" alt="Station: the agent crew in 3D" width="100%">

<table>
<tr><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/grid-chat.png" alt="Chat: talk to your model, with memory, skills and tools"><br>Chat: talk to your model, with memory, skills and tools</td><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/grid-seravex.png" alt="SERAVEX: the head agent and Hazard mode"><br>SERAVEX: the head agent and Hazard mode</td></tr>
<tr><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/grid-memory.png" alt="Memory: what it remembers and why (with the sample entries of a new install)"><br>Memory: what it remembers and why (with the sample entries of a new install)</td><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/grid-security.png" alt="Security: what agents may do, audit log, emergency stop"><br>Security: what agents may do, audit log, emergency stop</td></tr>
</table>

<img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/grid-models.png" alt="Models: load a model, link other PCs" width="100%">

Pictures of a new install without a model loaded.

## Token speeds
| Slim Qwen3.6 35B on one RTX 3090 | tok/s |
| --- | ---: |
| One reply, average over eight topics | 373 |
| Chat of 12,000 tokens | 307 |
| Chat of 30,000 tokens | 289 |
| Chat of 60,000 tokens | 235 |

Every table, with how it was measured: [docs/BENCHMARKS.md](https://github.com/hyperdrive13/duet-releases/blob/matrix-grid/docs/BENCHMARKS.md).

## Start
1. Download `Duet-Matrix-Grid-0.10.0-Windows-x64.zip`, check it against `SHA256SUMS.txt`, unzip it to a folder of its own.
2. Start `Duet Matrix Grid.exe`. Windows may warn you, because the program is not signed.
3. Choose a model in **Models**. **No model is included**, and none is loaded without you.

Needs Windows 10/11 x64 with WebView2 (part of Windows 11). For the GPU engine: an NVIDIA card with a current driver, and
Python 3.12 with NumPy. Node.js is included.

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

Measured on one RTX 3090 with a slimmed Qwen3.6 35B that fits on the card completely: **373 tokens a second** on average
over eight topics. The ordinary Q4 file, which does not fit completely, was measured at 209 over eight topics. Your numbers
depend on card, model and what else uses the GPU.

### Agents
- One head agent with a crew: front-end and back-end coders, researcher, reviewer and two doctors that repair proved faults.
- Files, commands, web research with a fact check, small programs that combine tools, a plan that survives long tasks.
- A task counts as done only when its check passes. New in this version: a check that was refused leaves the task unfinished.
- Undo for file changes, lessons from what failed, skills the agents write and you approve.
- **The lab:** agents change Duet only in a copy. You say yes or no, and a change Duet does not start with is taken out again.

### Memory
- Kept on your PC (SQLite): where each memory came from, versions, corrections, forgetting, export and daily backups.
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
- Gemini, Claude and Grok need their programs installed and signed in.
- The bundled README and some documents still describe older builds in places. This page is current.
- Not signed, no installer and no automatic updates.

## This branch
The source of Duet Matrix Grid, as one snapshot. `engine/duet/duet-cpu.exe` (the CPU engine) is not in it: `tools/build-rust-app.ps1`
builds it with Rust (GNU toolchain). Tests: `node test/<name>.test.mjs`. Notes on earlier builds: `docs/README-older-builds.md`.
