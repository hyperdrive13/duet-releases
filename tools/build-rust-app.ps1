# Builds Duet Matrix Grid without Electron: the Rust shell (shell-rs), the Rust CPU engine (engine/duet-rs), and an
# app folder that runs on Node + the system WebView2.
#   powershell -File tools\build-rust-app.ps1 [-Out D:\DuetMatrixGrid\rust-app]
param([string]$Out = "D:\DuetMatrixGrid\rust-app", [switch]$OverOwn)
$ErrorActionPreference = 'Stop'
$App = Split-Path -Parent $PSScriptRoot
$env:PATH = "$env:USERPROFILE\.cargo\bin;D:\DuetMatrixGrid\tools\mingw64\bin;$env:PATH"   # dlltool for windows-rs on the GNU toolchain

# Changes its agents proposed and the owner accepted live only in the running copy (server/lab.js): never mirrored away.
. "$PSScriptRoot\own-changes.ps1"
Assert-NoOwnChanges $Out -OverOwn:$OverOwn

foreach ($crate in 'engine\duet-rs', 'shell-rs') {
  Push-Location (Join-Path $App $crate)
  $ErrorActionPreference = 'Continue'
  cmd /c "cargo build --release 2>&1" | Select-String -Pattern '^error|Finished'
  $ErrorActionPreference = 'Stop'
  if ($LASTEXITCODE) { Pop-Location; throw "cargo build failed in $crate" }
  Pop-Location
}
$built = "$App\engine\duet-rs\target\release\duet-cpu.exe"; $dst = "$App\engine\duet\duet-cpu.exe"
if (-not (Test-Path $dst) -or (Get-FileHash $built).Hash -ne (Get-FileHash $dst).Hash) { try { Copy-Item $built $dst -Force } catch { Write-Warning "duet-cpu.exe is in use; kept the old copy" } }

New-Item -ItemType Directory -Force "$Out\node", "$Out\app" | Out-Null
Copy-Item "$App\shell-rs\target\release\duet-shell.exe" "$Out\Duet Matrix Grid.exe" -Force
$loader = Get-ChildItem "$env:USERPROFILE\.cargo\registry\src" -Recurse -Filter WebView2Loader.dll | Where-Object { $_.FullName -match '\\x64\\' } | Select-Object -First 1
Copy-Item $loader.FullName "$Out\WebView2Loader.dll" -Force
$node = if ($env:DUET_NODE) { $env:DUET_NODE } else { (Get-Command node).Source }
Copy-Item $node "$Out\node\node.exe" -Force
$skip = @('.git', 'cache', 'profiles', 'data', 'electron', 'shell-rs\target', 'engine\duet-rs\target') | ForEach-Object { Join-Path $App $_ }   # exact paths: node_modules has a folder named data too. test goes along: the lab runs it
Assert-NoOwnChanges $Out -OverOwn:$OverOwn      # again: the build took minutes, a change may have been accepted meanwhile
robocopy $App "$Out\app" /MIR /XD @skip __pycache__ /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE)" }
Save-Deploy $Out
$mb = [math]::Round(((Get-ChildItem $Out -Recurse -File | Measure-Object Length -Sum).Sum) / 1MB)
"built $Out ($mb MB)"
