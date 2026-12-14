import { chmodSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { defaultConfigDir } from '@sudowall/gateway';
import { loadPolicyFile } from '@sudowall/policy';
import { RuntimeError } from './errors.js';
import { CLIENTS, planAll, type ClientId, type GateSettings } from './protect.js';

export type Mode = 'observe' | 'enforce';

/** The mode a config file sets, or why it cannot be read. A missing `mode` means observe. */
export type ModeRead =
  | { kind: 'ok'; mode: Mode; path: string }
  | { kind: 'missing'; path: string }
  | { kind: 'invalid'; path: string; reason: string };

function readJsonObject(path: string): Record<string, unknown> {
  const v = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new Error('not a JSON object');
  return v as Record<string, unknown>;
}

export function readMode(configPath: string): ModeRead {
  const path = resolve(configPath);
  if (!existsSync(path)) return { kind: 'missing', path };
  try {
    const m = readJsonObject(path)['mode'];
    if (m === undefined || m === 'observe') return { kind: 'ok', mode: 'observe', path };
    if (m === 'enforce') return { kind: 'ok', mode: 'enforce', path };
    return { kind: 'invalid', path, reason: `"mode" is ${JSON.stringify(m)}` };
  } catch (e) {
    return { kind: 'invalid', path, reason: (e as Error).message };
  }
}

/**
 * The mode a protected server's gate runs with: its `--mode` flag if it has one, else the mode in
 * the config it names. `unknown` when that config is missing or unreadable: never reported as safe.
 */
export function effectiveMode(
  gate: GateSettings | undefined,
  fallbackConfig: string,
): Mode | 'unknown' {
  if (gate?.mode !== undefined) return gate.mode;
  const r = readMode(gate?.config ?? fallbackConfig);
  return r.kind === 'ok' ? r.mode : 'unknown';
}

/** Rewrites only `mode`, atomically, keeping the file's permissions and every other field. */
export function writeMode(configPath: string, mode: Mode): void {
  const path = resolve(configPath);
  if (!existsSync(path)) throw new Error(`no config file at ${path}`);
  const doc = readJsonObject(path);
  doc['mode'] = mode;
  const perms = statSync(path).mode & 0o777;
  const tmp = join(dirname(path), `.${String(process.pid)}.sudowall-config.tmp`);
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: perms });
  chmodSync(tmp, perms);
  renameSync(tmp, path);
}

const out = (s = '') => process.stdout.write(`${s}\n`);
const NAMES: Record<ClientId, string> = {
  'claude-code': 'Claude Code',
  'claude-desktop': 'Claude Desktop',
  cursor: 'Cursor',
};
const q = (s: string): string =>
  /^[\w@%+=:,./~-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * `sudowall enforce | observe`: switches the mode in the config file. Before turning on
 * enforcement it checks that the policy loads, because a gate in enforce mode refuses to start
 * with a broken policy and the protected servers would then fail to start.
 */
export function modeCommand(
  mode: Mode,
  flags: { config: string | undefined; project: string | undefined },
): number {
  const config = resolve(flags.config ?? join(defaultConfigDir(), 'config.json'));
  const before = readMode(config);
  if (before.kind === 'missing') {
    throw new RuntimeError(
      `no config file at ${config}. Create one with \`npx -y sudowall setup\` (or \`sudowall init\`), then run this again.`,
    );
  }
  if (before.kind === 'invalid') {
    throw new RuntimeError(`cannot read ${config}: ${before.reason}. Nothing was changed.`);
  }
  if (mode === 'enforce') {
    const p = (readJsonObject(config)['policy'] as { path?: unknown } | undefined)?.path;
    if (typeof p === 'string') {
      try {
        loadPolicyFile(resolve(dirname(config), p));
      } catch (e) {
        throw new RuntimeError(
          `the policy does not load (${(e as Error).message}). Fix it first; enforcement was not turned on.`,
        );
      }
    }
  }
  if (before.mode === mode) {
    out(`Already in ${mode.toUpperCase()} mode (${config}). Nothing changed.`);
  } else {
    writeMode(config, mode);
    out(`Mode is now ${mode.toUpperCase()} in ${config}.`);
  }
  out(
    mode === 'enforce'
      ? 'Risky calls are now paused for your approval or blocked, as the policy says.'
      : 'SudoWall records every decision but blocks nothing. Risky actions are allowed.',
  );

  // Which protected servers this changes, and which keep their own setting.
  let plans: ReturnType<typeof planAll>['plans'] = [];
  try {
    plans = planAll(CLIENTS, 'protect', {
      version: '0.0.0',
      config,
      ...(flags.project === undefined ? {} : { project: flags.project }),
    }).plans;
  } catch {
    // A client file that is not valid JSON is reported by `sudowall status`; nothing to add here.
  }
  const restart = new Set<string>();
  const unaffected: string[] = [];
  for (const plan of plans) {
    for (const s of plan.servers) {
      if (s.action !== 'already') continue;
      const own = s.gate?.config === undefined ? config : resolve(s.gate.config);
      if (s.gate?.mode !== undefined) unaffected.push(`${s.name} (fixed to --mode ${s.gate.mode})`);
      else if (own !== config) unaffected.push(`${s.name} (uses ${own})`);
      else restart.add(NAMES[plan.client]);
    }
  }
  if (restart.size > 0) {
    out(
      `Restart ${[...restart].join(', ')}: a running gate reads its mode when it starts, so the change applies after the restart.`,
    );
  } else if (plans.length > 0) {
    out('No protected server uses this config yet. Protect them with `npx -y sudowall setup`.');
  }
  if (unaffected.length > 0) out(`Not changed by this: ${unaffected.join(', ')}.`);
  out(`Check at any time: npx -y sudowall status --config ${q(config)}`);
  return 0;
}
