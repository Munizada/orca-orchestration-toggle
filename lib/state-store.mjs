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
export const MAX_TRACKED_WORKERS = 200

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
    return {
      version: 1,
      enabled: parsed.enabled,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null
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
  const dir = dirname(statePath)
  mkdirSync(dir, { recursive: true })
  const normalized = {
    version: 1,
    enabled: state.enabled === true,
    updatedAt: new Date().toISOString()
  }
  const tmpPath = `${statePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
  try {
    renameWithRetry(tmpPath, statePath)
  } finally {
    if (existsSync(tmpPath)) {
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // Best-effort cleanup of temp file.
      }
    }
  }
  return normalized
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
      writeStateAtomic({ enabled: parsed.enabled }, statePath)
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
  return writeStateAtomic({ enabled: !current.enabled }, statePath)
}
