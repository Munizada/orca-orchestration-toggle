import { existsSync, mkdirSync, readFileSync, watch } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  REMOTE_BINDINGS_FILENAME,
  clearRuntimeActive,
  ensureStateFile,
  readRemoteBindings,
  readStateForUi,
  resolveStatePath,
  toggleEnabled,
  writeRuntimeActive
} from './lib/state-store.mjs'
import { executeRemoteStateCommand, probeSavedEnvironmentsAsync } from './lib/remote-control.mjs'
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
let lastKnownEnabled = null
let pendingBindingsRefresh = false
let pendingStateCheck = false
let pendingRefresh = false
let isActive = false
let lifecycleEpoch = 0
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

function finishRemoteBusy(orca, statePath, epoch) {
  if (epoch !== lifecycleEpoch) {
    return
  }
  remoteBusy = false
  if (isActive && pendingRefresh) {
    pendingRefresh = false
    publishStatus(orca, statePath, false, true).catch(() => {})
  }
}

async function resolveCheckedBinding(hostState, bindings) {
  if (hostState.scope === 'unknown' && bindings.unconfirmed) {
    const label = bindings.unconfirmed.label || bindings.unconfirmed.environment
    const probe = await probeSavedEnvironmentsAsync(resolveOrcaBinary())
    if (!probe.ok) {
      return {
        matched: null,
        unavailable: {
          status: 'unavailable',
          error: 'environment_list_unavailable',
          detail: probe.error
            ? `Could not verify saved paired servers (${probe.error}); refusing unconfirmed fallback.`
            : 'Could not verify saved paired servers; refusing unconfirmed fallback.',
          label
        }
      }
    }
    const matched = resolveBindingForHost(hostState, bindings, {
      savedEnvironmentCount: probe.environments.length
    })
    if (matched?.ambiguous) {
      return {
        matched,
        unavailable: {
          status: 'unavailable',
          error: 'ambiguous_remote_servers',
          detail: 'Multiple paired servers saved; bind an explicit hostId instead of "unconfirmed".',
          label
        }
      }
    }
    return { matched, unavailable: null }
  }
  return { matched: resolveBindingForHost(hostState, bindings), unavailable: null }
}

async function queryRemoteStatus(orca, statePath, matchedBinding, hostState, seq = null) {
  const epoch = lifecycleEpoch
  const label = matchedBinding.binding.label || matchedBinding.binding.environment
  const cacheKey = hostCacheKey(hostState, matchedBinding)
  remoteBusy = true
  try {
    await orca.host.call('statusBar.update', statusPayload(false, [], hostState, { status: 'syncing', label }))
    if (!isActive || epoch !== lifecycleEpoch) {
      return null
    }
    const res = await executeRemoteStateCommand({
      orcaBin: resolveOrcaBinary(),
      environment: matchedBinding.binding.environment,
      worktreeSelector: matchedBinding.binding.worktree ?? null,
      action: 'status',
      binding: matchedBinding.binding
    })
    if (!isActive || epoch !== lifecycleEpoch) {
      return null
    }
    const entry = res.ok
      ? { status: 'ok', enabled: res.enabled === true, version: res.version, label, hostId: res.hostId }
      : { status: 'unavailable', error: res.error || 'remote_unreachable', detail: res.detail || null, label }
    remoteCache.set(cacheKey, entry)
    if (seq === null || seq === checkSequence) {
      await orca.host.call('statusBar.update', statusPayload(false, [], hostState, entry))
    }
    return entry
  } finally {
    finishRemoteBusy(orca, statePath, epoch)
  }
}

