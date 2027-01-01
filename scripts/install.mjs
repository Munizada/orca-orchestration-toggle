import { spawn, spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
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
  resolveStatePath,
  writeJsonAtomic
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

const SAFE_POSIX_TOKEN_RE = /^[A-Za-z0-9._/-]+$/

export function hasUnsafeHookPathChars(targetPath) {
  return /[&|;^()<>`"'!%]/.test(targetPath)
}

function quotePosix(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function formatPosixToken(value) {
  return SAFE_POSIX_TOKEN_RE.test(value) ? value : quotePosix(value)
}

export function resolveNodeCommand(platform = process.platform, execPath = process.execPath) {
  const normalized = execPath.replaceAll('\\', '/')
  if (platform === 'win32') {
    if (normalized && !hasSpacesInPath(normalized) && !hasUnsafeHookPathChars(normalized)) {
      return normalized
    }
    return 'node'
  }
  if (normalized && SAFE_POSIX_TOKEN_RE.test(normalized)) {
    return normalized
  }
  return quotePosix(execPath)
}

export function buildHookCommand(provider, pluginRoot = PLUGIN_ROOT, options = {}) {
  const platform = options.platform ?? process.platform
  const execPath = options.nodeExecPath ?? process.execPath
  const scriptPath = normalizedHookScriptPath(pluginRoot)
  if (platform === 'win32') {
    if (hasUnsafeHookPathChars(scriptPath)) {
      throw new Error(
        `Plugin path contains unsafe shell characters (${scriptPath}). Move it to a plain path without & | ; ^ ( ) < > \` " ' ! %.`
      )
    }
    // Leave clean paths unquoted so existing Codex trusted_hash entries never change.
    // When the path contains spaces (e.g. C:\Users\First Last), quote only the script path
    // so cmd /c keeps node unquoted at the start and avoids outer-quote stripping.
    const nodeToken = resolveNodeCommand(platform, execPath)
    const scriptToken = hasSpacesInPath(scriptPath) ? `"${scriptPath}"` : scriptPath
    return `${nodeToken} ${scriptToken} ${provider}`
  }
  const nodeToken = resolveNodeCommand(platform, execPath)
  const scriptToken = formatPosixToken(scriptPath)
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

