import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigSchema } from '@sudowall/core';
import { silentLogger } from '../src/log.js';
import {
  desktopCommand,
  noticeBody,
  notifyWebhook,
  webhookRequest,
  type WebhookConfig,
} from '../src/notify.js';

const NOW = Date.parse('2026-12-17T10:00:00.000Z');
const notice = {
  approvalId: '00000000-0000-4000-8000-0000000000aa',
  server: 'mail',
  tool: 'send_email',
  expiresAt: NOW + 120_000,
};
const hook = (o: Partial<WebhookConfig> & { url: string }): WebhookConfig => ({
  format: 'json',
  timeoutMs: 2_000,
  ...o,
});

describe('approval notice text', () => {
  it('names the server and tool and the time left, nothing else', () => {
    expect(noticeBody(notice, NOW)).toBe(
      'mail/send_email is waiting for your decision in the SudoWall UI (120 s).',
    );
  });

  it('shows control and reordering characters as ? and caps the length', () => {
    const body = noticeBody({ ...notice, tool: `send\u202Eliame\n${'x'.repeat(200)}` }, NOW);
    expect(body).not.toMatch(/[\u202E\n]/);
    expect(body).toContain('send?liame?');
    expect(body.length).toBeLessThan(200);
  });
});

describe('desktop notification commands', () => {
  it('Windows: a toast through Windows PowerShell; the text only in environment variables', () => {
    const c = desktopCommand('win32', 'T"; rm', "B'$(evil)", { SystemRoot: 'C:\\Windows' });
    expect(c?.command).toBe('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    expect(c?.args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-Command']);
    expect(c?.args.join(' ')).not.toContain('evil');
    expect(c?.args.join(' ')).toContain('[Security.SecurityElement]::Escape');
    expect(c?.env).toEqual({ SUDOWALL_NOTICE_TITLE: 'T"; rm', SUDOWALL_NOTICE_BODY: "B'$(evil)" });
  });

  it('macOS: osascript with the text as arguments, not in the script', () => {
    const c = desktopCommand('darwin', 'Title', 'Body "quoted"');
    expect(c?.command).toBe('/usr/bin/osascript');
    expect(c?.args.slice(-2)).toEqual(['Title', 'Body "quoted"']);
    expect(c?.args.filter((a) => a.includes('quoted'))).toHaveLength(1);
  });

  it('Linux: notify-send', () => {
    expect(desktopCommand('linux', 'T', 'B')).toEqual({
      command: 'notify-send',
      args: ['--app-name=SudoWall', 'T', 'B'],
      env: {},
    });
  });

  it('other platforms: none', () => {
    expect(desktopCommand('aix', 'T', 'B')).toBeUndefined();
  });
});

describe('approval webhook', () => {
  it('JSON: names, deadline and text; never the arguments', () => {
    const r = webhookRequest(hook({ url: 'https://hooks.example/x' }), notice, NOW, {});
    expect(r.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(r.body)).toEqual({
      type: 'sudowall.approval.requested',
      approvalId: notice.approvalId,
      server: 'mail',
      tool: 'send_email',
      expiresAt: '2026-12-17T10:02:00.000Z',
      text: noticeBody(notice, NOW),
    });
  });

  it('ntfy: the text as the body, with title, priority and tags headers', () => {
    const r = webhookRequest(
      hook({ url: 'https://ntfy.sh/topic', format: 'ntfy', authToken: { fromEnv: 'NTFY' } }),
      notice,
      NOW,
      { NTFY: 'Bearer tk_test' },
    );
    expect(r.body).toBe(noticeBody(notice, NOW));
    expect(r.headers).toMatchObject({
      Authorization: 'Bearer tk_test',
      Title: 'SudoWall: approval needed',
      Priority: 'high',
      Tags: 'warning',
    });
  });

  it('refuses to send without its token when one is configured', () => {
    expect(() =>
      webhookRequest(
        hook({ url: 'https://x.example', authToken: { fromEnv: 'NOPE' } }),
        notice,
        NOW,
        {},
      ),
    ).toThrow(/NOPE is not set/);
  });

  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  async function server(status: number, location?: string) {
    const got: { method: string; headers: IncomingMessage['headers']; body: string }[] = [];
    const s = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        got.push({
          method: req.method ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString(),
        });
        res.writeHead(status, location === undefined ? {} : { Location: location });
        res.end();
      });
    });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    close = () =>
      new Promise<void>((r) => {
        s.close(() => {
          r();
        });
      });
    return { url: `http://127.0.0.1:${String((s.address() as AddressInfo).port)}/hook`, got };
  }

  it('posts to a real local endpoint', async () => {
    const s = await server(200);
    const ok = await notifyWebhook(
      hook({ url: s.url, format: 'ntfy', authToken: { fromEnv: 'TOK' } }),
      notice,
      silentLogger,
      NOW,
      { TOK: 'Bearer tk_local' },
    );
    expect(ok).toBe(true);
    expect(s.got).toHaveLength(1);
    expect(s.got[0]?.method).toBe('POST');
    expect(s.got[0]?.headers['authorization']).toBe('Bearer tk_local');
    expect(s.got[0]?.headers['title']).toBe('SudoWall: approval needed');
    expect(s.got[0]?.body).toBe(noticeBody(notice, NOW));
  });

  it('a refusal, a redirect or no server is logged and returns false, never throws', async () => {
    const refused = await server(500);
    expect(await notifyWebhook(hook({ url: refused.url }), notice, silentLogger, NOW, {})).toBe(
      false,
    );
    await close?.();
    const redirect = await server(302, 'https://elsewhere.example/');
    expect(await notifyWebhook(hook({ url: redirect.url }), notice, silentLogger, NOW, {})).toBe(
      false,
    );
    await close?.();
    close = undefined;
    expect(
      await notifyWebhook(hook({ url: 'http://127.0.0.1:9/none' }), notice, silentLogger, NOW, {}),
    ).toBe(false);
  });
});

describe('approval webhook config', () => {
  const parse = (webhook: unknown) =>
    ConfigSchema.safeParse({
      schemaVersion: 1,
      upstreams: [{ id: 'a', transport: 'stdio', command: 'x' }],
      approvals: { webhook },
    });

  it('is off unless set', () => {
    const r = ConfigSchema.parse({
      schemaVersion: 1,
      upstreams: [{ id: 'a', transport: 'stdio', command: 'x' }],
    });
    expect(r.approvals.webhook).toBeUndefined();
  });

  it.each([
    'http://ntfy.example/topic',
    'https://user:pass@ntfy.example/topic',
    'https://ntfy.example/topic#x',
    'ftp://ntfy.example/topic',
  ])('refuses %s', (url) => {
    expect(parse({ url }).success).toBe(false);
  });

  it.each(['https://ntfy.sh/my-topic', 'http://127.0.0.1:8080/hook'])('accepts %s', (url) => {
    expect(parse({ url }).success).toBe(true);
  });
});
