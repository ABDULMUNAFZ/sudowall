import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { quickDemoPolicy } from '../src/quick-demo.js';
import { demoAssets } from '../src/assets.js';

const CLI = fileURLToPath(new URL('../dist/main.js', import.meta.url));

function home() {
  const h = mkdtempSync(join(tmpdir(), 'sw setup '));
  const env = {
    PATH: process.env['PATH'] ?? '',
    HOME: h,
    USERPROFILE: h,
    APPDATA: join(h, 'Roaming'),
    LOCALAPPDATA: join(h, 'Local'),
    XDG_CONFIG_HOME: join(h, '.config'),
    XDG_STATE_HOME: join(h, '.state'),
    SystemRoot: process.env['SystemRoot'] ?? '',
  };
  const run = (args: string[], timeout = 30_000) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, timeout });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  return { h, run };
}

describe('sudowall demo --quick', () => {
  it('pauses the exfiltration, blocks the big refund, allows the real work, catches the edit', () => {
    const { run } = home();
    const r = run(['demo', '--quick', '--ci'], 120_000);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Gate: SW_APPROVAL_DENIED. Customer records that left: 0.');
    expect(r.stdout).toContain('Gate: SW_BLOCKED. block-refund-above-hard-limit');
    expect(r.stdout).toContain('Money refunded: 0 USD.');
    expect(r.stdout).toContain('Refunded 25.00 USD on order A-1001.');
    expect(r.stdout).toMatch(/HASH_MISMATCH/);
    expect(r.stdout).not.toContain('FAIL ');
  }, 150_000);

  it('builds its policy from the shipped support-agent template', () => {
    const p = quickDemoPolicy(demoAssets().supportTemplate);
    expect(p).toContain("values: ['support-lead@northwind.example']");
    expect(p).toContain('name: support-agent-demo');
  });
});

describe('sudowall setup', () => {
  it('creates the config with the chosen template, protects every server, and can enforce', () => {
    const { h, run } = home();
    const project = join(h, 'proj');
    mkdirSync(join(h, '.cursor'), { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(
      join(h, '.cursor', 'mcp.json'),
      `${JSON.stringify({ mcpServers: { helpdesk: { command: 'npx', args: ['-y', 'helpdesk-mcp'] } } }, null, 2)}\n`,
    );
    const r = run([
      'setup',
      '--template',
      'support-agent',
      '--enforce',
      '--offline',
      '--project',
      project,
    ]);
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('Step 1 of 3');
    expect(r.stdout).toContain('"support-agent" policy');
    expect(r.stdout).toContain('Mode is now ENFORCE');
    const cursor = JSON.parse(readFileSync(join(h, '.cursor', 'mcp.json'), 'utf8')) as {
      mcpServers: { helpdesk: { args: string[] } };
    };
    expect(cursor.mcpServers.helpdesk.args).toContain('wrap');

    const status = run(['status', '--project', project]);
    expect(status.stdout).toMatch(/1 protected \(enforce\), 0 watching only/);

    const again = run(['setup', '--template', 'everyday', '--offline', '--project', project]);
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('was not applied: the config exists');
    expect(again.stdout).toContain('Nothing to change.');
  });

  it('rejects an unknown template before changing anything', () => {
    const { run } = home();
    const r = run(['setup', '--template', 'nope']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('unknown template');
  });
});
