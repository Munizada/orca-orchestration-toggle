param(
  [switch]$RemovePlugin,
  [switch]$PurgeState,
  [switch]$DryRun
)

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$argsList = @((Join-Path $scriptDir 'scripts\uninstall.mjs'))
if ($DryRun) { $argsList += '--dry-run' }
if ($PurgeState) { $argsList += '--purge-state' }

& node @argsList
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

if ($RemovePlugin -and -not $DryRun) {
  $orca = (Get-Command orca.exe -ErrorAction SilentlyContinue).Source
  if (-not $orca) {
    $fallback = Join-Path $env:LOCALAPPDATA 'Programs\Orca\resources\bin\orca.exe'
    if (Test-Path $fallback) { $orca = $fallback }
  }
  if ($orca) {
    & $orca plugin uninstall local.orchestration-toggle
  } else {
    Write-Host 'Orca CLI não encontrado; remova local.orchestration-toggle em Settings -> Plugins.'
  }
}
