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
| Paired client ↔ remote Orca server | **Live-verified (Windows ↔ Windows)** | Verified on `DESKTOP-H0VJRF4` (`1.4.326`) ↔ `DESKTOP-R9KJMRB` (`1.4.327`): remote ON/OFF, local isolation, Codex & Antigravity hooks, provider switch `Antigravity → Codex`, real workers, anti-recursion markers, and ephemeral terminal cleanup |
| Claude Code | **Unsupported (deferred)** | Not wired yet |
| Remote SSH / WSL workspaces | **Unsupported (flagged `ON (local)`)** | Remote hosts cannot run desktop hook paths |

## How it works
- **Official Orca plugin** (`orca-plugin.json` + `main.mjs`): contributes a clickable status bar item via `statusBar.update` using Orca's **`trusted-worker`** execution mode with minimal **`workspace:read`** manifest host-API capability (reads focused workspace `hostId` and listens to `workspace.changed`; zero network, zero AI calls).
  - `Orchestration: OFF` / `ON` — local workspace state (accent when `ON` and checks pass).
  - `Orchestration: ON !` — local issue detected for a **selected** provider (tooltip lists the cause + `node scripts/doctor.mjs`). Checks run on activate and toggle `ON` — no background polling.
  - `Orchestration: ON (local)` — remote/unconfirmed workspace with no explicit binding configured.
  - `Orchestration: ON (<label>)` / `OFF (<label>)` — bound remote Orca server state confirmed via `scripts/state.mjs`!
  - `Orchestration: N/A (<label>)` — remote host disconnected, timed out, version-incompatible, or host identity mismatch (click retries status check instead of toggling blindly).
- **Native provider hooks** (`scripts/hook.mjs`):
  - **Codex:** `UserPromptSubmit` (`$orchestration`).
  - **Antigravity:** `PreInvocation` (`invocationNum === 0`, `/orchestration`).
- **Orca-only session isolation:** standalone Codex Desktop / `codex-tui` / Antigravity app / IDE / CLI sessions are ignored. Hooks inject only when the session carries `ORCA_PANE_KEY` / `ORCA_AGENT_PANE`, Codex `session_meta.payload.originator` starts with `orca`, or Antigravity's `artifactDirectoryPath`/`transcriptPath` contains `agy-sessions`.
- **Runtime & version guard (`runtime-active.json`):** while active, the Orca worker writes `~/.orca/orchestration-toggle/runtime-active.json` (`{ version, pid, startedAt, hostName, hostId, controlScript }`) and removes it on `deactivate()` (matched by PID). Hooks fail closed when the plugin is disabled in Orca Settings, the worker PID is dead, or the hook version differs from the running plugin version.
- **Race-free local persistence:**
  - `~/.orca/orchestration-toggle/state.json` stores only `{ version, enabled, updatedAt, providers? }` (defaults to `OFF`, written atomically; `providers` tracks selected scope so unselected agents never trigger false `!` warnings).
  - `~/.orca/orchestration-toggle/worker-sessions/<sha256>` stores empty marker files (capped at 200) for dispatched worker sessions so parallel workers never race with toggle clicks and raw session IDs/prompt text are never written.
- **Fail-closed anti-recursion:** skips dispatched worker prompts (official preamble and Windows brief pointer), nested Antigravity subagents (`rootConversationId !== conversationId`), previously seen worker sessions, and any error/missing identity.
- **Token-lean active coordinator:** when `ON`, injects a single ~115–125-token hint (82 words) instructing the agent to act as an active coordinator using Orca's official orchestration skill (splitting discovery/execution/verification, dispatching independent workers in parallel, using lighter/faster worker models for routine subtasks without changing main chat settings, and verifying the diff or checks/tests before answering; never re-injecting `SKILL.md`). When `OFF`, emits nothing / `{}`.

## Prerequisites
- **Official Orca** `>= 1.4.300` (running during setup).
- **Node.js** `>= 20` on `PATH` (when `process.execPath` has no spaces/unsafe chars, its absolute path is pinned automatically).
- **Official `orchestration` skill** installed for Codex and/or Antigravity (via Orca **Settings → Orchestration**).
- **Windows paths with spaces:** supported (`node "C:/Users/First Last/.../hook.mjs" <provider>` — quotes are added only when spaces exist, keeping clean paths byte-identical for existing Codex `trusted_hash` entries). Shell metacharacters (`& | ; ^ ( ) < > \` " '`) are still rejected.

