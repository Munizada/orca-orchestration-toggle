param(
  [switch]$ApproveCodexHook,
  [switch]$ApproveOrcaPlugin,
  [switch]$Dev,
  [switch]$SkipTests
)

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$argsList = @((Join-Path $scriptDir 'scripts\setup.mjs'))
if ($ApproveCodexHook) { $argsList += '--approve-codex-hook' }
if ($ApproveOrcaPlugin) { $argsList += '--approve-orca-plugin' }
if ($Dev) { $argsList += '--dev' }
if ($SkipTests) { $argsList += '--skip-tests' }

& node @argsList
exit $LASTEXITCODE
