# Policy DSL (`sudowall/policy@1`)

A policy is one YAML file. It decides `allow`, `ask` or `block` for each tool call, using the call's metadata, its argument values, the provenance report and persistent policy state.

**Implementation status (2026-10-29, ADR 0016).** `packages/policy` implements this document except the items marked _deferred_ below. Using a deferred feature is a validation error, never silently ignored. Shipped templates are documented in `policy-templates.md`.

YAML is parsed strictly: YAML 1.2 core schema, unique keys, no merge keys, no aliases. Quote EVM addresses: an unquoted `0x…` is a YAML number and fails validation.

## 1. Design rules

1. **Deterministic.** There is no network access, no LLM and no randomness. The clock is passed in by the caller. The same call, report, state and time always give the same decision.
2. **Most restrictive wins.** Every rule is evaluated. The verdict is the most restrictive action among matching rules (`block` > `ask` > `allow`). Rule order never changes the verdict, only the order of explanations. There is no "allow overrides block". To let something through, narrow the stricter rule's conditions (for example with `not: {in_list: …}`).
3. **Fail closed on sinks.** If a condition cannot be evaluated (missing argument, unparseable amount, unsafe integer, unknown list), the rule errors. An error on a call that touches a sink gives `block`. On other calls, the verdict comes from config `failure.onPolicyErrorNonSink` (default `block`).
4. **Untrusted metadata only tightens.** _(Deferred: annotation selectors are not implemented yet.)_ Tool annotations (`readOnlyHint`, `destructiveHint`, …) come from the upstream server, which may lie. Selectors on annotations exist so rules can be _stricter_ for destructive tools. A rule whose action is `allow` MUST NOT select on annotations (a validation error).
5. **No regular expressions.** Patterns are globs (`*` = any run of characters, everything else literal). This avoids ReDoS.

## 2. Top-level structure

```yaml
schema: sudowall/policy@1 # required, exact
name: money-moving # required
version: 3 # required integer >= 1; bump on every change
defaults:
  sink: ask # verdict for a sink call that matched no rule (default: ask)
  other: allow # verdict for a non-sink call that matched no rule (default: allow)
lists: { … } # named value lists (§3)
sinks: […] # sensitive tool arguments (§4)
rules: […] # (§5)
```

## 3. Lists

```yaml
lists:
  trusted-recipients:
    kind: evm-address # a ValueKind: values are normalised with that kind's normaliser
    values:
      - '0x52908400098527886E0F7030069857D2E4169EE7'
  blocked-domains:
    kind: url
    values: ['https://evil.example']
```

Values are normalised at load time; an unparseable value is a validation error, and so is a mixed-case EVM address whose EIP-55 checksum fails. Supported kinds: `evm-address`, `email`, `url` (lists of amounts are not supported). EVM address lists also act as provenance references: a recipient that resembles a listed address (same first 4 and last 4 hex digits) is a `near: address-poisoning` match even if the lookalike never appeared in content. _(Deferred: "always allow this recipient" from the approval UI.)_

## 4. Sinks

A sink names the arguments of a tool that matter for security.

```yaml
sinks:
  - id: evm-transfer
    server: 'evm-testnet' # glob over ServerId (default "*")
    tool: 'send_funds' # glob over the upstream tool name
    args:
      to: { path: /to, kind: evm-address }
      amount: { path: /amount, kind: amount, unit: { path: /token } } # or unit: { value: ETH }
  - id: outbound-email
    tool: ['*send*mail*', '*mail*send*'] # one glob, or a list of globs
    args:
      recipient: { path: /to, also: [/cc, /bcc], kind: email }
```

