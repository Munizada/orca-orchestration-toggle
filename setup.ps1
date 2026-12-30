param(
  [switch]$CheckOnly,
  [string]$Providers,
  [switch]$InstallSkills,
  [switch]$ApproveCodexHook,
  [switch]$ApproveOrcaPlugin,
  [string]$BindRemote,
  [string]$RemoteHostKey,
  [string]$RemoteLabel,
  [string]$RemoteWorktree,
  [string]$UnbindRemote,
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
if ($BindRemote) { $argsList += '--bind-remote'; $argsList += $BindRemote }
if ($RemoteHostKey) { $argsList += '--remote-host-key'; $argsList += $RemoteHostKey }
if ($RemoteLabel) { $argsList += '--remote-label'; $argsList += $RemoteLabel }
if ($RemoteWorktree) { $argsList += '--remote-worktree'; $argsList += $RemoteWorktree }
if ($UnbindRemote) { $argsList += '--unbind-remote'; $argsList += $UnbindRemote }
if ($Dev) { $argsList += '--dev' }
if ($SkipTests) { $argsList += '--skip-tests' }

& node @argsList
exit $LASTEXITCODE
