# Duet Matrix Grid on Linux

**State: beta.** Run on one Linux PC so far: CachyOS (kernel 6.18), RTX 3090, driver 620.85, Node.js 26, Python 3.14.
Start with `scripts/linux.sh check`, then `scripts/linux.sh test`, before trusting it with real work.

## Needs
x86-64 CPU with AVX2, FMA and F16C · Node.js 22.13+ (built-in SQLite) · Python 3.10+ with venv · gcc · Rust (rustup) ·
for the GPU engine an NVIDIA driver. The CUDA toolkit is not needed: `setup` gets NVRTC as a Python package.
Ubuntu/Debian: `sudo apt install build-essential python3-venv git`. Arch/CachyOS: `sudo pacman -S --needed base-devel git nodejs npm python rust`.
Only CachyOS has been tried.

## Build and run
```
scripts/linux.sh check      # what is missing; changes nothing
scripts/linux.sh setup      # .venv, Node packages, CPU engine, CPU expert tier
scripts/linux.sh test       # no model, no GPU
scripts/linux.sh run        # http://127.0.0.1:4173
scripts/linux.sh service    # as a systemd user service, started at login
```
The script never uses sudo. `setup` downloads Python, Node and Rust packages; `run` downloads nothing.
Service: `systemctl --user status duet-matrix`, `journalctl --user -u duet-matrix -f`. `loginctl enable-linger` keeps it
running after logout. A headless compute node (LAN ports, network card tuning, uses sudo) stays `scripts/linux-node.sh`.

**Window.** `scripts/linux.sh app` opens Duet's own window (`shell-rs` on WebKitGTK 4.1), the same as on Windows: it starts the
server and proves to it who the owner is, so approvals, links, friends and other owner decisions work only in that window. In a
browser, or with the systemd service, there is no such proof: any program of this user can make those calls unless a PIN is set.
The service rests while the window is open. `scripts/linux.sh window` builds the small native window (`ui-rs`).

## Folders
| What | Where |
|---|---|
| Data | `DUET_DATA`, else an existing `<app>/data`, else `$XDG_DATA_HOME/duet-matrix/data` (`~/.local/share/...`) |
| Models found by themselves | `~/.local/share/duet-matrix/models`, `~/models`, `/models`, `/srv/models`, `DUET_MODEL_DIR` |
| Compiled GPU kernels | `DUET_CACHE_DIR`, set by the script to `~/.cache/duet-matrix/kernels` |
| Hot-expert profiles | `DUET_PROFILE_DIR`, set by the script to `<data>/profiles` |

## What was Windows only, and what Linux uses
| Part | Windows | Linux |
|---|---|---|
| Model loading, `direct.py` and `duet-rs/src/drive.rs` | `FILE_FLAG_NO_BUFFERING` | `O_DIRECT` + `preadv`/`pread64`, aligned buffers |
| ... filesystem or memory that O_DIRECT refuses | - | normal reads, cached pages dropped before each read |
| Double-read check and repair | yes | the same code |
| Big buffers in the CPU engine | `VirtualAlloc` | `mmap` + transparent huge pages |
| Bringing a mapped file into RAM | `PrefetchVirtualMemory` | `madvise(MADV_WILLNEED)` |
| Low priority | priority class, thread priority | nice 10, worker threads 11 |
| GPU engine priority | below normal | normal class, nice -5 where allowed (`DUET_ENGINE_NICE=<n>`, `off` = leave it); it uses about one core |
| Server priority | normal | runs as `~/.cache/duet-matrix/duet-server`, a copy of Node: ananicy (CachyOS) puts every program called `node` in the idle class |
| Thread pinning (`DUET_CPU_PIN=1`) | affinity mask | `sched_setaffinity`, physical cores first (from sysfs) |
| Free RAM | `GlobalMemoryStatusEx` | `MemAvailable` |
| CUDA driver / NVRTC | `nvcuda.dll` / bundled DLL | `libcuda.so.1` / `DUET_NVRTC`, bundled, `CUDA_HOME`, toolkit, pip package |
| CPU expert tier | `cpumoe.dll` | `libcpumoe.so` |
| Ending an engine with its children | `taskkill /T /F` | SIGTERM to the tree, SIGKILL after 4 s |
| Firewall for outside access | `netsh` | `ufw` or `firewalld` with `sudo -n`; without it, the command is shown |
| Admin commands of agents | UAC prompt | polkit prompt (`pkexec`); without a desktop they are not run |
| Hardware page | PowerShell/CIM | `/proc`, `/sys`; options: CPU governor, MTU, network card buffers and interrupts (`ethtool`), GPU power limit; through `sudo -n`, else the polkit prompt |
| Graphics card clocks, `tools/gpu-tune.py` | administrator prompt | a small root helper through polkit; `--keep` lets LACT set them at every start |
| Exam vault key | DPAPI, bound to the Windows account | a file only this user can read. A vault from Windows cannot be opened here: move `data/exam` away |
| Agent shell | PowerShell | `/bin/sh` |
| Restart after a self-change (exit 75) | the shell | `linux.sh run`, or systemd |

On Linux more agent commands wait for the owner (`sudo`, `dd of=`, disk tools, `find -delete`, `reboot`, more package
managers), and the Overseer knows more ways to change its files (`tee`, `ln`, `chmod`, ...).
io_uring was left out: six threads of 8 MB `O_DIRECT` reads keep an NVMe drive busy, and it would need a new dependency
or hand-written ring code.

## For other programs on this PC
`http://127.0.0.1:4173/v1` answers like the usual chat API (`/v1/models`, `/v1/chat/completions`, also streamed): text only, no
tools, only from this PC. A whole answer waits behind your own chat. `GET /api/crew/live` is the crew's event stream.

## Limits
- Permanent abliteration (`bake.py`) and the old "dll" engine need `libduet_core.so`: `scripts/linux.sh cuda`, with nvcc
  from the CUDA toolkit (`/opt/cuda` on Arch). Live abliteration does not.
- `libcpumoe.so` and `duet-cpu` are built on the PC they run on; they are not in the repo.
- The CPU engine is x86-64 only.
- The network guard looks for a small model in `~/Models` and Duet's model folder (`DUET_GUARD_MODEL` overrides it); without one it
  works by its rules only.

## What has been checked
- On a Linux PC (2026-12-22): `check`, `setup`, `test`, `window`, `service`; all server suites; the CPU engine, quantization and
  GPU kernel tests; four replies side by side (`test/slots_test.py`); `libcuda`/NVRTC loading; a 35B GGUF loaded from an NTFS drive (ntfs3) and used in a chat; the native
  window opens (Wayland). Slim 35B: one agent 365 to 398 tokens a second, four together 522 to 536 on a quiet screen
  ([BENCHMARKS.md](BENCHMARKS.md)).
- Not yet on a Linux PC: `linux.sh cuda`, permanent abliteration, phone and outside access, friends, links, compute nodes,
  models larger than the card, AMD or Intel graphics (not supported by the GPU engine).
- On Windows: all server suites; `test/direct_io_test.py` (the Linux reader against a stand-in for the os calls that has
  O_DIRECT's rules); `test/linux-port.test.mjs` (the Linux server rules with the platform set to linux); the CPU
  engine's read, repair and cache tests; `linux.sh` run, service and check with stub programs.
- The Linux system calls in `drive.rs` and `sys.rs` can be type-checked without the Linux target:
  `RUSTFLAGS="--cfg duet_check_linux" cargo check`.
- Only written: the Linux file mapping in `core.cu`, `linux.sh cuda`.
