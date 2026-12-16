# ADR 0031: A clean `npm audit` for the published package, and viem out of its dependencies

Status: accepted (0.9.1)

## Context

The December 2026 review installed `sudowall@0.9.0` with npm and found 6 advisories (3 high): `ws` through viem, and `glob` and `minimatch` through `@modelcontextprotocol/server-filesystem`. The install was 131 MB, 49 MB of it viem. Our own `pnpm audit` was clean, because `pnpm-workspace.yaml` overrides pin patched versions, and overrides only apply to our lockfile, never to someone installing the published package (ADR 0026, ADR 0028).

Reproduced on Windows: packing `release/sudowall` and running `npm install` in an empty folder gave 131 MB and the same 6 advisories.

## Decision

- **Upgrade, don't override.** viem 2.57.7 → 2.58.13 pins `ws` 8.23.1. `@modelcontextprotocol/server-filesystem` 2.1.0 → 2.4.3 needs `minimatch` ^11.0.8 and no longer uses `glob`. Both were released on 11 December 2026, past the minimum release age. The `ws` and `server-filesystem>glob` overrides are removed; the `minimatch` override stays for eslint (development only).
- **viem is not a dependency of the published package.** Only the full payments demo's server (`dist/evm-mcp.js`) imports it. The package build records the exact versions that server imports in `assets/demo-deps.json`. `sudowall demo` installs them with npm into its own temporary folder, with npm's cache there too (`--ignore-scripts`, exact versions), runs the server from there, and deletes the folder with the rest of the demo state. The quick demo, the gateway, hooks and every other command never need it.
- **Checked by path.** The demo checks the installed packages by path (`node_modules/<name>/package.json`), because a package's `exports` may hide its package.json from `require.resolve`. The folder name stays short, because viem's deepest files would pass Windows' 260-character path limit.

## Consequences

- An npm install of the packed package: 62 MB, `npm audit`: 0 vulnerabilities (Windows 11, npm 11, 17 December 2026).
- The full demo downloads about 70 MB on each run, and needs npm and network access, as it already needed them to install Anvil when it was missing.
- CI's package smoke test covers this path: `demo --ci` from the installed tarball, and no state left in the home or app data folders. All 14 checks pass on Windows.
