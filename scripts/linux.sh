#!/usr/bin/env bash
# Duet Matrix Grid on Linux: build and run (docs/LINUX.md).
#   scripts/linux.sh check      what this PC has and what is missing; changes nothing
#   scripts/linux.sh setup      Python venv for the GPU engine, Node packages, then build
#   scripts/linux.sh build      CPU engine (Rust) and CPU expert tier (C)
#   scripts/linux.sh app        Duet's own window (shell-rs, WebKitGTK), built when it is not there; starts the server itself
#   scripts/linux.sh window     the native window (ui-rs)
#   scripts/linux.sh cuda       libduet_core.so with nvcc: only for permanent abliteration (bake.py)
#   scripts/linux.sh run        the server, restarted when it asks for it; open http://127.0.0.1:4173
#   scripts/linux.sh service    install and start the systemd user service
#   scripts/linux.sh test       the tests that need no model and no GPU
# Data: DUET_DATA, else $XDG_DATA_HOME/duet-matrix/data (~/.local/share/duet-matrix/data), else an older data/ in this folder. JOBS=4 limits builds.
# No sudo anywhere. Only `setup` and a first `build` download anything (pip, npm and cargo packages).
set -eu
APP=$(cd "$(dirname "$0")/.." && pwd)
cd "$APP"
JOBS=${JOBS:-4}
say() { printf '%s\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }
die() { say "!! $*" >&2; exit 1; }

# An absolute XDG value, else its default under $HOME (the spec: a relative value is ignored)
xdg() { case "${1:-}" in /*) printf '%s/duet-matrix' "$1" ;; *) printf '%s/duet-matrix' "$HOME/$2" ;; esac; }

environment() {
  if [ -z "${DUET_DATA:-}" ]; then
    # the user's folder first: a test or tool can leave a data folder in the program folder, and the window then opened without the memories
    DUET_DATA="$(xdg "${XDG_DATA_HOME:-}" .local/share)/data"
    if [ ! -f "$DUET_DATA/memory.db" ] && [ -f "$APP/data/memory.db" ]; then DUET_DATA="$APP/data"; fi
  fi
  # the engine's compiled kernels and learned profiles stay out of the program folder
  DUET_CACHE_DIR=${DUET_CACHE_DIR:-$(xdg "${XDG_CACHE_HOME:-}" .cache)/kernels}
  DUET_PROFILE_DIR=${DUET_PROFILE_DIR:-$DUET_DATA/profiles}
  if [ -z "${DUET_PYTHON:-}" ] && [ -x "$APP/.venv/bin/python" ]; then DUET_PYTHON="$APP/.venv/bin/python"; fi
  export DUET_DATA DUET_CACHE_DIR DUET_PROFILE_DIR
  if [ -n "${DUET_PYTHON:-}" ]; then export DUET_PYTHON; fi
  mkdir -p "$DUET_DATA" "$DUET_CACHE_DIR" "$DUET_PROFILE_DIR"
}

# node:sqlite needs no flag from 22.13 on
node_ok() { have node && node -e 'require("node:sqlite")' >/dev/null 2>&1; }

# Node under a name of its own. Some systems (ananicy on CachyOS) put every program called "node" in the idle class, where a
# reply waits for whatever else runs, and do so again each time it starts something. A copy, renewed when Node changes.
server_node() {
  from=$(readlink -f "$(command -v node)"); to="$(dirname "$DUET_CACHE_DIR")/duet-server"
  # not by file time alone: a package manager keeps the build time of what it installs, so a newer Node can look older
  if [ ! -x "$to" ] || [ "$from" -nt "$to" ] || [ "$("$to" --version 2>/dev/null)" != "$("$from" --version 2>/dev/null)" ]; then
    { cp "$from" "$to.$$" && "$to.$$" -e 0 && mv -f "$to.$$" "$to"; } >/dev/null 2>&1 || rm -f "$to.$$"
  fi
  if [ -x "$to" ] && [ "$("$to" --version 2>/dev/null)" = "$(node --version)" ]; then printf '%s' "$to"; else printf '%s' "$from"; fi
}

check() {
  bad=0
  need() { if "$@" >/dev/null 2>&1; then say "ok   $label"; else say "MISS $label: $hint"; bad=1; fi; }
  label="Node.js 22.13+"; hint="nodejs.org, or your distribution"; need node_ok
  label="Python 3.10+"; hint="python3 and python3-venv"; need python3 -c 'import sys; assert sys.version_info >= (3, 10)'
  label="C compiler"; hint="gcc (build-essential)"; need have cc
  label="Rust"; hint="rustup.rs (the CPU engine and the native window)"; need have cargo
  label="AVX2, FMA, F16C"; hint="the CPU engine needs them"; need sh -c 'grep -qw avx2 /proc/cpuinfo && grep -qw fma /proc/cpuinfo && grep -qw f16c /proc/cpuinfo'
  label="NVIDIA driver"; hint="needed for the GPU engine"; need nvidia-smi -L
  label="CPU engine built"; hint="scripts/linux.sh build"; need test -x engine/duet/duet-cpu
  label="CPU expert tier built"; hint="scripts/linux.sh build"; need test -f engine/duet/libcpumoe.so
  py=${DUET_PYTHON:-$APP/.venv/bin/python}; [ -x "$py" ] || py=python3
  label="Python packages"; hint="scripts/linux.sh setup"; need "$py" -c 'import numpy, jinja2, regex'
  say "     memlock limit: $(ulimit -l) KB · data: $DUET_DATA"
  return $bad
}

build() {
  have cc || die "a C compiler is needed: gcc (build-essential)"
  have cargo || die "Rust is needed: https://rustup.rs"
  # new files are renamed into place: a running engine keeps the old one
  cc -O3 -shared -fPIC -s engine/duet/cpumoe.c -o engine/duet/libcpumoe.so.new -lpthread -lm
  mv -f engine/duet/libcpumoe.so.new engine/duet/libcpumoe.so
  say "built engine/duet/libcpumoe.so"
  (cd engine/duet-rs && nice -n 10 cargo build --release --locked -j "$JOBS")
  cp engine/duet-rs/target/release/duet-cpu engine/duet/duet-cpu.new
  mv -f engine/duet/duet-cpu.new engine/duet/duet-cpu
  say "built engine/duet/duet-cpu"
}

window() {
  have cargo || die "Rust is needed: https://rustup.rs"
  (cd ui-rs && nice -n 10 cargo build --release --locked -j "$JOBS")
  say "built ui-rs/target/release/duet-native · start it with:"
  say "  DUET_APP_DIR=\"$APP\" \"$APP/ui-rs/target/release/duet-native\""
}

shell() {
  have cargo || die "Rust is needed: https://rustup.rs"
  pkg-config --exists webkit2gtk-4.1 gtk+-3.0 || die "WebKitGTK is needed: webkit2gtk-4.1 and gtk3 (Debian/Ubuntu: libwebkit2gtk-4.1-dev libgtk-3-dev)"
  (cd shell-rs && nice -n 10 cargo build --release --locked -j "$JOBS")
  say "built shell-rs/target/release/duet-shell"
}

# The window starts the server and proves to it who the owner is. Two servers must not share one data folder, so the
# service rests while the window is open.
app() {
  node_ok || die "Node.js 22.13+ is needed"
  exe="$APP/shell-rs/target/release/duet-shell"
  [ -x "$exe" ] || shell
  rested=0
  if have systemctl && systemctl --user is-active --quiet duet-matrix.service; then systemctl --user stop duet-matrix.service; rested=1; fi
  # the service comes back however this ends: a closed terminal or Ctrl-C ends this script as well
  give_back() { if [ "$rested" = 1 ]; then rested=0; systemctl --user start duet-matrix.service || true; fi; }
  trap give_back EXIT
  DUET_APP_DIR="$APP" DUET_NODE="$(server_node)" "$exe" &
  child=$!
  trap 'kill -TERM "$child" 2>/dev/null || true' INT TERM HUP
  code=0
  while :; do
    wait "$child" && code=0 || code=$?      # a signal ends the wait early: pass it on, then wait for the window to finish
    kill -0 "$child" 2>/dev/null || break
  done
  give_back
  return "$code"
}

cuda() {
  nvcc=${CUDA_HOME:-/usr/local/cuda}/bin/nvcc
  [ -x "$nvcc" ] || nvcc=/opt/cuda/bin/nvcc
  [ -x "$nvcc" ] || nvcc=$(command -v nvcc) || die "nvcc not found: install the CUDA toolkit or set CUDA_HOME"
  # shellcheck disable=SC2086
  (cd engine/duet && "$nvcc" -O3 -std=c++17 --default-stream per-thread -shared -o libduet_core.so core.cu \
    ${DUET_CUDA_ARCH:--arch=native} -Xcompiler "-fPIC -O2 -fopenmp -mavx2 -mfma -mf16c -ffast-math -fvisibility=hidden" -lgomp)
  say "built engine/duet/libduet_core.so"
}

setup() {
  node_ok || die "Node.js 22.13+ is needed (the server uses its built-in SQLite)"
  [ -x .venv/bin/python ] || python3 -m venv .venv
  .venv/bin/python -m pip install --quiet numpy jinja2 regex
  # NVRTC compiles the GPU kernels; skipped when the CUDA toolkit already brings it
  if ! ls /usr/local/cuda*/lib64/libnvrtc.so* /opt/cuda/lib64/libnvrtc.so* >/dev/null 2>&1 && [ -z "${DUET_NVRTC:-}" ]; then
    .venv/bin/python -m pip install --quiet nvidia-cuda-nvrtc-cu12
  fi
  npm ci --omit=dev --no-audit --no-fund
  build
}

run() {
  node_ok || die "Node.js 22.13+ is needed"
  PORT=${PORT:-4173}; export PORT
  say "Duet Matrix Grid · http://127.0.0.1:$PORT · data: $DUET_DATA"
  exe=$(server_node)
  # under systemd the service manager restarts it (exit code 75 = "restart me", self_restart)
  if [ "${DUET_SERVICE:-0}" = 1 ]; then exec "$exe" server/index.js; fi
  while :; do
    code=0
    "$exe" server/index.js || code=$?
    [ "$code" -eq 75 ] || exit "$code"
    sleep 1
  done
}

service() {
  have systemctl || die "systemd is not here; use: scripts/linux.sh run"
  case "$APP$DUET_DATA" in *[\"\\%]*|*"
"*) die "the folder names must not contain quotes, backslashes, percent signs or line breaks" ;; esac
  dir="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  mkdir -p "$dir"
  esc() { printf '%s' "$1" | sed 's/[&|]/\\&/g'; }
  sed -e "s|@APP@|$(esc "$APP")|g" -e "s|@DATA@|$(esc "$DUET_DATA")|g" -e "s|@PORT@|${PORT:-4173}|g" \
      -e "s|@PATH@|$(esc "$(dirname "$(command -v node)")")|g" scripts/duet-matrix.service.in > "$dir/duet-matrix.service"
  systemctl --user daemon-reload
  systemctl --user enable --now duet-matrix.service
  say "installed $dir/duet-matrix.service"
  say "logs: journalctl --user -u duet-matrix -f · stop: systemctl --user stop duet-matrix"
  say "to keep it running after you log out: loginctl enable-linger"
}

tests() {
  py=${DUET_PYTHON:-python3}
  (cd engine/duet-rs && nice -n 10 cargo test --release --locked -j "$JOBS")
  "$py" test/direct_io_test.py
  node test/linux-port.test.mjs
}

environment
case "${1:-run}" in
  check|setup|build|window|shell|app|cuda|run|service) "$1" ;;
  test) tests ;;
  *) sed -n '2,13p' "$0"; exit 2 ;;
esac
