# DMX/1 — Duet Matrix Exchange

DMX/1 is Duet Matrix's own protocol. Everything Duet serves speaks it:
Duet-to-Duet peer links on the network, the phone bridge's model access, the
SERAVEX core (`seravex/serve.py`) and the Duet engine host (`engine/host.py`).
Reference implementation: `server/dmx.js`.

Outside engines and vendor APIs are reached through Duet's internal engine
adapter (`server/providers.js`). Duet never serves their format itself.

## Session

Every request from a paired node carries

    x-dmx-session: <token>

Tokens are issued by pairing (`POST /pair` with the six-digit code shown in
Settings → Phone bridge, plus the owner PIN when outside access is on). Loopback
engines (SERAVEX, the engine host) need no session.

## Routes

| Route | Body | Answer |
|---|---|---|
| `GET /dmx/1/hello` | | `{ dmx: 1, node: { id, name }, caps: [...] }` |
| `GET /dmx/1/engines` | | `{ engines: [{ engine, label, origin }] }` |
| `POST /dmx/1/exchange` | `{ engine, turns, tune, flow }` | see below |
| `POST /dmx/1/measure` | `{ text }` | `{ count }` (tokens) |

### Turns

    { "who": "owner" | "duet" | "frame", "say": "text" }

`owner` is the person, `duet` is the model, `frame` is standing instructions
(house rules, recalled memories).

### Tune

| Field | Meaning |
|---|---|
| `heat` | temperature |
| `nucleus` | top-p |
| `span` | longest reply, in tokens |
| `keep` | top-k |
| `floor` | min-p |
| `echo` | repeat penalty |
| `seed` | sampling seed, -1 random |

### Replies

`flow: false` → `{ engine, say, tally: { in, out } }`

`flow: true` → `content-type: application/x-dmx-stream`, one JSON frame per line:

    {"k":"say","t":"piece of text"}
    {"k":"tally","in":120,"out":48}
    {"k":"end"}

On failure a `{"k":"fault","why":"…"}` frame ends the stream.
