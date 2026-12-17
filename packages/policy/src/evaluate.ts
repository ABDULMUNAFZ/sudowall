import {
  globMatch,
  hasSecret,
  mostRestrictive,
  type ArgumentMatch,
  type DecisionAction,
  type JsonObject,
  type JsonValue,
  type ProvenanceReport,
  type TrustLabel,
} from '@sudowall/core';
import type { AmountHint } from '@sudowall/provenance';
import { AmountError, addAmounts, amountGreater, parseAmount } from './decimal.js';
import { checkSdkReadOnly } from './sdk-read-only.js';
import { normalizeKind, type CompiledPolicy } from './load.js';
import type { Condition, PolicyKind, Rule, Sink } from './schema.js';

export interface CallInput {
  serverId: string;
  /** The upstream's own tool name. */
  tool: string;
  arguments: JsonObject;
}

/** Persistent policy state, read-only during evaluation. */
export interface PolicyStateView {
  /** True if `value` was already in an executed call for this sink argument. */
  hasExecuted(policy: string, sinkId: string, arg: string, value: string): boolean;
  /** Amounts of this sink argument in executed calls at or after `since` (`total_gt`). */
  amountsSince(policy: string, sinkId: string, arg: string, since: Date): string[];
}

/** Names a provenance source for explanations (never its content). */
export type SourceDescriber = (sourceId: string) => string | undefined;

export interface EvalOptions {
  report: ProvenanceReport;
  state: PolicyStateView;
  describe?: SourceDescriber;
  /** Config `failure.onPolicyErrorNonSink`. Sink calls always block on error. */
  onErrorNonSink?: 'allow' | 'block';
  /** The call's time, for `total_gt` windows. Default: now. */
  now?: Date;
}

export interface Evaluation {
  verdict: DecisionAction;
  matchedRules: { ruleId: string; action: DecisionAction }[];
  reason: string;
  policyError: { code: string; message: string } | null;
  /** Ids of sinks the call touches. */
  sinks: string[];
}

class EvalError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const TRUST_RANK: Record<TrustLabel, number> = { user: 0, 'trusted-tool': 1, untrusted: 2 };

function pointerGet(v: JsonValue, pointer: string): JsonValue | undefined {
  if (pointer === '') return v;
  let cur: JsonValue | undefined = v;
  for (const raw of pointer.slice(1).split('/')) {
    const k = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(cur)) cur = /^\d+$/.test(k) ? cur[Number(k)] : undefined;
    else if (cur !== null && typeof cur === 'object' && !JSON.isRawJSON(cur)) {
      cur = Object.hasOwn(cur, k) ? cur[k] : undefined;
    } else return undefined;
  }
  return cur;
}

/** The tool-name globs of a sink (one, or a list). */
export function sinkToolGlobs(s: Sink): string[] {
  return typeof s.tool === 'string' ? [s.tool] : s.tool;
}

export function sinksFor(policy: CompiledPolicy, call: CallInput): Sink[] {
  return policy.doc.sinks.filter(
    (s) =>
      globMatch(s.server, call.serverId) && sinkToolGlobs(s).some((g) => globMatch(g, call.tool)),
  );
}

/**
 * Splits a recipient string into addresses: `A <a@x>, b@y; "Doe, Jo" <c@z>` gives `a@x`, `b@y`,
 * `c@z`. Commas and semicolons inside quotes or angle brackets do not split; `mailto:` is dropped.
 */
export function splitRecipients(s: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let quoted = false;
  let angle = 0;
  for (const ch of s) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === '<') angle += 1;
    else if (!quoted && ch === '>') angle = Math.max(0, angle - 1);
    if (!quoted && angle === 0 && (ch === ',' || ch === ';')) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  parts.push(cur);
  return parts
    .map((p) => {
      const t = p.trim();
      const bracket = /<([^<>]*)>\s*$/.exec(t);
      return (bracket?.[1] ?? t).trim().replace(/^mailto:/i, '');
    })
    .filter((a) => a !== '');
}

