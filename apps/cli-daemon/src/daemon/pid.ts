import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from './sync.js';

export interface DaemonPidRecord {
  pid: number;
  port: number;
  project_id: string;
  url: string;
  started_at: string;
}

export type StopDaemonStatus = 'stopped' | 'not_running' | 'stale_cleaned' | 'timeout';

export interface StopDaemonResult {
  status: StopDaemonStatus;
  pid: number | null;
  port: number;
  pidFile: string;
  message: string;
}

export function resolveDaemonPidFilePath(
  port: number,
  cacheRoot = path.join(os.homedir(), '.cache', 'colatex'),
): string {
  return path.join(path.resolve(cacheRoot), `daemon-${port}.pid`);
}

export async function writeDaemonPidFile(
  record: DaemonPidRecord,
  cacheRoot?: string,
): Promise<string> {
  const pidFile = resolveDaemonPidFilePath(record.port, cacheRoot);
  await atomicWriteFile(pidFile, `${JSON.stringify(record, null, 2)}\n`, {
    mode: 0o600,
    dirMode: 0o700,
  });
  return pidFile;
}

export async function readDaemonPidFile(
  port: number,
  cacheRoot?: string,
): Promise<DaemonPidRecord | null> {
  const pidFile = resolveDaemonPidFilePath(port, cacheRoot);
  try {
    const stat = await fs.lstat(pidFile);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return null;
    }
    const raw = await fs.readFile(pidFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DaemonPidRecord>;
    if (
      typeof parsed.pid === 'number' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.port === 'number'
    ) {
      return {
        pid: parsed.pid,
        port: parsed.port,
        project_id: typeof parsed.project_id === 'string' ? parsed.project_id : '',
        url: typeof parsed.url === 'string' ? parsed.url : `http://127.0.0.1:${parsed.port}`,
        started_at: typeof parsed.started_at === 'string' ? parsed.started_at : '',
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function removeDaemonPidFile(
  port: number,
  cacheRoot?: string,
  expectedPid?: number,
): Promise<void> {
  const pidFile = resolveDaemonPidFilePath(port, cacheRoot);
  try {
    const stat = await fs.lstat(pidFile);
    if (stat.isSymbolicLink()) {
      return;
    }
  } catch {
    return;
  }
  if (expectedPid !== undefined) {
    const existing = await readDaemonPidFile(port, cacheRoot);
    if (existing && existing.pid !== expectedPid) {
      return;
    }
  }
  await fs.rm(pidFile, { force: true });
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

/**
 * Strictly verify that a process cmdline belongs to a CoLaTeX daemon process (never matching
 * bare `node` such as `node server.js`, so PID reuse can never kill unrelated Node servers/tools).
 */
export function isLikelyColatexCmdline(cmdline: string): boolean {
  const normalized = cmdline.replace(/\0+/g, ' ').trim().toLowerCase();
  if (!normalized) return false;
  const hasColatexMarker =
    /\bcolatex\b/.test(normalized) ||
    normalized.includes('cli-daemon') ||
    normalized.includes('@colatex/');
  if (!hasColatexMarker) return false;
  return (
    /\bdaemon\b/.test(normalized) ||
    normalized.includes('cli-daemon') ||
    /(?:^|[\s/\\])colatex(?:\.js|\.mjs|\.cjs)?(?:\s|$)/.test(normalized)
  );
}

/**
 * Best-effort verification on Linux that `pid` still belongs to a `colatex` daemon process
 * (by inspecting `/proc/<pid>/cmdline`) so recycled OS PIDs are never signaled by mistake.
 */
export async function isLikelyColatexProcess(pid: number): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform !== 'linux') return true;
  try {
    const raw = await fs.readFile(`/proc/${pid}/cmdline`);
    return isLikelyColatexCmdline(raw.toString('utf8'));
  } catch {
    // ENOENT/ESRCH (exited) or EACCES (owned by another user) -> never signal
    return false;
  }
}

/**
 * Stop a running CoLaTeX daemon by its loopback port PID file, sending `SIGTERM`,
 * waiting up to `timeoutMs` (default 3000ms) for exit, and cleaning up stale PID files.
 */
export async function stopDaemonByPort(options: {
  port: number;
  cacheRoot?: string;
  timeoutMs?: number;
}): Promise<StopDaemonResult> {
  const { port, cacheRoot, timeoutMs = 3000 } = options;
  const pidFile = resolveDaemonPidFilePath(port, cacheRoot);
  const record = await readDaemonPidFile(port, cacheRoot);

  if (!record) {
    return {
      status: 'not_running',
      pid: null,
      port,
      pidFile,
      message: `No CoLaTeX daemon PID file found for port ${port} (${pidFile}).`,
    };
  }

  if (!isProcessAlive(record.pid)) {
    await removeDaemonPidFile(port, cacheRoot, record.pid);
    return {
      status: 'stale_cleaned',
      pid: record.pid,
      port,
      pidFile,
      message: `Cleaned up stale PID file for port ${port} (PID ${record.pid} was no longer running).`,
    };
  }

  if (!(await isLikelyColatexProcess(record.pid))) {
    await removeDaemonPidFile(port, cacheRoot, record.pid);
    return {
      status: 'stale_cleaned',
      pid: record.pid,
      port,
      pidFile,
      message: `Cleaned up stale PID file for port ${port} (PID ${record.pid} is not a CoLaTeX daemon process; skipped SIGTERM).`,
    };
  }

  try {
    process.kill(record.pid, 'SIGTERM');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ESRCH') {
      await removeDaemonPidFile(port, cacheRoot, record.pid);
      return {
        status: 'stale_cleaned',
        pid: record.pid,
        port,
        pidFile,
        message: `Cleaned up stale PID file for port ${port} (PID ${record.pid} had already exited).`,
      };
    }
    throw err;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(record.pid)) {
      await removeDaemonPidFile(port, cacheRoot, record.pid);
      return {
        status: 'stopped',
        pid: record.pid,
        port,
        pidFile,
        message: `Stopped CoLaTeX daemon on port ${port} (PID ${record.pid}).`,
      };
    }
    await new Promise((r) => setTimeout(r, 50));
  }

  if (!isProcessAlive(record.pid)) {
    await removeDaemonPidFile(port, cacheRoot, record.pid);
    return {
      status: 'stopped',
      pid: record.pid,
      port,
      pidFile,
      message: `Stopped CoLaTeX daemon on port ${port} (PID ${record.pid}).`,
    };
  }

  return {
    status: 'timeout',
    pid: record.pid,
    port,
    pidFile,
    message: `Sent SIGTERM to CoLaTeX daemon on port ${port} (PID ${record.pid}), but it did not exit within ${timeoutMs}ms.`,
  };
}
