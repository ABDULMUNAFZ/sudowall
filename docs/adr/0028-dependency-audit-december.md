# ADR 0028: pnpm overrides for the December 2026 advisories

Status: accepted, 2026-12-15

## Context

The CI job `dependency audit and licences` failed on `feat/0.9.0` with 16 advisories (1 critical,
4 high, 10 moderate, 1 low) published after 0.8.0. None are in SudoWall's own code; all are in
transitive dependencies:

| Package                 | Vulnerable           | Reaches us through          | Shipped in the npm package        |
| ----------------------- | -------------------- | --------------------------- | --------------------------------- |
| minimatch               | `>=7.4.0 <=11.0.7`   | server-filesystem, eslint   | yes (demo filesystem server)      |
| glob                    | `<=14.0.5`           | server-filesystem           | yes (declared, not imported)      |
| ws                      | `>=8.0.0 <8.23.0`    | viem (demo payments server) | yes                               |
| cross-spawn             | `>=7.0.0 <7.1.1`     | @modelcontextprotocol/sdk   | no (development: v1 client tests) |
| hono, @hono/node-server | `<4.13.16`, `<2.1.6` | @modelcontextprotocol/sdk   | no (development)                  |

Checked on 2026-12-15 against the npm registry: the patched versions exist, and the chosen ones
are older than a week (pnpm's minimum release age), and in the same major version as the ranges
the dependents declare, except minimatch and glob, which ADR 0026 already moved to 11 and 14.

## Decision

Exact pins under `overrides` in `pnpm-workspace.yaml`, each scoped to the vulnerable range:
minimatch 11.0.11, glob 14.0.7 (under server-filesystem), ws 8.23.1, cross-spawn 7.1.2, hono
4.13.24, @hono/node-server 2.1.11. `pnpm audit --audit-level moderate` then reports no known
vulnerabilities.

## Consequences

- Our lockfile, CI and the package smoke test use the patched versions.
- npm applies `overrides` only in the project being installed, never from a dependency, so
  someone who installs the published package resolves the dependents' own ranges:
  - cross-spawn and hono are development-only and not installed.
  - server-filesystem declares `minimatch ^10.0.1` and `glob ^13.0.6`; viem pins `ws 8.21.0`. A
    fresh install of `sudowall` therefore still gets vulnerable copies of those three. They run
    only in the demos: the filesystem server reads SudoWall's own bundled demo folder with fixed
    patterns, and viem talks HTTP to a local Anvil chain (no WebSocket). The gate that protects a
    user's own servers (`wrap`, `serve`) loads none of them.
  - Follow-up (docs/backlog.md): bundle the demo servers' dependencies at the fixed versions, or
    drop viem for the demo's two RPC calls, so the published package carries no known advisory.