/** One value of a sink argument, with where it was found (a JSON Pointer into the arguments). */
interface Slot {
  path: string;
  value: JsonValue;
}

/** Object fields that hold the address in a recipient object (`{ name, email }`). */
const ADDRESS_FIELDS = ['email', 'address', 'emailAddress', 'email_address'] as const;
/** Most per-value evaluations one call may need; more fails closed (TOO_MANY_VALUES). */
const MAX_VARIANTS = 512;

/**
 * Every value of a non-amount sink argument: its `path` and `also` places, each a value, an
 * array of values, or (email) a comma-separated recipient string; recipient objects give their
 * `email` field. Undefined when none of the places holds a value.
 */
function slotsOf(a: Sink['args'][string], args: JsonObject): Slot[] | undefined {
  const out: Slot[] = [];
  const one = (path: string, x: JsonValue): void => {
    if (typeof x === 'string' && a.kind === 'email') {
      for (const r of splitRecipients(x)) out.push({ path, value: r });
      return;
    }
    if (x !== null && typeof x === 'object' && !Array.isArray(x) && !JSON.isRawJSON(x)) {
      const f = ADDRESS_FIELDS.find((k) => Object.hasOwn(x, k) && typeof x[k] === 'string');
      if (f !== undefined) {
        one(`${path}/${f}`, x[f] as string);
        return;
      }
    }
    out.push({ path, value: x });
  };
  for (const p of [a.path, ...(a.also ?? [])]) {
    const v = pointerGet(args, p);
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      v.forEach((x, i) => {
        one(`${p}/${i}`, x);
      });
    } else one(p, v);
  }
  return out.length === 0 ? undefined : out;
}

/** Amount arguments of the sinks this call touches, for provenance matching. */
export function amountHints(policy: CompiledPolicy, call: CallInput): AmountHint[] {
  return sinksFor(policy, call).flatMap((s) =>
    Object.values(s.args).flatMap((a) =>
      a.kind === 'amount' && a.unit !== undefined ? [{ path: a.path, unit: a.unit.value }] : [],
    ),
  );
}

interface Evidence {
  /** The sink argument's name, or empty for a JSON Pointer reference. */
  arg: string;
  /** The sink argument's main place (`/to`): a value found elsewhere (`/bcc`) is named. */
  primary: string;
  match: ArgumentMatch;
}

interface RuleCtx {
  policy: CompiledPolicy;
  call: CallInput;
  sink: Sink | undefined;
  opts: EvalOptions;
  evidence: Evidence[];
  /** The value of each multi-valued sink argument this evaluation looks at, by `sink\0arg`. */
  chosen: ReadonlyMap<string, Slot>;
}

interface Resolved {
  name: string;
  path: string;
  kind: PolicyKind | undefined;
  /** True for a non-amount sink argument, whose value comes from `slot`. */
  multi: boolean;
  slot: Slot | undefined;
}

function resolve(
  c: { arg?: string | undefined; path?: string | undefined },
  ctx: RuleCtx,
): Resolved {
  if (ctx.sink !== undefined && c.arg !== undefined) {
    const a = ctx.sink.args[c.arg];
    if (a === undefined) throw new EvalError('UNKNOWN_ARGUMENT', `sink has no argument "${c.arg}"`);
    const multi = a.kind !== 'amount';
    return {
      name: c.arg,
      path: a.path,
      kind: a.kind,
      multi,
      slot: multi ? ctx.chosen.get(`${ctx.sink.id}\0${c.arg}`) : undefined,
    };
  }
  if (c.path !== undefined) {
    return { name: '', path: c.path, kind: undefined, multi: false, slot: undefined };
  }
  throw new EvalError('NO_VALUE_REFERENCE', 'condition names no argument');
}

const refName = (ref: Resolved) => (ref.name === '' ? ref.path || '(the whole call)' : ref.name);

function isMissing(ref: Resolved, ctx: RuleCtx): boolean {
  return ref.multi
    ? ref.slot === undefined
    : pointerGet(ctx.call.arguments, ref.path) === undefined;
}

