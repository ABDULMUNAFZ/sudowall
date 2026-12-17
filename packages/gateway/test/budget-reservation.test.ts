import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger, loadOrCreateKeys } from '@sudowall/ledger';
import { parsePolicyYaml, PolicyStateStore } from '@sudowall/policy';
import { describe, expect, it } from 'vitest';
import { PolicyPipeline } from '../src/policy-pipeline.js';
import { tempDir } from './helpers.js';

/**
 * Rolling budgets (`total_gt`) must count calls that are still in flight. The session awaits the
 * ledger write between the decision and the forward, so without a reservation an agent that sends
 * several refunds at once gets every one decided against the same, too-low total.
 */
const SUPPORT = readFileSync(
  fileURLToPath(new URL('../../policy/templates/support-agent.yaml', import.meta.url)),
  'utf8',
);
const NOW = new Date('2026-12-15T12:00:00.000Z');

function pipeline() {
  const dir = tempDir();
  const ledger = Ledger.open({
    path: join(dir, 'state.db'),
    keys: loadOrCreateKeys(join(dir, 'keys')),
  });
  const state = new PolicyStateStore(ledger, randomBytes(32));
  const engine = {
    observe: () => null,
    analyze: () => ({ sessionTainted: false, values: [], matches: [] }),
    index: { describe: () => undefined },
  };
  const p = new PolicyPipeline(parsePolicyYaml(SUPPORT), [], {
    provenance: () => engine as never,
    state: () => state,
    onErrorNonSink: 'block',
  });
  const refund = (amount: string, at = NOW) =>
    p.decideToolCall({
      sessionId: 's',
      server: { id: 'shop', name: null, version: null, transport: 'stdio' },
      tool: 'issue_refund',
      clientToolName: 'issue_refund',
      arguments: { order_id: 'A-1', amount, currency: 'USD' },
      rawSha256: '0'.repeat(64),
      now: at,
    });
  return { p, refund, state, ledger };
}

const budgetRule = (v: { matchedRules: { ruleId: string }[] }) =>
  v.matchedRules.some((r) => r.ruleId === 'ask-refunds-over-daily-budget');

describe('rolling budgets count calls in flight', () => {
  it('a refund decided while four others are in flight sees their amounts', () => {
    const { refund } = pipeline();
    const first = [1, 2, 3, 4].map(() => refund('45.00'));
    expect(first.map((v) => v.verdict)).toEqual(['allow', 'allow', 'allow', 'allow']);
    const fifth = refund('45.00'); // 180 in flight + 45 = 225 > 200
    expect(fifth.verdict).toBe('ask');
    expect(budgetRule(fifth)).toBe(true);
  });

  it('a call that did not run frees its amount; one that ran is kept for later processes', () => {
    const { refund, state, ledger } = pipeline();
    const a = refund('150.00');
    const b = refund('40.00');
    a.reservation?.settle(false); // blocked, denied or failed upstream: never spent
    expect(refund('45.00').verdict).toBe('allow'); // 40 + 45
    b.reservation?.settle(true);
    expect(state.amountsSince('support-agent', 'refund', 'amount', new Date(0))).toEqual(['40']);
    ledger.close();
  });

  it('settling twice records the amount once', () => {
    const { refund, state } = pipeline();
    const a = refund('30.00');
    a.reservation?.settle(true);
    a.reservation?.settle(true);
    a.reservation?.settle(false);
    expect(state.amountsSince('support-agent', 'refund', 'amount', new Date(0))).toEqual(['30']);
  });

  it('in-flight amounts older than the window do not count', () => {
    const { refund } = pipeline();
    refund('190.00', new Date(NOW.getTime() - 25 * 3_600_000));
    expect(refund('45.00').verdict).toBe('allow');
  });

  it('a call without an amount gets no reservation', () => {
    const { p } = pipeline();
    const v = p.decideToolCall({
      sessionId: 's',
      server: { id: 'shop', name: null, version: null, transport: 'stdio' },
      tool: 'lookup_order',
      clientToolName: 'lookup_order',
      arguments: { order_id: 'A-1' },
      rawSha256: '0'.repeat(64),
      now: NOW,
    });
    expect(v.reservation).toBeUndefined();
  });
});
