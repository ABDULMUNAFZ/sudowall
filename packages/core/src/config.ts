import { z } from 'zod';
import { ModeSchema } from './decision.js';
import { CONFIG_SCHEMA_VERSION, JsonPointerSchema, ServerIdSchema } from './primitives.js';

/**
 * A config value: either a literal or a reference to an environment variable.
 * Secrets must use `{ fromEnv }` so config files never contain them.
 */
export const EnvValueSchema = z.union([
  z.string(),
  z.strictObject({ fromEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/) }),
]);
export type EnvValue = z.infer<typeof EnvValueSchema>;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

/** https anywhere; plain http only to loopback, so credentials never cross the network in clear. */
const UpstreamUrlSchema = z.url().refine(
  (raw) => {
    const u = new URL(raw);
    return u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname));
  },
  { message: 'upstream URL must be https, or http to 127.0.0.1 / localhost / [::1]' },
);

/**
 * Environment variables a stdio upstream inherits from the gateway by default. Anything else
 * must be listed in `inheritEnv` or set in `env`, so secrets in the gateway's environment are
 * not handed to every upstream.
 */
export const DEFAULT_INHERITED_ENV = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TERM',
  // Windows equivalents needed for processes to start.
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'TEMP',
  'TMP',
] as const;

const EnvNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

export const StdioUpstreamSchema = z.strictObject({
  id: ServerIdSchema,
  transport: z.literal('stdio'),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(EnvNameSchema, EnvValueSchema).default({}),
  /** Gateway environment variables passed through. `"*"` passes everything (used by `wrap`). */
  inheritEnv: z.union([z.literal('*'), z.array(EnvNameSchema)]).default([...DEFAULT_INHERITED_ENV]),
  cwd: z.string().min(1).optional(),
});

export const HttpUpstreamSchema = z.strictObject({
  id: ServerIdSchema,
  transport: z.literal('streamable-http'),
  url: UpstreamUrlSchema,
  headers: z.record(z.string(), EnvValueSchema).default({}),
});

export const UpstreamSchema = z.discriminatedUnion('transport', [
  StdioUpstreamSchema,
  HttpUpstreamSchema,
]);
export type Upstream = z.infer<typeof UpstreamSchema>;

/** True for the hosts plain http may be used with (credentials never leave the machine). */
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname);
}

/**
 * A webhook told about each new approval, for a phone (an ntfy topic) or a chat bot. It gets the
 * server and tool names and the deadline, never the call's arguments.
 */
export const ApprovalWebhookSchema = z.strictObject({
  url: z.url().refine(
    (raw) => {
      const u = URL.parse(raw);
      return (
        u !== null &&
        (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname))) &&
        u.username === '' &&
        u.password === '' &&
        u.hash === ''
      );
    },
    {
      message:
        'approval webhook URL must be https (or http to 127.0.0.1 / localhost / [::1]), without credentials or a fragment',
    },
  ),
  /** `json`: a JSON object with a `text` field; `ntfy`: the text as the body, ntfy's headers. */
  format: z.enum(['json', 'ntfy']).default('json'),
  /** Environment variable whose value is sent as the `Authorization` header (e.g. `Bearer tk_…`). */
  authToken: z.strictObject({ fromEnv: EnvNameSchema }).optional(),
  timeoutMs: z.int().min(100).max(30_000).default(5_000),
});

/**
 * Optional export of a sanitized copy of each recorded event to a Cribl HTTP/S (Bulk API)
 * Source (`docs/integrations/cribl.md`, ADR 0027). Off unless `enabled` is true. The token is
 * only ever read from an environment variable, so config files never hold it.
 */
export const CriblExportSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    /** The Source's bulk endpoint, e.g. `https://default.main.<org>.cribl.cloud:20000/cribl/_bulk`. */
    url: z
      .url()
      .refine(
        (raw) => {
          const u = URL.parse(raw);
          return (
            u !== null &&
            (u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname)))
          );
        },
        { message: 'Cribl URL must be https, or http to 127.0.0.1 / localhost / [::1]' },
      )
      .refine(
        (raw) => {
          const u = URL.parse(raw);
          return (
            u !== null && u.username === '' && u.password === '' && u.search === '' && u.hash === ''
          );
        },
        { message: 'Cribl URL must not contain credentials, a query string or a fragment' },
      )
      .optional(),
    /** Environment variable holding the Source's auth token, sent as `Authorization: <token>`. */
    authToken: z.strictObject({ fromEnv: EnvNameSchema }).optional(),
    /** Label added to every exported record; when unset, records carry no `environment` field. */
    environment: z.enum(['development', 'test', 'production']).optional(),
    batchSize: z.int().min(1).max(1000).default(25),
    flushIntervalMs: z.int().min(100).max(60_000).default(2_000),
    requestTimeoutMs: z.int().min(100).max(60_000).default(5_000),
    /** Retries after the first attempt, for timeouts, connection errors, 408, 429 and 5xx. */
    maxRetries: z.int().min(0).max(10).default(3),
    /** Records waiting to be sent; when full, the newest record is dropped and counted. */
    maxQueueSize: z.int().min(1).max(100_000).default(1_000),
    /** Longest the gateway waits on shutdown to send what is queued. */
    shutdownTimeoutMs: z.int().min(0).max(30_000).default(3_000),
  })
  .superRefine((c, ctx) => {
    if (!c.enabled) return;
    if (c.url === undefined) {
      ctx.addIssue({ code: 'custom', path: ['url'], message: 'url is required when enabled' });
      return;
    }
    const host = URL.parse(c.url)?.hostname;
    if (c.authToken === undefined && host !== undefined && !isLoopbackHost(host)) {
      ctx.addIssue({
        code: 'custom',
        path: ['authToken'],
        message: 'authToken ({ "fromEnv": "<VARIABLE>" }) is required for a non-local Cribl URL',
      });
    }
    if (c.batchSize > c.maxQueueSize) {
      ctx.addIssue({
        code: 'custom',
        path: ['batchSize'],
        message: 'batchSize must not exceed maxQueueSize',
      });
    }
  });
