import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  isWorkerSession,
  markWorkerSession,
  readStateStrict,
  resolveStatePath
} from '../lib/state-store.mjs'
import {
  formatHookOutput,
  isOrcaDispatchedWorkerPrompt,
  orchestrationInstruction,
  shouldInvokeOrchestration
} from '../lib/orchestration-logic.mjs'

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
 * Fail-closed: any missing/invalid state, identity, or prompt suppresses injection.
 */
export function evaluateHook(provider, rawStdin, options = {}) {
  if (provider !== 'codex' && provider !== 'antigravity') {
    return ''
  }
  const statePath = options.statePath ?? resolveStatePath()
  try {
    const state = readStateStrict(statePath)
    if (!state) {
      return formatHookOutput(provider, null)
    }
    const payload = JSON.parse(rawStdin)
    const ctx = extractContext(provider, payload)
    if (!ctx || ctx.skip || ctx.isNestedSubagent) {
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
