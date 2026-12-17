#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { criblCommand, criblSectionFromConfig } from './cribl-cmd.js';
import { demoCommand, openBrowser } from './demo.js';
import { quickDemoCommand } from './quick-demo.js';
import { setupCommand } from './setup-cmd.js';
import { simulateCommand } from './simulate-cmd.js';
import { graphCommand, incidentCommand } from './incident-cmd.js';
import { initCommand } from './init-cmd.js';
import { hookCommand } from './hook-cmd.js';
import { protectCommand } from './protect-cmd.js';
import { doctorCommand } from './doctor-cmd.js';
import { modeCommand } from './mode.js';
import { ledgerCommand } from './ledger-cmd.js';
import { uiCommand } from './ui-cmd.js';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { NewerVersionError, SudoWallError, parseConfig } from '@sudowall/core';
import {
  GATEWAY_VERSION,
  MissingEnvError,
  createLogger,
  runGateway,
  type LogLevel,
} from '@sudowall/gateway';

/**
 * Exit codes. `newerVersion` (5) means data written by a newer SudoWall: this build cannot read
 * or verify it, which is not damage or tampering (that is `verifyFailed`, 4).
 */
export const EXIT = {
  ok: 0,
  runtime: 1,
  usage: 2,
  config: 3,
  verifyFailed: 4,
  newerVersion: 5,
} as const;

