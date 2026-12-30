# [Feature]: Official remote command invocation API for installed plugins

> **Draft only — NOT submitted automatically.** Review before posting to `stablyai/orca`.

## Problem
When a desktop client connects to a paired remote Orca server (`orca environment add`), a status-bar plugin running on the client has no official SDK/CLI mechanism to invoke a command registered by the same plugin on the remote server (or read/write its remote settings/storage).

Today:
- `orca plugin dev request` works only for development plugins and refuses installed plugins.
- `orca plugin disable/enable --environment <name>` revokes approval on every toggle.
- Workarounds using ephemeral `terminal.create` / `terminal.read` / `terminal.close` can briefly flash a tab on the remote host and add fragility.

## Proposed solution
Expose a narrow, permission-gated remote invocation path for installed plugins over the existing paired connection, for example:
- CLI: `orca plugin call <publisher.id> <command-or-handler> [--data <json>] [--environment <selector>] [--json]`
- Host API (for plugins explicitly granted access to their own remote instance): e.g. `plugin.callRemote({ command, input })`

Security boundaries:
- Strictly scoped to the **same plugin ID** installed and already approved on the target server.
- No arbitrary shell execution; only registered plugin commands or `panels.handle` handlers.
- Respects existing pairing/environment authentication and returns structured errors on disconnect, missing plugin, or version mismatch.

## Why this matters
Plugins that bridge local UI controls with host-side agent hooks (such as an `Orchestration: ON/OFF` status bar toggle) could control the active paired server cleanly in one click — with zero ephemeral terminals, zero extra ports, and zero background daemons.

## Alternatives considered
- Ephemeral remote terminal running a local state control script via `orca terminal create/read/close --environment <name>` (works today, but opens a transient tab).
- Manual CLI commands run on the remote host.
