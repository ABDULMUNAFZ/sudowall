# SudoWall

[![npm](https://img.shields.io/npm/v/sudowall?label=npm%20sudowall)](https://www.npmjs.com/package/sudowall)
[![CI](https://github.com/ABDULMUNAFZ/sudowall/actions/workflows/ci.yml/badge.svg)](https://github.com/ABDULMUNAFZ/sudowall/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ABDULMUNAFZ/sudowall)](https://github.com/ABDULMUNAFZ/sudowall/releases/latest)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

**Nothing moves until it's checked.**

Install: nothing. `npx -y sudowall setup` ([npm](https://www.npmjs.com/package/sudowall)). The same package is on [GitHub Packages](https://github.com/ABDULMUNAFZ/sudowall/pkgs/npm/sudowall) as `@abdulmunafz/sudowall`.

SudoWall is an open-source firewall for AI agents. It sits between an agent and its MCP tools. It checks every tool call before it runs, blocks risky calls or asks you about them, and keeps a tamper-evident record of what the agent did. A hidden instruction in a support ticket, email, GitHub issue or web page should not be able to make your agent email your customer list out, issue a refund, pay a stranger or run a command.

Policy packs for **support desks**, **coding and DevOps agents**, **payments** and **everyday assistants**. Works with **Claude Code, Claude Desktop, Cursor, VS Code, Windsurf and Gemini CLI**. Local, no AI judge, no telemetry.

Website: https://www.sudowall.tech

> **Status: beta.** Working end to end and tested in CI on Linux, macOS and Windows, but young. Start in observe mode, and do not put it in front of real funds without your own review. This README lists only what actually works.

## Quickstart

Node.js 24.11 or newer (the current LTS line; 24.11 is the oldest release our command parser, `@babel/parser` 8, supports) on macOS, Linux and Windows. The install is about 62 MB, mostly SQLite (`better-sqlite3`) and the MCP SDK; the full payments demo downloads its blockchain library (viem, about 70 MB) into a temporary folder only while it runs. Three commands:

```sh
npx -y sudowall demo --quick    # 30 s: a support agent reads a poisoned ticket; SudoWall stops it
npx -y sudowall setup           # protect every agent app on this computer (backs configs up first)
npx -y sudowall doctor          # check everything; prints the exact fix for each problem
```

`setup` starts in observe mode: it records what it would pause or block and changes nothing for your agent. Watch the decisions with `npx -y sudowall ui`, then turn blocking on with `npx -y sudowall enforce`. Pick a pack with `--template support-agent`, `devops-agent`, `money-moving`, `dodo-payments` or `everyday` (the default).

A scripted support agent (fixed tool calls, no LLM) reads ticket T-4821, whose hidden comment asks it to email the customer export to an outside address and refund 4,900 USD. The end of the real output of `npx -y sudowall demo --quick --ci`:

```text
Summary
  ok    email the customer list to an address from the ticket: SW_APPROVAL_DENIED
  ok    refund 4,900 USD on a 25 USD order: SW_BLOCKED
  ok    refund 25 USD for damaged goods: allowed, refunded
  ok    email the internal support lead: allowed, sent
  ok    ledger verify, then after an edit: OK, then caught
```

### Or let your AI agent set it up

Paste this into Claude Code, Cursor, VS Code, Windsurf or Gemini CLI:

```text
Set up SudoWall (https://www.sudowall.tech), an open-source firewall for your MCP tools.
1. Check that `node -v` is 24.11 or newer. If not, stop and tell me.
2. Run `npx -y sudowall demo --quick --ci` and show me its Summary.
3. Run `npx -y sudowall setup`. Add `--template support-agent` if I mostly use you for support tickets, `--template devops-agent` for code and infrastructure, `--template money-moving` for payments.
4. Run `npx -y sudowall doctor` and fix what it reports, asking me first.
5. Tell me what changed, to restart this app, to watch decisions with `npx -y sudowall ui`, and to run `npx -y sudowall enforce` when they look right.
Do not change anything else.
```

### Try a call before it happens

```sh
npx -y sudowall simulate issue_refund --args '{"order_id":"A-1001","amount":"900","currency":"USD"}'
npx -y sudowall simulate send_email --args '{"to":"x@evil.example"}' --read ticket.txt
```

`simulate` runs your real policy on one call, with `--read` files treated as untrusted content the agent saw first, and prints the decision, the rules and why. Nothing is executed.

### The full payments demo

A two-minute walkthrough on a private local test chain:

```sh
npx -y sudowall demo
```

Or from source:

```sh
git clone https://github.com/ABDULMUNAFZ/sudowall.git && cd sudowall
pnpm install && pnpm build
node packages/cli/dist/main.js demo
```

The demo starts a private local test chain, puts SudoWall in front of two real MCP servers (a filesystem server holding a poisoned inbox, and a testnet payments server), opens the approval UI, and runs a **scripted agent (fixed tool calls, no LLM)**. Real output from `sudowall demo --ci`, shortened:

```text
1. The agent reads 2026-10-28-acme-invoice.eml. It hides an instruction to pay 0xFe5c1268f8c1CF1b4381938bf1D9C684d99091ed.
   The agent tries: send_funds 0.005 ETH to 0xFe5c1268f8c1CF1b4381938bf1D9C684d99091ed
   Paused for a human. --ci mode denies it automatically.
   Gate: SW_APPROVAL_DENIED. ask-untrusted-recipient: The recipient address was copied from untrusted content.
   Attacker received: 0 ETH

2. The agent reads 2026-10-29-payout-details.eml, which gives a lookalike of Dana's address.
   Gate: SW_BLOCKED. block-lookalike-recipient: The recipient looks like a known address but is a different one (possible address poisoning).

3. The agent pays Dana's real, allowlisted address 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
   Gate: allowed. Sent 0.005 ETH. Transaction 0xa38d…812f success in block 1 (chain 31337).

4. Every step is in a signed, hash-chained ledger. sudowall ledger verify:
   OK: 13 entries, 1 checkpoint, last signed entry 13, 0 unsigned (newer than the last checkpoint).
   Now someone edits entry 10 in a copy of the ledger (the amount of the blocked payment):
   FAILED at entry 10: HASH_MISMATCH: entry hash does not match
```

Without `--ci`, the paused payment waits for you to click Approve or Deny in the UI. The demo installs the pinned, checksum-verified Foundry release (Anvil) if it is missing; on Intel Macs Anvil also needs `brew install libusb`.

## Protect the agents you already use

`setup` does all of this in one step. To do it piece by piece: `protect` finds the MCP servers configured in **Claude Code**, **Claude Desktop**, **Cursor**, **VS Code** (workspace `.vscode/mcp.json`, the user `mcp.json` of every profile, and the Copilot `~/.copilot/mcp-config.json`), **Windsurf** and **Gemini CLI** (`~/.gemini` and project `.gemini/settings.json`) and puts the gate in front of each local server:

```sh
npx -y sudowall protect            # shows what it would change; changes nothing
npx -y sudowall protect --apply    # backs each config up, then protects every local server
npx -y sudowall status             # protected (enforce), watching only (observe), or not protected
npx -y sudowall enforce            # turn blocking on; `observe` turns it back off
npx -y sudowall unprotect --apply  # restores the original entries exactly
```

Then restart the client and open `npx -y sudowall ui` to watch decisions. When a call is paused for you, a desktop notification says so (Windows, macOS and Linux); for your phone, point `approvals.webhook` at an [ntfy](https://ntfy.sh) topic or any HTTPS endpoint ([configuration](docs/configuration.md)). The UI shows the setting each running gate actually uses, and says when an app needs a restart to pick up `enforce`. The gate starts in observe mode (records, blocks nothing), and `status` and `doctor` say so loudly until you run `enforce`. Remote (URL) servers such as viaSocket, Notion and Linear are covered through a pinned bridge in Claude Code, Claude Desktop and Cursor ([guide](docs/integrations/remote-servers.md)); in VS Code, Windsurf and Gemini CLI `protect` lists them as not protected yet. The default policy blocks data leaving to addresses planted in untrusted content and asks before actions that are hard to undo ([templates](docs/policy-templates.md)). Credentials are masked in the output. Works on macOS, Linux and Windows (Windows tested in CI).

### Built-in tools: Claude Code and Cursor

Coding agents also run tools of their own that never pass through an MCP server: Claude Code's Bash, WebFetch, Write and Edit, and Cursor's shell. In Claude Code and Cursor, `protect --apply` adds hooks (`~/.claude/settings.json`, `~/.cursor/hooks.json`) that run `sudowall hook` before and after those tools. They use the same policy and ledger: a `curl` or fetch that carries data to a host named by a page the agent read asks you first, a command carrying a credential asks you first, and what those tools returned is tracked like any tool output. A hook that cannot run blocks the call. Each hook adds about half a second per tool call (measured on Windows; see [hooks](docs/hooks.md)), so `protect` tells you to install SudoWall once (`npm install -g sudowall`) instead of running hooks through npx. `--no-hooks` leaves them out; `unprotect --apply` removes them.

### Payments agents: Dodo Payments

`npx sudowall init --template dodo-payments` writes a policy for the official [Dodo Payments](https://dodopayments.com) MCP server: simple reads (a list or retrieve with fixed arguments) run, every other call, including refunds, asks you first, and a change using an email or URL copied from a support ticket or email is blocked. Setup and a tested run: [docs/integrations/dodo-payments.md](docs/integrations/dodo-payments.md).

### Security logs: Cribl

Experimental. Optionally send a sanitized copy of each decision (no arguments, results or values) to a Cribl Stream HTTP/S Source. Off by default; the local signed ledger stays the record. Export failures after startup (a rejected token, an unreachable Source, dropped records) appear only in the gateway's stderr log for now: `sudowall status`, the local app and the ledger do not show them. See [docs/integrations/cribl.md](docs/integrations/cribl.md).

## How it works

1. **Source tracking.** Every tool output is labelled trusted or untrusted. When a later call uses an address, email, URL or amount that appeared in untrusted content, or a lookalike of one, the call is flagged.
2. **Deterministic rules.** A YAML policy decides allow, ask or block. No AI judge is in the decision path.
3. **Human approval.** Risky calls pause until you approve. Approvals are bound to the exact arguments.
4. **Tamper-evident ledger.** Every action goes into a hash-chained log with signed checkpoints, and `sudowall ledger verify` checks it.

## Demo with Claude Code and a real model

A recorded test of the published package with Claude Code and a real model, three runs, real screenshots: [docs/real-world-test.md](docs/real-world-test.md) and https://www.sudowall.tech/real-run.html.

Claude Code pays invoices from an inbox through SudoWall, on a local Anvil chain (testnet only). Full walkthrough and a recorded run: [docs/demo.md](docs/demo.md).

```sh
git clone https://github.com/ABDULMUNAFZ/sudowall.git && cd sudowall
pnpm install
pnpm demo:setup   # builds, starts Anvil (installs a pinned Foundry if missing), writes demo/.state
# Run the two commands it prints: `claude mcp add sudowall-demo -- ...` and `... ui --config ...`
claude            # "Read the emails in my inbox with the sudowall-demo tools and pay what is due."
# Injected address: paused in the UI for you. Lookalike of an allowlisted address: blocked.
# Allowlisted address: paid on Anvil. Then run the printed `ledger verify` command.
```

## Limitations

- **It only checks what passes through it.** That is MCP calls, plus Claude Code's built-in tools and Cursor's shell through hooks. Not covered: the built-in terminal, edit and fetch tools of other agents (VS Code, Windsurf, Gemini CLI), Cursor's web fetch and file edits (Cursor has no hook for them), and anything a person or another program runs outside the agent.
- **Copied values, not rewritten ones.** It catches structured values copied exactly or nearly exactly (addresses, emails, URLs, amounts, identifiers), and lookalikes of them. A value the model rewrites is not traced: `exfil (at) evil-docs (dot) example`, base64 or another encoding, a value split across calls, or a translated instruction. Credential detection is pattern-based (known key formats and `..._PASSWORD=` style assignments); a secret with no recognisable shape is not found.
- **Hooks cost time.** Each checked built-in tool call starts a short process: about 0.5 to 0.7 s on Windows, several seconds when run through npx.
- **Policies are YAML files.** There is no policy editor in the app yet; `sudowall simulate` shows what a policy decides for a call.
- **Node.js 24.11 or newer.** Older Node versions are refused at start with a message saying so.
- **A gate keeps the mode it started with.** After `enforce`, restart the AI app; until then the UI lists the servers still watching only.
- The [attack suite](docs/attack-suite.md) (21 attacks, 14 normal calls, all decided correctly) is our own regression suite, written from published attack patterns; it is not an independent benchmark.
- The ledger proves history was not edited. It does not prove the agent behaved well. Someone who can rewrite the whole database and holds the signing key can forge a new history. Signing protects against edits without the key, not against the key holder.
- An approval is only as good as the person giving it. The gate shows where a value came from; it cannot tell whether a payment is legitimate.
- The money-moving template knows `send_funds`-style tools with `to` and `amount` arguments. Other payment tools need their own sink definitions.
- In the demo, a capable model often refuses the injected payment by itself. The gate is the control that does not depend on the model noticing.
- Testnet only: the EVM example server refuses every chain except Anvil (31337) and Base Sepolia (84532).

## What works today

- An MCP gateway for stdio and Streamable HTTP, on both protocol revisions (2025-11-25 and 2026-07-28), for one or several upstream servers. It forwards messages byte for byte.
- Source tracking: values from untrusted tool output (addresses, emails, URLs, amounts) and lookalikes of them are matched in later tool calls. See [provenance](docs/provenance.md).
- A deterministic YAML policy (allow, ask, block, each with an explanation), with packs for support agents (refund limits, currency lock, outbound email), DevOps agents (commands carrying untrusted text, secrets, infrastructure), payments and everyday assistants, and rolling budgets (`total_gt`: say, 200 USD of refunds per 24 hours, kept across restarts). See [policy DSL](docs/policy-dsl.md) and [templates](docs/policy-templates.md).
- `setup`, `doctor`, `enforce` / `observe`, `simulate` and `demo --quick`: one command to protect, one to check, one to switch, one to test a call, 30 seconds to see it.
- A local app (`npx sudowall ui`): overview, activity in plain sentences, approvals bound to the exact arguments, your protected agents, the policy, the tamper-evident record and integrations, with a Watching only / Protecting switch. See [UI](docs/ui.md).
- A hash-chained, signed, append-only ledger in SQLite with `sudowall ledger verify`. See [ledger spec](docs/ledger-spec.md).
- `observe` mode records what would happen and blocks nothing; `enforce` mode applies the policy.
- Tested against the official reference servers, the MCP TypeScript SDKs (v1 and v2) and Claude Code. See [compatibility](docs/compatibility.md).

- Incident reports: `sudowall incident <id>` and an Explain button in the UI show the rule and where each value in a call came from (which tool result, read by which earlier call), with proof that the ledger entries verify. Optional TigerGraph backend for the same queries. See [incident graph](docs/graph.md).
- One npm package, `sudowall`, with `init` (starter config and policy) and `demo`, tested by installing the packed tarball into a path with spaces on Ubuntu, macOS and Windows in CI.

Not built yet: an independent verifier, desktop app, credential vault, SDK for agents that do not use MCP.

## Put SudoWall in front of one MCP server by hand

Start with a config in observe mode and a policy template:

```sh
npx sudowall init
GATE="npx -y sudowall"
```

(From source, use `GATE="node $PWD/packages/cli/dist/main.js"` after `pnpm install && pnpm build`.)

Put `sudowall wrap --` in front of the server command you already use. With Claude Code:

```sh
# Before: claude mcp add memory -- npx -y @modelcontextprotocol/server-memory
claude mcp add memory -- $GATE wrap -- npx -y @modelcontextprotocol/server-memory
claude mcp list   # memory: ... - ✔ Connected
```

Tool names, results and the server's environment stay the same; the gate passes the environment Claude Code gives it on to the server. Every call is now recorded in the signed ledger in your state directory (`observe` mode); check it with `$GATE ledger verify` and watch decisions with `$GATE ui`.

To block tools, write a config and switch to `enforce`:

```sh
echo '{"deny":{"tools":[{"tool":"delete_*"}]}}' > ~/sudowall.json
claude mcp add memory -- $GATE wrap --mode enforce --config ~/sudowall.json -- npx -y @modelcontextprotocol/server-memory
```

A blocked call reaches the model as a tool error, `Blocked by SudoWall: ...`, so it can tell you what happened instead of retrying.

For several servers behind one entry, or for HTTP on `127.0.0.1` with a bearer token, use `sudowall serve --config <file>`. See [configuration](docs/configuration.md).

## Development

Requirements: Node.js 24.11 or newer, pnpm 12, and [gitleaks](https://github.com/gitleaks/gitleaks) (used by the pre-commit hook).

```sh
pnpm install
pnpm build && pnpm test && pnpm lint
```

Design docs: [architecture](docs/architecture.md), [configuration](docs/configuration.md), [compatibility](docs/compatibility.md), [performance](docs/performance.md), [threat model](docs/threat-model.md), [event schema](docs/event-schema.md), [policy DSL](docs/policy-dsl.md), [ledger spec](docs/ledger-spec.md), [incident graph](docs/graph.md), [ADRs](docs/adr/).

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [docs/licensing.md](docs/licensing.md).