const USAGE = `SudoWall ${GATEWAY_VERSION}: a firewall for AI agents. Nothing moves until it's checked.

Usage:
  sudowall setup [--template <name>] [--enforce] [--client <name>] [--project <dir>]
      The one command to protect your agent: creates a config with a policy template
      (everyday, money-moving, support-agent, devops-agent, dodo-payments) if there is none,
      puts every MCP server of Claude Code, Claude Desktop, Cursor, VS Code, Windsurf and
      Gemini CLI behind the gate (each file backed up first), and with --enforce turns
      blocking on. Undo: sudowall unprotect --apply.
  sudowall demo --quick [--ci]
      30-second demo, nothing to install: a scripted support agent reads a ticket with a
      hidden prompt injection and tries to email the customer list out and refund 4,900 USD.
  sudowall demo [--ci] [--keep] [--no-open] [--approval-timeout <s>] [--config <file>]
      Two-minute walkthrough on a private local test chain: a scripted agent (no LLM) reads
      poisoned emails and tries three payments; you decide the paused one in the approval UI;
      the ledger is verified, then shown catching an edit. Installs the pinned Anvil if missing.
      With --config, the demo gateway also uses that file's events.cribl export settings.
  sudowall init [--template <name>] [--dir <dir>] [--force]
      Write a starter config (observe mode) and a policy template to your config directory.
  sudowall protect [--client <name>] [--project <dir>] [--config <file>] [--apply] [--offline]
                   [--no-hooks]
      Put the gate in front of the MCP servers configured in Claude Code, Claude Desktop,
      Cursor, VS Code, Windsurf and Gemini CLI. Without --apply it only shows what it would
      change; with --apply it backs each file up first. Clients: claude-code, claude-desktop, cursor, vscode, windsurf,
      gemini-cli, all (default). In Claude Code and Cursor it also adds hooks, so their own
      tools (Bash, web fetch, file writes; Cursor's shell) are checked; --no-hooks skips them.
  sudowall unprotect [--client <name>] [--project <dir>] [--apply]
      Restore the original server entries and remove SudoWall's hooks.
  sudowall status [--client <name>] [--project <dir>] [--config <file>]
      Show which MCP servers run through the gate and what each gate does: protected
      (enforce), watching only (observe: records, blocks nothing) or not protected.
  sudowall enforce [--config <file>]
      Turn on blocking: risky calls are paused for your approval or blocked. Checks the
      policy loads first. Restart your MCP client afterwards.
  sudowall observe [--config <file>]
      Go back to recording decisions without blocking anything.
  sudowall simulate <tool> [--args '<json>'] [--read <file>]... [--server <id>] [--json]
      What your policy decides for one call, without running anything. --read feeds a file
      (a ticket, email or page) in as untrusted content first, to test prompt-injection rules.
  sudowall doctor [--config <file>] [--project <dir>] [--json]
      Check Node.js, the config, the policy, the mode, every agent's MCP servers and the
      ledger, and print the command that fixes each problem. Exit 1 if anything failed.
  sudowall wrap [--config <file>] [--mode observe|enforce] -- <command> [args...]
      Run one stdio MCP server behind the gate. Put this in your MCP client's config in place
      of the server command. Speaks MCP on stdin/stdout; logs go to stderr.
  sudowall hook claude-code|cursor [--config <file>]
      Check one built-in tool call of a coding agent (Bash, WebFetch, Write...; Cursor's shell).
      Run by the agent's hooks, which \`sudowall protect\` installs; reads the call on stdin.
  sudowall serve --config <file>
      Run the gateway as configured (one or more upstreams; stdio or HTTP on 127.0.0.1).
  sudowall ledger verify [--db <file>] [--key-dir <dir> | --public-key <base64url>]
                         [--expect-checkpoint <seq>:<hash> | <anchor file>] [--strict]
      Check the hash chain and signed checkpoints. Prints OK, or the first bad entry and why.
      The newest checkpoint is checked against the anchor in the key directory (or the one
      given), so a database rolled back to older history fails with ROLLBACK. --strict also
      fails when entries are unsigned or no anchor is available.
  sudowall ledger anchor [--key-dir <dir>]
      Print the newest signed checkpoint (copy it off the machine to verify against later).
  sudowall ledger inspect <seq | event id> [--db <file>]
  sudowall ledger export [--db <file>] [--out <file>]
      Write the ledger as JSON Lines (docs/ledger-spec.md section 6).
  sudowall ledger key show [--key-dir <dir>]
  sudowall incident <event id | seq> [--format text|markdown|json] [--tigergraph] [--db <file>]
      Explain one decision: the rule, and where each value in the call came from (which tool
      result, read by which earlier call), with proof that the ledger entries verify.
  sudowall graph sync [--db <file>]
      Push the data-flow graph to TigerGraph (SW_TIGERGRAPH_HOST, SW_TIGERGRAPH_TOKEN or
      SW_TIGERGRAPH_USERNAME/SW_TIGERGRAPH_PASSWORD). Sends ids, verdicts and keyed hashes only.
  sudowall cribl test --config <file>
      Check the events.cribl section and send one connectivity record (no event data) to the
      Cribl Source. Prints the HTTP status; never the token.
  sudowall ui [--config <file>] [--port <n>] [--db <file>] [--key-dir <dir>]
      Serve the local web UI on 127.0.0.1: live decisions, approvals, ledger Verify.
      Prints the address to open; it contains this run's access token.
  sudowall --version
  sudowall --help

Options:
  --config <file>     JSON config file (see docs/configuration.md)
  --mode <mode>       observe (default: log only) or enforce (apply the deny list)
  --log-level <lvl>   debug | info | warn | error (default: info)
  --db <file>         state database (default: <state dir>/ledger.db)
  --key-dir <dir>     installation key directory (default: <config dir>)
  --template <name>   init, setup: policy template: everyday (default), money-moving, support-agent,
                      devops-agent, dodo-payments
  --dir <dir>         init: where to write config.json and policy.yaml (default: <config dir>)
  --force             init: overwrite existing files
  --ci                demo: deny the paused call automatically and exit when done
  --quick             demo: the 30-second business demo (no blockchain, nothing to install)
  --enforce           setup: turn blocking on right away instead of starting in observe mode
  --keep              demo: keep the demo's temporary files
  --no-open           demo: do not open the approval UI in a browser
  --approval-timeout <s>  demo: seconds the paused payment waits for you (default 300)
  --client <name>     protect, unprotect, status, setup: claude-code, claude-desktop, cursor,
                      vscode, windsurf, gemini-cli or all
  --project <dir>     protect, unprotect, status: project folder for .mcp.json and .cursor/mcp.json
                      (default: the current folder)
  --apply             protect, unprotect: write the change (default: show it only)
  --json              doctor, simulate: print the result as JSON for scripts
  --args <json>       simulate: the call's arguments, as a JSON object
  --read <file>       simulate: content the agent read first (untrusted); repeatable
  --server <id>       simulate: the server id the call goes to (default: any)
  --offline           protect: do not download the pinned package first (it must be cached)
  --format <fmt>      incident: text (default), markdown or json
  --tigergraph        incident: run the graph queries on TigerGraph instead of locally

Exit codes: 0 ok, 1 runtime error, 2 usage error, 3 config error, 4 ledger verification failed.
`;