function valueAt(ref: Resolved, ctx: RuleCtx): JsonValue {
  if (isMissing(ref, ctx)) {
    throw new EvalError('MISSING_ARGUMENT', `argument "${refName(ref)}" is missing`);
  }
  return ref.slot?.value ?? (pointerGet(ctx.call.arguments, ref.path) as JsonValue);
}

function normalized(kind: PolicyKind | undefined, v: JsonValue, name: string): string {
  if (typeof v !== 'string') {
    throw new EvalError('INVALID_ARGUMENT', `argument "${name}" is not a string`);
  }
  if (kind === undefined || kind === 'amount') return v;
  const n = normalizeKind(kind, v);
  if (n === undefined)
    throw new EvalError('INVALID_ARGUMENT', `argument "${name}" is not a valid ${kind}`);
  return n;
}

/** Provenance matches at or under a value's place (a sink argument's chosen value, or a path). */
function matchesFor(report: ProvenanceReport, ref: Resolved): ArgumentMatch[] {
  const at = (p: string) => (m: ArgumentMatch) => m.argPath === p || m.argPath.startsWith(`${p}/`);
  if (ref.multi) return ref.slot === undefined ? [] : report.matches.filter(at(ref.slot.path));
  return report.matches.filter(at(ref.path));
}

function evalCond(c: Condition, ctx: RuleCtx, positive: boolean): boolean {
  if ('all' in c) return c.all.map((x) => evalCond(x, ctx, positive)).every(Boolean);
  if ('any' in c) return c.any.map((x) => evalCond(x, ctx, positive)).some(Boolean);
  if ('not' in c) return !evalCond(c.not, ctx, !positive);
  if ('session_tainted' in c) return ctx.opts.report.sessionTainted;
  const ref = resolve(c, ctx);
  if ('provenance' in c) {
    const kinds = c.provenance.kinds;
    const hits = matchesFor(ctx.opts.report, ref).filter(
      (m) =>
        m.matchType !== 'near' &&
        c.provenance.match.includes(m.matchType) &&
        TRUST_RANK[m.sourceLabel] >= TRUST_RANK[c.provenance.label] &&
        (kinds === undefined || kinds.includes(m.valueKind)),
    );
    if (positive)
      ctx.evidence.push(...hits.map((match) => ({ arg: ref.name, primary: ref.path, match })));
    return hits.length > 0;
  }
  if ('near' in c) {
    const label = c.label;
    const hits = matchesFor(ctx.opts.report, ref).filter(
      (m) =>
        m.matchType === 'near' &&
        c.near.includes(m.nearKind) &&
        (label === undefined || TRUST_RANK[m.sourceLabel] >= TRUST_RANK[label]),
    );
    if (positive)
      ctx.evidence.push(...hits.map((match) => ({ arg: ref.name, primary: ref.path, match })));
    return hits.length > 0;
  }
  if ('if_missing' in c && c.if_missing !== undefined && isMissing(ref, ctx)) {
    return c.if_missing;
  }
  if ('secret' in c) return !isMissing(ref, ctx) && hasSecret(valueAt(ref, ctx));
  const value = valueAt(ref, ctx);
  const name = refName(ref);
  if ('in_list' in c) {
    const list = ctx.policy.lists.get(c.in_list);
    const kind = ctx.policy.doc.lists[c.in_list]?.kind;
    if (list === undefined || kind === undefined) {
      throw new EvalError('UNKNOWN_LIST', `unknown list "${c.in_list}"`);
    }
    return list.has(normalized(kind, value, name));
  }
  if ('equals' in c) {
    const lit = ref.kind === undefined ? c.equals : (normalizeKind(ref.kind, c.equals) ?? c.equals);
    return normalized(ref.kind, value, name) === lit;
  }
  if ('glob' in c) return globMatch(c.glob, normalized(ref.kind, value, name));
  if ('sdk_read_only' in c) {
    if (typeof value !== 'string') {
      throw new EvalError('INVALID_ARGUMENT', `argument "${name}" is not a string`);
    }
    return checkSdkReadOnly(value, c.sdk_read_only).ok;
  }
  if ('total_gt' in c) {
    if (ctx.sink === undefined) throw new EvalError('NO_SINK', 'total_gt needs a sink rule');
    const m = /^(\d+)([mhd])$/.exec(c.total_gt.window);
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[m?.[2] as 'm' | 'h' | 'd'];
    const now = ctx.opts.now ?? new Date();
    const since = new Date(now.getTime() - Number(m?.[1]) * unit);
    const spent = ctx.opts.state.amountsSince(ctx.policy.doc.name, ctx.sink.id, name, since);
    try {
      return amountGreater(addAmounts([...spent, value]), c.total_gt.amount);
    } catch (e) {
      if (e instanceof AmountError) {
        throw new EvalError('INVALID_AMOUNT', `argument "${name}": ${e.message}`);
      }
      throw e;
    }
  }
  if ('first_seen' in c) {
    if (ctx.sink === undefined) throw new EvalError('NO_SINK', 'first_seen needs a sink rule');
    const v = normalized(ref.kind, value, name);
    return !ctx.opts.state.hasExecuted(ctx.policy.doc.name, ctx.sink.id, name, v);
  }
  // amount_gt
  try {
    return amountGreater(value, c.amount_gt);
  } catch (e) {
    if (e instanceof AmountError) {
      throw new EvalError('INVALID_AMOUNT', `argument "${name}": ${e.message}`);
    }
    throw e;
  }
}

