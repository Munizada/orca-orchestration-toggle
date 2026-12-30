# Orca Orchestration Toggle

**English** | [Português (BR)](README.pt-BR.md)

A lightweight, zero-dependency global **`Orchestration: OFF / ON`** status bar toggle for **Orca ADE** — no fork, no app patches, and official auto-updates stay intact.

![Orca status bar toggle preview](assets/status-bar.png)

> **Scope:** Supports **local** **Codex** (`UserPromptSubmit`) and **Antigravity** (`PreInvocation`) Native Chat sessions on official Orca `>= 1.4.300`. It **does not** create a custom orchestration engine or skill — it reuses Orca's official `orchestration` skill.

## Compatibility matrix

| Target | Status | Notes |
| --- | --- | --- |
| Windows 11 + Orca `1.4.326` + Codex `0.180.0` | **Experimentally confirmed** | Live status bar toggle, `ON`/`OFF` turn injection, real worker round-trip, anti-recursion |
| Windows 11 + Orca `1.4.326` + Antigravity `1.6.5` | **Experimentally confirmed** | Live status bar toggle, `ON`/`OFF` turn injection, isolated `agy acp` tests |
| Ubuntu / macOS | **CI unit tests only** | GitHub Actions passes `node --test`; live Orca UI not yet verified on these OSes |
| Claude Code | **Unsupported (deferred)** | Not wired yet |
| Remote SSH / WSL sessions | **Unsupported** | Remote hosts cannot run desktop hook paths |

## How it works
- **Official Orca plugin** (`orca-plugin.json` + `main.mjs`): contributes a clickable status bar item via `statusBar.update` (`capabilities: []`, zero extra permissions, zero AI calls).
  - `Orchestration: OFF` — disabled (neutral).
  - `Orchestration: ON` — enabled and local checks passed (accent).
  - `Orchestration: ON !` — enabled, but a local issue was detected (warning tooltip lists the cause + `node scripts/doctor.mjs`). Checks run on plugin activation and when toggling `ON` — no background polling.
- **Native provider hooks** (`scripts/hook.mjs`):
  - **Codex:** `UserPromptSubmit` (`$orchestration`).
  - **Antigravity:** `PreInvocation` (`invocationNum === 0`, `/orchestration`).
- **Orca-only session isolation:** standalone Codex Desktop / `codex-tui` / Antigravity app / IDE / CLI sessions are ignored. Hooks inject only when the session carries `ORCA_PANE_KEY` / `ORCA_AGENT_PANE`, Codex `session_meta.payload.originator` starts with `orca`, or Antigravity's `artifactDirectoryPath`/`transcriptPath` contains `agy-sessions`.
- **Runtime & version guard (`runtime-active.json`):** while active, the Orca worker writes `~/.orca/orchestration-toggle/runtime-active.json` (`{ version, pid, startedAt }`) and removes it on `deactivate()` (matched by PID). Hooks fail closed when the plugin is disabled in Orca Settings, the worker PID is dead, or the hook version differs from the running plugin version.
- **Race-free local persistence:**
  - `~/.orca/orchestration-toggle/state.json` stores only `{ version, enabled, updatedAt }` (defaults to `OFF`, written atomically).
  - `~/.orca/orchestration-toggle/worker-sessions/<sha256>` stores empty marker files (capped at 200) for dispatched worker sessions so parallel workers never race with toggle clicks and raw session IDs/prompt text are never written.
- **Fail-closed anti-recursion:** skips dispatched worker prompts (official preamble and Windows brief pointer), nested Antigravity subagents (`rootConversationId !== conversationId`), previously seen worker sessions, and any error/missing identity.
- **Token-lean:** when `ON`, injects a single ~48-token hint telling the agent to use Orca's official orchestration skill only when delegation brings real benefit (never re-injecting `SKILL.md`, never changing configured models/effort/limits). When `OFF`, emits nothing / `{}`.

