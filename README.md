# Duet: multimodel spec (modded build)

A modded version of **Duet**, the Windows chat app that puts Claude, Gemini, ChatGPT, Grok and a **local model** in one
window. They can answer alone or work through a problem together. This build makes the local model a first-class
partner: uncensored models run directly through llama.cpp, a second small model on the CPU reviews the big one's
answers, memory persists across chats, Duet can update its own code, and you can drive all of it **from your phone**.

**Original:** [elevated1204/duet-releases](https://github.com/elevated1204/duet-releases). Duet was created by
[@elevated1204](https://github.com/elevated1204) and [@hyperdrive13](https://github.com/hyperdrive13). This fork is
based on Duet v0.2.18.

<p align="center">
  <img src="docs/images/desktop-chat.png" alt="Duet on the desktop: a chat with the local model" width="760" />
</p>
<p align="center">
  <img src="docs/images/phone-chat.png" alt="The same chat in Duet Remote on a phone" width="230" />
  &nbsp;
  <img src="docs/images/phone-chats.png" alt="Duet Remote: the chat list" width="230" />
  &nbsp;
  <img src="docs/images/phone-pair.png" alt="Duet Remote: pairing with a one-time code" width="230" />
</p>

---

## Contents

- [What this version adds](#what-this-version-adds)
- [How it fits together](#how-it-fits-together)
- [Setup](#setup)
  - [1. Install Duet](#1-install-duet)
  - [2. Build and install this version](#2-build-and-install-this-version)
  - [3. Set up the local model](#3-set-up-the-local-model)
  - [4. Use Duet from your phone](#4-use-duet-from-your-phone)
- [Everyday use](#everyday-use)
- [Settings worth knowing](#settings-worth-knowing)
- [Safety](#safety)
- [Development](#development)
- [Repository layout](#repository-layout)

---

## What this version adds

### Models
- **Uncensored local models only.** A curated catalog of abliterated and "heretic" GGUF builds (Qwen 3.x family and
  others). They run through llama.cpp directly or through the PolyStrata engine; Ollama is not used. You can search
  Hugging Face and install models from inside Duet.
- **Full model control.** Every llama-server flag and sampling option, set per role (head and background), with
  presets. Find them in **Models → Control** and in the **Matrix** panel.
- **CPU helper model.** A small model from the same family (for example Qwen3.5-4B) runs on the processor next to the
  main model on the GPU. It takes light background work (titles, summaries, reflection), so the GPU stays free for
  your replies. It restarts itself if it crashes, and steps aside while you are waiting for an answer.
- **Duo review.** On harder questions (code, several steps, anything long or critical) the two local models pass the
  answer back and forth before you see it:
  1. The main model drafts an answer.
  2. The helper lists concrete problems it finds, or replies "OK".
  3. The main model checks each point, fixes the real ones and ignores the wrong ones.
  4. Steps 2 and 3 repeat for up to two rounds.

  Each round appears in a ⇄ panel above the answer, so you can see what changed. In tests the helper accepted 11 of 12
  correct answers and caught 10 of 12 wrong ones, at 4 to 6 seconds per review.
- **Capacity hand-off.** When a cloud model nears its usage limit, the remaining steps go to the local model.

### Memory and growth
- **Möbius memory core** (`src/strand.js`):
  - recall combines keyword search, optional embeddings and links between memories;
  - a background loop distills skills and folds duplicate memories together;
  - a creator anchor that only you can edit;
  - agents that know about each other.
- **Self-update.** The local model can edit Duet's own source, build it and install it. Every build passes the full
  test gate first. Before installing, a fixed check holds any change that deletes your data or writes a key into the
  code, and the CPU helper model reviews the change (its notes go back to the main model). A health check runs after
  each install, and a failed update rolls back automatically.
- **Live updates.** An update that changes only the window (or the phone page) applies while Duet runs: the window
  reloads, nothing restarts and the models stay on. If the new window doesn't start, the previous one comes back by
  itself. Changes to the engine still use the quick restart. Both can be switched off under Matrix → Self-update.
- **Self-evolution** (Evolution panel):
  - The model scores its own answers, writes rules for itself, tunes its settings and queues code changes.
  - Every change is a trial, and it is reverted if the score drops.
  - With full autonomy on, it reviews and improves itself while you're idle.
- **Tool galaxy.** A small core set of tools is always available, and every other tool is reached through one entry
  point, so the toolset can keep growing. The model can forge new tools for itself.
- **Web access.** `web_search` (Startpage, DuckDuckGo, Bing) and `fetch_url`.

### Remote control and the Android app *(new)*
- **Duet Remote.** Use Duet from your phone on the same Wi-Fi, or anywhere over a VPN. From the phone you can:
  - read your chats;
  - start new chats or continue existing ones with any model that is switched on;
  - watch replies arrive live;
  - stop a reply;
  - switch the local model on.
- **Secure by default.** Remote control is off until you turn it on.
  - Duet serves HTTPS with its own certificate, and the app pins that certificate.
  - Phones join with a one-time 8-character code (valid for 5 minutes, 5 tries).
  - Each device gets its own token, which you can revoke in Duet at any time.
  - Details are in [Safety](#safety).
- **Android app** in [`android/`](android/). GitHub Actions builds it and publishes the APK on this repository's
  Releases page. The same phone page also works in any mobile browser.

### Reliability
- **Crash restart.** A small watcher starts Duet again if it crashes, at most 3 times in 10 minutes. A model that was
  on stays on after the restart.
- **Crash-proof terminals.** Terminals run in a separate host process. If it crashes, Duet keeps running and the next
  terminal starts a fresh host.
- **Never-stuck local replies.**
  - A stalled reply is stopped, the server is restarted and the step retried.
  - An empty reply is retried with thinking off.
  - A long answer continues past the length limit.
- **Main log.** Everything is written to `duet-main.log` in the data folder, rotated at 5 MB.
- **Fast self-updates.** Duet closes by itself as soon as it is idle (within seconds), installs the new version and
  starts again.

---

## How it fits together

```mermaid
flowchart LR
  subgraph PC["Your PC"]
    UI["Duet window<br/>(Electron renderer)"]
    Main["Duet main process<br/>chats · tools · memory · governance"]
    GPU["Main model on the GPU<br/>(llama.cpp / PolyStrata)"]
    CPU["CPU helper model<br/>(llama-server, port 8091)"]
    CLIs["Claude · Gemini · ChatGPT · Grok<br/>(their command-line tools)"]
    Remote["Remote control<br/>HTTPS :8766 · discovery UDP :8767"]
  end
  Phone["Duet Remote<br/>(Android app or phone browser)"]

  UI <--> Main
  Main <--> GPU
  Main <--> CPU
  Main <--> CLIs
  GPU -- "draft" --> CPU
  CPU -- "review points" --> GPU
  Phone <-- "paired, certificate pinned" --> Remote
  Remote <--> Main
```

---

## Setup

You need:
- **Windows 10 or 11**.
- **An NVIDIA GPU with 16 GB or more** for the larger local models. Smaller models run on less, and the CPU helper
  needs no GPU.
- **[Node.js LTS](https://nodejs.org/)** to build this version: `winget install OpenJS.NodeJS.LTS`.
- **Git**: `winget install Git.Git`.

### 1. Install Duet

Install the original Duet from [elevated1204/duet-releases → Releases](https://github.com/elevated1204/duet-releases/releases)
and start it once. This version replaces only Duet's app package (`resources\app.asar`). Your chats, memories and
settings in `%APPDATA%\Duet` are kept.

### 2. Build and install this version

The build uses a small working folder. `app` is this repository; the folder around it holds the build tools.

```powershell
mkdir $HOME\Documents\Duet-build; cd $HOME\Documents\Duet-build
git clone https://github.com/hyperdrive13/duet-releases app
npm init -y
npm i -D @electron/asar@4 electron@45
cd app
node -e "require('./src/selfupdate').run({action:'build'})"
```

The build:
1. checks the syntax of every file;
2. runs every test suite in `test/`;
3. commits any changes;
4. packs `..\dist\app.asar`.

Install the package (admin rights needed; the first line keeps a copy of the original):

```powershell
Copy-Item "C:\Program Files\Duet\resources\app.asar" "C:\Program Files\Duet\resources\app.asar.orig"
Copy-Item ..\dist\app.asar "C:\Program Files\Duet\resources\app.asar" -Force
```

Start Duet. From then on, Duet can install its own builds: the local model (or you, through `duetctl self_update
--action apply`) builds, installs, health-checks and rolls back on failure. To go back to the original, copy
`app.asar.orig` back over `app.asar`.

> Turn **automatic updates off** (Settings → Updates). An update of the original Duet would replace this version.

### 3. Set up the local model

1. Open **Models** (left rail) → **Local**.
2. Choose an engine:
   - **llama.cpp**, which Duet downloads and runs for you;
   - **PolyStrata**, if you have it.
3. Pick a model from the uncensored catalog, or search Hugging Face. Duet downloads it to its models folder.
   - On a 24 GB GPU, the Qwen3.6-35B-A3B heretic builds are fast and strong.
   - On smaller cards, pick a 9B or 4B model.
4. Press **Power**. By default the model starts only when you press Power (Matrix → *Only start it myself*).
5. Optional: the **CPU helper** starts with the main model. Change its model, threads and context in
   **Matrix → Resources**, where you can also switch it off.
6. Optional: set the **duo review** in **Matrix → Resources → Duo review**:
   - `deep`, the default, runs it on harder questions;
   - `always` runs it on every answer;
   - `off` switches it off.

   *Duo rounds* sets how many review-and-revise rounds it may run (2 by default).

### 4. Use Duet from your phone

<p align="center"><img src="docs/images/desktop-settings-phone.png" alt="Settings → Phone in Duet" width="720" /></p>

1. **On the PC**, in Duet, open **Settings → Phone** and tick **Let my paired phones use Duet**.
   - The first time, Windows asks whether Duet may use the network. Allow **private networks** only.
2. **On the phone**, install **Duet Remote**:
   - Open this repository's [Releases page](https://github.com/hyperdrive13/duet-releases/releases/tag/android-latest)
     and download **DuetRemote.apk**.
   - Open it. Android asks whether your browser may install apps: allow it for this install.
   - Android 10 or newer is needed.
3. **Pair the phone:**
   1. In Duet, press **Pair a phone**. An 8-character code appears.
   2. In the app, tap **Find Duet on this Wi-Fi** and tap your PC, or type the address shown in Duet.
   3. Type the code and tap **Pair**.
4. Use it. The phone shows your chats:
   - **＋** starts a new chat; pick who answers (Local, Claude, Gemini… or All) next to the message box.
   - Replies stream in while they are written.
   - **■** stops a reply.
   - If the local model is off, a bar offers to turn it on.

**No Android app?** Open `https://<PC address>:8766` in the phone's browser and accept the certificate warning (Duet
made the certificate itself). Then type a pairing code on the page.

**Away from home?** Install a VPN such as [Tailscale](https://tailscale.com/) on the PC and the phone, and pair using
the PC's Tailscale address. **Do not forward the port on your router.** A paired phone has the same power as sitting at
the PC.

**Removing a phone:**
- In Duet, use **Remove** next to it in Settings → Phone.
- On the phone, use **Unpair this phone** in the chat list.

---

## Everyday use

| You want to… | Do this |
|---|---|
| Ask one model | Light its key under the message box (Claude, Gemini, Local…) and send. |
| Have models work it out together | Light two or more keys; set the critique rounds with **Rounds**. |
| Ask from anywhere on the PC | **Ctrl+Alt+D** opens the quick-ask box (change it in Settings → General). |
| Let the local model act on your PC | Matrix → **Tool access** = `full` (acts on its own) or `ask` (you approve each command). |
| See or edit what Duet remembers | **Memory** in the left rail. |
| See what the two local models changed | Open the ⇄ panel above an answer. |
| Control Duet from a terminal or script | `duetctl help` (Duet puts `duetctl` on the PATH of every terminal it starts). |

---

## Settings worth knowing

Settings marked *Matrix* are in the **Matrix** panel; the rest are in **Settings**.

| Setting | Where | Default | What it does |
|---|---|---|---|
| Only start it myself | Matrix → Model & server | on | The local model starts only when you press Power. |
| Tool access | Matrix → Model & server | full | `full` / `ask` / `off` for the local model's tools. |
| CPU helper model | Matrix → Resources | on | The small CPU model for background work and duo reviews. |
| Duo review | Matrix → Resources | deep | `off` / `deep` / `always`. |
| Duo rounds | Matrix → Resources | 2 | Most review-and-revise rounds per answer. |
| Crash restart | Matrix → Resources | on | Start Duet again after a crash. |
| Self-check before answering | Matrix → Agent behaviour | on | The local model questions its own draft. |
| Remote control | Settings → Phone | off | Let paired phones use Duet. |
| Port | Settings → Phone | 8766 | HTTPS port; discovery uses the next port (UDP). |
| Automatic updates | Settings → Updates | — | Keep **off** for this version. |

---

## Safety

The local model in this build can have full tool access to your PC. That access is what lets it build software,
update Duet and run commands for you, and it is also why these protections exist.

- **Governance.**
  - Model actions are checked before they run.
  - The model can't read secret files (keys, tokens, owner PINs).
  - It can't run git commands that would discard your uncommitted work (`stash`, `reset --hard`, `checkout --`,
    `restore`, `clean -f`).
  - Owner-only actions can require a PIN.
- **Remote control.**
  - It is off by default.
  - With it on, Duet listens on your network with HTTPS only.
  - Nothing except the phone page itself is readable without a paired device's token.
  - Pairing needs a code shown on the PC's screen. The app also proves it saw Duet's real certificate, so a machine in
    the middle can't pair in its place.
  - Device tokens are stored only as hashes.
  - Requests from other web pages are refused (a custom header is required, and CORS preflights and cross-site cookies
    are blocked).
- **Pair only your own devices, and never expose the port to the internet.** Use a VPN for access away from home.
- **Self-update** builds only after every test suite passes, holds changes that delete user data or contain a key,
  health-checks the new version, and rolls back automatically (a live window update too).

---

## Development

Run one test suite:

```powershell
node test\remotetest.js
```

Run them all:

```powershell
Get-ChildItem test\*.js | ForEach-Object { node $_.FullName }
```

There are 45 suites. Some talk to a running model when asked to, for example
`$env:DUET_HELPER_LIVE='http://127.0.0.1:8091'; node test\duotest.js`.

**Isolated test copy.** Run the source without touching your real data:

```powershell
$env:DUET_USER_DATA = "$HOME\Documents\Duet-build\testdata"
..\node_modules\electron\dist\electron.exe . --remote-debugging-port=9334
```

**The Android app.** It builds on GitHub Actions on every push that changes `android/`
(`.github/workflows/android.yml`). Pushes to `main` publish the APK to the `android-latest` release. To build
locally, install Android Studio, open the `android` folder and run **Build → Build APK(s)**. To keep the same
signature across builds, add a release key as repository secrets (`ANDROID_KEYSTORE_B64`,
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD`). Without one, builds use a debug key, and a
newer APK may need the old one uninstalled first.

**Status of the work.** [`docs/directive/LEDGER.md`](docs/directive/LEDGER.md) records the status of every item, and
[`docs/directive/HANDOFF.md`](docs/directive/HANDOFF.md) is the hand-off for the next session.

---

## Repository layout

| Path | What it is |
|---|---|
| `src/main.js` | Electron main process: chats, turns, IPC, start-up and shutdown. |
| `src/renderer/` | The window: chat UI, Matrix, Models, Memory, Evolution, Settings (`remote-ui.js` is the Phone tab). |
| `src/local.js`, `src/llamacpp.js`, `src/polystrata.js` | The local model: requests, the llama.cpp server, the PolyStrata engine. |
| `src/helper.js`, `src/duo.js` | The CPU helper model and the duo review. |
| `src/orchestrator.js` | One message from start to finish: tools, self-check, duo review, collaboration. |
| `src/strand.js`, `src/brain.js`, `src/memory-loop.js` | Memory. |
| `src/governance.js` | What the model may do. |
| `src/selfupdate.js`, `src/evolve.js` | Self-update and self-evolution. |
| `src/remote.js`, `src/remote-web/` | Remote control server and the phone page. |
| `src/watchdog.js`, `src/ptyhost.js`, `src/mainlog.js` | Crash restart, terminal host, main log. |
| `android/` | Duet Remote for Android (Kotlin, no third-party libraries). |
| `test/` | Test suites (the build runs all of them). |
| `node_modules/` | Runtime dependencies as shipped (including `node-pty`). |
| `docs/` | Screenshots, status ledger and hand-off notes. |