function firstArg(c: Condition | undefined): string {
  if (c === undefined) return '';
  if ('all' in c) return c.all.map(firstArg).find((x) => x !== '') ?? '';
  if ('any' in c) return c.any.map(firstArg).find((x) => x !== '') ?? '';
  if ('not' in c) return firstArg(c.not);
  return 'arg' in c && typeof c.arg === 'string' ? c.arg : '';
}

function describeMatch(m: ArgumentMatch): string {
  return m.matchType === 'near' ? `near match: ${m.nearKind}` : m.matchType;
}

const LABEL_TEXT: Record<TrustLabel, string> = {
  user: 'a value',
  'trusted-tool': 'trusted-tool content',
  untrusted: 'untrusted content',
};

function evidenceText(ev: Evidence[], describe: SourceDescriber | undefined): string {
  // Matches of one argument and match class (several values, or list and content hits) read as
  // one sentence naming all their sources, labelled with the least trusted of them. A sink
  // argument is named by its name, and by where the value was when that is another place
  // (`to` given in `/bcc`); a path reference is named by the matched value's place.
  const groups = new Map<
    string,
    { label: string; where: string; match: ArgumentMatch; names: Set<string> }
  >();
  for (const { arg, primary, match } of ev) {
    const label = arg === '' ? match.argPath || '(the whole call)' : arg;
    const elsewhere =
      arg !== '' && match.argPath !== primary && !match.argPath.startsWith(`${primary}/`);
    const where = elsewhere ? ` (in \`${match.argPath}\`)` : '';
    const key = `${label}${where}\0${describeMatch(match)}`;
    const g = groups.get(key) ?? { label, where, match, names: new Set<string>() };
    if (TRUST_RANK[match.sourceLabel] > TRUST_RANK[g.match.sourceLabel]) g.match = match;
    for (const e of match.evidence) g.names.add(describe?.(e.sourceId) ?? 'a recorded source');
    groups.set(key, g);
  }
  const parts: string[] = [];
  for (const { label, where, match, names: set } of groups.values()) {
    const names = [...set];
    const from =
      names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '');
    const what = LABEL_TEXT[match.sourceLabel];
    parts.push(
      match.matchType === 'near'
        ? `Argument \`${label}\`${where} resembles ${what} from ${from} but differs (${describeMatch(match)}).`
        : `Argument \`${label}\`${where} matched ${what} from ${from} (${describeMatch(match)}).`,
    );
  }
  return parts.join(' ');
}

/**
 * The combinations of values to evaluate: one map per combination, choosing one value of each
 * multi-valued sink argument the call touches. A call with one value per argument has one.
 */
