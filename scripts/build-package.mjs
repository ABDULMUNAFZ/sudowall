#!/usr/bin/env node
// Builds the publishable `sudowall` npm package into release/sudowall/.
//
// Our own workspace code (@sudowall/* and the two demo servers) is bundled into four
// files (the command's entry point with its Node.js version check, the CLI, the payments server,
// the business tools server); every third-party library stays an ordinary, exactly pinned dependency, so the package
// ships no vendored third-party code. Run `pnpm build` first: the bundle reads the built
// workspace packages and the built web UI.
import { build } from 'esbuild';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'release', 'sudowall');
const readJson = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));

/** Exact versions of every third-party dependency declared anywhere in the workspace. */
function declaredVersions() {
  const versions = new Map();
  for (const group of ['packages', 'apps', 'examples']) {
    for (const name of readdirSync(join(ROOT, group))) {
      const file = join(group, name, 'package.json');
      if (!existsSync(join(ROOT, file))) continue;
      const pkg = readJson(file);
      for (const [dep, v] of Object.entries({ ...pkg.devDependencies, ...pkg.dependencies })) {
        if (v.startsWith('workspace:')) continue;
        const prev = versions.get(dep);
        if (prev !== undefined && prev !== v) {
          throw new Error(`${dep} is declared as both ${prev} and ${v}; pin one version`);
        }
        versions.set(dep, v);
      }
    }
  }
  return versions;
}

/** Bare-import package name: `@scope/name/sub` -> `@scope/name`, `name/sub` -> `name`. */
const packageName = (spec) =>
  spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];

// Packages the CLI starts by file path (require.resolve) or loads lazily with require, so the
// bundler cannot see them: the demo's reference filesystem MCP server, and @babel/parser, which
// @sudowall/policy loads only when a policy uses `sdk_read_only` (ADR 0025).
const externals = new Set(['@modelcontextprotocol/server-filesystem', '@babel/parser']);
/** Third-party packages each bundle imports. */
const importsOf = new Map();
const ownCodeOnly = (outfile) => ({
  name: 'own-code-only',
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, (args) => {
      // Entry points and absolute Windows paths (D:\\...) are files, not package names.
      if (args.kind === 'entry-point' || /^[A-Za-z]:[\\/]/.test(args.path)) return undefined;
      if (args.path.startsWith('node:')) return { path: args.path, external: true };
      const name = packageName(args.path);
      if (name.startsWith('@sudowall/') || name === 'sudowall') return undefined;
      if (!importsOf.has(outfile)) importsOf.set(outfile, new Set());
      importsOf.get(outfile).add(name);
      return { path: args.path, external: true };
    });
  },
});

// The bin entry checks the Node.js version and only then loads dist/main.js (or dist/hook-cmd.js
// for `sudowall hook`), so those stay separate files instead of being bundled into it.
const mainStaysSeparate = {
  name: 'main-stays-separate',
  setup(b) {
    b.onResolve({ filter: /^\.\/(main|hook-cmd)\.js$/ }, (args) => ({
      path: args.path,
      external: true,
    }));
  },
};

async function bundle(entry, outfile, extraPlugins = []) {
  const result = await build({
    entryPoints: [join(ROOT, entry)],
    outfile: join(OUT, outfile),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    sourcemap: false,
    legalComments: 'none',
    metafile: true,
    logLevel: 'warning',
    plugins: [...extraPlugins, ownCodeOnly(outfile)],
  });
  // Belt and braces: nothing from node_modules may end up inside the bundle.
  const vendored = Object.keys(result.metafile.inputs).filter((p) => p.includes('node_modules/'));
  if (vendored.length > 0) throw new Error(`third-party code was bundled:\n${vendored.join('\n')}`);
}

const webUi = join(ROOT, 'apps', 'web-ui', 'dist', 'index.html');
if (!existsSync(webUi))
  throw new Error(`${relative(ROOT, webUi)} is missing; run pnpm build first`);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

