# ADR 0030: Hooks for coding agents' built-in tools

Status: accepted (0.9.1)

## Context

The review of 0.9.0 showed that Claude Code's Bash, WebFetch and Write, and Cursor's terminal, never pass through an MCP gateway, so a poisoned page could have the agent send data out unchecked. Both clients offer hooks that run a command before and after a tool call and accept allow, ask or deny. Their current references were read before writing this: the Claude Code hooks reference (code.claude.com/docs/en/hooks), and Cursor's hooks page, which cursor.com now redirects to docs.grok.com/build/agents-window/hooks.

## Decision

- **One command and one pipeline.** `sudowall hook <client>` uses the gateway's config, policy pipeline, provenance index and signed ledger, through `HookGate` in the gateway package. Calls are recorded as `tool.call` and `tool.result` under server `claude-code` or `cursor`, with the client's tool names.
- **Fail closed.** Every failure of a `pre` hook blocks: exit 2 in Claude Code, `permission: deny` in Cursor. The installed entries set `onFailure: "block"` (Claude Code) and `failClosed: true` (Cursor), so a hook that cannot start or times out blocks too.
- **SudoWall's allow is not an approval.** In Claude Code the hook prints nothing on allow, so the client's own permission rules still decide. Cursor needs a `permission` value, so it gets `allow`.
- **No silent asks.** When Claude Code's permission mode means no person would see an `ask` (`bypassPermissions`, `dontAsk`, `auto`), the call is blocked and the ledger records the built-in rule `no-person-to-ask`. The schema requires the verdict to equal the strictest matched rule, so the block is recorded as a rule, not as a silent change.
- **Cost.** Each hook is a process (about 0.5 to 0.7 s on Windows, about 3.4 s through npx). The hook therefore starts the installed copy with the absolute node path, and `bin.ts` takes a fast path for `hook` that loads only what it needs. Local read tools are checked only after they run (their results are indexed); every other built-in tool, including tools added later, is checked before it runs.
- **Templates.** The catch-all rules exclude the agents' read tools, links followed as written, and local file edits (`WebFetch`, `WebSearch`, `Read`, `Grep`, `Glob`, `LS`, `TodoWrite`, `Write`, `Edit`, `MultiEdit`, `NotebookEdit`). Data leaves only through network tools, which stay checked. A changed URL on an untrusted host, and credentials, are still asked in every tool.
- **Rejected.** Gating MCP tools in hooks as well: they are already gated by `wrap`, and checking them twice would record every call twice. A resident daemon to cut latency: it is worth doing, but it is a bigger change with its own failure modes (backlog).

## Consequences

- Built-in tools of Claude Code and Cursor's shell are checked and recorded. Other agents' built-in tools, Cursor's web fetch and Cursor's file writes are not (README Limitations).
- `protect` writes `~/.claude/settings.json` and `~/.cursor/hooks.json`, with a backup, and `unprotect` removes only SudoWall's entries.
- The hook contract is tested with the real CLI process; it has not yet been run inside the clients on the development machine.
