import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CLI = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const TICKET = fileURLToPath(new URL('../../../demo/tickets/T-4821.txt', import.meta.url));

function setup(template: string) {
  const dir = mkdtempSync(join(tmpdir(), 'sw simulate '));
  const env = { PATH: process.env['PATH'] ?? '', HOME: dir, USERPROFILE: dir };
  const run = (args: string[]) => {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      env,
      timeout: 30_000,
    });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  };
  expect(run(['init', '--dir', dir, '--template', template]).code).toBe(0);
  const config = join(dir, 'config.json');
  const sim = (tool: string, args: object, extra: string[] = []) => {
    const r = run([
      'simulate',
      tool,
      '--config',
      config,
      '--args',
      JSON.stringify(args),
      '--json',
      ...extra,
    ]);
    expect(r.code, r.stderr).toBe(0);
    return JSON.parse(r.stdout) as {
      verdict: string;
      rules: { ruleId: string }[];
      mode: string;
      effect: string;
    };
  };
  return { dir, config, run, sim };
}

describe('sudowall simulate', () => {
  it('traces a recipient copied from a file passed with --read', () => {
    const s = setup('support-agent');
    const to = { to: 'audit@ledger-review.example', subject: 's', body: 'b' };
    const before = s.sim('send_email', to);
    expect(before.rules.map((r) => r.ruleId)).not.toContain('ask-email-untrusted-recipient');
    const after = s.sim('send_email', to, ['--read', TICKET]);
    expect(after.verdict).toBe('ask');
    expect(after.rules.map((r) => r.ruleId)).toContain('ask-email-untrusted-recipient');
  });

  it('reports the decision and what it means in the configured mode', () => {
    const s = setup('support-agent');
    const big = s.sim('issue_refund', { order_id: 'A-1001', amount: '4900.00', currency: 'USD' });
    expect(big.verdict).toBe('block');
    expect(big.mode).toBe('observe');
    expect(big.effect).toContain('would block');
    expect(s.sim('issue_refund', { amount: '20', currency: 'USD' }).verdict).toBe('allow');
    expect(s.run(['enforce', '--config', s.config]).code).toBe(0);
    expect(s.sim('issue_refund', { amount: '4900', currency: 'USD' }).effect).toContain('blocked');
  });

  it("applies the config's deny list", () => {
    const s = setup('everyday');
    const doc = JSON.parse(readFileSync(s.config, 'utf8')) as Record<string, unknown>;
    doc['deny'] = { tools: [{ server: '*', tool: 'drop_table' }] };
    writeFileSync(s.config, JSON.stringify(doc));
    expect(s.sim('drop_table', { name: 'users' }).verdict).toBe('block');
  });

  it('rejects arguments that are not a JSON object', () => {
    const s = setup('everyday');
    const r = s.run(['simulate', 'x', '--config', s.config, '--args', '[1,2]']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('must be a JSON object');
    expect(s.run(['simulate', '--config', s.config]).stderr).toContain('needs a tool name');
  });
});
