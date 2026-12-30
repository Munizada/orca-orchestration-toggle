import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const DEFAULT_STATE_DIR = join(homedir(), '.orca', 'orchestration-toggle')
export const DEFAULT_STATE_PATH = join(DEFAULT_STATE_DIR, 'state.json')
export const MAX_TRACKED_SESSIONS = 200

export function createEmptyState() {
  return {
    version: 1,
    enabled: false,
    updatedAt: null,
    workerSessions: [],
    activeOrchestrationSessions: []
  }
}

function normalizeIdList(value) {
  if (!Array.isArray(value)) {
    return []
  }
  const unique = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0 && item.length <= 256 && !seen.has(item)) {
      seen.add(item)
      unique.push(item)
    }
  }
  return unique.length > MAX_TRACKED_SESSIONS
    ? unique.slice(unique.length - MAX_TRACKED_SESSIONS)
    : unique
}

export function resolveStatePath(env = process.env) {
  return env.ORCA_ORCHESTRATION_TOGGLE_STATE?.trim() || DEFAULT_STATE_PATH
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
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      workerSessions: normalizeIdList(parsed.workerSessions),
      activeOrchestrationSessions: normalizeIdList(parsed.activeOrchestrationSessions)
    }
  } catch {
    return null
  }
}

/** UI read: missing or corrupt state displays as OFF (safe default). */
export function readStateForUi(statePath = resolveStatePath()) {
  return readStateStrict(statePath) ?? createEmptyState()
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function writeStateAtomic(state, statePath = resolveStatePath()) {
  const dir = dirname(statePath)
  mkdirSync(dir, { recursive: true })
  const normalized = {
    version: 1,
    enabled: state.enabled === true,
    updatedAt: new Date().toISOString(),
    workerSessions: normalizeIdList(state.workerSessions),
    activeOrchestrationSessions: normalizeIdList(state.activeOrchestrationSessions)
  }
  const tmpPath = `${statePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8')
  try {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        renameSync(tmpPath, statePath)
        return normalized
      } catch (error) {
        const code = error && typeof error === 'object' ? error.code : undefined
        if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && attempt < 3) {
          sleepSync(15 * (attempt + 1))
          continue
        }
        throw error
      }
    }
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

export function ensureStateFile(statePath = resolveStatePath()) {
  if (!existsSync(statePath)) {
    return writeStateAtomic(createEmptyState(), statePath)
  }
  const existing = readStateStrict(statePath)
  if (existing) {
    return existing
  }
  throw new Error(`Arquivo de estado existente inválido (não sobrescrito): ${statePath}`)
}

export function toggleEnabled(statePath = resolveStatePath()) {
  const current = readStateForUi(statePath)
  return writeStateAtomic({ ...current, enabled: !current.enabled }, statePath)
}

export function appendSessionId(list, sessionId) {
  if (!sessionId || typeof sessionId !== 'string') {
    return list
  }
  const next = list.filter((id) => id !== sessionId)
  next.push(sessionId)
  return next.length > MAX_TRACKED_SESSIONS ? next.slice(next.length - MAX_TRACKED_SESSIONS) : next
}

export function removeSessionId(list, sessionId) {
  if (!sessionId || !list.includes(sessionId)) {
    return list
  }
  return list.filter((id) => id !== sessionId)
}
