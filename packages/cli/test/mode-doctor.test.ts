import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { effectiveMode, readMode, writeMode } from '../src/mode.js';
import { gateSettings, wrapEntry } from '../src/protect.js';

const CLI = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'sw mode '));

function starter(dir: string, mode?: string, extra: Record<string, unknown> = {}) {
  mkdirSync(dir, { recursive: true });
  const config = join(dir, 'config.json');
  writeFileSync(
    config,
    `${JSON.stringify({ schemaVersion: 1, ...(mode === undefined ? {} : { mode }), policy: { path: 'policy.yaml' }, ...extra }, null, 2)}\n`,
  );
  writeFileSync(
    join(dir, 'policy.yaml'),
    'schema: sudowall/policy@1\nname: test\nversion: 1\ndefaults:\n  sink: ask\n  other: allow\nrules: []\n',
  );
  return config;
}

const cli = (args: string[], home: string) => {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'] ?? '',
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, 'Roaming'),
      LOCALAPPDATA: join(home, 'Local'),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_STATE_HOME: join(home, '.state'),
    },
    timeout: 20_000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
};

describe('reading the mode', () => {
  it('treats a missing "mode" as observe and never guesses on a bad value', () => {
    const dir = tmp();
    expect(readMode(starter(dir))).toMatchObject({ kind: 'ok', mode: 'observe' });
    writeFileSync(join(dir, 'config.json'), '{"mode":"enforcing"}');
    expect(readMode(join(dir, 'config.json'))).toMatchObject({ kind: 'invalid' });
    writeFileSync(join(dir, 'config.json'), '{not json');
    expect(readMode(join(dir, 'config.json')).kind).toBe('invalid');
    expect(readMode(join(dir, 'nope.json')).kind).toBe('missing');
  });

  it('writeMode changes only "mode" and keeps every other field', () => {
    const config = starter(tmp(), 'observe', { approvals: { timeoutMs: 120000 } });
    writeMode(config, 'enforce');
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({
      schemaVersion: 1,
      mode: 'enforce',
      policy: { path: 'policy.yaml' },
      approvals: { timeoutMs: 120000 },
    });
  });

  it("a gate's --mode flag wins over its config; an unreadable config is unknown, not safe", () => {
    const config = starter(tmp(), 'observe');
    const o = { version: '9.9.9', config, platform: 'linux' as const };
    const wrapped = wrapEntry({ command: 'node', args: ['server.js'] }, o);
    expect(gateSettings(wrapped)).toEqual({ config });
    expect(effectiveMode(gateSettings(wrapped), '/elsewhere.json')).toBe('observe');
    writeMode(config, 'enforce');
    expect(effectiveMode(gateSettings(wrapped), '/elsewhere.json')).toBe('enforce');
    expect(effectiveMode({ config, mode: 'observe' }, config)).toBe('observe');
    expect(effectiveMode({ config: join(tmp(), 'gone.json') }, config)).toBe('unknown');
    // Windows form: cmd /c npx ...
    const win = wrapEntry({ command: 'node', args: ['s.js'] }, { ...o, platform: 'win32' });
    expect(gateSettings(win)).toEqual({ config });
    // The upstream's own --mode after `--` is not the gate's.
    const own = wrapEntry({ command: 'tool', args: ['--mode', 'enforce'] }, o);
    expect(gateSettings(own)).toEqual({ config });
  });
});

describe('sudowall enforce / observe / doctor (CLI)', () => {
  it('enforce refuses a broken policy and changes nothing', () => {
    const home = tmp();
    const config = starter(join(home, 'cfg'), 'observe');
    writeFileSync(join(home, 'cfg', 'policy.yaml'), 'version: 1\nrules: [oops\n');
    const r = cli(['enforce', '--config', config], home);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('enforcement was not turned on');
    expect(readMode(config)).toMatchObject({ mode: 'observe' });
  });

  it('enforce without a config says how to create one', () => {
    const home = tmp();
    const r = cli(['enforce', '--config', join(home, 'none.json')], home);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('no config file');
  });

  it('enforce then observe flips the mode and reminds to restart', () => {
    const home = tmp();
    const config = starter(join(home, 'cfg'), 'observe');
    const on = cli(['enforce', '--config', config], home);
    expect(on.code, on.stderr).toBe(0);
    expect(on.stdout).toContain('Mode is now ENFORCE');
    expect(readMode(config)).toMatchObject({ mode: 'enforce' });
    const off = cli(['observe', '--config', config], home);
    expect(off.stdout).toContain('Mode is now OBSERVE');
    expect(off.stdout).toContain('blocks nothing');
    expect(readMode(config)).toMatchObject({ mode: 'observe' });
  });

  it('doctor fails on a missing config with the fix, and passes a healthy setup', () => {
    const home = tmp();
    const missing = cli(['doctor', '--config', join(home, 'none.json')], home);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toMatch(/FAIL {2}Config/);
    expect(missing.stdout).toContain('fix: npx -y sudowall setup');

    const config = starter(join(home, 'cfg'), 'enforce');
    const ok = cli(['doctor', '--json', '--config', config], home);
    expect(ok.code, ok.stdout).toBe(0);
    const report = JSON.parse(ok.stdout) as {
      ok: boolean;
      checks: { name: string; level: string; detail: string }[];
    };
    expect(report.ok).toBe(true);
    expect(report.checks.map((c) => c.name)).toEqual(
      expect.arrayContaining(['Node.js', 'Config', 'Policy', 'Mode', 'Ledger']),
    );
  });

  it('doctor reports a config the gate would reject', () => {
    const home = tmp();
    const config = starter(join(home, 'cfg'), 'observe', { approvals: { timeoutMs: 'soon' } });
    const r = cli(['doctor', '--config', config], home);
    expect(r.code).toBe(1);
    expect(r.stdout).toMatch(/FAIL {2}Config/);
  });
});
