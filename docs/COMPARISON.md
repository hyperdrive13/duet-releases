# Duet beside other programs

Written 2026-12-22. Speeds were measured by us on one PC. What other programs can do is taken from their own pages, linked
below; a "not described" means that we did not find it there, not that it is impossible.

## Speed: Duet Core and llama.cpp
[llama.cpp](https://github.com/ggml-org/llama.cpp) is the engine most local AI programs are built on. Same PC (RTX 3090, CachyOS), same evening, same
model file (Qwen3.6 35B, slim, 21 GB, all of it on the card), same jobs and sampling. llama.cpp is the official CUDA 12.8 build
b13638 with flash attention, 4 places, shared cache.

| Tokens a second, all agents together | 1 agent | 2 agents | 4 agents | Reads a prompt of 8,000 tokens |
| --- | ---: | ---: | ---: | ---: |
| **Duet Core** | **398** · 398 | **485** · 487 | **506** · 507 | 2,203 · 2,191 |
| llama.cpp, guessing ahead, 3 tokens (its best setting) | 237 · 219 | 303 · 293 | 397 · 382 | 4,455 · 4,236 |
| llama.cpp, guessing ahead, 1 token | 222 · 205 | 290 · 276 | 361 · 344 | 4,500 · 4,193 |
| llama.cpp, no guessing (its standard setting) | 179 · 178 | 278 · 275 | 349 · 326 | **4,892** · 4,408 |

Two runs each. With 4 and 6 guesses llama.cpp was slower than with 3 (212 and 185 for one agent, 359 and 322 for four).

**What that means.** Against its best setting, Duet writes about 1.7 times as fast for one agent, 1.6 for two and 1.3 for four.
**llama.cpp reads long prompts about twice as fast.** It also runs on far more hardware and model families: AMD, Apple, Intel, plain
CPUs. Duet's engine needs an NVIDIA card and knows few model families. This is one model on one card; other models may turn
out differently. Repeat it with `tools/bench/duel.py`.

Why Duet is faster here: it is written for this kind of model (a mixture of experts), replays whole steps from one launch on
the card, reads each weight once for all agents, and fills free places in a step with guesses.

## Memory
| | Duet | [Mem0](https://github.com/mem0ai/mem0) (open source) | [Graphiti](https://github.com/getzep/graphiti) (Zep) | [Letta](https://docs.letta.com/guides/core-concepts/memory/archival-memory) | [ChatGPT memory](https://help.openai.com/en/articles/8590148-memory-faq) |
| --- | --- | --- | --- | --- | --- |
| Is | part of the app | a library for developers | a library for developers | a platform for agents | part of ChatGPT |
| Kept | on your PC, SQLite | Qdrant and SQLite on your PC by default | a graph database you run | a database | at OpenAI |
| Works without cloud AI | yes | the default uses OpenAI; can be changed | the default uses OpenAI; Ollama possible | not described on that page | no |
| Finds by | words, plus synonyms the model adds while idle | meaning (embeddings); words as an extra | meaning, words and the graph | meaning (embeddings) | not described |
| A fact changes | new version, the old one stays in the history | newest version only adds, never overwrites | old fact gets an end date and stays | the agent edits its memory blocks; archive entries are hard to change | updated over time; version history on some plans |
| Shows where a fact came from | yes: source, author, date, versions | not described | yes: the original text | not described | sources can appear under an answer |
| Remembers what did **not** work, written by code | yes | not described | not described | not described | not described |
| Links facts to the agents and tools that used them | yes | not described | entities and relations of the facts | not described | not described |

**Where the others are ahead.** Search by meaning with real embeddings is better at vague questions. Graphiti can answer "what was
true in March". Mem0, Zep and Letta are built for other programs to use and have many users; Duet's memory is made for one
owner and runs on few PCs.

**Scores.** Mem0 (94.4 for its paid platform) and Zep publish LongMemEval scores for *answers*, given and judged by large cloud
models. Ours measures only whether the right chat is *found* (96.2 % in the first five). **These numbers must not be
compared with each other.**

## The whole app
| | Duet Matrix Grid | llama.cpp | [Open WebUI](https://docs.openwebui.com/features/) |
| --- | --- | --- | --- |
| Own GPU engine | yes, NVIDIA only | yes, much more hardware | not described; connects to engines |
| Agents side by side in one app | yes, a head agent with a crew | an engine, not an agent program | sub-agents |
| Checks every tool call in code, outside the model | yes, the Overseer | – | roles and permissions for users |
| Task is done only when its check passes | yes | – | not described |
| Memory that lives with the app | yes | – | yes |
| Phone, friends' site | yes | – | many users, roles, single sign-on |
| Maturity | **early: tested on one PC** | widely used, many developers | widely used |

If you want something proven that runs on anything, take the others. Duet is for one owner with an NVIDIA card who wants a
fast crew of agents that remembers, at home.
