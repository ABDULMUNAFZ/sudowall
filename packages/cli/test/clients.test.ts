import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyPlan, configFiles, gateSettings, planAll, unwrapEntry } from '../src/protect.js';

const O = { version: '9.9.9', config: '/cfg/config.json', platform: 'linux' as const };

function fake() {
  const home = mkdtempSync(join(tmpdir(), 'sw clients '));
  const project = join(home, 'app');
  const write = (path: string, doc: unknown) => {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, typeof doc === 'string' ? doc : `${JSON.stringify(doc, null, 2)}\n`);
    return path;
  };
  return { home, project, write };
}

describe('VS Code, Windsurf and Gemini CLI', () => {
  it('finds each client in its documented location', () => {
    const files = (c: 'vscode' | 'windsurf' | 'gemini-cli') =>
      configFiles(c, { home: '/h', project: '/p', platform: 'linux', env: {} }).map((f) => f.file);
    // User profile (VS Code's settings docs: ~/.config/Code/User), Copilot user file, workspace.
    expect(files('vscode')).toEqual([
      join('/h', '.config', 'Code', 'User', 'mcp.json'),
      join('/h', '.copilot', 'mcp-config.json'),
      join(resolve('/p'), '.vscode', 'mcp.json'),
    ]);
    expect(files('windsurf')).toEqual([join('/h', '.codeium', 'windsurf', 'mcp_config.json')]);
    expect(files('gemini-cli')).toEqual([
      join('/h', '.gemini', 'settings.json'),
      join(resolve('/p'), '.gemini', 'settings.json'),
    ]);
  });

  it("protects VS Code's `servers` and restores them exactly", () => {
    const { home, project, write } = fake();
    const original = {
      inputs: [],
      servers: {
        playwright: { type: 'stdio', command: 'npx', args: ['-y', '@playwright/mcp@latest'] },
      },
    };
    const file = write(join(project, '.vscode', 'mcp.json'), original);
    const { plans } = planAll(['vscode'], 'protect', { ...O, home, project });
    expect(plans[0]?.servers.map((s) => s.action)).toEqual(['wrap']);
    const plan = plans[0];
    if (plan === undefined) throw new Error('no plan');
    applyPlan(plan);
    const wrapped = JSON.parse(readFileSync(file, 'utf8')) as typeof original;
    const pw = wrapped.servers.playwright as unknown as Record<string, unknown>;
    expect(pw['type']).toBe('stdio');
    expect(gateSettings(pw)).toEqual({ config: '/cfg/config.json' });
    expect(unwrapEntry(pw)).toEqual(original.servers.playwright);

    const status = planAll(['vscode'], 'protect', { ...O, home, project });
    expect(status.plans[0]?.servers.map((s) => s.action)).toEqual(['already']);
    const undo = planAll(['vscode'], 'unprotect', { ...O, home, project });
    const undoPlan = undo.plans[0];
    if (undoPlan === undefined) throw new Error('no plan');
    applyPlan(undoPlan);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(original);
  });

  it('keeps every other Gemini CLI setting and leaves remote servers alone', () => {
    const { home, project, write } = fake();
    write(join(home, '.gemini', 'settings.json'), {
      theme: 'GitHub',
      mcpServers: {
        github: { command: 'github-mcp-server', args: ['stdio'], env: { GITHUB_TOKEN: '$T' } },
        remote: { httpUrl: 'https://mcp.example.com/mcp' },
      },
    });
    const { plans } = planAll(['gemini-cli'], 'protect', { ...O, home, project });
    expect(plans[0]?.servers.map((s) => [s.name, s.action, s.detail])).toEqual([
      ['github', 'wrap', 'github-mcp-server stdio'],
      ['remote', 'invalid', 'remote server: not protected in this client yet'],
    ]);
    const next = JSON.parse(plans[0]?.next ?? '{}') as {
      theme: string;
      mcpServers: { github: { env: object }; remote: object };
    };
    expect(next.theme).toBe('GitHub');
    expect(next.mcpServers.github.env).toEqual({ GITHUB_TOKEN: '$T' });
    expect(next.mcpServers.remote).toEqual({ httpUrl: 'https://mcp.example.com/mcp' });
  });

  it('does not bridge a Windsurf url entry, whose transport it cannot know', () => {
    const { home, project, write } = fake();
    write(join(home, '.codeium', 'windsurf', 'mcp_config.json'), {
      mcpServers: {
        a: { serverUrl: 'https://x.example/mcp' },
        b: { url: 'https://y.example/sse' },
      },
    });
    const { plans } = planAll(['windsurf'], 'protect', { ...O, home, project });
    expect(plans[0]?.servers.every((s) => s.action === 'invalid')).toBe(true);
    expect(plans[0]?.next).toBeUndefined();
  });

  it('skips a VS Code file with comments instead of stopping the other clients', () => {
    const { home, project, write } = fake();
    write(join(project, '.vscode', 'mcp.json'), '{\n  // my servers\n  "servers": {}\n}\n');
    write(join(home, '.cursor', 'mcp.json'), {
      mcpServers: { f: { command: 'node', args: ['s.js'] } },
    });
    const r = planAll(['vscode', 'cursor'], 'protect', { ...O, home, project });
    expect(r.skipped.map((s) => s.client)).toEqual(['vscode']);
    expect(r.plans.map((p) => p.client)).toEqual(['cursor']);
  });
});
