import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_STATE_DIR = join(homedir(), '.orca', 'orchestration-toggle')
export const DEFAULT_STATE_PATH = join(DEFAULT_STATE_DIR, 'state.json')
export const WORKER_SESSIONS_DIRNAME = 'worker-sessions'
export const RUNTIME_ACTIVE_FILENAME = 'runtime-active.json'
export const MAX_TRACKED_WORKERS = 200
export const VALID_PROVIDERS = ['codex', 'antigravity']

export function normalizeProviders(providers) {
  if (!Array.isArray(providers)) {
    return null
  }
  const unique = [...new Set(providers.map((item) => String(item).trim().toLowerCase()))].filter(
    (item) => VALID_PROVIDERS.includes(item)
  )
  return unique.length > 0 ? unique : null
}

export function readPluginVersion() {
  try {
    const manifestUrl = new URL('../orca-plugin.json', import.meta.url)
    const parsed = JSON.parse(readFileSync(manifestUrl, 'utf8'))
    return typeof parsed.version === 'string' && parsed.version ? parsed.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

export const PLUGIN_VERSION = readPluginVersion()

export function createEmptyState() {
  return {
    version: 1,
    enabled: false,
    updatedAt: null
  }
}

export function resolveStatePath(env = process.env) {
  return env.ORCA_ORCHESTRATION_TOGGLE_STATE?.trim() || DEFAULT_STATE_PATH
}

export function resolveWorkerSessionsDir(statePath = resolveStatePath()) {
  return join(dirname(statePath), WORKER_SESSIONS_DIRNAME)
}

export function resolveRuntimeActivePath(statePath = resolveStatePath()) {
  return join(dirname(statePath), RUNTIME_ACTIVE_FILENAME)
}

export function hashSessionId(sessionId) {
  return createHash('sha256').update(sessionId).digest('hex')
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function renameWithRetry(fromPath, toPath) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      renameSync(fromPath, toPath)
      return
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 3) {
        sleepSync(15 * (attempt + 1))
        continue
      }
      throw error
    }
  }
}

function writeJsonAtomic(filePath, payload) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  try {
    renameWithRetry(tmpPath, filePath)
  } finally {
    if (existsSync(tmpPath)) {
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // Best-effort cleanup of temp file.
      }
    }
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return Boolean(error && typeof error === 'object' && error.code === 'EPERM')
  }
}

export function writeRuntimeActive(statePath = resolveStatePath(), options = {}) {
  const payload = {
    version: options.version ?? PLUGIN_VERSION,
    pid: options.pid ?? process.pid,
    startedAt: new Date().toISOString()
  }
  writeJsonAtomic(resolveRuntimeActivePath(statePath), payload)
  return payload
}

export function clearRuntimeActive(statePath = resolveStatePath(), expectedPid = process.pid) {
  const activePath = resolveRuntimeActivePath(statePath)
  if (!existsSync(activePath)) {
    return false
  }
  if (expectedPid !== null) {
    try {
      const parsed = JSON.parse(readFileSync(activePath, 'utf8'))
      if (parsed && Number.isInteger(parsed.pid) && parsed.pid !== expectedPid) {
        return false
      }
    } catch {
      // Remove unreadable file so hooks don't get stuck on corrupt metadata.
    }
  }
  try {
    rmSync(activePath, { force: true })
    return true
  } catch {
    // Best-effort cleanup during worker deactivate.
    return false
  }
}

export function readRuntimeActive(statePath = resolveStatePath()) {
  const activePath = resolveRuntimeActivePath(statePath)
  if (!existsSync(activePath)) {
    return null
  }
  try {
    const parsed = JSON.parse(readFileSync(activePath, 'utf8'))
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.version !== 'string' ||
      !Number.isInteger(parsed.pid)
    ) {
      return null
    }
    return {
      version: parsed.version,
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
      alive: isProcessAlive(parsed.pid)
    }
  } catch {
    return null
  }
}

/** Strict read for hooks: returns null when missing, unreadable or malformed so hooks fail closed. */
export function readStateStrict(statePath = resolveStatePath()) {
  if (!existsSync(statePath)) {
    return null
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      parsed.version !== 1 ||
      typeof parsed.enabled !== 'boolean'
    ) {
      return null
    }
    const providers = normalizeProviders(parsed.providers)
    return {
      version: 1,
      enabled: parsed.enabled,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      ...(providers ? { providers } : {})
    }
  } catch {
    return null
  }
}

/** UI read: missing or corrupt state displays as OFF (safe default). */
export function readStateForUi(statePath = resolveStatePath()) {
  return readStateStrict(statePath) ?? createEmptyState()
}

export function writeStateAtomic(state, statePath = resolveStatePath()) {
  const providers = normalizeProviders(state.providers)
  const normalized = {
    version: 1,
    enabled: state.enabled === true,
    updatedAt: new Date().toISOString(),
    ...(providers ? { providers } : {})
  }
  writeJsonAtomic(statePath, normalized)
  return normalized
}

