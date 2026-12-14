import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseConfig } from '@sudowall/core';
import { GATEWAY_VERSION, defaultConfigDir, defaultStateDir } from '@sudowall/gateway';
import { loadPolicyFile } from '@sudowall/policy';
import { ledgerCommand } from './ledger-cmd.js';
import { effectiveMode, readMode } from './mode.js';
import { nodeVersionProblem } from './node-version.js';
import { CLIENTS, planAll, CLIENT_NAMES } from './protect.js';

type Level = 'ok' | 'warn' | 'fail';
interface Check {
  name: string;
  level: Level;
  detail: string;
  /** The command or step that fixes it, when there is one. */
  fix?: string;
}

const NAMES = CLIENT_NAMES;
const MARK: Record<Level, string> = { ok: 'ok  ', warn: 'WARN', fail: 'FAIL' };
const q = (s: string): string =>
  /^[\w@%+=:,./~-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * `sudowall doctor`: checks everything SudoWall needs to protect an agent and says, for each
 * problem, the one command that fixes it. Read-only. Exit 0 when nothing failed (warnings
 * allowed), 1 when something failed.
 */
export async function doctorCommand(flags: {
  config: string | undefined;
  project: string | undefined;
  db: string | undefined;
  keyDir: string | undefined;
  json: boolean;
}): Promise<number> {
  const config = resolve(flags.config ?? join(defaultConfigDir(), 'config.json'));
  const checks: Check[] = [];
  const add = (c: Check) => checks.push(c);

  // 1. Node.js
  const nodeProblem = nodeVersionProblem(process.version);
  add(
    nodeProblem === undefined
      ? { name: 'Node.js', level: 'ok', detail: `${process.version} is supported` }
      : {
          name: 'Node.js',
          level: 'fail',
          detail: nodeProblem,
          fix: 'Install Node.js 24.11 or newer',
        },
  );

  // 2. Config file, validated the way a gate validates it at start.
  const mode = readMode(config);
  let policyPath: string | undefined;
  if (mode.kind === 'missing') {
    add({
      name: 'Config',
      level: 'fail',
      detail: `no config file at ${config}`,
      fix: 'npx -y sudowall setup',
    });
  } else if (mode.kind === 'invalid') {
    add({ name: 'Config', level: 'fail', detail: `${config}: ${mode.reason}` });
  } else {
    try {
      const doc = JSON.parse(readFileSync(config, 'utf8')) as Record<string, unknown>;
      parseConfig({
        schemaVersion: 1,
        ...doc,
        upstreams: [{ id: 'doctor-check', transport: 'stdio', command: 'node', args: [] }],
        listen: { transport: 'stdio' },
      });
      const p = (doc['policy'] as { path?: unknown } | undefined)?.path;
      if (typeof p === 'string') policyPath = resolve(dirname(config), p);
      add({ name: 'Config', level: 'ok', detail: `${config} is valid` });
    } catch (e) {
      add({
        name: 'Config',
        level: 'fail',
        detail: `${config} would stop the gate from starting: ${(e as Error).message}`,
      });
    }
  }

  // 3. Policy
  if (policyPath !== undefined) {
    try {
      const { doc } = loadPolicyFile(policyPath);
      add({
        name: 'Policy',
        level: 'ok',
        detail: `"${doc.name}" loads: ${String(doc.rules.length)} rules, unknown money-moving calls ${doc.defaults.sink}`,
      });
    } catch (e) {
      add({ name: 'Policy', level: 'fail', detail: (e as Error).message });
    }
  } else if (mode.kind === 'ok') {
    add({
      name: 'Policy',
      level: 'warn',
      detail: 'the config names no policy file, so only the built-in defaults apply',
      fix: 'npx -y sudowall init --force',
    });
  }

  // 4. Mode
  if (mode.kind === 'ok') {
    add(
      mode.mode === 'enforce'
        ? { name: 'Mode', level: 'ok', detail: 'ENFORCE: risky calls are paused or blocked' }
        : {
            name: 'Mode',
            level: 'warn',
            detail: 'OBSERVE: decisions are recorded, nothing is blocked',
            fix: `npx -y sudowall enforce --config ${q(config)}`,
          },
    );
  }

  // 5. Agents: which MCP servers run through a gate, and in which mode.
  try {
    const { plans, skipped } = planAll(CLIENTS, 'protect', {
      version: GATEWAY_VERSION,
      config,
      ...(flags.project === undefined ? {} : { project: flags.project }),
    });
    for (const s of skipped) {
      add({
        name: NAMES[s.client],
        level: 'warn',
        detail: `${s.file} is not plain JSON (comments?), so SudoWall cannot read or protect it`,
        fix: 'Wrap its servers by hand: npx -y sudowall wrap --config <config> -- <server command>',
      });
    }
    if (plans.length === 0 && skipped.length === 0) {
      add({
        name: 'Agents',
        level: 'warn',
        detail: `no MCP config found for ${CLIENTS.map((c) => NAMES[c]).join(', ')}`,
        fix: 'Add an MCP server to your agent, then run: npx -y sudowall setup',
      });
    }
    for (const plan of plans) {
      let enforcing = 0;
      let watching = 0;
      let unknown = 0;
      const open: string[] = [];
      for (const s of plan.servers) {
        if (s.action === 'wrap') open.push(s.name);
        if (s.action !== 'already') continue;
        const m = effectiveMode(s.gate, config);
        if (m === 'enforce') enforcing++;
        else if (m === 'observe') watching++;
        else unknown++;
      }
      const total = plan.servers.length;
      const parts = [
        `${String(enforcing)} protected`,
        `${String(watching)} watching only`,
        `${String(open.length)} not protected`,
        ...(unknown > 0 ? [`${String(unknown)} with a missing config`] : []),
      ];
      const level: Level = unknown > 0 ? 'fail' : open.length > 0 || watching > 0 ? 'warn' : 'ok';
      add({
        name: NAMES[plan.client],
        level: total === 0 ? 'ok' : level,
        detail: total === 0 ? 'no MCP servers configured' : parts.join(', '),
        ...(open.length > 0
          ? { fix: `npx -y sudowall protect --client ${plan.client} --apply  (${open.join(', ')})` }
          : watching > 0
            ? { fix: `npx -y sudowall enforce --config ${q(config)}` }
            : {}),
      });
    }
  } catch (e) {
    add({ name: 'Agents', level: 'fail', detail: (e as Error).message });
  }

  // 6. Ledger: the record of every decision.
  const db = flags.db ?? join(defaultStateDir(), 'ledger.db');
  if (!existsSync(db)) {
    add({
      name: 'Ledger',
      level: 'ok',
      detail: 'no decisions recorded yet (the ledger is created by the first gated call)',
    });
  } else {
    const lines: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    // Capture what `ledger verify` prints so the report stays one line per check.
    process.stdout.write = (chunk: string | Uint8Array) => {
      lines.push(String(chunk).trimEnd());
      return true;
    };
    let code: number;
    try {
      code = await ledgerCommand(['verify'], {
        db,
        keyDir: flags.keyDir,
        publicKey: undefined,
        expectCheckpoint: undefined,
        strict: false,
        out: undefined,
      });
    } catch (e) {
      code = 1;
      lines.push((e as Error).message);
    } finally {
      process.stdout.write = write;
    }
    const first = lines.find((l) => l !== '') ?? '';
    add(
      code === 0
        ? { name: 'Ledger', level: 'ok', detail: `verified. ${first.replace(/^OK: /, '')}` }
        : {
            name: 'Ledger',
            level: 'fail',
            detail: first,
            fix: 'npx -y sudowall incident <entry>  (find out what changed)',
          },
    );
  }

  const failed = checks.filter((c) => c.level === 'fail').length;
  const warned = checks.filter((c) => c.level === 'warn').length;
  if (flags.json) {
    process.stdout.write(
      `${JSON.stringify({ version: GATEWAY_VERSION, ok: failed === 0, failed, warnings: warned, checks }, null, 2)}\n`,
    );
    return failed === 0 ? 0 : 1;
  }
  const out = (s = '') => process.stdout.write(`${s}\n`);
  out(`SudoWall ${GATEWAY_VERSION} health check`);
  out();
  for (const c of checks) {
    out(`  ${MARK[c.level]}  ${c.name.padEnd(15)} ${c.detail}`);
    if (c.fix !== undefined && c.level !== 'ok') out(`        ${''.padEnd(15)} fix: ${c.fix}`);
  }
  out();
  if (failed === 0 && warned === 0)
    out('All good: your agents are protected and the record verifies.');
  else if (failed === 0)
    out(`${String(warned)} warning(s). Nothing is broken; see the fixes above.`);
  else out(`${String(failed)} problem(s) need fixing; see the fixes above.`);
  return failed === 0 ? 0 : 1;
}