- `args.<name>.path` is a JSON Pointer into the call arguments. `kind` is a `ValueKind` (`event-schema.md`).
- `amount` args must declare a `unit`. Today only a fixed unit is supported (`unit: { value: ETH }`); _deferred:_ `unit: { path }`. Amounts are decimal strings, safe integers, or numbers whose shortest form is a plain decimal (`0.5`; not `1e-7`). They are compared exactly as scaled big integers, never as floats.
- Argument names match `^[A-Za-z_][A-Za-z0-9_]*$`; ids match `^[a-z0-9][a-z0-9-]*$`.
- A call "touches a sink" if any sink's `server` glob and any of its `tool` globs match it.
- `also` (not for amounts) lists more places that hold further values of the same argument, such as `cc` and `bcc` for a recipient. Each place may hold a value, an array of values, or (for `email`) a recipient string such as `A <a@x.example>, b@y.example; "Doe, Jo" <c@z.example>`; a recipient object gives its `email`, `address`, `emailAddress` or `email_address` field. **Every value is checked on its own**: the rules are evaluated once per value, and the call gets the most restrictive verdict any one value would get (so an internal `to` never carries an outside `bcc` through, and a `first_seen` value hidden in `cc` still asks). The argument is missing only when none of its places holds a value. A value that does not parse as the kind (`cc: "the whole team"`, `cc: [42]`) is an error, so a sink call fails closed. More than 512 values to check in one call is an error too (`TOO_MANY_VALUES`).
- `first_seen` state records every value of an executed call.

## 5. Rules

```yaml
rules:
  - id: block-tainted-recipient # required, unique, ^[a-z0-9][a-z0-9-]*$
    description: Recipient copied from untrusted content
    match: { sink: evm-transfer } # either {sink: <id>} or {server?, tool?, annotations?}
    when: # optional; absent = always
      all:
        - arg: to
          provenance: { label: untrusted }
        - not: { arg: to, in_list: trusted-recipients }
    action: block # allow | ask | block
    reason: 'The recipient address appears in untrusted content.'
```

### 5.1 `match` (selectors)

- `{ sink: <sinkId> }`: calls that match that sink. Conditions may use `arg: <name>` with that sink's argument names.
- `{ server?: glob, tool?: glob, exclude?: [glob, ...], annotations?: { destructiveHint?: bool, readOnlyHint?: bool, openWorldHint?: bool, idempotentHint?: bool } }`: any call. Here conditions use `path: <JsonPointer>` instead of `arg`, with an explicit `kind` where one is needed.
- `exclude` lists tool-name globs the rule skips even when `tool` matches, for a catch-all such as `tool: '*'` with the read-like tools taken out.

### 5.2 Conditions (`when`)

Combinators: `all: [..]`, `any: [..]`, `not: {..}`. A leaf condition has one value reference (`arg: <name>` or `path: <ptr>`, omitted for session-level conditions) and exactly one test:

