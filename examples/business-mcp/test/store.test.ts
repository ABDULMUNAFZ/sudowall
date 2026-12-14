import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkEmail, checkRefund, findOrder, readOutbox, record } from '../src/store.js';

describe('the simulated back office', () => {
  it('finds orders case-insensitively and rejects unknown ones', () => {
    expect(findOrder(' a-1001 ')?.customer).toBe('Maya Chen');
    expect(findOrder('Z-9')).toBeUndefined();
    expect(checkRefund('Z-9', '1.00', 'USD')).toBe('no order Z-9');
  });

  it('only validates input: a large refund is the gate’s call, not the server’s', () => {
    expect(checkRefund('A-1001', '4900.00', 'USD')).toBeUndefined();
    expect(checkRefund('A-1001', '25', 'usd')).toMatch(/three-letter/);
    expect(checkRefund('A-1001', '-5', 'USD')).toMatch(/decimal/);
    expect(checkEmail('ops@example.com')).toBeUndefined();
    expect(checkEmail('not an address')).toMatch(/not an email/);
  });

  it('records actions to the outbox instead of performing them', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'biz-')), 'outbox.jsonl');
    expect(readOutbox(path)).toEqual([]);
    record(path, { kind: 'email', to: 'a@example.com', subject: 'hi', bytes: 2 });
    record(path, {
      kind: 'refund',
      orderId: 'A-1001',
      amount: '25.00',
      currency: 'USD',
      reason: '',
    });
    expect(readOutbox(path).map((e) => e.kind)).toEqual(['email', 'refund']);
  });
});
