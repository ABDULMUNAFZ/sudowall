import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { demoPaymentsServer, readDemoDeps } from '../src/demo-deps.js';

const file = (content: unknown) => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-demo-deps-'));
  const p = join(dir, 'demo-deps.json');
  writeFileSync(p, JSON.stringify(content));
  return p;
};

describe('demo packages installed on first use', () => {
  it('accepts exact versions of plainly named packages', () => {
    const deps = { viem: '2.58.13', '@modelcontextprotocol/server': '2.4.0' };
    expect(readDemoDeps(file(deps))).toEqual(deps);
  });

  it.each([
    [{ viem: '^2.58.13' }],
    [{ viem: 'latest' }],
    [{ viem: '2.58.13 || 3' }],
    [{ viem: 'file:../evil' }],
    [{ 'viem --registry=http://evil': '1.0.0' }],
    [{ '../viem': '1.0.0' }],
    [['viem@2.58.13']],
    [null],
  ])('refuses anything but exact versions: %j', (deps) => {
    expect(() => readDemoDeps(file(deps))).toThrow();
  });

  it('runs the built server as it is in the workspace (no pinned file)', () => {
    const server = join(tmpdir(), 'evm-mcp.js');
    expect(
      demoPaymentsServer(server, join(tmpdir(), 'no-such-demo-deps.json'), 'x', () => undefined),
    ).toBe(server);
  });
});
