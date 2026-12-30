param(
  [switch]$CheckOnly,
  [string]$Providers,
  [switch]$InstallSkills,
  [switch]$ApproveCodexHook,
  [switch]$ApproveOrcaPlugin,
  [switch]$Dev,
  [switch]$SkipTests
)

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$argsList = @((Join-Path $scriptDir 'scripts\setup.mjs'))
if ($CheckOnly) { $argsList += '--check-only' }
if ($Providers) { $argsList += '--providers'; $argsList += $Providers }
if ($InstallSkills) { $argsList += '--install-skills' }
if ($ApproveCodexHook) { $argsList += '--approve-codex-hook' }
if ($ApproveOrcaPlugin) { $argsList += '--approve-orca-plugin' }
if ($Dev) { $argsList += '--dev' }
if ($SkipTests) { $argsList += '--skip-tests' }

& node @argsList
exit $LASTEXITCODE
