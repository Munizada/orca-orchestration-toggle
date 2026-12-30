import { existsSync, mkdirSync, readFileSync, watch } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  clearRuntimeActive,
  ensureStateFile,
  readStateForUi,
  resolveStatePath,
  toggleEnabled,
  writeRuntimeActive
} from './lib/state-store.mjs'
import {
  GEMINI_HOOK_KEY,
  detectEnvironment,
  isOurHookCommand,
  probeCodexHookTrust
} from './scripts/install.mjs'

const STATUS_ITEM_ID = 'orchestration-toggle'
const COMMAND_ID = 'toggle'

let watcher = null
let eventSub = null
let syncTimer = null
let activeStatePath = null
let checkSequence = 0
let lastPublishedKey = null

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

export async function resolveFocusedHostState(orca) {
  if (!orca?.host?.call) {
    return { scope: 'unknown', hostId: null }
  }
  if (typeof orca.host.has === 'function' && !orca.host.has('workspace.readContext')) {
    return { scope: 'unknown', hostId: null }
  }
  try {
    const context = await orca.host.call('workspace.readContext')
    if (!context) {
      return { scope: 'local', hostId: 'local' }
    }
    if (!context.workspaceId) {
      return { scope: 'unknown', hostId: null }
    }
    const listResult = await orca.host.call('workspace.list')
    const workspaces = Array.isArray(listResult?.workspaces) ? listResult.workspaces : []
    const match = workspaces.find((entry) => entry?.id === context.workspaceId)
    if (!match) {
      // Paired remote clients can omit focused remote rows; avoid pretending it is local or active remotely.
      return { scope: 'unknown', hostId: null }
    }
    if (!match.hostId || match.hostId === 'local') {
      return { scope: 'local', hostId: 'local' }
    }
    return { scope: 'remote', hostId: match.hostId }
  } catch {
    return { scope: 'unknown', hostId: null }
  }
}

export async function detectIntegrationWarnings(selectedProviders = null) {
  const warnings = []
  const codexHooksPath = join(homedir(), '.codex', 'hooks.json')
  const geminiHooksPath = join(homedir(), '.gemini', 'config', 'hooks.json')
  const envInfo = detectEnvironment({ nodeOnPath: true, orcaBin: null })
  const checkCodex = selectedProviders
    ? selectedProviders.includes('codex')
    : envInfo.providers.codex.configDirExists || envInfo.providers.codex.available
  const checkAntigravity = selectedProviders
    ? selectedProviders.includes('antigravity')
    : envInfo.providers.antigravity.configDirExists || envInfo.providers.antigravity.available

  const codexDoc = readJsonSafe(codexHooksPath)
  if (checkCodex && codexDoc === 'invalid') {
    warnings.push('Codex hooks.json invalid')
  }
  const codexHookInstalled =
    codexDoc &&
    codexDoc !== 'invalid' &&
    Array.isArray(codexDoc.hooks?.UserPromptSubmit) &&
    codexDoc.hooks.UserPromptSubmit.some(
      (group) => Array.isArray(group?.hooks) && group.hooks.some((entry) => isOurHookCommand(entry?.command))
    )

  const geminiDoc = readJsonSafe(geminiHooksPath)
  if (checkAntigravity && geminiDoc === 'invalid') {
    warnings.push('Antigravity hooks.json invalid')
  }
  const geminiHookInstalled =
    geminiDoc && geminiDoc !== 'invalid' && Boolean(geminiDoc[GEMINI_HOOK_KEY])

  if (!codexHookInstalled && !geminiHookInstalled) {
    if (warnings.length === 0) {
      warnings.push('no provider hooks installed')
    }
    return warnings
  }
  if (checkCodex) {
    if (codexHookInstalled) {
      if (!envInfo.providers.codex.skillInstalled) {
        warnings.push('Codex orchestration skill missing')
      }
      const trust = await probeCodexHookTrust(
        process.cwd(),
        undefined,
        envInfo.providers.codex.binaryPath
      ).catch(() => null)
      if (trust && trust.trustStatus !== 'trusted') {
        warnings.push(`Codex hook ${trust.trustStatus}`)
      }
    } else if (codexDoc !== 'invalid') {
      warnings.push('Codex hook missing')
    }
  }
  if (checkAntigravity) {
    if (geminiHookInstalled) {
      if (!envInfo.providers.antigravity.skillInstalled) {
        warnings.push('Antigravity orchestration skill missing')
      }
    } else if (geminiDoc !== 'invalid') {
      warnings.push('Antigravity hook missing')
    }
  }
  return warnings
}

