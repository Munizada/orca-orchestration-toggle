import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  PLUGIN_VERSION,
  clearWorkerSessions,
  countWorkerSessions,
  readRuntimeActive,
  readStateStrict,
  resolveStatePath
} from '../lib/state-store.mjs'
import {
  GEMINI_HOOK_KEY,
  PLUGIN_ROOT,
  checkOfficialOrchestrationSkills,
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

function checkNodeOnPath() {
  const probe =
    process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/c', 'node', '--version'], { encoding: 'utf8' })
      : spawnSync('node', ['--version'], { encoding: 'utf8' })
  return !probe.error && probe.status === 0 ? (probe.stdout ?? '').trim() : null
}

function parseArgs(argv) {
  return {
    json: argv.includes('--json'),
    clearWorkers: argv.includes('--clear-workers')
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const statePath = resolveStatePath()
  const clearedWorkers = args.clearWorkers ? clearWorkerSessions(statePath) : 0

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

  const trustInfo = codexHookInstalled ? await probeCodexHookTrust(process.cwd(), PLUGIN_ROOT) : null
  const refMtimeMs = Math.max(
    existsSync(codexHooksPath) ? statSync(codexHooksPath).mtimeMs : 0,
    existsSync(codexConfigPath) ? statSync(codexConfigPath).mtimeMs : 0
  )
  const staleCodexProcesses = codexHookInstalled ? detectStaleCodexProcesses(refMtimeMs) : []

  const orcaBin = resolveOrcaBinary()
  let orcaPluginStatus = 'unknown'
  if (orcaBin) {
    const res = spawnSync(orcaBin, ['plugin', 'list'], { encoding: 'utf8' })
    if (res.status === 0) {
      const line = (res.stdout ?? '')
        .split(/\r?\n/)
        .find((entry) => entry.includes('local.orchestration-toggle'))
      orcaPluginStatus = line ? line.trim() : 'not_installed'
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

  const report = {
    pluginRoot: PLUGIN_ROOT,
    hookVersion: PLUGIN_VERSION,
    statePath,
    state: readStateStrict(statePath),
    runtimeActive: runtime
      ? { ...runtime, status: runtimeStatus }
      : { status: runtimeStatus, expectedVersion: PLUGIN_VERSION },
    workerSessionMarkers: countWorkerSessions(statePath),
    ...(args.clearWorkers ? { clearedWorkers } : {}),
    nodeOnPath: checkNodeOnPath(),
    skills: checkOfficialOrchestrationSkills(),
    codex: {
      hookInstalled: Boolean(codexHookInstalled),
      hooksJsonValid: codexHooksDoc !== 'invalid',
      trustStatus: trustInfo?.trustStatus ?? (codexHookInstalled ? 'unknown' : 'not_installed'),
      trustKey: trustInfo?.key ?? null,
      staleProcesses: staleCodexProcesses
    },
    antigravity: {
      hookInstalled: Boolean(geminiHookInstalled),
      hooksJsonValid: geminiHooksDoc !== 'invalid'
    },
    orcaPluginStatus,
    notes: [
      'Toggle is global and local-only (SSH/WSL hosts do not run desktop hook paths).',
      'Hooks isolate to Orca sessions only (Codex originator=orca_*, Antigravity agy-sessions path, or ORCA_PANE_KEY env).'
    ]
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  console.log('=== Orca Orchestration Toggle Doctor ===')
  console.log(`State file: ${report.state ? (report.state.enabled ? 'ON' : 'OFF') : 'MISSING/INVALID'} (${statePath})`)
  console.log(
    `Runtime guard: ${runtimeStatus}` +
      (runtime
        ? ` (plugin v${runtime.version}, hook v${PLUGIN_VERSION}, pid ${runtime.pid}, alive=${runtime.alive})`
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
  console.log(`Codex skill: ${report.skills.codex ? 'installed' : 'MISSING (install via Orca Settings -> Orchestration)'}`)
  console.log(`Antigravity skill: ${report.skills.antigravity ? 'installed' : 'MISSING (install via Orca Settings -> Orchestration)'}`)
  console.log(
    `Codex hook: ${!report.codex.hooksJsonValid ? 'INVALID JSON' : report.codex.hookInstalled ? 'installed' : 'missing'} | trust: ${report.codex.trustStatus}${report.codex.trustKey ? ` (${report.codex.trustKey})` : ''}`
  )
  if (report.codex.staleProcesses.length > 0) {
    console.log(`WARNING: stale codex process(es) started before hooks/config changed: ${report.codex.staleProcesses.map((p) => p.pid).join(', ')}`)
  }
  console.log(`Antigravity hook: ${!report.antigravity.hooksJsonValid ? 'INVALID JSON' : report.antigravity.hookInstalled ? 'installed' : 'missing'}`)
  console.log('Note: toggle is global, local-only, and isolated to Orca sessions (standalone Codex/Antigravity are ignored).')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
