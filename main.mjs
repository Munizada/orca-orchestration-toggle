import { existsSync, mkdirSync, readFileSync, watch } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  clearRuntimeActive,
  ensureStateFile,
  readRemoteBindings,
  readStateForUi,
  resolveStatePath,
  toggleEnabled,
  writeRuntimeActive
} from './lib/state-store.mjs'
import { executeRemoteStateCommand, listSavedEnvironments } from './lib/remote-control.mjs'
import {
  GEMINI_HOOK_KEY,
  detectEnvironment,
  isOurHookCommand,
  probeCodexHookTrust,
  resolveOrcaBinary
} from './scripts/install.mjs'

const STATUS_ITEM_ID = 'orchestration-toggle'
const COMMAND_ID = 'toggle'

let watcher = null
let eventSub = null
let syncTimer = null
let activeStatePath = null
let checkSequence = 0
let lastPublishedKey = null
let lastHostKey = null
let remoteBusy = false
const remoteCache = new Map()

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

export function resolveBindingForHost(hostState, bindings, options = {}) {
  if (!bindings || typeof bindings !== 'object') {
    return null
  }
  if (hostState.scope === 'remote' && hostState.hostId && bindings[hostState.hostId]) {
    return { key: hostState.hostId, binding: bindings[hostState.hostId] }
  }
  if (hostState.scope === 'unknown' && bindings.unconfirmed) {
    const savedCount =
      typeof options.savedEnvironmentCount === 'number' ? options.savedEnvironmentCount : 1
    // Refuse ambiguous fallback when multiple paired servers are saved so we never toggle the wrong machine.
    if (savedCount > 1) {
      return {
        key: 'unconfirmed',
        ambiguous: true,
        binding: bindings.unconfirmed
      }
    }
    return { key: 'unconfirmed', binding: bindings.unconfirmed }
  }
  return null
}

function hostCacheKey(hostState, matchedBinding) {
  if (matchedBinding) {
    return `remote:${matchedBinding.key}:${matchedBinding.binding.environment}`
  }
  return `${hostState.scope}:${hostState.hostId ?? 'none'}`
}