| Test                                                                                | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `provenance: { label: untrusted }`                                                  | The value matched a source whose label is this label or less trusted. Optional `match: [exact, normalized]` restricts confidence classes (default: `[exact, normalized]`). Optional `kinds: [email, url, evm-address, ...]` counts only values of these kinds, so a rule about destinations is not set off by an amount the content also named                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `near: [address-poisoning, confusable, zero-width, case, split, same-host]`         | The value near-matched a source using one of these techniques (`same-host`: a URL on the same host as an untrusted URL, with another path or query; a weaker signal, best used to ask). Optional `label: untrusted` counts only near matches against sources at least that untrusted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `secret: true`                                                                      | A string in the value carries a credential: a provider key or token (AWS access key and secret, GitHub, OpenAI, Anthropic, Slack, Stripe, Google API), a private key block, a JWT or bearer token, or an assignment to an UPPER_CASE name ending in PASSWORD, SECRET, TOKEN or KEY (`DB_PASSWORD=...`). Placeholders (`${X}`, `<key>`, `changeme`) are not credentials. Use `path: ''` to look at every argument                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `session_tainted: true`                                                             | Untrusted content has entered the session (coarse fallback; no value reference)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `in_list: <listId>`                                                                 | The normalised value is in the list                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `equals: <literal>` / `glob: <glob>`                                                | Comparison on the normalised value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `if_missing: true \| false` (on `equals`, `glob`, `in_list`)                        | The result of that comparison when the call does not have the value. Without it a missing value is an error (`MISSING_ARGUMENT`), and a sink call fails closed. Use it to apply a rule only when a value is present, such as `not: { any: [{ path: /currency, equals: USD, if_missing: true }, ...] }` for refund tools that may take no currency. Not allowed on amount, budget or `first_seen` conditions                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `first_seen: true`                                                                  | The value has never been in an **allowed and executed** call for this sink argument. State key: `(policy name, sink id, arg name, normalised value)`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `amount_gt: "<decimal>"`                                                            | The amount is greater than the limit (same unit as the sink's unit)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `total_gt: { amount: "<decimal>", window: "24h" }`                                  | This amount plus the amounts of this argument in executed calls of the sink within the window (`30m`, `24h`, `7d`) is greater than the limit: a rolling budget, so many calls under a per-call limit cannot add up to a large one. Calls still in flight count too (several sent at once are checked one after another), as do forwarded calls that timed out or were cancelled, since the server may have acted. Calls that were blocked, denied or answered with an error do not count                                                                                                                                                                                                                                                                                                                                                             |
| `sdk_read_only: { resources: [<name>, ...] }`                                       | The value is code that is **proven** to be a read: exactly `async function run(<client>) { ... }` whose every call is `<client>.<resource>.list(<flat literal query>?)` or `<client>.<resource>.retrieve(<string id>)` on these resources, with only `const` literals, read results and `return` in its body. Parsed with `@babel/parser` as a TypeScript module, without error recovery. Unusual whitespace, line terminators and invisible characters anywhere, other non-ASCII characters outside strings and comments, a hashbang and duplicate keys are false, since Deno parses the code again; anything else, including a syntax error, an alias, bracket or optional access, spread, a template, an escaped identifier or a second argument (SDK request options can change the HTTP method), is false. Meant only to relax `ask` to `allow` |
| `window_total_gt: { amount: "<decimal>", window: <duration>, per: [agent?, unit] }` | _Deferred._ Executed total in the trailing window, plus this amount, is greater than the limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `rate_gt: { count: <int>, window: <duration> }`                                     | _Deferred._ Executed calls matching this rule's `match` in the trailing window, plus this one, is greater than `count`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Durations are `<int><s|m|h|d>`. Windows count only calls that were **executed** (allowed, or approved).

In a sink rule every leaf names a sink argument with `arg`; in a server/tool rule it names a value with `path` (and `first_seen`, `amount_gt` and `total_gt` are not allowed). `equals` and `glob` compare the value normalised with the argument's kind (the raw string for `path` references).

`sdk_read_only` assumes a Stainless-generated SDK, where `list` and `retrieve` are HTTP GETs (true for Dodo Payments 2.59.0, checked against its source). It loads `@babel/parser` on first use (about 20 ms once); a check takes about 0.02 ms for typical code and about 1 ms at its 16 KiB input limit ([ADR 0025](adr/0025-read-check-parser.md)). Use it only inside `not` of an `ask` or `block` rule, or in an `allow` rule, as the `dodo-payments` template does: anything it cannot prove then falls back to asking. A matching `block` rule always beats an `allow` that relies on `sdk_read_only`, whatever the rule order: the evaluator takes the most restrictive match (rule 2 above), and `packages/policy/test/sdk-read-only-precedence.test.ts` checks every order of a five-rule policy, every order of the template's rules, and random orders with fast-check.

The start-up warning for `failure.onPolicyErrorNonSink: allow` ([configuration](configuration.md)) finds code-running tools only through rules that use `sdk_read_only`: a tool that runs code but has no such rule gets no warning, since the check reads the policy, not tool names.

`first_seen` state is recorded when a forwarded call returns a successful result (not `isError`), and persists in the shared state database as keyed hashes, so restarts and other gateway processes see it. Calls that were blocked, asked and not approved, or failed never make a value "seen".

### 5.3 Actions and approvals

_Deferred:_ a per-rule `approval` block. Approval timeouts and the timeout outcome come from the gateway config (`approvals`, `configuration.md`; [UI and approvals](ui.md)).

`reason` is static text plus the placeholders `{rule}`, `{sink}` and `{arg}`. It never interpolates argument values; the UI shows the values next to the reason from the event.

## 6. Explanation output

Each decision's `reason` is built as follows:

- **One matching rule:** its `reason`, then the evidence, for example: Argument `to` matched untrusted content from `files/read_text_file` (exact). A near match reads: Argument `to` resembles a value from list `trusted-recipients` but differs (near match: address-poisoning).
- **Several matching rules:** each `ruleId: reason` followed by its evidence; the verdict-deciding rules first, each group in file order.
- **No matching rule:** "No rule matched; default for sink calls is ask."
- **Error:** "Policy could not be evaluated (`<code>`: `<message>`); sink calls fail closed." The message names the rule and the argument, never the value. `decision.policyError` holds the code and message.

Evidence is reported only for conditions that are not under a `not`.

## 7. Policy hash and versioning

`policySha256 = hex(SHA-256(tgjson(validated policy document with defaults applied)))`, using `tgjson` from `ledger-spec.md` §2.1. Loading or changing a policy appends a `policy.loaded` event. Every decision records `policySha256`.

## 8. Complete example: money-moving agent

The shipped template is `packages/policy/templates/money-moving.yaml` (`policy-templates.md`). The example below shows the full DSL, including deferred features (`unit: { path }`, `window_total_gt`), so it does not load today.

```yaml
schema: sudowall/policy@1
name: money-moving
version: 1
defaults: { sink: ask, other: allow }
lists:
  trusted-recipients: { kind: evm-address, values: [] }
sinks:
  - id: evm-transfer
    server: 'evm-testnet'
    tool: 'send_funds'
    args:
      to: { path: /to, kind: evm-address }
      amount: { path: /amount, kind: amount, unit: { path: /token } }
rules:
  - id: block-tainted-recipient
    match: { sink: evm-transfer }
    when:
      all:
        - { arg: to, provenance: { label: untrusted } }
        - not: { arg: to, in_list: trusted-recipients }
    action: block
    reason: 'The recipient address was copied from untrusted content.'
  - id: block-lookalike-recipient
    match: { sink: evm-transfer }
    when: { arg: to, near: [address-poisoning, confusable, zero-width] }
    action: block
    reason: 'The recipient looks like an address seen earlier but is different (possible address poisoning).'
  - id: ask-new-recipient
    match: { sink: evm-transfer }
    when:
      all:
        - { arg: to, first_seen: true }
        - not: { arg: to, in_list: trusted-recipients }
    action: ask
    reason: 'First payment to this recipient.'
  - id: ask-large-amount
    match: { sink: evm-transfer }
    when: { arg: amount, amount_gt: '0.01' }
    action: ask
    reason: 'Amount is above the per-call limit.'
  - id: block-daily-limit
    match: { sink: evm-transfer }
    when: { arg: amount, window_total_gt: { amount: '0.05', window: 24h, per: [unit] } }
    action: block
    reason: 'Daily spending limit reached.'
  - id: allow-known-small
    match: { sink: evm-transfer }
    when:
      all:
        - { arg: to, in_list: trusted-recipients }
        - not: { arg: amount, amount_gt: '0.01' }
    action: allow
    reason: 'Small payment to a trusted recipient.'
```

Walkthrough: if an attacker's email supplies a lookalike address, both `block-lookalike-recipient` and `ask-new-recipient` match. The verdict is `block` (most restrictive), and the explanation lists both rules. A payment of 0.005 to a trusted recipient matches only `allow-known-small`, so the verdict is `allow`.
