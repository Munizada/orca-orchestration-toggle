import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { PLUGIN_VERSION } from './state-store.mjs'

const DEFAULT_TIMEOUT_MS = 10000
const POLL_INTERVAL_MS = 250

export function majorVersion(version) {
  const match = /^(\d+)/.exec(String(version ?? ''))
  return match ? Number(match[1]) : null
}

export function isCompatibleVersion(localVersion, remoteVersion) {
  const localMajor = majorVersion(localVersion)
  const remoteMajor = majorVersion(remoteVersion)
  return localMajor !== null && remoteMajor !== null && localMajor === remoteMajor
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

function defaultRunCli(orcaBin, args) {
  const res = spawnSync(orcaBin, args, { encoding: 'utf8', timeout: 8000 })
  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
    error: res.error ?? null
  }
}

/**
 * Tiny shell-agnostic loader: only locates scripts/state.mjs from runtime-active.json
 * and delegates locking, validation, and atomic writes to the installed server script.
 * Base64 keeps the command free of quotes, $, &, |, and spaces across PowerShell/cmd/sh.
 */
export function buildBootstrapCommand(scriptArgs, nonce, options = {}) {
  const statePathOverride = options.statePathOverride ?? null
  const finalArgs = statePathOverride
    ? [...scriptArgs, '--state-path', statePathOverride, '--nonce', nonce]
    : [...scriptArgs, '--nonce', nonce]
  const loaderSource = [
    '(()=>{',
    "const fs=require('fs'),p=require('path'),os=require('os'),cp=require('child_process');",
    `const n=${JSON.stringify(nonce)};`,
    `const b='ORCH_'+'BEGIN_'+n,e='ORCH_'+'END_'+n;`,
    "const out=(o)=>process.stdout.write(b+'\\n'+JSON.stringify(o)+'\\n'+e+'\\n');",
    `const sp=${statePathOverride ? JSON.stringify(statePathOverride) : "process.env.ORCA_ORCHESTRATION_TOGGLE_STATE||p.join(os.homedir(),'.orca','orchestration-toggle','state.json')"};`,
    "const rp=p.join(p.dirname(sp),'runtime-active.json');",
    'try{',
    "if(!fs.existsSync(rp))return out({ok:false,error:'plugin_inactive'});",
    "const m=JSON.parse(fs.readFileSync(rp,'utf8'));",
    "const s=typeof m.controlScript==='string'?m.controlScript:'';",
    "if(!s||!/[\\\\/]scripts[\\\\/]state\\.mjs$/i.test(s)||!fs.existsSync(s))return out({ok:false,error:'control_script_missing'});",
    `const r=cp.spawnSync(process.execPath,[s,...${JSON.stringify(finalArgs)}],{encoding:'utf8',timeout:6000});`,
    'if(r.stdout&&r.stdout.includes(e))process.stdout.write(r.stdout);',
    "else out({ok:false,error:'control_exec_failed'});",
    "}catch{out({ok:false,error:'remote_bootstrap_error'});}",
    '})()'
  ].join('')
  const encoded = Buffer.from(loaderSource, 'utf8').toString('base64')
  return `node -e "eval(Buffer.from('${encoded}','base64').toString())"`
}

export function parseFramedResponse(tailLines, nonce) {
  if (!Array.isArray(tailLines) || !nonce) {
    return null
  }
  const begin = `ORCH_BEGIN_${nonce}`
  const end = `ORCH_END_${nonce}`
  const joined = tailLines.join('\n').replace(/\r/g, '')
  const startIdx = joined.lastIndexOf(begin)
  if (startIdx === -1) {
    return null
  }
  const endIdx = joined.indexOf(end, startIdx + begin.length)
  if (endIdx === -1) {
    return null
  }
  // Remove terminal wrap newlines inserted inside single-line JSON output.
  const rawJson = joined.slice(startIdx + begin.length, endIdx).replace(/\s*\n\s*/g, '').trim()
  if (!rawJson) {
    return null
  }
  try {
    return JSON.parse(rawJson)
  } catch {
    return null
  }
}

