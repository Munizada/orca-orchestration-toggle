import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  PLUGIN_VERSION,
  isWorkerSession,
  markWorkerSession,
  readRuntimeActive,
  readStateStrict,
  resolveStatePath
} from '../lib/state-store.mjs'
import {
  formatHookOutput,
  isOrcaDispatchedWorkerPrompt,
  orchestrationInstruction,
  shouldInvokeOrchestration
} from '../lib/orchestration-logic.mjs'

const HEADER_CHUNK_BYTES = 16384
const MAX_HEADER_BYTES = 262144

function readFirstLine(filePath) {
  if (!filePath || typeof filePath !== 'string' || !existsSync(filePath)) {
    return null
  }
  let fd
  try {
    if (!statSync(filePath).isFile()) {
      return null
    }
    fd = openSync(filePath, 'r')
    const chunks = []
    let total = 0
    let position = 0
    while (total < MAX_HEADER_BYTES) {
      const size = Math.min(HEADER_CHUNK_BYTES, MAX_HEADER_BYTES - total)
      const buf = Buffer.alloc(size)
      const bytesRead = readSync(fd, buf, 0, size, position)
      if (bytesRead <= 0) {
        break
      }
      const slice = buf.subarray(0, bytesRead)
      const nl = slice.indexOf(0x0a)
      if (nl !== -1) {
        chunks.push(slice.subarray(0, nl))
        return Buffer.concat(chunks).toString('utf8').trim()
      }
      chunks.push(slice)
      total += bytesRead
      position += bytesRead
    }
    return chunks.length > 0 && total < MAX_HEADER_BYTES
      ? Buffer.concat(chunks).toString('utf8').trim()
      : null
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function hasOrcaPaneEnv(env) {
  return Boolean(env?.ORCA_PANE_KEY || env?.ORCA_AGENT_PANE)
}

/**
 * Ensures standalone Codex/Antigravity sessions outside Orca are never affected.
 * Checks only session metadata header (originator) or slot path — never message content.
 */
export function isOrcaSession(provider, payload, env = process.env) {
  if (hasOrcaPaneEnv(env)) {
    return true
  }
  if (provider === 'codex') {
    const firstLine = readFirstLine(payload.transcript_path)
    if (!firstLine) {
      return false
    }
    try {
      const meta = JSON.parse(firstLine)
      const originator = meta?.type === 'session_meta' ? meta?.payload?.originator : undefined
      return typeof originator === 'string' && /^orca(?:[_-]|$)/i.test(originator)
    } catch {
      return false
    }
  }
  if (provider === 'antigravity') {
    const artifact = typeof payload.artifactDirectoryPath === 'string' ? payload.artifactDirectoryPath : ''
    const transcript = typeof payload.transcriptPath === 'string' ? payload.transcriptPath : ''
    return (
      /(?:^|[\\/])agy-sessions[\\/]/i.test(artifact) ||
      /(?:^|[\\/])agy-sessions[\\/]/i.test(transcript)
    )
  }
  return false
}

function extractContext(provider, payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null
  }
  if (provider === 'codex') {
    if (payload.hook_event_name && payload.hook_event_name !== 'UserPromptSubmit') {
      return { skip: true }
    }
    const sessionId = typeof payload.session_id === 'string' ? payload.session_id.trim() : ''
    const prompt = typeof payload.prompt === 'string' ? payload.prompt : null
    if (!sessionId || prompt === null) {
      return null
    }
    return { skip: false, sessionId, prompt, isNestedSubagent: false }
  }
  if (provider === 'antigravity') {
    if (payload.hookEventName && payload.hookEventName !== 'PreInvocation') {
      return { skip: true }
    }
    // PreInvocation fires before every model call; evaluate only at the start of a user turn.
    if (payload.invocationNum !== 0) {
      return { skip: true }
    }
    const sessionId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : ''
    const rootId = typeof payload.rootConversationId === 'string' ? payload.rootConversationId.trim() : ''
    const prompt = typeof payload.lastUserInput === 'string' ? payload.lastUserInput : null
    if (!sessionId || prompt === null) {
      return null
    }
    return {
      skip: false,
      sessionId,
      prompt,
      isNestedSubagent: Boolean(rootId && rootId !== sessionId)
    }
  }
  return null
}

/**
 * Evaluates a single hook invocation without logging prompt text or credentials.
 * Fail-closed: inactive/mismatched plugin runtime, non-Orca sessions, workers, or any error suppress injection.
 */
export function evaluateHook(provider, rawStdin, options = {}) {
  if (provider !== 'codex' && provider !== 'antigravity') {
    return ''
  }
  const statePath = options.statePath ?? resolveStatePath()
  const env = options.env ?? process.env
  const expectedVersion = options.expectedVersion ?? PLUGIN_VERSION
  try {
    const runtime = readRuntimeActive(statePath)
    if (!runtime || !runtime.alive || runtime.version !== expectedVersion) {
      return formatHookOutput(provider, null)
    }
    const state = readStateStrict(statePath)
    if (!state) {
      return formatHookOutput(provider, null)
    }
    const payload = JSON.parse(rawStdin)
    const ctx = extractContext(provider, payload)
    if (!ctx || ctx.skip || ctx.isNestedSubagent) {
      return formatHookOutput(provider, null)
    }
    if (!isOrcaSession(provider, payload, env)) {
      return formatHookOutput(provider, null)
    }
    if (isWorkerSession(ctx.sessionId, statePath)) {
      return formatHookOutput(provider, null)
    }
    if (isOrcaDispatchedWorkerPrompt(ctx.prompt)) {
      markWorkerSession(ctx.sessionId, statePath)
      return formatHookOutput(provider, null)
    }
    if (!state.enabled || !shouldInvokeOrchestration(ctx.prompt)) {
      return formatHookOutput(provider, null)
    }
    if (Array.isArray(state.providers) && !state.providers.includes(provider)) {
      return formatHookOutput(provider, null)
    }
    return formatHookOutput(provider, orchestrationInstruction(provider))
  } catch {
    return formatHookOutput(provider, null)
  }
}

function isMainModule() {
  const entry = process.argv[1]
  return Boolean(entry && pathToFileURL(resolve(entry)).href.toLowerCase() === import.meta.url.toLowerCase())
}

if (isMainModule()) {
  const provider = process.argv[2]
  let raw = ''
  try {
    raw = readFileSync(0, 'utf8')
  } catch {
    raw = ''
  }
  const output = evaluateHook(provider, raw)
  if (output) {
    process.stdout.write(`${output}\n`)
  }
}
