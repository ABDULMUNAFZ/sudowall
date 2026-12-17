# Hooks: checking a coding agent's built-in tools

An MCP gateway sees only MCP calls. Coding agents also run tools of their own: Claude Code's `Bash`, `WebFetch`, `WebSearch`, `Write` and `Edit`, and Cursor's shell. An external review of 0.9.0 showed that a poisoned page could make the agent send data out with `curl` or a fetch, and SudoWall never saw it. Hooks close that gap for the two agents that offer them.

`sudowall protect --apply` installs them; `sudowall unprotect --apply` removes them; `sudowall status` reports them ("Built-in tools: checked / NOT CHECKED"). `--no-hooks` leaves them out.

## What runs when

The client starts `sudowall hook <client> --config <config>` with the call as JSON on stdin. The hook uses the gateway's own pieces: the same config, policy, provenance index and signed ledger. Each call is one short process, and everything it needs is in the shared state database.

| Client      | Before the tool runs                                                                                                                                                                           | After it ran                                                                                                                                 |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | `PreToolUse`, matcher `^(?!mcp__)(?!(Read\|Grep\|Glob\|LS\|TodoWrite\|NotebookRead)$).+`: every built-in tool except local reads, and any tool added later. `onFailure: "block"`, timeout 30 s | `PostToolUse` for `Bash`, `BashOutput`, `WebFetch`, `WebSearch`, `Read`, `Grep`, `Task`, `Agent`: the result is indexed as untrusted content |
| Cursor      | `beforeShellExecution` (`failClosed: true`, timeout 30 s)                                                                                                                                      | `postToolUse` for `Shell`, `Read`, `Grep`, `Task`                                                                                            |

MCP tools are left to `sudowall wrap` (the matchers exclude them, and the hook ignores them), so no call is recorded twice.

The policy sees server `claude-code` or `cursor` and the client's own tool name (`Bash`, `WebFetch`, `Shell`). The templates' rules for any tool apply: a URL on a host named by untrusted content with a changed path or query asks, a credential in any argument asks, and in `everyday`, `support-agent` and `money-moving` a value copied from untrusted content asks, except in reads, links followed as written and local file edits (data leaves only through tools that reach the network, which are checked).

## Answers

| Decision | Claude Code                                                               | Cursor                                        |
| -------- | ------------------------------------------------------------------------- | --------------------------------------------- |
| allow    | No output: Claude Code's own permission rules still apply                 | `{"permission": "allow"}`                     |
| ask      | `permissionDecision: "ask"`: Claude Code asks you, with SudoWall's reason | `{"permission": "ask", ...}` with the reason  |
| block    | Exit code 2; the reason goes to the model                                 | `{"permission": "deny", ...}` with the reason |

- **No person to ask.** When Claude Code runs with `bypassPermissions`, `dontAsk` or `auto`, an `ask` would not reach a person, so the hook blocks instead and records the built-in rule `no-person-to-ask`.
- **Observe mode** records the decision and answers allow (no output in Claude Code).
- **Fail closed.** Input that cannot be read, a policy or state database that cannot be opened, or an event that cannot be recorded (in enforce mode) blocks the call. A hook that does not start or times out blocks it too, through `onFailure: "block"` (Claude Code) and `failClosed: true` (Cursor). A failure after a tool ran cannot undo it; it is reported on stderr.
- **Approvals happen in the client.** The client's own prompt is the approval; SudoWall's web UI is not involved, so no call waits on it.

## Ledger

Each session gets `session.started` and `policy.loaded` once (ids derived from the client's session id, so separate processes agree). A checked call is a `tool.call` with its decision; its result is a `tool.result` linked to it. A read-only tool that was not checked before it ran gets a `tool.call` with the reason "Not checked before it ran (a read-only tool)" next to its result, so incident reports can show where content came from. `rawSha256` is the hash of the hook input the client sent. Every hook process signs what it appended before it exits.

## Cost

Measured on Windows 11 with Node 24.22: about 0.57 s per hook call from the published package (installed with npm), and 0.45 to 0.7 s from the repository build. Starting Node alone takes about 0.16 s; most of the rest is loading modules from disk. Through npx it is about 3.4 s, so `protect` installs hooks that start the installed copy directly, and tells you to install SudoWall once if `protect` itself was started through npx. Read-only local tools are not checked before they run, which keeps the cost off the most frequent calls.

## Limits

- **Other agents.** VS Code, Windsurf and Gemini CLI built-in tools are not covered.
- **Cursor gaps.** Cursor has no hook for its web fetch, and its `preToolUse` cannot ask, so file writes are not checked in Cursor.
- **Cursor documentation.** Cursor's hook documentation now redirects to `docs.grok.com/build/agents-window/hooks`, which this follows. It does not say whether `"permission": "allow"` overrides Cursor's own command approval settings.
- **Not tested inside the clients.** The hook contract was checked against the clients' current documentation and with the real `sudowall hook` process. It has not been checked with a running Claude Code or Cursor on this machine yet.
