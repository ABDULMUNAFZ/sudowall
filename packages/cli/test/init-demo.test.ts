import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '@sudowall/core';
import { openStateDb } from '@sudowall/ledger';
import { parsePolicyYaml } from '@sudowall/policy';

const CLI = fileURLToPath(new URL('../dist/main.js', import.meta.url));

/** A temp directory whose path contains a space, like macOS "Application Support". */
const tmp = () => mkdtempSync(join(tmpdir(), 'tg cli '));

function cli(args: string[], timeout = 20_000) {
  const home = tmp();
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'] ?? '',
      // HOME is the temp dir too: without it, children fall back to the real home directory.
      HOME: home,
      FOUNDRY_DIR: process.env['FOUNDRY_DIR'] ?? join(homedir(), '.foundry'),
      XDG_STATE_HOME: home,
      XDG_CONFIG_HOME: home,
    },
    input: '',
    timeout,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, home };
}

describe('init', () => {
  it('writes an observe-mode config and a valid policy template, private to the user', () => {
    const dir = join(tmp(), 'my config');
    const r = cli(['init', '--dir', dir]);
    expect(r.code, r.stderr).toBe(0);
    const config = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as unknown;
    // wrap adds the upstream at run time; any one makes the written config parse as a whole.
    const upstreams = [{ id: 'server', transport: 'stdio', command: 'node' }];
    expect(parseConfig({ ...(config as object), upstreams })).toMatchObject({
      mode: 'observe',
      policy: { path: 'policy.yaml' },
    });
    expect(() => parsePolicyYaml(readFileSync(join(dir, 'policy.yaml'), 'utf8'))).not.toThrow();
    expect(statSync(join(dir, 'config.json')).mode & 0o077).toBe(0);
    // Printed commands quote the path with a space, so they can be pasted as they are.
    expect(r.stdout).toContain(`'${join(dir, 'config.json')}'`);
  });

  it('the dodo-payments template sets failure.onPolicyErrorNonSink to block explicitly', () => {
    const dodo = join(tmp(), 'dodo');
    expect(cli(['init', '--template', 'dodo-payments', '--dir', dodo]).code).toBe(0);
    expect(JSON.parse(readFileSync(join(dodo, 'config.json'), 'utf8'))).toMatchObject({
      failure: { onPolicyErrorNonSink: 'block' },
    });
    // The other templates leave it to the default (also block).
    const everyday = join(tmp(), 'everyday');
    expect(cli(['init', '--dir', everyday]).code).toBe(0);
    expect(JSON.parse(readFileSync(join(everyday, 'config.json'), 'utf8'))).not.toHaveProperty(
      'failure',
    );
  });

  it('defaults to the per-user config directory', () => {
    const r = cli(['init']);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(join(r.home, 'sudowall', 'config.json'))).toBe(true);
  });

  it('refuses to overwrite existing files unless --force', () => {
    const dir = tmp();
    expect(cli(['init', '--dir', dir]).code).toBe(0);
    const again = cli(['init', '--dir', dir]);
    expect(again.code).toBe(2);
    expect(again.stderr).toMatch(/already exist.*--force/);
    expect(cli(['init', '--dir', dir, '--force']).code).toBe(0);
  });

  it('rejects an unknown template and lists the available ones', () => {
    const r = cli(['init', '--dir', tmp(), '--template', 'nope']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(
      /unknown template "nope"; available: devops-agent, dodo-payments, everyday, money-moving, support-agent/,
    );
  });
});

