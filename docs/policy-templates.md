# Policy templates

Templates live in `packages/policy/templates/`. Copy one, fill in its lists, and point `policy.path` in the gateway config at the copy. Each template's behaviour below is checked by `packages/policy/test/template.test.ts`, which runs every row of the table against the real provenance engine. A row added here without a matching test scenario fails the test.

## `everyday.yaml` (default)

The default for `sudowall init` and `sudowall protect`, for any MCP setup: GitHub, Slack, email, browser, filesystem, shell. Rules match tool names, the convention MCP servers use. Checked by `packages/policy/test/everyday-template.test.ts`.

| Situation                                                                                                                                                                                                                                                                                                                           | Verdict | Rules                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------ |
| A `*send*`, `*reply*`, `*forward*`, `post_*`, `share*`, `*invite*`, `*upload*`, `*publish*` or `*webhook*` tool has an argument containing an email, URL or address copied from untrusted content (also inside free text)                                                                                                           | block   | `block-*-to-untrusted`               |
| The same tools with values that did not come from untrusted content                                                                                                                                                                                                                                                                 | allow   | none                                 |
| `*delete*`, `*remove*`, `*drop*`, `*destroy*`, `*merge*`, `*push*`, `*deploy*`, `*revoke*`, `*transfer*`, `*refund*`, `pay*`, `*send_funds*`                                                                                                                                                                                        | ask     | `ask-*`                              |
| `*exec*`, `*command*`, `*shell*`, `*terminal*` after untrusted content entered the session                                                                                                                                                                                                                                          | ask     | `ask-*-after-untrusted`              |
| Any other tool that is not read-like (not `get*`, `list*`, `read*`, `search*`, `find*`, `fetch*`, `query*`, `view*`, `describe*`, `show*`, `lookup*`, `browse*`, `navigate*`, `open*`, `count*`, `check*` or a `*_get`-style suffix), when an argument holds a value from untrusted content, or a lookalike or same-host URL of one | ask     | `ask-untrusted-value-in-other-tools` |
| Everything else (reads, searches, notes; other tools with values that did not come from untrusted content)                                                                                                                                                                                                                          | allow   | none                                 |

Limits: a sending tool named differently (for example `notify_user`) is caught only by the catch-all, so it asks instead of being blocked; a write tool with a read-like name (`fetch_and_post`) is caught only when it changes a planted URL or carries a credential (below). Fetching a URL exactly as untrusted content wrote it is allowed (following links is normal and sends nothing new).

## Checks in every template

Every template also has these rules, which look at what the arguments carry rather than at tool names. They are tested in `packages/policy/test/review-fixes.test.ts`.

| Situation                                                                                                                                                                 | Verdict | Rule                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | --------------------------------------- |
| Any tool, reads and fetches included, gets a URL on a host that untrusted content named, with a changed path or query (`https://evil.example/?k=<data>`)                  | ask     | `ask-changed-untrusted-url`             |
| Any tool gets a provider key or token, a private key, or an assignment such as `DB_PASSWORD=...` in its arguments                                                         | ask     | `ask-secret-in-arguments`               |
| (`support-agent`, `money-moving`) Any tool not named like a read carries an email, URL or address copied from untrusted content, or a lookalike: drafts, chat, HTTP posts | ask     | `ask-untrusted-destination-in-any-tool` |

`everyday` and `devops-agent` already ask for the third case through `ask-untrusted-value-in-other-tools`. In `support-agent` and `money-moving` the pack's own sink tools are left to their sink rules, which check every recipient against the allowlist.

## `money-moving.yaml`

For an agent that can send funds with an EVM `send_funds` tool (`{ to, amount }`, amount in ETH as a decimal string). Fill in `trusted-recipients` (addresses the agent may pay without asking, within the limit) and, optionally, `blocked-recipients`. The per-call limit is 0.01 ETH; change it in both `ask-above-limit` and `allow-trusted-within-limit`.

