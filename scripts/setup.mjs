import { spawnSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { ensureStateFile, resolveStatePath } from '../lib/state-store.mjs'
import {
  PLUGIN_ROOT,
  approveCodexTrustEntry,
  checkOfficialOrchestrationSkills,
  detectStaleCodexProcesses,
  formatCodexTrustBlock,
  hasSpacesInPath,
  installCodexHookConfig,
  installGeminiHookConfig,
  probeCodexHookTrust,
  resolveOrcaBinary
} from './install.mjs'

function parseFlags(argv) {
  const flags = {
    approveCodexHook: false,
    approveOrcaPlugin: false,
    skipTests: false,
    devMode: false
  }
  for (const arg of argv) {
    if (arg === '--approve-codex-hook') flags.approveCodexHook = true
    else if (arg === '--approve-orca-plugin') flags.approveOrcaPlugin = true
    else if (arg === '--skip-tests') flags.skipTests = true
    else if (arg === '--dev') flags.devMode = true
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node scripts/setup.mjs [options]

Options:
  --approve-codex-hook    Append Codex trusted_hash to ~/.codex/config.toml (with backup) without prompting
  --approve-orca-plugin   Approve and install the Orca plugin with the printed fingerprint without prompting
  --dev                   Load as a development folder (orca plugin dev load) instead of a fixed copy
  --skip-tests            Skip initial unit tests
`)
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return flags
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

async function main() {
  const flags = parseFlags(process.argv.slice(2))
  console.log(`=== Orca Orchestration Toggle Setup ===\nFolder: ${PLUGIN_ROOT}`)

  if (process.platform === 'win32' && hasSpacesInPath(PLUGIN_ROOT)) {
    console.warn(
      `\nWARNING: path contains spaces (${PLUGIN_ROOT}).\n` +
        'For reliable Antigravity cmd /c hook execution on Windows, clone into a path without spaces (e.g. C:\\tools\\orca-orchestration-toggle).'
    )
  }

  if (!flags.skipTests) {
    console.log('\n[1/4] Running unit tests...')
    const testResult = spawnSync(process.execPath, ['--test', join(PLUGIN_ROOT, 'test', 'plugin.test.mjs')], {
      stdio: 'inherit'
    })
    if (testResult.status !== 0) {
      throw new Error('Unit tests failed; aborting setup.')
    }
  }

  console.log('\n[2/4] Configuring state and provider hooks (Codex + Antigravity)...')
  const statePath = resolveStatePath()
  const backupDir = join(dirname(statePath), 'backups')
  ensureStateFile(statePath)
  const codexHooksPath = join(homedir(), '.codex', 'hooks.json')
  const codexConfigPath = join(homedir(), '.codex', 'config.toml')
  const codexHooks = installCodexHookConfig(codexHooksPath, { backupDir })
  const geminiHooks = installGeminiHookConfig(join(homedir(), '.gemini', 'config', 'hooks.json'), { backupDir })
  const skills = checkOfficialOrchestrationSkills()
  console.log(`- state.json: ${statePath}`)
  console.log(`- Codex hooks.json: ${codexHooks.changed ? 'updated (backup saved)' : 'already configured'}`)
  console.log(`- Antigravity hooks.json: ${geminiHooks.changed ? 'updated (backup saved)' : 'already configured'}`)
  if (!skills.codex) {
    console.warn('WARNING: official orchestration skill not found for Codex (~/.agents/skills/orchestration or ~/.codex/skills/orchestration). Install it in Orca Settings -> Orchestration.')
  }
  if (!skills.antigravity) {
    console.warn('WARNING: official orchestration skill not found for Antigravity (~/.gemini/config/skills/orchestration). Install it in Orca Settings -> Orchestration.')
  }

  console.log('\n[3/4] Checking Codex hook trust...')
  const trustInfo = await probeCodexHookTrust(process.cwd(), PLUGIN_ROOT)
  if (!trustInfo) {
    console.log('Codex CLI unavailable; skip if you only use Antigravity.')
  } else if (trustInfo.trustStatus === 'trusted') {
    console.log('Codex hook is already trusted.')
  } else {
    console.log('\nCodex requires explicit approval in ~/.codex/config.toml:')
    console.log(formatCodexTrustBlock(trustInfo))
    const ok =
      flags.approveCodexHook ||
      (await askYesNo('Append this trust entry to ~/.codex/config.toml (with backup)? [y/N] '))
    if (ok) {
      const res = approveCodexTrustEntry(codexConfigPath, trustInfo, backupDir)
      console.log(res.changed ? `Approved! Backup: ${res.backup}` : 'Already approved.')
    } else {
      console.log('Skipped. Add the block above to ~/.codex/config.toml manually when ready.')
    }
  }

  const refMtimeMs = Math.max(
    existsSync(codexHooksPath) ? statSync(codexHooksPath).mtimeMs : 0,
    existsSync(codexConfigPath) ? statSync(codexConfigPath).mtimeMs : 0
  )
  const staleCodex = detectStaleCodexProcesses(refMtimeMs)
  if (staleCodex.length > 0) {
    console.log(
      `\nNOTE: existing codex process(es) started before hooks/config changed (PID: ${staleCodex.map((p) => p.pid).join(', ')}).\n` +
        'Codex only loads updated hooks in new app-server processes. Stop the old process once idle (or restart Orca).'
    )
  }

  console.log('\n[4/4] Installing plugin into official Orca...')
  const orcaBin = resolveOrcaBinary()
  if (!orcaBin) {
    console.log('Orca CLI not found. Install official Orca (>= 1.4.300) and re-run setup.')
    return
  }

  const statusRes = spawnSync(orcaBin, ['status', '--json'], { encoding: 'utf8' })
  let orcaReady = false
  try {
    orcaReady = JSON.parse(statusRes.stdout || '{}')?.result?.runtime?.reachable === true
  } catch {
    orcaReady = false
  }
  if (!orcaReady) {
    console.log(
      `Orca is not running right now. Open Orca and run:\n  "${orcaBin}" plugin system on\n  "${orcaBin}" plugin install "${PLUGIN_ROOT}"`
    )
    return
  }

  spawnSync(orcaBin, ['plugin', 'system', 'on'], { stdio: 'inherit' })
  const installArgs = flags.devMode
    ? ['plugin', 'dev', 'load', PLUGIN_ROOT]
    : ['plugin', 'install', PLUGIN_ROOT]
  const firstAttempt = spawnSync(orcaBin, installArgs, { encoding: 'utf8' })
  const combined = `${firstAttempt.stdout ?? ''}\n${firstAttempt.stderr ?? ''}`.trim()
  if (firstAttempt.status === 0) {
    console.log(combined || 'Plugin installed and running!')
    console.log('\nTip: run `node scripts/doctor.mjs` anytime to verify health and version consistency.')
    return
  }
  console.log(combined)
  const fpMatch = /Fingerprint:\s*(ap1-[A-Za-z0-9]+)/.exec(combined)
  if (!fpMatch) {
    throw new Error('Failed to install plugin in Orca (approval fingerprint not found).')
  }
  const fingerprint = fpMatch[1]
  const approve =
    flags.approveOrcaPlugin ||
    (await askYesNo(`\nApprove and activate plugin in Orca (${fingerprint})? [y/N] `))
  if (!approve) {
    console.log(
      `Cancelled. To approve later:\n  "${orcaBin}" ${installArgs.join(' ')} --approve ${fingerprint}`
    )
    return
  }
  const finalAttempt = spawnSync(orcaBin, [...installArgs, '--approve', fingerprint], { stdio: 'inherit' })
  if (finalAttempt.status !== 0) {
    throw new Error('Failed to approve/install plugin in Orca.')
  }
  console.log('\nDone! The "Orchestration: OFF" button is now live in Orca\'s status bar.')
  console.log('Tip: run `node scripts/doctor.mjs` anytime to verify health.')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
