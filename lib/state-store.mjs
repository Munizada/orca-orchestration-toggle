import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_STATE_DIR = join(homedir(), '.orca', 'orchestration-toggle')
export const DEFAULT_STATE_PATH = join(DEFAULT_STATE_DIR, 'state.json')
export const WORKER_SESSIONS_DIRNAME = 'worker-sessions'
export const RUNTIME_ACTIVE_FILENAME = 'runtime-active.json'
export const HOST_ID_FILENAME = 'host-id'
export const REMOTE_BINDINGS_FILENAME = 'remote-bindings.json'
export const STATE_LOCK_FILENAME = 'state.lock'
export const MAX_TRACKED_WORKERS = 200
export const VALID_PROVIDERS = ['codex', 'antigravity']

const LOCK_TIMEOUT_MS = 2500
const LOCK_STALE_MS = 10000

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

export function resolveControlScriptPath() {
  return join(dirname(dirname(fileURLToPath(import.meta.url))), 'scripts', 'state.mjs')
}

export function normalizeProviders(providers) {
  if (!Array.isArray(providers)) {
    return null
  }
  const unique = [...new Set(providers.map((item) => String(item).trim().toLowerCase()))].filter(
    (item) => VALID_PROVIDERS.includes(item)
  )
  return unique.length > 0 ? unique : null
}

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

export function resolveHostIdPath(statePath = resolveStatePath()) {
  return join(dirname(statePath), HOST_ID_FILENAME)
}

