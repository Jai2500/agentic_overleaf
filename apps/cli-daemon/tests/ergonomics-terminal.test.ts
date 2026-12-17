import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { checkEnvironment, formatEnvironmentReport } from '../src/compiler/env.js';
import { CompilerRunner } from '../src/compiler/runner.js';
import {
  readDaemonPidFile,
  resolveDaemonPidFilePath,
  stopDaemonByPort,
  writeDaemonPidFile,
} from '../src/daemon/pid.js';
import { DaemonServer } from '../src/daemon/server.js';
import { buildTerminalEnv, spawnTerminalSession } from '../src/daemon/terminal.js';

async function writeFakeExecutable(filePath: string, versionOutput: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `#!/bin/sh\necho "${versionOutput}"\n`, 'utf8');
  await fs.chmod(filePath, 0o755);
}

describe('Daemon ergonomics (--tex-bin, condabin discovery, PID/stop, idle-timeout) & opt-in PTY terminal', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('auto-discovers mock TeX binaries via --tex-bin and simulated condabin sibling envs/texenv/bin', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-texbin-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    // 1. Explicit `--tex-bin` discovery
    const customBin = path.join(tmp, 'custom-tex-bin');
    const fakeTectonic = path.join(customBin, 'tectonic');
    await writeFakeExecutable(fakeTectonic, 'Tectonic 0.15.0');

    const envFromFlag = await checkEnvironment({
      extraBinDirs: [customBin],
      envVars: { PATH: '' },
      homeDir: path.join(tmp, 'empty-home'),
      includeDefaultPaths: false,
    });

    expect(envFromFlag.tools.tectonic.available).toBe(true);
    expect(envFromFlag.tools.tectonic.version).toBe('Tectonic 0.15.0');
    expect(envFromFlag.tools.tectonic.path).toBe(fakeTectonic);
    expect(envFromFlag.recommendedEngine).toBe('tectonic');
    expect(formatEnvironmentReport(envFromFlag)).toContain(fakeTectonic);

    // 2. Simulated `.../condabin` on PATH -> auto-discovers `<root>/envs/texenv/bin/pdflatex`
    const condaRoot = path.join(tmp, 'miniconda3');
    const condabinDir = path.join(condaRoot, 'condabin');
    const texenvBin = path.join(condaRoot, 'envs', 'texenv', 'bin');
    await fs.mkdir(condabinDir, { recursive: true });
    const fakePdflatex = path.join(texenvBin, 'pdflatex');
    await writeFakeExecutable(fakePdflatex, 'pdfTeX 3.141592653 (TeX Live 2025)');

    const envFromCondabin = await checkEnvironment({
      envVars: { PATH: condabinDir },
      homeDir: path.join(tmp, 'empty-home'),
      includeDefaultPaths: true,
    });

    expect(envFromCondabin.tools.pdflatex.available).toBe(true);
    expect(envFromCondabin.tools.pdflatex.path).toBe(fakePdflatex);
    expect(envFromCondabin.tools.pdflatex.version).toContain('pdfTeX');
    expect(envFromCondabin.canCompile).toBe(true);
  });

  it('writes/reads PID files, cleans stale PID files, and gracefully stops a live process via stopDaemonByPort()', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-pid-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    // 1. Not running when PID file absent
    const missing = await stopDaemonByPort({ port: 48123, cacheRoot: tmp });
    expect(missing.status).toBe('not_running');

    // 2. Stale PID file cleanup
    await writeDaemonPidFile(
      {
        pid: 99999999,
        port: 48124,
        project_id: 'prj_stale',
        url: 'http://127.0.0.1:48124',
        started_at: new Date().toISOString(),
      },
      tmp,
    );
    expect((await readDaemonPidFile(48124, tmp))?.pid).toBe(99999999);
    const stale = await stopDaemonByPort({ port: 48124, cacheRoot: tmp });
    expect(stale.status).toBe('stale_cleaned');
    expect(await readDaemonPidFile(48124, tmp)).toBeNull();

    // 3. Real process graceful SIGTERM termination (simulating a live colatex daemon cmdline)
    const sleeper = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 10000)', '--', 'colatex', 'daemon'],
      {
        stdio: 'ignore',
      },
    );
    cleanups.push(async () => {
      try {
        sleeper.kill('SIGKILL');
      } catch {
        // already exited
      }
    });
    expect(sleeper.pid).toBeTruthy();

    const pidPath = await writeDaemonPidFile(
      {
        pid: sleeper.pid!,
        port: 48125,
        project_id: 'prj_live',
        url: 'http://127.0.0.1:48125',
        started_at: new Date().toISOString(),
      },
      tmp,
    );
    expect(pidPath).toBe(resolveDaemonPidFilePath(48125, tmp));

    const stopped = await stopDaemonByPort({ port: 48125, cacheRoot: tmp, timeoutMs: 3000 });
    expect(stopped.status).toBe('stopped');
    expect(stopped.pid).toBe(sleeper.pid);
    expect(await readDaemonPidFile(48125, tmp)).toBeNull();
  });

  it('triggers onIdleTimeout only when idle with zero connected WebSocket clients', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-idle-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    let idleTriggeredCount = 0;
    const compiler = new CompilerRunner({
      projectId: 'prj_idle',
      workDir: tmp,
      canonicalOutDir: path.join(tmp, 'out'),
    });

    const daemon = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId: 'prj_idle',
      compiler,
      idleTimeoutMs: 120,
      onIdleTimeout: () => {
        idleTriggeredCount += 1;
      },
    });
    const started = await daemon.start();
    cleanups.push(async () => {
      compiler.dispose();
      await daemon.stop();
    });

    // Connect a WS client right away -> idle timeout must NOT fire while client is connected
    const ws = new WebSocket(`ws://127.0.0.1:${started.port}/ws/events`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    await new Promise((r) => setTimeout(r, 220));
    expect(idleTriggeredCount).toBe(0);

    // Disconnect client -> idle timeout fires cleanly after ~120ms
    ws.close();
    await new Promise((r) => setTimeout(r, 260));
    expect(idleTriggeredCount).toBe(1);
  });

  it('rejects /ws/terminal with 403 when disabled, and runs real interactive PTY commands + resize when enabled', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-pty-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const compiler1 = new CompilerRunner({
      projectId: 'prj_term_off',
      workDir: tmp,
      canonicalOutDir: path.join(tmp, 'out1'),
    });
    const daemonOff = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId: 'prj_term_off',
      compiler: compiler1,
      // terminalEnabled defaults to false
    });
    const startedOff = await daemonOff.start();
    cleanups.push(async () => {
      compiler1.dispose();
      await daemonOff.stop();
    });

    const healthOff = (await (await fetch(`${startedOff.url}/health`)).json()) as {
      terminal_enabled: boolean;
      terminal_cwd: string | null;
    };
    expect(healthOff.terminal_enabled).toBe(false);
    expect(healthOff.terminal_cwd).toBeNull();

    // Upgrading /ws/terminal when disabled must fail with 403
    const rejectStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${startedOff.port}/ws/terminal`);
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.once('open', () => {
        ws.close();
        reject(new Error('Expected 403 rejection, but WebSocket opened'));
      });
      ws.once('error', () => {
        // expected after unexpected-response
      });
    });
    expect(rejectStatus).toBe(403);

    // Now start daemon with opt-in `terminalEnabled: true` (requires pairingToken!)
    const compiler2 = new CompilerRunner({
      projectId: 'prj_term_on',
      workDir: tmp,
      canonicalOutDir: path.join(tmp, 'out2'),
    });
    const ptyPairingToken = 'clp_test_pty_secret_123';
    const daemonOn = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId: 'prj_term_on',
      compiler: compiler2,
      pairingToken: ptyPairingToken,
      terminalEnabled: true,
      terminalCwd: tmp,
    });
    const startedOn = await daemonOn.start();
    cleanups.push(async () => {
      compiler2.dispose();
      await daemonOn.stop();
    });

    const healthOn = (await (
      await fetch(`${startedOn.url}/health`, {
        headers: { 'X-Colatex-Pairing': ptyPairingToken },
      })
    ).json()) as {
      terminal_enabled: boolean;
      terminal_cwd: string | null;
    };
    expect(healthOn.terminal_enabled).toBe(true);
    expect(healthOn.terminal_cwd).toBe(tmp);

    const ws = new WebSocket(
      `ws://127.0.0.1:${startedOn.port}/ws/terminal?cols=90&rows=25&pairing=${ptyPairingToken}`,
    );

    let readyMsg: { pid: number; cwd: string; shell: string; pty: boolean } | null = null;
    let combinedOutput = '';
    let exitMsg: { exitCode: number | null; signal: string | null } | null = null;

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('PTY terminal test timed out')), 8000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as {
          type: string;
          pid?: number;
          cwd?: string;
          shell?: string;
          pty?: boolean;
          data?: string;
          exitCode?: number | null;
          signal?: string | null;
        };
        if (msg.type === 'ready') {
          readyMsg = {
            pid: msg.pid ?? 0,
            cwd: msg.cwd ?? '',
            shell: msg.shell ?? '',
            pty: Boolean(msg.pty),
          };
          ws.send(JSON.stringify({ type: 'resize', cols: 110, rows: 35 }));
          ws.send(JSON.stringify({ type: 'input', data: 'echo COLATEX_PTY_HELLO_123\nexit 0\n' }));
        } else if (msg.type === 'output' && typeof msg.data === 'string') {
          combinedOutput += msg.data;
        } else if (msg.type === 'exit') {
          exitMsg = { exitCode: msg.exitCode ?? null, signal: msg.signal ?? null };
          clearTimeout(timeout);
          resolve();
        }
      });
      ws.once('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });

    expect(readyMsg).not.toBeNull();
    expect(readyMsg!.pid).toBeGreaterThan(0);
    expect(readyMsg!.cwd).toBe(tmp);
    expect(readyMsg!.pty).toBe(true);
    expect(combinedOutput).toContain('COLATEX_PTY_HELLO_123');
    expect(exitMsg).toEqual({ exitCode: 0, signal: null });
  });

  it('strips npm_* env vars and keeps active node on PATH in buildTerminalEnv() and live PTY sessions', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-pty-env-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const nodeBinDir = path.dirname(process.execPath);
    const cleaned = buildTerminalEnv({
      PATH: '/usr/bin:/bin:/usr/bin',
      HOME: '/home/tester',
      CUSTOM_KEEP: 'hello',
      npm_config_prefix: '/some/bad/prefix',
      npm_lifecycle_event: 'colatex',
      npm_execpath: '/usr/lib/node_modules/npm/bin/npm-cli.js',
      npm_package_name: 'colatex',
      INIT_CWD: '/some/dir',
    });

    expect(cleaned.npm_config_prefix).toBeUndefined();
    expect(cleaned.npm_lifecycle_event).toBeUndefined();
    expect(cleaned.npm_execpath).toBeUndefined();
    expect(cleaned.npm_package_name).toBeUndefined();
    expect(cleaned.INIT_CWD).toBeUndefined();
    expect(cleaned.CUSTOM_KEEP).toBe('hello');
    expect(cleaned.HOME).toBe('/home/tester');
    expect(cleaned.TERM).toBe('xterm-256color');
    expect(cleaned.COLORTERM).toBe('truecolor');
    expect(cleaned.LANG).toBe('C.UTF-8');

    const pathParts = (cleaned.PATH ?? '').split(path.delimiter);
    expect(pathParts[0]).toBe(nodeBinDir);
    expect(pathParts.filter((p) => p === '/usr/bin')).toHaveLength(1);

    // Live PTY verification: node -v works and npm_config_prefix is unset even if parent had it
    const session = await spawnTerminalSession({
      cwd: tmp,
      env: {
        npm_config_prefix: '/bad/npm/prefix',
        npm_lifecycle_event: 'colatex',
      },
    });
    cleanups.push(async () => {
      session.kill();
    });

    let output = '';
    const exitPromise = new Promise<{ exitCode: number | null; signal: string | null }>((resolve) => {
      session.onOutput((chunk) => {
        output += chunk;
      });
      session.onExit((info) => resolve(info));
    });

    session.write('echo "PREFIX=${npm_config_prefix:-UNSET}" && node -v && exit 0\n');
    const exitInfo = await exitPromise;

    expect(exitInfo.exitCode).toBe(0);
    expect(output).toContain('PREFIX=UNSET');
    expect(output).toContain(process.version);
  });
});
