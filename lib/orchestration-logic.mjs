// Pure prompt checks shared by Codex and Antigravity hooks.
// Uses Orca's official worker dispatch preamble/pointer markers (read-only reference).

const ORCA_DISPATCH_PROMPT_LEAD_LINE =
  'Please carry out this task from my Orca coordinator by following the brief I pasted below.'
const ORCA_DISPATCH_STATUS_PREAMBLE_PREFIX = 'You are working inside Orca, a multi-agent IDE.'
const ORCA_DISPATCH_STATUS_TASK_ID_MARKER = 'Your task ID is:'
const ORCA_DISPATCH_STATUS_TASK_MARKER = '=== TASK ==='
const DISPATCH_SCAN_LIMIT = 24_576
const BRIEF_POINTER_SCAN_LIMIT = 1024
const PASTED_CONTENT_OPEN_TAG = '<pasted_content'
const PASTED_CONTENT_OPEN_TAG_MAX_LENGTH = 64
const BRIEF_POINTER_RE =
  /^\s*(?:<pasted_content[^>]{0,64}>\s*)*You are a worker started by Orca, the multi-agent IDE you are running in\. Get your task from Orca by running `?(?:orca(?:-dev|-ide)?)\s+orchestration\s+brief\s+--dispatch\s+ctx_[A-Za-z0-9_-]+`?(?:,\s+then follow it\.?)?(?:[ \t]+[^\r\n]+)?(?:\s*<\/pasted_content>)*\s*$/

function skipWhitespace(value, from, end) {
  let index = from
  while (index < end && /\s/.test(value[index])) {
    index += 1
  }
  return index
}

export function isOrcaDispatchedWorkerPrompt(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return false
  }
  if (BRIEF_POINTER_RE.test(text.slice(0, BRIEF_POINTER_SCAN_LIMIT))) {
    return true
  }
  const scanEnd = Math.min(text.length, DISPATCH_SCAN_LIMIT)
  let start = skipWhitespace(text, 0, scanEnd)
  if (text.startsWith(ORCA_DISPATCH_PROMPT_LEAD_LINE, start)) {
    start = skipWhitespace(text, start + ORCA_DISPATCH_PROMPT_LEAD_LINE.length, scanEnd)
  }
  if (text.startsWith(PASTED_CONTENT_OPEN_TAG, start)) {
    const tagEnd = text.slice(start, start + PASTED_CONTENT_OPEN_TAG_MAX_LENGTH).indexOf('>')
    if (tagEnd === -1) {
      return false
    }
    start = skipWhitespace(text, start + tagEnd + 1, scanEnd)
  }
  if (!text.startsWith(ORCA_DISPATCH_STATUS_PREAMBLE_PREFIX, start)) {
    return false
  }
  const snippet = text.slice(start, scanEnd)
  return (
    snippet.includes('You are a dispatched worker.') ||
    (snippet.includes(ORCA_DISPATCH_STATUS_TASK_ID_MARKER) &&
      snippet.includes(ORCA_DISPATCH_STATUS_TASK_MARKER))
  )
}

const CARRIED_CONTEXT_START_RE =
  /^\s*(?:<USER_REQUEST>\s*)?\[Conversation context carried over from an earlier agent in this chat\./i
const CARRIED_CONTEXT_END_RE =
  /\[End of prior conversation context\. Respond to the user['\u2019]s message below\.\]/i

function extractCurrentPrompt(text) {
  if (!CARRIED_CONTEXT_START_RE.test(text)) {
    return text
  }
  const endMatch = CARRIED_CONTEXT_END_RE.exec(text)
  if (!endMatch) {
    return text
  }
  return text.slice(endMatch.index + endMatch[0].length)
}

/** Skip single-segment slash commands, explicit skill calls, leading $ vars, and duplicate orchestration mentions. */
export function shouldInvokeOrchestration(text) {
  if (typeof text !== 'string') {
    return false
  }
  const currentPrompt = extractCurrentPrompt(text)
  return !/^\s*(?:\/[^/\s]+|\$\S+)(?=\s|$)/.test(currentPrompt) && !/(?:^|\s)[/$]orchestration(?=\s|$)/i.test(currentPrompt)
}

export function orchestrationInstruction(provider) {
  const token = provider === 'codex' ? '$orchestration' : '/orchestration'
  return (
    `Orca Orchestration Mode is ON. Act as an active coordinator (plan, split into discovery/execution/verification, synthesize) ` +
    `using the official Orca orchestration skill (${token}). ` +
    `For coding, debugging, audits, multi-file, or parallelizable work, dispatch independent Orca workers in parallel; ` +
    `pick lighter/faster worker models or lower effort for routine subtasks without changing main chat settings. ` +
    `Before answering, verify the diff or run relevant checks/tests (directly or via a verification worker), especially after delegating to lighter models. ` +
    `Answer directly only for quick questions or trivial 1-step edits.`
  )
}

export function formatHookOutput(provider, text) {
  if (!text) {
    return provider === 'antigravity' ? '{}' : ''
  }
  if (provider === 'codex') {
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: text
      }
    })
  }
  if (provider === 'antigravity') {
    return JSON.stringify({
      injectSteps: [{ systemMessage: { systemMessage: text } }]
    })
  }
  return ''
}
