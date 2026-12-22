# Friend site: your model on your own domain

Friends open `https://chat.yourdomain.com`, sign in with a user name and password you made for them, and chat with
the model loaded on this PC. Code: `server/friends.js`, page: `public/friend/`, owner panel: Settings → Friends,
tests: `node test/friends.test.mjs`.

## What friends can and cannot do

- Can: chat with the loaded model (streamed), Quick or "Think it through" mode, keep their chats in their own browser.
- Cannot: reach the Duet app, its API, agents, tools, files, memories, rules, settings, other friends, or the
  owner's chats. The friend listener serves only `/`, `/app.js`, `/app.css` and `/f/api/{login,logout,me,chat}`;
  everything else is 404. The system prompt is the owner's; friends cannot replace it.
- Chats themselves stay in the friend's browser.

## Each friend's own memory, reviewed every night

- `server/friend-memory.js`: one SQLite file per friend (`<data>/friends/<id>/memory.db`). Never shared with the
  owner's memory or another friend; the owner's panel shows counts only.
- During the day each exchange is logged for that friend; relevant memories and the friend's guidance are recalled
  into that friend's replies only.
- From 3 am (Settings → Friends, `consolidate_hour`) the local model reviews each friend's previous day: what to
  add / correct / drop, a summary, an honest self-reflection, and updated guidance on how to help that person better,
  used from the next reply on. Passwords, payment and similar details are refused. Raw exchanges are deleted 7 days
  after review; at most 300 memories per friend.
- Friends see it all under **Memory**: their memories (forget any), the guidance, daily reflections, a switch to
  turn memory off and "erase everything" (deletes the file). Removing a friend deletes their memory.
- Measured (Qwen3.6-35B): a day's review takes ~3 s per friend; after one day it remembered the friend's name,
  business and what they need, and the next day's answer followed its own guidance.

## Unlisted: nobody finds it without the address

- Use a random sub-domain (Settings → Friends → NEW PRIVATE ADDRESS, e.g. `duet-k3x9...example.com`):
  DNS has no public list of names, and Cloudflare's wildcard edge certificate does not put the name in certificate
  transparency logs. Guessing `chat.` or `ai.` finds nothing.
- Through the tunnel the site answers only that exact Host name; anything else gets an empty 404. Unknown paths
  give an empty 404 too.
- `robots.txt` disallows everything and every response carries `X-Robots-Tag: noindex, nofollow, noarchive`.
- Do not link the address anywhere public; share it with the sign-in, privately.

## Privacy and security

- The site listens on `127.0.0.1:4176` only. No router port, UPnP or firewall rule; your home IP is not published.
  `cloudflared` makes an outbound connection to Cloudflare and carries requests for your hostname to this port.
  HTTPS ends at Cloudflare.
- Passwords: scrypt (N=2^15, per-user salt). Sessions: random 32-byte tokens, stored hashed; HttpOnly, Secure,
  SameSite=Strict cookies; 14 days. New password, disable or remove signs that friend out everywhere at once.
- Five wrong passwords lock a user name for 15 minutes; 20 failures from one address in an hour lock the address
  (the visitor address comes from Cloudflare's `CF-Connecting-IP`, believed only when the request arrives from
  this PC, i.e. through the tunnel).
- POSTs must come from the site's own page (Origin check) and be JSON; strict Content-Security-Policy, no frames.
- The tunnel token is kept in `friends.json` in the data folder, passed to cloudflared through its environment (not
  the command line), and never sent back to the UI.

## Fast and precise

- Replies go straight to the loaded model (no memory or skill injection), temperature 0.3 by default, MTP
  speculative decoding (output identical to plain decoding). Measured on the 3090 with Qwen3.6-35B-A3B: first
  token ~0.24 s, a short answer in ~0.5 s; three friends at once all answered within 1.5 s.
- "Think it through" turns reasoning on for hard questions (slower, more careful).
- Fair use: `Replies at once` (default 2) run together, the rest wait and see their place in line; per-friend hourly
  message limit and reply length cap. For several friends at once, Matrix → engine `Parallel slots` 2-4 decodes
  them together (35B: 2 users ~80 tok/s each, 4 users ~51 tok/s each).

## Setup (once)

1. Install `cloudflared` on this PC (Cloudflare's download), or put `cloudflared.exe` in `<data>\bin`.
2. Cloudflare dashboard → Zero Trust → Networks → Tunnels → Create a tunnel (Cloudflared). Name it, e.g. `duet`.
3. Copy the token from the install command it shows (the string after `--token`) and paste it in Settings → Friends.
4. In the tunnel's Public hostname tab: `chat.yourdomain.com` → HTTP → `localhost:4176`.
5. Do not add a Cloudflare Access application for that hostname: Duet's own sign-in is the gate.
6. Settings → Friends: turn the site on, START TUNNEL (or "Start the tunnel with Duet"), add friends, send each their
   sign-in privately.
