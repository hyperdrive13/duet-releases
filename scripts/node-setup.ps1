# Duet Matrix Grid - compute node setup (run once on the second PC, in PowerShell as administrator).
# Checks Python, installs what Duet Core needs, and lets the phone bridge / DMX port through the firewall
# on private networks only. Nothing is uploaded anywhere.
$ErrorActionPreference = 'Stop'
Write-Host "== Duet compute node setup" -ForegroundColor Cyan

# 1. Python 3.10+ (Duet Core runs in it)
$py = Get-Command python -ErrorAction SilentlyContinue
if (-not $py) { $py = Get-Command py -ErrorAction SilentlyContinue }
if (-not $py) {
  Write-Host "Python is not installed. Install Python 3.12 (64-bit) from python.org, tick 'Add python.exe to PATH', then run this again." -ForegroundColor Yellow
  exit 1
}
& $py.Source --version

# 2. Duet Core's packages (the abliteration lab's torch/transformers are not needed on a node)
& $py.Source -m pip install --upgrade numpy jinja2 regex
if ($LASTEXITCODE) { throw "pip install failed" }

# 3. Firewall: the LAN port (4174) and discovery (4175/udp), private networks only
netsh advfirewall firewall delete rule name="Duet Matrix node" | Out-Null
netsh advfirewall firewall add rule name="Duet Matrix node" dir=in action=allow protocol=TCP localport=4174 profile=private | Out-Null
netsh advfirewall firewall add rule name="Duet Matrix node discovery" dir=in action=allow protocol=UDP localport=4175 profile=private | Out-Null
Write-Host "Firewall: TCP 4174 and UDP 4175 open on private networks."

# 4. The GPU
$smi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($smi) { & $smi.Source --query-gpu=name,driver_version,memory.total --format=csv }
else { Write-Host "nvidia-smi not found: install the NVIDIA driver (GTX 10xx cards need the R580 driver branch)." -ForegroundColor Yellow }

Write-Host "`nDone. Now open Duet Matrix Grid on this PC: load a model, then Settings -> Phone bridge -> on." -ForegroundColor Green
Write-Host "On the main PC: Settings -> Phone bridge -> pair this node with its code, then Models -> Compute nodes."
