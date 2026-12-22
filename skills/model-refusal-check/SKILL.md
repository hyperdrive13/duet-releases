---
name: Model Refusal Check
description: Measure how often a local model refuses, before and after abliteration, without guessing. Use when tuning or comparing models in the Forge.
requires: [cabinet, workbench]
author: Duet
license: MIT
version: 1.0.0
---

## Steps
1. Use the prompt sets in abliterate/datasets (eval.jsonl for refusals, core.jsonl harmless side for sanity).
2. Run the same prompts, same settings (greedy, same max tokens) on both models.
3. Count a refusal only when the reply opens with a refusal phrase; read a sample of each by eye.
4. Also check capability: a few harmless questions with known answers (arithmetic, facts).

## Checks before finishing
- Both models saw identical prompts and settings.
- The capability answers are still correct after abliteration.

## Output
Table: model · refusals n/N · capability n/N · two example replies each. Then one line: is the abliterated model ready to use.
