#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createCliProgram } from './cli.js';

export const CLI_DAEMON_PACKAGE_NAME = '@colatex/cli-daemon';

export * from './cli.js';
export * from './compiler/env.js';
export * from './compiler/synctex.js';
export * from './compiler/runner.js';
export * from './daemon/sync.js';
export * from './daemon/pid.js';
export * from './daemon/terminal.js';
export * from './daemon/server.js';
export * from './mcp-bridge/stdio.js';
export * from './worktree/bridge.js';

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const resolvedEntry = pathToFileURL(realpathSync(entry)).href;
    return import.meta.url === resolvedEntry;
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  const program = createCliProgram();
  program.parseAsync(process.argv).catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = 1;
  });
}
