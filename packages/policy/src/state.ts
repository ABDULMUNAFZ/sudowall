import { createHmac } from 'node:crypto';
import { migrateComponent, type StateDb } from '@sudowall/ledger';
import type { PolicyStateView } from './evaluate.js';

const MIGRATIONS = [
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
  // total_gt budgets: the amounts of executed sink calls. Amounts are kept in clear (a sum cannot
  // be taken over hashes); the recipient and every other value stay out of this table.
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
];

/** Newest version of the policy state tables this build reads and writes. */
export const POLICY_STATE_SCHEMA_VERSION = MIGRATIONS.length;

/**
 * Persistent policy state in the shared state database: which values have been in an executed
 * call of each sink argument (`first_seen`), stored as keyed hashes, never in clear; and the
 * amounts of executed calls (`total_gt` budgets).
 */
export class PolicyStateStore implements PolicyStateView {
  private readonly has;
  private readonly put;
  private readonly spent;
  private readonly spend;

  constructor(
    db: StateDb,
    private readonly key: Buffer,
  ) {
    migrateComponent(db, 'policy', MIGRATIONS);
    this.has = db.prepare(
      'SELECT 1 FROM policy_first_seen WHERE policy = ? AND sink_id = ? AND arg = ? AND value_hash = ?',
    );
    this.put = db.prepare(
      'INSERT OR IGNORE INTO policy_first_seen (policy, sink_id, arg, value_hash, first_executed_at) VALUES (?, ?, ?, ?, ?)',
    );
    this.spent = db.prepare(
      'SELECT amount FROM policy_spend WHERE policy = ? AND sink_id = ? AND arg = ? AND executed_at >= ? ORDER BY executed_at',
    );
    this.spend = db.prepare(
      'INSERT INTO policy_spend (policy, sink_id, arg, amount, executed_at) VALUES (?, ?, ?, ?, ?)',
    );
  }

  amountsSince(policy: string, sinkId: string, arg: string, since: Date): string[] {
    return (this.spent.all(policy, sinkId, arg, since.getTime()) as { amount: string }[]).map(
      (r) => r.amount,
    );
  }

  recordAmount(policy: string, sinkId: string, arg: string, amount: string, at: Date): void {
    this.spend.run(policy, sinkId, arg, amount, at.getTime());
  }

  private hash(value: string): string {
    return createHmac('sha256', this.key).update(value).digest('hex');
  }

  hasExecuted(policy: string, sinkId: string, arg: string, value: string): boolean {
    return this.has.get(policy, sinkId, arg, this.hash(value)) !== undefined;
  }

  recordExecuted(policy: string, sinkId: string, arg: string, value: string, at: Date): void {
    this.put.run(policy, sinkId, arg, this.hash(value), at.getTime());
  }
}