export async function detectIntegrationWarnings(selectedProviders = null) {
  const warnings = []
  const codexHooksPath = join(homedir(), '.codex', 'hooks.json')
  const geminiHooksPath = join(homedir(), '.gemini', 'config', 'hooks.json')
  const envInfo = detectEnvironment({ nodeOnPath: true })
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

export function statusPayload(
  enabled,
  warnings = [],
  hostState = { scope: 'local', hostId: 'local' },
  remoteInfo = null
) {
  if (remoteInfo) {
    const label = remoteInfo.label || 'remote'
    if (remoteInfo.status === 'syncing') {
      return {
        id: STATUS_ITEM_ID,
        text: `Orchestration: ... (${label})`,
        icon: 'refresh',
        tone: 'neutral',
        tooltip: `Contacting remote Orca host "${label}" via existing paired connection...`
      }
    }
    if (remoteInfo.status === 'unavailable') {
      const reason = [remoteInfo.error || 'unconfirmed', remoteInfo.detail].filter(Boolean).join(': ')
      return {
        id: STATUS_ITEM_ID,
        text: `Orchestration: N/A (${label})`,
        icon: 'warning',
        tone: 'warning',
        tooltip: `Remote host "${label}" unavailable (${reason}). Click to retry status check.`.slice(0, 256)
      }
    }
    if (remoteInfo.enabled) {
      return {
        id: STATUS_ITEM_ID,
        text: `Orchestration: ON (${label})`,
        icon: 'layers',
        tone: 'accent',
        tooltip: `Remote host "${label}" confirmed ON (v${remoteInfo.version}). Click to turn OFF remotely.`
      }
    }
    return {
      id: STATUS_ITEM_ID,
      text: `Orchestration: OFF (${label})`,
      icon: 'layers',
      tone: 'neutral',
      tooltip: `Remote host "${label}" confirmed OFF (v${remoteInfo.version}). Click to turn ON remotely.`
    }
  }

  if (!enabled) {
    const suffix =
      hostState.scope === 'remote'
        ? ` (active workspace is on ${hostState.hostId}; unbound)`
        : hostState.scope === 'unknown'
          ? ' (local host only; unbound)'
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
      tooltip: `Local host ON only — focused workspace runs on ${hostState.hostId}. Bind with node scripts/setup.mjs --bind-remote <env> to control remotely.`
    }
  }
  if (hostState.scope === 'unknown') {
    return {
      id: STATUS_ITEM_ID,
      text: 'Orchestration: ON (local)',
      icon: 'info',
      tone: 'warning',
      tooltip:
        'Local host ON only — could not confirm focused workspace host. Bind with node scripts/setup.mjs --bind-remote <env> --remote-host-key unconfirmed.'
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

async function queryRemoteStatus(orca, statePath, matchedBinding, hostState) {
  const label = matchedBinding.binding.label || matchedBinding.binding.environment
  const cacheKey = hostCacheKey(hostState, matchedBinding)
  remoteBusy = true
  try {
    await orca.host.call('statusBar.update', statusPayload(false, [], hostState, { status: 'syncing', label }))
    const res = await executeRemoteStateCommand({
      orcaBin: resolveOrcaBinary(),
      environment: matchedBinding.binding.environment,
      worktreeSelector: matchedBinding.binding.worktree ?? null,
      action: 'status',
      binding: matchedBinding.binding
    })
    const entry = res.ok
      ? { status: 'ok', enabled: res.enabled === true, version: res.version, label, hostId: res.hostId }
      : { status: 'unavailable', error: res.error || 'remote_unreachable', detail: res.detail || null, label }
    remoteCache.set(cacheKey, entry)
    await orca.host.call('statusBar.update', statusPayload(false, [], hostState, entry))
    return entry
  } finally {
    remoteBusy = false
  }
}

async function publishStatus(orca, statePath, verifyIntegrations = false, refreshRemote = false) {
  const seq = ++checkSequence
  const state = readStateForUi(statePath)
  const hostState = await resolveFocusedHostState(orca)
  const bindings = readRemoteBindings(statePath)
  const savedCount =
    hostState.scope === 'unknown' && bindings.unconfirmed
      ? listSavedEnvironments(resolveOrcaBinary()).length
      : 1
  const matchedBinding = resolveBindingForHost(hostState, bindings, {
    savedEnvironmentCount: savedCount
  })
  const currentHostKey = hostCacheKey(hostState, matchedBinding)
  const hostChanged = lastHostKey !== currentHostKey

  if (matchedBinding?.ambiguous) {
    lastHostKey = currentHostKey
    lastPublishedKey = `${stateSyncKey(state)}|${currentHostKey}`
    const label = matchedBinding.binding.label || matchedBinding.binding.environment
    await orca.host.call(
      'statusBar.update',
      statusPayload(false, [], hostState, {
        status: 'unavailable',
        error: 'ambiguous_remote_servers',
        detail: 'Multiple paired servers saved; bind an explicit hostId instead of "unconfirmed".',
        label
      })
    )
    return false
  }

  if (matchedBinding) {
    if (refreshRemote || hostChanged || !remoteCache.has(currentHostKey)) {
      if (remoteBusy) {
        // Keep previous lastHostKey so the next workspace.changed event refreshes once idle.
        return remoteCache.get(currentHostKey)?.enabled ?? false
      }
      lastHostKey = currentHostKey
      lastPublishedKey = `${stateSyncKey(state)}|${currentHostKey}`
      await queryRemoteStatus(orca, statePath, matchedBinding, hostState)
      return remoteCache.get(currentHostKey)?.enabled ?? false
    }
    lastHostKey = currentHostKey
    lastPublishedKey = `${stateSyncKey(state)}|${currentHostKey}`
    const cached = remoteCache.get(currentHostKey)
    await orca.host.call('statusBar.update', statusPayload(false, [], hostState, cached))
    return cached?.enabled ?? false
  }

  lastHostKey = currentHostKey
  lastPublishedKey = `${stateSyncKey(state)}|${currentHostKey}`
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
  // Signals to hooks that this plugin is enabled, running this version, and exposes controlScript + hostId.
  writeRuntimeActive(statePath)

  await publishStatus(orca, statePath, true, true)

  orca.commands.register(COMMAND_ID, async () => {
    if (remoteBusy) {
      return 'Orchestration: sync already in progress'
    }
    const hostState = await resolveFocusedHostState(orca)
    const bindings = readRemoteBindings(statePath)
    const savedCount =
      hostState.scope === 'unknown' && bindings.unconfirmed
        ? listSavedEnvironments(resolveOrcaBinary()).length
        : 1
    const matchedBinding = resolveBindingForHost(hostState, bindings, {
      savedEnvironmentCount: savedCount
    })
    if (matchedBinding?.ambiguous) {
      const label = matchedBinding.binding.label || matchedBinding.binding.environment
      await orca.host.call(
        'statusBar.update',
        statusPayload(false, [], hostState, {
          status: 'unavailable',
          error: 'ambiguous_remote_servers',
          detail: 'Multiple paired servers saved; bind an explicit hostId instead of "unconfirmed".',
          label
        })
      )
      return `Orchestration: N/A (${label})`
    }
    if (matchedBinding) {
      const cacheKey = hostCacheKey(hostState, matchedBinding)
      const label = matchedBinding.binding.label || matchedBinding.binding.environment
      const cached = remoteCache.get(cacheKey)
      // Never toggle blindly when remote state is unknown/unavailable: retry status read first.
      if (!cached || cached.status !== 'ok') {
        const refreshed = await queryRemoteStatus(orca, statePath, matchedBinding, hostState)
        orca.log(`Remote status (${label}): ${refreshed.status === 'ok' ? (refreshed.enabled ? 'ON' : 'OFF') : refreshed.error}`)
        return refreshed.status === 'ok'
          ? `Orchestration: ${refreshed.enabled ? 'ON' : 'OFF'} (${label})`
          : `Orchestration: N/A (${label})`
      }
      const desired = !cached.enabled
      remoteBusy = true
      try {
        await orca.host.call('statusBar.update', statusPayload(false, [], hostState, { status: 'syncing', label }))
        const res = await executeRemoteStateCommand({
          orcaBin: resolveOrcaBinary(),
          environment: matchedBinding.binding.environment,
          worktreeSelector: matchedBinding.binding.worktree ?? null,
          action: 'set',
          desiredEnabled: desired,
          binding: matchedBinding.binding
        })
        const nextEntry = res.ok
          ? { status: 'ok', enabled: res.enabled === true, version: res.version, label, hostId: res.hostId }
          : { status: 'unavailable', error: res.error || 'remote_update_failed', detail: res.detail || null, label }
        remoteCache.set(cacheKey, nextEntry)
        await orca.host.call('statusBar.update', statusPayload(false, [], hostState, nextEntry))
        orca.log(
          res.ok
            ? `Remote orchestration mode (${label}): ${nextEntry.enabled ? 'ON' : 'OFF'}`
            : `Remote orchestration error (${label}): ${nextEntry.error}`
        )
        return res.ok
          ? `Orchestration: ${nextEntry.enabled ? 'ON' : 'OFF'} (${label})`
          : `Orchestration: N/A (${label})`
      } finally {
        remoteBusy = false
      }
    }

    const next = toggleEnabled(statePath)
    await publishStatus(orca, statePath, next.enabled)
    orca.log(`Orchestration mode: ${next.enabled ? 'ON' : 'OFF'}`)
    return next.enabled ? 'Orchestration: ON' : 'Orchestration: OFF'
  })

  try {
    eventSub = orca.events.on('workspace.changed', () => {
      const state = readStateForUi(statePath)
      // Re-reads remote state ONLY when the focused host key changes (zero polling).
      publishStatus(orca, statePath, state.enabled, false).catch(() => {})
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
          publishStatus(orca, statePath, state.enabled, false).catch(() => {})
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
  lastHostKey = null
  remoteBusy = false
  remoteCache.clear()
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