export type CriblExportConfig = z.infer<typeof CriblExportSchema>;

/** Glob over names: `*` matches any run of characters; everything else is literal. */
const GlobSchema = z.string().min(1);

export const ToolSelectorSchema = z.strictObject({
  server: GlobSchema.default('*'),
  tool: GlobSchema,
});

export const RedactionRuleSchema = z.strictObject({
  server: GlobSchema.default('*'),
  tool: GlobSchema.default('*'),
  /** Applies to the tool-call arguments, the tool result, or both. */
  target: z.enum(['arguments', 'result', 'both']).default('both'),
  path: JsonPointerSchema,
  method: z.enum(['removed', 'hmac-sha256']),
});

/** Ledger: the default event store (`docs/ledger-spec.md`). */
export const LedgerConfigSchema = z
  .strictObject({
    /** SQLite database shared by every gateway process of this user. Default `<stateDir>/ledger.db`. */
    path: z.string().min(1).optional(),
    /** Directory holding the signing key and HMAC secret (mode 0700). Default: the config dir. */
    keyDir: z.string().min(1).optional(),
    checkpoint: z
      .strictObject({
        everyEntries: z.int().min(1).max(65536).default(256),
        everySeconds: z.int().min(1).max(86400).default(60),
      })
      .prefault({}),
    /** Stored result size limit in bytes of canonical JSON; larger results are not stored. */
    maxStoredResultBytes: z.int().min(1024).default(262144),
    /**
     * `process-crash` (SQLite WAL, synchronous=NORMAL): a committed entry survives the gateway
     * being killed, but the last entries may be lost if the OS crashes or power fails.
     * `power-loss` (synchronous=FULL): every commit is fsynced; costs one fsync per entry.
     * See ADR 0014.
     */
    durability: z.enum(['process-crash', 'power-loss']).default('process-crash'),
    /** How long a writer waits for another gateway process holding the write lock. */
    busyTimeoutMs: z.int().min(0).max(60_000).default(5_000),
  })
  .prefault({});

/** Local web UI (`sudowall ui`). */
export const UiConfigSchema = z
  .strictObject({
    /** Local web UI port on 127.0.0.1; 0 picks a free port. The host is not configurable. */
    port: z.int().min(0).max(65535).default(0),
  })
  .prefault({});

