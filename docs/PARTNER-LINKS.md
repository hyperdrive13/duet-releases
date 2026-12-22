# Partner links: two Duets that share artifacts, help each other and learn from each other

Code: `server/links.js` (+ `evolution.js` candidate trials, `tools.js` ask_partner), panel: Settings → Partner links,
tests: `node test/links.test.mjs` (33).

## What it does

- **Artifacts, automatically, both ways.** Every `sync_every_min` (default 10) each linked Duet pulls the other's
  own artifacts (Artifacts gallery files) and pushes its own. Received files are saved as `<partner>--<name>` with
  origin `partner:<name>` and show in the gallery; they are never sent back (no echo). A changed file travels again.
  Only document/code/image types travel (no executables, scripts like .ps1/.bat/.exe), at most 10 MB each.
- **Models help each other.** A linked partner's model is a model source (`<name> (partner)`) for lanes, chat and the
  crew, and agents get the `ask_partner` tool (a second opinion, a check of their work). The partner sees only what is
  sent; their model answers without your memories.
- **Learning from each other.** Each side's house rules (Evolution) reach the other as lessons. Every lesson is
  screened (injection phrases, URLs, commands, secrets, exfiltration are refused) and then tried in an Evolution
  trial: the same test questions are scored with and without it, and it is kept only if the score rises by the
  minimum gain and the blind evaluator shows no blocker. One trial every 20 minutes while a model is loaded.
  Measured (Qwen3.6-35B): "For any how-to question, give numbered steps and name the most common mistake" from the
  partner scored 92 → 96 and was kept (107 s).

## Security

- The link listener is `127.0.0.1:4179`, published through the Cloudflare tunnel under an unlisted host name. It
  answers only the link protocol and the DMX/1 calls hello, engines, exchange, measure and status: never the app,
  its API, tools, files, memories, memory sync, model loading or agent tasks. Unknown callers get an empty 404.
- Pairing: a one-time invite (48 h) made by the owner; five wrong codes from an address lock it for 30 minutes.
  Each side holds a 32-byte token for calling the other; the side that checks a token keeps only its SHA-256.
- Per-link switches: share my artifacts, take theirs, they may use my model, share lessons, take lessons. Unlinking
  cuts the partner off at once. Everything is in the audit log.

## Setup

1. Partner links on, set this Duet's link address (`https://link-....yourdomain`, a tunnel public hostname →
   `http://localhost:4179`), SAVE.
2. INVITE MY PARTNER, send the invite privately. In their Duet (this build or newer): PASTE AN INVITE.
3. Only one side needs a reachable address: the other syncs both ways itself (it then cannot be asked for its own
   model). If both have addresses, both models can be used from either side.

## Protocol (DMX-LINK/1), for other Duet builds

    POST /link/1/pair       { code, name, url, token, id }      -> { id, name, token }
    GET  /link/1/hello                                          -> { link: 1, id, name, caps }
    GET  /link/1/artifacts?since=<ms>                           -> { items: [{ name, sha, size, at, detail, data }], next, more }
    POST /link/1/artifacts  { items }                           -> { stored, skipped }
    GET  /link/1/lessons                                        -> { lessons: ["..."] }
    POST /link/1/lessons    { lessons }                         -> { queued }
    DMX/1: GET /dmx/1/hello, /dmx/1/engines, /dmx/1/status; POST /dmx/1/exchange, /dmx/1/measure

Calls carry `authorization: Bearer <token>` (DMX/1: `x-dmx-session: <token>`). Invite: `duetlink1.` +
base64url(JSON `{ u: address, c: code, n: name, i: id }`). `data` is base64; `sha` is SHA-256 of the bytes.