export { UsageError } from './errors.js';
import { printBanner } from './banner.js';
import { RuntimeError, UsageError } from './errors.js';

export function readConfigFile(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    throw new SudoWallError(
      'INVALID_CONFIG',
      `cannot read config file ${path}: ${(e as Error).message}`,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    throw new SudoWallError(
      'INVALID_CONFIG',
      `config file ${path} is not valid JSON: ${(e as Error).message}`,
    );
  }
}

/** Launchers whose first argument names the real server. */
const LAUNCHERS = new Set([
  'cmd',
  'node',
  'nodejs',
  'npx',
  'bunx',
  'bun',
  'deno',
  'pnpm',
  'pnpx',
  'yarn',
  'npm',
  'dlx',
  'exec',
  'run',
  'uv',
  'uvx',
  'tool',
  'pipx',
  'python',
  'python3',
  'py',
  'docker',
  'podman',
]);
/** File names that say nothing about the server; the directory above names it instead. */
const GENERIC_FILES = new Set(['index', 'main', 'cli', 'server', 'bin', 'app', 'mcp']);
const GENERIC_DIRS = new Set(['dist', 'build', 'lib', 'src', 'bin', 'out']);

/**
 * Derives a stable upstream id from the wrapped command line, e.g.
 * `npx -y @modelcontextprotocol/server-memory` -> `server-memory`,
 * `node /x/server-everything/dist/index.js stdio` -> `server-everything`.
 */
