import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  clearRuntimeActive,
  clearWorkerSessions,
  countWorkerSessions,
  ensureStateFile,
  hashSessionId,
  isSafeRegularFile,
  isWorkerSession,
  migrateLegacyWorkerSessions,
  readRemoteBindings,
  readRuntimeActive,
  readStateStrict,
  removeRemoteBinding,
  resolveControlScriptPath,
  saveRemoteBinding,
  setEnabled,
  setProviders,
  toggleEnabled,
  withStateLock,
  writeRuntimeActive,
  writeStateAtomic
} from '../lib/state-store.mjs'
import {
  buildBootstrapCommand,
  classifyCliFailure,
  defaultRunCliAsync,
  executeRemoteStateCommand,
  listSavedEnvironmentsAsync,
  parseFramedResponse,
  probeSavedEnvironments,
  probeSavedEnvironmentsAsync,
  sanitizeDetail
} from '../lib/remote-control.mjs'
import {
  isOrcaDispatchedWorkerPrompt,
  orchestrationInstruction,
  shouldInvokeOrchestration
} from '../lib/orchestration-logic.mjs'
import { resolveBindingForHost, resolveFocusedHostState, statusPayload } from '../main.mjs'
import { evaluateHook } from '../scripts/hook.mjs'
import {
  GEMINI_HOOK_KEY,
  approveCodexTrustEntry,
  buildHookCommand,
  checkOfficialOrchestrationSkills,
  classifyInstallStatus,
  detectEnvironment,
  detectOrcaAgents,
  hasUnsafeHookPathChars,
  installCodexHookConfig,
  installGeminiHookConfig,
  resolveNodeCommand,
  rotateBackups
} from '../scripts/install.mjs'
import {
  uninstallCodexHookConfig,
  uninstallGeminiHookConfig
} from '../scripts/uninstall.mjs'
import { checkGitUpdateStatus, parseUpdateArgs } from '../scripts/update.mjs'