export function statusPayload(enabled, warnings = [], hostState = { scope: 'local', hostId: 'local' }) {
  if (!enabled) {
    const suffix =
      hostState.scope === 'remote'
        ? ` (active workspace is on ${hostState.hostId})`
        : hostState.scope === 'unknown'
          ? ' (local host only)'
          : ''
    return {
      id: STATUS_ITEM_ID,
      text: 'Orchestration: OFF',
      icon: 'layers',
      tone: 'neutral',
      tooltip: `Orchestration mode OFF — prompts run normally${suffix}. Click to turn on.`
    }
  }
  if (hostState.scope === 'remote') {
    return {
      id: STATUS_ITEM_ID,
      text: 'Orchestration: ON (local)',
      icon: 'warning',
      tone: 'warning',
      tooltip: `Local host ON only — focused workspace runs on ${hostState.hostId}, where local hooks do NOT execute.`
    }
  }
  if (hostState.scope === 'unknown') {
    return {
      id: STATUS_ITEM_ID,
      text: 'Orchestration: ON (local)',
      icon: 'info',
      tone: 'warning',
      tooltip:
        'Local host ON only — could not confirm focused workspace host (e.g. paired remote server). Hooks run only on this Orca host.'
    }
  }
  if (warnings.length > 0) {
    return {
      id: STATUS_ITEM_ID,
      text: 'Orchestration: ON !',
      icon: 'warning',
      tone: 'warning',
      tooltip: `Orchestration ON (warning): ${warnings.join('; ')}. Run node scripts/doctor.mjs.`
    }
  }
  return {
    id: STATUS_ITEM_ID,
    text: 'Orchestration: ON',
    icon: 'layers',
    tone: 'accent',
    tooltip:
      'Orchestration mode ON — local Orca sessions receive a minimal hint to use the official orchestration skill when helpful. Click to turn off.'
  }
}

function stateSyncKey(state) {
  return `${state.enabled}|${Array.isArray(state.providers) ? state.providers.join(',') : 'auto'}`
}

async function publishStatus(orca, statePath, verifyIntegrations = false) {
  const seq = ++checkSequence
  const state = readStateForUi(statePath)
  const hostState = await resolveFocusedHostState(orca)
  lastPublishedKey = `${stateSyncKey(state)}|${hostState.scope}|${hostState.hostId ?? ''}`
  await orca.host.call('statusBar.update', statusPayload(state.enabled, [], hostState))
  if (state.enabled && verifyIntegrations && hostState.scope === 'local') {
    const warnings = await detectIntegrationWarnings(state.providers ?? null)
    if (seq === checkSequence && warnings.length > 0) {
      await orca.host.call('statusBar.update', statusPayload(true, warnings, hostState))
    }
  }
  return state.enabled
}

/** @param {import('orca/worker').OrcaWorkerApi} orca */
export default async function activate(orca) {
  const statePath = resolveStatePath()
  activeStatePath = statePath
  try {
    ensureStateFile(statePath)
  } catch (error) {
    orca.log(`state init warning: ${error instanceof Error ? error.message : String(error)}`)
  }
  // Signals to hooks that this plugin is enabled and running this exact version.
  writeRuntimeActive(statePath)

  await publishStatus(orca, statePath, true)

  orca.commands.register(COMMAND_ID, async () => {
    const next = toggleEnabled(statePath)
    await publishStatus(orca, statePath, next.enabled)
    orca.log(`Orchestration mode: ${next.enabled ? 'ON' : 'OFF'}`)
    return next.enabled ? 'Orchestration: ON' : 'Orchestration: OFF'
  })

  try {
    eventSub = orca.events.on('workspace.changed', () => {
      const state = readStateForUi(statePath)
      publishStatus(orca, statePath, state.enabled).catch(() => {})
    })
  } catch {
    // Older Orca versions without workspace:read keep working with local state only.
  }

  const stateDir = dirname(statePath)
  const stateName = basename(statePath)
  try {
    mkdirSync(stateDir, { recursive: true })
    if (existsSync(stateDir)) {
      watcher = watch(stateDir, (_eventType, filename) => {
        if (filename && filename !== stateName) {
          return
        }
        clearTimeout(syncTimer)
        syncTimer = setTimeout(() => {
          const state = readStateForUi(statePath)
          const prefix = `${stateSyncKey(state)}|`
          if (lastPublishedKey && lastPublishedKey.startsWith(prefix)) {
            return
          }
          publishStatus(orca, statePath, state.enabled).catch(() => {})
        }, 50)
      })
    }
  } catch {
    // Watching is a convenience for external CLI toggles; button clicks always update directly.
  }
}

export function deactivate() {
  checkSequence += 1
  lastPublishedKey = null
  clearTimeout(syncTimer)
  syncTimer = null
  eventSub?.dispose()
  eventSub = null
  watcher?.close()
  watcher = null
  if (activeStatePath) {
    clearRuntimeActive(activeStatePath)
    activeStatePath = null
  }
}
