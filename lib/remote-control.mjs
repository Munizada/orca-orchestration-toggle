import { execFile, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { promisify } from 'node:util'
import { PLUGIN_VERSION } from './state-store.mjs'

const DEFAULT_TIMEOUT_MS = 12000
const CLI_TIMEOUT_MS = 15000
const CLI_MAX_BUFFER_BYTES = 2 * 1024 * 1024
const POLL_INTERVAL_MS = 250
const execFileAsync = promisify(execFile)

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

export function sanitizeDetail(raw) {
  if (!raw || typeof raw !== 'string') {
    return ''
  }
  return raw
    .replace(/orca:\/\/pair\?[^\s"']+/gi, 'orca://pair?[redacted]')
    .replace(/(authToken|token|password|secret|pairing[-_]?code)=([^\s&"']+)/gi, '$1=[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180)
}

export function classifyCliFailure(res, fallbackCode = 'remote_unreachable') {
  const errCode = res?.error && typeof res.error === 'object' ? res.error.code : null
  if (errCode === 'ETIMEDOUT') {
    return {
      ok: false,
      error: 'cli_timeout',
      detail: 'Orca CLI call timed out before the server responded.'
    }
  }
  if (errCode === 'ENOENT') {
    return {
      ok: false,
      error: 'cli_spawn_failed',
      detail: sanitizeDetail(res?.error?.message || 'Orca CLI executable could not be started.')
    }
  }
  let parsedCode = ''
  let parsedMessage = ''
  if (res?.stdout) {
    try {
      const parsed = JSON.parse(res.stdout)
      parsedCode = String(parsed?.error?.code ?? parsed?.code ?? '').trim()
      parsedMessage = String(parsed?.error?.message ?? parsed?.message ?? '').trim()
    } catch {
      parsedMessage = res.stdout
    }
  }
  const combined = `${parsedCode} ${parsedMessage} ${res?.stderr ?? ''} ${res?.error?.message ?? ''}`.trim()
  const detail = sanitizeDetail(parsedMessage || res?.stderr || res?.error?.message || `exit ${res?.status ?? '?'}`)
  if (/not_permitted|consent_required|unauthorized|permission|forbidden|grant/i.test(combined)) {
    return { ok: false, error: 'remote_permission_denied', detail, cliCode: parsedCode || null }
  }
  if (/worktree|no_active_workspace|workspace_required/i.test(combined)) {
    return { ok: false, error: 'remote_worktree_required', detail, cliCode: parsedCode || null }
  }
  if (/invalid_argument|unknown_orca_server|unknown orca server|not found|unknown flag|unrecognized/i.test(combined)) {
    return { ok: false, error: 'remote_invalid_argument', detail, cliCode: parsedCode || null }
  }
  if (/timed?\s*out|etimedout/i.test(combined)) {
    return { ok: false, error: 'cli_timeout', detail, cliCode: parsedCode || null }
  }
  return { ok: false, error: fallbackCode, detail, cliCode: parsedCode || null }
}

function defaultRunCli(orcaBin, args) {
  const res = spawnSync(orcaBin, args, { encoding: 'utf8', timeout: CLI_TIMEOUT_MS })
  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
    error: res.error ?? null
  }
}

export async function defaultRunCliAsync(orcaBin, args) {
  try {
    const { stdout, stderr } = await execFileAsync(orcaBin, args, {
      encoding: 'utf8',
      timeout: CLI_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: CLI_MAX_BUFFER_BYTES
    })
    return {
      status: 0,
      stdout: String(stdout ?? '').trim(),
      stderr: String(stderr ?? '').trim(),
      error: null
    }
  } catch (err) {
    const isTimeout =
      err?.code === 'ETIMEDOUT' ||
      err?.code === 'Killed' ||
      (err?.killed === true && err?.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
    const isNumericExit = typeof err?.code === 'number' && !isTimeout
    // Drop execFile's "Command failed: <argv>" wrapper on normal exits to avoid matching CLI flags in classifyCliFailure.
    const normalizedError = isNumericExit
      ? null
      : isTimeout
        ? Object.assign(new Error(err?.message || 'Orca CLI timed out.'), err, { code: 'ETIMEDOUT' })
        : err ?? null
    return {
      status: isNumericExit ? err.code : 1,
      stdout: String(err?.stdout ?? '').trim(),
      stderr: String(err?.stderr ?? '').trim(),
      error: normalizedError
    }
  }
}

/**
 * Tiny shell-agnostic loader: only locates scripts/state.mjs from runtime-active.json
 * and delegates locking, validation, and atomic writes to the installed server script.
 * Note: Base64 is strictly for cross-shell quoting safety (PowerShell/cmd/sh), NOT a security boundary.
 */
export function buildBootstrapCommand(scriptArgs, nonce, options = {}) {
  if (!/^[a-f0-9]{8,32}$/i.test(String(nonce ?? ''))) {
    throw new Error('Invalid nonce format.')
  }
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
    `const sp=${statePathOverride ? JSON.stringify(statePathOverride) : "(process.env.ORCA_ORCHESTRATION_TOGGLE_STATE||'').trim()||p.join(os.homedir(),'.orca','orchestration-toggle','state.json')"};`,
    "const rp=p.join(p.dirname(sp),'runtime-active.json');",
    'try{',
    "if(!fs.existsSync(rp))return out({ok:false,error:'plugin_inactive'});",
    "const rst=fs.lstatSync(rp);if(!rst.isFile()||rst.isSymbolicLink())return out({ok:false,error:'runtime_metadata_invalid'});",
    "const m=JSON.parse(fs.readFileSync(rp,'utf8'));",
    "const s=typeof m.controlScript==='string'?m.controlScript:'';",
    "if(!s||!/[\\\\/]scripts[\\\\/]state\\.mjs$/i.test(s)||!fs.existsSync(s))return out({ok:false,error:'control_script_missing'});",
    "const st=fs.lstatSync(s);if(!st.isFile()||st.isSymbolicLink())return out({ok:false,error:'control_script_invalid'});",
    "const real=fs.realpathSync(s),root=p.dirname(p.dirname(real));",
    "const mf=p.join(root,'orca-plugin.json'),sf=p.join(root,'lib','state-store.mjs');",
    "if(!fs.existsSync(mf)||!fs.existsSync(sf))return out({ok:false,error:'control_script_invalid'});",
    "const mfst=fs.lstatSync(mf),sfst=fs.lstatSync(sf);if(!mfst.isFile()||mfst.isSymbolicLink()||!sfst.isFile()||sfst.isSymbolicLink())return out({ok:false,error:'control_script_invalid'});",
    "const md=JSON.parse(fs.readFileSync(mf,'utf8'));if(md.id!=='orchestration-toggle')return out({ok:false,error:'control_script_invalid'});",
    `const r=cp.spawnSync(process.execPath,[real,...${JSON.stringify(finalArgs)}],{encoding:'utf8',timeout:6000});`,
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

function parseSavedEnvironmentsProbe(res) {
  if (!res || res.status !== 0 || !res.stdout) {
    const failure = classifyCliFailure(res, 'environment_list_failed')
    return { ok: false, error: failure.error, detail: failure.detail }
  }
  try {
    const parsed = JSON.parse(res.stdout)
    if (parsed?.ok === false) {
      const failure = classifyCliFailure(res, 'environment_list_failed')
      return { ok: false, error: failure.error, detail: failure.detail }
    }
    const rows = parsed?.result?.environments ?? parsed?.environments
    if (!Array.isArray(rows)) {
      return { ok: false, error: 'environment_list_invalid_response', detail: 'Missing environments array.' }
    }
    return { ok: true, environments: rows }
  } catch {
    return { ok: false, error: 'environment_list_invalid_json', detail: sanitizeDetail(res.stdout) }
  }
}

export function probeSavedEnvironments(orcaBin, runCli = defaultRunCli) {
  if (!orcaBin) {
    return { ok: false, error: 'orca_cli_missing', detail: 'Orca CLI executable not found.' }
  }
  return parseSavedEnvironmentsProbe(runCli(orcaBin, ['environment', 'list', '--json']))
}

export async function probeSavedEnvironmentsAsync(orcaBin, runCli = defaultRunCliAsync) {
  if (!orcaBin) {
    return { ok: false, error: 'orca_cli_missing', detail: 'Orca CLI executable not found.' }
  }
  return parseSavedEnvironmentsProbe(await runCli(orcaBin, ['environment', 'list', '--json']))
}

export function listSavedEnvironments(orcaBin, runCli = defaultRunCli) {
  const probe = probeSavedEnvironments(orcaBin, runCli)
  return probe.ok ? probe.environments : []
}

export async function listSavedEnvironmentsAsync(orcaBin, runCli = defaultRunCliAsync) {
  const probe = await probeSavedEnvironmentsAsync(orcaBin, runCli)
  return probe.ok ? probe.environments : []
}

function parseFirstRemoteWorktree(res) {
  if (!res || res.status !== 0 || !res.stdout) {
    return null
  }
  try {
    const parsed = JSON.parse(res.stdout)
    const first = parsed?.result?.worktrees?.[0]
    return typeof first?.id === 'string' && first.id ? `id:${first.id}` : null
  } catch {
    return null
  }
}

export function resolveFirstRemoteWorktree(orcaBin, environment, runCli = defaultRunCli) {
  return parseFirstRemoteWorktree(
    runCli(orcaBin, ['worktree', 'list', '--environment', environment, '--limit', '1', '--json'])
  )
}

async function resolveFirstRemoteWorktreeAsync(orcaBin, environment, runCli = defaultRunCliAsync) {
  return parseFirstRemoteWorktree(
    await runCli(orcaBin, ['worktree', 'list', '--environment', environment, '--limit', '1', '--json'])
  )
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
    runCli = defaultRunCliAsync,
    sleepFn = sleep,
    statePathOverride = null
  } = options

  if (!orcaBin) {
    return { ok: false, error: 'orca_cli_missing' }
  }
  if (!environment || typeof environment !== 'string' || /[\r\n\0]/.test(environment)) {
    return { ok: false, error: 'environment_not_configured' }
  }
  if (worktreeSelector !== null && (typeof worktreeSelector !== 'string' || /[\r\n\0]/.test(worktreeSelector))) {
    return { ok: false, error: 'invalid_worktree_selector' }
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

  const createWithWorktree = (selector) => {
    const args = [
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
    if (selector) {
      args.push('--worktree', selector)
    }
    return runCli(orcaBin, args)
  }

  let created = await createWithWorktree(worktreeSelector)
  if (created.status !== 0 || !created.stdout) {
    const failure = classifyCliFailure(created, 'remote_unreachable')
    // Retry once with the first remote worktree if the server had no active worktree context.
    if (!worktreeSelector && failure.error === 'remote_worktree_required') {
      const fallbackWorktree = await resolveFirstRemoteWorktreeAsync(orcaBin, environment, runCli)
      if (fallbackWorktree) {
        created = await createWithWorktree(fallbackWorktree)
        if (created.status !== 0 || !created.stdout) {
          return classifyCliFailure(created, 'remote_unreachable')
        }
      } else {
        return failure
      }
    } else {
      return failure
    }
  }

  let handle = null
  try {
    const parsed = JSON.parse(created.stdout)
    if (parsed?.ok === false) {
      return classifyCliFailure(created, 'remote_unreachable')
    }
    handle = parsed?.result?.terminal?.handle ?? null
  } catch {
    return {
      ok: false,
      error: 'invalid_create_response',
      detail: sanitizeDetail(created.stdout)
    }
  }
  if (!handle) {
    return { ok: false, error: 'missing_terminal_handle' }
  }

  try {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const readRes = await runCli(orcaBin, [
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
            return {
              ok: false,
              error: 'remote_command_failed',
              detail: sanitizeDetail(tail.slice(-4).join(' '))
            }
          }
        } catch {
          // Keep polling until timeout.
        }
      }
      await sleepFn(POLL_INTERVAL_MS)
    }
    return {
      ok: false,
      error: 'remote_timeout',
      detail: 'Timed out waiting for confirmation; remote state may have changed. Click to re-check status.'
    }
  } finally {
    // Close ONLY the exact ephemeral terminal handle created by this invocation.
    const closeTab = await runCli(orcaBin, [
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
      await runCli(orcaBin, [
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
