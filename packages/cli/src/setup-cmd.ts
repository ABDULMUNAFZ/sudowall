import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { defaultConfigDir } from '@sudowall/gateway';
import { templateNames } from './assets.js';
import { UsageError } from './errors.js';
import { writeStarterConfig } from './init-cmd.js';
import { modeCommand } from './mode.js';
import { protectCommand } from './protect-cmd.js';

const out = (s = '') => process.stdout.write(`${s}\n`);
const q = (s: string): string =>
  /^[\w@%+=:,./~-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;

export interface SetupFlags {
  template: string | undefined;
  enforce: boolean;
  client: string | undefined;
  project: string | undefined;
  config: string | undefined;
  offline: boolean;
}

/**
 * `sudowall setup`: the one command to protect an agent. Writes a starter config with the chosen
 * policy template if there is none, puts every MCP server of Claude Code, Claude Desktop and
 * Cursor behind the gate (each file backed up first), and with --enforce turns blocking on.
 */
export function setupCommand(flags: SetupFlags): number {
  const names = templateNames();
  const template = flags.template ?? 'everyday';
  if (!names.includes(template)) {
    throw new UsageError(`unknown template "${template}"; available: ${names.join(', ')}`);
  }
  const config = resolve(flags.config ?? join(defaultConfigDir(), 'config.json'));
  out('Step 1 of 3: policy');
  if (existsSync(config)) {
    out(`  Using your existing config ${config}.`);
    if (flags.template !== undefined) {
      out(
        `  (--template ${template} was not applied: the config exists. To replace it: npx -y sudowall init --template ${template} --force)`,
      );
    }
  } else {
    const made = writeStarterConfig(dirname(config), template);
    out(`  Created ${made.configPath} with the "${template}" policy (${made.policyPath}).`);
  }

  out('\nStep 2 of 3: put your agents behind the gate');
  const code = protectCommand('protect', {
    client: flags.client,
    project: flags.project,
    config,
    apply: true,
    offline: flags.offline,
  });
  if (code !== 0) return code;

  out('\nStep 3 of 3: mode');
  if (flags.enforce) {
    modeCommand('enforce', { config, project: flags.project });
  } else {
    out('  OBSERVE: SudoWall records what it would pause or block, and blocks nothing yet.');
    out('  Use your agent for a while, look at the decisions, then turn on blocking:');
    out(`    npx -y sudowall enforce --config ${q(config)}`);
  }
  out('\nDone. Restart your agent apps, then:');
  out(`  npx -y sudowall ui --config ${q(config)}      # the app: decisions and approvals`);
  out('  npx -y sudowall doctor     # check everything, with the fix for any problem');
  out('  npx -y sudowall unprotect --apply     # undo, restoring every file');
  return 0;
}
