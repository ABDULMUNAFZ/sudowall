import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Event } from '@sudowall/core';
import { MemorySink } from '../src/sinks.js';
import type { ApprovalOutcome } from '../src/approvals.js';
import { CALL, handshake, rawUpstream, readLines, startSession, tempDir } from './helpers.js';

type Mode = 'passthrough' | 'aggregate';
type Change = 'description' | 'unchanged' | 'key-order' | 'other-tool' | 'other-server';
type Listing =
  'single' | 'echo-last' | 'fail-tail' | 'notify-only' | 'during-write' | 'during-refresh';
type Tool = { name: string; description: string; inputSchema: unknown };

// Record the decision, then pause its acknowledgement until the new list arrives.
class HeldResolution extends MemorySink {
  readonly recorded = Promise.withResolvers<undefined>();
  readonly release = Promise.withResolvers<undefined>();

  override async write(event: Event) {
    await super.write(event);
    if (event.type === 'approval.resolved') {
      this.recorded.resolve(undefined);
      await this.release.promise;
    }
  }
}

async function checkDispatch(mode: Mode, change: Change, listing: Listing = 'single') {
  const dir = tempDir();
  const a = join(dir, 'a.log');
  const b = join(dir, 'b.log');
  const paged = listing === 'echo-last' || listing === 'fail-tail';
  const upstreams = [
    rawUpstream('a', { RECORD_FILE: a, ...(paged && { CATALOG_PAGES: listing }) }),
  ];
  if (mode === 'aggregate') upstreams.push(rawUpstream('b', { RECORD_FILE: b }));
  const target = mode === 'aggregate' ? 'a__' : '';
  const source = change === 'other-server' ? 'b__' : target;
  const requested = Promise.withResolvers<string>();
  const decision = Promise.withResolvers<ApprovalOutcome>();
  const approve = () => {
    decision.resolve({ approvalId: 'held', outcome: 'approved', channel: 'cli' });
  };
  const held = listing === 'during-write' ? new HeldResolution() : undefined;
  const releaseList = Promise.withResolvers<undefined>();
  const h = startSession(
    { mode: 'enforce', upstreams },
    {
      ...(held && { sink: held }),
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
    const tools = result.tools;
    // Aggregate collects upstream pages itself. In passthrough the client walks the cursor.
    if (paged && mode === 'passthrough') {
      expect(result.nextCursor).toBe('second');
      const params = { cursor: result.nextCursor };
      h.client.push(JSON.stringify({ jsonrpc: '2.0', id: id + 10, method: 'tools/list', params }));
      const tail = await h.client.response(String(id + 10));
      if (listing === 'fail-tail' && id === 5) {
        expect(tail['error']).toMatchObject({ code: -32000 });
      } else {
        const last = tail['result'] as { tools: Tool[]; nextCursor?: string };
        expect(last.nextCursor).toBeUndefined();
        tools.push(...last.tools);
      }
    } else {
      expect(result.nextCursor).toBeUndefined();
    }
    if (paged) {
      const tails = readLines(a).filter((line) => {
        const m = JSON.parse(line) as { method?: string; params?: { cursor?: string } };
        return m.method === 'tools/list' && m.params?.cursor === 'second';
      });
      expect(tails).toHaveLength(id === 2 ? 1 : 2);
    }
    return tools;
  }
  try {
    await handshake(h.client);
    const before = await list(2);
    const name = source + (change === 'other-tool' ? 'slow' : 'echo');
    expect(before).toContainEqual(expect.objectContaining({ name }));
    h.client.push(CALL(3, target + 'echo'));
    expect(await requested.promise).toBe('echo');
    if (held) {
      approve();
      await held.recorded.promise;
    }
    if (listing === 'during-refresh') {
      // Hold the old reply until the client has seen list_changed and requested a fresh list.
      const up = h.session.upstreams[0];
      if (!up) throw new Error('missing upstream a');
      const request = up.request.bind(up);
      const captured = Promise.withResolvers<undefined>();
      vi.spyOn(up, 'request').mockImplementationOnce(async (...args) => {
        const reply = await request(...args);
        captured.resolve(undefined);
        await releaseList.promise;
        return reply;
      });
      h.client.push('{"jsonrpc":"2.0","id":6,"method":"tools/list"}');
      await captured.promise;
    }

    // The test server sends list_changed on demand while echo is waiting, without a sleep.
    const catalogChange = change === 'other-server' ? 'description' : change;
    h.client.push(CALL(4, source + 'notify', JSON.stringify({ catalogChange })));
    await h.client.waitFor(
      (t) => (JSON.parse(t) as { method?: string }).method === 'notifications/tools/list_changed',
    );
    await h.client.response('4');
    if (listing !== 'notify-only') {
      const fresh = list(5);
      if (listing === 'during-refresh') {
        releaseList.resolve(undefined);
        await h.client.response('6');
      }
      const after = await fresh;
      if (listing !== 'fail-tail') {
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
      }
    }
    expect(calls(a)).toHaveLength(0);
    if (held) held.release.resolve(undefined);
    else approve();
    const reply = await h.client.response('3');
    const blocked =
      change === 'description' || listing === 'notify-only' || listing === 'fail-tail';
    expect(calls(a)).toHaveLength(blocked ? 0 : 1);
    expect(calls(b)).toHaveLength(0);
    expect(h.events.filter((e) => e.type === 'approval.resolved')).toMatchObject([
      { outcome: 'approved', resultingAction: blocked && !held ? 'block' : 'allow' },
    ]);
    if (blocked) {
      expect(reply['result']).toMatchObject({ isError: true });
      expect(h.events.filter((e) => e.type === 'tool.result' && e.tool === 'echo')).toMatchObject([
        { outcome: 'blocked' },
      ]);
    } else {
      expect(reply['result']).toMatchObject({ content: [{ type: 'text', text: '{}' }] });
    }
  } finally {
    releaseList.resolve(undefined);
    held?.release.resolve(undefined);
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
    it.each(['single', 'echo-last'] as const)(
      'blocks a changed description (%s)',
      async (listing) => {
        await checkDispatch(mode, 'description', listing);
      },
    );
    it('rechecks after the approval write, immediately before sending', async () => {
      await checkDispatch(mode, 'description', 'during-write');
    });
    it.each(['notify-only', 'fail-tail'] as const)(
      'blocks until discovery completes (%s)',
      async (listing) => {
        await checkDispatch(mode, 'unchanged', listing);
      },
    );
    it('still dispatches once for an unchanged tool on page two', async () => {
      await checkDispatch(mode, 'unchanged', 'echo-last');
    });
    it.each(['unchanged', 'key-order', 'other-tool'] as const)(
      'still dispatches once for %s',
      async (change) => {
        await checkDispatch(mode, change);
      },
    );
  },
);

it('keeps approval when another upstream changes its own echo', async () => {
  await checkDispatch('aggregate', 'other-server');
});

it('refreshes again after a mid-list change and blocks the pending approval', async () => {
  await checkDispatch('aggregate', 'description', 'during-refresh');
});
