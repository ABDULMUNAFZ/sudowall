import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnPlan, withoutNpxRunVariables } from '@sudowall/gateway';
import { RuntimeError } from './errors.js';

/**
 * The full payments demo's server uses viem (about 70 MB with its dependencies), which nothing
 * else in SudoWall needs. The published package therefore does not depend on it: `sudowall demo`
 * installs the exact versions the server was built with into the demo's own temporary folder
 * (npm's cache included), runs the server from there, and removes it with the rest of the demo
 * state, so nothing is left in the home or app data folders. In the workspace the packages are
 * installed and the server runs where it was built.
 */

/** `assets/demo-deps.json`, written by the package build: package name -> exact version. */
type DemoDeps = Record<string, string>;

const EXACT = /^\d+\.\d+\.\d+$/;
const NAME = /^(@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/;

/**
 * True when every package is installed where Node would look for it from `file` (the
 * `node_modules` folders of its directory and each parent). Checked by path, because a package's
 * `exports` may hide its package.json from require.resolve.
 */
function resolvesAll(file: string, names: readonly string[]): boolean {
  return names.every((n) => {
    for (let d = dirname(file); ; d = dirname(d)) {
      if (existsSync(join(d, 'node_modules', n, 'package.json'))) return true;
      if (dirname(d) === d) return false;
    }
  });
}

/** Reads and checks the pinned versions (exact versions of plainly named packages only). */
export function readDemoDeps(file: string): DemoDeps {
  const deps = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) {
    throw new RuntimeError(`${file} is not a JSON object`);
  }
  for (const [name, v] of Object.entries(deps)) {
    if (!NAME.test(name) || typeof v !== 'string' || !EXACT.test(v)) {
      throw new RuntimeError(`${file} must pin exact versions; "${name}" is not one`);
    }
  }
  return deps as DemoDeps;
}

/**
 * The payments server to start: the built one if its packages resolve next to it, else a copy in
 * a folder where the pinned packages are installed (installed now if they are missing).
 */
export function demoPaymentsServer(
  server: string,
  depsFile: string,
  /** An empty folder inside the demo's state directory (short: Windows paths max out at 260). */
  dir: string,
  say: (s: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!existsSync(depsFile)) return server; // workspace: the packages are installed
  const deps = readDemoDeps(depsFile);
  const names = Object.keys(deps);
  if (resolvesAll(server, names)) return server;
  const copy = join(dir, 'evm-mcp.mjs');
  if (!resolvesAll(copy, names)) {
    say(`Installing the payments demo's packages (${names.join(', ')}) for this run...`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      `${JSON.stringify({ name: 'sudowall-demo-deps', private: true, type: 'module' }, null, 2)}\n`,
    );
    const clean = withoutNpxRunVariables(env);
    const specs = names.map((n) => `${n}@${deps[n] ?? ''}`);
    const plan = spawnPlan(
      'npm',
      [
        'install',
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
        '--save-exact',
        '--cache',
        join(dir, '.npm-cache'),
        ...specs,
      ],
      clean,
    );
    const r = spawnSync(plan.command, plan.args, {
      cwd: dir,
      env: clean,
      windowsVerbatimArguments: plan.windowsVerbatimArguments,
      encoding: 'utf8',
      timeout: 300_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (r.status !== 0 || !resolvesAll(copy, names)) {
      const lines = r.stderr.split('\n').filter((l) => /npm (error|ERR!)/.test(l));
      const why = r.error?.message ?? lines.at(0) ?? `exit ${String(r.status)}`;
      throw new RuntimeError(`could not install the payments demo's packages (${why}).`);
    }
  }
  copyFileSync(server, copy);
  return copy;
}
