import { describe, expect, it } from 'vitest';
import { compilePolicy, evaluatePolicy, PolicyError } from '../src/index.js';
import { BASE, EMPTY, MemoryState, other, pay, policy } from './helpers.js';

/**
 * `if_missing` gives an `equals`, `glob` or `in_list` condition a result for a value the call does
 * not have, instead of the MISSING_ARGUMENT error that fails a sink call closed. It is how a rule
 * says "only when present": many refund tools take no currency at all.
 */
const usdOnly = (ifMissing: boolean) =>
  policy([
    {
      id: 'block-other-currency',
      match: { server: '*', tool: 'send_funds' },
      when: {
        not: {
          any: [
            { path: '/currency', equals: 'USD', if_missing: ifMissing },
            { path: '/currency', equals: 'usd', if_missing: ifMissing },
          ],
        },
      },
      action: 'block',
      reason: 'Only USD.',
    },
    { id: 'allow-pay', match: { sink: 'pay' }, action: 'allow', reason: 'Payments run.' },
  ]);
const run = (p: ReturnType<typeof policy>, args: Record<string, string>) =>
  evaluatePolicy(
    p,
    pay({ to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', amount: '1', ...args }),
    {
      report: EMPTY,
      state: new MemoryState(),
    },
  );

describe('if_missing', () => {
  it('lets a rule apply only when the value is present', () => {
    const p = usdOnly(true);
    expect(run(p, {}).verdict).toBe('allow'); // no currency argument: rule does not apply
    expect(run(p, { currency: 'USD' }).verdict).toBe('allow');
    expect(run(p, { currency: 'usd' }).verdict).toBe('allow');
    expect(run(p, { currency: 'BTC' }).verdict).toBe('block');
  });

  it('if_missing: false makes a missing value fail the condition, without an error', () => {
    const p = usdOnly(false);
    const ev = run(p, {});
    expect(ev.verdict).toBe('block');
    expect(ev.policyError).toBeNull();
    expect(ev.matchedRules.map((r) => r.ruleId)).toContain('block-other-currency');
  });

  it('without if_missing a missing value is still an error, and a sink call fails closed', () => {
    const p = policy([
      {
        id: 'r',
        match: { server: '*', tool: 'send_funds' },
        when: { not: { path: '/currency', equals: 'USD' } },
        action: 'block',
        reason: 'x',
      },
      { id: 'allow-pay', match: { sink: 'pay' }, action: 'allow', reason: 'Payments run.' },
    ]);
    const ev = run(p, {});
    expect(ev.verdict).toBe('block');
    expect(ev.policyError?.code).toBe('MISSING_ARGUMENT');
  });

  it('works with glob and in_list, and on non-sink calls', () => {
    const p = policy([
      {
        id: 'ask-prod',
        match: { server: 'files', tool: 'fetch' },
        when: {
          any: [
            { path: '/env', glob: 'prod*', if_missing: false },
            { path: '/owner', in_list: 'staff', if_missing: false },
          ],
        },
        action: 'ask',
        reason: 'Production.',
      },
    ]);
    const ev = (a: Record<string, string>) =>
      evaluatePolicy(p, other(a), { report: EMPTY, state: new MemoryState() }).verdict;
    expect(ev({})).toBe('allow');
    expect(ev({ env: 'production' })).toBe('ask');
    expect(ev({ owner: 'ops@example.com' })).toBe('ask');
  });

  it('is refused on conditions where a missing value must stay an error', () => {
    for (const leaf of [
      { arg: 'amount', amount_gt: '1', if_missing: true },
      { arg: 'amount', total_gt: { amount: '1', window: '24h' }, if_missing: true },
      { arg: 'to', first_seen: true, if_missing: true },
    ]) {
      expect(() =>
        compilePolicy({
          ...BASE,
          rules: [{ id: 'r', match: { sink: 'pay' }, when: leaf, action: 'ask', reason: 'x' }],
        }),
      ).toThrow(PolicyError);
    }
  });
});
