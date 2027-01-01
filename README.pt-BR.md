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
| Cliente pareado ↔ servidor Orca remoto | **Validado ao vivo (Windows ↔ Windows)** | Testado entre `DESKTOP-H0VJRF4` (`1.4.326`) e `DESKTOP-R9KJMRB` (`1.4.327`): ON/OFF remoto, isolamento local, hooks Codex e Antigravity, troca `Antigravity → Codex`, workers reais, marcadores anti-recursão e fechamento dos terminais efêmeros |
| Claude Code | **Não suportado (adiado)** | Sem integração por enquanto |
| Workspaces remotos SSH / WSL | **Não suportado (sinalizado `ON (local)`)** | Hosts remotos não executam hooks locais |

## Como funciona
- **Plugin oficial do Orca** (`orca-plugin.json` + `main.mjs`): adiciona um item clicável via `statusBar.update` usando o modo **`trusted-worker`** com permissão mínima **`workspace:read`** na API de host do Orca (lê o `hostId` do workspace em foco e escuta `workspace.changed`; zero rede, zero chamadas de IA).
  - `Orchestration: OFF` / `ON` — estado do workspace local (destaque quando `ON` e sem alertas).
  - `Orchestration: ON !` — alerta local em um provedor **selecionado** (tooltip lista a causa + `node scripts/doctor.mjs`). Verificação ao ativar e ao ligar para `ON` — sem polling em segundo plano.
  - `Orchestration: ON (local)` — workspace remoto ou não confirmado sem vínculo explícito configurado.
  - `Orchestration: ON (<label>)` / `OFF (<label>)` — estado do servidor Orca remoto confirmado via `scripts/state.mjs`.
  - `Orchestration: N/A (<label>)` — servidor desconectado, timeout, versão incompatível ou identidade diferente (clicar tenta reler o status, nunca alterna às cegas).
- **Hooks nativos** (`scripts/hook.mjs`):
  - **Codex:** `UserPromptSubmit` (`$orchestration`).
  - **Antigravity:** `PreInvocation` (`invocationNum === 0`, `/orchestration`).
- **Isolamento exclusivo do Orca:** sessões abertas diretamente no Codex Desktop / `codex-tui` ou no Antigravity app / IDE / CLI são ignoradas. O hook só injeta quando há `ORCA_PANE_KEY` / `ORCA_AGENT_PANE`, `session_meta.payload.originator` começando com `orca` (Codex) ou `artifactDirectoryPath`/`transcriptPath` contendo `agy-sessions` (Antigravity).
- **Guarda de execução e versão (`runtime-active.json`):** enquanto ativo, o worker do Orca grava `~/.orca/orchestration-toggle/runtime-active.json` (`{ version, pid, startedAt, hostName, hostId, controlScript }`) e remove no `deactivate()` (validando o PID). Desabilitar o plugin nas configurações do Orca, PID morto ou divergência de versão entre plugin e hook bloqueiam as injeções automaticamente (fail-closed).
- **Persistência local sem condição de corrida:**
  - `~/.orca/orchestration-toggle/state.json` guarda apenas `{ version, enabled, updatedAt, providers? }` (inicia em `OFF`, gravação atômica; `providers` salva o escopo escolhido para não gerar alerta `!` em provedor não selecionado).
  - `~/.orca/orchestration-toggle/worker-sessions/<sha256>` guarda marcadores vazios (máximo 200) para workers, evitando corrida com cliques no toggle e sem gravar IDs brutos nem prompts.
- **Anti-recursão fail-closed:** ignora prompts de workers despachados (preâmbulo oficial e ponteiro Windows), subagentes aninhados do Antigravity (`rootConversationId !== conversationId`), sessões worker já vistas e qualquer erro ou identidade ausente.
- **Coordenador ativo e econômico em tokens:** em `ON`, injeta uma dica curta (~115–125 tokens, 82 palavras) orientando o agente a atuar como coordenador usando a skill oficial do Orca (dividindo descoberta/execução/verificação, despachando workers independentes em paralelo, usando modelos/esforço mais leves nos workers para subtarefas rotineiras sem mudar o chat principal e verificando o diff ou checks/testes antes de responder; sem reinjetar `SKILL.md`). Em `OFF`, não injeta nada (`{}` / vazio).

## Pré-requisitos
- **Orca oficial** `>= 1.4.300` (aberto durante o setup).
- **Node.js** `>= 20` no `PATH` (quando o caminho do executável não tem espaços/caracteres inseguros, é fixado automaticamente).
- **Skill oficial `orchestration`** instalada para Codex e/ou Antigravity (em **Settings → Orchestration** no Orca).
- **Caminhos Windows com espaços:** suportados (`node "C:/Users/Nome Sobrenome/.../hook.mjs" <provider>` — aspas só entram quando há espaço, preservando o comando exato sem aspas onde já existe `trusted_hash`). Metacaracteres de shell (`& | ; ^ ( ) < > \` " '`) seguem bloqueados.

