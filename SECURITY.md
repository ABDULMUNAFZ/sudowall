# Security policy

SudoWall is a security tool, so we treat reports about it with priority.

## Reporting a vulnerability

Report privately through GitHub: **Security → Report a vulnerability** on
[github.com/ABDULMUNAFZ/sudowall](https://github.com/ABDULMUNAFZ/sudowall/security/advisories/new).
Please do not open a public issue for a vulnerability.

Include what you found, the version (`npx sudowall --version`), the steps or a proof of concept,
and the impact you expect. You will get an acknowledgement within 3 working days and a first
assessment within 7. We credit reporters in the release notes unless you ask us not to.

## What counts

In scope, for example:

- A tool call that should be paused or blocked by the shipped policy templates but runs
  (a bypass of provenance matching, lookalike detection, amount limits or budgets).
- A way to change, delete or reorder ledger entries that `sudowall ledger verify` does not catch.
- The approval UI approving a call nobody approved, or showing different arguments than the
  ones that run.
- Secrets from tool arguments or results reaching the ledger, logs, exports or Cribl.
- `sudowall protect` / `unprotect` damaging or leaking a client's MCP configuration.

Out of scope: attacks that need an attacker who already runs code as your user (they can stop
SudoWall), the demos' simulated servers, and findings in observe mode, which by design records
and does not block. See [docs/threat-model.md](docs/threat-model.md) for the full model and its
documented residual risks.

## Supported versions

The latest minor release gets security fixes. Upgrade with `npx -y sudowall@latest setup`, which
keeps your config and policy.

## How releases are made

- Every commit runs typecheck, lint, the full test suite, a secret scan of the whole history,
  a dependency audit and licence check, the web UI end-to-end tests and an install-and-run smoke
  test of the packed npm package on Linux, macOS and Windows.
- Releases published from CI carry an npm provenance attestation (`.github/workflows/publish-npm.yml`):
  check it with `npm audit signatures` after installing.
- SudoWall makes no network calls in its decision path and sends no telemetry.
