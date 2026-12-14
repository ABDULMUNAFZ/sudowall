import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { openStateDb } from '@sudowall/ledger';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  addAmounts,
  compilePolicy,
  evaluatePolicy,
  executedAmounts,
  PolicyError,
  PolicyStateStore,
} from '../src/index.js';
import { ADDR, BASE, EMPTY, MemoryState, pay, policy } from './helpers.js';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const HOUR = 3_600_000;
const budget = (amount: string, window = '24h', action = 'ask') =>
  policy([
    {
      id: 'daily-budget',
      match: { sink: 'pay' },
      when: { arg: 'amount', total_gt: { amount, window } },
      action,
      reason: 'Over the daily budget.',
    },
    { id: 'allow-pay', match: { sink: 'pay' }, action: 'allow', reason: 'Payments run.' },
  ]);

const run = (p: ReturnType<typeof policy>, state: MemoryState, amount: unknown) =>
  evaluatePolicy(p, pay({ to: ADDR.trusted, amount: amount as string }), {
    report: EMPTY,
    state,
    now: NOW,
  });

describe('total_gt: a rolling budget per sink argument', () => {
  it('adds this call to what executed calls spent inside the window', () => {
    const state = new MemoryState()
      .spend('test', 'pay', 'amount', '0.10', new Date(NOW.getTime() - 2 * HOUR))
      .spend('test', 'pay', 'amount', '0.05', new Date(NOW.getTime() - 23 * HOUR));
    expect(run(budget('0.2'), state, '0.04').verdict).toBe('allow'); // 0.19
    expect(run(budget('0.2'), state, '0.05').verdict).toBe('allow'); // 0.20, not greater
    expect(run(budget('0.2'), state, '0.06').verdict).toBe('ask'); // 0.21
  });

  it('forgets spending older than the window', () => {
    const state = new MemoryState().spend(
      'test',
      'pay',
      'amount',
      '100',
      new Date(NOW.getTime() - 25 * HOUR),
    );
    expect(run(budget('1'), state, '0.5').verdict).toBe('allow');
    expect(run(budget('1', '2d'), state, '0.5').verdict).toBe('ask');
  });

  it('only counts the same policy, sink and argument', () => {
    const state = new MemoryState()
      .spend('other-policy', 'pay', 'amount', '5', NOW)
      .spend('test', 'mail', 'amount', '5', NOW);
    expect(run(budget('1'), state, '0.5').verdict).toBe('allow');
  });

  it('stops splitting: many calls under a per-call limit cannot exceed the budget', () => {
    const p = budget('10', '24h', 'block');
    const state = new MemoryState();
    let executed = 0;
    for (let i = 0; i < 100; i++) {
      if (run(p, state, '0.99').verdict !== 'allow') break;
      state.spend('test', 'pay', 'amount', '0.99', NOW);
      executed++;
    }
    expect(executed).toBe(10); // 10.89 would be over
  });

  it('fails closed on an amount it cannot read', () => {
    expect(run(budget('1'), new MemoryState(), '1e-7').verdict).toBe('block');
    expect(run(budget('1'), new MemoryState(), undefined).verdict).toBe('block');
  });

  it('rejects a window it does not understand when the policy loads', () => {
    expect(() => budget('1', '2w')).toThrow(PolicyError);
    expect(() => budget('1', '0h')).toThrow(PolicyError);
    expect(() => budget('-1')).toThrow(PolicyError);
  });

  it('needs an amount argument of a sink, checked when the policy loads', () => {
    const load = () =>
      compilePolicy({
        ...BASE,
        rules: [
          {
            id: 'r',
            match: { sink: 'pay' },
            when: { arg: 'to', total_gt: { amount: '1', window: '1h' } },
            action: 'ask',
            reason: 'x',
          },
        ],
      });
    expect(load).toThrow(/total_gt needs an amount argument/);
  });
});

describe('exact decimal sums', () => {
  it('adds without floating point error', () => {
    expect(addAmounts(['0.1', '0.2'])).toBe('0.3');
    expect(addAmounts(['10', '0.005', '1.995'])).toBe('12');
    expect(addAmounts([])).toBe('0');
  });

  it('matches BigInt arithmetic on random cents', () => {
    fc.assert(
      fc.property(fc.array(fc.bigInt({ min: 0n, max: 10n ** 12n }), { maxLength: 20 }), (cents) => {
        const text = cents.map((c) => `${c / 100n}.${(c % 100n).toString().padStart(2, '0')}`);
        const total = cents.reduce((a, b) => a + b, 0n);
        const expected = `${total / 100n}.${(total % 100n).toString().padStart(2, '0')}`
          .replace(/0+$/, '')
          .replace(/\.$/, '');
        expect(addAmounts(text)).toBe(expected);
      }),
    );
  });
});

describe('recording and reading spending', () => {
  it('records amounts of executed sink calls and reads them back by window', () => {
    const db = openStateDb(join(mkdtempSync(join(tmpdir(), 'sw-budget-')), 'state.db'));
    const store = new PolicyStateStore(db, randomBytes(32));
    const p = budget('1');
    for (const a of executedAmounts(p, pay({ to: ADDR.trusted, amount: '0.25' }))) {
      store.recordAmount('test', a.sinkId, a.arg, a.amount, new Date(NOW.getTime() - 3 * HOUR));
    }
    store.recordAmount('test', 'pay', 'amount', '0.5', new Date(NOW.getTime() - 30 * HOUR));
    expect(
      store.amountsSince('test', 'pay', 'amount', new Date(NOW.getTime() - 24 * HOUR)),
    ).toEqual(['0.25']);
    expect(executedAmounts(p, pay({ to: ADDR.trusted, amount: 'lots' }))).toEqual([]);
    db.close();
  });
});
