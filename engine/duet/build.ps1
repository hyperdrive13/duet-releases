# Builds Duet Core (duet_core.dll). Needs the CUDA toolkit and Visual Studio (Build Tools) with C++.
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw 'Visual Studio C++ build tools not found' }
$vcvars = Join-Path $vs 'VC\Auxiliary\Build\vcvars64.bat'
# Import the vcvars environment into this process.
cmd /c "`"$vcvars`" >nul 2>&1 && set" | ForEach-Object { if ($_ -match '^([^=]+)=(.*)$') { Set-Item -Path "env:$($Matches[1])" -Value $Matches[2] } }
# First CUDA folder with a working nvcc: CUDA_PATH, the standard install, then D:\CUDA (redist copy).
$cands = @($env:CUDA_PATH) + (Get-ChildItem 'C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA', 'D:\CUDA' -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | ForEach-Object FullName)
$cuda = $cands | Where-Object { $_ -and (Test-Path (Join-Path $_ 'bin\nvcc.exe')) } | Select-Object -First 1
if (-not $cuda) { throw 'CUDA nvcc not found' }
$env:CUDA_PATH = $cuda
$env:PATH = "$cuda\bin;$env:PATH"
$nvcc = Join-Path $cuda 'bin\nvcc.exe'
$arch = if ($args -contains '-fast') { @('-gencode', 'arch=compute_86,code=sm_86') } else {
  @('-gencode', 'arch=compute_75,code=sm_75', '-gencode', 'arch=compute_80,code=sm_80', '-gencode', 'arch=compute_86,code=sm_86',
    '-gencode', 'arch=compute_89,code=sm_89', '-gencode', 'arch=compute_120,code=sm_120', '-gencode', 'arch=compute_120,code=compute_120') }
Push-Location $here
try {
  & $nvcc -O3 -std=c++17 --default-stream per-thread -shared -o duet_core.dll core.cu @arch -Xcompiler '/MD /O2 /EHsc /openmp /arch:AVX2 /fp:fast' -lkernel32
  if ($LASTEXITCODE) { throw "nvcc failed ($LASTEXITCODE)" }
  Remove-Item duet_core.exp, duet_core.lib -ErrorAction SilentlyContinue
  Write-Output 'built duet_core.dll'
} finally { Pop-Location }
