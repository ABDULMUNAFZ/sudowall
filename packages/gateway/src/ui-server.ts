import { createPrivateKey, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, sep } from 'node:path';
import {
  ANCHOR_FILE,
  SIGNING_KEY_FILE,
  openStateDb,
  rawPublicKey,
  readAnchor,
  verifyDatabase,
  type StateDb,
  type VerifyOptions,
} from '@sudowall/ledger';
import { IncidentNotFound, incidentReport, sha256ValueId } from '@sudowall/graph';
import { ApprovalStore } from './approvals.js';
import type { Logger } from './log.js';

export interface UiServerOptions {
  /** The shared state database. */
  dbPath: string;
  /** Holds the ledger signing key; its public key is what Verify checks against. */
  keyDir: string;
  /** 0 picks a free port. The host is always 127.0.0.1. */
  port: number;
  /** Built web app (apps/web-ui/dist). */
  staticDir: string;
  log: Logger;
  now?: () => number;
  /** Product context for the app's pages (mode, policy, protected agents, integrations). */
  product?: ProductProvider;
}

/**
 * Supplied by the CLI, which knows the config file and the MCP clients; the gateway only serves
 * it. `info()` must return plain JSON. Without `setMode` the mode switch is read-only.
 */
export interface ProductProvider {
  info(): unknown;
  setMode?(mode: 'observe' | 'enforce'): void;
}

export interface RunningUi {
  /** Open this in a browser; the token is in the fragment, so it is never sent to the server. */
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

const MAX_BODY = 16 * 1024;
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
};
const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const sameSecret = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

function installationPublicKey(keyDir: string): Buffer | undefined {
  const path = join(keyDir, SIGNING_KEY_FILE);
  if (!existsSync(path)) return undefined;
  return rawPublicKey(createPrivateKey(readFileSync(path, 'utf8')));
}

/** What Verify checks against: the installation key and the newest anchored checkpoint. */
function verifyOptions(keyDir: string): VerifyOptions & { anchorError?: string } {
  const expected = installationPublicKey(keyDir);
  let anchor;
  let anchorError: string | undefined;
  try {
    anchor = readAnchor(join(keyDir, ANCHOR_FILE));
  } catch (e) {
    anchorError = (e as Error).message;
  }
  return {
    ...(expected === undefined ? {} : { expectedPublicKey: expected }),
    ...(anchor === undefined ? {} : { expectedCheckpoint: anchor }),
    ...(anchorError === undefined ? {} : { anchorError }),
  };
}

function hasTable(db: StateDb, name: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
    undefined
  );
}

/** Argument names worth showing in a one-line summary, most telling first. */
const SUMMARY_KEYS = [
  'to',
  'recipient',
  'email',
  'address',
  'amount',
  'value',
  'url',
  'path',
  'command',
  'query',
  'channel',
  'repoName',
  'subject',
];

/** Up to two short `name: value` pairs from (already redacted) arguments. */
function argSummary(args: unknown): { name: string; value: string }[] {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return [];
  const a = args as Record<string, unknown>;
  const out: { name: string; value: string }[] = [];
  for (const k of SUMMARY_KEYS) {
    const v = a[k];
    if (typeof v !== 'string' && typeof v !== 'number') continue;
    const s = String(v);
    out.push({ name: k, value: s.length > 80 ? `${s.slice(0, 77)}...` : s });
    if (out.length === 2) break;
  }
  return out;
}

interface FeedItem {
  seq: number;
  ts: string;
  type: string;
  [k: string]: unknown;
}

const parseEvent = (json: string): Record<string, unknown> | undefined => {
  try {
    const v = JSON.parse(json) as unknown;
    return v !== null && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined; // a damaged entry; Verify reports it
  }
};

/** Most feed items one request returns. */
export const MAX_FEED_PAGE = 500;

/**
 * Decisions from the ledger (already redacted before storage), newest first, older than
 * `before` when given. Each call carries the outcome of its execution (`result`), so the UI never
 * presents a verdict as if the call had run.
 */
