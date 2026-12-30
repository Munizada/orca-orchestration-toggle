import { spawn, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_STATE_DIR,
  PLUGIN_VERSION,
  ensureStateFile,
  resolveStatePath
} from '../lib/state-store.mjs'

export const GEMINI_HOOK_KEY = 'orca-orchestration-toggle'
export const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export const MAX_BACKUPS_PER_LABEL = 5

const LEGACY_MARKERS = [
  'orca-orchestration-toggle-plugin/scripts/hook.mjs',
  'orca-orchestration-toggle/scripts/hook.mjs'
]

export function normalizedHookScriptPath(pluginRoot = PLUGIN_ROOT) {
  return join(pluginRoot, 'scripts', 'hook.mjs').replaceAll('\\', '/')
}

export function isOurHookCommand(command, pluginRoot = PLUGIN_ROOT) {
  if (typeof command !== 'string' || !command) {
    return false
  }
  const normalized = command.replaceAll('\\', '/').toLowerCase()
  const exact = normalizedHookScriptPath(pluginRoot).toLowerCase()
  return normalized.includes(exact) || LEGACY_MARKERS.some((marker) => normalized.includes(marker))
}

export function hasSpacesInPath(targetPath) {
  return /\s/.test(targetPath)
}

export function hasUnsafeHookPathChars(targetPath) {
  return /[&|;^()<>`"']/.test(targetPath)
}

function quotePosix(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

export function resolveNodeCommand(platform = process.platform, execPath = process.execPath) {
  const normalized = execPath.replaceAll('\\', '/')
  if (normalized && !hasSpacesInPath(normalized) && !hasUnsafeHookPathChars(normalized)) {
    return normalized
  }
  return platform === 'win32' ? 'node' : quotePosix(execPath)
}

export function buildHookCommand(provider, pluginRoot = PLUGIN_ROOT, options = {}) {
  const platform = options.platform ?? process.platform
  const execPath = options.nodeExecPath ?? process.execPath
  const scriptPath = normalizedHookScriptPath(pluginRoot)
  if (platform === 'win32') {
    if (hasUnsafeHookPathChars(scriptPath)) {
      throw new Error(
        `Plugin path contains unsafe shell characters (${scriptPath}). Move it to a plain path without & | ; ^ ( ) < > \` " '.`
      )
    }
    // Keep Antigravity command quote-free because Orca wraps it in cmd /c cd /d <dir>&& <cmd>.
    return `${resolveNodeCommand(platform, execPath)} ${scriptPath} ${provider}`
  }
  const nodeToken = resolveNodeCommand(platform, execPath)
  const scriptToken = hasSpacesInPath(scriptPath) ? quotePosix(scriptPath) : scriptPath
  return `${nodeToken} ${scriptToken} ${provider}`
}

export function resolveOrcaBinary(platform = process.platform) {
  const candidates =
    platform === 'win32'
      ? [
          'orca.exe',
          'orca',
          join(
            process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'),
            'Programs',
            'Orca',
            'resources',
            'bin',
            'orca.exe'
          )
        ]
      : ['orca', '/Applications/Orca.app/Contents/Resources/bin/orca']
  for (const candidate of candidates) {
    if (candidate.includes('/') || candidate.includes('\\')) {
      if (existsSync(candidate)) return candidate
      continue
    }
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' })
    if (!probe.error && probe.status === 0) return candidate
  }
  return null
}

export function checkOfficialOrchestrationSkills(home = homedir()) {
  const codexShared = join(home, '.agents', 'skills', 'orchestration', 'SKILL.md')
  const codexOwn = join(home, '.codex', 'skills', 'orchestration', 'SKILL.md')
  const antigravity = join(home, '.gemini', 'config', 'skills', 'orchestration', 'SKILL.md')
  return {
    codex: existsSync(codexShared) || existsSync(codexOwn),
    antigravity: existsSync(antigravity),
    paths: {
      codexShared,
      codexOwn,
      antigravity
    }
  }
}