export function listSavedEnvironments(orcaBin, runCli = defaultRunCli) {
  if (!orcaBin) {
    return []
  }
  const res = runCli(orcaBin, ['environment', 'list', '--json'])
  if (res.status !== 0 || !res.stdout) {
    return []
  }
  try {
    const parsed = JSON.parse(res.stdout)
    const rows = parsed?.result?.environments ?? parsed?.environments ?? []
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}

export async function executeRemoteStateCommand(options) {
  const {
    orcaBin,
    environment,
    worktreeSelector = null,
    action,
    desiredEnabled = null,
    binding = null,
    localVersion = PLUGIN_VERSION,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    runCli = defaultRunCli,
    sleepFn = sleep,
    statePathOverride = null
  } = options

  if (!orcaBin) {
    return { ok: false, error: 'orca_cli_missing' }
  }
  if (!environment) {
    return { ok: false, error: 'environment_not_configured' }
  }
  if (action !== 'status' && action !== 'set') {
    return { ok: false, error: 'invalid_action' }
  }
  if (action === 'set' && typeof desiredEnabled !== 'boolean') {
    return { ok: false, error: 'invalid_target' }
  }
  if (action === 'set' && !binding?.expectedHostId) {
    return { ok: false, error: 'host_identity_unconfigured' }
  }

  const nonce = randomBytes(6).toString('hex')
  const scriptArgs =
    action === 'status'
      ? ['--status']
      : ['--set', desiredEnabled ? 'on' : 'off']
  if (binding?.expectedHostId) {
    scriptArgs.push('--expect-host-id', binding.expectedHostId)
  }
  if (binding?.expectedHostName) {
    scriptArgs.push('--expect-host-name', binding.expectedHostName)
  }
  const localMajor = majorVersion(localVersion)
  if (localMajor !== null) {
    scriptArgs.push('--expect-version-major', String(localMajor))
  }
  const command = buildBootstrapCommand(scriptArgs, nonce, { statePathOverride })

  const createArgs = [
    'terminal',
    'create',
    '--environment',
    environment,
    '--title',
    'orch-toggle-sync',
    '--command',
    command,
    '--json'
  ]
  if (worktreeSelector) {
    createArgs.push('--worktree', worktreeSelector)
  }

  const created = runCli(orcaBin, createArgs)
  if (created.status !== 0 || !created.stdout) {
    return { ok: false, error: 'remote_unreachable' }
  }

  let handle = null
  try {
    const parsed = JSON.parse(created.stdout)
    handle = parsed?.result?.terminal?.handle ?? null
  } catch {
    return { ok: false, error: 'invalid_create_response' }
  }
  if (!handle) {
    return { ok: false, error: 'missing_terminal_handle' }
  }

  try {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const readRes = runCli(orcaBin, [
        'terminal',
        'read',
        '--environment',
        environment,
        '--terminal',
        handle,
        '--limit',
        '200',
        '--json'
      ])
      if (readRes.status === 0 && readRes.stdout) {
        try {
          const parsedRead = JSON.parse(readRes.stdout)
          const tail = parsedRead?.result?.terminal?.tail ?? []
          const response = parseFramedResponse(tail, nonce)
          if (response) {
            if (!response.ok) {
              return response
            }
            if (binding?.expectedHostId && response.hostId !== binding.expectedHostId) {
              return { ...response, ok: false, error: 'host_identity_mismatch' }
            }
            if (!isCompatibleVersion(localVersion, response.version)) {
              return { ...response, ok: false, error: 'version_incompatible' }
            }
            if (action === 'set' && response.enabled !== desiredEnabled) {
              return { ...response, ok: false, error: 'confirmation_failed' }
            }
            return response
          }
          if (parsedRead?.result?.terminal?.status === 'exited') {
            return { ok: false, error: 'remote_command_failed' }
          }
        } catch {
          // Keep polling until timeout.
        }
      }
      await sleepFn(POLL_INTERVAL_MS)
    }
    return { ok: false, error: 'remote_timeout' }
  } finally {
    // Close ONLY the exact ephemeral terminal handle created by this invocation.
    const closeTab = runCli(orcaBin, [
      'terminal',
      'close',
      '--environment',
      environment,
      '--terminal',
      handle,
      '--tab',
      '--json'
    ])
    if (closeTab.status !== 0) {
      runCli(orcaBin, [
        'terminal',
        'close',
        '--environment',
        environment,
        '--terminal',
        handle,
        '--json'
      ])
    }
  }
}
