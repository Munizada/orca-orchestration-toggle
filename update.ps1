param(
  [switch]$Check,
  [switch]$ApproveOrcaPlugin,
  [switch]$SkipTests
)

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$argsList = @((Join-Path $scriptDir 'scripts\update.mjs'))
if ($Check) { $argsList += '--check' }
if ($ApproveOrcaPlugin) { $argsList += '--approve-orca-plugin' }
if ($SkipTests) { $argsList += '--skip-tests' }

& node @argsList
exit $LASTEXITCODE
