import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { stdin, stdout } from 'node:process'
import { ensureStateFile, resolveStatePath } from '../lib/state-store.mjs'
import {
  PLUGIN_ROOT,
  approveCodexTrustEntry,
  formatCodexTrustBlock,
  hasSpacesInPath,
  installCodexHookConfig,
  installGeminiHookConfig,
  probeCodexHookTrust
} from './install.mjs'

function resolveOrcaBinary() {
  const candidates =
    process.platform === 'win32'
      ? [
          'orca.exe',
          'orca',
          join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'Orca', 'resources', 'bin', 'orca.exe')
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
      console.log(`Uso: node scripts/setup.mjs [opções]

Opções:
  --approve-codex-hook    Grava o trusted_hash do hook em ~/.codex/config.toml (com backup) sem perguntar
  --approve-orca-plugin   Aprova e instala o plugin no Orca com o fingerprint exibido sem perguntar
  --dev                   Carrega como pasta de desenvolvimento (orca plugin dev load) em vez de cópia fixa
  --skip-tests            Pula os testes unitários iniciais
`)
      process.exit(0)
    } else {
      throw new Error(`Argumento desconhecido: ${arg}`)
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
    return answer === 's' || answer === 'sim' || answer === 'y' || answer === 'yes'
  } finally {
    rl.close()
  }
}

function detectRunningCodexProcesses() {
  if (process.platform !== 'win32') {
    return []
  }
  const res = spawnSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      "Get-Process -Name 'codex' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id"
    ],
    { encoding: 'utf8' }
  )
  return (res.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

async function main() {
  const flags = parseFlags(process.argv.slice(2))
  console.log(`=== Orca Orchestration Toggle Setup ===\nPasta: ${PLUGIN_ROOT}`)

  if (process.platform === 'win32' && hasSpacesInPath(PLUGIN_ROOT)) {
    console.warn(
      `\nAVISO: este caminho contém espaços (${PLUGIN_ROOT}).\n` +
        'Para os hooks do Antigravity funcionarem corretamente no Windows (cmd /c), clone/mova a pasta para um caminho sem espaços (ex.: C:\\tools\\orca-orchestration-toggle).'
    )
  }

  if (!flags.skipTests) {
    console.log('\n[1/4] Rodando testes unitários...')
    const testResult = spawnSync(process.execPath, ['--test', join(PLUGIN_ROOT, 'test', 'plugin.test.mjs')], {
      stdio: 'inherit'
    })
    if (testResult.status !== 0) {
      throw new Error('Testes unitários falharam; instalação interrompida.')
    }
  }

  console.log('\n[2/4] Configurando estado e hooks (Codex + Antigravity)...')
  const statePath = resolveStatePath()
  const backupDir = join(dirname(statePath), 'backups')
  ensureStateFile(statePath)
  const codexHooks = installCodexHookConfig(join(homedir(), '.codex', 'hooks.json'), { backupDir })
  const geminiHooks = installGeminiHookConfig(join(homedir(), '.gemini', 'config', 'hooks.json'), { backupDir })
  console.log(`- state.json: ${statePath}`)
  console.log(`- Codex hooks.json: ${codexHooks.changed ? 'atualizado (backup salvo)' : 'já configurado'}`)
  console.log(`- Antigravity hooks.json: ${geminiHooks.changed ? 'atualizado (backup salvo)' : 'já configurado'}`)

  console.log('\n[3/4] Verificando aprovação (trust) do hook no Codex...')
  const trustInfo = await probeCodexHookTrust(process.cwd(), PLUGIN_ROOT)
  if (!trustInfo) {
    console.log('Codex CLI não encontrado ou indisponível; pule se você só usa Antigravity.')
  } else if (trustInfo.trustStatus === 'trusted') {
    console.log('Hook do Codex já está aprovado (trusted).')
  } else {
    console.log('\nO Codex exige aprovação explícita do hook em ~/.codex/config.toml:')
    console.log(formatCodexTrustBlock(trustInfo))
    const ok =
      flags.approveCodexHook ||
      (await askYesNo('Gravar este bloco de aprovação em ~/.codex/config.toml (com backup)? [s/N] '))
    if (ok) {
      const res = approveCodexTrustEntry(join(homedir(), '.codex', 'config.toml'), trustInfo, backupDir)
      console.log(res.changed ? `Aprovado! Backup: ${res.backup}` : 'Já estava aprovado.')
    } else {
      console.log('Não modificado (Opção A). Quando quiser, adicione o bloco acima ao ~/.codex/config.toml.')
    }
  }

  const runningCodex = detectRunningCodexProcesses()
  if (runningCodex.length > 0 && codexHooks.changed) {
    console.log(
      `\nAviso: processo(s) codex.exe já estavam rodando (PID: ${runningCodex.join(', ')}).\n` +
        'O Codex só carrega hooks novos em processos novos. Encerre o PID antigo quando não houver turno ativo (ou reinicie o app).'
    )
  }

  console.log('\n[4/4] Instalando plugin no Orca oficial...')
  const orcaBin = resolveOrcaBinary()
  if (!orcaBin) {
    console.log('CLI do Orca não encontrado. Instale o Orca oficial (>= 1.4.300) e rode este setup novamente.')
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
      `O Orca não está aberto agora. Abra o Orca e rode:\n  "${orcaBin}" plugin system on\n  "${orcaBin}" plugin install "${PLUGIN_ROOT}"`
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
    console.log(combined || 'Plugin instalado e ativo!')
    return
  }
  console.log(combined)
  const fpMatch = /Fingerprint:\s*(ap1-[A-Za-z0-9]+)/.exec(combined)
  if (!fpMatch) {
    throw new Error('Falha ao instalar o plugin no Orca (fingerprint não encontrado).')
  }
  const fingerprint = fpMatch[1]
  const approve =
    flags.approveOrcaPlugin ||
    (await askYesNo(`\nAprovar e ativar o plugin no Orca (${fingerprint})? [s/N] `))
  if (!approve) {
    console.log(
      `Cancelado. Para aprovar manualmente depois:\n  "${orcaBin}" ${installArgs.join(' ')} --approve ${fingerprint}`
    )
    return
  }
  const finalAttempt = spawnSync(orcaBin, [...installArgs, '--approve', fingerprint], { stdio: 'inherit' })
  if (finalAttempt.status !== 0) {
    throw new Error('Falha ao aprovar/instalar o plugin no Orca.')
  }
  console.log('\nTudo pronto! O botão "Orchestration: OFF" já está na barra de status do Orca.')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
