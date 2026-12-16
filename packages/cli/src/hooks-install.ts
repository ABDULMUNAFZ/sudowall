import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { withFileLock } from './protect.js';

/**
 * Installs `sudowall hook` in the agents that run tools of their own besides MCP: Claude Code
 * (PreToolUse and PostToolUse in `~/.claude/settings.json`) and Cursor (`~/.cursor/hooks.json`).
 * Formats follow the clients' current hook references (Claude Code hooks reference; Cursor's
 * agent hooks page). SudoWall's own entries are recognised by their command, replaced when
 * they change, and removed by `unprotect`; every other hook is left as it is.
 */

export type HookTarget = 'claude-code' | 'cursor';

/** Seconds a client waits for the hook. A call whose hook times out is blocked (fail closed). */
export const HOOK_TIMEOUT_SECONDS = 30;

/**
 * Claude Code tools checked before they run: everything except MCP tools (gated by `wrap`) and
 * tools that only read local files or keep the agent's to-do list (they would only add latency;
 * their results are still recorded by the PostToolUse hook).
 */
export const CLAUDE_PRE_MATCHER = '^(?!mcp__)(?!(Read|Grep|Glob|LS|TodoWrite|NotebookRead)$).+';
/** Claude Code tools whose results are indexed as provenance (content from outside). */
export const CLAUDE_POST_MATCHER = '^(Bash|BashOutput|WebFetch|WebSearch|Read|Grep|Task|Agent)$';
/** Cursor tools whose results are indexed (`postToolUse`); shell commands are checked first. */
export const CURSOR_POST_MATCHER = '^(Shell|Read|Grep|Task)$';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);

/** How the client starts `sudowall hook`. */
export interface HookRunner {
  /** Exec form (Claude Code): program and arguments, no shell. */
  command: string;
  args: string[];
  /** Shell form (Cursor): one command line. */
  line: string;
  /** True when it starts through npx (several seconds per call). */
  viaNpx: boolean;
}

/** A path for a shell command line: forward slashes and double quotes work in sh, cmd and PowerShell. */
const shellPath = (p: string) => `"${p.replace(/\\/g, '/')}"`;

/**
 * The runner for an installed copy: the node binary and this CLI's script, so a call costs one
 * node start. A copy that npx unpacked into its cache moves and is cleaned up, so then the
 * pinned package runs through npx instead.
 */
export function hookRunner(
  client: HookTarget,
  o: {
    version: string;
    config: string;
    platform?: NodeJS.Platform;
    script?: string | undefined;
    execPath?: string;
  },
): HookRunner {
  const flags = ['hook', client, '--config', o.config];
  let script = o.script;
  try {
    if (script !== undefined) script = realpathSync(script);
  } catch {
    script = undefined;
  }
  const npxCache = script === undefined || script.split(/[\\/]/).includes('_npx');
  if (!npxCache && script !== undefined) {
    return {
      command: o.execPath ?? process.execPath,
      args: [script, ...flags],
      line: `node ${shellPath(script)} hook ${client} --config ${shellPath(o.config)}`,
      viaNpx: false,
    };
  }
  const run = ['-y', `sudowall@${o.version}`, ...flags];
  const win = (o.platform ?? process.platform) === 'win32';
  return {
    command: win ? 'cmd' : 'npx',
    args: win ? ['/c', 'npx', ...run] : run,
    line: `npx -y sudowall@${o.version} hook ${client} --config ${shellPath(o.config)}`,
    viaNpx: true,
  };
}

/** A SudoWall hook entry: it runs `... hook <client> ...` from a sudowall script or package. */
export function isSudoWallHook(h: unknown, client: HookTarget): boolean {
  if (!isObj(h)) return false;
  const parts = [
    ...(typeof h['command'] === 'string' ? h['command'].split(/\s+/) : []),
    ...(Array.isArray(h['args']) ? h['args'].map(String) : []),
  ].map((p) => p.replace(/^"|"$/g, ''));
  const i = parts.indexOf('hook');
  return i !== -1 && parts[i + 1] === client && parts.slice(0, i).some((p) => /sudowall/i.test(p));
}

export interface HookFile {
  client: HookTarget;
  file: string;
  /** null when the file does not exist yet. */
  original: string | null;
  state: 'installed' | 'missing' | 'outdated';
  /** The new text, when protect or unprotect would change the file. */
  next?: string;
}

/** Where the hooks go, and whether the client looks installed (its folder exists). */
export function hookFiles(
  home = homedir(),
): { client: HookTarget; file: string; present: boolean }[] {
  return [
    {
      client: 'claude-code',
      file: join(home, '.claude', 'settings.json'),
      present: existsSync(join(home, '.claude')) || existsSync(join(home, '.claude.json')),
    },
    {
      client: 'cursor',
      file: join(home, '.cursor', 'hooks.json'),
      present: existsSync(join(home, '.cursor')),
    },
  ];
}