## Cliente ↔ Servidor Orca Remoto
O SDK do Orca (`1.4.326`) ainda não oferece API nativa para invocar comandos de plugins instalados em servidor pareado (rascunho de feature request em [docs/upstream-remote-plugin-command-issue.md](docs/upstream-remote-plugin-command-issue.md)).

Para controlar o servidor com 1 clique sem portas extras, HTTP server, daemons nem tocar em terminais de agentes:
1. Instale a `v1.2.0+` tanto no **PC servidor** quanto no **notebook cliente**.
2. Vincule explicitamente uma única vez no notebook:
   ```powershell
   # Windows (nome do ambiente em `orca environment list`)
   .\setup.ps1 -BindRemote <nome-env> -RemoteLabel "PC Casa"
   # Opcional: passe -RemoteWorktree id:<worktree-id> se o servidor não tiver worktree ativo
   ```
   Os vínculos ficam em `~/.orca/orchestration-toggle/remote-bindings.json` (estados independentes por máquina, gravando o `hostId` persistente do plugin — diferente do `runtimeId` do Orca).
   Arquivos `state.json` legados sem `providers` retornam `providers: null` / `providersMode: "auto_all"` (comportamento retrocompatível esperado — não é erro de migração).
3. **Como funciona:** ao ativar, trocar de host ou clicar (**nunca** em loop/polling), o cliente abre 1 terminal efêmero via `orca terminal create/read/close --environment <env>`, chama o `scripts/state.mjs` instalado no servidor via `runtime-active.json` (reutilizando `lib/state-store.mjs` + `state.lock`), valida identidade + versão major, envia `--set on` ou `--set off` explícito, confirma a resposta antes de atualizar o botão e fecha somente o próprio terminal.
   - **Tradeoff:** `terminal.create` pode piscar rapidamente uma aba efêmera (~1–2 s) no servidor antes de fechar.

## Diagnóstico remoto e local
```bash
node scripts/doctor.mjs
node scripts/doctor.mjs --environment <nome-env>   # inspeciona plugin/agentes/hooks do Orca no servidor pareado
```
A detecção combina `PATH`, caminhos standalone/gerenciados e os comandos oficiais `orca agent installed --json` + `orca agent hooks status --json` (`source: orca_runtime` evita recomendar reinstalação duplicada, mas ainda exige skill + hook + trust do Codex + runtime guard para `COMPLETE`).

## Instalação

### Windows (PowerShell)
```powershell
git clone https://github.com/Munizada/orca-orchestration-toggle.git C:\tools\orca-orchestration-toggle
cd C:\tools\orca-orchestration-toggle
.\setup.ps1 -CheckOnly   # opcional: verifica pré-requisitos, agentes e skills antes
.\setup.ps1
```

### macOS / Linux (Node)
```bash
git clone https://github.com/Munizada/orca-orchestration-toggle.git
cd orca-orchestration-toggle
node scripts/setup.mjs --check-only
node scripts/setup.mjs
```

Flags úteis: `--providers codex`, `--providers antigravity`, `--providers codex,antigravity`, `--install-skills` (executa `orca skills install --skill orchestration`), `--approve-codex-hook`, `--approve-orca-plugin`, `--check-only`.

O setup:
1. Detecta Node no `PATH`, Orca CLI, binários de Codex/Antigravity (no `PATH` e em locais gerenciados conhecidos como `%LOCALAPPDATA%\agy\bin\agy.exe` e `~/.codex/.sandbox-bin/codex.exe`) e as skills oficiais `orchestration`.
2. Permite escolher quais provedores configurar (gravando `providers` no `state.json`).
3. Roda `node --test test/plugin.test.mjs`.
4. Registra hooks apenas dos provedores escolhidos de forma idempotente, com backups rotacionados (preservando hooks existentes) e oferece instalar skills oficiais ausentes via `orca skills install` (nunca silenciosamente).
5. Consulta `hooks/list` do Codex (quando selecionado) e **pede confirmação explícita** antes de adicionar `trusted_hash` em `~/.codex/config.toml` (ou passe `--approve-codex-hook`). Avisa se houver processo `codex` antigo ativo.
6. Ativa plugins no Orca e **pede confirmação explícita** antes de aprovar o fingerprint exibido (incluindo `workspace:read` ao atualizar da `1.0.x`), encerrando com status **`COMPLETE`** ou **`PARTIAL`** e lista de pendências.

> **Nota (Codex):** processos `codex app-server` já abertos não recarregam `hooks.json` ou `config.toml`. Encerre processos antigos ociosos (ou reinicie o Orca) uma vez após instalar.

