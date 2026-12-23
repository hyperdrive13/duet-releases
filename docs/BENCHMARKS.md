# Token speeds, as measured

All on one PC, 18 to 22 December 2026: RTX 3090 24 GB on PCIe 3.0 x8, i9-10900K, 64 GB RAM. "tok/s" is tokens a second. Other
programs share the card, so results vary from run to run. Tables come from different builds: compare inside a table, not
between them. The first four tables are the newest and were measured on Linux (CachyOS); the ones after the line on Windows 11,
unless they say otherwise.

## Several agents at once, slim Qwen3.6 35B (2026-12-22, Linux)
| Agents working | Tokens a second, all together |
| ---: | ---: |
| 4, quiet screen, 45 seconds without a break | **522 to 536** (mean 531) |
| 4, with a browser and another app drawing on the same card | 460 to 514 |
| 2 | 420 to 500 |
| 1 | 365 to 398 |

Sampling as the agents use it (temperature 0.6, top-k 20, top-p 0.8). Measured over the network interface, reading included.
Earlier the same day, before this work, four agents together made 338.

## Duet Core and llama.cpp, same card, same file, same jobs (2026-12-22, Linux)
Two runs each. llama.cpp b13638, official CUDA 12.8 build. More in [COMPARISON.md](COMPARISON.md); script: `tools/bench/duel.py`.
| | 1 agent | 2 agents | 4 agents | Reads 8,000 tokens |
| --- | ---: | ---: | ---: | ---: |
| Duet Core | 398 · 398 | 485 · 487 | 506 · 507 | 2,203 · 2,191 |
| llama.cpp, best setting found (3 guesses) | 237 · 219 | 303 · 293 | 397 · 382 | 4,455 · 4,236 |
| llama.cpp, standard setting | 179 · 178 | 278 · 275 | 349 · 326 | 4,892 · 4,408 |

Duet writes faster, llama.cpp reads faster.

## Memory: finding the right past chat (2026-12-22)
[LongMemEval-S](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned), cleaned version, 470 questions with about 48 chats each. Duet's own
library code, no model. Script: `tools/bench/longmemeval.mjs`.
| Kind of question | Questions | One needed chat in the first 5 | Every needed chat in the first 5 | Every one in the first 10 |
| --- | ---: | ---: | ---: | ---: |
| **All** | 470 | **96.2 %** | **83.0 %** | **92.3 %** |
| Something you said | 64 | 98.4 | 98.4 | 100 |
| Something the assistant said | 56 | 100 | 100 | 100 |
| A fact that changed | 72 | 100 | 95.8 | 98.6 |
| Several chats needed | 121 | 97.5 | 67.8 | 86.8 |
| When something happened | 127 | 95.3 | 77.2 | 87.4 |
| Your taste | 30 | 73.3 | 73.3 | 90.0 |

One search took 3.2 ms (middle value; 95 % under 10 ms). This measures finding, not answering: do not compare it with
the answer scores that other memory products publish.

Memory core, 10,000 made-up memories, 200 look-ups: 200 found, 1.2 ms (middle value), 95 % under 1.4 ms.

## Fast or careful: two 35B models on one RTX 3090 (2026-12-22)
177 questions with checkable answers (code that is run, tracing, maths, logic, exact format, facts), no thinking.
Speeds are totals for that many agents at once; other windows on the screen take up to 10 %.
| Model | Right | Four agents | Two | One |
| --- | ---: | ---: | ---: | ---: |
| Qwen3.6 35B slim | 140 | 480 to 530 | 420 to 500 | 365 to 386 |
| Qwen4 35B slim (`tools/slim.py --to q4_k` on the Q6_K file) | 154 | 260 to 284 | 228 to 262 | 196 |
| Qwen4 35B Q4_K_XL as published, engine before this change | 156 | 152 to 167 | | |

Qwen4 answers are shorter, so the wait for an answer differs less than the speeds do. The chance that Qwen4's lead over
Qwen3.6 is luck: about 2 %. The questions are our own and are not published, so that they stay unseen.

---

# Older tables (Windows 11, 18 to 21 December 2026, before the card was undervolted)

## Writing: one reply, Qwen3.6 35B, average over eight topics
| Build | Model file | tok/s |
| --- | --- | ---: |
| before | Q4_K_M, 94 % of the experts on the card | 174 |
| experts change places while it writes | the same | 209 |
| slim model, first run | slim, every expert on the card | 270 |
| whole layers in one pass | slim | 309 |
| fast weight readers (0.10.0) | slim | **373** |

"Slim" is a smaller copy of the same model, made with `tools/slim.py`, so that it fits on the card completely. It is not the
same file as the Q4_K_M one, and part of the gain comes from that.

## Writing in long chats, slim 35B
| Tokens in the chat | Before | 0.10.0 |
| ---: | ---: | ---: |
| 313 | 337 | 374 |
| 4,000 | 306 | 323 |
| 12,000 | 260 | 307 |
| 30,000 | 236 | 289 |
| 60,000 | 157 | 235 |

## Reading a prompt (2026-12-21)
| Model | Before | After |
| --- | ---: | ---: |
| Qwen3.6 35B Q4_K_M, 2,000 tokens | 553 | 2,173 |
| Qwen3.5 4B Q4_K_M, 2,000 tokens | 1,517 | 3,170 |
| Qwen3.5 4B, same model, 12,000 tokens | 960 | 2,672 |
| Qwen3.6 27B Q4_K_M, 2,000 tokens | 443 | 559 |
| Qwen4 35B | 216 to 230 | 690 to 740 |

## Several replies at once, 35B, all together
| Replies | 94 % of the experts on the card | Every expert on the card |
| ---: | ---: | ---: |
| 1 | 52 | 70 |
| 8 | 221 | 348 |
| 16 | 293 | 482 |
| 32 | 336 | 555 |

A test of the plain batch path, without guessing ahead. The app itself runs up to 8 replies side by side.

## Smaller and other models
| Model | Where | tok/s |
| --- | --- | ---: |
| Qwen2.5 0.5B, safetensors | GPU | 428 |
| Qwen3.5 4B | GPU | 196 |
| Qwen3.6 27B, guessing ahead | GPU | 60 |
| Qwen3 30B mixture-of-experts | CPU, Rust engine | 15 (11.8 before Rust) |

## Windows and Linux
The same engine, model and texts: 209 on Windows, 207 in Linux inside Windows (WSL2).
