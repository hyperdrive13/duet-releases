#!/usr/bin/env bash
# Both downloads from one commit, on Linux: tools/package.sh <version> [out folder]
#   Duet-Matrix-Grid-<version>-Windows-x64.zip   unzip and start: Node.js and Python with NumPy are in it
#   Duet-Matrix-Grid-<version>-Linux-x64.tar.gz  source; scripts/linux.sh setup builds it on the PC
# Tools go to ~/.cache/duet-build (about 3 GB), nothing is installed on the system. Every download is checked by its SHA-256.
set -euo pipefail
V=${1:?version, for example 0.10.1-beta.2}; APP=$(cd "$(dirname "$0")/.." && pwd); OUT=$(realpath -m "${2:-$APP/../duet-release-$V}")
B=${DUET_BUILD_CACHE:-$HOME/.cache/duet-build}; REV=${DUET_PACKAGE_REV:-HEAD}
[[ $V =~ ^[0-9A-Za-z.-]+$ ]] || { echo "version: letters, digits, dots and dashes" >&2; exit 1; }
[ -z "$(git -C "$APP" status --porcelain)" ] || { echo "commit first: the packages are made from $REV, not from open changes" >&2; exit 1; }
mkdir -p "$B/dl" "$OUT"; W=$(mktemp -d "$B/work.XXXX"); trap 'rm -rf "$W"' EXIT

get() {   # url sha256
  f="$B/dl/$(basename "$1")"
  [ -f "$f" ] && echo "$2  $f" | sha256sum -c --quiet 2>/dev/null || { curl -sSfL -o "$f.part" "$1"; echo "$2  $f.part" | sha256sum -c --quiet; mv "$f.part" "$f"; }
}
NODE=26.14.0; PY=3.13.17; LLVM=20261215
MINGW=llvm-mingw-$LLVM-ucrt-ubuntu-22.04-x86_64.tar.xz
get https://nodejs.org/dist/v$NODE/win-x64/node.exe 14c768f33959dd5678c37be4d8c31784f6821dedd3b7fe49831858d6d1345623 & a=$!
get https://www.python.org/ftp/python/$PY/python-$PY-embed-amd64.zip 9e35319bffedab8b36ad44d8f377cb4f1733bcec257a0b6d04d94f01486ddb38 & b=$!
get https://github.com/mstorsjo/llvm-mingw/releases/download/$LLVM/$MINGW 7f4e94c4c3a22644d55d161c15c3c0cb4aae2373a83af87e460bb8c0af7058be & c=$!
wait $a; wait $b; wait $c
[ -x "$B/mingw/bin/x86_64-w64-mingw32-clang" ] || { mkdir -p "$B/mingw"; tar xJf "$B/dl/$MINGW" -C "$B/mingw" --strip-components=1; }
export RUSTUP_HOME="$B/rustup" CARGO_HOME="$B/cargo"; T=x86_64-pc-windows-gnullvm
[ -x "$B/cargo/bin/cargo" ] || { curl -sSfL https://static.rust-lang.org/rustup/dist/x86_64-unknown-linux-gnu/rustup-init -o "$B/dl/rustup-init"; chmod +x "$B/dl/rustup-init"; "$B/dl/rustup-init" -y -q --no-modify-path --profile minimal -t $T; }

git -C "$APP" archive "$REV" | { mkdir -p "$W/src"; tar x -C "$W/src"; }
N=Duet-Matrix-Grid-$V

echo "== Windows programs"
export PATH="$B/cargo/bin:$B/mingw/bin:$PATH" CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_LINKER=x86_64-w64-mingw32-clang
export RUSTFLAGS="-C target-feature=+crt-static --remap-path-prefix=$B=/build --remap-path-prefix=$W=/src" CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-$(( ($(nproc) + 3) / 4 ))}"
build() { (cd "$W/src/$1" && CARGO_TARGET_DIR="$B/target-$(basename "$1")" nice -n 10 cargo build --quiet --release --locked --target $T); }
build engine/duet-rs & a=$!; build shell-rs & b=$!; wait $a; wait $b