## Client ↔ Remote Orca Server
Orca's plugin SDK (`1.4.326`) does not expose a native API to invoke commands on an installed plugin running on a paired server (tracked in [docs/upstream-remote-plugin-command-issue.md](docs/upstream-remote-plugin-command-issue.md)).

To control the paired server in one click without extra ports, HTTP servers, daemons, or touching agent terminals:
1. Install `v1.2.0+` on **both** the server PC (where the agents run) and the client laptop.
2. Bind the client explicitly once:
   ```powershell
   # Windows (paired server environment from `orca environment list`)
   .\setup.ps1 -BindRemote <env-name> -RemoteLabel "Home PC"
   # Optional: pass -RemoteWorktree id:<worktree-id> if the server has no active worktree context
   # If Orca omits the focused remote hostId on the paired client, use default key: unconfirmed
   ```
   Bindings live in `~/.orca/orchestration-toggle/remote-bindings.json` (independent per machine, storing persistent plugin `hostId` — intentionally distinct from Orca's volatile `runtimeId`).
   Legacy `state.json` files without `providers` report `providers: null` / `providersMode: "auto_all"` (expected backward-compatible default — not a migration error).
3. **How it works:** on activate, host switch, or button click (**never** on a timer/polling loop), the client opens one ephemeral terminal via `orca terminal create/read/close --environment <env>`, locates the server's installed `scripts/state.mjs` via `runtime-active.json` (reusing `lib/state-store.mjs` + cross-process `state.lock`), checks host identity + major version, sends explicit `--set on` or `--set off` (never blind toggle), confirms the echoed state, and closes only its own ephemeral handle.
   - **Tradeoff:** Orca's `terminal.create` may briefly flash a transient tab (~1–2 s) on the server before closing.

## Diagnostics
```bash
node scripts/doctor.mjs
node scripts/doctor.mjs --environment <env-name>   # inspect Orca-side plugin/agents/hooks on a paired server
```
Agent detection combines `PATH`, known standalone/managed paths, and official `orca agent installed --json` + `orca agent hooks status --json` (`source: orca_runtime` avoids recommending duplicate installs, while still requiring skill + hook + Codex trust + runtime guard for `COMPLETE`).

## Install

### Windows (PowerShell)
```powershell
git clone https://github.com/Munizada/orca-orchestration-toggle.git C:\tools\orca-orchestration-toggle
cd C:\tools\orca-orchestration-toggle
.\setup.ps1 -CheckOnly   # optional: inspect prerequisites, agents, and skills first
.\setup.ps1
```

### macOS / Linux (Node)
```bash
git clone https://github.com/Munizada/orca-orchestration-toggle.git
cd orca-orchestration-toggle
node scripts/setup.mjs --check-only
node scripts/setup.mjs
```

Useful flags: `--providers codex`, `--providers antigravity`, `--providers codex,antigravity`, `--install-skills` (explicitly invokes official `orca skills install --skill orchestration`), `--approve-codex-hook`, `--approve-orca-plugin`, `--check-only`.

The setup script:
1. Detects Node on `PATH`, Orca CLI, Codex/Antigravity binaries (both on `PATH` and common managed paths like `%LOCALAPPDATA%\agy\bin\agy.exe` and `~/.codex/.sandbox-bin/codex.exe`), and official `orchestration` skills.
2. Lets you choose which providers to configure (saving `providers` in `state.json`).
3. Runs `node --test test/plugin.test.mjs`.
4. Idempotently registers hooks only for selected providers with rotated backups (preserving all existing hooks) and offers to install missing official skills via `orca skills install` (never silently).
5. Queries Codex `hooks/list` (when selected) and **asks for explicit confirmation** before appending `trusted_hash` to `~/.codex/config.toml` (or pass `--approve-codex-hook`). Warns if an older `codex` process is still running.
6. Enables plugins in Orca and **asks for explicit confirmation** before approving the printed fingerprint (including `workspace:read` on upgrade from `1.0.x`), then reports **`COMPLETE`** vs **`PARTIAL`** with every pending item.

> **Note for Codex:** already-running `codex app-server` processes do not reload `hooks.json` or `config.toml`. Stop any idle older `codex` process (or restart Orca) once after initial install.

## Diagnostics & recovery
```bash
node scripts/doctor.mjs
node scripts/doctor.mjs --json
node scripts/doctor.mjs --clear-workers   # clears worker markers if a pasted preamble blocked a normal chat
```
`doctor.mjs` uses zero AI tokens and never modifies `~/.codex/config.toml`. It checks `state.json`, `runtime-active.json` (alive PID + hook/plugin version match), worker markers, Node on `PATH`, Orca plugin status, installed skills, hook JSON validity, Codex trust status, and stale `codex` processes.

## Update (1 command)
```powershell
# Windows
.\update.ps1          # pulls latest version, runs tests, updates Orca plugin, runs doctor
.\update.ps1 -Check   # check only, changes nothing

# macOS / Linux
node scripts/update.mjs
node scripts/update.mjs --check
```
*(Uses `git pull --ff-only`, aborts if local uncommitted changes exist, and keeps the installed Orca plugin and `scripts/hook.mjs` on the same version.)*

## Uninstall
Removes only this plugin's hooks (preserving all other hooks) and optionally removes the plugin from Orca and local state:

```powershell
# Windows
.\uninstall.ps1 -RemovePlugin

# Any OS
node scripts/uninstall.mjs
orca plugin uninstall local.orchestration-toggle
```

Pass `--purge-state` / `-PurgeState` to also remove `state.json`, `runtime-active.json`, `worker-sessions/`, `remote-bindings.json`, `host-id`, and `state.lock` (deleting `host-id` invalidates existing client bindings to this host). Backups stay in `~/.orca/orchestration-toggle/backups/` (newest 5 per file). The uninstaller prints the exact `[hooks.state.'...']` header if you want to remove the trust entry from `~/.codex/config.toml` manually.

## Security & privacy
- Manifest capability & execution model: declares only `workspace:read` for Orca's host API (to detect focused workspace `hostId` / `workspace.changed`), with `execution: "trusted-worker"` (unsandboxed Node.js running with your OS user account access so it can read/write `~/.orca/orchestration-toggle/`, inspect provider hook files, and invoke `orca`, `where.exe`/`which`, and `codex app-server`).
- Zero network calls, telemetry, or extra AI calls.
- Never stores prompt text, transcripts, or credentials (worker markers are empty SHA-256-named files).
- Backups under `~/.orca/orchestration-toggle/backups/` store up to 5 local copies per file of your own `hooks.json` / `config.toml` before edits (never transmitted anywhere).
- Remote bootstrap uses Base64 strictly for cross-shell quoting safety (`cmd.exe` / PowerShell / `sh`) — **not** as a security boundary. On the server, the loader rejects symlinks, validates the `orca-plugin.json` ID (`orchestration-toggle`) and `lib/state-store.mjs`, validates nonce format, and delegates all locking/validation/writes to `scripts/state.mjs`.
- Ambiguous `unconfirmed` remote bindings refuse automatic targeting when multiple paired Orca servers are saved (requiring an explicit `--remote-host-key`).
- **Honest trust boundary:** any process already running under your OS user account can modify `~/.orca/orchestration-toggle/` directly; this plugin protects against accidental misconfiguration and injection, not same-user compromise.
- Never silently modifies `~/.codex/config.toml` or self-approves Orca plugin fingerprints.
- Fail-closed hook evaluation + rejection of unsafe shell metacharacters in hook paths and Codex probes.

## Known limitations
- **Global toggle:** Orca's plugin SDK (`statusBar.update`) is global, not per-tab/conversation (tracked upstream in [stablyai/orca#94180](https://github.com/stablyai/orca/issues/94180)).
- **Local-only:** remote SSH/WSL sessions cannot invoke desktop hook paths.
- **Leading `/cmd` and `$VAR`:** prompts starting with a single-segment `/cmd` or `$<nonspace>` (or already containing `/orchestration` / `$orchestration`) are intentionally skipped to avoid shadowing slash commands, explicit skills, or variables. Multi-segment paths/routes such as `/api/orders` pass through.
- **Codex trust index:** Codex keys trust entries by positional index (`user_prompt_submit:1:0`). Reordering hooks above ours requires re-approving the entry; `ON !` and `doctor.mjs` flag it.

## Tests
```bash
node --test test/plugin.test.mjs
orca plugin validate .
```

## License
[MIT](LICENSE)
