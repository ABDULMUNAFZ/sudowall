# ADR 0032: Approval notifications on every OS, the live gate mode in the UI, VS Code's user files

Status: accepted (0.9.1)

## Context

The December 2026 review found three gaps:

- A paused call waited up to 120 s with no sign of it outside the UI. Only Linux had a desktop notification.
- After `enforce`, the UI said "Protecting" while gates started earlier still ran in observe mode. The UI showed the saved setting, not what the gates were actually doing.
- `protect` read only VS Code's workspace `.vscode/mcp.json`, never the user-level file most people use.

## Decision

**Desktop notifications on all three systems, on by default (`approvals.notify`).**

- Windows: a toast through Windows PowerShell's registered app id, started by absolute path under `%SystemRoot%`. The title and text reach PowerShell only as environment variables and are XML-escaped there, so nothing from a tool name lands in the script.
- macOS: `/usr/bin/osascript` with the text passed as arguments to an `on run argv` script.
- Linux: `notify-send`, as before.
- Each notification carries the server name, the tool name and the seconds left. Control and bidirectional characters are replaced, and the text is capped at 80 characters per name.

**Phone or chat notifications through `approvals.webhook`, off unless set.**

- One POST per new approval: plain text with ntfy's `Title`, `Priority` and `Tags` headers (`format: "ntfy"`, per docs.ntfy.sh/publish), or a JSON object (`format: "json"`).
- It sends the names and the deadline, never the arguments.
- The URL must be https (or http to a loopback address), with no credentials or fragment. Redirects are refused. A token is read only from an environment variable.
- The webhook is outside the decision path. The call waits for a decision in the UI whether or not the webhook succeeds, and a failure is logged as a warning.
- A notification cannot approve anything: approving from a phone would need a safe way to reach the local UI, which is not designed yet (backlog).

**Live mode.**

- `/api/state` returns `live`: for each upstream server, the mode its gate recorded on its latest checked call in the last 24 hours, read from the ledger (each `tool.call` decision records `mode`).
- The mode banner and the sidebar compare this with the saved setting. They name every server still running in the other mode, and say to restart the AI app.
- A gate reads its config when it starts. Hooks read it on every call, so they are always current.

**VS Code user files.**

`protect`, `status` and `unprotect` for `vscode` now cover:

- the default profile's `<user-data-dir>/User/mcp.json`;
- each other profile's `User/profiles/<id>/mcp.json`, when that file exists. Paths are from VS Code's `userDataProfile.ts`: `joinPath(location, 'mcp.json')`, with the default profile at `userRoamingDataHome` and others under `profiles/<id>`;
- the same files under VS Code Insiders, when Insiders is installed;
- the Copilot harness file, `$COPILOT_HOME/mcp-config.json` or else `~/.copilot/mcp-config.json` (`mcpServers` key), which VS Code's docs name as the place for new configurations.

A file with comments (JSONC) is skipped and reported, never rewritten.

## Consequences

- Windows toast: run on Windows 11 (exit 0, no error output). I did not see it on screen.
- macOS and Linux notifications: covered by command-shape tests only.
- The webhook is tested against a real local HTTP server, for success, refusal, redirect and no server.
- A profile with `useDefaultFlags.mcp` shares the default profile's file, so it needs nothing extra.
- A JSONC `mcp.json` must be wrapped by hand, or have its comments removed first.