export function setProviders(providers, statePath = resolveStatePath()) {
  const normalized = normalizeProviders(providers)
  if (!normalized) {
    throw new Error(`No valid providers selected. Expected one or more of: ${VALID_PROVIDERS.join(', ')}`)
  }
  const current = readStateForUi(statePath)
  return writeStateAtomic({ ...current, providers: normalized }, statePath)
}

export function isWorkerSession(sessionId, statePath = resolveStatePath()) {
  if (!sessionId || typeof sessionId !== 'string') {
    return false
  }
  const markerPath = join(resolveWorkerSessionsDir(statePath), hashSessionId(sessionId))
  if (existsSync(markerPath)) {
    return true
  }
  // Read-only fallback for pre-0.2.0 state.json files carrying workerSessions arrays.
  try {
    const raw = JSON.parse(readFileSync(statePath, 'utf8'))
    return Array.isArray(raw?.workerSessions) && raw.workerSessions.includes(sessionId)
  } catch {
    return false
  }
}

function pruneWorkerMarkers(workersDir) {
  let entries = []
  try {
    entries = readdirSync(workersDir)
      .filter((name) => /^[a-f0-9]{64}$/.test(name))
      .map((name) => {
        const full = join(workersDir, name)
        return { full, mtimeMs: statSync(full).mtimeMs }
      })
  } catch {
    return
  }
  if (entries.length <= MAX_TRACKED_WORKERS) {
    return
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const stale of entries.slice(MAX_TRACKED_WORKERS)) {
    try {
      rmSync(stale.full, { force: true })
    } catch {
      // Ignore concurrent cleanup.
    }
  }
}

/**
 * Records an opaque SHA-256 marker file for a dispatched worker session.
 * Stored separately from state.json so parallel workers never race with toggle clicks.
 */
export function markWorkerSession(sessionId, statePath = resolveStatePath()) {
  if (!sessionId || typeof sessionId !== 'string') {
    return
  }
  const workersDir = resolveWorkerSessionsDir(statePath)
  mkdirSync(workersDir, { recursive: true })
  const markerPath = join(workersDir, hashSessionId(sessionId))
  if (!existsSync(markerPath)) {
    const tmpPath = `${markerPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmpPath, '', 'utf8')
    try {
      renameWithRetry(tmpPath, markerPath)
    } finally {
      if (existsSync(tmpPath)) {
        try {
          rmSync(tmpPath, { force: true })
        } catch {
          // Best-effort cleanup.
        }
      }
    }
  }
  pruneWorkerMarkers(workersDir)
}

export function countWorkerSessions(statePath = resolveStatePath()) {
  const workersDir = resolveWorkerSessionsDir(statePath)
  if (!existsSync(workersDir)) {
    return 0
  }
  try {
    return readdirSync(workersDir).filter((name) => /^[a-f0-9]{64}$/.test(name)).length
  } catch {
    return 0
  }
}

export function clearWorkerSessions(statePath = resolveStatePath()) {
  const workersDir = resolveWorkerSessionsDir(statePath)
  if (!existsSync(workersDir)) {
    return 0
  }
  const names = readdirSync(workersDir).filter((name) => /^[a-f0-9]{64}$/.test(name))
  for (const name of names) {
    rmSync(join(workersDir, name), { force: true })
  }
  return names.length
}

/** Migrates pre-0.2.0 state.json workerSessions arrays into hashed marker files without losing enabled state. */
export function migrateLegacyWorkerSessions(statePath = resolveStatePath()) {
  if (!existsSync(statePath)) {
    return 0
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.workerSessions)) {
      return 0
    }
    let migrated = 0
    for (const id of parsed.workerSessions) {
      if (typeof id === 'string' && id.length > 0 && id.length <= 256) {
        markWorkerSession(id, statePath)
        migrated += 1
      }
    }
    if (parsed.version === 1 && typeof parsed.enabled === 'boolean') {
      const providers = normalizeProviders(parsed.providers)
      writeStateAtomic({ enabled: parsed.enabled, ...(providers ? { providers } : {}) }, statePath)
    }
    return migrated
  } catch {
    return 0
  }
}

export function ensureStateFile(statePath = resolveStatePath()) {
  if (!existsSync(statePath)) {
    return writeStateAtomic(createEmptyState(), statePath)
  }
  migrateLegacyWorkerSessions(statePath)
  const existing = readStateStrict(statePath)
  if (existing) {
    return existing
  }
  throw new Error(`Existing state file is invalid (not overwritten): ${statePath}`)
}

export function toggleEnabled(statePath = resolveStatePath()) {
  const current = readStateForUi(statePath)
  return writeStateAtomic({ ...current, enabled: !current.enabled }, statePath)
}
