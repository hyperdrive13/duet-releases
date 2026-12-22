# Duet Matrix — Grid UI (Theme B · Cyberpunk)

A working, local-first reimplementation of **Duet Matrix**'s interface in the
Spline **“b · cyberpunk”** direction, plus a real abliteration lab for your own
GGUF / safetensors models.

It ships as a **standalone desktop app for Windows and Linux** (Electron), and
also runs as a small Node server on `127.0.0.1:4173` for development. Models run
inside Duet: the **Duet engine host** loads SERAVEX checkpoints, safetensors
folders (Forge builds included) and GGUF files and serves them over **DMX/1**,
Duet Matrix's own protocol (see `docs/DMX-1.md`). Outside engines such as
**PolyStrata**, llama.cpp or LM Studio are reached through Duet's internal engine
adapter, and a built-in simulation answers when nothing is attached. Memory,
rules, evolution and chats belong to Duet, not to the model: switching or
unloading a model never touches them.

## First boot — it builds itself

On a fresh install the app opens a **first-boot wizard** and auto-starts after
7 seconds:

1. Detects local safetensors models, Python, torch, CUDA, GPU, RAM.
2. Picks the model: discovered local model first; otherwise a 7–8B starter when
   a ≥16 GB GPU is present, or `SmolLM2-135M-Instruct` on a small machine.
3. Runs the Forge (real weights when CUDA torch is installed; otherwise a clearly
   labelled simulation).
4. Writes the abliterated model, direction vector, report, `model-card.json`,
   `BUILD.md`, registers it in **Models → Self-built models**, and lands in the
   Forge with the result.

Rerun it any time from **Settings → Auto build → Rebuild core**. To enable real
weights on Windows run `scripts\install-forge.ps1`; on Linux
`scripts/install-forge.sh` (installs CUDA torch + transformers).

## Run the desktop app

| Platform | File | Start |
|---|---|---|
| Windows x64 | `Duet-Matrix-Windows-x64.zip` | unzip → **Duet Matrix.exe** |
| Linux x64 | `Duet-Matrix-Linux-x64.zip` | unzip → **./Duet Matrix** |

No Node install is needed for the packaged app. Each build carries its own
Electron runtime and starts its local grid on a free loopback port.

- Windows data: `%APPDATA%\Duet Matrix\data`
- Linux data: `~/.config/Duet Matrix/data`
- Linux as root / container: `./Duet Matrix --no-sandbox`

The Forge still needs **Python** for a real abliteration (the built-in
simulation works with no Python at all):

```bash
pip install -r resources/app/abliterate/requirements.txt   # Windows
python3 -m pip install -r resources/app/abliterate/requirements.txt  # Linux
```

## Run from source

```bash
cd /workspace/duet-matrix
npm start                     # http://127.0.0.1:4173
npm run desktop               # opens the native window (Electron)
```

Optional: `.venv` contains torch/transformers for the Forge.

## SERAVEX

`seravex/` is a genuine from-scratch model stack: decoder-only transformer with
RoPE + GQA + SwiGLU, byte-level BPE tokenizer, training loop, checkpoint, and a
DMX/1 server.

Measured seed run: 1.67M params, val loss **6.2616 → 4.5507** in 80 steps
(37.4 s, CPU), checkpoint saved. It is a verified reference, not a production
assistant yet.

```bash
python seravex/train.py --steps 80
python seravex/serve.py --port 8090
```

See [`seravex/README.md`](seravex/README.md).

## Project documents

- [`docs/PHASE1-AUDIT.md`](docs/PHASE1-AUDIT.md) — full audit, test evidence, classification
- [`docs/ROADMAP.md`](docs/ROADMAP.md) — all 15 directive phases with honest status
- [`abliterate/README.md`](abliterate/README.md) — Forge method, tuning, GGUF

### Rebuild the desktop apps

```bash
npm install
npm run pack:linux            # dist/Duet Matrix-linux-x64
npm run pack:win              # dist/Duet Matrix-win32-x64
```

---

## What is here

