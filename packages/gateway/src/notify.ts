import { spawn } from 'node:child_process';
import { win32 } from 'node:path';
import type { Config } from '@sudowall/core';
import type { Logger } from './log.js';

/**
 * Notifications for a call waiting for approval: on the desktop (on by default) and, opt-in, to a
 * webhook such as an ntfy topic for a phone. Both carry only the server and tool names and the
 * approval's deadline, never the call's arguments, and neither is in the decision path: the call
 * waits for a decision in the UI whether or not a notification arrives.
 */
export interface ApprovalNotice {
  approvalId: string;
  server: string;
  tool: string;
  /** Unix ms. */
  expiresAt: number;
}

/** Control and bidirectional-override characters, and length, kept out of notification text. */
function clean(s: string, max = 80): string {
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f]/g, '?');
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export const NOTICE_TITLE = 'SudoWall: approval needed';

export function noticeBody(n: ApprovalNotice, now: number): string {
  const secs = Math.max(0, Math.round((n.expiresAt - now) / 1000));
  return `${clean(n.server)}/${clean(n.tool)} is waiting for your decision in the SudoWall UI (${String(secs)} s).`;
}

export interface DesktopCommand {
  command: string;
  args: string[];
  /** Extra environment: Windows passes the text this way, never inside the script. */
  env: Record<string, string>;
}

/** Shows a toast through Windows PowerShell's registered app id; the text is XML-escaped. */
const WINDOWS_TOAST = [
  "$ErrorActionPreference = 'Stop'",
  '[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
  '[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]',
  '$t = [Security.SecurityElement]::Escape($env:SUDOWALL_NOTICE_TITLE)',
  '$b = [Security.SecurityElement]::Escape($env:SUDOWALL_NOTICE_BODY)',
  '$x = New-Object Windows.Data.Xml.Dom.XmlDocument',
  '$x.LoadXml("<toast><visual><binding template=`"ToastGeneric`"><text>$t</text><text>$b</text></binding></visual></toast>")',
  "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))',
].join('; ');

/** The command that shows a desktop notification on this platform, if there is one. */
export function desktopCommand(
  platform: NodeJS.Platform,
  title: string,
  body: string,
  env: NodeJS.ProcessEnv = process.env,
): DesktopCommand | undefined {
  if (platform === 'linux') {
    return { command: 'notify-send', args: ['--app-name=SudoWall', title, body], env: {} };
  }
  if (platform === 'darwin') {
    // The text goes in as arguments to the script, never into its source.
    return {
      command: '/usr/bin/osascript',
      args: [
        '-e',
        'on run argv',
        '-e',
        'display notification (item 2 of argv) with title (item 1 of argv)',
        '-e',
        'end run',
        title,
        body,
      ],
      env: {},
    };
  }
  if (platform === 'win32') {
    const root = env['SystemRoot'] ?? 'C:\\Windows';
    return {
      // Windows path rules whatever the host, so the command is right wherever it is built.
      command: win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_TOAST],
      env: { SUDOWALL_NOTICE_TITLE: title, SUDOWALL_NOTICE_BODY: body },
    };
  }
  return undefined;
}

/** Best effort: a missing notifier is logged at debug level and changes nothing else. */
export function notifyDesktop(
  n: ApprovalNotice,
  log: Logger,
  now: number,
  platform: NodeJS.Platform = process.platform,
): void {
  const cmd = desktopCommand(platform, NOTICE_TITLE, noticeBody(n, now));
  if (cmd === undefined) return;
  try {
    const child = spawn(cmd.command, cmd.args, {
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ...cmd.env },
    });
    child.on('error', (e) => {
      log.debug('desktop notification unavailable', { error: e.message });
    });
    child.unref();
  } catch (e) {
    log.debug('desktop notification failed', { error: (e as Error).message });
  }
}

export type WebhookConfig = NonNullable<Config['approvals']['webhook']>;

export interface WebhookRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** What is sent for one approval: names and deadline only. */
export function webhookRequest(
  cfg: WebhookConfig,
  n: ApprovalNotice,
  now: number,
  env: NodeJS.ProcessEnv,
): WebhookRequest {
  const headers: Record<string, string> = {};
  if (cfg.authToken !== undefined) {
    const token = env[cfg.authToken.fromEnv];
    if (token === undefined || token === '') {
      throw new Error(`approval webhook token variable ${cfg.authToken.fromEnv} is not set`);
    }
    headers['Authorization'] = token;
  }
  const text = noticeBody(n, now);
  if (cfg.format === 'ntfy') {
    // https://docs.ntfy.sh/publish/: the body is the message; Title, Priority and Tags headers.
    return {
      url: cfg.url,
      headers: {
        ...headers,
        'Content-Type': 'text/plain; charset=utf-8',
        Title: NOTICE_TITLE,
        Priority: 'high',
        Tags: 'warning',
      },
      body: text,
    };
  }
  return {
    url: cfg.url,
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'sudowall.approval.requested',
      approvalId: n.approvalId,
      server: n.server,
      tool: n.tool,
      expiresAt: new Date(n.expiresAt).toISOString(),
      text,
    }),
  };
}

/** Sends the webhook once; failures are logged as warnings and never affect the call. */
export async function notifyWebhook(
  cfg: WebhookConfig,
  n: ApprovalNotice,
  log: Logger,
  now: number,
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const r = webhookRequest(cfg, n, now, env);
    const res = await fetchFn(r.url, {
      method: 'POST',
      headers: r.headers,
      body: r.body,
      redirect: 'error',
      signal: AbortSignal.timeout(cfg.timeoutMs),
    });
    await res.body?.cancel();
    if (!res.ok) {
      log.warn('approval webhook refused', { status: res.status });
      return false;
    }
    return true;
  } catch (e) {
    log.warn('approval webhook failed', { error: (e as Error).message });
    return false;
  }
}
