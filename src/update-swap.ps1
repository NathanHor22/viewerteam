# Swaps in a new version once the running app has quit, starts it, and puts the
# old version back if the new one doesn't report in. Runs detached from the app.
param(
  [Parameter(Mandatory)] [string]$AppDir,
  [Parameter(Mandatory)] [string]$Stage,
  [Parameter(Mandatory)] [string]$Exe,
  [Parameter(Mandatory)] [string]$Marker,
  [Parameter(Mandatory)] [int]$AppPid,
  [Parameter(Mandatory)] [string]$Log,
  [string]$ExtraArgs = '--hidden',
  [int]$WaitSeconds = 60
)
$ErrorActionPreference = 'Continue'
function say($t) { "$(Get-Date -Format s) $t" | Add-Content -LiteralPath $Log }
$backup = "$AppDir.previous"
$exePath = Join-Path $AppDir $Exe

say "waiting for the app to quit"
for ($i = 0; $i -lt 120 -and (Get-Process -Id $AppPid -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Milliseconds 250 }
# Other processes of the app (GPU, renderers) hold files open for a moment longer.
for ($i = 0; $i -lt 40 -and (Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exePath }); $i++) { Start-Sleep -Milliseconds 250 }
Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exePath } | Stop-Process -Force -ErrorAction SilentlyContinue

say "backing up the current version"
robocopy $AppDir $backup /MIR /IS /IT /NFL /NDL /NJH /NJS /NP /R:3 /W:1 | Out-Null
if ($LASTEXITCODE -ge 8) { say "backup failed ($LASTEXITCODE), starting the current version"; Start-Process $exePath -ArgumentList $ExtraArgs; exit 1 }

function ok-start($why) {
  Remove-Item -LiteralPath $Marker -Force -ErrorAction SilentlyContinue
  Start-Process $exePath -ArgumentList "$ExtraArgs --update-marker=`"$Marker`""
  for ($i = 0; $i -lt $WaitSeconds * 2; $i++) { Start-Sleep -Milliseconds 500; if (Test-Path -LiteralPath $Marker) { return $true } }
  return $false
}

say "installing the new version"
robocopy $Stage $AppDir /MIR /IS /IT /NFL /NDL /NJH /NJS /NP /R:5 /W:1 | Out-Null
if ($LASTEXITCODE -lt 8 -and (ok-start)) {
  say "updated"
  Remove-Item -LiteralPath $Stage -Recurse -Force -ErrorAction SilentlyContinue
  exit 0
}

say "the new version did not start, putting the old one back"
Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exePath } | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Milliseconds 800
robocopy $backup $AppDir /MIR /IS /IT /NFL /NDL /NJH /NJS /NP /R:5 /W:1 | Out-Null
Remove-Item -LiteralPath $Marker -Force -ErrorAction SilentlyContinue
Start-Process $exePath -ArgumentList $ExtraArgs
say "rolled back"
exit 2