export const ConfigSchema = z
  .strictObject({
    schemaVersion: z.literal(CONFIG_SCHEMA_VERSION),
    /** Observe by default: log what would happen, block nothing, until the user opts in. */
    mode: ModeSchema.default('observe'),
    upstreams: z.array(UpstreamSchema).min(1),
    /** How the gateway listens for its MCP client. */
    listen: z
      .discriminatedUnion('transport', [
        z.strictObject({ transport: z.literal('stdio') }),
        z.strictObject({
          transport: z.literal('streamable-http'),
          /** Always bound to 127.0.0.1; 0 picks a free port. */
          port: z.int().min(0).max(65535).default(0),
          path: z.string().startsWith('/').default('/mcp'),
        }),
      ])
      .default({ transport: 'stdio' }),
    namespacing: z
      .strictObject({
        /** `on-collision`: prefix only tools whose names clash; `always`: prefix every tool. */
        scheme: z.enum(['on-collision', 'always']).default('on-collision'),
        separator: z
          .string()
          .regex(/^[A-Za-z0-9_.-]{1,4}$/)
          .default('__'),
      })
      .prefault({}),
    /** Tools that are always blocked in enforce mode (recorded as would-block in observe mode). */
    deny: z.strictObject({ tools: z.array(ToolSelectorSchema).default([]) }).prefault({}),
    limits: z
      .strictObject({
        /** Largest single JSON-RPC message accepted from either side, in bytes. */
        maxMessageBytes: z
          .int()
          .min(1024)
          .max(256 * 1024 * 1024)
          .default(16 * 1024 * 1024),
        /**
         * A request with no response after this long is answered with an error. 0 disables. Time a
         * call spends waiting for a person does not count: `approvals.timeoutSeconds` bounds that,
         * and the timer starts again when the call is released to the upstream.
         */
        requestTimeoutMs: z
          .int()
          .min(0)
          .default(10 * 60 * 1000),
        /** Requests in flight on one session; more are answered with -32004. */
        maxPendingRequests: z.int().min(1).max(100_000).default(1024),
        /** Concurrent 2025-era HTTP client sessions; more `initialize` requests get HTTP 503. */
        maxSessions: z.int().min(1).max(10_000).default(64),
        /** An HTTP client session with no request and no open stream for this long is closed. */
        sessionIdleMs: z
          .int()
          .min(1000)
          .default(60 * 60 * 1000),
        /**
         * Bytes a peer may leave unread in one outgoing stream (stdio pipe, HTTP response). A peer
         * that stops reading past this is disconnected instead of growing the gateway's memory.
         */
        maxWriteBufferBytes: z
          .int()
          .min(64 * 1024)
          .default(64 * 1024 * 1024),
      })
      .prefault({}),
    upstreamLifecycle: z
      .strictObject({
        healthIntervalMs: z.int().min(1000).default(30_000),
        healthTimeoutMs: z.int().min(100).default(10_000),
        restartInitialDelayMs: z.int().min(10).default(250),
        restartMaxDelayMs: z.int().min(10).default(30_000),
        /** Consecutive failed restarts before the upstream is marked down for good. */
        restartMaxAttempts: z.int().min(0).default(8),
        /** Grace period between SIGTERM and SIGKILL on shutdown. */
        shutdownGraceMs: z.int().min(0).default(2_000),
      })
      .prefault({}),
    events: z
      .strictObject({
        jsonl: z
          .strictObject({
            path: z.string().min(1),
            rotateBytes: z
              .int()
              .min(4096)
              .default(64 * 1024 * 1024),
            keepFiles: z.int().min(1).max(1000).default(10),
          })
          .optional(),
        cribl: CriblExportSchema.optional(),
      })
      .prefault({}),
    trust: z
      .strictObject({
        /** Tools whose output is labelled `trusted-tool`. Everything else is `untrusted`. */
        trustedTools: z.array(z.strictObject({ server: GlobSchema, tool: GlobSchema })).default([]),
      })
      .prefault({}),
    provenance: z
      .strictObject({
        /**
         * Only content observed within this many seconds can match a tool-call value. Longer
         * windows catch slower attacks but raise the chance of an unrelated old match.
         */
        windowSeconds: z
          .int()
          .min(60)
          .max(90 * 86400)
          .default(86400),
        /**
         * Which untrusted content makes `session_tainted` true. `installation`: content any
         * gateway process sharing the state database observed (an MCP client usually runs one
         * gateway per server, so this is what links a web read in one server to a shell call in
         * another). `session`: only content this gateway session observed.
         */
        taintScope: z.enum(['installation', 'session']).default('installation'),
      })
      .prefault({}),
    /** Policy engine config (Phase 4). */
    policy: z.strictObject({ path: z.string().min(1) }).optional(),
    /** Ledger: the default event store (`docs/ledger-spec.md`). */
    ledger: LedgerConfigSchema,
    redaction: z
      .strictObject({
        /** Version of your own rules (0-999). Recorded as 1000 x built-in version + this (ADR 0014). */
        ruleVersion: z.int().min(0).max(999).default(1),
        rules: z.array(RedactionRuleSchema).default([]),
      })
      .prefault({}),
    failure: z
      .strictObject({
        /**
         * Verdict when policy evaluation fails on a call that touches no sink.
         * Calls that touch a sink always block on error; that is not configurable.
         */
        onPolicyErrorNonSink: z.enum(['allow', 'block']).default('block'),
      })
      .prefault({}),
    approvals: z
      .strictObject({
        /**
         * How long an `ask` call waits for a decision in the local UI. Keep it below the MCP
         * client's tool-call timeout (Claude Code: MCP_TOOL_TIMEOUT, default 1e8 ms).
         */
        timeoutSeconds: z.int().min(5).max(3600).default(120),
        /** What happens when nobody decides in time. `allow` runs unapproved calls; avoid it. */
        onTimeout: z.enum(['deny', 'allow']).default('deny'),
        /** How often the waiting gateway checks the approval's status. */
        pollIntervalMs: z.int().min(50).max(5000).default(250),
        /**
         * Desktop notification for each new approval (Windows toast, macOS Notification Center,
         * `notify-send` on Linux): server and tool name only.
         */
        notify: z.boolean().default(true),
        /** Off unless set: also POST each new approval (names and deadline only) to this URL. */
        webhook: ApprovalWebhookSchema.optional(),
      })
      .prefault({}),
    ui: UiConfigSchema,
  })
  .superRefine((c, ctx) => {
    const seen = new Set<string>();
    c.upstreams.forEach((u, i) => {
      if (seen.has(u.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['upstreams', i, 'id'],
          message: `duplicate upstream id "${u.id}"`,
        });
      }
      seen.add(u.id);
    });
  });
export type Config = z.infer<typeof ConfigSchema>;
export type ConfigInput = z.input<typeof ConfigSchema>;
