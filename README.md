# Duet: multimodel spec (modded build)

A modded version of **Duet**, the Windows chat app for Claude, Gemini, ChatGPT, Grok and a local model.

**Original:** [elevated1204/duet-releases](https://github.com/elevated1204/duet-releases). Duet was created by
[@elevated1204](https://github.com/elevated1204) and [@hyperdrive13](https://github.com/hyperdrive13). This fork is based on Duet v0.2.18.

> Original description: *Installers and automatic updates for Duet, a Windows chat app for Claude, Gemini and a local model.*

## What this version adds

- **Uncensored local models only.** A curated catalog of abliterated / heretic GGUF builds, run by llama.cpp directly (no Ollama).
  Hugging Face search and install from inside Duet.
- **Full model control.** Every llama-server flag and sampling option, per role (head and background), with presets,
  in Models → Control and the Matrix panel.
- **Möbius memory core** (`src/strand.js`). Hybrid recall (keywords, optional embeddings, links), a background loop that
  distills skills and folds memories, a creator anchor, and agents that know about each other.
- **Self-update.** The local model edits Duet's own source, builds it and installs it, with a health check and
  automatic rollback (`src/selfupdate.js`).
- **Self-evolution** (`src/evolve.js`, Evolution panel). The model scores its answers, writes its own rules, tunes its
  own settings and queues code changes. Every change is a trial and is reverted if the score drops. With full autonomy on,
  it reviews and improves itself while you're idle, researching on the web.
- **Web access.** `web_search` (Startpage, DuckDuckGo, Bing) and `fetch_url` tools.
- **Capacity hand-off.** Steps go to the local model when a cloud model nears its limit.

## Layout

- `src/` – the Electron app (main process, `src/renderer/` for the UI).
- `node_modules/` – runtime dependencies as shipped (including `node-pty`).

## Build

This repo is the contents of Duet's `app.asar`. To build an installable copy (Node.js required):

```powershell
robocopy . ..\stage /E /XD .git
npx @electron/asar pack ..\stage app.asar --unpack-dir "node_modules/node-pty"
```

Then replace `resources\app.asar` in an installed Duet (admin rights needed; keep a backup of the original).