await bundle('packages/cli/dist/main.js', 'dist/main.js');
await bundle('packages/cli/dist/hook-cmd.js', 'dist/hook-cmd.js');
await bundle('packages/cli/dist/bin.js', 'dist/bin.js', [mainStaysSeparate]);
await bundle('examples/evm-mcp/dist/index.js', 'dist/evm-mcp.js');
await bundle('examples/business-mcp/dist/index.js', 'dist/business-mcp.js');

cpSync(join(ROOT, 'apps', 'web-ui', 'dist'), join(OUT, 'dist', 'web-ui'), { recursive: true });
mkdirSync(join(OUT, 'assets', 'inbox'), { recursive: true });
for (const f of readdirSync(join(ROOT, 'demo', 'inbox')).filter((f) => f.endsWith('.eml'))) {
  cpSync(join(ROOT, 'demo', 'inbox', f), join(OUT, 'assets', 'inbox', f));
}
mkdirSync(join(OUT, 'assets', 'tickets'), { recursive: true });
for (const f of readdirSync(join(ROOT, 'demo', 'tickets')).filter((f) => f.endsWith('.txt'))) {
  cpSync(join(ROOT, 'demo', 'tickets', f), join(OUT, 'assets', 'tickets', f));
}
cpSync(join(ROOT, 'packages', 'policy', 'templates'), join(OUT, 'assets', 'templates'), {
  recursive: true,
});
cpSync(join(ROOT, 'scripts', 'install-foundry.sh'), join(OUT, 'assets', 'install-foundry.sh'));
cpSync(join(ROOT, 'LICENSE'), join(OUT, 'LICENSE'));
cpSync(join(ROOT, 'packages', 'cli', 'README.md'), join(OUT, 'README.md'));

const versions = declaredVersions();
const pin = (name) => {
  const v = versions.get(name);
  if (v === undefined) throw new Error(`no pinned version declared for ${name}`);
  return v;
};
// The full payments demo's server (dist/evm-mcp.js) is the only user of viem (about 70 MB with its
// dependencies). It is not a dependency of the package: the demo installs the exact versions in
// assets/demo-deps.json on first use (packages/cli/src/demo-deps.ts).
const DEMO_SERVER = 'dist/evm-mcp.js';
for (const [outfile, names] of importsOf) {
  if (outfile !== DEMO_SERVER) for (const n of names) externals.add(n);
}
const demoDeps = Object.fromEntries(
  [...(importsOf.get(DEMO_SERVER) ?? [])].sort().map((n) => [n, pin(n)]),
);
if (demoDeps['viem'] === undefined)
  throw new Error(`${DEMO_SERVER} no longer imports viem; check demo-deps`);
writeFileSync(join(OUT, 'assets', 'demo-deps.json'), `${JSON.stringify(demoDeps, null, 2)}\n`);
const dependencies = Object.fromEntries(
  [...externals].sort().map((name) => {
    return [name, pin(name)];
  }),
);
const cli = readJson('packages/cli/package.json');
const pkg = {
  name: 'sudowall',
  version: cli.version,
  description:
    "Open-source firewall for AI agents. Checks every MCP tool call before it runs, pauses or blocks risky ones, and keeps a tamper-evident log. Nothing moves until it's checked.",
  license: 'Apache-2.0',
  type: 'module',
  // npm normalises bin paths on publish and warns about a leading ./, so write the normal form.
  bin: { sudowall: 'dist/bin.js' },
  files: ['dist', 'assets', 'LICENSE', 'README.md'],
  engines: { node: '>=24.11.0' },
  os: ['darwin', 'linux', 'win32'],
  repository: { type: 'git', url: 'git+https://github.com/ABDULMUNAFZ/sudowall.git' },
  homepage: 'https://www.sudowall.tech/',
  bugs: { url: 'https://github.com/ABDULMUNAFZ/sudowall/issues' },
  keywords: [
    'ai-agents',
    'mcp',
    'model-context-protocol',
    'prompt-injection',
    'ai-security',
    'firewall',
    'llm-security',
  ],
  dependencies,
};
writeFileSync(join(OUT, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);
console.log(`built ${relative(ROOT, OUT)} (sudowall ${pkg.version})`);
console.log(
  `dependencies: ${Object.entries(dependencies)
    .map(([n, v]) => `${n}@${v}`)
    .join(', ')}`,
);