export function resolveRemoteBindingsPath(statePath = resolveStatePath()) {
  return join(dirname(statePath), REMOTE_BINDINGS_FILENAME)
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

export function isSafeRegularFile(filePath) {
  try {
    const st = lstatSync(filePath)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

export function writeJsonAtomic(filePath, payload) {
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

/**
 * Serializes cross-process read-modify-write updates on state.json so simultaneous
 * clicks from the local status bar and remote control script cannot lose updates.
 */
export function withStateLock(statePath = resolveStatePath(), fn) {
  const lockPath = join(dirname(statePath), STATE_LOCK_FILENAME)
  mkdirSync(dirname(statePath), { recursive: true })
  const ownerToken = `${process.pid}:${randomBytes(6).toString('hex')}`
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let acquired = false

  while (!acquired) {
    try {
      const fd = openSync(lockPath, 'wx')
      try {
        writeFileSync(fd, `${ownerToken}\n`, 'utf8')
      } finally {
        closeSync(fd)
      }
      acquired = true
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined
      if (code !== 'EEXIST') {
        throw error
      }
      try {
        const raw = readFileSync(lockPath, 'utf8').trim()
        const rawPid = Number.parseInt(raw.split(':')[0] ?? '', 10)
        const ageMs = Date.now() - statSync(lockPath).mtimeMs
        const isStaleOwner = (!Number.isInteger(rawPid) || !isProcessAlive(rawPid)) && ageMs > 500
        if (isStaleOwner || ageMs > LOCK_STALE_MS) {
          if (readFileSync(lockPath, 'utf8').trim() === raw) {
            rmSync(lockPath, { force: true })
          }
          continue
        }
      } catch (error) {
        // Bound retries on persistent errors (e.g. EACCES/EPERM) so lock contention cannot busy-spin.
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for state lock: ${lockPath}`)
        }
        if (!(error && typeof error === 'object' && error.code === 'ENOENT')) {
          sleepSync(20)
        }
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for state lock: ${lockPath}`)
      }
      sleepSync(20)
    }
  }

  try {
    return fn()
  } finally {
    // Only remove the lock file if we still own it (prevents deleting a newer lock after stall recovery).
    try {
      if (isSafeRegularFile(lockPath) && readFileSync(lockPath, 'utf8').trim() === ownerToken) {
        rmSync(lockPath, { force: true })
      }
    } catch {
      // Best-effort lock cleanup.
    }
  }
}

export function getOrCreateHostId(statePath = resolveStatePath()) {
  const idPath = resolveHostIdPath(statePath)
  if (isSafeRegularFile(idPath)) {
    try {
      const existing = readFileSync(idPath, 'utf8').trim()
      if (/^[a-zA-Z0-9_-]{8,128}$/.test(existing)) {
        return existing
      }
    } catch {
      // Fall through and recreate.
    }
  }
  mkdirSync(dirname(idPath), { recursive: true })
  const nextId = `host_${randomUUID()}`
  const tmpPath = `${idPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  writeFileSync(tmpPath, `${nextId}\n`, 'utf8')
  renameWithRetry(tmpPath, idPath)
  return nextId
}

export function writeRuntimeActive(statePath = resolveStatePath(), options = {}) {
  const payload = {
    version: options.version ?? PLUGIN_VERSION,
    pid: options.pid ?? process.pid,
    startedAt: new Date().toISOString(),
    hostName: options.hostName ?? hostname(),
    hostId: options.hostId ?? getOrCreateHostId(statePath),
    controlScript: options.controlScript ?? resolveControlScriptPath(),
    ...(options.runtimeId ? { runtimeId: options.runtimeId } : {})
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
  if (!isSafeRegularFile(activePath)) {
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
      hostName: typeof parsed.hostName === 'string' ? parsed.hostName : null,
      hostId: typeof parsed.hostId === 'string' ? parsed.hostId : null,
      controlScript: typeof parsed.controlScript === 'string' ? parsed.controlScript : null,
      runtimeId: typeof parsed.runtimeId === 'string' ? parsed.runtimeId : null,
      alive: isProcessAlive(parsed.pid)
    }
  } catch {
    return null
  }
}

export function readRemoteBindings(statePath = resolveStatePath()) {
  const filePath = resolveRemoteBindingsPath(statePath)
  if (!isSafeRegularFile(filePath)) {
    return {}
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !parsed.bindings || typeof parsed.bindings !== 'object') {
      return {}
    }
    return parsed.bindings
  } catch {
    return {}
  }
}

export function saveRemoteBinding(hostKey, binding, statePath = resolveStatePath()) {
  if (!hostKey || typeof hostKey !== 'string') {
    throw new Error('Remote hostKey is required.')
  }
  if (!binding?.environment || !binding?.expectedHostId) {
    throw new Error('Remote binding requires environment and expectedHostId.')
  }
  return withStateLock(statePath, () => {
    const bindings = { ...readRemoteBindings(statePath) }
    bindings[hostKey] = {
      environment: String(binding.environment).trim(),
      label: String(binding.label || binding.expectedHostName || binding.environment).trim().slice(0, 20),
      expectedHostId: String(binding.expectedHostId).trim(),
      ...(binding.expectedHostName ? { expectedHostName: String(binding.expectedHostName).trim() } : {}),
      ...(binding.worktree ? { worktree: String(binding.worktree).trim() } : {}),
      configuredAt: new Date().toISOString()
    }
    writeJsonAtomic(resolveRemoteBindingsPath(statePath), { version: 1, bindings })
    return bindings[hostKey]
  })
}

export function removeRemoteBinding(hostKey, statePath = resolveStatePath()) {
  return withStateLock(statePath, () => {
    const bindings = { ...readRemoteBindings(statePath) }
    if (!(hostKey in bindings)) {
      return false
    }
    delete bindings[hostKey]
    writeJsonAtomic(resolveRemoteBindingsPath(statePath), { version: 1, bindings })
    return true
  })
}

/** Strict read for hooks: returns null when missing, unreadable or malformed so hooks fail closed. */
export function readStateStrict(statePath = resolveStatePath()) {
  if (!isSafeRegularFile(statePath)) {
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

export function setEnabled(enabled, statePath = resolveStatePath()) {
  return withStateLock(statePath, () => {
    const current = readStateForUi(statePath)
    return writeStateAtomic({ ...current, enabled: enabled === true }, statePath)
  })
}

export function setProviders(providers, statePath = resolveStatePath()) {
  const normalized = normalizeProviders(providers)
  if (!normalized) {
    throw new Error(`No valid providers selected. Expected one or more of: ${VALID_PROVIDERS.join(', ')}`)
  }
  return withStateLock(statePath, () => {
    const current = readStateForUi(statePath)
    return writeStateAtomic({ ...current, providers: normalized }, statePath)
  })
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
  return withStateLock(statePath, () => {
    const current = readStateForUi(statePath)
    return writeStateAtomic({ ...current, enabled: !current.enabled }, statePath)
  })
}
