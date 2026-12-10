# Node.js and Electron review checklist (our own code)

Written for Duet (Electron, Node.js, Windows). Each item: what to look for → the safe pattern.

## Electron window and IPC
1. `BrowserWindow` `webPreferences`: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` where
   possible, `webSecurity` never false. Any exception needs a written reason.
2. The preload exposes narrow functions through `contextBridge`, never `ipcRenderer` itself or generic
   `invoke(channel, …)` passthroughs.
3. Every `ipcMain.handle` treats its arguments as untrusted: check types, lengths and allowed values; resolve
   paths and confirm they stay inside the intended folder; never pass them to a shell or `eval`.
4. Owner-only actions are checked in the main process (an owner gate), never only by hiding a button.
5. `shell.openExternal(url)`: only `https:` (and `mailto:` if needed), from an allowlist or after confirmation.
   Never with a URL built from model output or file content without checking.
6. `will-navigate` / `setWindowOpenHandler`: deny navigation away from the app; open external links through the
   checked path above.
7. Content Security Policy on app pages: no `unsafe-eval`; `img-src`/`connect-src` limited, so rendered model
   output can't load remote images that carry data out.
8. Rendering model or file text as HTML: escape it (`escH`) or render as text; markdown renderers must drop
   raw HTML and remote images.

## Processes and files
9. `child_process`: prefer `execFile`/`spawn` with an argument array and `shell: false`. A command string with
   interpolated input (`exec(\`git ${x}\`)`) is a finding unless the input is a constant.
10. PowerShell built from strings: quote with single quotes and double any `'` inside; never interpolate into
    `-Command` without that. Prefer passing data through a file or environment variable.
11. Paths: `path.resolve(base, input)` then check `resolved === base || resolved.startsWith(base + path.sep)`
    (case-insensitive on Windows). Watch for `..`, absolute paths, UNC paths (`\\server\share`), drive-relative
    (`C:foo`), alternate data streams (`file.txt:stream`), and symlinks/junctions (use `fs.realpathSync`).
12. Writes of settings/state: atomic (write temp, rename); JSON read with BOM tolerance; no `Set-Content`
    defaults that add a BOM or change encoding.
13. Temp files: unique names (`fs.mkdtempSync`), not predictable paths in shared folders.

## Code and data
14. `eval`, `new Function`, `vm.runInThisContext` on anything not a constant → finding (vm is not a sandbox).
15. Prototype pollution: merging untrusted objects (`Object.assign(target, parsed)`, deep-merge helpers) where
    keys like `__proto__`, `constructor`, `prototype` aren't dropped.
16. Regexes built from input → escape them; user-supplied regexes need a length cap and a timeout strategy
    (catastrophic backtracking).
17. Secrets: never in source, logs, error messages, crash reports, URLs or query strings. Search the diff for
    `hf_`, `sk-`, `ghp_`, `github_pat_`, `AKIA`, `-----BEGIN`, and for personal paths/emails before a commit.
18. Logs and audit records keep fingerprints or short shapes of arguments, not full contents.
19. Crypto: `crypto.randomBytes`/`randomUUID` for ids and tokens, never `Math.random`; constant-time compare
    (`crypto.timingSafeEqual`) for PINs and tokens; PINs stored as a slow salted hash (scrypt), with attempt
    limits.

## Local servers
20. Bind to `127.0.0.1`, not `0.0.0.0`, unless remote access is the feature; then require a token.
21. Check `Host`/`Origin` on local HTTP servers to stop DNS-rebinding and cross-site requests from a browser.
22. No CORS `*` on anything that changes state.

## Dependencies and updates
23. Packages with install scripts, unpinned versions, or that are unused → finding (remove or pin).
24. Self-update: the update source is fixed, the artefact is verified (hash/signature) before it replaces the
    app, and rollback exists.
