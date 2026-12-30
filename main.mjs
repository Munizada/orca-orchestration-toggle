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
  checkOfficialOrchestrationSkills,
  isOurHookCommand,
  probeCodexHookTrust
} from './scripts/install.mjs'

const STATUS_ITEM_ID = 'orchestration-toggle'
const COMMAND_ID = 'toggle'

let watcher = null
let syncTimer = null
let activeStatePath = null
let checkSequence = 0
let lastPublishedEnabled = null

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

async function detectIntegrationWarnings() {
  const warnings = []
  const codexHooksPath = join(homedir(), '.codex', 'hooks.json')
  const geminiHooksPath = join(homedir(), '.gemini', 'config', 'hooks.json')
  const codexExists = existsSync(dirname(codexHooksPath))
  const geminiExists = existsSync(dirname(geminiHooksPath))
  const skills = checkOfficialOrchestrationSkills()

  const codexDoc = readJsonSafe(codexHooksPath)
  if (codexDoc === 'invalid') {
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
  if (geminiDoc === 'invalid') {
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
  if (codexExists && codexHookInstalled) {
    if (!skills.codex) {
      warnings.push('Codex orchestration skill missing')
    }
    const trust = await probeCodexHookTrust(process.cwd()).catch(() => null)
    if (trust && trust.trustStatus !== 'trusted') {
      warnings.push(`Codex hook ${trust.trustStatus}`)
    }
  } else if (codexExists && !codexHookInstalled && codexDoc !== 'invalid') {
    warnings.push('Codex hook missing')
  }
  if (geminiExists && geminiHookInstalled) {
    if (!skills.antigravity) {
      warnings.push('Antigravity orchestration skill missing')
    }
  } else if (geminiExists && !geminiHookInstalled && geminiDoc !== 'invalid') {
    warnings.push('Antigravity hook missing')
  }
  return warnings
}

function statusPayload(enabled, warnings = []) {
  if (!enabled) {
    return {
      id: STATUS_ITEM_ID,
      text: 'Orchestration: OFF',
      icon: 'layers',
      tone: 'neutral',
      tooltip: 'Orchestration mode OFF — prompts run normally. Click to turn on.'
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
      'Orchestration mode ON — local Orca Codex and Antigravity sessions receive a minimal hint to use the official orchestration skill when helpful. Click to turn off.'
  }
}

async function publishStatus(orca, statePath, verifyIntegrations = false) {
  const seq = ++checkSequence
  const { enabled } = readStateForUi(statePath)
  lastPublishedEnabled = enabled
  await orca.host.call('statusBar.update', statusPayload(enabled))
  if (enabled && verifyIntegrations) {
    const warnings = await detectIntegrationWarnings()
    if (seq === checkSequence && warnings.length > 0) {
      await orca.host.call('statusBar.update', statusPayload(true, warnings))
    }
  }
  return enabled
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
          const { enabled } = readStateForUi(statePath)
          if (enabled === lastPublishedEnabled) {
            return
          }
          publishStatus(orca, statePath, enabled).catch(() => {})
        }, 50)
      })
    }
  } catch {
    // Watching is a convenience for external CLI toggles; button clicks always update directly.
  }
}

export function deactivate() {
  checkSequence += 1
  lastPublishedEnabled = null
  clearTimeout(syncTimer)
  syncTimer = null
  watcher?.close()
  watcher = null
  if (activeStatePath) {
    clearRuntimeActive(activeStatePath)
    activeStatePath = null
  }
}
