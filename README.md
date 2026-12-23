# Duet Matrix

Two versions, side by side. They have separate names and data folders, and one does not replace the other.

| Version | For whom | Download |
| --- | --- | --- |
| **Duet Matrix Grid 0.10.1 beta 2** (newest) | several agents at once are faster, Crew page, many fixes; Windows and Linux; a beta | [both downloads](https://github.com/hyperdrive13/duet-releases/releases/tag/v0.10.1-grid-beta.2) |
| **Duet Matrix Grid 0.10.0** | the new interface and our own engine; early release, best with an NVIDIA card | [Windows zip](https://github.com/hyperdrive13/duet-releases/releases/download/v0.10.0-grid/Duet-Matrix-Grid-0.10.0-Windows-x64.zip) · [release](https://github.com/hyperdrive13/duet-releases/releases/tag/v0.10.0-grid) · [source](https://github.com/hyperdrive13/duet-releases/tree/matrix-grid) |
| **Duet Matrix 0.3.6** | the established app with installer and updates | [guide below](#duet-matrix-036) |

## Duet Matrix Grid 0.10.0

A separate variant of Duet Matrix, with its own GPU engine, memory and agent crew. It has its own name and data folder and
**does not replace or update Duet Matrix 0.3.x**. Early release: built and tested on one PC (RTX 3090; Windows 11, now CachyOS Linux).

### Take a look
<img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-crew.png" alt="Crew: the agents at work" width="100%">

<table>
<tr><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-chat.png" alt="Chat: the first message was in another chat. It remembered the dog"><br>Chat: the first message was in another chat. It remembered the dog</td><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-memory.png" alt="Memory: what it knows, and where each fact came from"><br>Memory: what it knows, and where each fact came from</td></tr>
<tr><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-matrix.png" alt="The Matrix: every setting of how it thinks"><br>The Matrix: every setting of how it thinks</td><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-security.png" alt="Security: what agents may do, audit log, emergency stop"><br>Security: what agents may do, audit log, emergency stop</td></tr>
<tr><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-models.png" alt="Models: load a model, link other PCs"><br>Models: load a model, link other PCs</td><td width="50%"><img src="https://raw.githubusercontent.com/hyperdrive13/duet-releases/matrix-grid/docs/images/live-seravex.png" alt="SERAVEX: the head agent"><br>SERAVEX: the head agent</td></tr>
</table>

Real pictures of the current source (22 December 2026), taken on a fresh copy with a made-up owner, Sam, and the real model. The speed in the corner is one moment, not the benchmark.

### What is new compared with Duet Matrix 0.3.6
| | Duet Matrix 0.3.6 | Duet Matrix Grid 0.10.0 |
| --- | --- | --- |
| Local models | llama.cpp, PolyStrata, Strata or another server | our own GPU engine (Duet Core) and a CPU engine in Rust; outside engines still possible |
| Interface | Electron | new cyberpunk interface with a 3D Station, in a Rust window |
| Agents | local agent and Station crew | head agent with coders, researcher, reviewer and doctors; a task is done only when its check passes |
| Changing itself | skills and self-evolution | the lab: changes are tried in a copy, you say yes or no |
| Memory | chat memory and galaxy | sources, versions, corrections, forgetting, sync between your PCs |
| Sharing | phone app | phone access, a site for friends, links between two Duets, compute nodes |
| Safety | governance and approvals | also an independent Overseer, network guard, owner PIN lockout and a sealed exam |

**Latest changes**
- Writing speed of the slim 35B went from 309 to 373 tokens a second, and long chats got up to half as fast again.
- Registry and sparring: two linked Duets exchange signed artifacts, skills and tools, and think a question through together.
- The lab, more crew roles, and Grok as a helper next to Claude and Gemini.
- A task whose check was refused no longer counts as done.
- The Hazard mode and Security pages say exactly what runs without asking.

### Proven numbers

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

These speeds were measured on Linux, with the source of [0.10.1 beta 2](https://github.com/hyperdrive13/duet-releases/releases/tag/v0.10.1-grid-beta.2) before its last bug fixes; the fixes cost no speed we could measure. All tables, the weak spots and how to repeat the tests:
[Benchmarks](https://github.com/hyperdrive13/duet-releases/blob/matrix-grid/docs/BENCHMARKS.md).

### How the Matrix and the memory work

- **The Matrix** is one set of rules for thinking (141 settings) that every model follows: how freely it writes, which skills it gets,
  what agents may touch, how much it remembers.
- **The memory** belongs to Duet, not to the model. It learns facts as you talk, replaces what is no longer true, keeps the source and
  the old versions, and writes down what did *not* work.
- **The Möbius loop** joins the two: what is known informs a task, the task's result becomes new knowledge, and Duet remembers which
  tools and agents worked with it before.
- **It stays on your PC.** Cloud models do not get your memories unless you allow it.

Step by step, with pictures of the flow: [How it works](https://github.com/hyperdrive13/duet-releases/blob/matrix-grid/docs/HOW-IT-WORKS.md).

### Beside other programs

| | Duet | Others |
| --- | --- | --- |
| Speed | writes 1.3 to 1.7 times as fast as llama.cpp on this card and model | llama.cpp reads prompts twice as fast and runs on far more hardware |
| Memory | links facts to the agents and tools that used them; keeps failures as lessons; no cloud needed | Mem0, Zep and Letta search by meaning, which is better at vague questions |
| Agents | a crew that shares one pass of the card; every tool call is checked by plain code | bigger projects are used and tested by far more people |

The full comparison, with sources: [Comparison](https://github.com/hyperdrive13/duet-releases/blob/matrix-grid/docs/COMPARISON.md).

### Start
1. Download `Duet-Matrix-Grid-0.10.0-Windows-x64.zip`, check it against `SHA256SUMS.txt`, unzip it to a folder of its own.
2. Start `Duet Matrix Grid.exe`. Windows may warn you, because the program is not signed.
3. Choose a model in **Models**. **No model is included**, and none is loaded without you.

Needs Windows 10/11 x64 with WebView2 (part of Windows 11). For the GPU engine: an NVIDIA card with a current driver, and
Python 3.12 with NumPy. Node.js is included.

### What is in it

#### Duet Core: our own engine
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

#### Agents
- One head agent with a crew: front-end and back-end coders, researcher, reviewer and two doctors that repair proved faults.
- Files, commands, web research with a fact check, small programs that combine tools, a plan that survives long tasks.
- A task counts as done only when its check passes. New in this version: a check that was refused leaves the task unfinished.
- Undo for file changes, lessons from what failed, skills the agents write and you approve.
- **The lab:** agents change Duet only in a copy. You say yes or no, and a change Duet does not start with is taken out again.

#### Memory
- Kept on your PC (SQLite): where each memory came from, versions, corrections, forgetting, export and daily backups.
- "Forget" takes a memory out of every search and answer. Its words can still be in old versions, logs and backups.
- Belongs to Duet, not to the model: changing models loses nothing. Can be synced between your own installations.

#### Other models as helpers
- Claude, Gemini and Grok through their own command-line programs and your own subscriptions, with their tools switched off.

#### More than one person or PC
- Phone access with pairing codes, a chat site for invited friends (each with private memory), links between two Duets with
  signed exchange of artifacts, skills and tools, and compute nodes on your network. All need you to set them up.

#### Safety
- An Overseer in code, separate from the models, checks every tool call and protects the security files.
- Risky commands wait for you. **Hazard mode** lets agents run admin commands, installs, permission changes and recursive
  deletes without asking: it is off, and you should know what that means before you turn it on. Disk wipes, `git push` and
  shutdowns ask even then.
- Emergency stop, audit log, owner PIN with a lockout, a network guard, and a sealed exam to judge changes.

#### Also
- Abliteration tools for models you own: measuring, automatic search, live or as a permanent copy.
- A Rust window instead of Electron, and a 3D station view.

### Known limits
- Linux is in beta: run on one PC so far (CachyOS, RTX 3090). [Download](https://github.com/hyperdrive13/duet-releases/releases/tag/v0.10.1-grid-beta.2) · [guide](https://github.com/hyperdrive13/duet-releases/blob/matrix-grid/docs/LINUX.md).
- Gemini, Claude and Grok need their programs installed and signed in.
- The bundled README and some documents still describe older builds in places. This page is current.
- Not signed, no installer and no automatic updates.

---

# Duet Matrix 0.3.6

**One Windows app for Claude, Gemini, ChatGPT, Grok and your own local AI models.** Ask one model, or let several work a
problem out together and hand you one answer. Your local model isn't just a chatbot: it is a full agent that can read
and write files, run commands, build and test programs, search the web, remember what it learns, and improve itself.

[![Download for Windows](https://img.shields.io/badge/Download-Duet%20Matrix%200.3.6%20for%20Windows-00e5ff?style=for-the-badge&logo=windows)](https://github.com/hyperdrive13/duet-releases/releases/download/v0.3.6-matrix/Duet-Matrix-Setup-0.3.6.exe)
&nbsp;[All releases](https://github.com/hyperdrive13/duet-releases/releases)

Duet Matrix is a variant of **Duet**, created by [@elevated1204](https://github.com/elevated1204) and
[@hyperdrive13](https://github.com/hyperdrive13). It installs **beside** the original Duet: it has its own name, its
own data folder and its own ports, so both can be installed at once.

<p align="center">
  <img src="docs/images/matrix-chat.png" alt="Duet Matrix: the chat window" width="820" />
</p>

---

## What's new in 0.3.6

- **Phone access without Tailscale.** The Android app works on its own: find your PC on Wi-Fi, scan the QR code in
  Duet, paste a link or type a code. Away from home, turn on **Settings → Phone → Allow access from outside my home**
  (off by default). Duet asks your router to forward its port, adds a Windows Firewall rule for its own port and
  locks out addresses that keep guessing codes. Tailscale still works, as an optional extra, and Duet never changes
  your Tailscale settings.
- **Fewer crashes and less lost data.** A damaged `chats.json` entry no longer crashes the window. Damaged settings
  and memory files are moved aside instead of being overwritten. Switching engines stops the previous server so it
  doesn't keep holding the GPU, and Strata stops when Duet quits.
- **NEXUS partners**, **Claude model fallback**, a 30-minute limit per teacher, and a tab-by-tab pass over the UI.

Full notes: [Duet Matrix 0.3.6 release](https://github.com/hyperdrive13/duet-releases/releases/tag/v0.3.6-matrix).

---

## Contents

- [What's new in 0.3.6](#whats-new-in-036)
- [What you get](#what-you-get)
- [Install](#install)
  - [Option A: the installer (easiest)](#option-a-the-installer-easiest)
  - [Option B: from a terminal (PowerShell, cmd or GitHub CLI)](#option-b-from-a-terminal)
  - [Option C: build it from source](#option-c-build-it-from-source)
  - [Updates](#updates)
  - [Uninstall](#uninstall)
- [First start](#first-start)
- [Set up a local model (choose your engine)](#set-up-a-local-model-choose-your-engine)
- [Your local model as a full agent](#your-local-model-as-a-full-agent)
- [Station: watch your crew work](#station-watch-your-crew-work)
  - [Schedules](#schedules)
  - [Channels: Telegram, Discord and Slack](#channels-telegram-discord-and-slack)
- [Tour of the app](#tour-of-the-app)
- [Use Duet from your phone](#use-duet-from-your-phone)
- [Everyday use](#everyday-use)
- [Settings worth knowing](#settings-worth-knowing)
- [Where your data lives](#where-your-data-lives)
- [Safety](#safety)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Repository layout](#repository-layout)

---

## What you get

| | |
|---|---|
| **Many models, one window** | Claude, Gemini, ChatGPT and Grok run through their official command-line tools (your own sign-ins), and your local model runs on your PC. Light one key to ask that model, or several to have them debate and write one combined answer. |
| **Any local engine** | **llama.cpp** (Duet downloads and runs it), **PolyStrata**, **Strata**, or **any OpenAI-compatible server** (LM Studio, Jan, vLLM, KoboldCpp, TabbyAPI and others). Switch any time in Models → Server type. |
| **A real agent, not a chatbot** | The local model has tools: run commands, read, write and edit files, search files, browse and search the web, plan, spawn sub-agents, run workflows, and forge new tools for itself. It works step by step until the job is done. |
| **Watch your crew work** | The **Station** is a pixel space station where every model has a bay and every sub-agent a pod. A lit desk is a live run, the gear lights up when an agent really uses the web, files or commands, and a harness log lists every step. Switch gear off to take that capability away from every agent. |
| **Channels** | Give your crew tasks from **Telegram, Discord or Slack** and get the answer back there. Only the people you allow are answered, the bot tokens stay encrypted on your PC, and no port is opened. |
| **Schedules** | Tasks the crew runs by itself: every weekday at 09:00, every 2 hours, and so on. The result can be posted to a channel. |
| **Budgets** | Today's tokens per model against its daily budget, shown in the Station (a bar under each bay). |
| **Futuristic HUD** | The whole window is a neon command console. Each model's panel at the top has its own action while it works: Claude a turning solar ring, Gemini twin orbiting stars, ChatGPT green code rain, Grok glitch bands, Local a reactor core. Click a panel to add or remove that model from your next message. Replies stream in as colour-coded readouts, code shows as a terminal. |
| **Memory** | The Möbius memory core remembers facts, episodes and skills across chats, recalls what matters for each message, and folds duplicates together. |
| **Self-evolution** | The model scores its own answers, writes rules for itself, tunes its settings and proposes code changes. Every change is a trial and is undone if answers get worse. |
| **Full control** | The **Matrix** panel shows every setting (172 of them), from sampling per role to server flags, with import and export. |
| **Safety built in** | Governance checks every action, an emergency stop, a hash-chained audit log, owner PINs, and a sandbox for tools the model writes itself. |
| **Phone remote** | The **Duet Remote** Android app and a free iPhone home-screen web app. Pair by Wi-Fi discovery, QR scan, link or code. Works at home without Tailscale, and away from home with the opt-in **outside access** setting (off by default) or, optionally, Tailscale. |
| **Partners (NEXUS)** | Connect your Duet Matrix to a partner's Duet Matrix or Duet Matrix EXO (Settings → Partners, off by default). Both owners approve, messages are signed and end-to-end encrypted, and you can revoke at any time. |
| **A crew on any model** | Each agent picks its engine (local, Claude, Gemini, ChatGPT or Grok). Team runs work in parallel, as a pipeline, as a debate with a judge, or under a supervisor. Background runs and reviews live in their own **Self-evolution** tab instead of filling your chats. |
| **Self-healing** | A crash watchdog restarts Duet, stalled replies are retried, and updates roll back automatically if the new version doesn't start. |
| **Updates from this repository** | **Settings → Updates** checks this repository's releases (never the original Duet's), downloads a newer Duet Matrix and installs it when you restart. |

---

## Install

You need **Windows 10 or 11 (64-bit)**. For local models, an NVIDIA graphics card helps a lot: 16 GB or more of video
memory for the larger models, less for small ones. Cloud models (Claude, Gemini, ChatGPT, Grok) need no graphics card.

### Option A: the installer (easiest)

1. Download **[Duet-Matrix-Setup-0.3.6.exe](https://github.com/hyperdrive13/duet-releases/releases/download/v0.3.6-matrix/Duet-Matrix-Setup-0.3.6.exe)**
   (about 121 MB) from the [Releases page](https://github.com/hyperdrive13/duet-releases/releases).
2. Double-click it. Windows may show **"Windows protected your PC"**, because the installer isn't code-signed yet: click
   **More info → Run anyway**.
3. Pick where to install (or keep the default) and click **Install**. No administrator rights are needed: it installs
   for your Windows user only.
4. Start **Duet Matrix** from the Start menu or the desktop shortcut.

### Option B: from a terminal

**PowerShell** (downloads, installs silently, then starts it):

```powershell
$url = 'https://github.com/hyperdrive13/duet-releases/releases/download/v0.3.6-matrix/Duet-Matrix-Setup-0.3.6.exe'
$exe = "$env:TEMP\Duet-Matrix-Setup-0.3.6.exe"
Invoke-WebRequest $url -OutFile $exe -UseBasicParsing
Start-Process $exe -ArgumentList '/S' -Wait          # /S = silent install
Start-Process "$env:LOCALAPPDATA\Programs\Duet Matrix\Duet Matrix.exe"
```

**Command Prompt (cmd)**:

```bat
curl -L -o "%TEMP%\Duet-Matrix-Setup.exe" https://github.com/hyperdrive13/duet-releases/releases/download/v0.3.6-matrix/Duet-Matrix-Setup-0.3.6.exe
"%TEMP%\Duet-Matrix-Setup.exe" /S
```

**GitHub CLI**:

```powershell
gh release download v0.3.6-matrix -R hyperdrive13/duet-releases -p "Duet-Matrix-Setup-*.exe" -D $env:TEMP
& "$env:TEMP\Duet-Matrix-Setup-0.3.6.exe" /S
```

**Check the download** (optional): compare the file's SHA-256 with the one listed in the release notes.

```powershell
(Get-FileHash "$env:TEMP\Duet-Matrix-Setup-0.3.6.exe" -Algorithm SHA256).Hash
```

**Install into another folder** (silent): add `/D=` as the last argument, for example
`Duet-Matrix-Setup-0.3.6.exe /S /D=D:\Apps\Duet Matrix`.

### Option C: build it from source

You need [Node.js LTS](https://nodejs.org/) and [Git](https://git-scm.com/):

```powershell
winget install OpenJS.NodeJS.LTS Git.Git
```

Then:

```powershell
git clone -b release/duet-matrix-0.3.0 https://github.com/hyperdrive13/duet-releases duet-matrix
cd duet-matrix
npm ci --ignore-scripts                 # install dependencies exactly as locked
node node_modules/electron/install.js   # fetch the Electron runtime (scripts are off by default in .npmrc)
npm test                                # run all test suites (85 files)
npm start                               # run Duet Matrix from source
npm run dist                            # build the installer into dist-release\
```

Running from source uses the same data folder as the installed app. To try it with a separate, empty data folder:

```powershell
$env:DUET_USER_DATA = "$HOME\duet-matrix-test"; npm start
```

### Updates

Duet Matrix updates itself from **this repository's Releases** (its own `matrix` channel), never from the original
Duet. Open **Settings → Updates** and press **Check for updates**: a newer version downloads in the background and
installs when you restart Duet Matrix. You can also download the newest installer from the
[Releases page](https://github.com/hyperdrive13/duet-releases/releases) and run it over the old one; your data is kept.

### Uninstall

- **Settings → Apps → Installed apps → Duet Matrix → Uninstall**, or
- from a terminal: `& "$env:LOCALAPPDATA\Programs\Duet Matrix\Uninstall Duet Matrix.exe" /S`

Uninstalling keeps your chats, memories and settings in `%APPDATA%\Duet Matrix`. Delete that folder too if you want
them gone. The original Duet is never touched by installing or uninstalling Duet Matrix.

---

## First start

<p align="center"><img src="docs/images/matrix-welcome.png" alt="The welcome screen: pick the models you want" width="720" /></p>

1. **Pick your models.** The welcome screen finds the command-line tools that are already installed. Tick the ones
   you want.
   - **Claude**: install [Claude Code](https://docs.anthropic.com/en/docs/claude-code), then run `claude auth login` once.
   - **Gemini**: install the Antigravity CLI, then run `agy` once to sign in.
   - **ChatGPT** and **Grok**: Duet can install and sign in to their CLIs for you from **Settings → Models**.
   - **Local**: set it up in **Models** (next section).
2. **Already use the original Duet?** On its first start, Duet Matrix copies your chats, memories and settings from
   `%APPDATA%\Duet`. Your original Duet keeps its own copy and is not changed.

---

## Set up a local model (choose your engine)

<p align="center"><img src="docs/images/matrix-engines.png" alt="Models → Local models: choose the server type" width="760" /></p>

Open **Models** (left rail) → **Local models** → **Connection** and choose a **Server type**:

| Server type | Best for | What Duet does |
|---|---|---|
| **llama.cpp, run by Duet** | Most people. No other software needed. | Downloads the official llama.cpp build for your graphics card, downloads GGUF models from Hugging Face, and runs `llama-server` for you. |
| **PolyStrata** | Big mixture-of-experts models on one GPU. | Runs PolyStrata from the folder you set in **Matrix → Local engine**. |
| **Strata** | If you use Strata and its tuned presets. | Starts the Strata preset you pick (your saved presets show up as models), uses its context size and API key, and stops it on Release. Set the path to `strata.cmd` if it isn't in Strata's default install folder. |
| **Ollama** | If you already have Ollama models. | Talks to your Ollama server. |
| **Another OpenAI-compatible server** | LM Studio, Jan, vLLM, KoboldCpp, TabbyAPI, a server on another PC… | Talks to the URL you enter (for example `http://127.0.0.1:1234`). |

Then:

1. **Pick a model.** With llama.cpp, search Hugging Face inside Duet (an *Uncensored only* filter is on by default) and
   click **Install & use**. A fit check shows whether it fits in your graphics card. On a 24 GB card, a 27B model at
   Q4 or a 35B-A3B mixture-of-experts model works well; on smaller cards, choose a 9B or 4B model.
2. Click **Save connection**.
3. Press **Power** (bottom of the left rail). By default the model only starts when you press Power, so nothing
   loads behind your back. Tick *Load the model when Duet starts* if you'd rather have it ready right away.
4. Light the **LOCAL** key under the message box and send a message.

Optional extras, all in the **Matrix** panel:
- **CPU helper**: a small model on the processor takes background work (titles, summaries) and reviews the main
  model's answers on hard questions (*duo review*).
- **Sampling per role**: different temperature, top-p, etc. for replies and for background work.
- **Server options**: every `llama-server` flag, with presets you can export and import.

---

## Your local model as a full agent

With **Tool access = full** (the default), your local model can do the work, not only describe it:

- **Build software**: create a project, write the files, install packages, run it, read the errors, fix them, run
  the tests, and report what it built and how it checked it.
- **Work on your PC**: run PowerShell commands, read, write and edit files, and search through folders.
- **Research**: `web_search` and `fetch_url` to read pages and documentation.
- **Plan and delegate**: break a job into steps, spawn sub-agents that work in parallel, and run multi-step
  workflows.
- **Grow its toolbox**: write new tools for itself. They are sandboxed and evaluated before they can run.
- **Remember**: save what it learns and recall it in later chats.

There is no limit on steps per answer by default (Matrix → Agent behaviour → *Tool steps per answer*, 0 = unlimited);
it stops on its own after 15 failures in a row. Prefer to approve each command? Set **Tool access** to `ask`. Want a
plain chatbot? Set it to `off`.

---

## Station: watch your crew work

<p align="center"><img src="docs/images/matrix-station.png" alt="The Station: each model has a bay and each sub-agent a pod; a harness log, comms and gear controls on the right" width="860" /></p>

Open **Station** in the left rail. *(The picture shows sample events; in the app everything comes from real runs.)*

- **Every bay is a model** (Claude, Gemini, ChatGPT, Grok, Local) and **every pod is a sub-agent** your local model
  started. **A lit desk is a live run**: the crew member sits down only while that model is really working, and the
  monitor scrolls in its colour.
- **Delegation you can see.** When your local lead hands work to sub-agents, a beam runs from the LOCAL bay to each
  working pod. Pods empty again when their agent finishes.
- **Gear is real capability.** The roof **dish** beams when an agent uses the web, the **cabinet** blinks for files
  and the **workbench** sparks for commands, with the tool's name shown in the bay. In **Gear** on the right you can
  switch each one off: that places a governance hold, so *no* agent may use it until you switch it back on (the
  gear goes dark with a red light). Switching **Crew pods** off stops new sub-agents.
- **Comms.** Type a task and press **Send**: it goes to the models whose keys are lit under the message box, exactly
  as if you typed it in the chat (same chat, tools and approvals).
- **Harness log.** Every start, tool call, refusal, finish and gear change, with the time. The memory **core** pulses
  when the model saves something to memory.

- **Your model builds its own crew.** When your local model delegates, it recruits reusable specialists
  (`create_agent`: a tester, a researcher, a builder…) and hands them work (`run_agent`), so the same crew grows
  with you. Every saved agent keeps its own pod with its own suit colour and a green crew badge; one-off helpers
  (`spawn_agent`) borrow a free pod in gold. This works the same for anyone using Duet Matrix with a local model loaded.

The side panel has four tabs: **Crew** (comms, gear, budgets and the log), **Roster** (your saved agents: role,
tools and runs; **Recruit**, **Edit** or **Dismiss** one yourself), **Schedules** and **Channels**. The
**COMMS** antenna on the lower deck flashes when a channel message comes in or a reply goes out, and the **SCHED**
clock turns while a scheduled task runs.

### Schedules

**Station → Schedules**: give the task, pick who works on it (any lit models), when (a time on chosen weekdays, or
every N minutes, at least 5), and optionally a channel to post the result to. Each schedule has **Run now**,
**Pause**, **Edit** and **Delete**, and shows its next run, last run and last result. Scheduled tasks run
**unattended**: anything risky is refused and waits for an owner (Galaxy) instead of running, and holds and the
emergency stop apply. A schedule that uses the local model needs it switched on (Power).

### Channels: Telegram, Discord and Slack

**Station → Channels**. For each one: switch it **On**, paste the bot token (stored encrypted by Windows for your
account, never in settings or backups), list the user IDs allowed to give tasks, and set the chat or channel ID.
**Send a test** checks it. Duet asks the platform for new messages every few seconds, so nothing on your PC is
reachable from the internet. A message from someone not on the list is ignored, and their ID appears in the Station
log so you can add yourself.

| Platform | Create the bot | Allowed IDs | Chat / channel ID |
|---|---|---|---|
| **Telegram** | Message **@BotFather** → `/newbot` → copy the token. | Your numeric user ID (message the bot once: it shows in the Station log). | Your user ID (for a private chat with the bot) or a group's ID. |
| **Discord** | [Developer Portal](https://discord.com/developers/applications) → New Application → **Bot** → copy the token, switch on **Message Content Intent**, then invite the bot to your server (scopes `bot`; permissions *View Channels, Send Messages, Read Message History*). | User IDs (Discord → Settings → Advanced → Developer Mode, then right-click a user → Copy User ID). | Right-click the channel → Copy Channel ID. |
| **Slack** | [api.slack.com/apps](https://api.slack.com/apps) → Create App → OAuth scopes `channels:history`, `chat:write` → install → copy the **Bot User OAuth Token** (`xoxb-…`), then `/invite` the bot to the channel. | Member IDs (profile → ⋯ → Copy member ID). | Channel details → bottom: Channel ID. |

In the chat with your bot, send a task in plain words, or a command:

| Command | What it does |
|---|---|
| `/status` | What the crew is doing, and whether the local model is on. |
| `/on` | Switch the local model on. |
| `/stop` | Stop the task running in this conversation. |
| `/new` | Start a fresh Duet chat for this conversation. |
| `/help` | The list of commands. |

Each conversation maps to one Duet chat, so follow-up messages continue the same work. Under **Options** you choose
which models answer channel tasks (Local by default) and whether Duet's own notifications are also sent to a
channel. Channel tasks run unattended, like schedules.

The panels at the top of the window follow the same events: while a model works its panel shows a scan beam,
lock-on brackets and a blinking **LIVE** tag; a loaded local model that is waiting glows **ARMED**.

---

## Tour of the app

| | |
|---|---|
| <img src="docs/images/matrix-settings.png" alt="Matrix: every setting in one grid" width="420" /> | **Matrix**: every setting that shapes how your model thinks, works and remembers, in one searchable grid. Sampling has a column per role (Head = replies and agents, Background = reflection and titles). Each row says when a change takes effect. |
| <img src="docs/images/matrix-galaxy.png" alt="Galaxy: the model's tools and memory" width="420" /> | **Galaxy**: how your model sees itself. Its memory at the centre, the core tools it always has, and the outer tools it reaches through the galaxy and grows by itself. Governance (owners, emergency stop, autonomy mode) is on the right. |
| <img src="docs/images/matrix-evolution.png" alt="Evolution: the model improving itself" width="420" /> | **Evolution**: the model reviews its own answers, writes rules for itself, tunes settings and queues code changes. "Teachers" lets Claude, Gemini and ChatGPT coach it while you are idle. |

Also in the left rail: **Memory** (browse and edit everything it remembers), **Artifacts** (interactive checklists,
trackers and tools the models make for you), **Security** (live agents and the audit log), **Hand-off** (what
happens when a paid model hits its limit), **Usage**, a built-in **Terminal** and a **Code** view with a file tree,
editor and Git changes.

---

## Use Duet from your phone

Your phone talks to Duet on your PC. Models, chats and memory stay on the PC, and no paid service or cloud relay is
used. Full guide: [PHONE-SETUP.md](https://github.com/hyperdrive13/duet-releases/blob/release/duet-matrix-0.3.6/PHONE-SETUP.md).

1. **On the PC**, open **Settings → Phone** and turn on **Let my paired phones use Duet**. When Windows asks whether
   Duet may use the network, allow **private networks**.
2. **Android:** install **Duet Remote** from the [0.3.6 release](https://github.com/hyperdrive13/duet-releases/releases/tag/v0.3.6-matrix)
   (`DuetRemote-0.3.6-debug-signed.apk`). It is debug-signed, not a Play Store build, so you have to allow installs from
   unknown sources. **iPhone:** open the PC's address (for example `https://192.168.1.20:8766`) in Safari, then
   **Share → Add to Home Screen**. It's free, with no App Store.
3. **Pair:** in Duet press **Pair a phone**. In the app, tap **Find Duet on this Wi-Fi**, **Scan QR code**, or paste
   the pairing link, then enter the 8-character code. Each phone then uses its own device token, and the Android app
   accepts only the certificate it saw when it paired.

**Away from home**, choose one:

- **Outside access (no Tailscale):** turn on **Settings → Phone → Allow access from outside my home**. It's off by
  default. Duet asks your router to forward its port (NAT-PMP, then UPnP) or shows manual port-forward steps, and it
  adds a Windows Firewall rule for its own port that it removes when you turn the setting off. Pairing codes are 8
  characters, last 5 minutes and allow 5 tries. After repeated failures, an address is locked out.
- **Tailscale (optional):** if Tailscale is already installed and signed in on the PC and the phone, Duet offers the
  PC's Tailscale name. Duet only reads Tailscale's status and never changes its settings. Tailscale devices still
  have to pair.

A paired phone can do what you can do in Duet's chat window, including the local model's tools, so pair only your own
devices. Remove a phone at any time in **Settings → Phone → Paired devices**.

---

## Everyday use

| You want to… | Do this |
|---|---|
| Ask one model | Light its key under the message box (Claude, Gemini, Local…) and send. |
| Have models work it out together | Light two or more keys; set the critique rounds with **Rounds**. |
| Ask from anywhere on the PC | **Ctrl+Alt+D** opens the quick-ask box (change it in Settings → General). |
| Let the local model act on your PC | Matrix → **Tool access** = `full` (acts on its own) or `ask` (you approve each command). |
| Give a chat a project folder | Click **No folder** at the top and pick one; tools then work inside it. |
| See or edit what Duet remembers | **Memory** in the left rail. |
| Stop everything the agents are doing | **Emergency stop** in Security or Galaxy. |
| Control Duet from a terminal or script | `duetctl help` (Duet puts `duetctl` on the PATH of every terminal it starts). |

---

## Settings worth knowing

Settings marked *Matrix* are in the **Matrix** panel; the rest are in **Settings** or **Models**.

| Setting | Where | Default | What it does |
|---|---|---|---|
| Server type | Models → Local models | llama.cpp | Which engine runs your local model. |
| Only start it myself | Matrix → Model & server | on | The local model starts only when you press Power. |
| Tool access | Matrix → Model & server | full | `full` / `ask` / `off` for the local model's tools. |
| Tool steps per answer | Matrix → Agent behaviour | 0 (unlimited) | Most tool calls in one answer. |
| CPU helper model | Matrix → Resources | on | The small CPU model for background work and duo reviews. |
| Duo review | Matrix → Resources | deep | `off` / `deep` / `always`. |
| Self-evolution | Evolution | automatic | How the model improves itself; code changes wait for you by default. |
| Teachers | Evolution | on | Cloud models coach the local model every 6 hours while you're idle. |
| Crash restart | Matrix → Resources | on | Start Duet again after a crash. |
| Remote control | Settings → Phone | off | Let paired phones use Duet. |
| Strata program | Matrix → Local engine | blank | Path to `strata.cmd` when the server type is Strata. |

---

## Where your data lives

| What | Where |
|---|---|
| The program | `%LOCALAPPDATA%\Programs\Duet Matrix` (or the folder you chose) |
| Chats, settings, memories, artifacts | `%APPDATA%\Duet Matrix` |
| Main log (rotated at 5 MB) | `%APPDATA%\Duet Matrix\duet-main.log` |
| Downloaded models (llama.cpp) | Models → Local models → *Models folder* (you can change it) |

**Back up everything** from **Settings → Your data**: one `.duetbackup` file with your chats, memories, settings and
artifacts. API keys and tokens are never put in a backup.

---

## Safety

The local model can have full tool access to your PC. That access is what lets it build software and run commands for
you, and it is why these protections exist:

- **Governance.** Every model action is checked before it runs. The model can't read secret files (keys, tokens,
  owner PINs) or run git commands that would throw away your uncommitted work. Risky actions (flashing, admin
  changes, recursive deletes, pushing, credentials, system installs) need an owner's yes or a grant.
- **Emergency stop** halts every agent at once.
- **Audit log.** Every decision is written to a hash-chained log you can verify in Security.
- **Owner PINs** (optional) so only you can approve protected actions.
- **Sandbox.** Tools the model writes for itself run in a low-integrity sandbox and are evaluated before use.
- **Remote control** is off by default, HTTPS only, paired with a one-time code, certificate-pinned, and each device
  token can be revoked.
- **Updates** run the full test gate first, are health-checked, and roll back automatically if the new version
  doesn't start.

---

## Troubleshooting

| Problem | Fix |
|---|---|
| "Windows protected your PC" when installing | Click **More info → Run anyway**. The installer isn't code-signed yet. |
| The local model doesn't answer | Press **Power** first (by default it only starts when you ask). Check Models → Local models for the server state. |
| "llama.cpp isn't installed yet" | Click **Install llama.cpp** in Models → Local models. |
| Out of graphics memory | Pick a smaller model or quantization, or lower the context size in Models → Configuration. |
| "Strata is not installed" | Install Strata, or set the path to `strata.cmd` in Models → Connection (or Matrix → Local engine). |
| A cloud model shows "not found" | Install its CLI and sign in once (see [First start](#first-start)). |
| Anything else | Look at `%APPDATA%\Duet Matrix\duet-main.log`. |

---

## Development

```powershell
npm test                         # all test suites (85 files)
node scripts/run-tests.js strata # only the suites whose names contain "strata"
node test\stratatest.js          # one suite directly
npm start                        # run from source
npm run dist                     # build the installer (dist-release\Duet-Matrix-Setup-<version>.exe)
```

- Tests never start your real models or engines: Strata is tested with a stand-in (`scripts/fake-strata.cmd`).
- Use `DUET_USER_DATA` to run against a separate data folder while developing.
- `build/extra/*.ps1` must keep LF line endings (pinned in `.gitattributes`): the crash watchdog checks its script's
  hash.
- The Android app in `android/` builds on GitHub Actions and is published to the `android-latest` release.

---

## Repository layout

| Path | What it is |
|---|---|
| `src/main.js` | Electron main process: chats, turns, IPC, start-up and shutdown. |
| `src/renderer/` | The window: chat, Models, Matrix, Memory, Evolution, Galaxy, Security, Settings. |
| `src/local.js` | The local model: every engine, streaming, and the agent loop with its tools. |
| `src/llamacpp.js`, `src/polystrata.js`, `src/strata.js` | The engines Duet can run for you. |
| `src/orchestrator.js` | One message from start to finish: tools, self-check, duo review, collaboration. |
| `src/strand.js`, `src/brain.js` | Memory. |
| `src/governance.js`, `src/sandbox.js` | What the model may do, and the sandbox for tools it writes. |
| `src/selfupdate.js`, `src/evolve.js` | Self-update and self-evolution. |
| `src/remote.js`, `src/remote-web/` | Remote control server and the phone page. |
| `src/watchdog.js` | Crash restart. |
| `build/` | Installer settings, icons and the watchdog script. |
| `android/` | Duet Remote for Android. |
| `test/` | Test suites (`npm test` runs all of them). |
| `docs/` | Screenshots and design notes. |
