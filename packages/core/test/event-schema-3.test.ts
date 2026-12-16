import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { EVENT_SCHEMA_VERSION, EventSchema, parseEvent } from '../src/index.js';
import { event } from './arbitraries.js';

const state = (entry: unknown, schemaVersion = 3) => ({
  schemaVersion,
  id: '4f1c2b7a-9d3e-4a8b-8c1d-2e3f4a5b6c7d',
  ts: '2026-12-17T10:00:00.000Z',
  sessionId: '0e7b5b2a-3f7e-4c1a-9b8e-2d5c6a7f8e91',
  type: 'policy.state',
  policyName: 'support-agent',
  callEventId: null,
  entry,
});

describe('event schema 3 (0.9.1): policy.state', () => {
  it('accepts every kind of policy state entry', () => {
    const entries = [
      { kind: 'first-seen', sinkId: 'outbound-email', arg: 'to', valueHash: 'a'.repeat(64) },
      { kind: 'spend', sinkId: 'refund', arg: 'amount', amount: '45.50' },
      { kind: 'import-done', firstSeen: 3, spend: 0 },
    ];
    for (const e of entries) expect(EventSchema.safeParse(state(e)).success).toBe(true);
  });

  it('rejects a malformed entry, a non-decimal amount and a value in clear', () => {
    expect(
      EventSchema.safeParse(state({ kind: 'spend', sinkId: 'r', arg: 'a', amount: '1e3' })).success,
    ).toBe(false);
    expect(
      EventSchema.safeParse(
        state({ kind: 'first-seen', sinkId: 's', arg: 'to', valueHash: 'lead@example.com' }),
      ).success,
    ).toBe(false);
    expect(EventSchema.safeParse(state({ kind: 'reset' })).success).toBe(false);
  });

  it('is invalid at version 2, which did not have it', () => {
    expect(
      EventSchema.safeParse(state({ kind: 'import-done', firstSeen: 0, spend: 0 }, 2)).success,
    ).toBe(false);
  });

  it('reads every version 2 event as version 3 unchanged', () => {
    fc.assert(
      fc.property(event, (e) => {
        const v2 = { ...e, schemaVersion: 2 };
        expect(parseEvent(JSON.parse(JSON.stringify(v2)))).toEqual({
          ...e,
          schemaVersion: EVENT_SCHEMA_VERSION,
        });
      }),
      { numRuns: 100 },
    );
  });
});
