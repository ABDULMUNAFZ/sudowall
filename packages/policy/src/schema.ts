import { NearKindSchema, ValueKindSchema } from '@sudowall/core';
import { z } from 'zod';

/** Kinds a policy can name for sink arguments and lists (those provenance normalises today). */
export const PolicyKindSchema = z.enum(['evm-address', 'email', 'url', 'amount']);
export type PolicyKind = z.infer<typeof PolicyKindSchema>;

const IdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'ids are lowercase a-z, 0-9 and -');
const GlobSchema = z.string().min(1);
const PointerSchema = z
  .string()
  .regex(/^(\/([^~/]|~[01])*)*$/, 'expected an RFC 6901 JSON Pointer such as /to');
export const DecimalSchema = z
  .string()
  .regex(/^\d{1,40}(\.\d{1,40})?$/, 'expected a decimal string such as "0.01"');

const ArgSchema = z.strictObject({
  path: PointerSchema,
  /**
   * More places the same argument can be given, read as further values of it: an email sink's
   * `to` with `also: [/cc, /bcc]`. Every value is checked; the call is as restrictive as its most
   * restrictive value. Not for amounts.
   */
  also: z.array(PointerSchema).min(1).max(16).optional(),
  kind: PolicyKindSchema,
  /** Amounts need a unit. Today only a fixed unit is supported (`unit: { value: ETH }`). */
  unit: z.strictObject({ value: z.string().regex(/^[A-Za-z0-9]{1,16}$/) }).optional(),
});

const SinkSchema = z.strictObject({
  id: IdSchema,
  server: GlobSchema.default('*'),
  /** One tool-name glob, or several (the sink matches a tool any of them matches). */
  tool: z.union([GlobSchema, z.array(GlobSchema).min(1).max(32)]),
  args: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), ArgSchema),
});

const LabelSchema = z.enum(['user', 'trusted-tool', 'untrusted']);

/** A value reference: a sink argument name (sink rules) or a JSON Pointer (other rules). */
const Ref = { arg: z.string().optional(), path: PointerSchema.optional() };
/**
 * The result of a comparison when the call does not have the value (`equals`, `glob`, `in_list`
 * only). Without it a missing value is a MISSING_ARGUMENT error, and a sink call fails closed.
 */
const IfMissing = { if_missing: z.boolean().optional() };

const Leaf = z.union([
  z.strictObject({
    ...Ref,
    provenance: z.strictObject({
      label: LabelSchema,
      match: z
        .array(z.enum(['exact', 'normalized']))
        .min(1)
        .default(['exact', 'normalized']),
      /** Only values of these kinds count (default: every kind, amounts included). */
      kinds: z.array(ValueKindSchema).min(1).optional(),
    }),
  }),
  z.strictObject({
    ...Ref,
    near: z.array(NearKindSchema).min(1),
    /** Only near matches whose sources are at least this untrusted (default: any source). */
    label: LabelSchema.optional(),
  }),
  /**
   * True when a string in the value carries a credential: a provider key or token (AWS, GitHub,
   * OpenAI, Anthropic, Slack, Stripe, Google), a private key block, a JWT or bearer token, or an
   * assignment such as `DB_PASSWORD=...` (see `@sudowall/core` `findSecrets`).
   */
  z.strictObject({ ...Ref, secret: z.literal(true) }),
  z.strictObject({ session_tainted: z.literal(true) }),
  z.strictObject({ ...Ref, ...IfMissing, in_list: IdSchema }),
  z.strictObject({ ...Ref, ...IfMissing, equals: z.string() }),
  z.strictObject({ ...Ref, ...IfMissing, glob: GlobSchema }),
  z.strictObject({ ...Ref, first_seen: z.literal(true) }),
  z.strictObject({ ...Ref, amount_gt: DecimalSchema }),
  /**
   * A rolling budget: true when this call's amount plus the amounts of this sink argument in
   * executed calls within `window` (such as `24h`, `30m`, `7d`) is greater than `amount`.
   */
  z.strictObject({
    ...Ref,
    total_gt: z.strictObject({
      amount: DecimalSchema,
      window: z.string().regex(/^[1-9]\d{0,5}[mhd]$/, 'expected a window such as 30m, 24h or 7d'),
    }),
  }),
  /**
   * True only when the value is code that is provably a read: an `async function run(client)`
   * whose every call is `client.<resource>.list(query?)` or `.retrieve(id)` on these resources,
   * with literal arguments (see `sdk-read-only.ts`). Anything else, including code that does not
   * parse, is false. Use it to relax ask to allow, never the other way round.
   */
  z.strictObject({
    ...Ref,
    sdk_read_only: z.strictObject({
      resources: z.array(z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/)).min(1),
    }),
  }),
]);

export type Condition =
  z.infer<typeof Leaf> | { all: Condition[] } | { any: Condition[] } | { not: Condition };

export const ConditionSchema: z.ZodType<Condition> = z.lazy(() =>
  z.union([
    z.strictObject({ all: z.array(ConditionSchema).min(1) }),
    z.strictObject({ any: z.array(ConditionSchema).min(1) }),
    z.strictObject({ not: ConditionSchema }),
    Leaf,
  ]),
);

const RuleSchema = z.strictObject({
  id: IdSchema,
  description: z.string().optional(),
  match: z.union([
    z.strictObject({ sink: IdSchema }),
    z.strictObject({
      server: GlobSchema.default('*'),
      tool: GlobSchema.default('*'),
      /** Tool-name globs this rule does not select, even if `tool` matches. */
      exclude: z.array(GlobSchema).min(1).optional(),
    }),
  ]),
  when: ConditionSchema.optional(),
  action: z.enum(['allow', 'ask', 'block']),
  reason: z.string().min(1),
});

export const PolicySchema = z.strictObject({
  // `tortoise-gate/policy@1` is the same format under the product's former name.
  schema: z.enum(['sudowall/policy@1', 'tortoise-gate/policy@1']),
  name: z.string().min(1).max(100),
  version: z.int().positive(),
  defaults: z
    .strictObject({
      sink: z.enum(['allow', 'ask', 'block']).default('ask'),
      other: z.enum(['allow', 'ask', 'block']).default('allow'),
    })
    .prefault({}),
  lists: z
    .record(IdSchema, z.strictObject({ kind: PolicyKindSchema, values: z.array(z.string()) }))
    .default({}),
  sinks: z.array(SinkSchema).default([]),
  rules: z.array(RuleSchema).default([]),
});
export type PolicyDoc = z.infer<typeof PolicySchema>;
export type Rule = PolicyDoc['rules'][number];
export type Sink = PolicyDoc['sinks'][number];