function feed(db: StateDb, limit: number, before?: number): FeedItem[] {
  if (!hasTable(db, 'ledger_entries')) return [];
  const rows = db
    .prepare(
      "SELECT seq, event_json FROM ledger_entries WHERE type IN ('tool.call', 'approval.resolved') AND seq < ? ORDER BY seq DESC LIMIT ?",
    )
    .all(before ?? Number.MAX_SAFE_INTEGER, limit) as { seq: number; event_json: string }[];
  const minSeq = rows.at(-1)?.seq ?? 0;
  const results = new Map<string, string>();
  for (const r of db
    .prepare(
      "SELECT json_extract(event_json, '$.callEventId') AS call, json_extract(event_json, '$.outcome') AS outcome FROM ledger_entries WHERE type = 'tool.result' AND seq > ?",
    )
    .iterate(minSeq) as IterableIterator<{ call: unknown; outcome: unknown }>) {
    if (typeof r.call === 'string' && typeof r.outcome === 'string') results.set(r.call, r.outcome);
  }
  return rows.flatMap(({ seq, event_json }) => {
    const e = parseEvent(event_json);
    if (e === undefined) return [];
    if (e['type'] === 'tool.call') {
      const d = e['decision'] as Record<string, unknown>;
      return {
        seq,
        ts: String(e['ts']),
        type: 'tool.call',
        eventId: e['id'],
        server: (e['server'] as { id: string }).id,
        tool: e['tool'],
        verdict: d['verdict'],
        effective: d['effective'],
        mode: d['mode'],
        reason: d['reason'],
        ruleIds: (d['matchedRules'] as { ruleId: string }[]).map((r) => r.ruleId),
        summary: argSummary(e['arguments']),
        /** `tool.result` outcome; null while the call is still running (or waiting). */
        result: results.get(String(e['id'])) ?? null,
      };
    }
    return {
      seq,
      ts: String(e['ts']),
      type: 'approval.resolved',
      callEventId: e['callEventId'],
      outcome: e['outcome'],
      resultingAction: e['resultingAction'],
      channel: e['channel'],
    };
  });
}

/** The mode one upstream server's gate last checked a call in. */
export interface LiveMode {
  server: string;
  mode: 'observe' | 'enforce';
  /** Time of that call (ISO 8601). */
  ts: string;
}

/** How far back the UI looks for the mode each running gate is in. */
export const LIVE_MODE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * The mode each upstream server's gate actually used for its latest call in the last 24 hours,
 * from the ledger. A gate reads its setting when it starts, so after `enforce` this shows which
 * ones still watch only until the AI app restarts them.
 */
export function liveModes(db: StateDb, nowMs: number): LiveMode[] {
  if (!hasTable(db, 'ledger_entries')) return [];
  const since = new Date(nowMs - LIVE_MODE_WINDOW_MS).toISOString();
  // SQLite returns the other columns from the row holding MAX(seq).
  const rows = db
    .prepare(
      `SELECT json_extract(event_json, '$.server.id') AS server,
              json_extract(event_json, '$.decision.mode') AS mode, ts, MAX(seq) AS seq
         FROM ledger_entries WHERE type = 'tool.call' AND ts >= ?
        GROUP BY server ORDER BY server`,
    )
    .all(since) as { server: unknown; mode: unknown; ts: unknown }[];
  return rows.flatMap((r) =>
    typeof r.server === 'string' &&
    (r.mode === 'observe' || r.mode === 'enforce') &&
    typeof r.ts === 'string'
      ? [{ server: r.server, mode: r.mode, ts: r.ts }]
      : [],
  );
}

function ledgerStatus(db: StateDb) {
  if (!hasTable(db, 'ledger_entries'))
    return { entries: 0, lastSeq: null, lastCheckpointSeq: null };
  const c = db.prepare('SELECT COUNT(*) AS n, MAX(seq) AS last FROM ledger_entries').get() as {
    n: number;
    last: number | null;
  };
  const cp = db.prepare('SELECT MAX(to_seq) AS s FROM ledger_checkpoints').get() as {
    s: number | null;
  };
  return { entries: c.n, lastSeq: c.last, lastCheckpointSeq: cp.s };
}

