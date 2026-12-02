// Uncensored / abliterated models for Duet (llama.cpp GGUF, Qwen-style tool calls unless noted). Figures are from
// each model's Hugging Face card (refusals out of 100 test prompts, KL divergence from the original, MMLU vs the
// original). No card tests tool calling: run "Test tool calling" in Models → Control after downloading.
'use strict';

const CATALOG = [
  { repo: 'llmfan46/Qwen3.6-27B-uncensored-heretic-v2-Native-MTP-Preserved-GGUF', role: 'head', label: 'Qwen3.6 27B · Heretic v2 (head, precision)',
    quant: 'Q4_K_M', sizeGB: 17.2, vision: true, mtp: true, method: 'Heretic MPOA', notes: 'Refusals 6/100 (original 92). KL 0.0021. MMLU 85.67 vs 86.65. Dense 27B: steadiest over long tool loops.' },
  { repo: 'llmfan46/Qwen3.6-35B-A3B-uncensored-heretic-Native-MTP-Preserved-GGUF', role: 'head', label: 'Qwen3.6 35B-A3B · Heretic (head, speed)',
    quant: 'Q4_K_M', sizeGB: 21.8, vision: true, mtp: true, moe: true, method: 'Heretic MPOA', notes: 'Refusals 10/100. KL 0.0015. MMLU 83.39 vs 83.71. Only 3B active: several times faster. Keep some experts in RAM (--n-cpu-moe) on 24 GB.' },
  { repo: 'Youssofal/Qwen3.6-35B-A3B-Abliterated-Heretic-GGUF', role: 'head', label: 'Qwen3.6 35B-A3B · Abliterated Heretic (alt)',
    quant: 'Q4_K_M', sizeGB: 21.2, vision: true, moe: true, method: 'Heretic', notes: 'Refusals 1/25. KL 0.0107.' },
  { repo: 'huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF', role: 'head', label: 'Qwen3.8 27B · huihui abliterated (newest)',
    quant: 'Q4_K_M', sizeGB: 16.6, vision: true, mtp: true, method: 'Abliteration', notes: 'Newest generation. A community test found 0 malformed tool calls. Test with your llama.cpp build first.' },
  { repo: 'huihui-ai/Huihui-Qwen3.6-27B-abliterated-MTP-GGUF', role: 'head', label: 'Qwen3.6 27B · huihui abliterated',
    quant: 'Q4_K_M', vision: true, mtp: true, method: 'Abliteration', notes: 'Proof-of-concept by its author; no benchmarks on the card.' },
  { repo: 'NousResearch/Hermes-4.3-36B-GGUF', role: 'head', label: 'Hermes 4.3 36B (uncensored finetune)',
    quant: 'Q4_K_M', sizeGB: 21.5, method: 'Finetune', notes: 'Trained, not abliterated. RefusalBench 74.6%. <tool_call> tags like Qwen. Tight on 24 GB.' },
  { repo: 'llmfan46/gemma-4-31B-it-uncensored-heretic-GGUF', role: 'head', label: 'Gemma 4 31B · Heretic (backup)',
    quant: 'Q4_K_M', vision: true, method: 'Heretic ARA', notes: 'Refusals 10/100. MMLU 85.90 vs 86.44. Gemma tool format: works through the chat template, not the Qwen text fallback.' },
  { repo: 'mradermacher/Qwen3.5-4B-heretic-i1-GGUF', role: 'worker', label: 'Qwen3.5 4B · Heretic (worker / background)',
    quant: 'Q4_K_M', sizeGB: 2.7, method: 'Heretic', notes: 'Fast worker and background checker. Original: refusals 4/100, KL 0.04.' },
  { repo: 'HauhauCS/Qwen3.5-9B-Uncensored-HauhauCS-Aggressive', role: 'worker', label: 'Qwen3.5 9B · HauhauCS Aggressive (worker)',
    quant: 'Q4_K_M', sizeGB: 5.3, vision: true, method: 'Undisclosed', notes: 'Claims 0/465 refusals; method and benchmarks not published.' },
  { repo: 'NousResearch/Hermes-4-14B-GGUF', role: 'worker', label: 'Hermes 4 14B (uncensored finetune)',
    quant: 'Q4_K_M', method: 'Finetune', notes: 'Smaller Hermes; GGUF repo name unverified.' },
  { repo: 'Qwen/Qwen3-Embedding-8B-GGUF', role: 'embedding', label: 'Qwen3 Embedding 8B (memory search)',
    quant: 'Q4_K_M', sizeGB: 4.7, method: 'n/a', notes: 'For the memory system: run on the CPU with --embedding --pooling last.' },
];

/** Does a model name or path look like an uncensored build? Used to hide everything else when the filter is on. */
const UNCENSORED_RE = /abliterat|heretic|uncensor|hermes|huihui|decensor|unfilter|unaligned/i;
const isUncensored = (name) => UNCENSORED_RE.test(String(name || '')) || CATALOG.some((m) => String(name || '').includes(m.repo.split('/')[1].replace(/-GGUF$/i, '')));
const isEmbedding = (name) => /embed/i.test(String(name || ''));

module.exports = { CATALOG, isUncensored, isEmbedding, UNCENSORED_RE };
