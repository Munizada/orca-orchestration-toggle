import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import {
  clearRuntimeActive,
  clearWorkerSessions,
  countWorkerSessions,
  ensureStateFile,
  hashSessionId,
  isWorkerSession,
  migrateLegacyWorkerSessions,
  readRuntimeActive,
  readStateStrict,
  setProviders,
  toggleEnabled,
  writeRuntimeActive,
  writeStateAtomic
} from '../lib/state-store.mjs'
import {
  isOrcaDispatchedWorkerPrompt,
  shouldInvokeOrchestration
} from '../lib/orchestration-logic.mjs'
import { resolveFocusedHostState, statusPayload } from '../main.mjs'
import { evaluateHook } from '../scripts/hook.mjs'
import {
  GEMINI_HOOK_KEY,
  buildHookCommand,
  checkOfficialOrchestrationSkills,
  classifyInstallStatus,
  detectEnvironment,
  installCodexHookConfig,
  installGeminiHookConfig,
  rotateBackups
} from '../scripts/install.mjs'
import {
  uninstallCodexHookConfig,
  uninstallGeminiHookConfig
} from '../scripts/uninstall.mjs'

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

    const agyOut = JSON.parse(evaluateHook('antigravity', agyPayload, { statePath, env: {} }))
    assert.match(agyOut.injectSteps[0].systemMessage.systemMessage, /\/orchestration/)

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
    assert.equal(shouldInvokeOrchestration('/compact'), false)
    assert.equal(shouldInvokeOrchestration('$other run'), false)
    assert.equal(shouldInvokeOrchestration('use /orchestration for this'), false)
    assert.equal(shouldInvokeOrchestration('use $ORCHESTRATION for this'), false)

    // Provider switch handoff history mentioning $orchestration must not suppress the new turn.
    const carriedOn =
      '[Conversation context carried over from an earlier agent in this chat.\nPrior turn cited $orchestration and /orchestration.\n[End of prior conversation context. Respond to the user’s message below.]\n\nAnswer in one line whether mode is ON.'
    assert.equal(shouldInvokeOrchestration(carriedOn), true)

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
})
