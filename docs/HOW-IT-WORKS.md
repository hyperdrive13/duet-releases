# How the Matrix and the memory work

Everything here was checked against the code on 2026-12-22; the file that does it is named each time.

## The short version
- **The Matrix** is one set of rules for thinking: 141 settings in 13 groups. Every model that runs through Duet follows it.
- **The memory** belongs to Duet, not to a model. Change the model and Duet still knows you.
- Both run on your PC. Models in the cloud do not get your memories unless you switch the privacy setting off.

```mermaid
flowchart LR
  You([You]) --> M[Message]
  M --> X[The Matrix<br/>rules, skills, limits]
  MEM[(Memory)] -- what fits this message --> X
  LIB[(Library<br/>every word kept)] -- passages that match --> X
  X --> AI[Model on your card]
  AI --> A[Answer]
  AI -- tools --> O{Overseer<br/>plain code, no AI}
  O -- allowed --> W[Files, commands, web]
  A -- facts worth keeping --> MEM
  A -- word for word --> LIB
```

## The Matrix (`server/mind.js`, page "Matrix")
| Group | Decides |
| --- | --- |
| Sampling, role overrides | how free or strict a model writes; builder, critic and judge can differ |
| Duet Core engine, server | how the model runs on the card |
| Skills | which playbooks go with a request, and how much room they get |
| Agents, crew | what agents may use: web, files, commands; how many helpers |
| Memory | how much is remembered, recalled, synced |
| Evolution, limits | when Duet may change its own rules; budgets and time limits |
| Abliteration, interface | model research tools; the look |

- The settings that protect you (self-changes, admin tools, web, files, commands, sync) are kept twice. If someone edits the
  settings file behind Duet's back, those values are put back at the next start and it is logged.
- A new rule must earn its place: better on questions it has never seen, with less than a 5 % chance of luck, and no worse on
  questions with one right answer (`server/evolution.js`).

## The memory: five parts
| Part | What it holds | Code |
| --- | --- | --- |
| Working memory | the last 8 turns word for word, older ones as a running summary | `server/remember.js` |
| Library | chats with the head agent, long pasted texts and researched pages, word for word, in passages that can be searched | `server/library.js` |
| Memory core | short facts: about you, your projects, preferences, skills learned, past sessions | `server/memory.js` |
| Lessons | what was tried and did **not** work. Written by code from failed checks and undone changes, not by the model about itself. Withdrawn when the same thing works later | `server/tethers.js` |
| Möbius graph | links between what is known and what was done with it | `server/memory.js` |

### Learning
1. You write something about yourself, your things or how you want things done.
2. After the answer, a helper model on the CPU (or the main model, when nobody waits for it) picks out what is worth keeping.
3. Checks in code: the note must share real words with what you wrote, and text that looks like a password or key is refused.
4. "We moved to Rome" **replaces** "lives in Paris". The old version stays in the history.

Every memory carries its source, who wrote it, when, its version, how sure it is (from *unverified* to *confirmed by you*) and
who may see it.

### Remembering
Your message is searched against all memories (SQLite full-text search). The score is:

`match × kind × how well confirmed × how recent × how often it helped`

- Words that appear in more than a fifth of all memories count for nothing, so common words do not drown the rest.
- While the PC is idle, the model writes other words for each memory (synonyms, the wider topic). They count half.
  This gives some search by meaning without a separate embedding model.
- Lessons about failures come separately, never among the things that are true.
- What is found rides on your newest message, not at the start of the chat. The engine can then keep the chat it has already
  read instead of reading all of it again.

### The Möbius loop
A Möbius strip has one side: follow it and you are back where you began. Duet's memory runs the same way.

```mermaid
flowchart LR
  K[What is known] -- informs --> T[A task]
  T -- uses --> C[Agents, tools, skills]
  C -- result --> E[What happened]
  E -- while the PC is idle --> K
```

- Each task stores which memories informed it, which agent ran it and which tools it used.
- When a memory comes up again, Duet adds *what has worked with this knowledge before*, for example "tool run_command (4x)".
- While idle, short notes of past sessions are turned into lasting facts, linked back to the sessions that prove them.
- Memories group themselves into branches around a shared topic. That is the galaxy you see on the Memory page.

### Who sees what
- Each agent's private notes stay with that agent.
- An agent that is locked into its sandbox, for reading web pages, is not sent your memories at all.
- Each invited friend has a separate database. Friends never see yours or each other's.
- Two of your own PCs can sync. Forgetting on one also forgets on the other, and if both changed the same fact you are asked.

## Measured
| Test | Result |
| --- | --- |
| [LongMemEval-S](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned), a public test: about 48 past chats per question, 470 questions | a right chat in the first 5 results: **96.2 %**; in the first 10: 97.9 % |
| The same, **every** needed chat found | first 5: 83.0 %; first 10: 92.3 % |
| Time for one such search | 3 ms (middle value) |
| Memory core with 10,000 memories, 200 look-ups | 200 of 200 found, 1.2 ms (middle value) |

The first three rows measure whether the library *finds* the right chat. They do not measure whether a model then answers
correctly, so they cannot be put beside the answer scores other products publish. How to repeat it: [BENCHMARKS.md](BENCHMARKS.md).

## What it does not do well
- Search works by words. Questions about your **taste** ("suggest a hotel for me") are its weak spot: 73 % in the first 5.
- "Forget" removes a memory from every search and answer, and its text from the record. The words can still be in older
  versions of it, in the change history, the audit log, the library and the daily backups.
- The databases are not encrypted. Anyone who can open your user account's files can read them.
- The helper model can miss a fact or word it badly. You can correct any memory, and see why Duet has it.
