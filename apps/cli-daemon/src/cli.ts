import crypto from 'node:crypto';
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  DEFAULT_DAEMON_URL,
  TOKEN_PREFIXES,
} from '@colatex/shared';
import { Command } from 'commander';
import {
  checkEnvironment,
  formatEnvironmentReport,
} from './compiler/env.js';
import {
  CompilerRunner,
  type LocalEngineChoice,
  NativeTexDriver,
} from './compiler/runner.js';
import {
  removeDaemonPidFile,
  stopDaemonByPort,
  writeDaemonPidFile,
} from './daemon/pid.js';
import { DaemonServer, type DaemonHealthResponse } from './daemon/server.js';
import { HubClient, ProjectMirror } from './daemon/sync.js';
import { McpStdioBridge } from './mcp-bridge/stdio.js';
import {
  checkProposalWithDaemon,
  openWorkspace,
  proposeWorkspace,
  syncWorkspace,
  uploadWorkspaceAsset,
  type CheckProposalWithDaemonResult,
} from './worktree/bridge.js';

const VALID_ENGINES = new Set<LocalEngineChoice>([
  'auto',
  'latexmk',
  'pdflatex',
  'xelatex',
  'lualatex',
  'tectonic',
]);

function resolveToken(explicitToken?: string, tokenEnv?: string): string | undefined {
  if (explicitToken && explicitToken.trim()) return explicitToken.trim();
  if (tokenEnv && process.env[tokenEnv]) return process.env[tokenEnv];
  return process.env.COLATEX_AGENT_TOKEN ?? process.env.COLATEX_TOKEN;
}

