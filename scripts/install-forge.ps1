# Duet Matrix — install the real Forge engine (Python + CUDA torch)
$ErrorActionPreference = 'Stop'
$py = if ($env:DUET_PYTHON) { $env:DUET_PYTHON } else { 'python' }
Write-Host "Python: $py"
& $py -c "import sys; print(sys.version)"
& $py -m pip install --upgrade pip
Write-Host "Installing PyTorch (CUDA 12.4 build for RTX 30/40)..."
& $py -m pip install torch --index-url https://download.pytorch.org/whl/cu124
Write-Host "Installing transformers + helpers..."
& $py -m pip install -r (Join-Path $PSScriptRoot '..\abliterate\requirements.txt')
Write-Host ""
& $py -c "import torch, transformers; print('OK torch', torch.__version__, 'cuda', torch.cuda.is_available(), torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'CPU')"
Write-Host "Forge is ready. Restart Duet Matrix; the first boot will use real weights."