echo "== Windows package"
D="$W/win/Duet Matrix Grid"; mkdir -p "$D/node" "$D/python/Lib/site-packages"
cp -r "$W/src" "$D/app"; rm -f "$D/app/.gitignore" "$D/app/.gitattributes"
cp "$B/target-duet-rs/$T/release/duet-cpu.exe" "$D/app/engine/duet/duet-cpu.exe"
cp "$B/target-shell-rs/$T/release/duet-shell.exe" "$D/Duet Matrix Grid.exe"
WV=$(tr -d '\r' < "$W/src/shell-rs/Cargo.lock" | sed -n '/^name = "webview2-com-sys"/{n;s/version = "\(.*\)"/\1/p}')
cp "$B"/cargo/registry/src/*/webview2-com-sys-"$WV"/x64/WebView2Loader.dll "$D/"
cp "$B/dl/node.exe" "$D/node/node.exe"
(cd "$D/app" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent)
python3 -Im zipfile -e "$B/dl/python-$PY-embed-amd64.zip" "$D/python"
rm "$D/python/python313._pth"          # with it Python looks for nothing next to a script, and the engine is several files
cat > "$W/req.txt" <<'R'
jinja2==3.1.6 --hash=sha256:85ece4451f492d0c13c5dd7c13a64681a86afae63a5f347908daf103ce6d2f67
markupsafe==3.0.4 --hash=sha256:1f1f9477e174582b0a1b583d60b66e1f2cf5d3fe12cee985e4aedf44766600e5
numpy==2.5.5 --hash=sha256:e0608d1585557b68dcb6a70a41654f7536567960afad79d91752d2863b242b68
pip==26.3.1 --hash=sha256:5a08f47025d7d2502ca1434017098ba9ad26ab253cbfde8065aa4accc0d22afb
regex==2026.12.19 --hash=sha256:a095104e378b81f57765b4400b08c5e8ffcba2399079789b3e0288d8d9b7c226
R
python3 -m venv "$W/v"; "$W/v/bin/python" -m pip install -q --disable-pip-version-check --require-hashes --no-deps --only-binary=:all: --platform win_amd64 --python-version 3.13 --implementation cp --target "$D/python/Lib/site-packages" -r "$W/req.txt"
rm -rf "$D/python/Lib/site-packages/bin" "$D/python/Lib/site-packages/numpy/"{tests,*/tests}; find "$D/python" -name __pycache__ -prune -exec rm -rf {} +
sed "s/@V@/$V/g" "$W/src/scripts/windows-readme.txt" | sed 's/$/\r/' > "$D/READ ME FIRST.txt"
(cd "$W/win" && python3 -I - "$OUT/$N-Windows-x64.zip" <<'P'
import os, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for d, ds, fs in os.walk('.'):
        ds.sort()
        for f in sorted(fs):
            p = os.path.join(d, f)[2:]; i = zipfile.ZipInfo(p, (2026, 1, 1, 0, 0, 0)); i.compress_type = zipfile.ZIP_DEFLATED; i.external_attr = 0o644 << 16
            z.writestr(i, open(p, 'rb').read(), compresslevel=9)
P
)

echo "== Linux package"
L="$W/$N-Linux-x64"; cp -r "$W/src" "$L"; find "$L" \( -name '*.dll' -o -name '*.ps1' \) -delete; rm -rf "$L/START-WINDOWS.bat" "$L/docs/images" "$L/scripts/windows-readme.txt"
for f in start.sh scripts/linux.sh; do [ -x "$L/$f" ] || { echo "$f may not be run: git update-index --chmod=+x" >&2; exit 1; }; done
tar -C "$W" --sort=name --owner=0 --group=0 --numeric-owner --mtime=2026-01-01 -cf - "$N-Linux-x64" | gzip -9n > "$OUT/$N-Linux-x64.tar.gz"

if grep -rIlE "(ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{30}|sk-ant-api[0-9]{2}-[A-Za-z0-9_-]{20}|hf_[A-Za-z0-9]{30}|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY)" "$W/src" --exclude=package.sh --exclude=sandbox-gate.test.mjs; then echo "a file above looks like it holds a key: not finished" >&2; rm -f "$OUT/$N"-*; exit 1; fi
if grep -rlF "$HOME" "$W/win" "$L"; then echo "a file above holds this PC's own path: not finished" >&2; rm -f "$OUT/$N"-*; exit 1; fi
(cd "$OUT" && sha256sum "$N-Windows-x64.zip" "$N-Linux-x64.tar.gz" | tee SHA256SUMS.txt; du -h "$N"-* )