describe('orchestration toggle plugin', () => {
  let dir
  let codexOrcaTranscript
  let agyOrcaArtifact

  function writeCodexTranscript(name, originator, paddingBytes = 0) {
    const transcriptPath = join(dir, name)
    const meta = {
      type: 'session_meta',
      payload: {
        originator,
        ...(paddingBytes > 0 ? { base_instructions: 'x'.repeat(paddingBytes) } : {})
      }
    }
    writeFileSync(transcriptPath, `${JSON.stringify(meta)}\n{"type":"event_msg"}\n`, 'utf8')
    return transcriptPath
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orca-orch-plugin-'))
    codexOrcaTranscript = writeCodexTranscript('codex-orca.jsonl', 'orca_desktop')
    agyOrcaArtifact = join(dir, 'agy-sessions', 'conv-1', 'artifacts')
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

  it('fails closed when runtime guard, state, or stdin is missing, stale, or mismatched', () => {
    const statePath = join(dir, 'missing.json')
    const codexPayload = JSON.stringify({
      session_id: 's1',
      prompt: 'hello',
      transcript_path: codexOrcaTranscript
    })
    const agyPayload = JSON.stringify({
      conversationId: 'c1',
      invocationNum: 0,
      lastUserInput: 'hello',
      artifactDirectoryPath: agyOrcaArtifact
    })

    // Missing runtime-active.json blocks injection even if state.json is ON.
    writeStateAtomic({ enabled: true }, statePath)
    assert.equal(evaluateHook('codex', codexPayload, { statePath, env: {} }), '')
    assert.equal(evaluateHook('antigravity', agyPayload, { statePath, env: {} }), '{}')

    // Dead PID blocks injection.
    writeRuntimeActive(statePath, { pid: 99999999, version: '0.3.0' })
    assert.equal(
      evaluateHook('codex', codexPayload, { statePath, env: {}, expectedVersion: '0.3.0' }),
      ''
    )

    // Hook/plugin version mismatch blocks injection.
    writeRuntimeActive(statePath, { pid: process.pid, version: '0.2.0' })
    assert.equal(
      evaluateHook('codex', codexPayload, { statePath, env: {}, expectedVersion: '0.3.0' }),
      ''
    )

    // clearRuntimeActive ignores mismatched PID so worker reloads cannot wipe the new worker.
    assert.equal(clearRuntimeActive(statePath, process.pid + 1), false)
    assert.ok(readRuntimeActive(statePath))
    assert.equal(clearRuntimeActive(statePath, process.pid), true)
    assert.equal(readRuntimeActive(statePath), null)

    // Active runtime still fails closed on missing/corrupt state or invalid stdin.
    writeRuntimeActive(statePath)
    rmSync(statePath, { force: true })
    assert.equal(evaluateHook('codex', codexPayload, { statePath, env: {} }), '')
    assert.equal(evaluateHook('antigravity', agyPayload, { statePath, env: {} }), '{}')

    writeFileSync(statePath, '{broken json', 'utf8')
    assert.equal(evaluateHook('codex', codexPayload, { statePath, env: {} }), '')

    writeStateAtomic({ enabled: true }, statePath)
    assert.equal(
      evaluateHook(
        'codex',
        JSON.stringify({ prompt: 'missing session_id', transcript_path: codexOrcaTranscript }),
        { statePath, env: {} }
      ),
      ''
    )
    assert.equal(evaluateHook('antigravity', '{bad', { statePath, env: {} }), '{}')
  })

  it('isolates hooks to Orca sessions and handles large Codex session_meta headers', () => {
    const statePath = join(dir, 'state.json')
    writeStateAtomic({ enabled: true }, statePath)
    writeRuntimeActive(statePath)

    // Standalone Codex originators must never receive injections.
    for (const originator of ['Codex Desktop', 'codex-tui', 'openbot', 'T3 Code']) {
      const path = writeCodexTranscript(`standalone-${originator.replace(/\W+/g, '_')}.jsonl`, originator)
      assert.equal(
        evaluateHook(
          'codex',
          JSON.stringify({ session_id: 's1', prompt: 'Fix tests', transcript_path: path }),
          { statePath, env: {} }
        ),
        ''
      )
    }
    assert.equal(
      evaluateHook('codex', JSON.stringify({ session_id: 's1', prompt: 'Fix tests' }), {
        statePath,
        env: {}
      }),
      ''
    )

    // Large Orca Codex session_meta line (>50KB) still parses and injects cleanly.
    const largeTranscript = writeCodexTranscript('codex-orca-large.jsonl', 'orca_desktop', 60000)
    const largeOut = JSON.parse(
      evaluateHook(
        'codex',
        JSON.stringify({ session_id: 's-large', prompt: 'Fix tests', transcript_path: largeTranscript }),
        { statePath, env: {} }
      )
    )
    assert.match(largeOut.hookSpecificOutput.additionalContext, /\$orchestration/)

    // Standalone Antigravity app/CLI paths must never receive injections.
    for (const artifactPath of [
      join(dir, '.gemini', 'antigravity', 'brain', 'chat-1'),
      join(dir, '.gemini', 'antigravity-cli', 'chat-2')
    ]) {
      assert.equal(
        evaluateHook(
          'antigravity',
          JSON.stringify({
            conversationId: 'c1',
            invocationNum: 0,
            lastUserInput: 'Fix tests',
            artifactDirectoryPath: artifactPath
          }),
          { statePath, env: {} }
        ),
        '{}'
      )
    }

    // Orca terminal env unlocks injection even without rollout/agy-sessions paths.
    const termCodex = JSON.parse(
      evaluateHook('codex', JSON.stringify({ session_id: 'term-1', prompt: 'Fix tests' }), {
        statePath,
        env: { ORCA_PANE_KEY: 'pane-1' }
      })
    )
    assert.match(termCodex.hookSpecificOutput.additionalContext, /\$orchestration/)
    const termAgy = JSON.parse(
      evaluateHook(
        'antigravity',
        JSON.stringify({ conversationId: 'term-2', invocationNum: 0, lastUserInput: 'Fix tests' }),
        { statePath, env: { ORCA_AGENT_PANE: '1' } }
      )
    )
    assert.match(termAgy.injectSteps[0].systemMessage.systemMessage, /\/orchestration/)
  })

  it('injects provider-specific minimal hint when ON and nothing when OFF', () => {
    const statePath = join(dir, 'state.json')
    ensureStateFile(statePath)
    writeRuntimeActive(statePath)
    const codexPayload = JSON.stringify({
      session_id: 's1',
      prompt: 'Fix tests',
      transcript_path: codexOrcaTranscript
    })
    const agyPayload = JSON.stringify({
      conversationId: 'c1',
      invocationNum: 0,
      lastUserInput: 'Fix tests',
      artifactDirectoryPath: agyOrcaArtifact
    })

    assert.equal(evaluateHook('codex', codexPayload, { statePath, env: {} }), '')
    assert.equal(evaluateHook('antigravity', agyPayload, { statePath, env: {} }), '{}')

    toggleEnabled(statePath)
    const codexOut = JSON.parse(evaluateHook('codex', codexPayload, { statePath, env: {} }))
    assert.equal(codexOut.hookSpecificOutput.hookEventName, 'UserPromptSubmit')
    assert.match(codexOut.hookSpecificOutput.additionalContext, /\$orchestration/)
    assert.match(codexOut.hookSpecificOutput.additionalContext, /active coordinator/i)

    const agyOut = JSON.parse(evaluateHook('antigravity', agyPayload, { statePath, env: {} }))
    assert.match(agyOut.injectSteps[0].systemMessage.systemMessage, /\/orchestration/)
    assert.match(agyOut.injectSteps[0].systemMessage.systemMessage, /active coordinator/i)

    // Instruction itself requires verifying the diff or running checks/tests before answering.
    for (const [provider, tokenRe] of [
      ['codex', /\$orchestration/],
      ['antigravity', /\/orchestration/]
    ]) {
      const instruction = orchestrationInstruction(provider)
      assert.match(instruction, tokenRe)
      assert.match(instruction, /active coordinator/i)
      assert.match(instruction, /verify the diff/i)
      assert.match(instruction, /checks\/tests/i)
    }

    // Antigravity skips follow-up tool-loop invocations (invocationNum > 0).
    assert.equal(
      evaluateHook(
        'antigravity',
        JSON.stringify({
          conversationId: 'c1',
          invocationNum: 2,
          lastUserInput: 'Fix tests',
          artifactDirectoryPath: agyOrcaArtifact
        }),
        { statePath, env: {} }
      ),
      '{}'
    )
  })

  it('skips slash commands, explicit skill calls, and duplicate orchestration invocations', () => {
    assert.equal(shouldInvokeOrchestration('Investigate circular bus lines'), true)
    assert.equal(shouldInvokeOrchestration('/api/orders retorna 500'), true)
    assert.equal(shouldInvokeOrchestration('/etc/hosts'), true)
    assert.equal(shouldInvokeOrchestration('/compact'), false)
    assert.equal(shouldInvokeOrchestration('/compact now'), false)
    assert.equal(shouldInvokeOrchestration('/orchestration fix'), false)
    assert.equal(shouldInvokeOrchestration('$other run'), false)
    assert.equal(shouldInvokeOrchestration('$HOME'), false)
    assert.equal(shouldInvokeOrchestration('$orchestration'), false)
    assert.equal(shouldInvokeOrchestration('use /orchestration for this'), false)
    assert.equal(shouldInvokeOrchestration('use $ORCHESTRATION for this'), false)

    // Provider switch handoff history mentioning $orchestration must not suppress the new turn.
    const carriedOn =
      '[Conversation context carried over from an earlier agent in this chat.\nPrior turn cited $orchestration and /orchestration.\n[End of prior conversation context. Respond to the user’s message below.]\n\nAnswer in one line whether mode is ON.'
    assert.equal(shouldInvokeOrchestration(carriedOn), true)

    const carriedPath =
      '[Conversation context carried over from an earlier agent in this chat.\nPrior context.\n[End of prior conversation context. Respond to the user’s message below.]\n\n/api/orders retorna 500'
    assert.equal(shouldInvokeOrchestration(carriedPath), true)

    const carriedHosts =
      '[Conversation context carried over from an earlier agent in this chat.\nPrior context.\n[End of prior conversation context. Respond to the user’s message below.]\n\n/etc/hosts'
    assert.equal(shouldInvokeOrchestration(carriedHosts), true)

    const carriedSlash =
      "[Conversation context carried over from an earlier agent in this chat.\nPrior context.\n[End of prior conversation context. Respond to the user's message below.]\n\n/compact"
    assert.equal(shouldInvokeOrchestration(carriedSlash), false)

    const carriedExplicit =
      '[Conversation context carried over from an earlier agent in this chat.\nPrior context.\n[End of prior conversation context. Respond to the user’s message below.]\n\nUse /orchestration for this.'
    assert.equal(shouldInvokeOrchestration(carriedExplicit), false)
  })

  it('stores hashed worker markers separately from enabled state so concurrent toggles cannot race', () => {
    const statePath = join(dir, 'state.json')
    writeStateAtomic({ enabled: true }, statePath)
    writeRuntimeActive(statePath)

    const preamble =
      'Please carry out this task from my Orca coordinator by following the brief I pasted below.\n<pasted_content id="1">\nYou are working inside Orca, a multi-agent IDE. You are a dispatched worker.\nYour task ID is: t_1\n=== TASK ===\nSECRET_TASK_TEXT\n</pasted_content>'
    const briefPointer =
      'You are a worker started by Orca, the multi-agent IDE you are running in. Get your task from Orca by running `orca orchestration brief --dispatch ctx_abc123`, then follow it.'

    assert.equal(isOrcaDispatchedWorkerPrompt(preamble), true)
    assert.equal(isOrcaDispatchedWorkerPrompt(briefPointer), true)
    assert.equal(isOrcaDispatchedWorkerPrompt('Fix my app'), false)

    // Worker prompt writes a hashed marker without touching state.json.
    const beforeStateRaw = readFileSync(statePath, 'utf8')
    assert.equal(
      evaluateHook(
        'codex',
        JSON.stringify({
          session_id: 'worker-1',
          prompt: preamble,
          transcript_path: codexOrcaTranscript
        }),
        { statePath, env: {} }
      ),
      ''
    )
    assert.equal(readFileSync(statePath, 'utf8'), beforeStateRaw)
    assert.equal(isWorkerSession('worker-1', statePath), true)
    assert.equal(countWorkerSessions(statePath), 1)
    assert.equal(
      readdirSync(join(dir, 'worker-sessions')).includes(hashSessionId('worker-1')),
      true
    )
    assert.equal(readdirSync(join(dir, 'worker-sessions')).includes('worker-1'), false)

    // Follow-up turn stays blocked even after toggle changes.
    toggleEnabled(statePath)
    toggleEnabled(statePath)
    assert.equal(
      evaluateHook(
        'codex',
        JSON.stringify({
          session_id: 'worker-1',
          prompt: 'Follow-up message',
          transcript_path: codexOrcaTranscript
        }),
        { statePath, env: {} }
      ),
      ''
    )

    // Windows brief pointer in Antigravity blocks current and future turns.
    assert.equal(
      evaluateHook(
        'antigravity',
        JSON.stringify({
          conversationId: 'agy-w1',
          invocationNum: 0,
          lastUserInput: briefPointer,
          artifactDirectoryPath: agyOrcaArtifact
        }),
        { statePath, env: {} }
      ),
      '{}'
    )
    assert.equal(
      evaluateHook(
        'antigravity',
        JSON.stringify({
          conversationId: 'agy-w1',
          invocationNum: 0,
          lastUserInput: 'Normal follow-up',
          artifactDirectoryPath: agyOrcaArtifact
        }),
        { statePath, env: {} }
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
          lastUserInput: 'Subtask',
          artifactDirectoryPath: agyOrcaArtifact
        }),
        { statePath, env: {} }
      ),
      '{}'
    )

    // Escape hatch for false positives.
    assert.equal(clearWorkerSessions(statePath), 2)
    assert.equal(countWorkerSessions(statePath), 0)
    assert.equal(isWorkerSession('worker-1', statePath), false)
  })

  it('migrates legacy workerSessions arrays from v0.1.0 state.json while preserving enabled state', () => {
    const statePath = join(dir, 'state.json')
    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        enabled: true,
        updatedAt: '2026-12-30T00:00:00.000Z',
        workerSessions: ['legacy-worker-id'],
        activeOrchestrationSessions: ['unused-id']
      })
    )
    assert.equal(migrateLegacyWorkerSessions(statePath), 1)
    assert.equal(isWorkerSession('legacy-worker-id', statePath), true)
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(statePath, 'utf8'))).sort(), [
      'enabled',
      'updatedAt',
      'version'
    ])
    assert.equal(readStateStrict(statePath)?.enabled, true)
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

  it('matches cloned repo folder names, quotes POSIX spaces, and rejects Windows shell metacharacters', () => {
    const codexPath = join(dir, 'alt-codex-hooks.json')
    const geminiPath = join(dir, 'alt-gemini-hooks.json')
    const backupDir = join(dir, 'backups')
    const altRoot = join(dir, 'orca-orchestration-toggle')

    assert.equal(installCodexHookConfig(codexPath, { backupDir, pluginRoot: altRoot }).changed, true)
    assert.equal(installCodexHookConfig(codexPath, { backupDir, pluginRoot: altRoot }).changed, false)
    assert.equal(installGeminiHookConfig(geminiPath, { backupDir, pluginRoot: altRoot }).changed, true)
    assert.equal(uninstallCodexHookConfig(codexPath, { backupDir }).changed, true)
    assert.equal(uninstallGeminiHookConfig(geminiPath, { backupDir }).changed, true)

    assert.throws(() =>
      buildHookCommand('antigravity', 'C:/tmp/bad&path/orca-orchestration-toggle', { platform: 'win32' })
    )
    assert.throws(() =>
      buildHookCommand('codex', 'C:/tmp/bad(path)/orca-orchestration-toggle', { platform: 'win32' })
    )
    assert.equal(hasUnsafeHookPathChars('C:/tmp/%COMSPEC%/orca-orchestration-toggle'), true)
    assert.equal(hasUnsafeHookPathChars('C:/tmp/a!b/orca-orchestration-toggle'), true)
    assert.throws(() =>
      buildHookCommand('codex', 'C:/tmp/%COMSPEC%/orca-orchestration-toggle', { platform: 'win32' })
    )
    assert.throws(() =>
      buildHookCommand('antigravity', 'C:/tmp/a!b/orca-orchestration-toggle', { platform: 'win32' })
    )
    assert.equal(
      buildHookCommand('codex', '/tmp/a;id/orca-orchestration-toggle', {
        platform: 'linux',
        nodeExecPath: '/usr/bin/node'
      }),
      "/usr/bin/node '/tmp/a;id/orca-orchestration-toggle/scripts/hook.mjs' codex"
    )
    assert.equal(
      buildHookCommand('codex', '/tmp/$(id)/orca-orchestration-toggle', {
        platform: 'linux',
        nodeExecPath: '/usr/bin/node'
      }),
      "/usr/bin/node '/tmp/$(id)/orca-orchestration-toggle/scripts/hook.mjs' codex"
    )
    assert.equal(
      buildHookCommand('codex', "/tmp/a'b/orca-orchestration-toggle", {
        platform: 'linux',
        nodeExecPath: '/usr/bin/node'
      }),
      "/usr/bin/node '/tmp/a'\\''b/orca-orchestration-toggle/scripts/hook.mjs' codex"
    )
    assert.equal(resolveNodeCommand('linux', '/opt/$HOME/node'), "'/opt/$HOME/node'")
    const posixCmd = buildHookCommand('codex', '/Users/test user/orca-orchestration-toggle', {
      platform: 'darwin',
      nodeExecPath: '/opt/homebrew/bin/node'
    })
    assert.equal(posixCmd, "/opt/homebrew/bin/node '/Users/test user/orca-orchestration-toggle/scripts/hook.mjs' codex")
    const winFallback = buildHookCommand('antigravity', 'C:/tools/orca-orchestration-toggle', {
      platform: 'win32',
      nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe'
    })
    assert.equal(winFallback, 'node C:/tools/orca-orchestration-toggle/scripts/hook.mjs antigravity')
  })

  it('rotates backups and detects official orchestration skill paths', () => {
    const backupDir = join(dir, 'rotate')
    mkdirSync(backupDir, { recursive: true })
    for (let i = 0; i < 8; i += 1) {
      writeFileSync(join(backupDir, `codex-hooks.json.2026-01-0${i + 1}.bak`), `v${i}`)
    }
    rotateBackups(backupDir, 'codex-hooks.json', 5)
    assert.equal(readdirSync(backupDir).length, 5)

    const fakeHome = join(dir, 'home')
    const codexSkill = join(fakeHome, '.agents', 'skills', 'orchestration', 'SKILL.md')
    mkdirSync(join(fakeHome, '.agents', 'skills', 'orchestration'), { recursive: true })
    writeFileSync(codexSkill, '---\nname: orchestration\n---')
    const check = checkOfficialOrchestrationSkills(fakeHome)
    assert.equal(check.codex, true)
    assert.equal(check.antigravity, false)
  })

  it('quotes Windows paths with spaces without altering clean paths', () => {
    const clean = buildHookCommand('codex', 'C:/Users/alice/orca-orchestration-toggle', {
      platform: 'win32',
      nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe'
    })
    assert.equal(clean, 'node C:/Users/alice/orca-orchestration-toggle/scripts/hook.mjs codex')

    const spaced = buildHookCommand('antigravity', 'C:/Users/Joao Silva/orca-orchestration-toggle', {
      platform: 'win32',
      nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe'
    })
    assert.equal(
      spaced,
      'node "C:/Users/Joao Silva/orca-orchestration-toggle/scripts/hook.mjs" antigravity'
    )
    assert.equal(spaced.startsWith('node '), true)
    assert.equal(spaced.endsWith(' antigravity'), true)
  })

  it('preserves selected providers across toggles and suppresses unselected hooks', () => {
    const statePath = join(dir, 'state.json')
    writeRuntimeActive(statePath)
    ensureStateFile(statePath)
    setProviders(['antigravity'], statePath)
    toggleEnabled(statePath)
    assert.deepEqual(readStateStrict(statePath)?.providers, ['antigravity'])

    const codexOut = evaluateHook(
      'codex',
      JSON.stringify({ session_id: 's1', prompt: 'hello', transcript_path: codexOrcaTranscript }),
      { statePath, env: {} }
    )
    assert.equal(codexOut, '')

    const agyOut = JSON.parse(
      evaluateHook(
        'antigravity',
        JSON.stringify({
          conversationId: 'c1',
          invocationNum: 0,
          lastUserInput: 'hello',
          artifactDirectoryPath: agyOrcaArtifact
        }),
        { statePath, env: {} }
      )
    )
    assert.match(agyOut.injectSteps[0].systemMessage.systemMessage, /\/orchestration/)

    // Toggling OFF and back ON keeps provider scope intact.
    toggleEnabled(statePath)
    toggleEnabled(statePath)
    assert.deepEqual(readStateStrict(statePath)?.providers, ['antigravity'])
  })

  it('detects agents outside PATH and distinguishes complete vs partial installs', () => {
    const fakeHome = join(dir, 'John Doe')
    const agyManaged = join(fakeHome, 'AppData', 'Local', 'agy', 'bin', 'agy.exe')
    const codexManaged = join(fakeHome, '.codex', '.sandbox-bin', 'codex.exe')
    const existing = new Set([
      agyManaged,
      codexManaged,
      join(fakeHome, '.codex'),
      join(fakeHome, '.gemini', 'config')
    ])
    const envInfo = detectEnvironment({
      platform: 'win32',
      home: fakeHome,
      env: {
        LOCALAPPDATA: join(fakeHome, 'AppData', 'Local'),
        APPDATA: join(fakeHome, 'AppData', 'Roaming')
      },
      nodeOnPath: 'v24.19.0',
      orcaBin: 'C:/Orca/orca.exe',
      findOnPath: () => null,
      existsSync: (target) => existing.has(target)
    })
    assert.equal(envInfo.providers.codex.available, true)
    assert.equal(envInfo.providers.codex.source, 'managed')
    assert.equal(envInfo.providers.antigravity.available, true)
    assert.equal(envInfo.providers.antigravity.source, 'managed')

    const complete = classifyInstallStatus({
      selectedProviders: ['antigravity'],
      nodeOnPath: true,
      runtimeStatus: 'active',
      orcaPluginInstalled: true,
      providers: {
        codex: { available: false, hookInstalled: false, skillInstalled: false },
        antigravity: {
          available: true,
          hookInstalled: true,
          hooksJsonValid: true,
          skillInstalled: true
        }
      }
    })
    assert.equal(complete.status, 'complete')
    assert.deepEqual(complete.reasons, [])

    const partial = classifyInstallStatus({
      selectedProviders: ['codex', 'antigravity'],
      nodeOnPath: true,
      runtimeStatus: 'active',
      orcaPluginInstalled: true,
      providers: {
        codex: {
          available: true,
          hookInstalled: true,
          hooksJsonValid: true,
          skillInstalled: false,
          trustStatus: 'untrusted'
        },
        antigravity: {
          available: true,
          hookInstalled: true,
          hooksJsonValid: true,
          skillInstalled: true
        }
      }
    })
    assert.equal(partial.status, 'partial')
    assert.equal(partial.reasons.some((r) => r.includes('skill missing')), true)
    assert.equal(partial.reasons.some((r) => r.includes('trust is untrusted')), true)
  })

  it('never claims remote activation when focused workspace is remote or unconfirmed', async () => {
    const makeOrca = (context, workspaces) => ({
      host: {
        has: () => true,
        call: async (method) => {
          if (method === 'workspace.readContext') return context
          if (method === 'workspace.list') return { workspaces }
          throw new Error(`unexpected ${method}`)
        }
      }
    })

    const remoteHost = await resolveFocusedHostState(
      makeOrca({ workspaceId: 'ws-ssh' }, [{ id: 'ws-ssh', hostId: 'ssh:workbox' }])
    )
    assert.deepEqual(remoteHost, { scope: 'remote', hostId: 'ssh:workbox' })
    const remoteBtn = statusPayload(true, [], remoteHost)
    assert.equal(remoteBtn.text, 'Orchestration: ON (local)')
    assert.equal(remoteBtn.tone, 'warning')
    assert.match(remoteBtn.tooltip, /ssh:workbox/)

    // Missing focused row (e.g. paired remote server gap) stays conservatively "unknown".
    const unknownHost = await resolveFocusedHostState(
      makeOrca({ workspaceId: 'ws-paired' }, [{ id: 'ws-other', hostId: 'local' }])
    )
    assert.deepEqual(unknownHost, { scope: 'unknown', hostId: null })
    const unknownBtn = statusPayload(true, [], unknownHost)
    assert.equal(unknownBtn.text, 'Orchestration: ON (local)')
    assert.equal(unknownBtn.tone, 'warning')

    // Local workspace or local project-group folder (hostId null) renders normal ON.
    const localHost = await resolveFocusedHostState(
      makeOrca({ workspaceId: 'ws-local' }, [{ id: 'ws-local', hostId: null }])
    )
    assert.deepEqual(localHost, { scope: 'local', hostId: 'local' })
    assert.equal(statusPayload(true, [], localHost).text, 'Orchestration: ON')
    assert.equal(statusPayload(true, [], localHost).tone, 'accent')
    assert.equal(statusPayload(false, [], remoteHost).text, 'Orchestration: OFF')
  })

  it('recognizes Orca-reported agents outside PATH without flagging complete without skill/hook', () => {
    const fakeHome = join(dir, 'Remote User')
    const orcaInfo = detectOrcaAgents('C:/Orca/orca.exe', {
      runCli: (_bin, args) => {
        if (args[1] === 'installed') {
          return {
            status: 0,
            stdout: JSON.stringify({
              result: { agents: [{ id: 'antigravity', name: 'Antigravity', default: false }] }
            })
          }
        }
        return {
          status: 0,
          stdout: JSON.stringify({
            result: {
              statuses: [
                {
                  agent: 'antigravity',
                  state: 'installed',
                  configPath: join(fakeHome, '.gemini', 'config', 'hooks.json'),
                  managedHooksPresent: true
                }
              ]
            }
          })
        }
      }
    })
    const envInfo = detectEnvironment({
      platform: 'win32',
      home: fakeHome,
      env: { LOCALAPPDATA: join(fakeHome, 'AppData', 'Local'), APPDATA: join(fakeHome, 'AppData', 'Roaming') },
      nodeOnPath: 'v24.19.0',
      orcaBin: 'C:/Orca/orca.exe',
      orcaAgents: orcaInfo,
      findOnPath: () => null,
      existsSync: () => false
    })
    assert.equal(envInfo.providers.antigravity.available, true)
    assert.equal(envInfo.providers.antigravity.source, 'orca_runtime')
    assert.equal(envInfo.providers.antigravity.orcaManagedHook.state, 'installed')

    // Orca listing alone must NOT mark the provider COMPLETE without skill + hook.
    const summary = classifyInstallStatus({
      selectedProviders: ['antigravity'],
      nodeOnPath: true,
      runtimeStatus: 'active',
      orcaPluginInstalled: true,
      providers: {
        antigravity: {
          available: envInfo.providers.antigravity.available,
          hookInstalled: false,
          hooksJsonValid: true,
          skillInstalled: false
        }
      }
    })
    assert.equal(summary.status, 'not_ready')
    assert.equal(summary.reasons.some((r) => r.includes('hook missing')), true)
    assert.equal(summary.reasons.some((r) => r.includes('skill missing')), true)
  })

  it('stores explicit remote bindings separately and controls server state via scripts/state.mjs safely', () => {
    const statePath = join(dir, 'state.json')
    ensureStateFile(statePath)
    setProviders(['codex', 'antigravity'], statePath)
    const runtime = writeRuntimeActive(statePath, { hostName: 'HOME-PC', version: '1.2.0' })

    // Remote bindings stay in remote-bindings.json and never pollute state.json.
    saveRemoteBinding(
      'unconfirmed',
      {
        environment: 'home-pc',
        label: 'Home PC',
        expectedHostId: runtime.hostId,
        expectedHostName: 'HOME-PC'
      },
      statePath
    )
    assert.deepEqual(Object.keys(readStateStrict(statePath)).sort(), [
      'enabled',
      'providers',
      'updatedAt',
      'version'
    ])
    assert.equal(readRemoteBindings(statePath).unconfirmed.environment, 'home-pc')
    assert.equal(
      resolveBindingForHost({ scope: 'unknown', hostId: null }, readRemoteBindings(statePath))
        ?.binding.environment,
      'home-pc'
    )

    // Bootstrap command delegates directly to installed scripts/state.mjs (no duplicated logic).
    const nonce = 'a1b2c3d4e5f6'
    const cmd = buildBootstrapCommand(
      ['--set', 'on', '--expect-host-id', runtime.hostId, '--expect-version-major', '1'],
      nonce,
      { statePathOverride: statePath }
    )
    assert.equal(cmd.includes('$'), false)
    const run = spawnSync('node', ['-e', cmd.slice('node -e "'.length, -1)], { encoding: 'utf8' })
    const parsed = parseFramedResponse(run.stdout.split(/\r?\n/), nonce)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.enabled, true)
    assert.equal(parsed.hostId, runtime.hostId)
    assert.equal(readStateStrict(statePath)?.enabled, true)
    assert.deepEqual(readStateStrict(statePath)?.providers, ['codex', 'antigravity'])

    // Explicit host identity mismatch must refuse mutation.
    const mismatch = spawnSync(
      process.execPath,
      [
        resolveControlScriptPath(),
        '--set',
        'off',
        '--expect-host-id',
        'host_wrong_machine',
        '--nonce',
        'deadbeef0001',
        '--state-path',
        statePath
      ],
      { encoding: 'utf8' }
    )
    const mismatchJson = parseFramedResponse(mismatch.stdout.split(/\r?\n/), 'deadbeef0001')
    assert.equal(mismatchJson.ok, false)
    assert.equal(mismatchJson.error, 'host_identity_mismatch')
    assert.equal(readStateStrict(statePath)?.enabled, true)

    // Version major mismatch must refuse mutation.
    const verMismatch = spawnSync(
      process.execPath,
      [
        resolveControlScriptPath(),
        '--set',
        'off',
        '--expect-version-major',
        '2',
        '--nonce',
        'deadbeef0002',
        '--state-path',
        statePath
      ],
      { encoding: 'utf8' }
    )
    const verJson = parseFramedResponse(verMismatch.stdout.split(/\r?\n/), 'deadbeef0002')
    assert.equal(verJson.ok, false)
    assert.equal(verJson.error, 'version_incompatible')
    assert.equal(readStateStrict(statePath)?.enabled, true)

    // Explicit set OFF is idempotent (calling twice stays OFF) and preserves providers.
    setEnabled(false, statePath)
    setEnabled(false, statePath)
    assert.equal(readStateStrict(statePath)?.enabled, false)
    assert.deepEqual(readStateStrict(statePath)?.providers, ['codex', 'antigravity'])
    assert.equal(removeRemoteBinding('unconfirmed', statePath), true)
    assert.deepEqual(readRemoteBindings(statePath), {})
  })

  it('handles wrapped terminal output, closes only its ephemeral handle, and fails safely on errors', async () => {
    // 80-col wrapped JSON inside terminal.tail still parses cleanly.
    const wrapped = parseFramedResponse(
      [
        'PS C:\\> node -e "..."',
        'ORCH_BEGIN_abc123',
        '{"ok":true,"enabled":true,"hostId":"host_12345678","ver',
        'sion":"1.2.0"}',
        'ORCH_END_abc123'
      ],
      'abc123'
    )
    assert.deepEqual(wrapped, {
      ok: true,
      enabled: true,
      hostId: 'host_12345678',
      version: '1.2.0'
    })

    const closedHandles = []
    const binding = {
      environment: 'home-pc',
      label: 'Home PC',
      expectedHostId: 'host_expected_1'
    }

    // Success path closes exact ephemeral handle and confirms enabled === true.
    let capturedNonce = ''
    const okRes = await executeRemoteStateCommand({
      orcaBin: 'orca',
      environment: 'home-pc',
      action: 'set',
      desiredEnabled: true,
      binding,
      localVersion: '1.2.0',
      sleepFn: async () => {},
      runCli: (_bin, args) => {
        if (args[1] === 'create') {
          const cmd = args[args.indexOf('--command') + 1]
          const b64 = /Buffer\.from\('([A-Za-z0-9+/=]+)'/.exec(cmd)?.[1] ?? ''
          const decoded = Buffer.from(b64, 'base64').toString('utf8')
          capturedNonce = /const n="([a-f0-9]+)"/.exec(decoded)?.[1] ?? ''
          return { status: 0, stdout: JSON.stringify({ result: { terminal: { handle: 'term_eph_1' } } }) }
        }
        if (args[1] === 'read') {
          return {
            status: 0,
            stdout: JSON.stringify({
              result: {
                terminal: {
                  status: 'exited',
                  tail: [
                    `ORCH_BEGIN_${capturedNonce}`,
                    JSON.stringify({ ok: true, enabled: true, hostId: 'host_expected_1', version: '1.2.0' }),
                    `ORCH_END_${capturedNonce}`
                  ]
                }
              }
            })
          }
        }
        if (args[1] === 'close') {
          closedHandles.push(args[args.indexOf('--terminal') + 1])
          return { status: 0, stdout: '{}' }
        }
        return { status: 1, stdout: '' }
      }
    })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.enabled, true)
    assert.deepEqual(closedHandles, ['term_eph_1'])

    // Identity mismatch from server must reject even if terminal exits 0.
    let mismatchNonce = ''
    const badHostRes = await executeRemoteStateCommand({
      orcaBin: 'orca',
      environment: 'home-pc',
      action: 'set',
      desiredEnabled: true,
      binding,
      localVersion: '1.2.0',
      sleepFn: async () => {},
      runCli: (_bin, args) => {
        if (args[1] === 'create') {
          const cmd = args[args.indexOf('--command') + 1]
          const b64 = /Buffer\.from\('([A-Za-z0-9+/=]+)'/.exec(cmd)?.[1] ?? ''
          const decoded = Buffer.from(b64, 'base64').toString('utf8')
          mismatchNonce = /const n="([a-f0-9]+)"/.exec(decoded)?.[1] ?? ''
          return { status: 0, stdout: JSON.stringify({ result: { terminal: { handle: 'term_eph_bad' } } }) }
        }
        if (args[1] === 'read') {
          return {
            status: 0,
            stdout: JSON.stringify({
              result: {
                terminal: {
                  status: 'exited',
                  tail: [
                    `ORCH_BEGIN_${mismatchNonce}`,
                    JSON.stringify({ ok: true, enabled: true, hostId: 'host_other', version: '1.2.0' }),
                    `ORCH_END_${mismatchNonce}`
                  ]
                }
              }
            })
          }
        }
        return { status: 0, stdout: '{}' }
      }
    })
    assert.equal(badHostRes.ok, false)
    assert.equal(badHostRes.error, 'host_identity_mismatch')

    // Unconfirmed echoed state (asked ON, got OFF) must fail confirmation.
    let confirmNonce = ''
    const badConfirmRes = await executeRemoteStateCommand({
      orcaBin: 'orca',
      environment: 'home-pc',
      action: 'set',
      desiredEnabled: true,
      binding,
      localVersion: '1.2.0',
      sleepFn: async () => {},
      runCli: (_bin, args) => {
        if (args[1] === 'create') {
          const cmd = args[args.indexOf('--command') + 1]
          const b64 = /Buffer\.from\('([A-Za-z0-9+/=]+)'/.exec(cmd)?.[1] ?? ''
          const decoded = Buffer.from(b64, 'base64').toString('utf8')
          confirmNonce = /const n="([a-f0-9]+)"/.exec(decoded)?.[1] ?? ''
          return { status: 0, stdout: JSON.stringify({ result: { terminal: { handle: 'term_eph_c' } } }) }
        }
        if (args[1] === 'read') {
          return {
            status: 0,
            stdout: JSON.stringify({
              result: {
                terminal: {
                  status: 'exited',
                  tail: [
                    `ORCH_BEGIN_${confirmNonce}`,
                    JSON.stringify({ ok: true, enabled: false, hostId: 'host_expected_1', version: '1.2.0' }),
                    `ORCH_END_${confirmNonce}`
                  ]
                }
              }
            })
          }
        }
        return { status: 0, stdout: '{}' }
      }
    })
    assert.equal(badConfirmRes.ok, false)
    assert.equal(badConfirmRes.error, 'confirmation_failed')

    // Timeout path closes ONLY its exact handle and returns remote_timeout.
    const timeoutClosed = []
    const timeoutRes = await executeRemoteStateCommand({
      orcaBin: 'orca',
      environment: 'home-pc',
      action: 'status',
      binding,
      localVersion: '1.2.0',
      timeoutMs: 1,
      sleepFn: async () => {},
      runCli: (_bin, args) => {
        if (args[1] === 'create') {
          return { status: 0, stdout: JSON.stringify({ result: { terminal: { handle: 'term_eph_2' } } }) }
        }
        if (args[1] === 'read') {
          return { status: 0, stdout: JSON.stringify({ result: { terminal: { status: 'running', tail: [] } } }) }
        }
        if (args[1] === 'close') {
          timeoutClosed.push(args[args.indexOf('--terminal') + 1])
          return { status: 0, stdout: '{}' }
        }
        return { status: 1, stdout: '' }
      }
    })
    assert.equal(timeoutRes.ok, false)
    assert.equal(timeoutRes.error, 'remote_timeout')
    assert.deepEqual(timeoutClosed, ['term_eph_2'])

    // Button states show unavailable honestly.
    const naBtn = statusPayload(false, [], { scope: 'remote', hostId: 'runtime:pc' }, {
      status: 'unavailable',
      error: 'host_identity_mismatch',
      label: 'Home PC'
    })
    assert.equal(naBtn.text, 'Orchestration: N/A (Home PC)')
    assert.equal(naBtn.tone, 'warning')
    assert.match(naBtn.tooltip, /host_identity_mismatch/)

    const remoteOnBtn = statusPayload(false, [], { scope: 'remote', hostId: 'runtime:pc' }, {
      status: 'ok',
      enabled: true,
      version: '1.2.0',
      label: 'Home PC'
    })
    assert.equal(remoteOnBtn.text, 'Orchestration: ON (Home PC)')
    assert.equal(remoteOnBtn.tone, 'accent')
  })

  it('classifies CLI failures without hiding causes, redacts secrets, and retries with remote worktree', async () => {
    assert.equal(
      sanitizeDetail('failed connecting via orca://pair?code=SECRET123&authToken=TOK999'),
      'failed connecting via orca://pair?[redacted]'
    )
    assert.equal(
      classifyCliFailure({ status: null, error: { code: 'ETIMEDOUT' } }).error,
      'cli_timeout'
    )
    assert.equal(
      classifyCliFailure({ status: null, error: { code: 'ENOENT', message: 'missing orca' } }).error,
      'cli_spawn_failed'
    )
    assert.equal(
      classifyCliFailure({
        status: 1,
        stdout: JSON.stringify({ error: { code: 'not_permitted', message: 'pairing lacks grant' } })
      }).error,
      'remote_permission_denied'
    )
    assert.equal(
      classifyCliFailure({
        status: 1,
        stdout: JSON.stringify({ error: { code: 'invalid_argument', message: 'Unknown Orca server' } })
      }).error,
      'remote_invalid_argument'
    )

    // Falls back once to first remote worktree when server requires --worktree.
    const calls = []
    let worktreeNonce = ''
    const fallbackRes = await executeRemoteStateCommand({
      orcaBin: 'orca',
      environment: 'pc de casa',
      action: 'status',
      localVersion: '1.2.1',
      sleepFn: async () => {},
      runCli: (_bin, args) => {
        calls.push(args)
        if (args[1] === 'create' && !args.includes('--worktree')) {
          return {
            status: 1,
            stdout: JSON.stringify({ error: { code: 'invalid_params', message: 'No active worktree' } })
          }
        }
        if (args[0] === 'worktree' && args[1] === 'list') {
          return {
            status: 0,
            stdout: JSON.stringify({ result: { worktrees: [{ id: 'wt-1' }] } })
          }
        }
        if (args[1] === 'create' && args.includes('--worktree')) {
          const cmd = args[args.indexOf('--command') + 1]
          const b64 = /Buffer\.from\('([A-Za-z0-9+/=]+)'/.exec(cmd)?.[1] ?? ''
          worktreeNonce = /const n="([a-f0-9]+)"/.exec(Buffer.from(b64, 'base64').toString('utf8'))?.[1] ?? ''
          return { status: 0, stdout: JSON.stringify({ result: { terminal: { handle: 'term_wt_1' } } }) }
        }
        if (args[1] === 'read') {
          return {
            status: 0,
            stdout: JSON.stringify({
              result: {
                terminal: {
                  status: 'exited',
                  tail: [
                    `ORCH_BEGIN_${worktreeNonce}`,
                    JSON.stringify({ ok: true, enabled: false, providers: null, providersMode: 'auto_all', hostId: 'host_pc_1', version: '1.2.1' }),
                    `ORCH_END_${worktreeNonce}`
                  ]
                }
              }
            })
          }
        }
        return { status: 0, stdout: '{}' }
      }
    })
    assert.equal(fallbackRes.ok, true)
    assert.equal(fallbackRes.providersMode, 'auto_all')
    assert.equal(calls.some((c) => c[0] === 'terminal' && c[1] === 'create' && c.includes('id:wt-1')), true)

    // Long diagnostic tooltip stays within Orca's 256-char limit.
    const longNa = statusPayload(false, [], { scope: 'remote', hostId: 'runtime:pc' }, {
      status: 'unavailable',
      error: 'remote_invalid_argument',
      detail: 'x'.repeat(300),
      label: 'PC Casa'
    })
    assert.equal(longNa.tooltip.length <= 256, true)
    assert.match(longNa.tooltip, /remote_invalid_argument/)
  })

  it('reports providersMode auto_all for legacy state.json with providers omitted', () => {
    const statePath = join(dir, 'legacy-state.json')
    writeFileSync(statePath, JSON.stringify({ version: 1, enabled: false, updatedAt: null }))
    writeRuntimeActive(statePath, { version: '1.2.1' })
    const out = spawnSync(
      process.execPath,
      [resolveControlScriptPath(), '--status', '--state-path', statePath],
      { encoding: 'utf8' }
    )
    const json = JSON.parse(out.stdout)
    assert.equal(json.ok, true)
    assert.equal(json.providers, null)
    assert.equal(json.providersMode, 'auto_all')
  })

  it('hardens bootstrap script verification, nonce validation, control chars, and unconfirmed multi-server guard', async () => {
    // Reject invalid nonce and control characters in environment/worktree.
    assert.throws(() => buildBootstrapCommand(['--status'], 'bad;nonce'))
    const ctrlEnv = await executeRemoteStateCommand({
      orcaBin: 'orca',
      environment: 'home\npc',
      action: 'status'
    })
    assert.equal(ctrlEnv.ok, false)
    assert.equal(ctrlEnv.error, 'environment_not_configured')

    const badNonce = spawnSync(
      process.execPath,
      [resolveControlScriptPath(), '--status', '--nonce', 'not-a-hex-nonce'],
      { encoding: 'utf8' }
    )
    assert.equal(JSON.parse(badNonce.stdout).ok, false)

    // Bootstrap refuses tampered controlScript pointing outside an orchestration-toggle package.
    const fakeStatePath = join(dir, 'tampered-state.json')
    const evilScript = join(dir, 'evil', 'scripts', 'state.mjs')
    mkdirSync(join(dir, 'evil', 'scripts'), { recursive: true })
    writeFileSync(evilScript, 'console.log("PWNED")', 'utf8')
    writeRuntimeActive(fakeStatePath, { controlScript: evilScript })
    const tamperedCmd = buildBootstrapCommand(['--status'], 'abcd1234ef56', {
      statePathOverride: fakeStatePath
    })
    const tamperedRun = spawnSync(
      'node',
      ['-e', tamperedCmd.slice('node -e "'.length, -1)],
      { encoding: 'utf8' }
    )
    const tamperedParsed = parseFramedResponse(tamperedRun.stdout.split(/\r?\n/), 'abcd1234ef56')
    assert.equal(tamperedParsed.ok, false)
    assert.equal(tamperedParsed.error, 'control_script_invalid')
    assert.equal(tamperedRun.stdout.includes('PWNED'), false)

    // Unconfirmed binding MUST refuse automatic targeting when multiple paired servers exist.
    const bindings = {
      unconfirmed: {
        environment: 'home-pc',
        label: 'Home PC',
        expectedHostId: 'host_pc_1'
      }
    }
    assert.equal(
      resolveBindingForHost({ scope: 'unknown', hostId: null }, bindings, { savedEnvironmentCount: 1 })
        ?.ambiguous,
      undefined
    )
    assert.equal(
      resolveBindingForHost({ scope: 'unknown', hostId: null }, bindings, { savedEnvironmentCount: 2 })
        ?.ambiguous,
      true
    )

    // Ownership-verified lock removes its own lock and rejects symlinks as regular state files.
    const lockState = join(dir, 'lock-state.json')
    writeStateAtomic({ enabled: false }, lockState)
    withStateLock(lockState, () => {
      assert.equal(isSafeRegularFile(join(dir, 'state.lock')), true)
    })
    assert.equal(isSafeRegularFile(join(dir, 'state.lock')), false)

    // Symlink check: skip gracefully if OS forbids unprivileged symlinks on Windows.
    const linkTarget = join(dir, 'real.json')
    const linkPath = join(dir, 'link.json')
    writeFileSync(linkTarget, '{"version":1,"enabled":true}', 'utf8')
    let symlinkCreated = false
    try {
      symlinkSync(linkTarget, linkPath, 'file')
      symlinkCreated = true
    } catch {
      symlinkCreated = false
    }
    if (symlinkCreated) {
      assert.equal(isSafeRegularFile(linkPath), false)
      assert.equal(readStateStrict(linkPath), null)
    }
  })

  it('supports async CLI execution for environments, remote commands, and failure normalization', async () => {
    // listSavedEnvironmentsAsync parses valid output and fails closed to [] when missing or non-zero.
    assert.deepEqual(await listSavedEnvironmentsAsync(''), [])
    assert.deepEqual(
      await listSavedEnvironmentsAsync('orca', async () => ({ status: 1, stdout: '', stderr: 'fail' })),
      []
    )
    assert.deepEqual(
      await listSavedEnvironmentsAsync('orca', async () => ({
        status: 0,
        stdout: JSON.stringify({ result: { environments: [{ name: 'home-pc' }] } })
      })),
      [{ name: 'home-pc' }]
    )

    // executeRemoteStateCommand awaits async runCli across create, --worktree retry, read, and exact close.
    const calls = []
    const closedHandles = []
    let nonce = ''
    const asyncRes = await executeRemoteStateCommand({
      orcaBin: 'orca',
      environment: 'home-pc',
      action: 'set',
      desiredEnabled: true,
      binding: { environment: 'home-pc', label: 'Home PC', expectedHostId: 'host_async_1' },
      localVersion: '1.2.5',
      sleepFn: async () => {},
      runCli: async (_bin, args) => {
        calls.push(args)
        if (args[0] === 'terminal' && args[1] === 'create' && !args.includes('--worktree')) {
          return {
            status: 1,
            stdout: JSON.stringify({ error: { code: 'invalid_params', message: 'No active worktree' } })
          }
        }
        if (args[0] === 'worktree' && args[1] === 'list') {
          return { status: 0, stdout: JSON.stringify({ result: { worktrees: [{ id: 'wt-async-1' }] } }) }
        }
        if (args[0] === 'terminal' && args[1] === 'create' && args.includes('--worktree')) {
          const cmd = args[args.indexOf('--command') + 1]
          const b64 = /Buffer\.from\('([A-Za-z0-9+/=]+)'/.exec(cmd)?.[1] ?? ''
          nonce = /const n="([a-f0-9]+)"/.exec(Buffer.from(b64, 'base64').toString('utf8'))?.[1] ?? ''
          return { status: 0, stdout: JSON.stringify({ result: { terminal: { handle: 'term_async_1' } } }) }
        }
        if (args[0] === 'terminal' && args[1] === 'read') {
          return {
            status: 0,
            stdout: JSON.stringify({
              result: {
                terminal: {
                  status: 'exited',
                  tail: [
                    `ORCH_BEGIN_${nonce}`,
                    JSON.stringify({ ok: true, enabled: true, hostId: 'host_async_1', version: '1.2.5' }),
                    `ORCH_END_${nonce}`
                  ]
                }
              }
            })
          }
        }
        if (args[0] === 'terminal' && args[1] === 'close') {
          closedHandles.push(args[args.indexOf('--terminal') + 1])
          return { status: 0, stdout: '{}' }
        }
        return { status: 1, stdout: '' }
      }
    })
    assert.equal(asyncRes.ok, true)
    assert.equal(asyncRes.enabled, true)
    assert.equal(calls.some((c) => c[0] === 'terminal' && c[1] === 'create' && c.includes('id:wt-async-1')), true)
    assert.deepEqual(closedHandles, ['term_async_1'])

    // defaultRunCliAsync drops execFile's wrapper error on numeric non-zero exits (no argv leak).
    const nonZero = await defaultRunCliAsync(process.execPath, [
      '-e',
      'process.stderr.write("boom"); process.exit(2)',
      '--',
      '--worktree'
    ])
    assert.equal(nonZero.status, 2)
    assert.equal(nonZero.stderr, 'boom')
    assert.equal(nonZero.error, null)
    assert.equal(classifyCliFailure(nonZero).error, 'remote_unreachable')

    // Missing executable preserves ENOENT and maps to cli_spawn_failed.
    const missing = await defaultRunCliAsync(join(dir, 'missing-orca-bin-does-not-exist'), ['--version'])
    assert.equal(missing.error?.code, 'ENOENT')
    assert.equal(classifyCliFailure(missing).error, 'cli_spawn_failed')
  })

  it('hardens trust table updates, environment probes, and bootstrap checks', async () => {
    const configPath = join(dir, 'codex-config.toml')
    const backupDir = join(dir, 'trust-backups')
    const info = { key: 'user:my_hook', currentHash: 'sha256:new' }

    // Ignores matching hash inside a different table and updates exact section in place (preserving CRLF).
    writeFileSync(
      configPath,
      "[hooks.state.'other']\r\ntrusted_hash = \"sha256:new\"\r\n\r\n[hooks.state.'user:my_hook']\r\ntrusted_hash = \"sha256:old\" # keep\r\n",
      'utf8'
    )
    assert.equal(approveCodexTrustEntry(configPath, info, backupDir).changed, true)
    const updated = readFileSync(configPath, 'utf8')
    assert.equal(updated.includes('\r\n'), true)
    assert.equal((updated.match(/\[hooks\.state\.'user:my_hook'\]/g) ?? []).length, 1)
    assert.match(updated, /trusted_hash = "sha256:new" # keep/)
    assert.equal(approveCodexTrustEntry(configPath, info, backupDir).changed, false)

    // LF file preserves LF when updated in place.
    const lfConfigPath = join(dir, 'codex-config-lf.toml')
    writeFileSync(lfConfigPath, "[hooks.state.'user:my_hook']\ntrusted_hash = \"sha256:old\"\n", 'utf8')
    assert.equal(approveCodexTrustEntry(lfConfigPath, info, backupDir).changed, true)
    const updatedLf = readFileSync(lfConfigPath, 'utf8')
    assert.equal(updatedLf.includes('\r\n'), false)
    assert.equal(updatedLf, "[hooks.state.'user:my_hook']\ntrusted_hash = \"sha256:new\"\n")

    // probeSavedEnvironments / probeSavedEnvironmentsAsync fail closed with { ok: false }.
    for (const [run, expectedError] of [
      [() => ({ status: 1, stdout: '', stderr: 'boom' }), 'environment_list_failed'],
      [() => ({ status: 0, stdout: '{bad json' }), 'environment_list_invalid_json'],
      [() => ({ status: 1, stdout: '', error: { code: 'ETIMEDOUT' } }), 'cli_timeout']
    ]) {
      const syncProbe = probeSavedEnvironments('orca', run)
      assert.equal(syncProbe.ok, false)
      assert.equal(syncProbe.error, expectedError)
      const asyncProbe = await probeSavedEnvironmentsAsync('orca', async () => run())
      assert.equal(asyncProbe.ok, false)
      assert.equal(asyncProbe.error, expectedError)
    }

    // Decoded bootstrap loader trims ORCA_ORCHESTRATION_TOGGLE_STATE and checks isFile() on package files.
    const bootstrap = buildBootstrapCommand(['--status'], 'a1b2c3d4e5f6')
    const b64 = /Buffer\.from\('([A-Za-z0-9+/=]+)'/.exec(bootstrap)?.[1] ?? ''
    const decoded = Buffer.from(b64, 'base64').toString('utf8')
    assert.match(decoded, /ORCA_ORCHESTRATION_TOGGLE_STATE\|\|''\)\.trim\(\)/)
    assert.match(decoded, /!mfst\.isFile\(\)\|\|mfst\.isSymbolicLink\(\)/)
    assert.match(decoded, /!sfst\.isFile\(\)\|\|sfst\.isSymbolicLink\(\)/)
  })

  it('parses update flags and rejects non-git folders safely', () => {
    assert.deepEqual(parseUpdateArgs(['--check', '--skip-tests']), {
      checkOnly: true,
      skipTests: true,
      approveOrcaPlugin: false
    })
    assert.throws(() => parseUpdateArgs(['--unknown-flag']))
    assert.deepEqual(checkGitUpdateStatus(dir), { ok: false, reason: 'not_a_git_repo' })
  })
})
