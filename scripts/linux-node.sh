#!/usr/bin/env bash
# Duet Matrix Grid - headless compute node on Linux (Ubuntu/Debian; NVIDIA driver installed).
# Run from the unpacked duet-linux-node folder:   bash scripts/linux-node.sh
# It installs what Duet Core needs, opens the LAN ports, tunes the network cards for 10/25 GbE, and starts the node.
# Nothing is uploaded anywhere. Ctrl+C stops the node.
set -e
cd "$(dirname "$0")/.."
echo "== Duet compute node (Linux)"

command -v nvidia-smi >/dev/null && nvidia-smi --query-gpu=name,driver_version,memory.total --format=csv || echo "!! nvidia-smi not found: install the NVIDIA driver first"
command -v node >/dev/null || { echo "!! Node.js 22.13+ is needed: sudo apt install nodejs (or from nodejs.org)"; exit 1; }
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [ "$NODE_MAJOR" -lt 22 ]; then echo "!! Node.js $(node -v) is too old (Debian 12 ships 18): install Node 22.13+ from nodejs.org or NodeSource"; exit 1; fi
command -v python3 >/dev/null || { echo "!! python3 is needed: sudo apt install python3 python3-venv"; exit 1; }

# Python for Duet Core: a private venv in the folder
if [ ! -x .venv/bin/python ]; then python3 -m venv .venv; fi
.venv/bin/python -m pip install --upgrade pip >/dev/null
.venv/bin/python -m pip install numpy jinja2 regex nvidia-cuda-nvrtc-cu12
export DUET_PYTHON="$PWD/.venv/bin/python"

# CPU expert tier: experts that do not fit in VRAM run on every core from RAM (built here once with gcc)
if command -v gcc >/dev/null; then
  if [ ! -f engine/duet/libcpumoe.so ] || [ engine/duet/cpumoe.c -nt engine/duet/libcpumoe.so ]; then
    gcc -O3 -shared -fPIC -s engine/duet/cpumoe.c -o engine/duet/libcpumoe.so -lpthread -lm && echo "   CPU expert tier built ($(nproc) threads)"
  fi
else
  echo "!! gcc not found: big models will not use the CPU expert tier. Install it: sudo apt install build-essential"
fi
echo "   RAM: $(free -g | awk '/^Mem:/{print $2" GB total, "$7" GB available"}') · disks: $(df -h --output=avail . | tail -1 | tr -d ' ') free here"
# Big models: let the node lock the model in RAM for the GPU and CPU expert tier (memlock limit)
ulimit -l unlimited 2>/dev/null || echo "   note: memlock is limited (ulimit -l); pinned experts may fall back to slower paths"

# Firewall: DMX/1 (4174/tcp) and discovery (4175/udp) on the local network only
if command -v ufw >/dev/null && sudo -n true 2>/dev/null; then
  sudo ufw allow from 10.0.0.0/8 to any port 4174 proto tcp >/dev/null || true
  sudo ufw allow from 192.168.0.0/16 to any port 4174 proto tcp >/dev/null || true
  sudo ufw allow from 10.0.0.0/8 to any port 4175 proto udp >/dev/null || true
  sudo ufw allow from 192.168.0.0/16 to any port 4175 proto udp >/dev/null || true
fi

# Network cards (ConnectX-4 Lx and other 10/25 GbE): jumbo frames and the largest ring buffers.
# Jumbo frames must match on BOTH ends of a link (and the switch). Set DUET_JUMBO=0 to skip.
if [ "${DUET_JUMBO:-1}" = "1" ] && sudo -n true 2>/dev/null; then
  for dev in /sys/class/net/*; do
    n=$(basename "$dev"); [ "$n" = "lo" ] && continue
    speed=$(cat "$dev/speed" 2>/dev/null || echo 0)
    if [ "${speed:-0}" -ge 10000 ]; then
      echo "   $n: ${speed} Mbit/s -> MTU 9000, max ring buffers"
      sudo ip link set dev "$n" mtu 9000 || true
      command -v ethtool >/dev/null && sudo ethtool -G "$n" rx 8192 tx 8192 2>/dev/null || true
    fi
  done
fi
# CPU governor: performance
if sudo -n true 2>/dev/null; then for g in /sys/devices/system/cpu/cpu*/cpufreq/scaling_governor; do echo performance | sudo tee "$g" >/dev/null 2>&1 || true; done; fi

mkdir -p data
export DUET_DATA="$PWD/data" DUET_NODE=1 PORT="${PORT:-4173}"
echo "== starting the node (the pairing code prints below)"
exec node server/index.js
