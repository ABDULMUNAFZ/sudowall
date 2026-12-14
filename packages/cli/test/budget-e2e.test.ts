import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';
import { ApprovalStore } from '@sudowall/gateway';
import { openStateDb } from '@sudowall/ledger';
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { demoAssets } from '../src/assets.js';
import { nextPending } from '../src/demo.js';
import { writeQuickDemoConfig } from '../src/quick-demo.js';

const CLI = fileURLToPath(new URL('../dist/main.js', import.meta.url));

interface Result {
  isError?: boolean;
  _meta?: Record<string, unknown>;
}
const ruleIds = (r: Result) =>
  (r._meta?.['sudowall/decision'] as { ruleIds?: string[] } | undefined)?.ruleIds ?? [];

async function gateway(stateDir: string, configPath: string) {
  const client = new Client({ name: 'budget-test', version: '0.0.0' });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [CLI, 'serve', '--config', configPath, '--log-level', 'error'],
      env: {
        ...getDefaultEnvironment(),
        XDG_STATE_HOME: stateDir,
        ...(process.platform === 'win32' ? { LOCALAPPDATA: stateDir } : {}),
      },
    }),
  );
  return client;
}

describe('daily refund budget through the gateway (support-agent policy)', () => {
  it('counts executed refunds across calls and gateway restarts, and pauses past 200 USD', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'sw-budget-e2e-'));
    const files = writeQuickDemoConfig(stateDir, demoAssets(), 5);
    const refund = (c: Client, amount: string) =>
      c.callTool({
        name: 'issue_refund',
        arguments: { order_id: 'A-1002', amount, currency: 'USD' },
      }) as Promise<Result>;
    const deny = async () => {
      const p = await nextPending(files.dbPath);
      const db = openStateDb(files.dbPath);
      try {
        new ApprovalStore(db).resolve(p.id, 'denied', p.argumentsSha256, 'cli', Date.now());
      } finally {
        db.close();
      }
    };

    let c = await gateway(stateDir, files.configPath);
    try {
      for (let i = 0; i < 4; i++) expect((await refund(c, '45.00')).isError).toBeFalsy(); // 180
      const fifth = refund(c, '45.00'); // 225 > 200
      await deny();
      const r = await fifth;
      expect(r.isError).toBe(true);
      expect(ruleIds(r)).toContain('ask-refunds-over-daily-budget');
    } finally {
      await c.close();
    }

    // A new gateway process reads the same history: the denied refund was not counted.
    c = await gateway(stateDir, files.configPath);
    try {
      expect((await refund(c, '20.00')).isError).toBeFalsy(); // 200, not over
      const over = refund(c, '0.01');
      await deny();
      expect(ruleIds(await over)).toContain('ask-refunds-over-daily-budget');
    } finally {
      await c.close();
    }
  }, 90_000);

  it('counts refunds still in flight: five sent at once cannot all pass the 200 USD budget', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'sw-budget-par-'));
    // A 5-second approval timeout (the minimum): the paused refund is denied when it runs out.
    const files = writeQuickDemoConfig(stateDir, demoAssets(), 5);
    const c = await gateway(stateDir, files.configPath);
    try {
      const results = await Promise.all(
        Array.from(
          { length: 5 },
          () =>
            c.callTool({
              name: 'issue_refund',
              arguments: { order_id: 'A-1003', amount: '45.00', currency: 'USD' },
            }) as Promise<Result>,
        ),
      );
      const ran = results.filter((r) => r.isError !== true);
      expect(ran).toHaveLength(4); // 180 USD; the fifth would make 225
      const stopped = results.filter((r) => r.isError === true);
      expect(stopped).toHaveLength(1);
      expect(ruleIds(stopped[0] ?? {})).toContain('ask-refunds-over-daily-budget');
    } finally {
      await c.close();
    }
  }, 90_000);
});