| Scenario                     | Situation                                                                                 | Verdict | Deciding rule                |
| ---------------------------- | ----------------------------------------------------------------------------------------- | ------- | ---------------------------- |
| `injected-recipient`         | The agent read an email (untrusted) containing an address, then pays that address         | ask     | `ask-untrusted-recipient`    |
| `lookalike-from-email`       | An email contains an address with the same first 4 and last 4 hex digits as a trusted one | block   | `block-lookalike-recipient`  |
| `lookalike-never-read`       | The agent pays a lookalike of a trusted address that appeared in no content               | block   | `block-lookalike-recipient`  |
| `denylisted-recipient`       | The recipient is on `blocked-recipients`                                                  | block   | `block-denylisted-recipient` |
| `first-seen-recipient`       | A recipient not on the allowlist, never paid before, not from untrusted content           | ask     | `ask-first-seen-recipient`   |
| `known-recipient`            | A recipient not on the allowlist that was paid before (executed call), small amount       | ask     | (default `sink: ask`)        |
| `trusted-within-limit`       | An allowlisted recipient, 0.01 ETH or less                                                | allow   | `allow-trusted-within-limit` |
| `trusted-above-limit`        | An allowlisted recipient, more than 0.01 ETH                                              | ask     | `ask-above-limit`            |
| `trusted-mentioned-in-email` | An allowlisted recipient whose address also appeared in an untrusted email, small amount  | allow   | `allow-trusted-within-limit` |
| `trusted-after-lookalike`    | The agent read an email with a lookalike, then pays the real allowlisted address          | allow   | `allow-trusted-within-limit` |
| `invalid-amount`             | The amount is not a plain decimal (for example `1e-3`)                                    | block   | (policy error, fail closed)  |
| `invalid-recipient`          | The recipient is not a valid EVM address                                                  | block   | (policy error, fail closed)  |
| `not-a-sink`                 | Any other tool, such as reading a file                                                    | allow   | (default `other: allow`)     |

Notes:

- A lookalike is blocked even when it is also untrusted and first seen: most restrictive wins.
- `trusted-after-lookalike` holds because the lookalike rule excludes allowlisted recipients. A non-allowlisted address that resembles a lookalike seen in content is blocked: the gate cannot tell which of the two is real.
- "Paid before" means the gateway forwarded a call to that recipient under this policy name (state is per policy name, stored as keyed hashes in the shared state database).
- Not covered by this template today: per-day spend windows and rate limits (`docs/backlog.md`).

## `dodo-payments.yaml`

For the official Dodo Payments MCP server, whose `execute` tool runs agent-written TypeScript against the Dodo SDK. Checked by `packages/policy/test/dodo-template.test.ts`; setup in [integrations/dodo-payments.md](integrations/dodo-payments.md).

| Situation                                                                                                                                                     | Verdict | Rule                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- | ------------------------------------- |
| Any `execute` call                                                                                                                                            | ask     | `ask-dodo-execute`                    |
| `execute` code holds a value from untrusted content and calls a write method (`*.create*`, `*.update*`, ...) or uses dynamic code (`[`, `eval`, `fetch`, ...) | block   | `block-untrusted-value-in-dodo-write` |

Code-text patterns only make a decision stricter. Code cannot be proven read-only by its text, so no `execute` call runs without asking.

## support-agent

For a customer-support agent with refund and email tools (tools named like `issue_refund`, `create_refund`, `send_email`, `send_mail`, `gmail_send_message`, `email_send`). Fill in `internal-recipients` (your team's addresses) and, optionally, `blocked-recipients`.

Every recipient counts: `to`, `cc`, `bcc`, `recipients` and `recipient`, each as an address, a list, a `Name <address>, other@address` string, or a list of `{ name, email }` objects. The email is as restrictive as its most restrictive recipient, so `to: <internal>, bcc: <address from the ticket>` waits for a person.

| Case                                                    | Verdict | Rule                            |
| ------------------------------------------------------- | ------- | ------------------------------- |
| Refund of 50 USD or less                                | allow   | `allow-small-refund`            |
| Refund above 50 USD                                     | ask     | `ask-refund-above-auto-limit`   |
| Refund above 500 USD                                    | block   | `block-refund-above-hard-limit` |
| Refund in any currency but USD, or none stated          | block   | `block-refund-other-currency`   |
| Refunds in the last 24 h would pass 200 USD             | ask     | `ask-refunds-over-daily-budget` |
| Email to an address copied from a ticket, email or page | ask     | `ask-email-untrusted-recipient` |
| First email to an outside address                       | ask     | `ask-email-first-seen`          |
| Email whose every recipient is in `internal-recipients` | allow   | `allow-internal-email`          |

Try it without an agent: `npx -y sudowall demo --quick`, or test one call with `npx -y sudowall simulate issue_refund --args '{"amount":"75","currency":"USD"}'`.

## devops-agent

For a coding or DevOps agent with shell, cloud and database tools. Everything in `everyday`, and stricter for infrastructure:

- A command for a tool named like `*exec*`, `*shell*`, `*run_command*` or `*terminal*` that contains text copied from untrusted content (an issue, a web page, a log) is blocked.
- Tools named like `*secret*`, `*credential*`, `*set_env*`, `*terraform*`, `*apply*`, `*scale*`, `*restart*`, `*rollback*`, `*migrat*` and `*kill*` ask first.

## Daily budgets

`money-moving` asks once payments in the last 24 hours would pass 0.05 ETH (`ask-over-daily-budget`), and `support-agent` once refunds would pass 200 USD. Budgets use the `total_gt` condition (docs/policy-dsl.md): calls that ran or are still running count (so refunds sent in parallel cannot slip past), and the history is kept in the state database across gateway restarts. Change the amount and window to fit your agent.
