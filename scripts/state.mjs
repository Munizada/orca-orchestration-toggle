import { hostname } from 'node:os'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  PLUGIN_VERSION,
  ensureStateFile,
  getOrCreateHostId,
  readRuntimeActive,
  readStateStrict,
  resolveStatePath,
  setEnabled
} from '../lib/state-store.mjs'

function majorVersion(version) {
  const match = /^(\d+)/.exec(String(version ?? ''))
  return match ? Number(match[1]) : null
}

function parseArgs(argv) {
  const args = {
    action: null,
    target: null,
    expectHostId: null,
    expectHostName: null,
    expectVersionMajor: null,
    nonce: null,
    statePath: resolveStatePath()
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--status') args.action = 'status'
    else if (token === '--set' && argv[i + 1]) {
      args.action = 'set'
      args.target = argv[++i].toLowerCase()
    } else if (token === '--expect-host-id' && argv[i + 1]) args.expectHostId = argv[++i]
    else if (token === '--expect-host-name' && argv[i + 1]) args.expectHostName = argv[++i]
    else if (token === '--expect-version-major' && argv[i + 1]) {
      args.expectVersionMajor = Number(argv[++i])
    } else if (token === '--nonce' && argv[i + 1]) {
      const candidate = argv[++i]
      if (!/^[a-f0-9]{8,32}$/i.test(candidate)) {
        throw new Error('Invalid --nonce format.')
      }
      args.nonce = candidate
    }
    else if (token === '--state-path' && argv[i + 1]) args.statePath = resolve(argv[++i])
    else throw new Error(`Unknown argument: ${token}`)
  }
  return args
}

function emit(payload, nonce) {
  const json = JSON.stringify(payload)
  if (nonce) {
    process.stdout.write(`ORCH_BEGIN_${nonce}\n${json}\nORCH_END_${nonce}\n`)
    return
  }
  process.stdout.write(`${json}\n`)
}

export function runStateControl(args) {
  const statePath = args.statePath ?? resolveStatePath()
  const runtime = readRuntimeActive(statePath)
  const hostId = runtime?.hostId ?? getOrCreateHostId(statePath)
  const hostName = runtime?.hostName ?? hostname()
  const version = runtime?.version ?? PLUGIN_VERSION
  const runtimeActive = Boolean(runtime && runtime.alive)

  if (args.expectHostId && args.expectHostId !== hostId) {
    return {
      ok: false,
      error: 'host_identity_mismatch',
      hostId,
      hostName,
      version,
      runtimeActive
    }
  }
  if (args.expectHostName && args.expectHostName.toLowerCase() !== hostName.toLowerCase()) {
    return {
      ok: false,
      error: 'host_identity_mismatch',
      hostId,
      hostName,
      version,
      runtimeActive
    }
  }
  if (
    Number.isInteger(args.expectVersionMajor) &&
    majorVersion(version) !== args.expectVersionMajor
  ) {
    return {
      ok: false,
      error: 'version_incompatible',
      hostId,
      hostName,
      version,
      runtimeActive
    }
  }

  if (args.action === 'status') {
    const state = readStateStrict(statePath)
    return {
      ok: runtimeActive && Boolean(state),
      ...(!runtimeActive ? { error: 'plugin_inactive' } : !state ? { error: 'state_missing' } : {}),
      enabled: state ? state.enabled : null,
      providers: state?.providers ?? null,
      providersMode: state?.providers ? 'explicit' : 'auto_all',
      hostId,
      hostName,
      orcaRuntimeId: runtime?.runtimeId ?? null,
      version,
      runtimeActive,
      updatedAt: state?.updatedAt ?? null
    }
  }

  if (args.action === 'set') {
    if (args.target !== 'on' && args.target !== 'off') {
      return { ok: false, error: 'invalid_target', hostId, hostName, version, runtimeActive }
    }
    if (!runtimeActive) {
      return { ok: false, error: 'plugin_inactive', hostId, hostName, version, runtimeActive }
    }
    ensureStateFile(statePath)
    const desired = args.target === 'on'
    setEnabled(desired, statePath)
    const confirmed = readStateStrict(statePath)
    if (!confirmed || confirmed.enabled !== desired) {
      return {
        ok: false,
        error: 'confirmation_failed',
        hostId,
        hostName,
        version,
        runtimeActive
      }
    }
    return {
      ok: true,
      enabled: confirmed.enabled,
      providers: confirmed.providers ?? null,
      providersMode: confirmed.providers ? 'explicit' : 'auto_all',
      hostId,
      hostName,
      orcaRuntimeId: runtime?.runtimeId ?? null,
      version,
      runtimeActive,
      updatedAt: confirmed.updatedAt
    }
  }

  return { ok: false, error: 'missing_action', hostId, hostName, version, runtimeActive }
}

function isMainModule() {
  const entry = process.argv[1]
  return Boolean(entry && pathToFileURL(resolve(entry)).href.toLowerCase() === import.meta.url.toLowerCase())
}

if (isMainModule()) {
  let nonce = null
  try {
    const args = parseArgs(process.argv.slice(2))
    nonce = args.nonce
    const result = runStateControl(args)
    emit(result, nonce)
    process.exitCode = result.ok ? 0 : 1
  } catch (error) {
    emit(
      {
        ok: false,
        error: 'control_error',
        message: error instanceof Error ? error.message : String(error)
      },
      nonce
    )
    process.exitCode = 1
  }
}
