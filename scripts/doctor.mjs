import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  PLUGIN_VERSION,
  VALID_PROVIDERS,
  clearWorkerSessions,
  countWorkerSessions,
  readRemoteBindings,
  readRuntimeActive,
  readStateStrict,
  resolveStatePath
} from '../lib/state-store.mjs'
import { listSavedEnvironments } from '../lib/remote-control.mjs'
import {
  GEMINI_HOOK_KEY,
  PLUGIN_ROOT,
  classifyInstallStatus,
  detectEnvironment,
  detectOrcaAgents,
  detectStaleCodexProcesses,
  isOurHookCommand,
  probeCodexHookTrust,
  resolveOrcaBinary
} from './install.mjs'

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) {
    return null
  }
  try {
    return JSON.parse(readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return 'invalid'
  }
}

function parseArgs(argv) {
  const args = {
    json: false,
    clearWorkers: false,
    environment: null
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--json') args.json = true
    else if (token === '--clear-workers') args.clearWorkers = true
    else if (token === '--environment' && argv[i + 1]) args.environment = argv[++i]
    else if (token.startsWith('--environment=')) args.environment = token.slice('--environment='.length)
    else throw new Error(`Unknown argument: ${token}`)
  }
  return args
}

function formatProviderSource(info) {
  if (info.source === 'path') return `path (${info.binaryPath})`
  if (info.source === 'managed') return `managed (${info.binaryPath})`
  if (info.source === 'orca_runtime') return 'orca_runtime (detected by Orca; no duplicate install needed)'
  if (info.source === 'config_only') return 'config_only (CLI binary not detected)'
  return 'missing'
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.environment) {
    const orcaBin = resolveOrcaBinary()
    const orcaInfo = detectOrcaAgents(orcaBin, { environment: args.environment })
    const pluginRes = orcaBin
      ? spawnSync(orcaBin, ['plugin', 'list', '--environment', args.environment], { encoding: 'utf8' })
      : { status: 1, stdout: '' }
    const pluginLine =
      pluginRes.status === 0
        ? (pluginRes.stdout ?? '')
            .split(/\r?\n/)
            .find((entry) => entry.includes('local.orchestration-toggle'))
            ?.trim() ?? 'not_installed'
        : 'unreachable'
    const remoteReport = {
      host: 'remote',
      environment: args.environment,
      orcaPluginStatus: pluginLine,
      installedAgents: orcaInfo.installed,
      hooksStatus: orcaInfo.hooks
    }
    if (args.json) {
      console.log(JSON.stringify(remoteReport, null, 2))
      return
    }
    console.log(`=== Orca Orchestration Toggle Doctor (remote: ${args.environment}) ===`)
    console.log(`Orca plugin: ${remoteReport.orcaPluginStatus}`)
    console.log(
      `Orca-detected agents: ${Array.isArray(remoteReport.installedAgents) ? remoteReport.installedAgents.map((a) => a.id).join(', ') || 'none' : 'unavailable'}`
    )
    for (const agent of VALID_PROVIDERS) {
      const h = remoteReport.hooksStatus?.[agent]
      console.log(`${agent} orca hook: ${h ? `${h.state}${h.skipReason ? ` (${h.skipReason})` : ''}` : 'unknown'}`)
    }
    return
  }

  const statePath = resolveStatePath()
  const clearedWorkers = args.clearWorkers ? clearWorkerSessions(statePath) : 0
  const envInfo = detectEnvironment()
  const state = readStateStrict(statePath)
  const remoteBindings = readRemoteBindings(statePath)

  const codexHooksPath = join(homedir(), '.codex', 'hooks.json')
  const codexConfigPath = join(homedir(), '.codex', 'config.toml')
  const geminiHooksPath = join(homedir(), '.gemini', 'config', 'hooks.json')

  const codexHooksDoc = readJsonSafe(codexHooksPath)
  const codexHookInstalled =
    codexHooksDoc &&
    codexHooksDoc !== 'invalid' &&
    Array.isArray(codexHooksDoc.hooks?.UserPromptSubmit) &&
    codexHooksDoc.hooks.UserPromptSubmit.some(
      (group) => Array.isArray(group?.hooks) && group.hooks.some((h) => isOurHookCommand(h?.command, PLUGIN_ROOT))
    )

  const geminiHooksDoc = readJsonSafe(geminiHooksPath)
  const geminiHookInstalled =
    geminiHooksDoc && geminiHooksDoc !== 'invalid' && Boolean(geminiHooksDoc[GEMINI_HOOK_KEY])

  const selectedProviders =
    state?.providers ??
    VALID_PROVIDERS.filter(
      (provider) =>
        envInfo.providers[provider].available ||
        (provider === 'codex' ? codexHookInstalled : geminiHookInstalled)
    )

  const trustInfo =
    codexHookInstalled && selectedProviders.includes('codex')
      ? await probeCodexHookTrust(process.cwd(), PLUGIN_ROOT, envInfo.providers.codex.binaryPath)
      : null
  const refMtimeMs = Math.max(
    existsSync(codexHooksPath) ? statSync(codexHooksPath).mtimeMs : 0,
    existsSync(codexConfigPath) ? statSync(codexConfigPath).mtimeMs : 0
  )
  const staleCodexProcesses =
    codexHookInstalled && selectedProviders.includes('codex')
      ? detectStaleCodexProcesses(refMtimeMs)
      : []

  const orcaBin = envInfo.orca.cliPath
  let orcaPluginStatus = 'unknown'
  let orcaPluginInstalled = false
  if (orcaBin) {
    const res = spawnSync(orcaBin, ['plugin', 'list'], { encoding: 'utf8' })
    if (res.status === 0) {
      const line = (res.stdout ?? '')
        .split(/\r?\n/)
        .find((entry) => entry.includes('local.orchestration-toggle'))
      orcaPluginStatus = line ? line.trim() : 'not_installed'
      orcaPluginInstalled = Boolean(line)
    } else {
      orcaPluginStatus = 'orca_not_running'
    }
  } else {
    orcaPluginStatus = 'cli_not_found'
  }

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
    nodeOnPath: Boolean(envInfo.node.onPath),
    runtimeStatus,
    orcaPluginInstalled,
    providers: {
      codex: {
        available: envInfo.providers.codex.available,
        hookInstalled: Boolean(codexHookInstalled),
        hooksJsonValid: codexHooksDoc !== 'invalid',
        skillInstalled: envInfo.providers.codex.skillInstalled,
        trustStatus: trustInfo?.trustStatus ?? (codexHookInstalled ? 'unknown' : 'not_installed')
      },
      antigravity: {
        available: envInfo.providers.antigravity.available,
        hookInstalled: Boolean(geminiHookInstalled),
        hooksJsonValid: geminiHooksDoc !== 'invalid',
        skillInstalled: envInfo.providers.antigravity.skillInstalled
      }
    }
  })

  const report = {
    host: 'local',
    pluginRoot: PLUGIN_ROOT,
    hookVersion: PLUGIN_VERSION,
    installStatus: summary.status,
    pending: summary.reasons,
    selectedProviders,
    statePath,
    state,
    runtimeActive: runtime
      ? { ...runtime, status: runtimeStatus }
      : { status: runtimeStatus, expectedVersion: PLUGIN_VERSION },
    remoteBindings,
    workerSessionMarkers: countWorkerSessions(statePath),
    ...(args.clearWorkers ? { clearedWorkers } : {}),
    nodeOnPath: envInfo.node.onPath,
    orcaAgentDiscovery: envInfo.orca.agentDiscoveryAvailable,
    codex: {
      ...envInfo.providers.codex,
      hookInstalled: Boolean(codexHookInstalled),
      hooksJsonValid: codexHooksDoc !== 'invalid',
      trustStatus: trustInfo?.trustStatus ?? (codexHookInstalled ? 'unknown' : 'not_installed'),
      trustKey: trustInfo?.key ?? null,
      staleProcesses: staleCodexProcesses
    },
    antigravity: {
      ...envInfo.providers.antigravity,
      hookInstalled: Boolean(geminiHookInstalled),
      hooksJsonValid: geminiHooksDoc !== 'invalid'
    },
    orcaPluginStatus,
    notes: [
      'Local checks use PATH, known standalone paths, and official `orca agent installed` / `agent hooks status`.',
      'Hooks isolate to Orca sessions only (Codex originator=orca_*, Antigravity agy-sessions path, or ORCA_PANE_KEY env).'
    ]
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  console.log('=== Orca Orchestration Toggle Doctor (local) ===')
  console.log(`Install status: ${report.installStatus.toUpperCase()} (providers: ${selectedProviders.join(', ') || 'none'})`)
  if (report.pending.length > 0) {
    for (const reason of report.pending) {
      console.log(`  - Pending: ${reason}`)
    }
  }
  console.log(`State file: ${report.state ? (report.state.enabled ? 'ON' : 'OFF') : 'MISSING/INVALID'} (${statePath})`)
  console.log(
    `Runtime guard: ${runtimeStatus}` +
      (runtime
        ? ` (plugin v${runtime.version}, hook v${PLUGIN_VERSION}, host ${runtime.hostName ?? '?'}, pid ${runtime.pid}, alive=${runtime.alive})`
        : ` (expected v${PLUGIN_VERSION}; hooks stay suppressed until plugin activates in Orca)`)
  )
  if (runtimeStatus === 'version_mismatch') {
    console.log('WARNING: hook version and running Orca plugin version differ. Re-run setup or `orca plugin install <folder>`.')
  } else if (runtimeStatus === 'missing' || runtimeStatus === 'stale_pid') {
    console.log('WARNING: plugin is not active in Orca right now; hooks stay suppressed (fail-closed).')
  }
  console.log(`Worker markers: ${report.workerSessionMarkers}${args.clearWorkers ? ` (cleared ${clearedWorkers})` : ''}`)
  console.log(`Node on PATH: ${report.nodeOnPath ?? 'NOT FOUND'}`)
  console.log(`Orca plugin: ${report.orcaPluginStatus}`)
  const bindingKeys = Object.keys(remoteBindings)
  console.log(
    `Remote bindings: ${bindingKeys.length > 0 ? bindingKeys.map((k) => `${k} -> ${remoteBindings[k].environment} (${remoteBindings[k].label})`).join(', ') : 'none'}`
  )
  if (remoteBindings.unconfirmed && orcaBin && listSavedEnvironments(orcaBin).length > 1) {
    console.log(
      'WARNING: binding "unconfirmed" is disabled while multiple paired Orca servers exist. Re-bind with an explicit --remote-host-key.'
    )
  }
  console.log(
    `Codex: ${formatProviderSource(report.codex)} | skill: ${report.codex.skillInstalled ? 'installed' : 'MISSING'} | hook: ${!report.codex.hooksJsonValid ? 'INVALID JSON' : report.codex.hookInstalled ? 'installed' : 'missing'} | trust: ${report.codex.trustStatus}${report.codex.trustKey ? ` (${report.codex.trustKey})` : ''}`
  )
  if (report.codex.staleProcesses.length > 0) {
    console.log(`WARNING: stale codex process(es) started before hooks/config changed: ${report.codex.staleProcesses.map((p) => p.pid).join(', ')}`)
  }
  console.log(
    `Antigravity: ${formatProviderSource(report.antigravity)} | skill: ${report.antigravity.skillInstalled ? 'installed' : 'MISSING'} | hook: ${!report.antigravity.hooksJsonValid ? 'INVALID JSON' : report.antigravity.hookInstalled ? 'installed' : 'missing'}`
  )
  console.log('Note: run `node scripts/doctor.mjs --environment <name>` to inspect a paired remote server.')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
