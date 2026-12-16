import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  EVENT_SCHEMA_VERSION,
  parseLossless,
  type Config,
  type Decision,
  type JsonObject,
  type JsonValue,
  type ServerRef,
  type ToolCallEvent,
  type ToolResultEvent,
} from '@sudowall/core';
import type { DecisionPipeline, PipelineVerdict } from './pipeline.js';
import type { EventSink } from './sinks.js';

/**
 * Hooks: the gate for an agent's built-in tools (Claude Code's Bash, WebFetch, Write...; Cursor's
 * shell), which never pass through an MCP server. The client runs `sudowall hook <client>` before
 * and after each tool call, with the call as JSON on stdin; the hook decides with the same policy
 * pipeline, records the call and its result in the same signed ledger, and indexes the result as
 * provenance, so a later call (an MCP one included) is checked against what a fetch returned.
 * One process per call: everything it needs lives in the shared state database.
 */

export type HookClient = 'claude-code' | 'cursor';
export const HOOK_CLIENTS: readonly HookClient[] = ['claude-code', 'cursor'];

/** One hook invocation, after mapping the client's format. */
export interface HookCall {
  phase: 'pre' | 'post';
  client: HookClient;
  /** The client's conversation or session id. */
  sessionKey: string;
  tool: string;
  args: JsonObject;
  /** Links the result to its call: the client's tool-use id, or what identifies the call. */
  callKey: string;
  /** For `post`: what the tool returned. */
  result?: JsonValue;
  durationMs?: number;
  /** False when the client cannot put an `ask` in front of a person (bypassed permissions). */
  canAsk: boolean;
  clientVersion: string | null;
}

