# Token speeds, as measured

All on one PC, 18 to 22 December 2026: RTX 3090 24 GB on PCIe 3.0 x8, i9-10900K, 64 GB RAM, Windows 11. "tok/s" is tokens a
second. Other programs share the card, so results vary from run to run. Tables come from different builds: compare inside
a table, not between them. Measured before this PC's graphics card was undervolted.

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
The same engine, model and texts: 209 on Windows, 207 in Linux inside Windows (WSL2). Not measured on a Linux PC.
