# Orca Orchestration Toggle

Botão global **`Orchestration: OFF / ON`** na barra de status oficial do **Orca ADE**, sem fork, sem patch no app e preservando 100% das atualizações automáticas.

## Como funciona
- **Plugin oficial** (`orca-plugin.json` + `main.mjs`): usa `StatusBarItemContribution` + `statusBar.update` com `capabilities: []` (zero permissões extras, zero chamadas próprias de IA).
- **Hooks nativos dos provedores** (`scripts/hook.mjs`):
  - **Codex**: `UserPromptSubmit` (`$orchestration`).
  - **Antigravity**: `PreInvocation` (`invocationNum === 0`, `/orchestration`).
- **Estado compartilhado** (`~/.orca/orchestration-toggle/state.json`): começa em `OFF`, gravação atômica, persiste ao reiniciar o Orca. Armazena apenas `enabled`, `updatedAt` e UUIDs opacos (limite de 200) — **nunca salva texto de mensagens nem credenciais**.
- **Anti-recursão (fail-closed)**: bloqueia ativação em workers (preâmbulo oficial, brief pointer Windows, subagentes com `rootConversationId` diferente e sessões worker já vistas). Em qualquer erro/estado inválido, não injeta nada.
- **Economia de tokens**: instrução de ativação mínima (~48 tokens), nunca reinjeta a `SKILL.md` inteira, respeita modelos/esforço/limites do Orca e não cria workers para tarefas triviais. Quando `OFF`, retorna saída vazia/`{}` (zero tokens extras).

## Pré-requisitos
- **Orca oficial** `>= 1.4.300` (aberto durante o setup).
- **Node.js** `>= 20` no `PATH`.
- **Skill oficial `orchestration`** já instalada no Orca para o provedor usado (este projeto **não** cria outra skill).
- **Windows:** clone em um caminho **sem espaços** nem caracteres especiais (`& | ; ^ ( ) < > " '`), por exemplo `C:\tools\orca-orchestration-toggle`, por causa do `cmd /c` nos hooks do Antigravity.

## Instalação (1 comando)

### Windows (PowerShell)
```powershell
git clone https://github.com/Munizada/orca-orchestration-toggle.git C:\tools\orca-orchestration-toggle
cd C:\tools\orca-orchestration-toggle
.\setup.ps1
```

### Qualquer sistema (Node)
```bash
git clone https://github.com/Munizada/orca-orchestration-toggle.git
cd orca-orchestration-toggle
node scripts/setup.mjs
```

O instalador guiado:
1. Executa os testes unitários (`node --test`).
2. Cria `~/.orca/orchestration-toggle/state.json` em `OFF` (preservando se já existir).
3. Registra os hooks em `~/.codex/hooks.json` e `~/.gemini/config/hooks.json` de forma idempotente, com backup automático e preservando seus hooks existentes.
4. Consulta o `hooks/list` do Codex e **pede sua confirmação explícita** antes de gravar o `trusted_hash` em `~/.codex/config.toml` (Opção A; ou passe `-ApproveCodexHook` / `--approve-codex-hook`).
5. Ativa o sistema de plugins no Orca e **pede confirmação** antes de aprovar o fingerprint exibido pelo Orca (ou passe `-ApproveOrcaPlugin` / `--approve-orca-plugin`).

> **Importante (Codex):** se já houver um `codex.exe` rodando antes da instalação, ele não recarrega `hooks.json`/`config.toml` até ser reiniciado. Encerre o processo antigo (quando não houver turno ativo) ou reinicie o Orca.

## Atualizar
```powershell
git pull
.\setup.ps1
```

## Desinstalar
Remove apenas os hooks e o plugin deste projeto, preservando todos os outros hooks:

```powershell
# Windows
.\uninstall.ps1 -RemovePlugin

# Ou com Node + Orca CLI
node scripts/uninstall.mjs
orca plugin uninstall local.orchestration-toggle
```

Adicione `-PurgeState` / `--purge-state` para apagar também `~/.orca/orchestration-toggle/state.json`. Backups ficam em `~/.orca/orchestration-toggle/backups/`.

## Segurança e privacidade
- **Zero permissões extras no Orca:** `capabilities: []` no `orca-plugin.json`.
- **Zero chamadas de rede ou IA:** o plugin e os hooks funcionam 100% localmente.
- **Zero coleta de conteúdo:** `~/.orca/orchestration-toggle/state.json` guarda apenas `enabled`, `updatedAt` e UUIDs opacos de sessão (limite de 200) — nunca texto de mensagens nem credenciais.
- **Aprovação explícita:** `setup.mjs` nunca grava `~/.codex/config.toml` nem aprova o plugin no Orca sem confirmação explícita do usuário (e sempre cria backup antes de editar `hooks.json`/`config.toml`).
- **Fail-closed:** em erro de leitura/parse, ausência de `session_id`/`conversationId` ou prompt de worker detectado, o hook não injeta nada.
- **Caminho seguro:** o instalador recusa caminhos contendo metacaracteres de shell (`& | ; ^ ( ) < > \` " '`) ao registrar os hooks.

## Limitações conhecidas
- **Toggle global:** o SDK oficial do Orca só permite itens globais na barra de status (não por aba/conversa).
- **Aprovação inicial do Codex:** é feita uma única vez na instalação; atualizações normais do Orca não exigem repetir o processo.
- **Compatibilidade futura:** depende do contrato público `pluginApi: 1` do Orca e dos formatos de hook nativos do Codex e do Antigravity.

## Testes
```bash
node --test test/plugin.test.mjs
orca plugin validate .
```

## Licença
[MIT](LICENSE)
