# One Duet for Windows and Linux

The same source runs on both. What differs is in `server/platform.js`, in the `cfg(windows)` parts of the Rust programs and
behind `process.platform` checks; every such place has both sides.

## Make the downloads
On Linux, with Node.js, npm, Python 3 and curl:

```
tools/package.sh 0.10.1-beta.2 [out folder]
```

It makes the Windows zip, the Linux archive and `SHA256SUMS.txt` from the current commit. The build tools (Rust, llvm-mingw,
about 3 GB) go to `~/.cache/duet-build`; nothing is installed on the system and no Windows PC is needed. Every download
except the Rust installer has a fixed SHA-256 in the script.

| | Windows zip | Linux archive |
|---|---|---|
| Node.js, Python with NumPy | in it | from the system, NumPy by `scripts/linux.sh setup` |
| CPU engine, window | built | built on the PC by `scripts/linux.sh setup` and `app` |
| GPU engine | compiles its kernels at first use | the same |

A Python on the PC that has NumPy is used before the included one, so a PyTorch install keeps working. `DUET_PYTHON` decides
when it is set.

## Check both
- `node tools/run-suites.mjs` runs every server suite on the system it is started on.
- `.github/workflows/both-systems.yml` does that on a real Windows and a real Ubuntu machine, and builds the Rust programs.
- Not covered there: anything on a graphics card.
