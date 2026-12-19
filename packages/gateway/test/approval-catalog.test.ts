import { describe, expect, it } from 'vitest';
import { ApprovalCatalog } from '../src/approval-catalog.js';

const echo = { name: 'echo', description: 'Read one', inputSchema: { type: 'object' } };
const listed = { tools: [echo] };

describe('catalog evidence for a waiting call', () => {
  it('does not reattach an approval after a confirmed disappearance and return', () => {
    const catalog = new ApprovalCatalog();
    catalog.begin()(listed);
    const original = catalog.bind('echo');
    catalog.begin()({ tools: [] });
    catalog.begin()(listed);
    expect(original()).toBe(false);
    expect(catalog.bind('echo')()).toBe(true);
  });

  it('preserves direct calls only until the first discovery activity', () => {
    const catalog = new ApprovalCatalog();
    const direct = catalog.bind('echo');
    expect(direct()).toBe(true);
    catalog.invalidate();
    expect(direct()).toBe(false);
    catalog.begin()(listed);
    expect(direct()).toBe(false);
  });

  it('cannot splice a late reply into a newer chain with the same cursor', () => {
    const catalog = new ApprovalCatalog();
    catalog.begin()(listed);
    const current = catalog.bind('echo');
    catalog.begin()({ tools: [], nextCursor: 'a' });
    const first = catalog.begin('a');
    catalog.begin()({ tools: [], nextCursor: 'a' });
    expect(first(listed)).toBe(false);
    expect(current()).toBe(false);
    catalog.begin('a')(listed);
    expect(current()).toBe(true);
  });

  it.each([
    { tools: [echo, echo] },
    { tools: [echo], _meta: { 'app.1mcp/capability-pagination': { complete: false } } },
    { tools: [echo], _meta: { 'app.1mcp/capability-pagination': { partial: true } } },
    { tools: [null] },
    { tools: [echo], nextCursor: 9 },
    { tools: [echo], nextCursor: 'a' },
    { tools: [{ ...echo, description: true }] },
  ])('cannot confirm a pending grant on an invalid final page %#', (tail) => {
    const catalog = new ApprovalCatalog();
    catalog.begin()(listed);
    const current = catalog.bind('echo');
    catalog.begin()({ tools: [], nextCursor: 'a' });
    expect(catalog.begin('a')(tail)).toBe(false);
    expect(current()).toBe(false);
  });
});