## Diagnóstico e recuperação
```bash
node scripts/doctor.mjs
node scripts/doctor.mjs --json
node scripts/doctor.mjs --clear-workers   # limpa marcadores se um preâmbulo colado bloqueou um chat normal
```
O `doctor.mjs` não consome tokens de IA nem altera `~/.codex/config.toml`. Verifica `state.json`, `runtime-active.json` (PID ativo + versão igual entre plugin e hook), marcadores de worker, Node no `PATH`, status do plugin no Orca, skills, validade dos `hooks.json`, trust do Codex e processos `codex` obsoletos.

## Atualização (1 comando)
```powershell
# Windows
.\update.ps1          # baixa a versão nova, roda testes, atualiza no Orca e roda o doctor
.\update.ps1 -Check   # só verifica se há atualização, sem mudar nada

# macOS / Linux
node scripts/update.mjs
node scripts/update.mjs --check
```
*(Usa `git pull --ff-only`, aborta se houver alterações locais sem commit e mantém o plugin no Orca e o `scripts/hook.mjs` sempre na mesma versão.)*

## Desinstalação
Remove apenas os hooks deste plugin (preservando todos os demais) e, opcionalmente, o plugin do Orca e os arquivos de estado:

```powershell
# Windows
.\uninstall.ps1 -RemovePlugin

# Qualquer SO
node scripts/uninstall.mjs
orca plugin uninstall local.orchestration-toggle
```

Passe `--purge-state` / `-PurgeState` para remover também `state.json`, `runtime-active.json`, `worker-sessions/`, `remote-bindings.json`, `host-id` e `state.lock` (apagar `host-id` invalida vínculos de clientes existentes para este host). Os backups permanecem em `~/.orca/orchestration-toggle/backups/` (até 5 por arquivo). O desinstalador exibe o cabeçalho `[hooks.state.'...']` caso você queira remover o trust manualmente do `~/.codex/config.toml`.

## Segurança e privacidade
- Permissão do manifesto e modo de execução: declara apenas `workspace:read` na API de host do Orca (para detectar `hostId` / `workspace.changed`), mas roda como `execution: "trusted-worker"` (Node.js sem sandbox com acesso da conta do usuário do SO para ler/gravar `~/.orca/orchestration-toggle/`, inspecionar hooks dos provedores e executar `orca`, `where.exe`/`which` e `codex app-server`).
- Zero rede, zero telemetria e zero chamadas extras de IA.
- Nunca grava prompts, transcrições ou credenciais (marcadores são arquivos vazios com nome SHA-256).
- Os backups em `~/.orca/orchestration-toggle/backups/` guardam até 5 cópias locais por arquivo dos seus próprios `hooks.json` / `config.toml` antes de editar (nunca enviados para fora).
- O loader remoto usa Base64 apenas para escapar aspas entre `cmd.exe`, PowerShell e `sh` — **não** como mecanismo de segurança. No servidor, o loader rejeita symlinks, valida `orca-plugin.json` (`id: orchestration-toggle`) e `lib/state-store.mjs`, valida o formato do nonce e delega lock/validação/gravação ao `scripts/state.mjs`.
- Vínculos remotos `unconfirmed` são bloqueados automaticamente quando há múltiplos servidores pareados salvos (exigindo `--remote-host-key` explícito).
- **Fronteira de confiança honesta:** qualquer processo rodando com o mesmo usuário do SO já consegue alterar `~/.orca/orchestration-toggle/`; o plugin protege contra erros, ambiguidades e injeções, não contra comprometimento da própria conta do usuário.
- Nunca altera `~/.codex/config.toml` silenciosamente nem auto-aprova fingerprints do Orca.
- Avaliação fail-closed + rejeição de metacaracteres de shell em caminhos de hooks e na consulta ao Codex.

## Limitações conhecidas
- **Toggle global:** o SDK do Orca (`statusBar.update`) é global, não por conversa/aba (pedido upstream em [stablyai/orca#94180](https://github.com/stablyai/orca/issues/94180)).
- **Somente local:** sessões SSH/WSL não chamam hooks do desktop.
- **Prefixo `/cmd` e `$VAR`:** prompts iniciados por `/cmd` de segmento único ou `$<texto>` (ou que já citam `/orchestration` / `$orchestration`) são pulados de propósito para não interferir em comandos, skills explícitas ou variáveis. Caminhos/rotas com múltiplos segmentos como `/api/orders` passam normalmente.
- **Índice de trust do Codex:** o Codex indexa aprovações por posição (`user_prompt_submit:1:0`). Reordenar hooks acima do nosso exige nova aprovação; `ON !` e `doctor.mjs` detectam isso.

## Testes
```bash
node --test test/plugin.test.mjs
orca plugin validate .
```

## Licença
[MIT](LICENSE)
