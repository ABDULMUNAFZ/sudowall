#!/usr/bin/env node
// The `sudowall` command. It checks the Node.js version before it loads the rest of SudoWall:
// static imports are loaded before a module's own code runs, so the check cannot live in
// main.ts. Keep this file and node-version.ts free of other static imports.
import { nodeVersionProblem } from './node-version.js';

const problem = nodeVersionProblem(process.version);
if (problem !== undefined) {
  process.stderr.write(`${problem}\n`);
  process.exit(1);
}

const argv = process.argv.slice(2);
if (argv[0] === 'hook') {
  // Runs before and after every built-in tool call of a coding agent: load only what it needs.
  try {
    const { values, positionals } = (await import('node:util')).parseArgs({
      args: argv.slice(1),
      allowPositionals: true,
      options: { config: { type: 'string' } },
    });
    const { hookCommand } = await import('./hook-cmd.js');
    process.exitCode = await hookCommand(
      positionals.length === 1 ? positionals[0] : undefined,
      values.config === undefined ? {} : { config: values.config },
    );
  } catch (e) {
    // Exit 2 blocks the call in both Claude Code and Cursor: a hook that cannot run fails closed.
    process.stderr.write(
      `SudoWall hook failed, so the call was stopped: ${(e as Error).message}\n`,
    );
    process.exitCode = 2;
  }
} else {
  const { run } = await import('./main.js');
  run(argv);
}
