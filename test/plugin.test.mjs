import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  ensureStateFile,
  readStateStrict,
  toggleEnabled,
  writeStateAtomic
} from '../lib/state-store.mjs'
import {
  isOrcaDispatchedWorkerPrompt,
  shouldInvokeOrchestration
} from '../lib/orchestration-logic.mjs'
import { evaluateHook } from '../scripts/hook.mjs'
import {
  GEMINI_HOOK_KEY,
  buildHookCommand,
  installCodexHookConfig,
  installGeminiHookConfig
} from '../scripts/install.mjs'
import {
  uninstallCodexHookConfig,
  uninstallGeminiHookConfig
} from '../scripts/uninstall.mjs'

describe('orchestration toggle plugin', () => {
  let dir

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orca-orch-plugin-'))
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('starts OFF, toggles atomically, and persists across reads', () => {
    const statePath = join(dir, 'state.json')
    const initial = ensureStateFile(statePath)
    assert.equal(initial.enabled, false)

    const on = toggleEnabled(statePath)
    assert.equal(on.enabled, true)
    assert.equal(readStateStrict(statePath)?.enabled, true)

    // ensureStateFile preserves existing state on reinstall.
    assert.equal(ensureStateFile(statePath).enabled, true)

    const off = toggleEnabled(statePath)
    assert.equal(off.enabled, false)
    assert.equal(readStateStrict(statePath)?.enabled, false)
  })

  it('fails closed when state or stdin is missing or corrupt', () => {
    const statePath = join(dir, 'missing.json')
    assert.equal(
      evaluateHook('codex', JSON.stringify({ session_id: 's1', prompt: 'hello' }), { statePath }),
      ''
    )
    assert.equal(
      evaluateHook(
        'antigravity',
        JSON.stringify({ conversationId: 'c1', invocationNum: 0, lastUserInput: 'hello' }),
        { statePath }
      ),
      '{}'
    )

    writeFileSync(statePath, '{broken json', 'utf8')
    assert.equal(
      evaluateHook('codex', JSON.stringify({ session_id: 's1', prompt: 'hello' }), { statePath }),
      ''
    )

    writeStateAtomic({ enabled: true, workerSessions: [], activeOrchestrationSessions: [] }, statePath)
    assert.equal(evaluateHook('codex', JSON.stringify({ prompt: 'missing session_id' }), { statePath }), '')
    assert.equal(evaluateHook('antigravity', '{bad', { statePath }), '{}')
  })

  it('injects provider-specific minimal hint when ON and nothing when OFF', () => {
    const statePath = join(dir, 'state.json')
    ensureStateFile(statePath)
    assert.equal(
      evaluateHook('codex', JSON.stringify({ session_id: 's1', prompt: 'Fix tests' }), { statePath }),
      ''
    )
    assert.equal(
      evaluateHook(
        'antigravity',
        JSON.stringify({ conversationId: 'c1', invocationNum: 0, lastUserInput: 'Fix tests' }),
        { statePath }
      ),
      '{}'
    )

    toggleEnabled(statePath)
    const codexOut = JSON.parse(
      evaluateHook('codex', JSON.stringify({ session_id: 's1', prompt: 'Fix tests' }), { statePath })
    )
    assert.equal(codexOut.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
    assert.match(codexOut.hookSpecificOutput.additionalContext, /\$orchestration/)

    const agyOut = JSON.parse(
      evaluateHook(
        'antigravity',
        JSON.stringify({ conversationId: 'c1', invocationNum: 0, lastUserInput: 'Fix tests' }),
        { statePath }
      )
    )
    assert.match(agyOut.injectSteps[0].systemMessage.systemMessage, /\/orchestration/)

    // Antigravity skips follow-up tool-loop invocations (invocationNum > 0).
    assert.equal(
      evaluateHook(
        'antigravity',
        JSON.stringify({ conversationId: 'c1', invocationNum: 2, lastUserInput: 'Fix tests' }),
        { statePath }
      ),
      '{}'
    )
  })

  it('skips slash commands, explicit skill calls, and duplicate orchestration invocations', () => {
    assert.equal(shouldInvokeOrchestration('Investigate circular bus lines'), true)
    assert.equal(shouldInvokeOrchestration('/compact'), false)
    assert.equal(shouldInvokeOrchestration('$other run'), false)
    assert.equal(shouldInvokeOrchestration('use /orchestration for this'), false)
    assert.equal(shouldInvokeOrchestration('use $ORCHESTRATION for this'), false)
  })

  it('blocks recursive activation on worker preambles, brief pointers, nested subagents, and reused worker sessions', () => {
    const statePath = join(dir, 'state.json')
    writeStateAtomic({ enabled: true, workerSessions: [], activeOrchestrationSessions: [] }, statePath)

    const preamble =
      'Please carry out this task from my Orca coordinator by following the brief I pasted below.\n<pasted_content id="1">\nYou are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour task ID is: t_1\n=== TASK ===\nDo X\n</pasted_content>'
    const briefPointer =
      'You are a worker started by Orca, the multi-agent IDE you are running in. Get your task from Orca by running `orca orchestration brief --dispatch ctx_abc123`, then follow it.'

    assert.equal(isOrcaDispatchedWorkerPrompt(preamble), true)
    assert.equal(isOrcaDispatchedWorkerPrompt(briefPointer), true)
    assert.equal(isOrcaDispatchedWorkerPrompt('Fix my app'), false)

    // First worker prompt suppresses and records ONLY the session ID (never prompt text).
    assert.equal(
      evaluateHook('codex', JSON.stringify({ session_id: 'worker-1', prompt: preamble }), { statePath }),
      ''
    )
    const afterWorker = readStateStrict(statePath)
    assert.deepEqual(afterWorker.workerSessions, ['worker-1'])
    assert.equal(JSON.stringify(afterWorker).includes('Do X'), false)

    // Subsequent turn in the same worker session stays suppressed.
    assert.equal(
      evaluateHook('codex', JSON.stringify({ session_id: 'worker-1', prompt: 'Follow-up message' }), {
        statePath
      }),
      ''
    )

    // Windows brief pointer in Antigravity blocks current and future turns.
    assert.equal(
      evaluateHook(
        'antigravity',
        JSON.stringify({ conversationId: 'agy-w1', invocationNum: 0, lastUserInput: briefPointer }),
        { statePath }
      ),
      '{}'
    )
    assert.equal(
      evaluateHook(
        'antigravity',
        JSON.stringify({ conversationId: 'agy-w1', invocationNum: 0, lastUserInput: 'Normal follow-up' }),
        { statePath }
      ),
      '{}'
    )

    // Nested Antigravity subagent is blocked by rootConversationId mismatch.
    assert.equal(
      evaluateHook(
        'antigravity',
        JSON.stringify({
          conversationId: 'sub-1',
          rootConversationId: 'root-1',
          invocationNum: 0,
          lastUserInput: 'Subtask'
        }),
        { statePath }
      ),
      '{}'
    )
  })

  it('installs and uninstalls idempotently while preserving existing hooks', () => {
    const codexPath = join(dir, 'codex-hooks.json')
    const geminiPath = join(dir, 'gemini-hooks.json')
    const backupDir = join(dir, 'backups')

    writeFileSync(
      codexPath,
      JSON.stringify({
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'C:/existing/codex-hook.cmd', timeout: 10 }] }],
          Stop: [{ hooks: [{ type: 'command', command: 'C:/existing/stop.cmd' }] }]
        }
      })
    )
    writeFileSync(
      geminiPath,
      JSON.stringify({
        'orca-status': { PreInvocation: [{ type: 'command', command: 'existing-status' }] }
      })
    )

    assert.equal(installCodexHookConfig(codexPath, { backupDir }).changed, true)
    assert.equal(installCodexHookConfig(codexPath, { backupDir }).changed, false)
    assert.equal(installGeminiHookConfig(geminiPath, { backupDir }).changed, true)
    assert.equal(installGeminiHookConfig(geminiPath, { backupDir }).changed, false)

    const installedGemini = JSON.parse(readFileSync(geminiPath, 'utf8'))
    assert.ok(installedGemini['orca-status'])
    assert.ok(installedGemini[GEMINI_HOOK_KEY])
    assert.equal(installedGemini[GEMINI_HOOK_KEY].PreInvocation[0].command.includes('"'), false)

    assert.equal(uninstallCodexHookConfig(codexPath, { backupDir }).changed, true)
    assert.equal(uninstallCodexHookConfig(codexPath, { backupDir }).changed, false)
    assert.equal(uninstallGeminiHookConfig(geminiPath, { backupDir }).changed, true)
    assert.equal(uninstallGeminiHookConfig(geminiPath, { backupDir }).changed, false)

    const restoredCodex = JSON.parse(readFileSync(codexPath, 'utf8'))
    assert.equal(restoredCodex.hooks.UserPromptSubmit.length, 1)
    assert.equal(restoredCodex.hooks.UserPromptSubmit[0].hooks[0].command, 'C:/existing/codex-hook.cmd')
    assert.equal(restoredCodex.hooks.Stop.length, 1)

    const restoredGemini = JSON.parse(readFileSync(geminiPath, 'utf8'))
    assert.deepEqual(Object.keys(restoredGemini), ['orca-status'])
  })

  it('matches cloned repo folder names with or without -plugin suffix', () => {
    const codexPath = join(dir, 'alt-codex-hooks.json')
    const geminiPath = join(dir, 'alt-gemini-hooks.json')
    const backupDir = join(dir, 'backups')
    const altRoot = join(dir, 'orca-orchestration-toggle')

    assert.equal(installCodexHookConfig(codexPath, { backupDir, pluginRoot: altRoot }).changed, true)
    assert.equal(installCodexHookConfig(codexPath, { backupDir, pluginRoot: altRoot }).changed, false)
    assert.equal(installGeminiHookConfig(geminiPath, { backupDir, pluginRoot: altRoot }).changed, true)
    assert.equal(uninstallCodexHookConfig(codexPath, { backupDir }).changed, true)
    assert.equal(uninstallGeminiHookConfig(geminiPath, { backupDir }).changed, true)
  })

  it('rejects shell metacharacters in hook paths', () => {
    assert.throws(() => buildHookCommand('antigravity', 'C:/tmp/bad&path/orca-orchestration-toggle'))
    assert.throws(() => buildHookCommand('codex', 'C:/tmp/bad(path)/orca-orchestration-toggle'))
  })

  it('supports optional one-shot ON-to-OFF transition note when enabled', () => {
    const statePath = join(dir, 'state.json')
    writeStateAtomic({ enabled: true, workerSessions: [], activeOrchestrationSessions: [] }, statePath)

    const onOut = JSON.parse(
      evaluateHook(
        'antigravity',
        JSON.stringify({ conversationId: 'c-trans', invocationNum: 0, lastUserInput: 'Start' }),
        { statePath, emitOffTransition: true }
      )
    )
    assert.match(onOut.injectSteps[0].systemMessage.systemMessage, /ON/)
    assert.deepEqual(readStateStrict(statePath).activeOrchestrationSessions, ['c-trans'])

    toggleEnabled(statePath)
    const firstOff = JSON.parse(
      evaluateHook(
        'antigravity',
        JSON.stringify({ conversationId: 'c-trans', invocationNum: 0, lastUserInput: 'Next' }),
        { statePath, emitOffTransition: true }
      )
    )
    assert.match(firstOff.injectSteps[0].systemMessage.systemMessage, /now OFF/)
    assert.deepEqual(readStateStrict(statePath).activeOrchestrationSessions, [])

    const secondOff = evaluateHook(
      'antigravity',
      JSON.stringify({ conversationId: 'c-trans', invocationNum: 0, lastUserInput: 'Third' }),
      { statePath, emitOffTransition: true }
    )
    assert.equal(secondOff, '{}')
  })
})