function variantsFor(sinks: Sink[], call: CallInput): Map<string, Slot>[] {
  let variants: Map<string, Slot>[] = [new Map<string, Slot>()];
  for (const s of sinks) {
    for (const [name, a] of Object.entries(s.args)) {
      if (a.kind === 'amount') continue;
      const slots = slotsOf(a, call.arguments);
      if (slots === undefined) continue;
      if (variants.length * slots.length > MAX_VARIANTS) {
        throw new EvalError(
          'TOO_MANY_VALUES',
          `the call has more than ${String(MAX_VARIANTS)} values to check in sink "${s.id}"`,
        );
      }
      variants = variants.flatMap((v) => slots.map((sl) => new Map(v).set(`${s.id}\0${name}`, sl)));
    }
  }
  return variants;
}

function evaluateVariant(
  policy: CompiledPolicy,
  call: CallInput,
  opts: EvalOptions,
  sinks: Sink[],
  chosen: ReadonlyMap<string, Slot>,
): Evaluation {
  const touchesSink = sinks.length > 0;
  const matched: { rule: Rule; sink: Sink | undefined; evidence: Evidence[] }[] = [];
  let error: EvalError | undefined;
  for (const rule of policy.doc.rules) {
    const candidates: (Sink | undefined)[] =
      'sink' in rule.match
        ? sinks.filter((s) => 'sink' in rule.match && s.id === rule.match.sink)
        : globMatch(rule.match.server, call.serverId) &&
            globMatch(rule.match.tool, call.tool) &&
            !(rule.match.exclude ?? []).some((g) => globMatch(g, call.tool))
          ? [undefined]
          : [];
    for (const sink of candidates) {
      const ctx: RuleCtx = { policy, call, sink, opts, evidence: [], chosen };
      try {
        if (rule.when === undefined || evalCond(rule.when, ctx, true)) {
          matched.push({ rule, sink, evidence: ctx.evidence });
        }
      } catch (e) {
        if (!(e instanceof EvalError)) throw e;
        error ??= new EvalError(e.code, `rule "${rule.id}": ${e.message}`);
      }
    }
  }
  return outcome(policy, opts, sinks, touchesSink, matched, error);
}

function outcome(
  policy: CompiledPolicy,
  opts: EvalOptions,
  sinks: Sink[],
  touchesSink: boolean,
  matched: { rule: Rule; sink: Sink | undefined; evidence: Evidence[] }[],
  error: EvalError | undefined,
): Evaluation {
  const matchedRules = matched.map((m) => ({ ruleId: m.rule.id, action: m.rule.action }));
  const sinkIds = sinks.map((s) => s.id);
  if (error !== undefined) {
    const verdict = touchesSink ? 'block' : (opts.onErrorNonSink ?? 'block');
    return {
      verdict,
      matchedRules,
      reason: touchesSink
        ? `Policy could not be evaluated (${error.code}: ${error.message}); sink calls fail closed.`
        : `Policy could not be evaluated (${error.code}: ${error.message}); applied the configured stance (${verdict}).`,
      policyError: { code: error.code, message: error.message },
      sinks: sinkIds,
    };
  }
  if (matched.length === 0) {
    const verdict = touchesSink ? policy.doc.defaults.sink : policy.doc.defaults.other;
    return {
      verdict,
      matchedRules: [],
      reason: `No rule matched; default for ${touchesSink ? 'sink' : 'other'} calls is ${verdict}.`,
      policyError: null,
      sinks: sinkIds,
    };
  }
  const verdict = mostRestrictive(matched.map((m) => m.rule.action));
  const text = (m: (typeof matched)[number]) => {
    const reason = m.rule.reason
      .replace(/\{rule\}/g, m.rule.id)
      .replace(/\{sink\}/g, m.sink?.id ?? '')
      .replace(/\{arg\}/g, firstArg(m.rule.when));
    const ev = evidenceText(m.evidence, opts.describe);
    return ev === '' ? reason : `${reason} ${ev}`;
  };
  const ordered = [
    ...matched.filter((m) => m.rule.action === verdict),
    ...matched.filter((m) => m.rule.action !== verdict),
  ];
  const first = ordered[0];
  const reason =
    matched.length === 1 && first !== undefined
      ? text(first)
      : ordered.map((m) => `${m.rule.id}: ${text(m)}`).join(' ');
  return { verdict, matchedRules, reason, policyError: null, sinks: sinkIds };
}

