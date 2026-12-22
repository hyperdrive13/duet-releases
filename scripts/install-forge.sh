#!/usr/bin/env bash
# Duet Matrix — install the real Forge engine (Python + CUDA torch)
set -e
PY="${DUET_PYTHON:-python3}"
echo "Python: $PY"
"$PY" -c "import sys; print(sys.version)"
"$PY" -m pip install --upgrade pip
echo "Installing PyTorch (CUDA 12.4 build for RTX 30/40)..."
"$PY" -m pip install torch --index-url https://download.pytorch.org/whl/cu124
echo "Installing transformers + helpers..."
"$PY" -m pip install -r "$(dirname "$0")/../abliterate/requirements.txt"
"$PY" -c "import torch, transformers; print('OK torch', torch.__version__, 'cuda', torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'CPU')"
echo "Forge is ready. Restart Duet Matrix; the first boot will use real weights."
