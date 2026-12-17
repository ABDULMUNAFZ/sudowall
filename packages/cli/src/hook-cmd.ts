import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseConfig } from '@sudowall/core';
import {
  createLogger,
  createPipeline,
  createSink,
  GatewayStore,
  HOOK_CLIENTS,
  HookGate,
  hookFailure,
  parseHookInput,
  storePaths,
  type HookAnswer,
  type HookCall,
  type HookClient,
} from '@sudowall/gateway';

/**
 * `sudowall hook <claude-code|cursor> [--config <file>]`: run by the client before and after each
 * built-in tool call (see `hooks.ts` in the gateway). Reads the call from stdin, prints the
 * client's answer, and exits. Any failure on a `pre` call blocks it (fail closed).
 */

/** Hook input above this is refused (a `pre` call is then blocked). */
export const MAX_HOOK_INPUT_BYTES = 64 * 1024 * 1024;

async function readAll(stream: NodeJS.ReadableStream, limit: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const b = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += b.length;
    if (size > limit) throw new Error(`hook input is larger than ${String(limit)} bytes`);
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The hook's config: the gateway config file (no upstreams), or the defaults. */
function loadHookConfig(path: string | undefined) {
  const base: unknown = path === undefined ? {} : JSON.parse(readFileSync(path, 'utf8'));
  if (base === null || typeof base !== 'object' || Array.isArray(base)) {
    throw new Error('config must be a JSON object');
  }
  const config = parseConfig({
    schemaVersion: 1,
    ...(base as Record<string, unknown>),
    // A hook has no upstream; the schema needs one (as in `sudowall doctor`). It is never started.
    upstreams: [{ id: 'hook', transport: 'stdio', command: 'node', args: [] }],
    listen: { transport: 'stdio' },
  });
  if (config.policy !== undefined && path !== undefined) {
    config.policy.path = resolve(dirname(path), config.policy.path);
  }
  return config;
}

export async function runHook(
  client: HookClient,
  text: string,
  o: { config?: string; env?: NodeJS.ProcessEnv },
): Promise<HookAnswer> {
  let call: HookCall | undefined;
  try {
    call = parseHookInput(client, text);
    if (call === undefined) return { exitCode: 0, stdout: '', stderr: '' };
    const config = loadHookConfig(o.config);
    // Only errors reach stderr: the client shows it, and the decision is in stdout.
    const log = createLogger({ level: 'error', base: { component: 'sudowall-hook' } });
    const store = new GatewayStore(storePaths(config, o.env ?? process.env), config, log);
    store.assertReadable();
    const sink = createSink(config, store, { env: o.env ?? process.env, log });
    try {
      const gate = new HookGate({
        config,
        pipeline: createPipeline(config, store, log),
        sink,
        hasEvent: (id) =>
          store.ledger().db.prepare('SELECT 1 FROM ledger_entries WHERE event_id = ?').get(id) !==
          undefined,
      });
      return await gate.handle(call, text);
    } finally {
      // Signs what this call appended (a checkpoint) and closes the database.
      await sink.close();
      store.close();
    }
  } catch (e) {
    return hookFailure(client, call?.phase, (e as Error).message);
  }
}

export async function hookCommand(
  client: string | undefined,
  flags: { config?: string },
  io: {
    stdin: NodeJS.ReadableStream;
    stdout: NodeJS.WritableStream;
    stderr: NodeJS.WritableStream;
  } = process,
): Promise<number> {
  if (client === undefined || !(HOOK_CLIENTS as readonly string[]).includes(client)) {
    io.stderr.write(`usage: sudowall hook <${HOOK_CLIENTS.join('|')}> [--config <file>]\n`);
    return 2;
  }
  const c = client as HookClient;
  let answer: HookAnswer;
  try {
    const text = await readAll(io.stdin, MAX_HOOK_INPUT_BYTES);
    answer = await runHook(c, text, flags.config === undefined ? {} : { config: flags.config });
  } catch (e) {
    answer = hookFailure(c, undefined, (e as Error).message);
  }
  if (answer.stdout !== '') io.stdout.write(answer.stdout);
  if (answer.stderr !== '') io.stderr.write(answer.stderr);
  return answer.exitCode;
}
