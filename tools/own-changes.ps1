# What the running copy has of its own: changes its agents proposed and the owner accepted (server/lab.js), and work done in
# it in place. The deploy mirrors over that folder, so it stops first and names them. Used by build-rust-app.ps1:
#   . tools\own-changes.ps1; Assert-NoOwnChanges $Out [-OverOwn]; ... robocopy ...; Save-Deploy $Out
function Find-Git {
  $g = (Get-Command git -ErrorAction SilentlyContinue).Source
  if (-not $g -and $env:DUET_GIT -ne 'none') { $g = "D:\DuetMatrixGrid\tools\Git\cmd\git.exe" }      # git is on the user's PATH only
  if ($g -and (Test-Path $g)) { return $g }
  throw 'git was not found, so nobody can say whether the running copy has changes of its own'
}
function Invoke-Git([string]$Dir, [string[]]$Words) {
  $lines = & $script:git -C $Dir -c user.name=duet-self -c user.email=duet-self@localhost -c core.safecrlf=false @Words
  if ($LASTEXITCODE) { throw "git $($Words[0]) failed in ${Dir}: nothing was replaced" }
  if ($lines) { $lines }
}
function Assert-NoOwnChanges([string]$Out, [switch]$OverOwn) {
  $app = "$Out\app"
  if (-not (Test-Path "$app\.git")) { return }
  $script:git = Find-Git
  $left = @(Invoke-Git $app 'status', '--porcelain')
  if ($OverOwn) { if ($left.Count) { Invoke-Git $app 'add', '-A' | Out-Null; Invoke-Git $app 'commit', '-q', '-m', 'before a deploy over it' | Out-Null }; return }      # still there in its history
  $base = if (Test-Path "$Out\deployed.txt") { (Get-Content "$Out\deployed.txt" -Raw).Trim() } else { "$(Invoke-Git $app 'log', '-1', '--format=%H', '--grep=^Duet-Deployed:')" }
  if ($base) { Invoke-Git $app 'cat-file', '-e', "$base^{commit}" | Out-Null }
  if ($base -and "$(Invoke-Git $app 'log', '-1', '--format=%B', $base)" -match 'Duet-Deployed:') {
    # an empty snapshot (a change that was taken out again) changes no file and is not listed
    $own = @(Invoke-Git $app 'log', '--oneline', "$base..HEAD", '--', '.') + $left
  } else {
    # deployed by the script before this one: its files were never committed, so only accepted changes can be told apart
    $range = if ($base) { "$base..HEAD" } else { 'HEAD' }
    $own = @(Invoke-Git $app 'log', '--format=%h %s', '--grep=^Duet-Accepted:', $range) + @(Invoke-Git $app 'log', '--format=%h %s', '--grep=(lp_[0-9a-f]*)$', $range | Where-Object { $_ -notmatch '^\w+ self-evolve: before ' }) | Select-Object -Unique
    $own = @($own)
    if (-not $own.Count -and $left.Count) { Invoke-Git $app 'add', '-A' | Out-Null; Invoke-Git $app 'commit', '-q', '-m', 'as it was before the next deploy' | Out-Null; Write-Warning "$($left.Count) files of the running copy differ from its last commit (the last deploy, or work done in place); they are kept in its history" }
  }
  if ($own.Count) { throw "the running Duet has changes of its own, bring them into this folder first (or -OverOwn):`n$($own -join "`n")" }
}
# After the mirror: what was deployed is a commit, so the next deploy can tell work done in place from it.
function Save-Deploy([string]$Out) {
  if (-not (Test-Path "$Out\app\.git")) { return }
  $script:git = Find-Git
  Invoke-Git "$Out\app" 'add', '-A' | Out-Null
  Invoke-Git "$Out\app" 'commit', '-q', '--allow-empty', '-m', 'deployed', '-m', "Duet-Deployed: $(Get-Date -Format s)" | Out-Null
  Invoke-Git "$Out\app" 'rev-parse', 'HEAD' | Out-File "$Out\deployed.txt" -Encoding ascii
}