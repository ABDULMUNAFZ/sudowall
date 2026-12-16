import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { globMatch, type JsonValue } from '@sudowall/core';
import { defaultConfigDir } from '@sudowall/gateway';
import { openStateDb } from '@sudowall/ledger';
import {
  amountHints,
  evaluatePolicy,
  listDescriber,
  listReferences,
  loadPolicyFile,
  type CallInput,
} from '@sudowall/policy';
import { ProvenanceEngine } from '@sudowall/provenance';
import { RuntimeError, UsageError } from './errors.js';
import { readMode } from './mode.js';

export interface SimulateFlags {
  config: string | undefined;
  server: string | undefined;
  args: string | undefined;
  read: string[];
  json: boolean;
}

const out = (s = '') => process.stdout.write(`${s}\n`);
const WORD = { allow: 'ALLOW', ask: 'ASK (paused for your approval)', block: 'BLOCK' } as const;

/**
 * `sudowall simulate <tool>`: what the configured policy decides for one call, without running
 * anything. `--read <file>` first feeds a file to the provenance index as untrusted tool output
 * (a ticket, an email, a web page), so a value the call copies from it is traced, as in a real
 * session. Uses a throwaway state database: the real ledger and first-seen history are untouched,
 * so first-seen rules see every value as new.
 */
export function simulateCommand(tool: string | undefined, flags: SimulateFlags): number {
  if (tool === undefined || tool === '') {
    throw new UsageError(
      'simulate needs a tool name: sudowall simulate send_email --args \'{"to":"a@b.example"}\'',
    );
  }
  let args: Record<string, JsonValue> = {};
  if (flags.args !== undefined) {
    let v: unknown;
    try {
      v = JSON.parse(flags.args);
    } catch (e) {
      throw new UsageError(`--args is not valid JSON: ${(e as Error).message}`);
    }
    if (v === null || typeof v !== 'object' || Array.isArray(v)) {
      throw new UsageError('--args must be a JSON object, such as \'{"to":"a@b.example"}\'');
    }
    args = v as Record<string, JsonValue>;
  }
  const config = resolve(flags.config ?? join(defaultConfigDir(), 'config.json'));
  const mode = readMode(config);
  if (mode.kind !== 'ok') {
    throw new RuntimeError(
      mode.kind === 'missing'
        ? `no config file at ${config}. Create one with \`npx -y sudowall setup\`.`
        : `cannot read ${config}: ${mode.reason}`,
    );
  }
  const doc = JSON.parse(readFileSync(config, 'utf8')) as {
    policy?: { path?: string };
    deny?: { tools?: { server?: string; tool: string }[] };
  };
  if (typeof doc.policy?.path !== 'string') {
    throw new RuntimeError(`${config} names no policy file`);
  }
  const policy = loadPolicyFile(resolve(dirname(config), doc.policy.path));
  const serverId = flags.server ?? 'any';
  const call: CallInput = { serverId, tool, arguments: args };

  const dir = mkdtempSync(join(tmpdir(), 'sudowall-simulate-'));
  const db = openStateDb(join(dir, 'state.db'));
  try {
    const engine = new ProvenanceEngine({
      db,
      key: randomBytes(32),
      trusted: [],
      windowSeconds: 86400,
    });
    const now = new Date();
    for (const file of flags.read) {
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch (e) {
        throw new RuntimeError(`cannot read ${file}: ${(e as Error).message}`);
      }
      engine.observe({
        eventId: null,
        kind: 'tool-result',
        serverId: 'simulated',
        origin: `read ${file}`,
        content: { content: [{ type: 'text', text }] },
        observedAt: new Date(now.getTime() - 1000),
      });
    }
    const report = engine.analyze(call.arguments, {
      now,
      amountHints: amountHints(policy, call),
      references: listReferences(policy),
    });
    const ev = evaluatePolicy(policy, call, {
      report,
      // A simulation has no history: nothing was executed before, no budget is spent.
      state: { hasExecuted: () => false, amountsSince: () => [] },
      describe: (id) => {
        const list = listDescriber(policy)(id);
        if (list !== undefined) return list;
        const s = engine.index.describe(id);
        return s === undefined ? id : `\`${s.origin ?? '?'}\``;
      },
    });
    const denied = (doc.deny?.tools ?? []).some(
      (s) => globMatch(s.server ?? '*', serverId) && globMatch(s.tool, tool),
    );
    const verdict = denied ? 'block' : ev.verdict;
    const reason = denied
      ? `Tool "${tool}" on server "${serverId}" is on the deny list in the config.`
      : ev.reason;
    const effect =
      mode.mode === 'enforce'
        ? verdict === 'allow'
          ? 'The call runs.'
          : verdict === 'ask'
            ? 'The call waits until a person approves or denies it.'
            : 'The call is blocked; the agent gets an error.'
        : verdict === 'allow'
          ? 'The call runs.'
          : `OBSERVE mode: the call runs and is recorded as "would ${verdict}". Turn on blocking with \`npx -y sudowall enforce\`.`;
    if (flags.json) {
      out(
        JSON.stringify(
          {
            tool,
            server: serverId,
            mode: mode.mode,
            verdict,
            rules: ev.matchedRules,
            reason,
            sinks: ev.sinks,
            policyError: ev.policyError,
            effect,
          },
          null,
          2,
        ),
      );
      return 0;
    }
    out(`Policy "${policy.doc.name}" (${mode.mode} mode), call ${serverId}/${tool}`);
    out(`  Decision: ${WORD[verdict]}`);
    out(`  Effect:   ${effect}`);
    out(
      `  Rules:    ${ev.matchedRules.map((r) => `${r.ruleId} (${r.action})`).join(', ') || 'none matched: the default stance applies'}`,
    );
    out(`  Why:      ${reason}`);
    if (ev.policyError !== null)
      out(`  Policy error: ${ev.policyError.code}: ${ev.policyError.message}`);
    if (flags.read.length === 0 && verdict === 'allow') {
      out('  Tip: add --read <file> to test a value copied from a ticket, email or page.');
    }
    return 0;
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
