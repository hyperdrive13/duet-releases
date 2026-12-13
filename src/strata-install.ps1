# Duet: installs Strata's Terminal with Strata's own installer (run in the Terminal panel's Strata tab, so you can watch it).
#   1. downloads install.ps1 from Strata's latest GitHub release (or $env:DUET_STRATA_RELEASE)
#   2. checks it against the release's SHA256SUMS.txt when the release lists it
#   3. runs it: Strata's installer checks its own download (SHA-256 and the release's signed feed) and needs no administrator rights
# Nothing else is changed. The engine and the model come later, when Duet sets up a model (strata launch).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
$base = if ($env:DUET_STRATA_RELEASE) { $env:DUET_STRATA_RELEASE.TrimEnd('/') } else { 'https://github.com/Niko1221/Strata/releases/latest/download' }
$work = Join-Path ([IO.Path]::GetTempPath()) ('duet-strata-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $work | Out-Null
try {
    Write-Host "Duet: getting Strata's installer from $base"
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 120 -Uri "$base/install.ps1" -OutFile (Join-Path $work 'install.ps1')
    $sums = Join-Path $work 'SHA256SUMS.txt'
    $listed = $false
    try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -Uri "$base/SHA256SUMS.txt" -OutFile $sums; $listed = $true } catch { }
    if ($listed) {
        $line = Get-Content $sums | Where-Object { $_ -match '^\s*[0-9a-fA-F]{64}\s+\*?install\.ps1\s*$' } | Select-Object -First 1
        if ($line) {
            $want = (-split $line)[0].ToLower()
            $got = (Get-FileHash -Algorithm SHA256 (Join-Path $work 'install.ps1')).Hash.ToLower()
            if ($want -ne $got) { throw "install.ps1 does not match the release's SHA256SUMS.txt (got $got, wanted $want). Nothing was installed." }
            Write-Host '  Installer checksum ok.'
        }
    }
    if ($env:DUET_STRATA_RELEASE) { $env:STRATA_FEED = $base }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $work 'install.ps1')
    $code = $LASTEXITCODE
    if ($code -ne 0) { throw "Strata's installer stopped (exit code $code). Its reason is printed above." }
    Write-Host ''
    Write-Host 'Duet: Strata is installed. Back in Duet, pick a model to download in Models -> Local models.'
    exit 0
}
catch {
    [Console]::Error.WriteLine("Duet: $($_.Exception.Message)")
    exit 1
}
finally { Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $work }
