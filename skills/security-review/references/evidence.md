# Evidence hygiene

Adapted from Claude-BugHunter `skills/evidence-hygiene` by Sachin Sharma (CC BY 4.0, modified: platform and
disclosure material removed; rewritten for local review records).

1. Sort what an artefact contains: our own secrets (sessions, keys, tokens), other people's personal data, and
   harmless correlation data (request IDs, timestamps, operation names, response shapes).
2. Always mask: session cookies, bearer/JWT tokens, API keys (`hf_`, `sk-`, `ghp_`, `AKIA…`), CSRF tokens tied
   to a session, passwords, private keys. Keep a short prefix/suffix so a reviewer can tell which one
   (`sk-…ab12`).
3. Keep correlation IDs visible; they help without exposing anything.
4. Mask personal data (names, emails, phones, addresses, IDs, photos) but keep the field names and shapes so the
   problem stays visible.
5. Best of all, don't capture secrets: drive tests from code that attaches credentials without printing them;
   use fixtures with fake values.
6. After capturing logs or output, search them for the secret's name and the first characters of its value;
   mask anything found, then search again.
7. For HAR/network captures: strip `cookie`, `authorization`, CSRF headers and `set-cookie` values in requests
   and responses; mask personal data in bodies; verify by searching.
8. Packet captures are high risk: filter to the one flow, trim the time window, check no other hosts remain.
   Prefer a text excerpt of the stream.
9. Encoding is not redaction: base64/URL-encoded secrets are still secrets. Decode and check.
10. Keep unredacted originals (if you must keep them at all) only in the private evidence folder, never in a
    finding, a commit, a chat or a log.
11. Name evidence files by finding and step (`F3-step2-response.txt`) so they match the write-up.
12. If a test credential appears in evidence, rotate it after the test.
13. Clean up stale captures and screenshots from temp folders when the finding is closed.