| Surface | What it does |
|---|---|
| **Chat** | Two local lanes (“operators”) answer the same prompt side by side, with live SSE streaming, TTFT, tok/s, tokens, refusal flags, peer rings, waveform and session clock. Model picker per lane. |
| **Station** | Five model bays, sub-agent pods, roster, schedules, live harness log, dispatch/recruit modals. |
| **Models** | PolyStrata / llama.cpp / LM Studio / vLLM endpoint presets, protocol + URL + key, lane model selection, weights inventory. Saves through the server. |
| **Forge** | The abliteration lab: target, dataset, layers, λ, dtype, device, eval limits, GGUF export; live job log, 5-step pipeline, before/after refusal gauges, per-layer separation chart, artifacts. |
| **Memory** | Animated Möbius core, facts/episodes/skills, recall search, add/forget, fold duplicates. |
| **Galaxy** | Orbital map of the model's tools, hover labels, identity + objectives. |
| **Evolution** | Score-over-trials chart, experiment ledger (keep/revert), self-written rules. |
| **Security** | Autonomy mode, capability toggles, hash-linked audit log, owners, grants, emergency stop. |
| **Usage** | Per-model token budgets, 24h flow, token counter that hits `/tokenize` when live. |
| **Matrix** | 8 setting groups (43 keys) with search, import/export, live theme switch. |
| **Artifacts** | Gallery with previews and detail modal. |
| **Workbench** | Attached terminal with commands, read-only code viewer, hand-off queue. |
| **Settings** | Theme A/B/C (B active), phone bridge, updates, install info, keyboard map. |

### Design (from the Spline PDF)
- Plum-black canvas `#131219`, rounded 14–18 px bento panels, thin light borders.
- Cyan `#46e8ff`, magenta `#ff2e9a`, yellow `#efe94a` signal colours; soft outer glow.
- Mono uppercase kickers (`// LIVE SESSION`), Space Grotesk display type, JetBrains Mono telemetry.
- Cinematic hero with a procedural neon-city canvas (rain, signs, reflections).
- Telemetry cards with sparklines, waveform panel, peer list, clipped crosshair corners.

Theme **A · Signal** and **C · Synth** are alternate palettes; B is the default and
is labelled in the top bar and Settings.

---

## Wire it to PolyStrata

1. Start PolyStrata and a model (it serves `http://127.0.0.1:8080/v1`).
2. Open **Models → Connection**, set protocol to *Outside engine (adapter)*,
   base URL `http://127.0.0.1:8080/v1`, and **Save connection**.
3. Pick lane A and B models (switch presets in PolyStrata itself; Duet points
   both lanes at the same socket).
4. **Test link** should answer in milliseconds.

The server proxies streaming and exposes `/api/tokens`, which uses the backend's
`/tokenize` when available (llama.cpp) and falls back to an estimate.

### Why not Ollama
You already avoid it. For an abliterated model, the clean path is:

- **GGUF** → `llama.cpp` server (or LM Studio). Exact token counts, logprobs and
  `/tokenize`, no Ollama anywhere.
- **safetensors** → `vLLM` (GPU) or `transformers` directly.

Duet Matrix speaks to all of them through the same `/v1` socket, so the UI does
not care which one is behind the port.

---

## Forge — abliteration in one command

```bash
# simulate first (no GPU, seconds)
python abliterate/ablate.py --simulate --model Qwen/Qwen2.5-7B-Instruct --out runs/demo

# real run (GPU recommended)
pip install -r abliterate/requirements.txt
python abliterate/ablate.py \
  --model Qwen/Qwen2.5-7B-Instruct \
  --dataset extended \
  --scale 1.0 \
  --dtype bfloat16 \
  --device cuda \
  --eval-limit 12 \
  --out runs/qwen-abliterated
```

Outputs:

```
runs/qwen-abliterated/
  model-abliterated/        # new safetensors + tokenizer (original untouched)
  refusal_direction.npz     # direction, best layer, per-layer scores
  report.json               # refusal before/after, layers, artifacts
```

Export GGUF: add `--gguf --quant q4_k_m`, with
`DUET_CONVERT_GGUF=/path/to/llama.cpp/convert_hf_to_gguf.py` and
`llama-quantize` on `PATH`.

Full method, layer math and caveats: [`abliterate/README.md`](abliterate/README.md).

---

## Files

```
server/index.js        HTTP + SSE proxy, matrix runner, forge jobs
server/mock.js         simulation provider
public/index.html      shell
public/css/app.css     theme B design system
public/js/app.js       router, palette, health
public/js/lib.js       icons, markdown, charts, API
public/js/canvas.js    city / Möbius / galaxy canvases
public/js/seed.js      app data (crew, memory, settings…)
public/js/views/*.js   one module per surface
abliterate/ablate.py   abliteration pipeline
abliterate/eval_refusal.py   refusal eval against any /v1 server
abliterate/datasets/   core, extended, eval prompt sets
data/                  saved state, runs, forge jobs
```

## Notes / limits

- The repo's original UI is Electron + `src/renderer`; this build is a browser
  implementation of the same information architecture and features, not a patch
  of the Electron bundle.
- “Simulated” means the UI/server generate plausible replies and forge reports.
  Load a model in **Models → Duet engine host**, or attach an outside engine, for real tokens.
- Abliteration on huge MoE models (e.g. 35B-A3B) needs enough host/VRAM to load
  the weights; start with a dense 7–8B model. `--eval-before` loads a second
  copy for the “before” pass; use `--no-eval-before` on tight memory.
