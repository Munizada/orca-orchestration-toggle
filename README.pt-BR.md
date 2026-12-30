# Orca Orchestration Toggle

[English](README.md) | **Português (BR)**

Botão global leve e sem dependências **`Orchestration: OFF / ON`** na barra de status do **Orca ADE** — sem fork, sem patches no app e preservando as atualizações automáticas oficiais.

![Prévia do botão na barra de status do Orca](assets/status-bar.png)

> **Escopo:** suporta sessões **locais** de Native Chat do **Codex** (`UserPromptSubmit`) e do **Antigravity** (`PreInvocation`) no Orca oficial `>= 1.4.300`. **Não** cria skill ou motor próprio de orquestração — reutiliza a skill oficial `orchestration` do Orca.

## Matriz de compatibilidade

| Ambiente | Status | Observações |
| --- | --- | --- |
| Windows 11 + Orca `1.4.326` + Codex `0.180.0` | **Confirmado em uso real** | Botão ao vivo, injeção `ON`/`OFF`, ida e volta com worker real, proteção contra recursão |
| Windows 11 + Orca `1.4.326` + Antigravity `1.6.5` | **Confirmado em uso real** | Botão ao vivo, injeção `ON`/`OFF`, testes isolados com `agy acp` |
| Ubuntu / macOS | **Apenas testes unitários no CI** | `node --test` verde no GitHub Actions; UI real do Orca ainda não validada |
| Claude Code | **Não suportado (adiado)** | Sem integração por enquanto |
| Sessões remotas SSH / WSL | **Não suportado** | Hosts remotos não executam hooks locais |

## Como funciona
- **Plugin oficial do Orca** (`orca-plugin.json` + `main.mjs`): adiciona um item clicável via `statusBar.update` (`capabilities: []`, zero permissões extras, zero chamadas de IA).
  - `Orchestration: OFF` — desligado (neutro).
  - `Orchestration: ON` — ligado e checagens locais OK (destaque).
  - `Orchestration: ON !` — ligado, mas com problema local detectado (tooltip lista a causa + `node scripts/doctor.mjs`). Verificação feita ao ativar e ao ligar para `ON` — sem polling em segundo plano.
- **Hooks nativos** (`scripts/hook.mjs`):
  - **Codex:** `UserPromptSubmit` (`$orchestration`).
  - **Antigravity:** `PreInvocation` (`invocationNum === 0`, `/orchestration`).
- **Isolamento exclusivo do Orca:** sessões abertas diretamente no Codex Desktop / `codex-tui` ou no Antigravity app / IDE / CLI são ignoradas. O hook só injeta quando há `ORCA_PANE_KEY` / `ORCA_AGENT_PANE`, `session_meta.payload.originator` começando com `orca` (Codex) ou `artifactDirectoryPath`/`transcriptPath` contendo `agy-sessions` (Antigravity).
- **Guarda de execução e versão (`runtime-active.json`):** enquanto ativo, o worker do Orca grava `~/.orca/orchestration-toggle/runtime-active.json` (`{ version, pid, startedAt }`) e remove no `deactivate()` (validando o PID). Desabilitar o plugin nas configurações do Orca, PID morto ou divergência de versão entre plugin e hook bloqueiam as injeções automaticamente (fail-closed).
- **Persistência local sem condição de corrida:**
  - `~/.orca/orchestration-toggle/state.json` guarda apenas `{ version, enabled, updatedAt }` (inicia em `OFF`, gravação atômica).
  - `~/.orca/orchestration-toggle/worker-sessions/<sha256>` guarda marcadores vazios (máximo 200) para workers, evitando corrida com cliques no toggle e sem gravar IDs brutos nem prompts.
- **Anti-recursão fail-closed:** ignora prompts de workers despachados (preâmbulo oficial e ponteiro Windows), subagentes aninhados do Antigravity (`rootConversationId !== conversationId`), sessões worker já vistas e qualquer erro ou identidade ausente.
- **Econômico em tokens:** em `ON`, injeta uma dica curta (~48 tokens) para usar a skill oficial apenas quando delegar trouxer ganho real (sem reinjetar `SKILL.md` e sem mexer em modelo/esforço). Em `OFF`, não injeta nada (`{}` / vazio).

## Pré-requisitos
- **Orca oficial** `>= 1.4.300` (aberto durante o setup).
- **Node.js** `>= 20` no `PATH` (quando o caminho do executável não tem espaços/caracteres inseguros, é fixado automaticamente).
- **Skill oficial `orchestration`** instalada para Codex e/ou Antigravity (em **Settings → Orchestration** no Orca).
- **Windows:** clone em um caminho **sem espaços** nem metacaracteres (`& | ; ^ ( ) < > \` " '`), ex.: `C:\tools\orca-orchestration-toggle`, pois o Antigravity executa hooks via `cmd /c`.

