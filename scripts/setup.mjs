import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import {
  PLUGIN_VERSION,
  VALID_PROVIDERS,
  ensureStateFile,
  normalizeProviders,
  readRemoteBindings,
  readRuntimeActive,
  removeRemoteBinding,
  resolveStatePath,
  saveRemoteBinding,
  setProviders
} from '../lib/state-store.mjs'
import {
  executeRemoteStateCommand,
  isCompatibleVersion,
  probeSavedEnvironments
} from '../lib/remote-control.mjs'
import {
  PLUGIN_ROOT,
  approveCodexTrustEntry,
  classifyInstallStatus,
  detectEnvironment,
  detectStaleCodexProcesses,
  formatCodexTrustBlock,
  hasSpacesInPath,
  hasUnsafeHookPathChars,
  installCodexHookConfig,
  installGeminiHookConfig,
  installOfficialOrchestrationSkills,
  probeCodexHookTrust
} from './install.mjs'

function parseFlags(argv) {
  const flags = {
    approveCodexHook: false,
    approveOrcaPlugin: false,
    installSkills: false,
    checkOnly: false,
    skipTests: false,
    devMode: false,
    providers: null,
    bindRemote: null,
    unbindRemote: null,
    remoteHostKey: 'unconfirmed',
    remoteLabel: null,
    remoteWorktree: null
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--approve-codex-hook') flags.approveCodexHook = true
    else if (arg === '--approve-orca-plugin') flags.approveOrcaPlugin = true
    else if (arg === '--install-skills') flags.installSkills = true
    else if (arg === '--check-only') flags.checkOnly = true
    else if (arg === '--skip-tests') flags.skipTests = true
    else if (arg === '--dev') flags.devMode = true
    else if (arg === '--bind-remote' && argv[i + 1]) flags.bindRemote = argv[++i]
    else if (arg === '--unbind-remote' && argv[i + 1]) flags.unbindRemote = argv[++i]
    else if (arg === '--remote-host-key' && argv[i + 1]) flags.remoteHostKey = argv[++i]
    else if (arg === '--remote-label' && argv[i + 1]) flags.remoteLabel = argv[++i]
    else if (arg === '--remote-worktree' && argv[i + 1]) flags.remoteWorktree = argv[++i]
    else if (arg === '--providers' && argv[i + 1]) {
      const parsed = normalizeProviders(argv[++i].split(','))
      if (!parsed) {
        throw new Error(`Invalid --providers value. Use: ${VALID_PROVIDERS.join(', ')}`)
      }
      flags.providers = parsed
    } else if (arg.startsWith('--providers=')) {
      const parsed = normalizeProviders(arg.slice('--providers='.length).split(','))
      if (!parsed) {
        throw new Error(`Invalid --providers value. Use: ${VALID_PROVIDERS.join(', ')}`)
      }
      flags.providers = parsed
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node scripts/setup.mjs [options]

Options:
  --check-only              Inspect prerequisites, agents, and skills without changing anything
  --providers <list>        Select providers: codex, antigravity, or codex,antigravity
  --install-skills          Install missing official orchestration skills via Orca CLI without prompting
  --approve-codex-hook      Append Codex trusted_hash to ~/.codex/config.toml (with backup) without prompting
  --approve-orca-plugin     Approve and install the Orca plugin with the printed fingerprint without prompting
  --bind-remote <env>       Explicitly bind a saved paired Orca environment to control it from this button
  --remote-host-key <key>   Host key for binding (e.g. runtime:... or "unconfirmed" for paired clients)
  --remote-label <label>    Short label shown on the status bar button for the bound server
  --remote-worktree <sel>   Optional remote worktree selector for ephemeral terminal creation
  --unbind-remote <key>     Remove an existing remote binding
  --dev                     Load as a development folder (orca plugin dev load) instead of a fixed copy
  --skip-tests              Skip initial unit tests
`)
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return flags
}

async function ask(prompt) {
  if (!stdin.isTTY) {
    return ''
  }
  const rl = createInterface({ input: stdin, output: stdout })
  try {
    return (await rl.question(prompt)).trim()
  } finally {
    rl.close()
  }
}

async function askYesNo(prompt) {
  const answer = (await ask(prompt)).toLowerCase()
  return answer === 'y' || answer === 'yes' || answer === 's' || answer === 'sim'
}

function formatProviderSummary(name, info) {
  let runtime = 'not found'
  if (info.source === 'path') {
    runtime = `on PATH (${info.binaryPath})`
  } else if (info.source === 'managed') {
    runtime = `found outside PATH (${info.binaryPath})`
  } else if (info.source === 'orca_runtime') {
    runtime = 'detected via Orca (no duplicate install needed)'
  } else if (info.source === 'config_only') {
    runtime = 'config dir only (CLI binary not detected)'
  }
  const hookNote = info.orcaManagedHook ? ` | orca hook: ${info.orcaManagedHook.state}` : ''
  return `  - ${name}: ${runtime} | orchestration skill: ${info.skillInstalled ? 'installed' : 'MISSING'}${hookNote}`
}

async function chooseProviders(envInfo, requested) {
  if (requested) {
    return requested
  }
  const detected = VALID_PROVIDERS.filter((provider) => envInfo.providers[provider].available)
  const fallback = detected.length > 0 ? detected : []
  if (!stdin.isTTY) {
    if (fallback.length === 0) {
      throw new Error(
        'No supported agent CLI detected (codex or agy). Install one or pass --providers codex,antigravity explicitly.'
      )
    }
    return fallback
  }
  console.log('\nSelect providers to configure:')
  console.log(`  [1] Detected available (${detected.length > 0 ? detected.join(', ') : 'none'})`)
  console.log('  [2] codex only')
  console.log('  [3] antigravity only')
  console.log('  [4] codex + antigravity')
  const choice = await ask('Choice [1]: ')
  if (choice === '2') return ['codex']
  if (choice === '3') return ['antigravity']
  if (choice === '4') return ['codex', 'antigravity']
  if (fallback.length === 0) {
    throw new Error('No agent CLI detected. Re-run and choose [2], [3], or [4] once installed.')
  }
  return fallback
}

async function handleRemoteBinding(flags, envInfo, statePath) {
  if (flags.unbindRemote) {
    const removed = removeRemoteBinding(flags.unbindRemote, statePath)
    console.log(removed ? `Removed remote binding: ${flags.unbindRemote}` : `No binding found for: ${flags.unbindRemote}`)
    return true
  }
  if (!flags.bindRemote) {
    return false
  }
  if (!envInfo.orca.cliPath) {
    throw new Error('Orca CLI not found; cannot bind a remote environment.')
  }
  const probe = probeSavedEnvironments(envInfo.orca.cliPath)
  if (flags.remoteHostKey === 'unconfirmed' && !probe.ok) {
    throw new Error(
      `Could not verify saved Orca environments (${probe.error || 'unknown_error'}). Refusing ambiguous "unconfirmed" binding until \`orca environment list\` succeeds, or pass --remote-host-key <hostId> explicitly.`
    )
  }
  const saved = probe.ok ? probe.environments : []
  const exists = saved.some(
    (entry) => entry?.name === flags.bindRemote || entry?.id === flags.bindRemote
  )
  if (probe.ok && saved.length > 0 && !exists) {
    throw new Error(
      `Environment "${flags.bindRemote}" not found in \`orca environment list\`. Available: ${saved.map((e) => e.name || e.id).join(', ')}`
    )
  }
  if (flags.remoteHostKey === 'unconfirmed' && saved.length > 1) {
    throw new Error(
      'Multiple paired Orca servers are saved. Refusing ambiguous "unconfirmed" binding — pass --remote-host-key <hostId> explicitly.'
    )
  }
  console.log(`Checking remote server identity for "${flags.bindRemote}" via existing Orca connection...`)
  const status = await executeRemoteStateCommand({
    orcaBin: envInfo.orca.cliPath,
    environment: flags.bindRemote,
    worktreeSelector: flags.remoteWorktree,
    action: 'status'
  })
  if (!status.ok) {
    throw new Error(
      `Could not verify remote server "${flags.bindRemote}" (${status.error || 'unknown_error'}${status.detail ? `: ${status.detail}` : ''}). Make sure the server is online with v1.2.0+ installed.`
    )
  }
  if (!isCompatibleVersion(PLUGIN_VERSION, status.version)) {
    throw new Error(
      `Remote server version ${status.version} is incompatible with local plugin v${PLUGIN_VERSION}.`
    )
  }
  const label = flags.remoteLabel || status.hostName || flags.bindRemote
  console.log(`Remote server confirmed:`)
  console.log(`  - Environment: ${flags.bindRemote}`)
  console.log(`  - Host key: ${flags.remoteHostKey}`)
  console.log(`  - Host name: ${status.hostName}`)
  console.log(`  - Host ID: ${status.hostId}`)
  console.log(`  - Version: ${status.version}`)
  console.log(`  - Current state: ${status.enabled ? 'ON' : 'OFF'}`)
  if (stdin.isTTY) {
    const ok = await askYesNo(`Save this explicit remote binding ("${label}")? [y/N] `)
    if (!ok) {
      console.log('Cancelled.')
      return true
    }
  }
  saveRemoteBinding(
    flags.remoteHostKey,
    {
      environment: flags.bindRemote,
      label,
      expectedHostId: status.hostId,
      expectedHostName: status.hostName,
      ...(flags.remoteWorktree ? { worktree: flags.remoteWorktree } : {})
    },
    statePath
  )
  console.log(`Saved remote binding "${flags.remoteHostKey}" -> ${flags.bindRemote} (${status.hostId}).`)
  return true
}

