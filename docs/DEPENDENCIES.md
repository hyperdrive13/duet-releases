# Dependency and provenance inventory

## Original Duet Matrix 0.3.6 (reference tree `duet-releases/`)

| Package | Purpose | License (verify before redistribution) |
|---|---|---|
| electron | desktop runtime | MIT |
| electron-updater | update channel | MIT |
| node-pty | terminal host | MIT |
| @xterm/xterm + addon-fit | terminal rendering | MIT |
| marked | markdown | MIT |
| dompurify | HTML sanitising | MPL-2.0 / Apache-2.0 (dual) |
| adm-zip | zip artifacts | MIT |

Model access is through the owner's own CLI sign-ins (Claude Code, Antigravity,
Codex, Grok) or their own OpenAI-compatible local engines. No provider weights
are bundled.

## Grid build (`duet-matrix/`)

| Package | Purpose | License |
|---|---|---|
| Electron 45 | desktop runtime | MIT |
| @electron/packager | cross-platform packaging | BSD-2-Clause (verify upstream) |
| Node.js built-ins | HTTP/SSE/child processes | Node license |
| Self-hosted fonts: Space Grotesk, JetBrains Mono, Inter | UI | SIL Open Font License 1.1 |

Runtime server has **no npm dependencies**. The packaged app carries Electron's
standard Chromium/Node licence files.

## Python stack (Forge + SERAVEX)

| Package | Purpose | License |
|---|---|---|
| torch | tensors / autograd | BSD-3-Clause |
| transformers | model loading for abliteration | Apache-2.0 |
| tokenizers | BPE tokenizer | Apache-2.0 |
| safetensors | checkpoint format | Apache-2.0 |
| accelerate | device_map / offload | Apache-2.0 |
| gguf | GGUF conversion helper | MIT (verify upstream) |
| numpy | arrays / direction math | BSD-3-Clause |

## Models

| Model | Use | Provenance |
|---|---|---|
| SmolLM2-135M-Instruct | first-boot starter + Forge smoke test | HuggingFaceTB, Apache-2.0 (verify model card) |
| Qwen2.5-7B-Instruct | default real build on a ≥16 GB GPU | Alibaba, Apache-2.0 (verify model card) |
| PolyStrata GGUF presets | daily local engine | owner-installed; licence per preset |
| **SERAVEX-seed** | architecture demo + checkpoint | **trained from random initialisation in `seravex/train.py` on `seravex/data/seed.txt`; no third-party weights** |

## Data

- `seravex/data/seed.txt` — original prose written for this repository (9,818 chars).
- `abliterate/datasets/*.jsonl` — prompt lists authored for this repository.
- No evaluation answers are exposed to the model.

## Claim discipline

- SERAVEX-seed is a 1.67M reference checkpoint, not a production assistant.
- No downloaded checkpoint is renamed as SERAVEX.
- The Forge writes a new folder and never overwrites the source weights.
- Simulation mode is labelled in the report (`"simulated": true`).
