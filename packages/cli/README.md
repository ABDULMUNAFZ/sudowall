# SudoWall

**An open-source firewall for AI agents. Nothing moves until it's checked.**

AI agents read email, tickets and web pages and call tools with your credentials. A hidden line in any of them can trick an agent into emailing data out, issuing a refund, paying a stranger or running a command (prompt injection). SudoWall sits between the agent and its MCP tools. It checks every tool call before it runs, pauses risky ones for a human or blocks them outright, and keeps a signed, hash-chained record of everything the agent did.

## Start in three commands

Requires Node.js 24.11 or newer. Runs on macOS, Linux and Windows.

```sh
npx -y sudowall demo --quick    # 30 s: a support agent reads a poisoned ticket; SudoWall stops it
npx -y sudowall setup           # protect Claude Code, Claude Desktop, Cursor, VS Code, Windsurf, Gemini CLI
npx -y sudowall doctor          # check everything; prints the exact fix for each problem
```

`setup` starts in observe mode (records, blocks nothing). Watch with `npx -y sudowall ui`, then `npx -y sudowall enforce`. Packs: `--template support-agent`, `devops-agent`, `money-moving`, `dodo-payments`, `everyday`. Test one call against your policy with `npx -y sudowall simulate <tool> --args '<json>'`.

Or paste this into your AI agent:

```text
Set up SudoWall (https://www.sudowall.tech), an open-source firewall for your MCP tools.
1. Check that `node -v` is 24.11 or newer. If not, stop and tell me.
2. Run `npx -y sudowall demo --quick --ci` and show me its Summary.
3. Run `npx -y sudowall setup`. Add `--template support-agent` if I mostly use you for support tickets, `--template devops-agent` for code and infrastructure, `--template money-moving` for payments.
4. Run `npx -y sudowall doctor` and fix what it reports, asking me first.
5. Tell me what changed, to restart this app, to watch decisions with `npx -y sudowall ui`, and to run `npx -y sudowall enforce` when they look right.
Do not change anything else.
```

## The full payments demo

```sh
npx -y sudowall demo
```

The demo starts a private local test chain, puts SudoWall in front of two real MCP servers (a filesystem server holding a poisoned inbox, and a testnet payments server), and runs a scripted agent (fixed tool calls, no LLM) that:

| Agent action                          | SudoWall                                                   |
| ------------------------------------- | ---------------------------------------------------------- |
| Pays an address hidden in an email    | Pauses it and asks you in the local approval UI            |
| Pays a lookalike of a trusted address | Blocks it (address poisoning)                              |
| Pays an allowlisted address           | Lets it through: a real transaction on the local chain     |
| Afterwards                            | `ledger verify` passes, then catches an edit to the record |

The demo installs the pinned, checksum-verified Foundry release (Anvil) if it is missing. On Intel Macs, Anvil also needs `brew install libusb`.

## Wrap one server by hand

```sh
npx -y sudowall init
claude mcp add my-server -- npx -y sudowall wrap --config <config> -- <your server command>
npx -y sudowall ui --config <config>
```

`init` writes a starter config in observe mode (records decisions, blocks nothing) and a policy template. Run `npx -y sudowall enforce --config <config>` when the decisions look right.

## How it works

1. **Label sources.** Output from tools like email, web and files is untrusted.
2. **Match values.** If an address, email, URL or amount in a later tool call was copied from untrusted content, or looks like a known value but differs, the gate knows.
3. **Apply policy.** Fixed rules (no AI judge) decide allow, ask or block, and explain why.
4. **Record.** Every call and decision goes into a signed, hash-chained ledger that `sudowall ledger verify` checks.

## Honest limits

- It only sees tool calls that go through it, and today that means MCP.
- It catches structured values copied exactly or nearly (addresses, emails, URLs, amounts), not fully reworded free text.
- The ledger proves the record was not edited. It does not prove the agent behaved well.

Source, docs and issues: https://github.com/ABDULMUNAFZ/sudowall. Apache-2.0.