export function upstreamIdFor(command: string, args: readonly string[]): string {
  // A remote server behind the mcp-remote bridge is named after its host: mcp.deepwiki.com -> deepwiki.
  const words0 = [command, ...args];
  const bridge = words0.findIndex((w) => /^mcp-remote(@[^/]*)?$/.test(w));
  const url =
    bridge === -1 ? undefined : words0.slice(bridge + 1).find((w) => /^https?:\/\//.test(w));
  if (url !== undefined) {
    try {
      const labels = new URL(url).hostname
        .split('.')
        .filter((l) => !['mcp', 'www', 'api'].includes(l));
      const host = (labels.length > 1 ? labels.slice(0, -1) : labels).join('-').toLowerCase();
      if (/^[a-z0-9][a-z0-9-]{0,62}$/.test(host)) return host;
    } catch {
      // not a URL after all; fall through
    }
  }
  // Flags: -x and --x, and cmd.exe's /c, /d, /s (`cmd /c npx -y pkg` on Windows).
  const words = [command, ...args].filter((a) => !a.startsWith('-') && !/^\/[a-z]$/i.test(a));
  const name =
    words.find(
      (w) =>
        !LAUNCHERS.has(
          basename(w)
            .replace(/\.(exe|cmd)$/i, '')
            .toLowerCase(),
        ),
    ) ?? command;
  const parts = name
    .replace(/(?<=.)@[^/@]*$/, '') // version suffix: pkg@1.2.3
    .split(/[\\/]/)
    .filter((p) => p !== '' && !p.startsWith('@'));
  let pick = (parts.at(-1) ?? name).replace(/\.(m?js|cjs|ts|py|exe|cmd|sh)$/i, '');
  for (let k = parts.length - 2; GENERIC_FILES.has(pick.toLowerCase()) && k >= 0; k--) {
    const dir = parts[k] ?? '';
    if (!GENERIC_DIRS.has(dir.toLowerCase())) pick = dir;
  }
  const slug = pick
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
  return /^[a-z0-9]/.test(slug) ? slug : 'upstream';
}

export async function main(argv: string[]): Promise<number> {
  const dash = argv.indexOf('--');
  const head = dash === -1 ? argv : argv.slice(0, dash);
  const tail = dash === -1 ? [] : argv.slice(dash + 1);
  const { values, positionals } = parseArgs({
    args: head,
    allowPositionals: true,
    options: {
      config: { type: 'string' },
      mode: { type: 'string' },
      'log-level': { type: 'string' },
      db: { type: 'string' },
      'key-dir': { type: 'string' },
      'public-key': { type: 'string' },
      'expect-checkpoint': { type: 'string' },
      strict: { type: 'boolean' },
      out: { type: 'string' },
      port: { type: 'string' },
      template: { type: 'string' },
      dir: { type: 'string' },
      force: { type: 'boolean' },
      ci: { type: 'boolean' },
      keep: { type: 'boolean' },
      'no-open': { type: 'boolean' },
      'approval-timeout': { type: 'string' },
      format: { type: 'string' },
      client: { type: 'string' },
      project: { type: 'string' },
      apply: { type: 'boolean' },
      offline: { type: 'boolean' },
      'no-hooks': { type: 'boolean' },
      tigergraph: { type: 'boolean' },
      // Written by `protect` for remote servers so `unprotect` can restore them; wrap ignores it.
      'remote-entry': { type: 'string' },
      json: { type: 'boolean' },
      quick: { type: 'boolean' },
      enforce: { type: 'boolean' },
      server: { type: 'string' },
      args: { type: 'string' },
      read: { type: 'string', multiple: true },
      version: { type: 'boolean', short: 'v' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.version === true) {
    process.stdout.write(`${GATEWAY_VERSION}\n`);
    return EXIT.ok;
  }
  const command = positionals[0];
  if (values.help === true || command === undefined) {
    if (values.help === true) printBanner(GATEWAY_VERSION);
    (values.help === true ? process.stdout : process.stderr).write(USAGE);
    return values.help === true ? EXIT.ok : EXIT.usage;
  }
  // Interactive commands show the mark; wrap and serve never print to stdout (it carries MCP).
  if (
    [
      'demo',
      'protect',
      'unprotect',
      'status',
      'ui',
      'init',
      'enforce',
      'observe',
      'doctor',
      'setup',
    ].includes(command) &&
    values.ci !== true &&
    values.json !== true
  ) {
    printBanner(GATEWAY_VERSION);
  }
  const level = (values['log-level'] ?? 'info') as LogLevel;
  if (!['debug', 'info', 'warn', 'error'].includes(level))
    throw new UsageError(`unknown --log-level ${level}`);
  if (values.mode !== undefined && values.mode !== 'observe' && values.mode !== 'enforce') {
    throw new UsageError(`--mode must be observe or enforce, not "${values.mode}"`);
  }
  const log = createLogger({ level, base: { component: 'sudowall' } });
  if (command === 'hook') {
    if (positionals.length > 2) throw new UsageError('hook takes one client name');
    return hookCommand(
      positionals[1],
      values.config === undefined ? {} : { config: values.config },
    );
  }
  if (command === 'ledger') {
    return ledgerCommand(positionals.slice(1), {
      db: values.db,
      keyDir: values['key-dir'],
      publicKey: values['public-key'],
      expectCheckpoint: values['expect-checkpoint'],
      strict: values.strict === true,
      out: values.out,
    });
  }

  if (command === 'protect' || command === 'unprotect' || command === 'status') {
    if (positionals.length > 1) throw new UsageError(`${command} takes no arguments`);
    return protectCommand(command, {
      client: values.client,
      project: values.project,
      config: values.config,
      apply: values.apply === true,
      offline: values.offline === true,
      noHooks: values['no-hooks'] === true,
    });
  }

  if (command === 'enforce' || command === 'observe') {
    if (positionals.length > 1) throw new UsageError(`${command} takes no arguments`);
    return modeCommand(command, { config: values.config, project: values.project });
  }

  if (command === 'simulate') {
    if (positionals.length > 2) throw new UsageError('simulate takes one tool name');
    return simulateCommand(positionals[1], {
      config: values.config,
      server: values.server,
      args: values.args,
      read: values.read ?? [],
      json: values.json === true,
    });
  }

  if (command === 'doctor') {
    if (positionals.length > 1) throw new UsageError('doctor takes no arguments');
    return doctorCommand({
      config: values.config,
      project: values.project,
      db: values.db,
      keyDir: values['key-dir'],
      json: values.json === true,
    });
  }

  if (command === 'incident') {
    return incidentCommand(positionals.slice(1), {
      db: values.db,
      keyDir: values['key-dir'],
      format: values.format,
      tigergraph: values.tigergraph === true,
    });
  }

  if (command === 'graph') {
    return graphCommand(positionals.slice(1), { db: values.db, keyDir: values['key-dir'] });
  }

  if (command === 'init') {
    if (positionals.length > 1) throw new UsageError('init takes no arguments');
    return initCommand({
      template: values.template,
      force: values.force === true,
      dir: values.dir,
    });
  }

  if (command === 'setup') {
    if (positionals.length > 1) throw new UsageError('setup takes no arguments');
    return setupCommand({
      template: values.template,
      enforce: values.enforce === true,
      client: values.client,
      project: values.project,
      config: values.config,
      offline: values.offline === true,
    });
  }

  if (command === 'demo') {
    if (positionals.length > 1) throw new UsageError('demo takes no arguments');
    const t = values['approval-timeout'];
    const approvalTimeoutSeconds = t === undefined ? undefined : Number(t);
    if (approvalTimeoutSeconds !== undefined) {
      if (
        !Number.isInteger(approvalTimeoutSeconds) ||
        approvalTimeoutSeconds < 5 ||
        approvalTimeoutSeconds > 3600
      ) {
        throw new UsageError('--approval-timeout must be a whole number of seconds from 5 to 3600');
      }
    }
    const cribl =
      values.config === undefined
        ? undefined
        : criblSectionFromConfig(readConfigFile(values.config));
    if (values.quick === true) {
      return quickDemoCommand({
        ci: values.ci === true,
        keep: values.keep === true,
        open: values['no-open'] !== true && process.stdout.isTTY,
        openBrowser,
        ...(approvalTimeoutSeconds === undefined ? {} : { approvalTimeoutSeconds }),
      });
    }
    return demoCommand({
      ...(cribl === undefined ? {} : { cribl }),
      ci: values.ci === true,
      keep: values.keep === true,
      open: values['no-open'] !== true && process.stdout.isTTY,
      ...(approvalTimeoutSeconds === undefined ? {} : { approvalTimeoutSeconds }),
    });
  }

  if (command === 'cribl') {
    return criblCommand(positionals.slice(1), {
      config: values.config,
      readConfig: readConfigFile,
    });
  }

  if (command === 'ui') {
    if (positionals.length > 1) throw new UsageError('ui takes no arguments');
    await uiCommand(
      { config: values.config, db: values.db, keyDir: values['key-dir'], port: values.port },
      log,
    );
    return EXIT.ok;
  }

  let raw: Record<string, unknown>;
  if (command === 'wrap') {
    if (tail.length === 0 || tail[0] === undefined)
      throw new UsageError('wrap needs a server command after --');
    if (positionals.length > 1)
      throw new UsageError(`unexpected argument "${String(positionals[1])}" before --`);
    const base = values.config === undefined ? {} : readConfigFile(values.config);
    if (base === null || typeof base !== 'object' || Array.isArray(base)) {
      throw new SudoWallError('INVALID_CONFIG', 'config must be a JSON object');
    }
    const [cmd, ...args] = tail;
    raw = {
      schemaVersion: 1,
      ...(base as Record<string, unknown>),
      // The client launched us with the environment meant for this server, so pass it all on.
      upstreams: [
        { id: upstreamIdFor(cmd, args), transport: 'stdio', command: cmd, args, inheritEnv: '*' },
      ],
      listen: { transport: 'stdio' },
    };
  } else if (command === 'serve') {
    if (values.config === undefined) throw new UsageError('serve needs --config <file>');
    if (tail.length > 0)
      throw new UsageError('serve takes no command; list upstreams in the config file');
    const c = readConfigFile(values.config);
    if (c === null || typeof c !== 'object' || Array.isArray(c)) {
      throw new SudoWallError('INVALID_CONFIG', 'config must be a JSON object');
    }
    raw = c as Record<string, unknown>;
  } else {
    throw new UsageError(`unknown command "${command}"`);
  }
  if (values.mode !== undefined) raw['mode'] = values.mode;
  const config = parseConfig(raw);
  // A relative policy path is relative to the config file that names it.
  if (config.policy !== undefined && values.config !== undefined) {
    config.policy.path = resolve(dirname(values.config), config.policy.path);
  }

  const gw = await runGateway({ config, log });
  if (gw.http !== undefined) {
    process.stderr.write(
      `SudoWall listening on ${gw.http.url}\nBearer token (this run only): ${gw.http.token}\n`,
    );
  }
  log.info('gateway started', { mode: config.mode, upstreams: config.upstreams.map((u) => u.id) });
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info('shutting down', { signal });
    void gw.stop();
  };
  process.once('SIGINT', () => {
    stop('SIGINT');
  });
  process.once('SIGTERM', () => {
    stop('SIGTERM');
  });
  await gw.done;
  return EXIT.ok;
}

function fail(e: unknown): number {
  const code = (e as { code?: unknown }).code;
  if (e instanceof UsageError || (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS_'))) {
    process.stderr.write(`sudowall: ${(e as Error).message}\n\n${USAGE}`);
    return EXIT.usage;
  }
  if (e instanceof NewerVersionError) {
    process.stderr.write(`sudowall: ${e.message}\n`);
    return EXIT.newerVersion;
  }
  if (e instanceof SudoWallError || e instanceof MissingEnvError) {
    process.stderr.write(`sudowall: ${e.message}\n`);
    return EXIT.config;
  }
  if (e instanceof RuntimeError) {
    process.stderr.write(`sudowall: ${e.message}\n`);
    return EXIT.runtime;
  }
  process.stderr.write(`sudowall: ${(e as Error).stack ?? String(e)}\n`);
  return EXIT.runtime;
}

/** True when this module is the program node was started with, also through a bin symlink. */
function isEntryPoint(): boolean {
  const script = process.argv[1];
  if (script === undefined) return false;
  try {
    return realpathSync(script) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/**
 * Runs the command line and sets the exit code. Called by bin.ts (the `sudowall` command, after
 * its Node.js version check), or below when this file is started directly, as `demo` starts
 * `serve`.
 */
export function run(argv: string[]): void {
  // `sudowall ... | head` closes stdout early; stop quietly instead of crashing with EPIPE.
  process.stdout.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EPIPE') process.exit(0);
    throw e;
  });
  main(argv).then(
    (code) => {
      process.exitCode = code;
    },
    (e: unknown) => {
      process.exitCode = fail(e);
    },
  );
}

if (isEntryPoint()) run(process.argv.slice(2));

export { fail };