export function detectStaleCodexProcesses(referenceMtimeMs, platform = process.platform) {
  if (!referenceMtimeMs) {
    return []
  }
  if (platform === 'win32') {
    const res = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name = 'codex.exe'\" -ErrorAction SilentlyContinue | ForEach-Object { \"$($_.ProcessId)|$($_.CreationDate.ToUniversalTime().ToString('o'))\" }"
      ],
      { encoding: 'utf8' }
    )
    return (res.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .flatMap((line) => {
        const [pid, iso] = line.split('|')
        const startedMs = Date.parse(iso ?? '')
        return pid && Number.isFinite(startedMs) && startedMs < referenceMtimeMs
          ? [{ pid: Number(pid), startedAt: iso }]
          : []
      })
  }
  const res = spawnSync('ps', ['-eo', 'pid=,lstart=,comm='], { encoding: 'utf8' })
  return (res.stdout ?? '')
    .split(/\r?\n/)
    .flatMap((line) => {
      const match = /^\s*(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.*)$/.exec(
        line
      )
      if (!match || !/(?:^|\/)codex$/.test(match[3].trim())) {
        return []
      }
      const startedMs = Date.parse(match[2])
      return Number.isFinite(startedMs) && startedMs < referenceMtimeMs
        ? [{ pid: Number(match[1]), startedAt: new Date(startedMs).toISOString() }]
        : []
    })
}

export function rotateBackups(backupDir, label, keep = MAX_BACKUPS_PER_LABEL) {
  if (!existsSync(backupDir)) {
    return
  }
  const prefix = `${label}.`
  const entries = readdirSync(backupDir)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.bak'))
    .map((name) => ({ full: join(backupDir, name), mtimeMs: statSync(join(backupDir, name)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const stale of entries.slice(keep)) {
    try {
      rmSync(stale.full, { force: true })
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function writeJsonAtomic(filePath, value) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(tmp, filePath)
}

export function backupFile(filePath, backupDir, label) {
  if (!existsSync(filePath)) {
    return null
  }
  mkdirSync(backupDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = join(backupDir, `${label}.${stamp}.bak`)
  copyFileSync(filePath, target)
  rotateBackups(backupDir, label)
  return target
}

function readJsonObject(filePath) {
  if (!existsSync(filePath)) {
    return {}
  }
  const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid root JSON (expected object): ${filePath}`)
  }
  return parsed
}

export function installCodexHookConfig(codexHooksPath, options = {}) {
  const { dryRun = false, backupDir = join(DEFAULT_STATE_DIR, 'backups'), pluginRoot = PLUGIN_ROOT } = options
  const command = buildHookCommand('codex', pluginRoot)
  const doc = readJsonObject(codexHooksPath)
  const hooks = doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks) ? { ...doc.hooks } : {}
  const groups = Array.isArray(hooks.UserPromptSubmit) ? [...hooks.UserPromptSubmit] : []
  const alreadyInstalled = groups.some(
    (group) =>
      Array.isArray(group?.hooks) &&
      group.hooks.some((entry) => isOurHookCommand(entry?.command, pluginRoot))
  )
  if (alreadyInstalled) {
    return { changed: false, path: codexHooksPath, command, backup: null }
  }
  groups.push({
    hooks: [{ type: 'command', command, timeout: 5 }]
  })
  const next = { ...doc, hooks: { ...hooks, UserPromptSubmit: groups } }
  const backup = dryRun ? null : backupFile(codexHooksPath, backupDir, 'codex-hooks.json')
  if (!dryRun) {
    writeJsonAtomic(codexHooksPath, next)
  }
  return { changed: true, path: codexHooksPath, command, backup }
}

export function installGeminiHookConfig(geminiHooksPath, options = {}) {
  const { dryRun = false, backupDir = join(DEFAULT_STATE_DIR, 'backups'), pluginRoot = PLUGIN_ROOT } = options
  const command = buildHookCommand('antigravity', pluginRoot)
  const doc = readJsonObject(geminiHooksPath)
  const expected = {
    PreInvocation: [{ type: 'command', command, timeout: 5 }]
  }
  if (JSON.stringify(doc[GEMINI_HOOK_KEY]) === JSON.stringify(expected)) {
    return { changed: false, path: geminiHooksPath, command, backup: null }
  }
  const next = { ...doc, [GEMINI_HOOK_KEY]: expected }
  const backup = dryRun ? null : backupFile(geminiHooksPath, backupDir, 'gemini-hooks.json')
  if (!dryRun) {
    writeJsonAtomic(geminiHooksPath, next)
  }
  return { changed: true, path: geminiHooksPath, command, backup }
}

export function probeCodexHookTrust(cwd = process.cwd(), pluginRoot = PLUGIN_ROOT) {
  return new Promise((resolvePromise) => {
    const child =
      process.platform === 'win32'
        ? spawn('cmd.exe', ['/d', '/c', 'codex', 'app-server'], { stdio: ['pipe', 'pipe', 'ignore'] })
        : spawn('codex', ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] })
    let buf = ''
    const timer = setTimeout(() => {
      child.kill()
      resolvePromise(null)
    }, 8000)
    const finish = (value) => {
      clearTimeout(timer)
      try {
        child.kill()
      } catch {
        // Ignore exit race.
      }
      resolvePromise(value)
    }
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`)
    child.on('error', () => finish(null))
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const msg = JSON.parse(line)
          if (msg.id === 1) {
            send({ jsonrpc: '2.0', id: 2, method: 'hooks/list', params: { cwds: [cwd] } })
          } else if (msg.id === 2) {
            const hooks = msg.result?.data?.[0]?.hooks ?? []
            const match = hooks.find((hook) => isOurHookCommand(hook?.command, pluginRoot))
            finish(match ?? null)
          }
        } catch {
          // Ignore non-JSON lines.
        }
      }
    })
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'orca-orchestration-toggle-install', version: PLUGIN_VERSION } }
    })
  })
}