/** The entries SudoWall adds, per event. */
function wanted(client: HookTarget, r: HookRunner): Record<string, Json[]> {
  if (client === 'claude-code') {
    const handler = (failClosed: boolean): Json => ({
      type: 'command',
      command: r.command,
      args: r.args,
      timeout: HOOK_TIMEOUT_SECONDS,
      // A hook that cannot start, crashes or times out blocks the call instead of letting it run.
      ...(failClosed ? { onFailure: 'block' } : {}),
    });
    return {
      PreToolUse: [{ matcher: CLAUDE_PRE_MATCHER, hooks: [handler(true)] }],
      PostToolUse: [{ matcher: CLAUDE_POST_MATCHER, hooks: [handler(false)] }],
    };
  }
  return {
    beforeShellExecution: [{ command: r.line, timeout: HOOK_TIMEOUT_SECONDS, failClosed: true }],
    postToolUse: [{ command: r.line, matcher: CURSOR_POST_MATCHER, timeout: HOOK_TIMEOUT_SECONDS }],
  };
}

/** The file's hooks object without SudoWall's entries (empty groups and events dropped). */
function withoutOurs(client: HookTarget, hooks: Json): Json {
  const out: Json = {};
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) {
      out[event] = list;
      continue;
    }
    const kept: unknown[] = [];
    for (const entry of list) {
      if (client === 'claude-code' && isObj(entry) && Array.isArray(entry['hooks'])) {
        const inner = (entry['hooks'] as unknown[]).filter((h) => !isSudoWallHook(h, client));
        if (inner.length > 0) kept.push({ ...entry, hooks: inner });
      } else if (!isSudoWallHook(entry, client)) {
        kept.push(entry);
      }
    }
    if (kept.length > 0) out[event] = kept;
  }
  return out;
}

/** Plans installing (`protect`) or removing (`unprotect`) SudoWall's hooks in one file. Pure. */
export function planHookFile(
  client: HookTarget,
  file: string,
  original: string | null,
  mode: 'protect' | 'unprotect',
  runner: HookRunner,
): HookFile {
  let doc: Json = {};
  if (original !== null && original.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(original);
    } catch (e) {
      throw new Error(
        `${file} is not valid JSON (${(e as Error).message}); fix or remove it first`,
        {
          cause: e,
        },
      );
    }
    if (!isObj(parsed)) throw new Error(`${file} is not a JSON object`);
    doc = parsed;
  }
  const hooks = isObj(doc['hooks']) ? doc['hooks'] : {};
  const others = withoutOurs(client, hooks);
  const add = wanted(client, runner);
  const installed: Json = { ...others };
  for (const [event, entries] of Object.entries(add)) {
    installed[event] = [
      ...(Array.isArray(others[event]) ? (others[event] as unknown[]) : []),
      ...entries,
    ];
  }
  const hasOurs = JSON.stringify(withoutOurs(client, hooks)) !== JSON.stringify(hooks);
  const current = JSON.stringify(hooks) === JSON.stringify(installed);
  const state = current ? 'installed' : hasOurs ? 'outdated' : 'missing';
  const target = mode === 'protect' ? installed : others;
  if (JSON.stringify(target) === JSON.stringify(hooks)) return { client, file, original, state };
  const next: Json = { ...doc };
  if (Object.keys(target).length > 0) next['hooks'] = target;
  else delete next['hooks'];
  if (client === 'cursor' && mode === 'protect' && next['version'] === undefined) {
    next['version'] = 1;
  }
  const indent = original === null ? '  ' : (/^\{\n( +|\t)"/.exec(original)?.[1] ?? '  ');
  return { client, file, original, state, next: `${JSON.stringify(next, null, indent)}\n` };
}

/**
 * Writes a planned hook file: backs up an existing one, creates a new one, refuses if the file
 * changed since it was planned. Returns the backup path, if any.
 */
export function applyHookFile(plan: HookFile, now = new Date()): string | undefined {
  const next = plan.next;
  if (next === undefined) return undefined;
  mkdirSync(dirname(plan.file), { recursive: true });
  if (!existsSync(plan.file)) {
    if (plan.original !== null)
      throw new Error(`${plan.file} was removed while planning; run again.`);
    writeFileSync(plan.file, next, { mode: 0o600, flag: 'wx' });
    return undefined;
  }
  return withFileLock(plan.file, () => {
    const current = readFileSync(plan.file, 'utf8');
    if (current !== plan.original) {
      throw new Error(
        `${plan.file} changed while planning; nothing was written. Run the command again.`,
      );
    }
    const mode = statSync(plan.file).mode & 0o777;
    const backup = `${plan.file}.sudowall-backup-${now.toISOString().replace(/[:.]/g, '-')}`;
    writeFileSync(backup, current, { mode: 0o600 });
    const tmp = join(dirname(plan.file), `.${String(process.pid)}.sudowall.tmp`);
    writeFileSync(tmp, next, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, plan.file);
    return backup;
  });
}

/** Plans the hooks of every client that looks installed. */
export function planHooks(
  mode: 'protect' | 'unprotect',
  o: {
    version: string;
    config: string;
    home?: string;
    script?: string | undefined;
    platform?: NodeJS.Platform;
  },
): HookFile[] {
  const plans: HookFile[] = [];
  for (const f of hookFiles(o.home)) {
    if (!f.present) continue;
    const original = existsSync(f.file) ? readFileSync(f.file, 'utf8') : null;
    plans.push(planHookFile(f.client, f.file, original, mode, hookRunner(f.client, o)));
  }
  return plans;
}
