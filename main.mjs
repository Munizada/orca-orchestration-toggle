import { existsSync, mkdirSync, watch } from 'node:fs'
import { basename, dirname } from 'node:path'
import {
  ensureStateFile,
  readStateForUi,
  resolveStatePath,
  toggleEnabled
} from './lib/state-store.mjs'

const STATUS_ITEM_ID = 'orchestration-toggle'
const COMMAND_ID = 'toggle'

let watcher = null
let syncTimer = null

function statusPayload(enabled) {
  return enabled
    ? {
        id: STATUS_ITEM_ID,
        text: 'Orchestration: ON',
        icon: 'layers',
        tone: 'accent',
        tooltip:
          'Orchestration mode ON — Codex (UserPromptSubmit) and Antigravity (PreInvocation) receive a minimal hint to use the official orchestration skill when helpful. Click to turn off.'
      }
    : {
        id: STATUS_ITEM_ID,
        text: 'Orchestration: OFF',
        icon: 'layers',
        tone: 'neutral',
        tooltip: 'Orchestration mode OFF — prompts run normally. Click to turn on.'
      }
}

async function publishStatus(orca, statePath) {
  const { enabled } = readStateForUi(statePath)
  await orca.host.call('statusBar.update', statusPayload(enabled))
  return enabled
}

/** @param {import('orca/worker').OrcaWorkerApi} orca */
export default async function activate(orca) {
  const statePath = resolveStatePath()
  try {
    ensureStateFile(statePath)
  } catch (error) {
    orca.log(`state init warning: ${error instanceof Error ? error.message : String(error)}`)
  }

  await publishStatus(orca, statePath)

  orca.commands.register(COMMAND_ID, async () => {
    const next = toggleEnabled(statePath)
    await orca.host.call('statusBar.update', statusPayload(next.enabled))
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
          publishStatus(orca, statePath).catch(() => {})
        }, 50)
      })
    }
  } catch {
    // Watching is a convenience for external CLI toggles; button clicks always update directly.
  }
}

export function deactivate() {
  clearTimeout(syncTimer)
  syncTimer = null
  watcher?.close()
  watcher = null
}