/**
 * The local approval and status UI. Binds 127.0.0.1 only. Every API call needs the bearer token
 * printed at start; state-changing calls also need the CSRF token, a same-origin `Origin` header
 * and a JSON body. `Host` must name this server (DNS rebinding).
 */
export async function startUiServer(o: UiServerOptions): Promise<RunningUi> {
  const now = o.now ?? Date.now;
  const index = join(o.staticDir, 'index.html');
  if (!existsSync(index)) {
    throw new Error(`web UI is not built: ${index} is missing (run pnpm build)`);
  }
  const token = randomBytes(32).toString('base64url');
  const csrfToken = randomBytes(32).toString('base64url');
  const db = openStateDb(o.dbPath);
  const approvals = new ApprovalStore(db);
  let port = 0;

  const allowedHosts = () => new Set([`127.0.0.1:${String(port)}`, `localhost:${String(port)}`]);
  const allowedOrigins = () =>
    new Set([`http://127.0.0.1:${String(port)}`, `http://localhost:${String(port)}`]);

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(body));
  };

  const readJson = (req: IncomingMessage): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const type = req.headers['content-type'] ?? '';
      if (!/^application\/json(;|$)/.test(type)) {
        reject(new HttpError(415, 'expected application/json'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new HttpError(413, 'body too large'));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on('end', () => {
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
          if (v === null || typeof v !== 'object' || Array.isArray(v))
            throw new Error('not an object');
          resolve(v as Record<string, unknown>);
        } catch {
          reject(new HttpError(400, 'body must be a JSON object'));
        }
      });
      req.on('error', reject);
    });

  const serveStatic = (path: string, res: ServerResponse) => {
    const rel = path === '/' ? 'index.html' : decodeURIComponent(path.slice(1));
    const file = normalize(join(o.staticDir, rel));
    if (
      !file.startsWith(normalize(o.staticDir) + sep) ||
      !existsSync(file) ||
      !statSync(file).isFile()
    ) {
      throw new HttpError(404, 'not found');
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(readFileSync(file));
  };

  const api = async (req: IncomingMessage, path: string, res: ServerResponse) => {
    const auth = req.headers.authorization ?? '';
    if (!auth.startsWith('Bearer ') || !sameSecret(auth.slice(7), token)) {
      throw new HttpError(401, 'missing or wrong token');
    }
    if (req.method === 'GET' && path === '/api/state') {
      const t = now();
      send(res, 200, {
        now: t,
        csrfToken,
        pending: approvals.pending(t),
        recentApprovals: approvals.recent(20),
        feed: feed(db, 100),
        ledger: ledgerStatus(db),
        live: liveModes(db, t),
      });
      return;
    }
    if (req.method === 'GET' && path === '/api/feed') {
      const q = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams;
      const before = q.get('before');
      const limit = q.get('limit');
      if (
        (before !== null && !/^\d{1,15}$/.test(before)) ||
        (limit !== null && !/^\d{1,4}$/.test(limit))
      ) {
        throw new HttpError(400, 'before and limit must be positive integers');
      }
      const n = Math.min(MAX_FEED_PAGE, Math.max(1, Number(limit ?? 100)));
      const items = feed(db, n, before === null ? undefined : Number(before));
      send(res, 200, { items, more: items.length === n });
      return;
    }
    if (req.method === 'GET' && path === '/api/product') {
      send(res, 200, o.product === undefined ? null : o.product.info());
      return;
    }
    const inc = /^\/api\/incident\/([0-9a-f-]{36})$/.exec(path);
    if (req.method === 'GET' && inc !== null) {
      // Read-only, like /api/state. The graph is built in memory from the ledger and never leaves
      // this process, so plain value hashes are enough here.
      if (!hasTable(db, 'ledger_entries')) throw new HttpError(404, 'no ledger yet');
      const { anchorError, ...vo } = verifyOptions(o.keyDir);
      try {
        const r = await incidentReport({
          db,
          ref: inc[1] ?? '',
          valueId: sha256ValueId,
          ...vo,
        });
        // A damaged anchor means rollback cannot be ruled out: never show the record as verified.
        const ledger =
          anchorError === undefined
            ? r.ledger
            : {
                ...r.ledger,
                ok: false,
                message: `ROLLBACK: the anchor is damaged: ${anchorError}`,
              };
        send(res, 200, {
          call: r.call,
          path: r.path,
          pathTruncated: r.pathTruncated,
          unreadableEntries: r.unreadableEntries,
          ledger,
        });
      } catch (e) {
        if (e instanceof IncidentNotFound) throw new HttpError(404, e.message);
        throw e;
      }
      return;
    }
    if (req.method === 'GET') throw new HttpError(404, 'not found');
    if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
    const origin = req.headers.origin;
    if (origin === undefined || !allowedOrigins().has(origin)) {
      throw new HttpError(403, 'cross-origin request refused');
    }
    const csrf = req.headers['x-tg-csrf'];
    if (typeof csrf !== 'string' || !sameSecret(csrf, csrfToken)) {
      throw new HttpError(403, 'missing or wrong CSRF token');
    }
    const body = await readJson(req);
    const m = /^\/api\/approvals\/([0-9a-f-]{36})$/.exec(path);
    if (m !== null) {
      const decision = body['decision'];
      const hash = body['argumentsSha256'];
      if ((decision !== 'approve' && decision !== 'deny') || typeof hash !== 'string') {
        throw new HttpError(400, 'expected { decision: "approve" | "deny", argumentsSha256 }');
      }
      const id = m[1] ?? '';
      const result = approvals.resolve(
        id,
        decision === 'approve' ? 'approved' : 'denied',
        hash,
        'web-ui',
        now(),
      );
      o.log.info('approval decided in the UI', { approvalId: id, decision, result });
      send(res, result === 'ok' ? 200 : result === 'not-found' ? 404 : 409, { result });
      return;
    }
    if (path === '/api/mode') {
      const mode = body['mode'];
      if (mode !== 'observe' && mode !== 'enforce') {
        throw new HttpError(400, 'expected { mode: "observe" | "enforce" }');
      }
      if (o.product?.setMode === undefined)
        throw new HttpError(409, 'the mode cannot be changed here');
      o.product.setMode(mode);
      o.log.info('mode changed in the UI', { mode });
      send(res, 200, { result: 'ok', mode });
      return;
    }
    if (path === '/api/ledger/verify') {
      const { anchorError, ...vo } = verifyOptions(o.keyDir);
      const r =
        anchorError !== undefined
          ? ({
              ok: false,
              kind: 'ROLLBACK',
              message: `the anchor is damaged: ${anchorError}`,
            } as const)
          : hasTable(db, 'ledger_meta')
            ? verifyDatabase(db, vo)
            : ({ ok: false, kind: 'BAD_HEADER', message: 'no ledger yet' } as const);
      send(res, 200, { ...r, signerChecked: vo.expectedPublicKey !== undefined });
      return;
    }
    throw new HttpError(404, 'not found');
  };

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const host = req.headers.host;
        if (host === undefined || !allowedHosts().has(host)) {
          throw new HttpError(421, 'unexpected Host header');
        }
        const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        if (path.startsWith('/api/')) await api(req, path, res);
        else if (req.method === 'GET' || req.method === 'HEAD') serveStatic(path, res);
        else throw new HttpError(405, 'method not allowed');
      } catch (e) {
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (e instanceof HttpError) send(res, e.status, { error: e.message });
        else {
          o.log.error('UI REQUEST FAILED', { error: (e as Error).message });
          send(res, 500, { error: 'internal error' });
        }
      }
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, '127.0.0.1', () => {
      resolve();
    });
  });
  port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(port)}/#token=${token}`,
    port,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          db.close();
          resolve();
        });
      }),
  };
}
