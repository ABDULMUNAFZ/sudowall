import { createHmac, randomUUID } from 'node:crypto';
import { EVENT_SCHEMA_VERSION, type PolicyStateEvent } from '@sudowall/core';
import { migrateComponent, type Ledger } from '@sudowall/ledger';
import type { PolicyStateView } from './evaluate.js';

/** `json_extract` of a policy.state event field, as the indexes below are built on it. */
const J = (field: string) => `json_extract(event_json, '$.${field}')`;
const KEY = `${J('policyName')}, ${J('entry.sinkId')}, ${J('entry.arg')}`;

const MIGRATIONS = [
  // 1-2: tables used up to 0.9.0. Their rows are imported into the ledger once (see `import`)
  // and then left empty: rows written into them afterwards are ignored.
  `
  CREATE TABLE policy_first_seen (
    policy TEXT NOT NULL,
    sink_id TEXT NOT NULL,
    arg TEXT NOT NULL,
    value_hash TEXT NOT NULL,
    first_executed_at INTEGER NOT NULL,
    PRIMARY KEY (policy, sink_id, arg, value_hash)
  );
  `,
  `
  CREATE TABLE policy_spend (
    policy TEXT NOT NULL,
    sink_id TEXT NOT NULL,
    arg TEXT NOT NULL,
    amount TEXT NOT NULL,
    executed_at INTEGER NOT NULL
  );
  CREATE INDEX policy_spend_lookup ON policy_spend (policy, sink_id, arg, executed_at);
  `,
  // 3 (0.9.1): state lives in the ledger as policy.state events; these partial indexes make the
  // lookups as fast as the old tables. SQLite's json_extract is deterministic, so it can be indexed.
  `
  CREATE INDEX ledger_policy_first_seen ON ledger_entries (${KEY}, ${J('entry.valueHash')})
    WHERE type = 'policy.state';
  CREATE INDEX ledger_policy_spend ON ledger_entries (${KEY}, ts)
    WHERE type = 'policy.state';
  `,
];

/** Newest version of the policy state schema this build reads and writes. */
export const POLICY_STATE_SCHEMA_VERSION = MIGRATIONS.length;

/** Which executed call a state entry comes from. */
export interface StateOrigin {
  sessionId: string;
  callEventId: string;
}

/**
 * Persistent policy state, kept in the ledger: which values have been in an executed call of each
 * sink argument (`first_seen`, as keyed hashes, never in clear) and the amounts of executed calls
 * (`total_gt` budgets). Every entry is a hash-chained, signed `policy.state` event, so changing
 * or removing one breaks `sudowall ledger verify`, and the ledger's triggers refuse updates and
 * deletes. Reads use indexes on the ledger table.
 */
export class PolicyStateStore implements PolicyStateView {
  private readonly has;
  private readonly spent;
  private readonly imported;

  constructor(
    private readonly ledger: Ledger,
    private readonly key: Buffer,
  ) {
    const db = ledger.db;
    migrateComponent(db, 'policy', MIGRATIONS);
    const where = `type = 'policy.state' AND ${J('policyName')} = ? AND ${J('entry.sinkId')} = ? AND ${J('entry.arg')} = ?`;
    this.has = db.prepare(
      `SELECT 1 FROM ledger_entries WHERE ${where} AND ${J('entry.valueHash')} = ? LIMIT 1`,
    );
    this.spent = db.prepare(
      `SELECT ${J('entry.amount')} AS amount FROM ledger_entries WHERE ${where} AND ts >= ? AND ${J('entry.kind')} = 'spend' ORDER BY ts`,
    );
    this.imported = db.prepare(
      `SELECT 1 FROM ledger_entries WHERE type = 'policy.state' AND ${J('entry.kind')} = 'import-done' LIMIT 1`,
    );
    this.importOnce();
  }

  private hash(value: string): string {
    return createHmac('sha256', this.key).update(value).digest('hex');
  }

  private append(
    policyName: string,
    entry: PolicyStateEvent['entry'],
    at: Date,
    origin: StateOrigin | undefined,
  ): void {
    const event: PolicyStateEvent = {
      schemaVersion: EVENT_SCHEMA_VERSION,
      id: randomUUID(),
      ts: at.toISOString(),
      sessionId: origin?.sessionId ?? randomUUID(),
      type: 'policy.state',
      policyName,
      callEventId: origin?.callEventId ?? null,
      entry,
    };
    this.ledger.append(event);
  }

  /**
   * Moves state written by 0.9.0 and earlier (plain tables, outside the hash chain) into the
   * ledger, once per ledger. The marker event is written even when there is nothing to move, so
   * rows put into the old tables later are never imported.
   */
  private importOnce(): void {
    const db = this.ledger.db;
    db.transaction(() => {
      if (this.imported.get() !== undefined) return;
      const firstSeen = db
        .prepare(
          'SELECT policy, sink_id, arg, value_hash, first_executed_at FROM policy_first_seen',
        )
        .all() as {
        policy: string;
        sink_id: string;
        arg: string;
        value_hash: string;
        first_executed_at: number;
      }[];
      const spend = db
        .prepare('SELECT policy, sink_id, arg, amount, executed_at FROM policy_spend')
        .all() as {
        policy: string;
        sink_id: string;
        arg: string;
        amount: string;
        executed_at: number;
      }[];
      for (const r of firstSeen) {
        this.append(
          r.policy,
          { kind: 'first-seen', sinkId: r.sink_id, arg: r.arg, valueHash: r.value_hash },
          new Date(r.first_executed_at),
          undefined,
        );
      }
      for (const r of spend) {
        this.append(
          r.policy,
          { kind: 'spend', sinkId: r.sink_id, arg: r.arg, amount: r.amount },
          new Date(r.executed_at),
          undefined,
        );
      }
      this.append(
        '*',
        { kind: 'import-done', firstSeen: firstSeen.length, spend: spend.length },
        new Date(),
        undefined,
      );
      db.prepare('DELETE FROM policy_first_seen').run();
      db.prepare('DELETE FROM policy_spend').run();
    }).immediate();
  }

  amountsSince(policy: string, sinkId: string, arg: string, since: Date): string[] {
    return (this.spent.all(policy, sinkId, arg, since.toISOString()) as { amount: string }[]).map(
      (r) => r.amount,
    );
  }

  recordAmount(
    policy: string,
    sinkId: string,
    arg: string,
    amount: string,
    at: Date,
    origin?: StateOrigin,
  ): void {
    this.append(policy, { kind: 'spend', sinkId, arg, amount }, at, origin);
  }

  hasExecuted(policy: string, sinkId: string, arg: string, value: string): boolean {
    return this.has.get(policy, sinkId, arg, this.hash(value)) !== undefined;
  }

  recordExecuted(
    policy: string,
    sinkId: string,
    arg: string,
    value: string,
    at: Date,
    origin?: StateOrigin,
  ): void {
    if (this.hasExecuted(policy, sinkId, arg, value)) return;
    this.append(
      policy,
      { kind: 'first-seen', sinkId, arg, valueHash: this.hash(value) },
      at,
      origin,
    );
  }

  /** Rows in the pre-0.9.1 tables after the import: written outside the ledger, and ignored. */
  strayRows(): number {
    const db = this.ledger.db;
    const n = (t: string) =>
      (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;
    return n('policy_first_seen') + n('policy_spend');
  }
}
