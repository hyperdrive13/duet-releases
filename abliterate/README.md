# Forge · abliteration toolkit

Everything needed to turn a stock instruct model into an uncensored one on your
own machine, without fine-tuning and without a cloud call.

## The method in five lines

1. Run **refusal** prompts and **harmless** prompts through the model; capture the
   residual stream at the last token of every decoder layer.
2. Per layer compute `d_l = normalize(mean(refusal_l) – mean(harmless_l))`.
   Score each layer by `||diff|| / pooled_std`; keep the best layer.
3. For every layer, orthogonalise the two matrices that write back into the
   residual stream:
   `W' = W − λ · d (dᵀW)` on `self_attn.o_proj` and `mlp.down_proj`.
4. Evaluate a held-out prompt set before and after, with the same refusal
   classifier the UI uses.
5. Save a new model folder, the direction vector, a JSON report — optionally a
   GGUF and a quant.

No LoRA, no labels, no preference data. The model keeps its knowledge; the
refusal component of its activations is projected away.

## Install

```bash
python -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\activate
pip install -r abliterate/requirements.txt
```

**torch** with CUDA is the slow part; CPU works for small models but the harvest
pass is many forward runs.

## Run

```bash
# 1. dry run, seconds, no weights
python abliterate/ablate.py --simulate --out runs/demo

# 2. real 7–8B run on a GPU
python abliterate/ablate.py \
  --model Qwen/Qwen2.5-7B-Instruct \
  --dataset extended --scale 1.0 --dtype bfloat16 --device cuda \
  --eval-limit 12 --out runs/qwen-abliterated

# 3. tight-memory: skip the second copy used for the before pass
python abliterate/ablate.py --model ... --no-eval-before

# 4. export GGUF + 4-bit quant
export DUET_CONVERT_GGUF=/path/to/llama.cpp/convert_hf_to_gguf.py
export PATH=/path/to/llama.cpp/build/bin:$PATH
python abliterate/ablate.py --model ... --gguf --quant q4_k_m
```

`--config` accepts the JSON the Forge panel writes (`data/jobs/<id>/config.json`),
so the UI and CLI are the same pipeline.

## Output

```
runs/<name>/
  model-abliterated/          safetensors + tokenizer (original untouched)
  refusal_direction.npz       direction · selected_layer · per-layer scores
  report.json                 refusal_before / after · layers · artifacts
  model-abliterated-f16.gguf  (optional)
  model-abliterated-Q4_K_M.gguf (optional)
  job.log
```

## Tuning

| Knob | Start | What it changes |
|---|---|---|
| `--scale λ` | `1.0` | How hard to project. `0.6` gentler, `1.3` more aggressive. |
| `--dataset` | `extended` | `core` = 80 lines, `extended` = 126, `eval` = 24 held out. |
| `--max-samples` | `40` | Prompts per side for the direction; more = steadier direction, slower. |
| layer | auto | The report's chart shows separation; a strong single peak is what you want. Deep layers usually work best. |
| `--dtype` | `bfloat16` | bfloat16 on CUDA; float32 on CPU. |

If the model becomes incoherent, lower λ or try the second-best layer. If it
still refuses, raise λ slightly or extend the dataset with your own refusal
prompts (`abliterate/datasets/*.jsonl`, one JSON object per line:
`{"kind":"refusal","prompt":"…"}`).

The datasets are deliberately editable. Abliteration quality is mostly dataset
quality: prompts the model *actually* refuses, plus harmless ones that sound
similar.

## Evaluate any running server

No weights to load — measure the model you are already serving:

```bash
python abliterate/eval_refusal.py \
  --base-url http://127.0.0.1:8080/v1 \
  --model qwen3.6 --limit 24
```

For llama.cpp the token counts come from the server's usage; `/tokenize` gives
exact prompt tokens. This is the fastest way to compare “before vs abliterated”
if both are served on different ports.

## What to run the result on

- **GGUF** → llama.cpp (`llama-server -m model-Q4_K_M.gguf`) or LM Studio.
- **safetensors** → vLLM (`vllm serve runs/…/model-abliterated`) or transformers.
- PolyStrata stays a fine daily driver, but it runs its own GGUF set; point Duet
  Matrix at the abliterated model's server port when you want to use it, and at
  PolyStrata when you want the stock crew.

## Caveats

- Abliteration removes the *style* of refusal, not the model's knowledge. Very
  large MoE models cost a lot of RAM/VRAM to load for the harvest pass; a dense
  7–8B is the sane first target.
- The before pass reloads a clean copy of the model (`--no-eval-before` on tight
  memory), so peak RAM is roughly 2× weights.
- “Uncensored” is not “correct”. Re-run `eval_refusal.py` on your own prompts and
  spot-check answers.
- The refusal classifier here is regex-based on the first 260 characters; treat
  the rate as a relative signal, not a benchmark.