## Prerequisites
- **Official Orca** `>= 1.4.300` (running during setup).
- **Node.js** `>= 20` on `PATH` (when `process.execPath` has no spaces/unsafe chars, its absolute path is pinned automatically).
- **Official `orchestration` skill** installed for Codex and/or Antigravity (via Orca **Settings → Orchestration**).
- **Windows:** clone to a path **without spaces** or shell metacharacters (`& | ; ^ ( ) < > \` " '`), e.g. `C:\tools\orca-orchestration-toggle`, because Antigravity runs hooks through `cmd /c`.

## Install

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

The setup script:
1. Runs `node --test test/plugin.test.mjs`.
2. Creates `~/.orca/orchestration-toggle/state.json` (`OFF` if missing; migrates legacy `workerSessions` while preserving `enabled`).
3. Idempotently registers Codex and Antigravity hooks with rotated backups (preserving all existing hooks) and checks that the official `orchestration` skill exists.
4. Queries Codex `hooks/list` and **asks for explicit confirmation** before appending `trusted_hash` to `~/.codex/config.toml` (or pass `--approve-codex-hook`). Warns if an older `codex` process is still running.
5. Enables plugins in Orca and **asks for explicit confirmation** before approving the printed fingerprint (or pass `--approve-orca-plugin`).

> **Note for Codex:** already-running `codex app-server` processes do not reload `hooks.json` or `config.toml`. Stop any idle older `codex` process (or restart Orca) once after initial install.

## Diagnostics & recovery
```bash
node scripts/doctor.mjs
node scripts/doctor.mjs --json
node scripts/doctor.mjs --clear-workers   # clears worker markers if a pasted preamble blocked a normal chat
```
`doctor.mjs` uses zero AI tokens and never modifies `~/.codex/config.toml`. It checks `state.json`, `runtime-active.json` (alive PID + hook/plugin version match), worker markers, Node on `PATH`, Orca plugin status, installed skills, hook JSON validity, Codex trust status, and stale `codex` processes.

## Update
```powershell
git pull
.\setup.ps1
```
*(Mac/Linux: `git pull && node scripts/setup.mjs`.)* Re-running setup keeps the installed Orca plugin and `scripts/hook.mjs` on the same version; if they ever drift, `runtime-active.json` suppresses injections until updated.

## Uninstall
Removes only this plugin's hooks (preserving all other hooks) and optionally removes the plugin from Orca and local state:

```powershell
# Windows
.\uninstall.ps1 -RemovePlugin

# Any OS
node scripts/uninstall.mjs
orca plugin uninstall local.orchestration-toggle
```

Pass `--purge-state` / `-PurgeState` to also remove `state.json`, `runtime-active.json`, and `worker-sessions/`. Backups stay in `~/.orca/orchestration-toggle/backups/` (newest 5 per file). The uninstaller prints the exact `[hooks.state.'...']` header if you want to remove the trust entry from `~/.codex/config.toml` manually.

## Security & privacy
- `capabilities: []` in `orca-plugin.json`.
- Zero network calls, telemetry, or extra AI calls.
- Never stores prompt text, transcripts, or credentials (worker markers are empty SHA-256-named files).
- Never silently modifies `~/.codex/config.toml` or self-approves Orca plugin fingerprints.
- Fail-closed hook evaluation + rejection of unsafe shell metacharacters in hook paths.

## Known limitations
- **Global toggle:** Orca's plugin SDK (`statusBar.update`) is global, not per-tab/conversation (tracked upstream in [stablyai/orca#94180](https://github.com/stablyai/orca/issues/94180)).
- **Local-only:** remote SSH/WSL sessions cannot invoke desktop hook paths.
- **Leading `/path` and `$VAR`:** prompts starting with `/<nonspace>` or `$<nonspace>` (or already containing `/orchestration` / `$orchestration`) are intentionally skipped to avoid shadowing slash commands, explicit skills, paths, or variables.
- **Codex trust index:** Codex keys trust entries by positional index (`user_prompt_submit:1:0`). Reordering hooks above ours requires re-approving the entry; `ON !` and `doctor.mjs` flag it.

## Tests
```bash
node --test test/plugin.test.mjs
orca plugin validate .
```

## License
[MIT](LICENSE)