/**
 * Evaluates a policy for one call. Pure: the result depends only on the policy, the call, the
 * provenance report and the policy state. Every rule is evaluated; the most restrictive matching
 * action wins. An error in any rule makes a sink call block (fail closed).
 *
 * A sink argument with several values (`to`, `cc` and `bcc`; a list of recipients) is checked
 * one value at a time: the call gets the most restrictive verdict any of its values would get
 * alone, so one internal recipient never carries an outside one through.
 */
export function evaluatePolicy(
  policy: CompiledPolicy,
  call: CallInput,
  opts: EvalOptions,
): Evaluation {
  const sinks = sinksFor(policy, call);
  let variants: Map<string, Slot>[];
  try {
    variants = variantsFor(sinks, call);
  } catch (e) {
    if (!(e instanceof EvalError)) throw e;
    return outcome(policy, opts, sinks, sinks.length > 0, [], e);
  }
  const results = variants.map((chosen) => ({
    chosen,
    ev: evaluateVariant(policy, call, opts, sinks, chosen),
  }));
  const only = results[0];
  if (results.length === 1 && only !== undefined) return only.ev;
  const failed = results.find((r) => r.ev.policyError !== null);
  if (failed !== undefined) return failed.ev;
  const verdict = mostRestrictive(results.map((r) => r.ev.verdict));
  const seen = new Set<string>();
  const matchedRules = results
    .flatMap((r) => r.ev.matchedRules)
    .filter((m) => {
      const k = `${m.ruleId}\0${m.action}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  const reasons = new Map<string, string[]>();
  for (const r of results.filter((x) => x.ev.verdict === verdict)) {
    const where = [...r.chosen.values()].map((sl) => `\`${sl.path}\``).join(', ');
    const list = reasons.get(r.ev.reason) ?? [];
    if (!list.includes(where)) list.push(where);
    reasons.set(r.ev.reason, list);
  }
  const reason = [...reasons.entries()]
    .map(([text, wheres]) => `For the value in ${wheres.join(' and ')}: ${text}`)
    .join(' ');
  return {
    verdict,
    matchedRules,
    reason,
    policyError: null,
    sinks: only?.ev.sinks ?? [],
  };
}

/**
 * The normalised non-amount sink argument values of a call, as `first_seen` state keys. Called
 * after the call executed; values that are missing or do not parse are skipped.
 */
/**
 * The amount sink argument values of a call, for `total_gt` budgets. Called after the call
 * executed. A value that is not a plain decimal is left out: such a call was blocked by any rule
 * that reads it, so it never executes under a budget.
 */
export function executedAmounts(
  policy: CompiledPolicy,
  call: CallInput,
): { sinkId: string; arg: string; amount: string }[] {
  return sinksFor(policy, call).flatMap((s) =>
    Object.entries(s.args).flatMap(([arg, a]) => {
      if (a.kind !== 'amount') return [];
      try {
        const v = pointerGet(call.arguments, a.path);
        parseAmount(v);
        return [{ sinkId: s.id, arg, amount: addAmounts([v]) }];
      } catch {
        return [];
      }
    }),
  );
}

export function executedValues(
  policy: CompiledPolicy,
  call: CallInput,
): { sinkId: string; arg: string; value: string }[] {
  return sinksFor(policy, call).flatMap((s) =>
    Object.entries(s.args).flatMap(([arg, a]) => {
      if (a.kind === 'amount') return [];
      return (slotsOf(a, call.arguments) ?? []).flatMap(({ value: v }) => {
        const value = typeof v === 'string' ? normalizeKind(a.kind, v) : undefined;
        return value === undefined ? [] : [{ sinkId: s.id, arg, value }];
      });
    }),
  );
}