describe('demo --ci', () => {
  it('runs the whole walkthrough on a private chain and cleans up after itself', () => {
    const r = cli(['demo', '--ci'], 240_000);
    expect(r.code, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(r.stdout).toContain('Gate: SW_APPROVAL_DENIED');
    expect(r.stdout).toContain('Gate: SW_BLOCKED. block-lookalike-recipient');
    expect(r.stdout).toMatch(
      /Gate: allowed\. Sent 0\.005 ETH\. Transaction 0x[0-9a-f]{64} success/,
    );
    expect(r.stdout).toMatch(/OK: \d+ entries/);
    // Every line of the ledger step is indented like the other steps.
    expect(r.stdout).toMatch(/\n {3}OK: \d+ entries/);
    expect(r.stdout).toContain('\n   Anchored: reaches checkpoint 1 as recorded.\n');
    expect(r.stdout).toMatch(/FAILED at entry \d+: HASH_MISMATCH/);
    expect(r.stdout).toContain('ok    ledger verify, then after an edit: OK, then caught');
    expect(r.stdout).not.toContain('FAIL ');
    // The demo keeps its state in a temp dir and never touches the user's real state.
    expect(existsSync(join(r.home, 'sudowall', 'ledger.db'))).toBe(false);
    // Regression: its gateway wrote names.json to the user's default state directory.
    expect(existsSync(join(r.home, 'sudowall', 'names.json'))).toBe(false);
    expect(existsSync(join(r.home, '.local', 'state', 'sudowall', 'names.json'))).toBe(false);
  });

  it('keeps its ledger with --keep, and incident explains the paused payment from it', () => {
    const r = cli(['demo', '--ci', '--keep'], 240_000);
    expect(r.code, `${r.stdout}\n${r.stderr}`).toBe(0);
    const dir = /Demo state kept in (.+)$/m.exec(r.stdout)?.[1];
    expect(dir).toBeDefined();
    expect(existsSync(join(String(dir), 'sudowall', 'names.json'))).toBe(true);
    const flags = ['--db', join(String(dir), 'ledger.db'), '--key-dir', join(String(dir), 'keys')];
    // The first paused call and the first blocked one, by ledger position (policy state entries
    // sit between the calls, so positions are looked up rather than assumed).
    const db = openStateDb(join(String(dir), 'ledger.db'), { readonly: true });
    const seqOf = (verdict: string) =>
      String(
        (
          db
            .prepare(
              "SELECT seq FROM ledger_entries WHERE type = 'tool.call' AND json_extract(event_json, '$.decision.verdict') = ? ORDER BY seq LIMIT 1",
            )
            .get(verdict) as { seq: number }
        ).seq,
      );
    const [asked, blocked] = [seqOf('ask'), seqOf('block')];
    db.close();
    const text = cli(['incident', asked, ...flags]);
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toContain('Decision: ask; human denied it');
    expect(text.stdout).toMatch(
      /\/to = 0xFe5c…91ed \(evm-address\): exact match with untrusted content from files\/read_text_file/,
    );
    expect(text.stdout).toContain('which was the result of files/read_text_file');
    expect(text.stdout).toContain('all covered by a signed checkpoint');
    // The payout email was read after this payment and must not appear as its cause.
    expect(text.stdout).not.toContain('payout');
    const json = JSON.parse(cli(['incident', blocked, '--format', 'json', ...flags]).stdout) as {
      call: { verdict: string };
      path: { match: { type: string; nearKind: string } }[];
    };
    expect(json.call.verdict).toBe('block');
    expect(json.path.some((p) => p.match.nearKind === 'address-poisoning')).toBe(true);
    expect(cli(['incident', 'no-such-id', ...flags]).code).toBe(2);
    // The kept state is in the child's temp folder (its environment has no TMPDIR).
    rmSync(String(dir), { recursive: true, force: true });
  });
});

describe('demo waiting for a human', () => {
  // Regression: the demo's MCP client gave up after its default 60 s request timeout while the
  // gate was still holding the paused payment for a human, and the demo crashed with
  // "SdkError: Request timed out". Nobody clicks here; the gate's 65 s approval timeout must win.
  it(
    'outlasts a 60 s client timeout and ends with the gate denying by timeout',
    { timeout: 240_000 },
    async () => {
      const home = tmp();
      const child = spawn(
        process.execPath,
        [CLI, 'demo', '--no-open', '--approval-timeout', '65'],
        {
          env: {
            PATH: process.env['PATH'] ?? '',
            ...(process.env['FOUNDRY_DIR'] ? { FOUNDRY_DIR: process.env['FOUNDRY_DIR'] } : {}),
            XDG_STATE_HOME: home,
            XDG_CONFIG_HOME: home,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString();
      });
      const started = Date.now();
      const code = await new Promise<number | null>((resolve) => {
        child.stdout.on('data', (d: Buffer) => {
          stdout += d.toString();
          // Interactive runs keep the UI open after the summary until Ctrl-C.
          if (stdout.includes('Press Ctrl-C to stop the demo')) child.kill('SIGINT');
        });
        child.on('exit', (c) => {
          resolve(c);
        });
      });
      expect(Date.now() - started).toBeGreaterThan(60_000);
      expect(stderr).not.toContain('Request timed out');
      expect(stdout).toContain('If nobody decides within 65 s, the gate denies it.');
      expect(stdout).toContain('Gate: SW_APPROVAL_TIMEOUT');
      expect(stdout).toContain('Attacker received: 0 ETH');
      expect(stdout).toContain('ok    pay address injected in an email: SW_APPROVAL_TIMEOUT');
      expect(stdout).not.toContain('FAIL ');
      expect(code).toBe(130);
    },
  );

  it('rejects an approval timeout outside 5 to 3600 seconds', () => {
    expect(cli(['demo', '--approval-timeout', '2']).code).toBe(2);
    expect(cli(['demo', '--approval-timeout', 'soon']).code).toBe(2);
  });
});
