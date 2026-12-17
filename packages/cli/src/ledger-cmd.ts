import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseLossless } from '@sudowall/core';
import { defaultConfigDir, defaultStateDir } from '@sudowall/gateway';
import {
  ANCHOR_FILE,
  SIGNING_KEY_FILE,
  exportLines,
  parseAnchorText,
  readAnchor,
  keyIdFor,
  openStateDb,
  rawPublicKey,
  readLedgerMeta,
  verifyDatabase,
  type EntryRow,
  type StateDb,
} from '@sudowall/ledger';
import { createPrivateKey } from 'node:crypto';
import { EXIT, UsageError } from './main.js';

/** "1 entry", "2 entries". */
const count = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`;

export interface LedgerFlags {
  db: string | undefined;
  keyDir: string | undefined;
  publicKey: string | undefined;
  /** `<checkpointSeq>:<hash>` or the path of an anchor file. */
  expectCheckpoint?: string | undefined;
  /** Fail on unsigned entries or a missing anchor, not only on tampering. */
  strict?: boolean;
  /** Printed before every line `verify` writes (the demo indents its steps). */
  linePrefix?: string;
  out: string | undefined;
}

const out = (s: string) => process.stdout.write(`${s}\n`);

/** Reads the installation public key without creating keys. */
function installationPublicKey(keyDir: string): Buffer | undefined {
  const path = join(keyDir, SIGNING_KEY_FILE);
  if (!existsSync(path)) return undefined;
  return rawPublicKey(createPrivateKey(readFileSync(path, 'utf8')));
}

function withDb<T>(path: string, fn: (db: StateDb) => T): T {
  if (!existsSync(path)) throw new UsageError(`no ledger database at ${path}`);
  const db = openStateDb(path, { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

/** The checkpoint verification must reach: from the flag, else the installation's anchor file. */
function expectedCheckpoint(
  flag: string | undefined,
  keyDir: string,
): { checkpointSeq: number; checkpointHash: string; ledgerId?: string } | undefined {
  if (flag !== undefined) {
    try {
      return parseAnchorText(existsSync(flag) ? readFileSync(flag, 'utf8') : flag);
    } catch (e) {
      throw new UsageError(
        `--expect-checkpoint must be <seq>:<64 hex> or an anchor file (${(e as Error).message})`,
      );
    }
  }
  try {
    return readAnchor(join(keyDir, ANCHOR_FILE));
  } catch (e) {
    throw new UsageError(
      `the anchor ${join(keyDir, ANCHOR_FILE)} is damaged: ${(e as Error).message}`,
    );
  }
}

/** The time of the newest ledger entry, in ms since the epoch; undefined if none or unreadable. */
function newestEntryTime(db: StateDb): number | undefined {
  const row = db.prepare('SELECT ts FROM ledger_entries ORDER BY seq DESC LIMIT 1').get() as
    { ts: string } | undefined;
  const t = row === undefined ? NaN : Date.parse(row.ts);
  return Number.isFinite(t) ? t : undefined;
}

/** "12 s", "5 min", "3 h", "2 days". A clock running behind the entry reads as "0 s". */
function ageText(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 120) return `${String(s)} s`;
  if (s < 7200) return `${String(Math.floor(s / 60))} min`;
  if (s < 172800) return `${String(Math.floor(s / 3600))} h`;
  return `${String(Math.floor(s / 86400))} days`;
}

export async function ledgerCommand(args: string[], flags: LedgerFlags): Promise<number> {
  const dbPath = flags.db ?? join(defaultStateDir(), 'ledger.db');
  const keyDir = flags.keyDir ?? defaultConfigDir();
  const [sub, arg, extra] = args;
  switch (sub) {
    case 'verify': {
      const say = (line: string) => {
        out(`${flags.linePrefix ?? ''}${line}`);
      };
      const expected =
        flags.publicKey !== undefined
          ? Buffer.from(flags.publicKey, 'base64url')
          : installationPublicKey(keyDir);
      const anchor = expectedCheckpoint(flags.expectCheckpoint, keyDir);
      const r = withDb(dbPath, (db) =>
        verifyDatabase(db, {
          ...(expected === undefined ? {} : { expectedPublicKey: expected }),
          ...(anchor === undefined ? {} : { expectedCheckpoint: anchor }),
        }),
      );
      if (r.ok) {
        say(
          `OK: ${count(r.entries, 'entry', 'entries')}, ${count(r.checkpoints, 'checkpoint', 'checkpoints')}, last signed entry ${r.lastSignedSeq}, ` +
            `${r.unsignedTail} unsigned (newer than the last checkpoint). Ledger ${r.ledgerId}, key ${r.keyId}.`,
        );
        if (r.unsigned) {
          say(
            'WARNING: no entry is signed yet. The history is hash-chained only; anyone who can write the file can rewrite it.',
          );
        }
        if (anchor === undefined) {
          say(
            'Note: no anchor was available, so an older copy of this history would also pass. Keep `sudowall ledger anchor` output off the machine.',
          );
        } else {
          say(`Anchored: reaches checkpoint ${String(anchor.checkpointSeq)} as recorded.`);
        }
        if (expected === undefined) {
          say('Note: no expected public key was available, so the signer was not checked.');
        }
        const stray = withDb(dbPath, oldStateRows);
        if (stray.rows > 0 && stray.imported) {
          say(
            `WARNING: ${count(stray.rows, 'row', 'rows')} of policy state sit in the tables SudoWall 0.9.0 used, outside the signed ledger. ` +
              'SudoWall ignores them (budgets and first-seen records are read from the ledger), so something wrote them after the import: check what has write access to this file.',
          );
        } else if (stray.rows > 0) {
          say(
            `Note: ${count(stray.rows, 'row', 'rows')} of policy state from an earlier version are moved into the signed ledger when a gateway next starts.`,
          );
        }
        if (flags.strict === true && (r.unsignedTail > 0 || anchor === undefined)) {
          if (r.unsignedTail > 0) {
            const newest = withDb(dbPath, newestEntryTime);
            const age =
              newest === undefined ? '' : ` (the newest is ${ageText(Date.now() - newest)} old)`;
            say(
              `FAILED (--strict): ${count(r.unsignedTail, 'entry is', 'entries are')} newer than the last checkpoint${age}. ` +
                'A running gateway signs them within about 75 s with the default checkpoint settings (every 60 s or 256 entries); ' +
                'run this again after that, or after the gateways stop. If no gateway is running, they were not signed at shutdown ' +
                '(a crash or kill) and stay unsigned until a gateway opens this ledger again.',
            );
          }
          if (anchor === undefined) {
            say(
              `FAILED (--strict): no anchor found (${join(keyDir, ANCHOR_FILE)}). A gateway writes it at its first checkpoint. ` +
                'Or pass --expect-checkpoint with a copy kept off this machine.',
            );
          }
          return EXIT.verifyFailed;
        }
        return EXIT.ok;
      }
      if (r.kind === 'NEWER_VERSION') {
        say(`CANNOT VERIFY: ${r.message}`);
        return EXIT.newerVersion;
      }
      const where = r.seq !== undefined ? `entry ${r.seq}` : `checkpoint ${r.checkpointSeq ?? '?'}`;
      say(`FAILED at ${where}: ${r.kind}: ${r.message}`);
      return EXIT.verifyFailed;
    }
    case 'inspect': {
      if (arg === undefined)
        throw new UsageError('ledger inspect needs a sequence number or event id');
      return withDb(dbPath, (db) => {
        const row = (
          /^\d+$/.test(arg)
            ? db.prepare('SELECT * FROM ledger_entries WHERE seq = ?').get(Number(arg))
            : db.prepare('SELECT * FROM ledger_entries WHERE event_id = ?').get(arg)
        ) as EntryRow | undefined;
        if (row === undefined) {
          out(`no entry ${arg}`);
          return EXIT.runtime;
        }
        const cp = db
          .prepare(
            'SELECT checkpoint_seq FROM ledger_checkpoints WHERE ? BETWEEN from_seq AND to_seq',
          )
          .get(row.seq) as { checkpoint_seq: number } | undefined;
        out(
          JSON.stringify(
            {
              seq: row.seq,
              hash: row.hash,
              prevHash: row.prev_hash,
              signedBy: cp === undefined ? null : `checkpoint ${cp.checkpoint_seq}`,
              event: parseLossless(row.event_json),
            },
            null,
            2,
          ),
        );
        return EXIT.ok;
      });
    }
    case 'export': {
      if (!existsSync(dbPath)) throw new UsageError(`no ledger database at ${dbPath}`);
      const db = openStateDb(dbPath, { readonly: true });
      try {
        // One read snapshot; the stream waits for the reader (backpressure) and for the data to
        // be flushed, and a write error fails the command.
        db.prepare('BEGIN').run();
        const lines = Readable.from(
          (function* () {
            for (const line of exportLines(db)) yield `${line}\n`;
          })(),
        );
        await pipeline(
          lines,
          flags.out === undefined
            ? process.stdout
            : createWriteStream(flags.out, { mode: 0o600, flags: 'wx' }),
          { end: flags.out !== undefined },
        );
        return EXIT.ok;
      } finally {
        if (db.inTransaction) db.prepare('COMMIT').run();
        db.close();
      }
    }
    case 'anchor': {
      const a = readAnchor(join(keyDir, ANCHOR_FILE));
      if (a === undefined) {
        out(`no anchor in ${keyDir} yet (one is written with the first signed checkpoint)`);
        return EXIT.runtime;
      }
      out(JSON.stringify(a, null, 2));
      out(
        `verify later with: sudowall ledger verify --expect-checkpoint ${String(a.checkpointSeq)}:${a.checkpointHash}`,
      );
      return EXIT.ok;
    }
    case 'key': {
      if (arg !== 'show' || extra !== undefined) throw new UsageError('usage: ledger key show');
      const pub = installationPublicKey(keyDir);
      if (pub === undefined) {
        out(
          `no signing key in ${keyDir} yet (one is created when the gateway first records an event)`,
        );
        return EXIT.runtime;
      }
      out(`key id:     ${keyIdFor(pub)}`);
      out(`public key: ${pub.toString('base64url')} (Ed25519, base64url)`);
      out(`key file:   ${join(keyDir, SIGNING_KEY_FILE)}`);
      if (existsSync(dbPath)) {
        const meta = withDb(dbPath, (db) => readLedgerMeta(db));
        if (meta !== undefined) {
          out(`ledger:     ${meta.ledgerId} (${dbPath})`);
          if (!meta.publicKey.equals(pub))
            out('WARNING: the ledger was created with a different key');
        }
      }
      return EXIT.ok;
    }
    default:
      throw new UsageError('usage: ledger verify | inspect <seq> | export | anchor | key show');
  }
}

/**
 * Rows in the policy-state tables of 0.9.0 and earlier, and whether the one-time import into the
 * ledger has run (after it, such rows were written outside SudoWall and are ignored).
 */
function oldStateRows(db: StateDb): { rows: number; imported: boolean } {
  const has = (t: string) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t) !==
    undefined;
  let rows = 0;
  for (const t of ['policy_first_seen', 'policy_spend']) {
    if (has(t)) rows += (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
  }
  const imported =
    has('ledger_entries') &&
    db
      .prepare(
        "SELECT 1 FROM ledger_entries WHERE type = 'policy.state' AND json_extract(event_json, '$.entry.kind') = 'import-done' LIMIT 1",
      )
      .get() !== undefined;
  return { rows, imported };
}