export function formatCodexTrustBlock(info) {
  return `[hooks.state.'${info.key}']\ntrusted_hash = "${info.currentHash}"\n`
}

export function approveCodexTrustEntry(codexConfigPath, info, backupDir = join(DEFAULT_STATE_DIR, 'backups')) {
  const existing = existsSync(codexConfigPath) ? readFileSync(codexConfigPath, 'utf8') : ''
  if (existing.includes(info.key) && existing.includes(info.currentHash)) {
    return { changed: false, path: codexConfigPath, backup: null }
  }
  const backup = backupFile(codexConfigPath, backupDir, 'codex-config.toml')
  const separator = existing.length > 0 && !existing.endsWith('\n') ? '\n\n' : existing.length > 0 ? '\n' : ''
  writeFileSync(codexConfigPath, `${existing}${separator}${formatCodexTrustBlock(info)}`, 'utf8')
  return { changed: true, path: codexConfigPath, backup }
}

function parseArgs(argv) {
  const args = {
    dryRun: false,
    skipCodexProbe: false,
    statePath: resolveStatePath(),
    codexHooksPath: join(homedir(), '.codex', 'hooks.json'),
    geminiHooksPath: join(homedir(), '.gemini', 'config', 'hooks.json')
  }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--dry-run') args.dryRun = true
    else if (token === '--skip-codex-probe') args.skipCodexProbe = true
    else if (token === '--state-path' && argv[i + 1]) args.statePath = resolve(argv[++i])
    else if (token === '--codex-hooks' && argv[i + 1]) args.codexHooksPath = resolve(argv[++i])
    else if (token === '--gemini-hooks' && argv[i + 1]) args.geminiHooksPath = resolve(argv[++i])
    else throw new Error(`Unknown argument: ${token}`)
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (process.platform === 'win32' && hasSpacesInPath(PLUGIN_ROOT)) {
    console.warn(
      `WARNING: plugin path contains spaces (${PLUGIN_ROOT}). On Windows, prefer a path without spaces for Antigravity cmd /c compatibility.`
    )
  }
  const backupDir = join(dirname(args.statePath), 'backups')
  if (!args.dryRun) {
    ensureStateFile(args.statePath)
  }
  const codex = installCodexHookConfig(args.codexHooksPath, { dryRun: args.dryRun, backupDir })
  const gemini = installGeminiHookConfig(args.geminiHooksPath, { dryRun: args.dryRun, backupDir })
  console.log(
    JSON.stringify(
      {
        dryRun: args.dryRun,
        pluginRoot: PLUGIN_ROOT,
        statePath: args.statePath,
        codex,
        gemini,
        codexConfigTomlModified: false
      },
      null,
      2
    )
  )
  if (!args.dryRun && !args.skipCodexProbe) {
    const info = await probeCodexHookTrust(process.cwd())
    if (info) {
      console.log(
        `\nCodex trust status: ${info.trustStatus}\nKey: ${info.key}\nHash: ${info.currentHash}`
      )
      if (info.trustStatus !== 'trusted') {
        console.log(
          '\nManual approval required: approve this hook in Codex or append to ~/.codex/config.toml:\n' +
            formatCodexTrustBlock(info)
        )
      }
    } else {
      console.log('\nCould not query Codex hooks/list automatically.')
    }
  }
  console.log('\nNext step: run `node scripts/setup.mjs` (or `orca plugin install "<folder>"`).')
}

function isMainModule() {
  return Boolean(process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
}

if (isMainModule()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