async function publishStatus(orca, statePath, verifyIntegrations = false, refreshRemote = false) {
  if (!isActive) {
    return false
  }
  const epoch = lifecycleEpoch
  const seq = ++checkSequence
  const state = readStateForUi(statePath)
  lastKnownEnabled = state.enabled
  const hostState = await resolveFocusedHostState(orca)
  if (!isActive || epoch !== lifecycleEpoch || seq !== checkSequence) {
    return false
  }
  const bindings = readRemoteBindings(statePath)
  const tentativeUnconfirmed = hostState.scope === 'unknown' && Boolean(bindings.unconfirmed)
  if (tentativeUnconfirmed) {
    const tentativeHostKey = hostCacheKey(hostState, { key: 'unconfirmed', binding: bindings.unconfirmed })
    if (remoteBusy) {
      pendingRefresh = true
      return remoteCache.get(tentativeHostKey)?.enabled ?? false
    }
    if (!refreshRemote && lastHostKey === tentativeHostKey && remoteCache.has(tentativeHostKey)) {
      lastPublishedKey = `${stateSyncKey(state)}|${tentativeHostKey}`
      const cached = remoteCache.get(tentativeHostKey)
      await orca.host.call('statusBar.update', statusPayload(false, [], hostState, cached))
      return cached?.enabled ?? false
    }
  }

  const resolved = await resolveCheckedBinding(hostState, bindings)
  if (!isActive || epoch !== lifecycleEpoch || seq !== checkSequence) {
    return false
  }
  const matchedBinding = resolved.matched
  const currentHostKey = hostCacheKey(
    hostState,
    matchedBinding ?? (tentativeUnconfirmed ? { key: 'unconfirmed', binding: bindings.unconfirmed } : null)
  )
  const hostChanged = lastHostKey !== currentHostKey

  if (resolved.unavailable) {
    lastHostKey = currentHostKey
    lastPublishedKey = `${stateSyncKey(state)}|${currentHostKey}`
    await orca.host.call('statusBar.update', statusPayload(false, [], hostState, resolved.unavailable))
    return false
  }

  if (matchedBinding) {
    if (refreshRemote || hostChanged || !remoteCache.has(currentHostKey)) {
      if (remoteBusy) {
        // Keep previous lastHostKey and queue a follow-up refresh once the active remote call finishes.
        pendingRefresh = true
        return remoteCache.get(currentHostKey)?.enabled ?? false
      }
      lastHostKey = currentHostKey
      lastPublishedKey = `${stateSyncKey(state)}|${currentHostKey}`
      await queryRemoteStatus(orca, statePath, matchedBinding, hostState, seq)
      if (!isActive || epoch !== lifecycleEpoch || seq !== checkSequence) {
        return false
      }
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
    if (isActive && epoch === lifecycleEpoch && seq === checkSequence && warnings.length > 0) {
      await orca.host.call('statusBar.update', statusPayload(true, warnings, hostState))
    }
  }
  return state.enabled
}

/** @param {import('orca/worker').OrcaWorkerApi} orca */
export default async function activate(orca) {
  const statePath = resolveStatePath()
  activeStatePath = statePath
  isActive = true
  try {
    ensureStateFile(statePath)
  } catch (error) {
    orca.log(`state init warning: ${error instanceof Error ? error.message : String(error)}`)
  }
  // Signals to hooks that this plugin is enabled, running this version, and exposes controlScript + hostId.
  writeRuntimeActive(statePath)

  const activationEpoch = lifecycleEpoch
  await publishStatus(orca, statePath, true, true)
  if (!isActive || activationEpoch !== lifecycleEpoch) {
    return
  }

  orca.commands.register(COMMAND_ID, async () => {
    if (!isActive) {
      return 'Orchestration: inactive'
    }
    if (remoteBusy) {
      return 'Orchestration: sync already in progress'
    }
    const epoch = lifecycleEpoch
    const hostState = await resolveFocusedHostState(orca)
    if (!isActive || epoch !== lifecycleEpoch) {
      return 'Orchestration: inactive'
    }
    const bindings = readRemoteBindings(statePath)
    const resolved = await resolveCheckedBinding(hostState, bindings)
    if (!isActive || epoch !== lifecycleEpoch) {
      return 'Orchestration: inactive'
    }
    if (resolved.unavailable) {
      await orca.host.call('statusBar.update', statusPayload(false, [], hostState, resolved.unavailable))
      return `Orchestration: N/A (${resolved.unavailable.label})`
    }
    const matchedBinding = resolved.matched
    if (matchedBinding) {
      if (remoteBusy) {
        return 'Orchestration: sync already in progress'
      }
      const clickSeq = ++checkSequence
      const cacheKey = hostCacheKey(hostState, matchedBinding)
      const label = matchedBinding.binding.label || matchedBinding.binding.environment
      const cached = remoteCache.get(cacheKey)
      // Never toggle blindly when remote state is unknown/unavailable: retry status read first.
      if (!cached || cached.status !== 'ok') {
        const refreshed = await queryRemoteStatus(orca, statePath, matchedBinding, hostState, clickSeq)
        if (!refreshed || !isActive || epoch !== lifecycleEpoch) {
          return 'Orchestration: inactive'
        }
        orca.log(`Remote status (${label}): ${refreshed.status === 'ok' ? (refreshed.enabled ? 'ON' : 'OFF') : refreshed.error}`)
        return refreshed.status === 'ok'
          ? `Orchestration: ${refreshed.enabled ? 'ON' : 'OFF'} (${label})`
          : `Orchestration: N/A (${label})`
      }
      const desired = !cached.enabled
      remoteBusy = true
      try {
        await orca.host.call('statusBar.update', statusPayload(false, [], hostState, { status: 'syncing', label }))
        if (!isActive || epoch !== lifecycleEpoch) {
          return 'Orchestration: inactive'
        }
        const res = await executeRemoteStateCommand({
          orcaBin: resolveOrcaBinary(),
          environment: matchedBinding.binding.environment,
          worktreeSelector: matchedBinding.binding.worktree ?? null,
          action: 'set',
          desiredEnabled: desired,
          binding: matchedBinding.binding
        })
        if (!isActive || epoch !== lifecycleEpoch) {
          return 'Orchestration: inactive'
        }
        const nextEntry = res.ok
          ? { status: 'ok', enabled: res.enabled === true, version: res.version, label, hostId: res.hostId }
          : { status: 'unavailable', error: res.error || 'remote_update_failed', detail: res.detail || null, label }
        remoteCache.set(cacheKey, nextEntry)
        if (clickSeq === checkSequence) {
          await orca.host.call('statusBar.update', statusPayload(false, [], hostState, nextEntry))
        }
        orca.log(
          res.ok
            ? `Remote orchestration mode (${label}): ${nextEntry.enabled ? 'ON' : 'OFF'}`
            : `Remote orchestration error (${label}): ${nextEntry.error}`
        )
        return res.ok
          ? `Orchestration: ${nextEntry.enabled ? 'ON' : 'OFF'} (${label})`
          : `Orchestration: N/A (${label})`
      } finally {
        finishRemoteBusy(orca, statePath, epoch)
      }
    }

    const next = toggleEnabled(statePath)
    await publishStatus(orca, statePath, next.enabled)
    orca.log(`Orchestration mode: ${next.enabled ? 'ON' : 'OFF'}`)
    return next.enabled ? 'Orchestration: ON' : 'Orchestration: OFF'
  })

  try {
    eventSub = orca.events.on('workspace.changed', () => {
      if (remoteBusy) {
        pendingRefresh = true
      }
      // Re-reads remote state ONLY when the focused host key changes (zero polling or local probes).
      publishStatus(orca, statePath, false, false).catch(() => {})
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
        if (filename && filename !== stateName && filename !== REMOTE_BINDINGS_FILENAME) {
          return
        }
        if (!filename || filename === REMOTE_BINDINGS_FILENAME) {
          pendingBindingsRefresh = true
        }
        if (!filename || filename === stateName) {
          pendingStateCheck = true
        }
        clearTimeout(syncTimer)
        syncTimer = setTimeout(() => {
          const bindingsChanged = pendingBindingsRefresh
          const stateChanged = pendingStateCheck
          pendingBindingsRefresh = false
          pendingStateCheck = false
          if (!isActive) {
            return
          }
          const state = stateChanged ? readStateForUi(statePath) : null
          const becameEnabled = state ? lastKnownEnabled === false && state.enabled === true : false
          if (bindingsChanged) {
            lastHostKey = null
            remoteCache.clear()
            if (remoteBusy) {
              pendingRefresh = true
              return
            }
            publishStatus(orca, statePath, becameEnabled, true).catch(() => {})
            return
          }
          if (!state) {
            return
          }
          const prefix = `${stateSyncKey(state)}|`
          if (lastPublishedKey && lastPublishedKey.startsWith(prefix)) {
            return
          }
          publishStatus(orca, statePath, becameEnabled, false).catch(() => {})
        }, 50)
      })
    }
  } catch {
    // Watching is a convenience for external CLI toggles; button clicks always update directly.
  }
}

export function deactivate() {
  isActive = false
  lifecycleEpoch += 1
  checkSequence += 1
  lastPublishedKey = null
  lastHostKey = null
  lastKnownEnabled = null
  pendingBindingsRefresh = false
  pendingStateCheck = false
  pendingRefresh = false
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
