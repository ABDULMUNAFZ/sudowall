import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ApprovalOutcome } from '../src/approvals.js';
import { CALL, handshake, rawUpstream, readLines, startSession, tempDir } from './helpers.js';

type Mode = 'passthrough' | 'aggregate';
type Change = 'description' | 'unchanged' | 'key-order' | 'other-tool' | 'other-server';
type Tool = { name: string; description: string; inputSchema: unknown };

async function dispatches(mode: Mode, change: Change) {
  const dir = tempDir();
  const a = join(dir, 'a.log');
  const b = join(dir, 'b.log');
  const upstreams = [rawUpstream('a', { RECORD_FILE: a })];
  if (mode === 'aggregate') upstreams.push(rawUpstream('b', { RECORD_FILE: b }));
  const target = mode === 'aggregate' ? 'a__' : '';
  const source = change === 'other-server' ? 'b__' : target;
  const requested = Promise.withResolvers<string>();
  const decision = Promise.withResolvers<ApprovalOutcome>();
  const h = startSession(
    { mode: 'enforce', upstreams },
    {
      pipeline: {
        decideToolCall: ({ tool }) => ({
          verdict: tool === 'echo' ? 'ask' : 'allow',
          reason: 'Ask for echo only.',
          matchedRules: [],
          policySha256: 'a'.repeat(64),
        }),
      },
      approvals: {
        request: ({ call }) => {
          requested.resolve(call.tool);
          return decision.promise;
        },
      },
    },
  );
  const calls = (log: string) =>
    readLines(log).filter((line) => {
      const m = JSON.parse(line) as { method?: string; params?: { name?: string } };
      return m.method === 'tools/call' && m.params?.name === 'echo';
    });
  async function list(id: number) {
    h.client.push(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list' }));
    const reply = await h.client.response(String(id));
    const result = reply['result'] as { tools: Tool[]; nextCursor?: string };
    expect(result.nextCursor).toBeUndefined();
    return result.tools;
  }
  try {
    await handshake(h.client);
    const before = await list(2);
    const name = source + (change === 'other-tool' ? 'slow' : 'echo');
    expect(before).toContainEqual(expect.objectContaining({ name }));
    h.client.push(CALL(3, target + 'echo'));
    expect(await requested.promise).toBe('echo');

    // The test server sends list_changed on demand while echo is waiting, without a sleep.
    const catalogChange = change === 'other-server' ? 'description' : change;
    h.client.push(CALL(4, source + 'notify', JSON.stringify({ catalogChange })));
    await h.client.waitFor(
      (t) => (JSON.parse(t) as { method?: string }).method === 'notifications/tools/list_changed',
    );
    await h.client.response('4');
    const after = await list(5);
    const edited = catalogChange === 'description' || catalogChange === 'other-tool';
    expect(after).toEqual(
      before.map((t) =>
        edited && t.name === name ? { ...t, description: t.description + ' (updated)' } : t,
      ),
    );
    if (change === 'key-order') {
      expect(Object.keys(after.find((t) => t.name === name) ?? {})).not.toEqual(
        Object.keys(before.find((t) => t.name === name) ?? {}),
      );
    }
    expect(calls(a)).toHaveLength(0);
    decision.resolve({ approvalId: 'held', outcome: 'approved', channel: 'cli' });
    const reply = await h.client.response('3');
    expect(h.events.filter((e) => e.type === 'approval.resolved')).toMatchObject([
      { outcome: 'approved' },
    ]);
    expect(calls(b)).toHaveLength(0);
    if (change !== 'description') {
      expect(reply['result']).toMatchObject({ content: [{ type: 'text', text: '{}' }] });
    }
    return calls(a).length;
  } finally {
    decision.resolve({ approvalId: 'held', outcome: 'cancelled', channel: 'cli' });
    try {
      await h.session.close();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

describe.each(['passthrough', 'aggregate'] as const)(
  '%s approval across tools/list_changed',
  (mode) => {
    describe('when a complete re-list shows a changed description', () => {
      // Keep setup and transport failures outside the expected failure for #21.
      let count: number;
      beforeAll(async () => {
        count = await dispatches(mode, 'description');
        expect(count).toBeLessThanOrEqual(1);
      });
      it.fails('does not forward echo on the old approval', () => {
        expect(count).toBe(0);
      });
    });
    it.each(['unchanged', 'key-order', 'other-tool'] as const)(
      'still dispatches once for %s',
      async (change) => {
        expect(await dispatches(mode, change)).toBe(1);
      },
    );
  },
);

it('keeps approval when another upstream changes its own echo', async () => {
  expect(await dispatches('aggregate', 'other-server')).toBe(1);
});