/** What the hook process prints and exits with. */
export interface HookAnswer {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const SERVER_NAMES: Record<HookClient, string> = { 'claude-code': 'Claude Code', cursor: 'Cursor' };

/**
 * Claude Code permission modes in which an `ask` would not reach a person: permissions are
 * bypassed, prompts are turned into denials, or a classifier answers them. SudoWall blocks there.
 */
const NO_PERSON_MODES = new Set(['bypassPermissions', 'dontAsk', 'auto']);
/** Built-in rule recorded when an `ask` became a block because no person could answer it. */
export const NO_PERSON_RULE = 'no-person-to-ask';

const Id = z.string().min(1).max(512);
const ClaudeCodeInput = z.looseObject({
  session_id: Id,
  hook_event_name: z.string(),
  tool_name: Id,
  tool_input: z.record(z.string(), z.unknown()).optional(),
  tool_use_id: Id.optional(),
  tool_response: z.unknown().optional(),
  permission_mode: z.string().optional(),
  duration_ms: z.number().nonnegative().optional(),
});
const CursorInput = z.looseObject({
  conversation_id: Id,
  generation_id: Id.optional(),
  hook_event_name: z.string(),
  cursor_version: z.string().max(100).optional(),
  command: z.string().optional(),
  cwd: z.string().optional(),
  tool_name: Id.optional(),
  tool_input: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
  tool_output: z.string().optional(),
  tool_use_id: Id.optional(),
  duration: z.number().nonnegative().optional(),
});

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** A UUID (version 8) derived from its parts, so separate hook processes agree on ids. */
export function hookId(...parts: string[]): string {
  const b = createHash('sha256')
    .update(`sudowall-hook\0${parts.join('\0')}`)
    .digest()
    .subarray(0, 16);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x80;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const isObject = (v: unknown): v is JsonObject =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Cursor sends some inputs and outputs as JSON text; anything else stays a string. */
function jsonText(v: string): JsonValue {
  try {
    return parseLossless(v);
  } catch {
    return v;
  }
}

/**
 * Maps a hook input to a call. `undefined`: an event this hook does not handle (it answers
 * nothing). Throws on input that is not the client's format, so a `pre` hook fails closed.
 */
export function parseHookInput(client: HookClient, text: string): HookCall | undefined {
  // A leading byte order mark (some shells add one when piping) is not part of the JSON.
  const raw = parseLossless(text.replace(/^\uFEFF/, '')) as unknown;
  if (client === 'claude-code') {
    const i = ClaudeCodeInput.parse(raw);
    const phase =
      i.hook_event_name === 'PreToolUse'
        ? 'pre'
        : i.hook_event_name === 'PostToolUse'
          ? 'post'
          : undefined;
    // MCP tools are gated by `sudowall wrap`; the installed matchers leave them out as well.
    if (phase === undefined || i.tool_name.startsWith('mcp__')) return undefined;
    const args = (i.tool_input ?? {}) as JsonObject;
    return {
      phase,
      client,
      sessionKey: i.session_id,
      tool: i.tool_name,
      args,
      callKey: i.tool_use_id ?? `${i.tool_name}\0${sha256(JSON.stringify(args))}`,
      ...(phase === 'post' ? { result: (i.tool_response ?? null) as JsonValue } : {}),
      ...(i.duration_ms === undefined ? {} : { durationMs: i.duration_ms }),
      canAsk: !NO_PERSON_MODES.has(i.permission_mode ?? 'default'),
      clientVersion: null,
    };
  }
  const i = CursorInput.parse(raw);
  const base = {
    client,
    sessionKey: i.conversation_id,
    canAsk: true,
    clientVersion: i.cursor_version ?? null,
  };
  // A shell call and its result are linked by the generation and the command line: Cursor's
  // beforeShellExecution carries no tool-use id.
  const shellKey = (command: string) => `Shell\0${i.generation_id ?? ''}\0${command}`;
  if (i.hook_event_name === 'beforeShellExecution') {
    if (i.command === undefined) throw new Error('beforeShellExecution input has no command');
    return {
      ...base,
      phase: 'pre',
      tool: 'Shell',
      args: { command: i.command, ...(i.cwd === undefined ? {} : { cwd: i.cwd }) },
      callKey: shellKey(i.command),
    };
  }
  if (i.hook_event_name === 'postToolUse') {
    if (i.tool_name === undefined || i.tool_name.startsWith('MCP:')) return undefined;
    const input = typeof i.tool_input === 'string' ? jsonText(i.tool_input) : i.tool_input;
    const args: JsonObject = isObject(input) ? input : {};
    const command = typeof args['command'] === 'string' ? args['command'] : undefined;
    return {
      ...base,
      phase: 'post',
      tool: i.tool_name,
      args,
      callKey:
        i.tool_name === 'Shell' && command !== undefined
          ? shellKey(command)
          : (i.tool_use_id ?? `${i.tool_name}\0${sha256(JSON.stringify(args))}`),
      result: i.tool_output === undefined ? null : jsonText(i.tool_output),
      ...(i.duration === undefined ? {} : { durationMs: i.duration }),
    };
  }
  return undefined;
}

/** The answer for a decision, in the client's format. */
export function hookAnswer(
  client: HookClient,
  phase: 'pre' | 'post',
  effective: 'allow' | 'ask' | 'block',
  reason: string,
): HookAnswer {
  if (phase === 'post') return { exitCode: 0, stdout: '', stderr: '' };
  if (client === 'claude-code') {
    if (effective === 'block') {
      // Exit 2 blocks the tool call and shows stderr to the model (Claude Code hooks reference).
      return { exitCode: 2, stdout: '', stderr: `SudoWall blocked this call: ${reason}\n` };
    }
    if (effective === 'ask') {
      const out = {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          permissionDecisionReason: `SudoWall: ${reason}`,
        },
      };
      return { exitCode: 0, stdout: `${JSON.stringify(out)}\n`, stderr: '' };
    }
    // No output: SudoWall has no objection, and Claude Code's own permission rules still apply.
    return { exitCode: 0, stdout: '', stderr: '' };
  }
  const permission = effective === 'block' ? 'deny' : effective;
  const out =
    effective === 'allow'
      ? { permission }
      : {
          permission,
          user_message: `SudoWall: ${reason}`,
          agent_message:
            effective === 'block'
              ? `SudoWall blocked this command: ${reason}`
              : `SudoWall asked the user to approve this command: ${reason}`,
        };
  return { exitCode: 0, stdout: `${JSON.stringify(out)}\n`, stderr: '' };
}

/** The answer when the hook itself failed: a `pre` call is blocked (fail closed). */
export function hookFailure(client: HookClient, phase: 'pre' | 'post' | undefined, why: string) {
  if (phase === 'post') {
    return { exitCode: 0, stdout: '', stderr: `SudoWall could not record this result: ${why}\n` };
  }
  return hookAnswer(
    client,
    'pre',
    'block',
    `the check could not run (${why}), so the call was stopped.`,
  );
}

export interface HookGateOptions {
  config: Pick<Config, 'mode' | 'failure'>;
  pipeline: DecisionPipeline;
  sink: EventSink;
  /** True if the ledger already holds an event with this id. */
  hasEvent: (id: string) => boolean;
  now?: () => Date;
}

/** Decides and records one hook call. */
export class HookGate {
  private readonly now: () => Date;