function formatCompileCheckSummary(result: CheckProposalWithDaemonResult): string {
  if (!result.reachable) {
    return '  Compile check: daemon offline — compile unchecked\n';
  }
  if (result.error || !result.report) {
    return `  Compile check: error (${result.error ?? 'missing report'})\n`;
  }
  const report = result.report;
  const badge =
    report.status === 'success' ? 'pass' : report.status === 'warnings' ? 'warn' : 'fail';
  const deltaStr =
    typeof report.page_count_delta === 'number'
      ? ` (delta ${report.page_count_delta >= 0 ? '+' : ''}${report.page_count_delta} pp)`
      : '';
  const pagesStr =
    report.page_count !== null && report.page_count !== undefined
      ? `, ${report.page_count} pp${deltaStr}`
      : '';
  const lines: string[] = [
    `  Compile:       ${badge} (${report.engine}, ${report.duration_ms}ms${pagesStr})`,
  ];
  const notable = report.diagnostics.filter((d) => d.severity === 'error' || d.severity === 'warning');
  for (const d of notable) {
    const loc = d.line ? `${d.path}:${d.line}` : d.path || '<tex>';
    lines.push(`    [${d.severity.toUpperCase()}] ${loc}: ${d.message}`);
    if (d.hint) {
      lines.push(`      hint: ${d.hint}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function collectListOption(val: string, prev: string[]): string[] {
  return [
    ...prev,
    ...val
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  ];
}

export interface CreateCliOptions {
  stdout?: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
}

export function createCliProgram(opts: CreateCliOptions = {}): Command {
  const out = opts.stdout ?? process.stdout;
  const errOut = opts.stderr ?? process.stderr;

  const program = new Command();
  program
    .name('colatex')
    .description(
      'CoLaTeX Local Companion Daemon, MCP stdio Bridge, and Isolated Agent Workspace CLI',
    )
    .version('0.1.0');

  // 1. `colatex daemon`
  program
    .command('daemon')
    .description(
      'Start the loopback-only CoLaTeX local companion daemon (127.0.0.1:47821) for native TeX compilation, SyncTeX, and proposal previews',
    )
    .requiredOption('--hub <url>', 'CoLaTeX Hub Server base URL (e.g. http://127.0.0.1:8443)')
    .requiredOption('--project <id>', 'CoLaTeX project ID (e.g. prj_...)')
    .option('--token <tok>', 'Scoped Bearer token (or set COLATEX_TOKEN / COLATEX_AGENT_TOKEN)')
    .option(
      '--port <port>',
      `Loopback port on ${DEFAULT_DAEMON_HOST}`,
      String(DEFAULT_DAEMON_PORT),
    )
    .option(
      '--engine <engine>',
      'TeX engine (auto|latexmk|pdflatex|xelatex|lualatex|tectonic)',
      'auto',
    )
    .option('--root-tex <file>', 'Root LaTeX entrypoint file', 'main.tex')
    .option(
      '--shell-escape',
      'Opt-in to enable -shell-escape for trusted projects (disabled by default)',
      false,
    )
    .option(
      '--local-only',
      'Do not publish metadata-only CompileReport diagnostics back to Hub Server',
      false,
    )
    .option(
      '--auto-compile',
      'Automatically recompile on live edits (disabled by default; recompile on Ctrl+S / Cmd+S or toggle in UI)',
      false,
    )
    .option('--no-auto-compile', 'Disable automatic recompilation on live edits (default)')
    .option('--pairing-token <tok>', 'Optional X-Colatex-Pairing token (auto-generated if omitted)')
    .option('--no-pairing', 'Disable pairing token requirement on loopback requests')
    .option(
      '--allowed-origin <origin>',
      'Additional allowed browser Origin (repeatable or comma-separated)',
      collectListOption,
      [] as string[],
    )
    .option(
      '--tex-bin <dir>',
      'Additional directory containing TeX binaries (repeatable; also reads COLATEX_TEX_BIN)',
      collectListOption,
      [] as string[],
    )
    .option(
      '--idle-timeout <minutes>',
      'Automatically shut down after N idle minutes with no connected browsers (0 = disabled)',
      '0',
    )
    .option(
      '--enable-terminal',
      'Opt-in to expose a loopback-only local PTY terminal at WS /ws/terminal (disabled by default)',
      false,
    )
    .option(
      '--terminal-cwd <dir>',
      'Default working directory for the opt-in local PTY terminal (defaults to current directory)',
    )
    .option('--cache-dir <dir>', 'Override local project cache directory (default ~/.cache/colatex)')
    .option(
      '--allow-unsandboxed-tectonic',
      'Explicitly allow compiling proposal previews with Tectonic when Linux bwrap confinement is unavailable (unsafe for untrusted proposals)',
      false,
    )
    .option('--no-yjs', 'Disable live Yjs WebSocket mirroring (REST sync only)')
    .action(async (cmdOpts) => {
      const port = Number.parseInt(String(cmdOpts.port), 10);
      if (!Number.isFinite(port) || port < 0 || port > 65535) {
        throw new Error(`Invalid port: ${String(cmdOpts.port)}`);
      }
      const engineChoice = String(cmdOpts.engine) as LocalEngineChoice;
      if (!VALID_ENGINES.has(engineChoice)) {
        throw new Error(
          `Invalid --engine "${engineChoice}". Expected one of: ${Array.from(VALID_ENGINES).join(', ')}`,
        );
      }
      const idleMinutes = Number.parseFloat(String(cmdOpts.idleTimeout ?? '0'));
      if (!Number.isFinite(idleMinutes) || idleMinutes < 0) {
        throw new Error(`Invalid --idle-timeout value: ${String(cmdOpts.idleTimeout)}`);
      }
      const idleTimeoutMs = Math.round(idleMinutes * 60_000);
      const extraBinDirs =
        Array.isArray(cmdOpts.texBin) && cmdOpts.texBin.length > 0
          ? (cmdOpts.texBin as string[])
          : undefined;
      const cacheDir = cmdOpts.cacheDir ? String(cmdOpts.cacheDir) : undefined;

      const terminalEnabled = Boolean(cmdOpts.enableTerminal);
      const terminalCwd = cmdOpts.terminalCwd ? String(cmdOpts.terminalCwd) : process.cwd();
      const pairingToken =
        cmdOpts.pairing === false
          ? undefined
          : (cmdOpts.pairingToken as string | undefined)?.trim() ||
            `clp_${crypto.randomBytes(16).toString('hex')}`;

      if (terminalEnabled && !pairingToken) {
        throw new Error(
          'Security error: --enable-terminal cannot be used with --no-pairing (or an empty pairing token). Provide --pairing-token <tok> or omit --no-pairing.',
        );
      }

      const token = resolveToken(cmdOpts.token);
      const envStatus = await checkEnvironment({ extraBinDirs });

      const hub = new HubClient({
        hubUrl: String(cmdOpts.hub),
        projectId: String(cmdOpts.project),
        token,
      });

      let compiler: CompilerRunner;
      let autoCompile = Boolean(cmdOpts.autoCompile);

      const mirror = new ProjectMirror({
        hub,
        cacheRoot: cmdOpts.cacheDir ? String(cmdOpts.cacheDir) : undefined,
        localOnly: Boolean(cmdOpts.localOnly),
        connectYjs: cmdOpts.yjs !== false,
        onFileChanged: (relPath) => {
          if (autoCompile) {
            compiler.scheduleBuild(relPath);
          }
        },
        onSyncError: (err) => {
          errOut.write(`[colatex daemon] sync warning: ${err.message}\n`);
        },
      });

      compiler = new CompilerRunner({
        projectId: hub.projectId,
        workDir: mirror.paths.workDir,
        canonicalOutDir: mirror.paths.canonicalBuildDir,
        rootTex: String(cmdOpts.rootTex),
        engine: engineChoice,
        shellEscape: Boolean(cmdOpts.shellEscape),
        driver: new NativeTexDriver(async () => envStatus, {
          allowUnsandboxedTectonic: Boolean(cmdOpts.allowUnsandboxedTectonic),
        }),
        fileIdByPath: () => mirror.getFileIdByPath(),
        onReport: async (report) => {
          if (!mirror.localOnly) {
            await mirror.publishDiagnosticsIfEnabled(report);
          }
        },
      });

      try {
        await mirror.start();
        if (cmdOpts.rootTex === 'main.tex' && mirror.getRootTexPath()) {
          compiler.rootTex = mirror.getRootTexPath();
        }
      } catch (err) {
        errOut.write(
          `[colatex daemon] initial Hub sync failed (continuing in local mode): ${err instanceof Error ? err.message : String(err)}\n`,
        );
      }

      let hubOrigin: string | undefined;
      try {
        hubOrigin = new URL(hub.hubUrl).origin;
      } catch {
        hubOrigin = undefined;
      }
      const explicitOrigins = (Array.isArray(cmdOpts.allowedOrigin)
        ? (cmdOpts.allowedOrigin as string[])
        : []
      )
        .map((o) => {
          try {
            return new URL(o).origin;
          } catch {
            return null;
          }
        })
        .filter((o): o is string => o !== null);
      const mergedAllowedOrigins = Array.from(
        new Set([...(hubOrigin ? [hubOrigin] : []), ...explicitOrigins]),
      );
      const allowedOrigins = mergedAllowedOrigins.length > 0 ? mergedAllowedOrigins : undefined;

      let shutdownStarted = false;
      let boundPort = port;
      let daemon!: DaemonServer;

      const shutdown = async (reason?: string) => {
        if (shutdownStarted) return;
        shutdownStarted = true;
        out.write(
          `\nShutting down CoLaTeX Companion Daemon${reason ? ` (${reason})` : ''}...\n`,
        );
        compiler.dispose();
        mirror.stop();
        await daemon.stop().catch(() => undefined);
        await removeDaemonPidFile(boundPort, cacheDir, process.pid).catch(() => undefined);
        process.exit(0);
      };

      daemon = new DaemonServer({
        host: DEFAULT_DAEMON_HOST,
        port,
        projectId: hub.projectId,
        compiler,
        pairingToken,
        allowedOrigins,
        localOnly: Boolean(cmdOpts.localOnly),
        autoCompile,
        onAutoCompileChange: (enabled) => {
          autoCompile = enabled;
        },
        idleTimeoutMs,
        onIdleTimeout: () => shutdown(`idle for ${idleMinutes}m`),
        terminalEnabled,
        terminalCwd,
        environment: envStatus,
        materializeProposal: (proposalId, inlineFiles) =>
          mirror.materializeProposal(proposalId, inlineFiles),
        beforeCanonicalBuild: async () => {
          await mirror.refreshManifestAssets().catch((err) => {
            errOut.write(
              `[colatex daemon] manifest asset refresh warning: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          });
        },
      });

      const started = await daemon.start();
      boundPort = started.port;
      const pidFile = await writeDaemonPidFile(
        {
          pid: process.pid,
          port: started.port,
          project_id: hub.projectId,
          url: started.url,
          started_at: new Date().toISOString(),
        },
        cacheDir,
      );

      out.write(`CoLaTeX Companion Daemon listening on ${started.url}\n`);
      out.write(`  Project:        ${hub.projectId}\n`);
      out.write(`  Root TeX:       ${compiler.rootTex}\n`);
      out.write(`  Engine:         ${engineChoice} (recommended: ${envStatus.recommendedEngine})\n`);
      out.write(`  Auto-compile:   ${autoCompile ? 'enabled' : 'disabled (on-save / Ctrl+S)'}\n`);
      out.write(`  Shell escape:   ${compiler.shellEscape ? 'ENABLED (opt-in)' : 'disabled (-no-shell-escape)'}\n`);
      out.write(`  Terminal PTY:   ${terminalEnabled ? `ENABLED (cwd: ${terminalCwd})` : 'disabled (opt-in via --enable-terminal)'}\n`);
      if (idleTimeoutMs > 0) {
        out.write(`  Idle timeout:   ${idleMinutes} min\n`);
      }
      out.write(`  Local-only:     ${mirror.localOnly ? 'yes' : 'no'}\n`);
      out.write(`  Workspace dir:  ${mirror.paths.workDir}\n`);
      out.write(`  PID file:       ${pidFile} (PID ${process.pid})\n`);
      if (pairingToken) {
        out.write(`  Pairing token:  ${pairingToken}\n`);
      }

      // Kick off initial compile asynchronously
      void compiler.triggerCanonicalBuild();

      process.once('SIGINT', () => void shutdown('SIGINT'));
      process.once('SIGTERM', () => void shutdown('SIGTERM'));
    });

  // 1b. `colatex stop`
  program
    .command('stop')
    .description('Gracefully stop a running CoLaTeX Companion Daemon using its PID file')
    .option('--port <port>', 'Daemon loopback port', String(DEFAULT_DAEMON_PORT))
    .option('--cache-dir <dir>', 'Override local daemon cache directory (default ~/.cache/colatex)')
    .option('--json', 'Output structured JSON', false)
    .action(async (cmdOpts) => {
      const port = Number.parseInt(String(cmdOpts.port), 10);
      if (!Number.isFinite(port) || port < 1 || port > 65535) {
        throw new Error(`Invalid port: ${String(cmdOpts.port)}`);
      }
      const res = await stopDaemonByPort({
        port,
        cacheRoot: cmdOpts.cacheDir ? String(cmdOpts.cacheDir) : undefined,
      });
      if (cmdOpts.json) {
        out.write(`${JSON.stringify(res, null, 2)}\n`);
      } else {
        out.write(`${res.message}\n`);
      }
      if (res.status === 'timeout') {
        process.exitCode = 1;
      }
    });

  // 2. `colatex mcp-stdio`
  program
    .command('mcp-stdio')
    .description(
      'Run a JSON-RPC stdio <-> Streamable HTTP /mcp proxy for legacy or stdio-only MCP harnesses',
    )
    .option('--hub <url>', 'CoLaTeX Hub Server base URL')
    .option('--server <url>', 'Alias for --hub')
    .requiredOption('--project <id>', 'CoLaTeX project ID')
    .option('--token <tok>', 'Scoped agent Bearer token')
    .option('--token-env <var>', 'Environment variable holding Bearer token', 'COLATEX_AGENT_TOKEN')
    .action(async (cmdOpts) => {
      const hubUrl = (cmdOpts.hub ?? cmdOpts.server) as string | undefined;
      if (!hubUrl) {
        throw new Error('Either --hub <url> or --server <url> is required.');
      }
      const token = resolveToken(cmdOpts.token, cmdOpts.tokenEnv);
      const bridge = new McpStdioBridge({
        hubUrl,
        projectId: String(cmdOpts.project),
        token,
        errorOutput: errOut,
      });
      await bridge.start();
    });

  // 3. `colatex workspace open`
  const workspaceCmd = program
    .command('workspace')
    .description('Adapter B: Isolated local filesystem workspace bridge for CLI/file-editing agents');

  workspaceCmd
    .command('open')
    .description(
      'Sync canonical project files into an isolated local workspace with read-only .colatex/ sidecars, .colatex/HARNESS.md, CLAUDE.md, and .mcp.json',
    )
    .requiredOption('--hub <url>', 'CoLaTeX Hub Server base URL')
    .requiredOption('--project <id>', 'CoLaTeX project ID')
    .option('--token <tok>', 'Scoped Bearer token')
    .option('--dir <path>', 'Target local directory path (defaults to ~/.colatex/workspaces/<project>/<id>)')
    .option('--watch', 'Watch local edits and auto-publish/update an isolated Proposal', false)
    .option('--title <title>', 'Default proposal title when using --watch')
    .option('--rationale <rationale>', 'Default proposal rationale when using --watch')
    .option('--proposal-id <id>', 'Bind workspace to an existing proposal ID')
    .option('--no-mcp-config', 'Skip writing .mcp.json in the workspace directory')
    .option('--json', 'Output structured JSON', false)
    .action(async (cmdOpts) => {
      const token = resolveToken(cmdOpts.token);
      if (token && !token.startsWith(TOKEN_PREFIXES.AGENT)) {
        errOut.write(
          'Note: this token is a human session token, so proposals will be attributed to you. To attribute edits to your agent (e.g. "Claude · You"), mint a colatex_agt_... token in Connect Agent.\n',
        );
      }
      const result = await openWorkspace({
        hubUrl: String(cmdOpts.hub),
        projectId: String(cmdOpts.project),
        token,
        dir: cmdOpts.dir ? String(cmdOpts.dir) : undefined,
        watch: Boolean(cmdOpts.watch),
        defaultTitle: cmdOpts.title ? String(cmdOpts.title) : undefined,
        defaultRationale: cmdOpts.rationale ? String(cmdOpts.rationale) : undefined,
        proposalId: cmdOpts.proposalId ? String(cmdOpts.proposalId) : undefined,
        writeMcpConfig: cmdOpts.mcpConfig !== false,
        onAutoProposed: (proposal) => {
          out.write(
            `[colatex workspace] auto-published proposal ${proposal.id} (rev ${proposal.revision_number}, status=${proposal.status})\n`,
          );
        },
        onWatchError: (err) => {
          errOut.write(`[colatex workspace] watch error: ${err.message}\n`);
        },
      });

      if (cmdOpts.json) {
        out.write(
          `${JSON.stringify({ dir: result.dir, metadata: result.metadata, syncedFiles: result.syncedFiles, sidecarFiles: result.sidecarFiles, harnessFiles: result.harnessFiles }, null, 2)}\n`,
        );
      } else {
        out.write(`Opened isolated CoLaTeX workspace at: ${result.dir}\n`);
        out.write(`  Project:       ${result.metadata.project_id}\n`);
        out.write(`  Base revision: ${result.metadata.base_revision_id ?? 'none'}\n`);
        out.write(`  Synced files:  ${result.syncedFiles.length}\n`);
        out.write(`  Sidecars:      ${result.sidecarFiles.join(', ')}\n`);
        out.write(`  Harness files: ${result.harnessFiles.join(', ')}\n`);
        if (result.watcher) {
          out.write('Watching for edits (Ctrl+C to stop)...\n');
          await new Promise<void>((resolve) => {
            const stop = async () => {
              await result.watcher?.stop();
              resolve();
            };
            process.once('SIGINT', () => void stop());
            process.once('SIGTERM', () => void stop());
          });
        } else {
          out.write(
            `Next: cd "${result.dir}" and launch any agent (claude / codex / opencode / aider), or publish manually:\n  colatex propose --dir "${result.dir}" --title "..." --rationale "..."\n`,
          );
        }
      }
    });

  workspaceCmd
    .command('sync')
    .description(
      'Refresh .colatex/ sidecars (status.json, diagnostics.json, comments.json, discussions.md, CONFLICTS.md) without clobbering local edits',
    )
    .requiredOption('--dir <path>', 'Path to local workspace created by `colatex workspace open`')
    .option('--hub <url>', 'Override Hub Server URL from .colatex/workspace.json')
    .option('--project <id>', 'Override project ID from .colatex/workspace.json')
    .option('--token <tok>', 'Scoped Bearer token (falls back to .colatex/token)')
    .option('--json', 'Output structured JSON', false)
    .action(async (cmdOpts) => {
      const token = resolveToken(cmdOpts.token);
      const result = await syncWorkspace({
        dir: String(cmdOpts.dir),
        hubUrl: cmdOpts.hub ? String(cmdOpts.hub) : undefined,
        projectId: cmdOpts.project ? String(cmdOpts.project) : undefined,
        token,
      });

      if (cmdOpts.json) {
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }

      out.write(`Synced CoLaTeX workspace in ${result.dir}\n`);
      out.write(`  Project:        ${result.projectId}\n`);
      out.write(`  Rebased:        ${result.rebased ? 'yes' : 'no'}\n`);
      if (result.clearedTerminalProposalId) {
        out.write(`  Cleared closed: ${result.clearedTerminalProposalId}\n`);
      }
      if (result.updatedFiles.length > 0) {
        out.write(`  Updated files:  ${result.updatedFiles.join(', ')}\n`);
      }
      if (result.failedFiles.length > 0) {
        out.write(`  Failed files:   ${result.failedFiles.join(', ')} (base revision preserved)\n`);
      }
      out.write(`  Sidecars:       ${result.updatedSidecars.join(', ')}\n`);
      out.write(
        `  Conflicts:      ${result.conflictedFiles.length > 0 ? `${result.conflictedFiles.join(', ')} (see .colatex/CONFLICTS.md)` : result.hasConflicts ? 'yes (see .colatex/CONFLICTS.md)' : 'none'}\n`,
      );
    });

  // 4. `colatex propose`
  program
    .command('propose')
    .description(
      'Diff local workspace edits against the base snapshot and publish/update an isolated Proposal on the Hub',
    )
    .requiredOption('--dir <path>', 'Path to local workspace created by `colatex workspace open`')
    .option('--title <title>', 'Proposal title (required when creating a new proposal)')
    .option('--rationale <rationale>', 'Mandatory rationale explaining why these edits are needed')
    .option('--proposal-id <id>', 'Existing proposal ID to update instead of creating a new one')
    .option('--new', 'Force creating a brand-new proposal instead of updating the active proposal', false)
    .option('--hub <url>', 'Override Hub Server URL from .colatex/workspace.json')
    .option('--project <id>', 'Override project ID from .colatex/workspace.json')
    .option('--token <tok>', 'Scoped Bearer token')
    .option('--no-verify', 'Skip automatic local-daemon compile verification after proposing')
    .option('--daemon-url <url>', 'Local companion daemon URL for compile verification', DEFAULT_DAEMON_URL)
    .option('--pairing-token <tok>', 'Optional X-Colatex-Pairing token for local daemon')
    .option('--json', 'Output structured JSON', false)
    .action(async (cmdOpts) => {
      const token = resolveToken(cmdOpts.token);
      const result = await proposeWorkspace({
        dir: String(cmdOpts.dir),
        title: cmdOpts.title ? String(cmdOpts.title) : undefined,
        rationale: cmdOpts.rationale ? String(cmdOpts.rationale) : undefined,
        proposalId: cmdOpts.proposalId ? String(cmdOpts.proposalId) : undefined,
        forceNew: Boolean(cmdOpts.new),
        hubUrl: cmdOpts.hub ? String(cmdOpts.hub) : undefined,
        projectId: cmdOpts.project ? String(cmdOpts.project) : undefined,
        token,
        verifyWithDaemon: cmdOpts.verify !== false,
        daemonUrl: cmdOpts.daemonUrl ? String(cmdOpts.daemonUrl) : undefined,
        daemonPairingToken: cmdOpts.pairingToken ? String(cmdOpts.pairingToken) : undefined,
      });

      if (cmdOpts.json) {
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }

      if (result.skipped) {
        out.write('No local file or figure changes detected relative to base snapshot. Nothing proposed.\n');
        return;
      }

      if (result.rebasedFromTerminalProposalId) {
        out.write(
          `Auto-rebased workspace onto latest main (cleared terminal proposal ${result.rebasedFromTerminalProposalId}).\n`,
        );
      }

      if (result.proposal) {
        out.write(
          `Proposal ${result.action}: ${result.proposal.id} (${result.proposal.git_ref})\n`,
        );
        out.write(`  Status:        ${result.proposal.status} / mergeability=${result.proposal.mergeability}\n`);
        out.write(`  Changed files: ${result.changedFiles.join(', ')}\n`);
      }
      if (result.uploadedAssets.length > 0) {
        out.write(`  Uploaded figs: ${result.uploadedAssets.join(', ')}\n`);
      }
      if (result.compileCheck) {
        out.write(formatCompileCheckSummary(result.compileCheck));
      }
    });

  // 4c. `colatex check`
  program
    .command('check')
    .description(
      'Compile-verify the active Proposal via the running local CoLaTeX Companion Daemon and report diagnostics',
    )
    .requiredOption('--dir <path>', 'Path to local workspace created by `colatex workspace open`')
    .option('--proposal-id <id>', 'Proposal ID to verify (defaults to active proposal in .colatex/workspace.json)')
    .option('--daemon-url <url>', 'Local companion daemon URL', DEFAULT_DAEMON_URL)
    .option('--pairing-token <tok>', 'Optional X-Colatex-Pairing token for local daemon')
    .option('--json', 'Output structured JSON', false)
    .action(async (cmdOpts) => {
      const result = await checkProposalWithDaemon({
        dir: String(cmdOpts.dir),
        proposalId: cmdOpts.proposalId ? String(cmdOpts.proposalId) : undefined,
        daemonUrl: cmdOpts.daemonUrl ? String(cmdOpts.daemonUrl) : undefined,
        pairingToken: cmdOpts.pairingToken ? String(cmdOpts.pairingToken) : undefined,
      });

      if (cmdOpts.json) {
        out.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        out.write(`Proposal compile verification: ${result.proposalId} (via ${result.daemonUrl})\n`);
        out.write(formatCompileCheckSummary(result));
      }

      if (!result.reachable || result.error || result.report?.status === 'failed') {
        process.exitCode = 1;
      }
    });

  // 4b. `colatex upload`
  program
    .command('upload')
    .description(
      'Upload a local figure/plot asset (.png, .jpg, .svg, .eps, vector .pdf) to Hub blob storage and register it in the project',
    )
    .argument('<localFile>', 'Path to local figure/plot file')
    .requiredOption('--dir <path>', 'Path to local workspace created by `colatex workspace open`')
    .option('--as <projectPath>', 'Target path in project (e.g. figures/plot.pdf)')
    .option('--hub <url>', 'Override Hub Server URL from .colatex/workspace.json')
    .option('--project <id>', 'Override project ID from .colatex/workspace.json')
    .option('--token <tok>', 'Scoped Bearer token (falls back to .colatex/token)')
    .option('--json', 'Output structured JSON', false)
    .action(async (localFile: string, cmdOpts) => {
      const token = resolveToken(cmdOpts.token);
      const result = await uploadWorkspaceAsset({
        dir: String(cmdOpts.dir),
        localFile,
        asPath: cmdOpts.as ? String(cmdOpts.as) : undefined,
        hubUrl: cmdOpts.hub ? String(cmdOpts.hub) : undefined,
        projectId: cmdOpts.project ? String(cmdOpts.project) : undefined,
        token,
      });

      if (cmdOpts.json) {
        out.write(`${JSON.stringify(result, null, 2)}\n`);
        return;
      }

      out.write(`Uploaded binary asset: ${result.path}\n`);
      out.write(`  SHA-256:   ${result.sha256}\n`);
      out.write(`  MIME type: ${result.mimeType} (${result.sizeBytes} bytes)\n`);
    });

  // 5. `colatex check-env`
  program
    .command('check-env')
    .description(
      'Detect installed local TeX engines (latexmk, pdflatex, xelatex, lualatex, biber, bibtex, tectonic) and git',
    )
    .option(
      '--tex-bin <dir>',
      'Additional directory containing TeX binaries (repeatable; also reads COLATEX_TEX_BIN)',
      collectListOption,
      [] as string[],
    )
    .option('--json', 'Output structured JSON', false)
    .action(async (cmdOpts) => {
      const extraBinDirs =
        Array.isArray(cmdOpts.texBin) && cmdOpts.texBin.length > 0
          ? (cmdOpts.texBin as string[])
          : undefined;
      const env = await checkEnvironment({ extraBinDirs });
      if (cmdOpts.json) {
        out.write(`${JSON.stringify(env, null, 2)}\n`);
      } else {
        out.write(`${formatEnvironmentReport(env)}\n`);
      }
    });

  // 6. `colatex status`
  program
    .command('status')
    .description('Check local CoLaTeX Companion Daemon status and TeX toolchain readiness')
    .option('--port <port>', 'Daemon loopback port', String(DEFAULT_DAEMON_PORT))
    .option('--pairing-token <tok>', 'Optional X-Colatex-Pairing token')
    .option(
      '--tex-bin <dir>',
      'Additional directory containing TeX binaries (repeatable; also reads COLATEX_TEX_BIN)',
      collectListOption,
      [] as string[],
    )
    .option('--json', 'Output structured JSON', false)
    .action(async (cmdOpts) => {
      const port = Number.parseInt(String(cmdOpts.port), 10);
      const extraBinDirs =
        Array.isArray(cmdOpts.texBin) && cmdOpts.texBin.length > 0
          ? (cmdOpts.texBin as string[])
          : undefined;
      const env = await checkEnvironment({ extraBinDirs });
      const daemonUrl = `http://${DEFAULT_DAEMON_HOST}:${port}/health`;
      let daemonHealth: DaemonHealthResponse | null = null;
      let daemonError: string | null = null;

      try {
        const headers: Record<string, string> = {};
        if (cmdOpts.pairingToken) {
          headers['X-Colatex-Pairing'] = String(cmdOpts.pairingToken);
        }
        const res = await fetch(daemonUrl, { headers });
        if (res.ok) {
          daemonHealth = (await res.json()) as DaemonHealthResponse;
        } else {
          daemonError = `HTTP ${res.status}`;
        }
      } catch (err) {
        daemonError = err instanceof Error ? err.message : String(err);
      }

      if (cmdOpts.json) {
        out.write(
          `${JSON.stringify({ daemon: daemonHealth, daemon_running: Boolean(daemonHealth), daemon_error: daemonError, environment: env }, null, 2)}\n`,
        );
        return;
      }

      if (daemonHealth) {
        out.write(`Daemon:      RUNNING at http://${daemonHealth.host}:${daemonHealth.port}\n`);
        out.write(`Project:     ${daemonHealth.project_id} (root: ${daemonHealth.root_tex})\n`);
        out.write(`Last build:  ${daemonHealth.latest_build_id ?? 'none'}\n`);
      } else {
        out.write(`Daemon:      OFFLINE on ${DEFAULT_DAEMON_HOST}:${port} (${daemonError ?? 'unreachable'})\n`);
      }
      out.write('\n');
      out.write(`${formatEnvironmentReport(env)}\n`);
    });

  return program;
}
