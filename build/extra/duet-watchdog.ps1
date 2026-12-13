param([string]$Job)
$j = Get-Content -LiteralPath $Job -Raw | ConvertFrom-Json
function Say($t) { Add-Content -LiteralPath $j.log -Value ((Get-Date -Format s) + "  " + $t) }
# Polling by id works even when Duet runs as Administrator and this watcher does not.
while (Get-Process -Id $j.procId -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 2 }
Start-Sleep -Seconds 3
if (Test-Path -LiteralPath $j.clean) { exit 0 }
# Being installed, updated or uninstalled (the installer leaves this marker next to the exe), or the app is gone:
# never start it again.
$appDir = Split-Path -Parent $j.exe
$stop = if ($appDir) { Join-Path $appDir 'uninstalling' } else { $null }
function Gone { ($stop -and (Test-Path -LiteralPath $stop)) -or -not (Get-Command -Name $j.exe -ErrorAction SilentlyContinue) }
if (Gone) { Say "Duet $($j.procId) ended while being installed or removed; not restarting"; exit 0 }
$running = Get-Process -Name $j.name -ErrorAction SilentlyContinue
if ($running) { Say "Duet $($j.procId) ended without a clean quit; another Duet is running, nothing to do"; exit 0 }
$now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
$hist = @()
# One restart time per line (Unix seconds).
if (Test-Path -LiteralPath $j.history) { $hist = @(Get-Content -LiteralPath $j.history | Where-Object { $_ -match '^[0-9]+$' } | ForEach-Object { [int64]$_ }) }
$hist = @($hist | Where-Object { $now - $_ -lt 600 })
if ($hist.Count -ge 3) { Say "Duet $($j.procId) ended without a clean quit; restarted 3 times in 10 minutes already, giving up"; exit 0 }
$hist += $now
Set-Content -LiteralPath $j.history -Value $hist
Say "Duet $($j.procId) ended without a clean quit; starting it again"
if (Gone) { exit 0 }
if ($j.args -and $j.args.Count) { Start-Process -FilePath $j.exe -ArgumentList $j.args } else { Start-Process -FilePath $j.exe }