  constructor(private readonly o: HookGateOptions) {
    this.now = o.now ?? (() => new Date());
  }

  async handle(call: HookCall, rawText: string): Promise<HookAnswer> {
    const sessionId = hookId(call.client, 'session', call.sessionKey);
    const server: ServerRef = {
      id: call.client,
      name: SERVER_NAMES[call.client],
      version: call.clientVersion,
      transport: 'stdio',
    };
    await this.ensureSession(call, sessionId);
    return call.phase === 'pre'
      ? this.pre(call, sessionId, server, rawText)
      : this.post(call, sessionId, server, rawText);
  }

  private async ensureSession(call: HookCall, sessionId: string): Promise<void> {
    const startedId = hookId(call.client, 'started', call.sessionKey);
    if (this.o.hasEvent(startedId)) return;
    const now = this.now();
    await this.o.sink.write({
      schemaVersion: EVENT_SCHEMA_VERSION,
      id: startedId,
      ts: now.toISOString(),
      sessionId,
      type: 'session.started',
      client: { name: SERVER_NAMES[call.client], version: call.clientVersion ?? 'unknown' },
      protocolVersion: null,
      transport: 'stdio',
    });
    for (const e of this.o.pipeline.sessionEvents?.(sessionId, now) ?? []) {
      await this.o.sink.write(e);
    }
  }

  private callId(call: HookCall): string {
    return hookId(call.client, 'call', call.sessionKey, call.callKey);
  }

  private async pre(
    call: HookCall,
    sessionId: string,
    server: ServerRef,
    rawText: string,
  ): Promise<HookAnswer> {
    const now = this.now();
    const mode = this.o.config.mode;
    let verdict: PipelineVerdict;
    let policyError: Decision['policyError'];
    try {
      verdict = this.o.pipeline.decideToolCall({
        sessionId,
        server,
        tool: call.tool,
        clientToolName: call.tool,
        arguments: call.args,
        rawSha256: sha256(rawText),
        now,
      });
      policyError = verdict.policyError ?? null;
    } catch (e) {
      policyError = { code: 'PIPELINE_ERROR', message: (e as Error).message };
      verdict = {
        verdict: this.o.config.failure.onPolicyErrorNonSink,
        matchedRules: [],
        reason: `Decision pipeline failed (${(e as Error).message}); applied the configured failure stance.`,
        policySha256: '0'.repeat(64),
      };
    }
    let policyVerdict = verdict.verdict;
    let reason = verdict.reason;
    let matchedRules = verdict.matchedRules;
    if (policyVerdict === 'ask' && !call.canAsk) {
      // Nobody would see the question: the call is blocked, and the ledger says why.
      policyVerdict = 'block';
      matchedRules = [...matchedRules, { ruleId: NO_PERSON_RULE, action: 'block' }];
      reason = `${reason} (This needs a person's approval, and the agent runs with permission prompts turned off.)`;
    }
    const effective = mode === 'observe' ? 'allow' : policyVerdict;
    const decision: Decision = {
      verdict: policyVerdict,
      effective,
      mode,
      matchedRules,
      reason,
      policySha256: verdict.policySha256,
      policyError,
    };
    const derived = this.callId(call);
    const event: ToolCallEvent = {
      schemaVersion: EVENT_SCHEMA_VERSION,
      // The same call key twice (one command run twice in one Cursor generation) gets a new id.
      id: this.o.hasEvent(derived) ? randomUUID() : derived,
      ts: now.toISOString(),
      sessionId,
      type: 'tool.call',
      client: { name: SERVER_NAMES[call.client], version: call.clientVersion ?? 'unknown' },
      server,
      tool: call.tool,
      requestId: call.callKey,
      rawSha256: sha256(rawText),
      arguments: call.args,
      redaction: { ruleVersion: 0, applied: [] },
      provenance: verdict.provenance ?? null,
      decision,
    };
    let recorded = true;
    try {
      await this.o.sink.write(event);
    } catch (e) {
      recorded = false;
      if (mode === 'enforce') {
        verdict.reservation?.settle(false);
        return hookAnswer(
          call.client,
          'pre',
          'block',
          `the call could not be recorded (${(e as Error).message}), so it was not run.`,
        );
      }
    }
    // The hook process ends here, so a reserved amount is kept now: counted unless blocked.
    verdict.reservation?.settle(effective !== 'block', { sessionId, callEventId: event.id });
    if (!recorded) {
      return {
        ...hookAnswer(call.client, 'pre', effective, reason),
        stderr: 'SudoWall could not record this call (watching only, so it was not stopped).\n',
      };
    }
    return hookAnswer(call.client, 'pre', effective, reason);
  }