async function main() {
  const flags = parseFlags(process.argv.slice(2))
  const statePath = resolveStatePath()
  console.log(`=== Orca Orchestration Toggle Setup (v${PLUGIN_VERSION}) ===\nFolder: ${PLUGIN_ROOT}`)

  if (process.platform === 'win32' && hasUnsafeHookPathChars(PLUGIN_ROOT)) {
    throw new Error(
      `Plugin path contains unsafe shell characters (${PLUGIN_ROOT}). Move it to a plain path without & | ; ^ ( ) < > \` " ' ! %.`
    )
  }
  if (process.platform === 'win32' && hasSpacesInPath(PLUGIN_ROOT)) {
    console.log(
      `\nINFO: plugin path contains spaces (${PLUGIN_ROOT}); Windows hook commands will quote the script path safely.`
    )
  }

  console.log('\n[0/4] Checking prerequisites and installed agents...')
  const envInfo = detectEnvironment()
  console.log(`  - Node.js: ${envInfo.node.current} | on PATH: ${envInfo.node.onPath ?? 'MISSING'}`)
  console.log(`  - Orca CLI: ${envInfo.orca.cliPath ?? 'NOT FOUND'}${envInfo.orca.agentDiscoveryAvailable ? ' (agent discovery active)' : ''}`)
  console.log(formatProviderSummary('codex', envInfo.providers.codex))
  console.log(formatProviderSummary('antigravity', envInfo.providers.antigravity))
  const existingBindings = Object.keys(readRemoteBindings(statePath))
  if (existingBindings.length > 0) {
    console.log(`  - Remote bindings: ${existingBindings.join(', ')}`)
  }
  if (!envInfo.node.onPath) {
    console.warn('WARNING: Node.js was not found on PATH. Hooks may fail when Orca spawns them.')
  }

  if (await handleRemoteBinding(flags, envInfo, statePath)) {
    return
  }

  if (flags.checkOnly) {
    console.log('\nCheck-only mode: no files or settings were modified.')
    return
  }

  const selectedProviders = await chooseProviders(envInfo, flags.providers)
  const skippedProviders = VALID_PROVIDERS.filter((provider) => !selectedProviders.includes(provider))
  console.log(`\nSelected providers: ${selectedProviders.join(', ')}`)
  if (skippedProviders.length > 0) {
    console.log(`Skipped providers: ${skippedProviders.join(', ')}`)
  }

  if (!flags.skipTests) {
    console.log('\n[1/4] Running unit tests...')
    const testResult = spawnSync(process.execPath, ['--test', join(PLUGIN_ROOT, 'test', 'plugin.test.mjs')], {
      stdio: 'inherit'
    })
    if (testResult.status !== 0) {
      throw new Error('Unit tests failed; aborting setup.')
    }
  }

  console.log('\n[2/4] Configuring state, provider hooks, and checking official skills...')
  const backupDir = join(dirname(statePath), 'backups')
  ensureStateFile(statePath)
  setProviders(selectedProviders, statePath)
  console.log(`- state.json: ${statePath} (providers: ${selectedProviders.join(', ')})`)

  const codexHooksPath = join(homedir(), '.codex', 'hooks.json')
  const codexConfigPath = join(homedir(), '.codex', 'config.toml')
  const geminiHooksPath = join(homedir(), '.gemini', 'config', 'hooks.json')

  const hookInstalled = { codex: false, antigravity: false }
  if (selectedProviders.includes('codex')) {
    const codexHooks = installCodexHookConfig(codexHooksPath, { backupDir })
    hookInstalled.codex = true
    console.log(`- Codex hooks.json: ${codexHooks.changed ? 'updated (backup saved)' : 'already configured'}`)
  }
  if (selectedProviders.includes('antigravity')) {
    const geminiHooks = installGeminiHookConfig(geminiHooksPath, { backupDir })
    hookInstalled.antigravity = true
    console.log(`- Antigravity hooks.json: ${geminiHooks.changed ? 'updated (backup saved)' : 'already configured'}`)
  }

  const missingSkills = selectedProviders.filter((provider) => !envInfo.providers[provider].skillInstalled)
  if (missingSkills.length > 0) {
    if (!envInfo.orca.cliPath) {
      console.warn(
        `WARNING: official orchestration skill missing for ${missingSkills.join(', ')} and Orca CLI was not found.`
      )
    } else {
      console.log(`\nMissing official orchestration skill for: ${missingSkills.join(', ')}`)
      const installSkill =
        flags.installSkills ||
        (await askYesNo(
          `Install official orchestration skill via Orca CLI for ${missingSkills.join(', ')}? [y/N] `
        ))
      if (installSkill) {
        const res = installOfficialOrchestrationSkills(envInfo.orca.cliPath, missingSkills)
        console.log(
          res.ok
            ? `Installed official orchestration skill for: ${missingSkills.join(', ')}`
            : `WARNING: skill install failed (${res.stderr || res.stdout || res.error || 'unknown error'}).`
        )
      } else {
        console.log(
          `Skipped. Install later with:\n  "${envInfo.orca.cliPath}" skills install --skill orchestration --agent ${missingSkills.join(',')}`
        )
      }
    }
  }

  let trustStatus = 'not_selected'
  if (selectedProviders.includes('codex')) {
    console.log('\n[3/4] Checking Codex hook trust...')
    const trustInfo = await probeCodexHookTrust(
      process.cwd(),
      PLUGIN_ROOT,
      envInfo.providers.codex.binaryPath
    )
    if (!trustInfo) {
      trustStatus = 'unknown'
      console.log('Could not query Codex hooks/list automatically.')
    } else if (trustInfo.trustStatus === 'trusted') {
      trustStatus = 'trusted'
      console.log('Codex hook is already trusted.')
    } else {
      trustStatus = trustInfo.trustStatus
      console.log('\nCodex requires explicit approval in ~/.codex/config.toml:')
      console.log(formatCodexTrustBlock(trustInfo))
      const ok =
        flags.approveCodexHook ||
        (await askYesNo('Append this trust entry to ~/.codex/config.toml (with backup)? [y/N] '))
      if (ok) {
        const res = approveCodexTrustEntry(codexConfigPath, trustInfo, backupDir)
        trustStatus = 'trusted'
        console.log(res.changed ? `Approved! Backup: ${res.backup}` : 'Already approved.')
      } else {
        console.log('Skipped. Add the block above to ~/.codex/config.toml manually when ready.')
      }
    }

    const refMtimeMs = Math.max(
      existsSync(codexHooksPath) ? statSync(codexHooksPath).mtimeMs : 0,
      existsSync(codexConfigPath) ? statSync(codexConfigPath).mtimeMs : 0
    )
    const staleCodex = detectStaleCodexProcesses(refMtimeMs)
    if (staleCodex.length > 0) {
      console.log(
        `\nNOTE: existing codex process(es) started before hooks/config changed (PID: ${staleCodex.map((p) => p.pid).join(', ')}).\n` +
          'Codex only loads updated hooks in new app-server processes. Stop the old process once idle (or restart Orca).'
      )
    }
  } else {
    console.log('\n[3/4] Codex not selected; skipping Codex trust check.')
  }

  console.log('\n[4/4] Installing plugin into official Orca...')
  let orcaPluginInstalled = false
  if (!envInfo.orca.cliPath) {
    console.log('Orca CLI not found. Install official Orca (>= 1.4.300) and re-run setup.')
  } else {
    const statusRes = spawnSync(envInfo.orca.cliPath, ['status', '--json'], { encoding: 'utf8' })
    let orcaReady = false
    try {
      orcaReady = JSON.parse(statusRes.stdout || '{}')?.result?.runtime?.reachable === true
    } catch {
      orcaReady = false
    }
    if (!orcaReady) {
      console.log(
        `Orca is not running right now. Open Orca and run:\n  "${envInfo.orca.cliPath}" plugin system on\n  "${envInfo.orca.cliPath}" plugin install "${PLUGIN_ROOT}"`
      )
    } else {
      spawnSync(envInfo.orca.cliPath, ['plugin', 'system', 'on'], { stdio: 'inherit' })
      const installArgs = flags.devMode
        ? ['plugin', 'dev', 'load', PLUGIN_ROOT]
        : ['plugin', 'install', PLUGIN_ROOT]
      const firstAttempt = spawnSync(envInfo.orca.cliPath, installArgs, { encoding: 'utf8' })
      const combined = `${firstAttempt.stdout ?? ''}\n${firstAttempt.stderr ?? ''}`.trim()
      if (firstAttempt.status === 0) {
        orcaPluginInstalled = true
        console.log(combined || 'Plugin installed and running!')
      } else {
        console.log(combined)
        const fpMatch = /Fingerprint:\s*(ap1-[A-Za-z0-9]+)/.exec(combined)
        if (!fpMatch) {
          throw new Error('Failed to install plugin in Orca (approval fingerprint not found).')
        }
        const fingerprint = fpMatch[1]
        const approve =
          flags.approveOrcaPlugin ||
          (await askYesNo(`\nApprove and activate plugin in Orca (${fingerprint})? [y/N] `))
        if (!approve) {
          console.log(
            `Cancelled. To approve later:\n  "${envInfo.orca.cliPath}" ${installArgs.join(' ')} --approve ${fingerprint}`
          )
        } else {
          const finalAttempt = spawnSync(envInfo.orca.cliPath, [...installArgs, '--approve', fingerprint], {
            stdio: 'inherit'
          })
          if (finalAttempt.status !== 0) {
            throw new Error('Failed to approve/install plugin in Orca.')
          }
          orcaPluginInstalled = true
        }
      }
    }
  }

  const finalEnv = detectEnvironment({
    nodeOnPath: envInfo.node.onPath,
    orcaBin: envInfo.orca.cliPath
  })
  const runtime = readRuntimeActive(statePath)
  const runtimeStatus = !runtime
    ? 'missing'
    : !runtime.alive
      ? 'stale_pid'
      : runtime.version !== PLUGIN_VERSION
        ? 'version_mismatch'
        : 'active'

  const summary = classifyInstallStatus({
    selectedProviders,
    nodeOnPath: Boolean(finalEnv.node.onPath),
    runtimeStatus,
    orcaPluginInstalled,
    providers: {
      codex: {
        available: finalEnv.providers.codex.available,
        hookInstalled: hookInstalled.codex,
        hooksJsonValid: true,
        skillInstalled: finalEnv.providers.codex.skillInstalled,
        trustStatus
      },
      antigravity: {
        available: finalEnv.providers.antigravity.available,
        hookInstalled: hookInstalled.antigravity,
        hooksJsonValid: true,
        skillInstalled: finalEnv.providers.antigravity.skillInstalled
      }
    }
  })

  console.log(`\n=== Install status: ${summary.status.toUpperCase()} ===`)
  if (skippedProviders.length > 0) {
    console.log(`Scope: selected providers only (${selectedProviders.join(', ')}); skipped ${skippedProviders.join(', ')}.`)
  }
  if (summary.reasons.length > 0) {
    for (const reason of summary.reasons) {
      console.log(`  - Pending: ${reason}`)
    }
  }
  console.log('Remote control: run `node scripts/setup.mjs --bind-remote <env-name>` on a client laptop to bind a paired server.')
  console.log('Tip: run `node scripts/doctor.mjs` anytime to verify health and version consistency.')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
