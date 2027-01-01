import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { fileURLToPath } from 'node:url'
import { readPluginVersion, readRuntimeActive, resolveStatePath } from '../lib/state-store.mjs'
import { PLUGIN_ROOT, resolveOrcaBinary } from './install.mjs'

export function parseUpdateArgs(argv) {
  const flags = {
    checkOnly: false,
    skipTests: false,
    approveOrcaPlugin: false
  }
  for (const arg of argv) {
    if (arg === '--check' || arg === '--check-only') flags.checkOnly = true
    else if (arg === '--skip-tests') flags.skipTests = true
    else if (arg === '--approve-orca-plugin') flags.approveOrcaPlugin = true
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node scripts/update.mjs [options]

Options:
  --check                 Check if a newer version is available without changing anything
  --approve-orca-plugin   Approve new Orca permissions automatically if an update requires it
  --skip-tests            Skip unit tests after pulling
`)
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return flags
}

function runGit(args, cwd = PLUGIN_ROOT) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return {
    status: res.status ?? 1,
    stdout: (res.stdout ?? '').trim(),
    stderr: (res.stderr ?? '').trim(),
    error: res.error ?? null
  }
}

async function askYesNo(prompt) {
  if (!stdin.isTTY) {
    return false
  }
  const rl = createInterface({ input: stdin, output: stdout })
  try {
    const answer = (await rl.question(prompt)).trim().toLowerCase()
    return answer === 'y' || answer === 'yes' || answer === 's' || answer === 'sim'
  } finally {
    rl.close()
  }
}

function resolveUpstreamRef(cwd = PLUGIN_ROOT) {
  const upstream = runGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd)
  if (upstream.status === 0 && upstream.stdout) {
    return upstream.stdout
  }
  return 'origin/main'
}

export function checkGitUpdateStatus(cwd = PLUGIN_ROOT) {
  if (!existsSync(join(cwd, '.git'))) {
    return { ok: false, reason: 'not_a_git_repo' }
  }
  const dirty = runGit(['status', '--porcelain'], cwd)
  if (dirty.status !== 0) {
    return { ok: false, reason: 'git_unavailable', detail: dirty.stderr || dirty.error?.message }
  }
  const isDirty = dirty.stdout.length > 0
  const fetchRes = runGit(['fetch', '--tags', 'origin'], cwd)
  if (fetchRes.status !== 0) {
    return { ok: false, reason: 'fetch_failed', detail: fetchRes.stderr || fetchRes.error?.message }
  }
  const upstream = resolveUpstreamRef(cwd)
  const localSha = runGit(['rev-parse', 'HEAD'], cwd).stdout
  const remoteSha = runGit(['rev-parse', upstream], cwd).stdout
  const behindRes = runGit(['rev-list', '--count', `HEAD..${upstream}`], cwd)
  const behind = Number.parseInt(behindRes.stdout || '0', 10) || 0
  return {
    ok: true,
    isDirty,
    upstream,
    localSha: localSha.slice(0, 7),
    remoteSha: remoteSha.slice(0, 7),
    behind
  }
}

async function syncPluginInOrca(flags) {
  const orcaBin = resolveOrcaBinary()
  if (!orcaBin) {
    console.log('Orca CLI not found. Open Orca and run `orca plugin install "<folder>"` manually.')
    return
  }
  const statusRes = spawnSync(orcaBin, ['status', '--json'], { encoding: 'utf8' })
  let reachable = false
  try {
    reachable = JSON.parse(statusRes.stdout || '{}')?.result?.runtime?.reachable === true
  } catch {
    reachable = false
  }
  if (!reachable) {
    console.log(
      `Orca is not running right now. Open Orca and run:\n  "${orcaBin}" plugin install "${PLUGIN_ROOT}"`
    )
    return
  }
  const first = spawnSync(orcaBin, ['plugin', 'install', PLUGIN_ROOT], { encoding: 'utf8' })
  const combined = `${first.stdout ?? ''}\n${first.stderr ?? ''}`.trim()
  if (first.status === 0) {
    console.log(combined || 'Orca plugin updated and running.')
    return
  }
  console.log(combined)
  const fpMatch = /Fingerprint:\s*(ap1-[A-Za-z0-9]+)/.exec(combined)
  if (!fpMatch) {
    throw new Error('Failed to update plugin in Orca.')
  }
  const fingerprint = fpMatch[1]
  const approve =
    flags.approveOrcaPlugin ||
    (await askYesNo(`\nNew permissions detected. Approve and activate (${fingerprint})? [y/N] `))
  if (!approve) {
    console.log(
      `Skipped approval. Run later:\n  "${orcaBin}" plugin install "${PLUGIN_ROOT}" --approve ${fingerprint}`
    )
    return
  }
  const finalAttempt = spawnSync(orcaBin, ['plugin', 'install', PLUGIN_ROOT, '--approve', fingerprint], {
    stdio: 'inherit'
  })
  if (finalAttempt.status !== 0) {
    throw new Error('Failed to approve updated plugin in Orca.')
  }
}

async function main() {
  const flags = parseUpdateArgs(process.argv.slice(2))
  console.log(`=== Orca Orchestration Toggle Update (current v${readPluginVersion()}) ===`)

  const status = checkGitUpdateStatus(PLUGIN_ROOT)
  if (!status.ok) {
    if (status.reason === 'not_a_git_repo') {
      throw new Error(
        'This folder is not a Git clone. Download the latest release from GitHub or clone the repo to use update.'
      )
    }
    throw new Error(`Could not check for updates (${status.reason}${status.detail ? `: ${status.detail}` : ''}).`)
  }

  if (status.behind === 0) {
    console.log(`Already up to date (${status.localSha} == ${status.upstream}).`)
  } else {
    console.log(`Update available: ${status.behind} new commit(s) on ${status.upstream} (${status.localSha} -> ${status.remoteSha}).`)
  }

  if (flags.checkOnly) {
    if (status.isDirty) {
      console.log('Note: local uncommitted changes exist in this folder.')
    }
    return
  }

  if (status.behind > 0) {
    if (status.isDirty) {
      throw new Error(
        'Local uncommitted changes detected; aborting update so nothing is overwritten. Commit or stash your changes first.'
      )
    }
    console.log('\n[1/3] Pulling latest version (fast-forward only)...')
    const pull = runGit(['pull', '--ff-only'], PLUGIN_ROOT)
    if (pull.status !== 0) {
      throw new Error(`git pull --ff-only failed: ${pull.stderr || pull.stdout}`)
    }
    if (pull.stdout) {
      console.log(pull.stdout)
    }
  }

  if (!flags.skipTests) {
    console.log('\n[2/3] Running unit tests...')
    const testRes = spawnSync(process.execPath, ['--test', join(PLUGIN_ROOT, 'test', 'plugin.test.mjs')], {
      stdio: 'inherit'
    })
    if (testRes.status !== 0) {
      throw new Error('Unit tests failed after update; Orca plugin was not replaced.')
    }
  }

  const latestVersion = readPluginVersion()
  const runtime = readRuntimeActive(resolveStatePath())
  const needsOrcaSync = status.behind > 0 || !runtime || !runtime.alive || runtime.version !== latestVersion
  console.log('\n[3/3] Syncing plugin in Orca and running doctor...')
  if (needsOrcaSync) {
    await syncPluginInOrca(flags)
  } else {
    console.log(`Orca plugin is already running v${runtime.version}.`)
  }

  spawnSync(process.execPath, [join(PLUGIN_ROOT, 'scripts', 'doctor.mjs')], { stdio: 'inherit' })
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