  private async post(
    call: HookCall,
    sessionId: string,
    server: ServerRef,
    rawText: string,
  ): Promise<HookAnswer> {
    const now = this.now();
    let callEvent: ToolCallEvent;
    const callId = this.callId(call);
    const checked = this.o.hasEvent(callId);
    const callShape: Omit<ToolCallEvent, 'decision'> = {
      schemaVersion: EVENT_SCHEMA_VERSION,
      id: callId,
      ts: now.toISOString(),
      sessionId,
      type: 'tool.call',
      client: { name: SERVER_NAMES[call.client], version: call.clientVersion ?? 'unknown' },
      server,
      tool: call.tool,
      requestId: call.callKey,
      rawSha256: sha256(rawText),
      arguments: call.args,
      redaction: { ruleVersion: 0, applied: [] },
      provenance: null,
    };
    if (checked) {
      callEvent = {
        ...callShape,
        decision: {
          verdict: 'allow',
          effective: 'allow',
          mode: this.o.config.mode,
          matchedRules: [],
          reason: '',
          policySha256: '0'.repeat(64),
          policyError: null,
        },
      };
    } else {
      // Read-only tools are not checked before they run (it would only add latency); their call
      // is recorded with the result, so the ledger and incident view still show where content
      // came from.
      callEvent = {
        ...callShape,
        decision: {
          verdict: 'allow',
          effective: 'allow',
          mode: this.o.config.mode,
          matchedRules: [],
          reason: 'Not checked before it ran (a read-only tool); recorded with its result.',
          policySha256: '0'.repeat(64),
          policyError: null,
        },
      };
      await this.o.sink.write(callEvent);
    }
    const result: ToolResultEvent = {
      schemaVersion: EVENT_SCHEMA_VERSION,
      id: randomUUID(),
      ts: now.toISOString(),
      sessionId,
      type: 'tool.result',
      callEventId: callId,
      server,
      tool: call.tool,
      outcome: 'ok',
      rawSha256: sha256(rawText),
      error: null,
      result: call.result ?? null,
      redaction: { ruleVersion: 0, applied: [] },
      truncated: false,
      resultSha256: null,
      source: null,
      durationMs: call.durationMs ?? 0,
    };
    // Indexed before anything else can fail: a later call must be checked against this content.
    result.source = this.o.pipeline.onToolResult?.(result) ?? null;
    this.o.pipeline.onExecuted?.(callEvent);
    await this.o.sink.write(result);
    return hookAnswer(call.client, 'post', 'allow', '');
  }
}