export function findOnPath(names, platform = process.platform) {
  const list = Array.isArray(names) ? names : [names]
  const finder = platform === 'win32' ? 'where.exe' : 'which'
  for (const name of list) {
    const res = spawnSync(finder, [name], { encoding: 'utf8' })
    if (!res.error && res.status === 0) {
      const first = (res.stdout ?? '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean)
      if (first) {
        return first
      }
    }
  }
  return null
}

export function checkNodeOnPath(platform = process.platform) {
  const probe =
    platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/c', 'node', '--version'], { encoding: 'utf8' })
      : spawnSync('node', ['--version'], { encoding: 'utf8' })
  return !probe.error && probe.status === 0 ? (probe.stdout ?? '').trim() : null
}

export function detectOrcaAgents(orcaBin, options = {}) {
  const { environment = null, worktree = null, runCli = null } = options
  if (!orcaBin) {
    return { installed: null, hooks: null }
  }
  const exec =
    runCli ??
    ((bin, args) => {
      const res = spawnSync(bin, args, { encoding: 'utf8', timeout: 8000 })
      return {
        status: res.status ?? 1,
        stdout: (res.stdout ?? '').trim(),
        stderr: (res.stderr ?? '').trim()
      }
    })
  const scopeArgs = []
  if (environment) {
    scopeArgs.push('--environment', environment)
  }
  const installedArgs = ['agent', 'installed', ...scopeArgs]
  if (worktree) {
    installedArgs.push('--worktree', worktree)
  }
  installedArgs.push('--json')

  let installed = null
  const installedRes = exec(orcaBin, installedArgs)
  if (installedRes.status === 0 && installedRes.stdout) {
    try {
      const parsed = JSON.parse(installedRes.stdout)
      const list = parsed?.result?.agents
      if (Array.isArray(list)) {
        installed = list
          .map((item) => ({
            id: typeof item?.id === 'string' ? item.id.toLowerCase() : null,
            name: typeof item?.name === 'string' ? item.name : null,
            default: Boolean(item?.default)
          }))
          .filter((item) => item.id)
      }
    } catch {
      installed = null
    }
  }

  let hooks = null
  const hooksRes = exec(orcaBin, ['agent', 'hooks', 'status', ...scopeArgs, '--json'])
  if (hooksRes.status === 0 && hooksRes.stdout) {
    try {
      const parsed = JSON.parse(hooksRes.stdout)
      const list = parsed?.result?.statuses
      if (Array.isArray(list)) {
        hooks = {}
        for (const entry of list) {
          if (typeof entry?.agent === 'string') {
            hooks[entry.agent.toLowerCase()] = {
              state: entry.state ?? 'unknown',
              configPath: entry.configPath ?? null,
              managedHooksPresent: Boolean(entry.managedHooksPresent),
              skipReason: entry.skipReason ?? null,
              detail: entry.detail ?? null
            }
          }
        }
      }
    } catch {
      hooks = null
    }
  }

  return { installed, hooks }
}

export function detectEnvironment(options = {}) {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const pathFinder = options.findOnPath ?? ((names) => findOnPath(names, platform))
  const fileExists = options.existsSync ?? existsSync
  const nodeOnPath =
    options.nodeOnPath !== undefined ? options.nodeOnPath : checkNodeOnPath(platform)
  const orcaBin =
    options.orcaBin !== undefined ? options.orcaBin : resolveOrcaBinary(platform)
  const skills = checkOfficialOrchestrationSkills(home)
  const orcaInfo =
    options.orcaAgents !== undefined
      ? options.orcaAgents
      : orcaBin
        ? detectOrcaAgents(orcaBin, {
            environment: options.environment ?? null,
            worktree: options.worktree ?? null,
            runCli: options.runCli ?? null
          })
        : { installed: null, hooks: null }
  const orcaInstalledSet = Array.isArray(orcaInfo?.installed)
    ? new Set(orcaInfo.installed.map((entry) => entry.id))
    : null

  const localAppData = env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
  const appData = env.APPDATA ?? join(home, 'AppData', 'Roaming')

  const codexNames = platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex']
  const codexPath = pathFinder(codexNames)
  const codexManagedCandidates =
    platform === 'win32'
      ? [
          join(appData, 'npm', 'codex.cmd'),
          join(appData, 'npm', 'codex.exe'),
          join(home, '.codex', '.sandbox-bin', 'codex.exe'),
          join(home, '.local', 'bin', 'codex.exe'),
          join(localAppData, 'OpenAI', 'Codex', 'codex.exe')
        ]
      : [
          join(home, '.local', 'bin', 'codex'),
          '/opt/homebrew/bin/codex',
          '/usr/local/bin/codex',
          join(home, '.codex', '.sandbox-bin', 'codex')
        ]
  const codexManaged = codexManagedCandidates.find((candidate) => fileExists(candidate)) ?? null
  const codexConfigDirExists = fileExists(join(home, '.codex'))
  const codexOrcaInstalled = orcaInstalledSet ? orcaInstalledSet.has('codex') : null
  const codexOrcaHook = orcaInfo?.hooks?.codex ?? null

  const agyNames = platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy']
  const agyPath = pathFinder(agyNames)
  const agyManagedCandidates =
    platform === 'win32'
      ? [
          join(localAppData, 'agy', 'bin', 'agy.exe'),
          join(home, '.local', 'bin', 'agy.exe'),
          join(localAppData, 'Programs', 'agy', 'agy.exe')
        ]
      : [
          join(home, '.local', 'bin', 'agy'),
          '/opt/homebrew/bin/agy',
          '/usr/local/bin/agy',
          '/Applications/Antigravity.app/Contents/Resources/bin/agy'
        ]
  const agyManaged = agyManagedCandidates.find((candidate) => fileExists(candidate)) ?? null
  const agyConfigDirExists = fileExists(join(home, '.gemini', 'config'))
  const agyOrcaInstalled = orcaInstalledSet ? orcaInstalledSet.has('antigravity') : null
  const agyOrcaHook = orcaInfo?.hooks?.antigravity ?? null

  const buildProviderEntry = (binPath, managedPath, configDirExists, skillInstalled, orcaInstalled, orcaHook) => {
    const available = Boolean(binPath || managedPath || orcaInstalled)
    const source = binPath
      ? 'path'
      : managedPath
        ? 'managed'
        : orcaInstalled
          ? 'orca_runtime'
          : configDirExists
            ? 'config_only'
            : 'missing'
    return {
      available,
      source,
      binaryPath: binPath ?? managedPath ?? null,
      configDirExists,
      skillInstalled,
      orcaReportedInstalled: orcaInstalled,
      orcaManagedHook: orcaHook
    }
  }

  return {
    platform,
    home,
    node: {
      current: process.version,
      onPath: nodeOnPath
    },
    orca: {
      cliPath: orcaBin,
      agentDiscoveryAvailable: Boolean(orcaInstalledSet)
    },
    providers: {
      codex: buildProviderEntry(
        codexPath,
        codexManaged,
        codexConfigDirExists,
        skills.codex,
        codexOrcaInstalled,
        codexOrcaHook
      ),
      antigravity: buildProviderEntry(
        agyPath,
        agyManaged,
        agyConfigDirExists,
        skills.antigravity,
        agyOrcaInstalled,
        agyOrcaHook
      )
    }
  }
}

export function installOfficialOrchestrationSkills(orcaBin, providers, options = {}) {
  const { dryRun = false } = options
  if (!orcaBin) {
    return { ok: false, error: 'Orca CLI not found' }
  }
  const agents = [...new Set(providers)].filter((p) => p === 'codex' || p === 'antigravity')
  if (agents.length === 0) {
    return { ok: true, skipped: true }
  }
  const args = ['skills', 'install', '--skill', 'orchestration', '--agent', agents.join(',')]
  if (dryRun) {
    args.push('--dry-run')
  }
  args.push('--json')
  const res = spawnSync(orcaBin, args, { encoding: 'utf8' })
  return {
    ok: !res.error && res.status === 0,
    status: res.status,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
    args
  }
}

export function classifyInstallStatus(input) {
  const selected = Array.isArray(input.selectedProviders) ? input.selectedProviders : []
  const reasons = []
  let anyReady = false

  if (selected.length === 0) {
    return { status: 'not_ready', reasons: ['no providers selected'] }
  }
  if (!input.nodeOnPath) {
    reasons.push('Node.js not found on PATH')
  }
  if (input.runtimeStatus === 'missing' || input.runtimeStatus === 'stale_pid') {
    reasons.push('Orca plugin is not active')
  } else if (input.runtimeStatus === 'version_mismatch') {
    reasons.push('Orca plugin version does not match hook version')
  } else if (input.orcaPluginInstalled === false) {
    reasons.push('Orca plugin not installed')
  }

  for (const provider of selected) {
    const info = input.providers?.[provider]
    if (!info) {
      reasons.push(`${provider}: status unavailable`)
      continue
    }
    const providerReady =
      info.available !== false &&
      info.hookInstalled === true &&
      info.hooksJsonValid !== false &&
      info.skillInstalled === true &&
      (provider !== 'codex' || info.trustStatus === 'trusted')
    if (providerReady) {
      anyReady = true
    }
    if (info.available === false) {
      reasons.push(`${provider}: CLI binary not found`)
    }
    if (info.hooksJsonValid === false) {
      reasons.push(`${provider}: hooks.json invalid`)
    } else if (!info.hookInstalled) {
      reasons.push(`${provider}: hook missing`)
    }
    if (!info.skillInstalled) {
      reasons.push(`${provider}: official orchestration skill missing`)
    }
    if (provider === 'codex' && info.hookInstalled && info.trustStatus !== 'trusted') {
      reasons.push(`codex: hook trust is ${info.trustStatus ?? 'unknown'}`)
    }
  }

  if (reasons.length === 0 && anyReady) {
    return { status: 'complete', reasons: [] }
  }
  const hasAnyHook = selected.some((provider) => input.providers?.[provider]?.hookInstalled)
  return {
    status: hasAnyHook || anyReady ? 'partial' : 'not_ready',
    reasons
  }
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

export function probeCodexHookTrust(cwd = process.cwd(), pluginRoot = PLUGIN_ROOT, codexBin = null) {
  return new Promise((resolvePromise) => {
    const resolvedBin = codexBin || 'codex'
    let child
    if (process.platform === 'win32') {
      if (hasUnsafeHookPathChars(resolvedBin)) {
        resolvePromise(null)
        return
      }
      if (resolvedBin.toLowerCase().endsWith('.exe')) {
        child = spawn(resolvedBin, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] })
      } else {
        const target = hasSpacesInPath(resolvedBin) ? `"${resolvedBin}"` : resolvedBin
        child = spawn('cmd.exe', ['/d', '/c', `${target} app-server`], {
          stdio: ['pipe', 'pipe', 'ignore'],
          windowsVerbatimArguments: true
        })
      }
    } else {
      child = spawn(resolvedBin, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] })
    }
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

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function approveCodexTrustEntry(codexConfigPath, info, backupDir = join(DEFAULT_STATE_DIR, 'backups')) {
  const existing = existsSync(codexConfigPath) ? readFileSync(codexConfigPath, 'utf8') : ''
  const eol = existing.includes('\r\n') ? '\r\n' : '\n'
  const lines = existing.split(/\r?\n/)
  const escapedKey = escapeRegex(info.key)
  const headerRe = new RegExp(`^\\s*\\[hooks\\.state\\.(?:'${escapedKey}'|"${escapedKey}")\\]\\s*(?:#.*)?$`)
  const headerIdx = lines.findIndex((line) => headerRe.test(line))

  if (headerIdx !== -1) {
    let sectionEnd = lines.length
    for (let i = headerIdx + 1; i < lines.length; i += 1) {
      if (/^\s*\[/.test(lines[i])) {
        sectionEnd = i
        break
      }
    }
    const hashLineRe = /^(\s*trusted_hash\s*=\s*)(?:"([^"]*)"|'([^']*)')(\s*(?:#.*)?)$/
    for (let i = headerIdx + 1; i < sectionEnd; i += 1) {
      const match = hashLineRe.exec(lines[i])
      if (!match) continue
      const currentValue = match[2] ?? match[3]
      if (currentValue === info.currentHash) {
        return { changed: false, path: codexConfigPath, backup: null }
      }
      lines[i] = `${match[1]}"${info.currentHash}"${match[4]}`
      const backup = backupFile(codexConfigPath, backupDir, 'codex-config.toml')
      writeFileSync(codexConfigPath, lines.join(eol), 'utf8')
      return { changed: true, path: codexConfigPath, backup }
    }
    lines.splice(headerIdx + 1, 0, `trusted_hash = "${info.currentHash}"`)
    const backup = backupFile(codexConfigPath, backupDir, 'codex-config.toml')
    writeFileSync(codexConfigPath, lines.join(eol), 'utf8')
    return { changed: true, path: codexConfigPath, backup }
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
    console.log(
      `INFO: plugin path contains spaces (${PLUGIN_ROOT}); Windows hook commands will quote the script path safely.`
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
