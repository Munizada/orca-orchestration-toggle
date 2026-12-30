import { existsSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_STATE_DIR,
  STATE_LOCK_FILENAME,
  clearRuntimeActive,
  clearWorkerSessions,
  resolveHostIdPath,
  resolveRemoteBindingsPath,
  resolveStatePath,
  writeJsonAtomic
} from '../lib/state-store.mjs'
import { GEMINI_HOOK_KEY, PLUGIN_ROOT, backupFile, isOurHookCommand, probeCodexHookTrust } from './install.mjs'

function readJsonObject(filePath) {
  if (!existsSync(filePath)) {
    return null
  }
  const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid root JSON (expected object): ${filePath}`)
  }
  return parsed
}

export function uninstallCodexHookConfig(codexHooksPath, options = {}) {
  const { dryRun = false, backupDir = join(DEFAULT_STATE_DIR, 'backups') } = options
  const doc = readJsonObject(codexHooksPath)
  if (!doc || !doc.hooks || !Array.isArray(doc.hooks.UserPromptSubmit)) {
    return { changed: false, path: codexHooksPath, backup: null }
  }
  const nextGroups = doc.hooks.UserPromptSubmit.map((group) => {
    if (!Array.isArray(group?.hooks)) {
      return group
    }
    const filtered = group.hooks.filter((entry) => !isOurHookCommand(entry?.command))
    if (filtered.length === group.hooks.length) {
      return group
    }
    return filtered.length === 0 ? null : { ...group, hooks: filtered }
  }).filter((group) => group !== null)
  if (JSON.stringify(nextGroups) === JSON.stringify(doc.hooks.UserPromptSubmit)) {
    return { changed: false, path: codexHooksPath, backup: null }
  }
  const nextHooks = { ...doc.hooks }
  if (nextGroups.length === 0) {
    delete nextHooks.UserPromptSubmit
  } else {
    nextHooks.UserPromptSubmit = nextGroups
  }
  const backup = dryRun ? null : backupFile(codexHooksPath, backupDir, 'codex-hooks.json')
  if (!dryRun) {
    writeJsonAtomic(codexHooksPath, { ...doc, hooks: nextHooks })
  }
  return { changed: true, path: codexHooksPath, backup }
}

export function uninstallGeminiHookConfig(geminiHooksPath, options = {}) {
  const { dryRun = false, backupDir = join(DEFAULT_STATE_DIR, 'backups') } = options
  const doc = readJsonObject(geminiHooksPath)
  if (!doc || !(GEMINI_HOOK_KEY in doc)) {
    return { changed: false, path: geminiHooksPath, backup: null }
  }
  const next = { ...doc }
  delete next[GEMINI_HOOK_KEY]
  const backup = dryRun ? null : backupFile(geminiHooksPath, backupDir, 'gemini-hooks.json')
  if (!dryRun) {
    writeJsonAtomic(geminiHooksPath, next)
  }
  return { changed: true, path: geminiHooksPath, backup }
}

function parseArgs(argv) {
  const args = {
    dryRun: false,
    purgeState: false,
    statePath: resolveStatePath(),
    codexHooksPath: join(homedir(), '.codex', 'hooks.json'),
    geminiHooksPath: join(homedir(), '.gemini', 'config', 'hooks.json')
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--dry-run') args.dryRun = true
    else if (token === '--purge-state') args.purgeState = true
    else if (token === '--state-path' && argv[i + 1]) args.statePath = resolve(argv[++i])
    else if (token === '--codex-hooks' && argv[i + 1]) args.codexHooksPath = resolve(argv[++i])
    else if (token === '--gemini-hooks' && argv[i + 1]) args.geminiHooksPath = resolve(argv[++i])
    else throw new Error(`Unknown argument: ${token}`)
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const backupDir = join(dirname(args.statePath), 'backups')
  const trustInfo = await probeCodexHookTrust(process.cwd(), PLUGIN_ROOT).catch(() => null)
  const codex = uninstallCodexHookConfig(args.codexHooksPath, { dryRun: args.dryRun, backupDir })
  const gemini = uninstallGeminiHookConfig(args.geminiHooksPath, { dryRun: args.dryRun, backupDir })
  let purgedState = false
  let purgedRuntimeActive = false
  let clearedWorkers = 0
  if (args.purgeState && !args.dryRun) {
    if (existsSync(args.statePath)) {
      rmSync(args.statePath, { force: true })
      purgedState = true
    }
    purgedRuntimeActive = clearRuntimeActive(args.statePath, null)
    clearedWorkers = clearWorkerSessions(args.statePath)
    for (const extra of [
      resolveRemoteBindingsPath(args.statePath),
      resolveHostIdPath(args.statePath),
      join(dirname(args.statePath), STATE_LOCK_FILENAME)
    ]) {
      if (existsSync(extra)) {
        rmSync(extra, { force: true })
      }
    }
  }
  console.log(
    JSON.stringify(
      { dryRun: args.dryRun, codex, gemini, purgedState, purgedRuntimeActive, clearedWorkers },
      null,
      2
    )
  )
  if (trustInfo?.key) {
    console.log(
      `\nOptional manual cleanup in ~/.codex/config.toml (never modified automatically):\n  Remove section [hooks.state.'${trustInfo.key}']`
    )
  }
  console.log(
    `\nTo remove the plugin from Orca:\n  orca plugin uninstall local.orchestration-toggle\n  # or if loaded in dev mode:\n  orca plugin dev unload "${PLUGIN_ROOT}"`
  )
}

function isMainModule() {
  return Boolean(process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
}

if (isMainModule()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