## Instalação

### Windows (PowerShell)
```powershell
git clone https://github.com/Munizada/orca-orchestration-toggle.git C:\tools\orca-orchestration-toggle
cd C:\tools\orca-orchestration-toggle
.\setup.ps1
```

### macOS / Linux (Node)
```bash
git clone https://github.com/Munizada/orca-orchestration-toggle.git
cd orca-orchestration-toggle
node scripts/setup.mjs
```

O setup:
1. Roda `node --test test/plugin.test.mjs`.
2. Cria `~/.orca/orchestration-toggle/state.json` (`OFF` se não existir; migra `workerSessions` legados preservando `enabled`).
3. Registra hooks do Codex e Antigravity de forma idempotente, com backups rotacionados (preservando hooks existentes) e verifica as skills oficiais.
4. Consulta `hooks/list` do Codex e **pede confirmação explícita** antes de adicionar `trusted_hash` em `~/.codex/config.toml` (ou passe `--approve-codex-hook`). Avisa se houver processo `codex` antigo ativo.
5. Ativa plugins no Orca e **pede confirmação explícita** antes de aprovar o fingerprint exibido (ou passe `--approve-orca-plugin`).

> **Nota (Codex):** processos `codex app-server` já abertos não recarregam `hooks.json` ou `config.toml`. Encerre processos antigos ociosos (ou reinicie o Orca) uma vez após instalar.

## Diagnóstico e recuperação
```bash
node scripts/doctor.mjs
node scripts/doctor.mjs --json
node scripts/doctor.mjs --clear-workers   # limpa marcadores se um preâmbulo colado bloqueou um chat normal
```
O `doctor.mjs` não consome tokens de IA nem altera `~/.codex/config.toml`. Verifica `state.json`, `runtime-active.json` (PID ativo + versão igual entre plugin e hook), marcadores de worker, Node no `PATH`, status do plugin no Orca, skills, validade dos `hooks.json`, trust do Codex e processos `codex` obsoletos.

## Atualização
```powershell
git pull
.\setup.ps1
```
*(macOS/Linux: `git pull && node scripts/setup.mjs`.)* Reexecutar o setup mantém o plugin instalado no Orca e o `scripts/hook.mjs` na mesma versão; se divergirem, `runtime-active.json` suprime as injeções até atualizar.

## Desinstalação
Remove apenas os hooks deste plugin (preservando todos os demais) e, opcionalmente, o plugin do Orca e os arquivos de estado:

```powershell
# Windows
.\uninstall.ps1 -RemovePlugin

# Qualquer SO
node scripts/uninstall.mjs
orca plugin uninstall local.orchestration-toggle
```

Passe `--purge-state` / `-PurgeState` para remover também `state.json`, `runtime-active.json` e `worker-sessions/`. Os backups permanecem em `~/.orca/orchestration-toggle/backups/` (até 5 por arquivo). O desinstalador exibe o cabeçalho `[hooks.state.'...']` caso você queira remover o trust manualmente do `~/.codex/config.toml`.

## Segurança e privacidade
- `capabilities: []` no `orca-plugin.json`.
- Zero rede, zero telemetria e zero chamadas extras de IA.
- Nunca grava prompts, transcrições ou credenciais (marcadores são arquivos vazios com nome SHA-256).
- Nunca altera `~/.codex/config.toml` silenciosamente nem auto-aprova fingerprints do Orca.
- Avaliação fail-closed + rejeição de metacaracteres de shell no caminho do hook.

## Limitações conhecidas
- **Toggle global:** o SDK do Orca (`statusBar.update`) é global, não por conversa/aba (pedido upstream em [stablyai/orca#94180](https://github.com/stablyai/orca/issues/94180)).
- **Somente local:** sessões SSH/WSL não chamam hooks do desktop.
- **Prefixo `/caminho` e `$VAR`:** prompts iniciados por `/<texto>` ou `$<texto>` (ou que já citam `/orchestration` / `$orchestration`) são pulados de propósito para não interferir em comandos, skills explícitas, caminhos ou variáveis.
- **Índice de trust do Codex:** o Codex indexa aprovações por posição (`user_prompt_submit:1:0`). Reordenar hooks acima do nosso exige nova aprovação; `ON !` e `doctor.mjs` detectam isso.

## Testes
```bash
node --test test/plugin.test.mjs
orca plugin validate .
```

## Licença
[MIT](LICENSE)
