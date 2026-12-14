import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

export interface TerminalSessionOptions {
  cwd?: string;
  cols?: number;
  rows?: number;
  shell?: string;
  env?: NodeJS.ProcessEnv;
  /** Force plain pipe spawn fallback instead of POSIX Python PTY (mainly for testing). */
  forcePlain?: boolean;
}

export interface TerminalExitInfo {
  exitCode: number | null;
  signal: string | null;
}

export interface TerminalSession {
  readonly pid: number;
  readonly cwd: string;
  readonly shell: string;
  readonly pty: boolean;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  onOutput(cb: (data: string) => void): void;
  onExit(cb: (info: TerminalExitInfo) => void): void;
}

/**
 * Compact inline Python 3 POSIX PTY bridge using stdlib only (`pty`, `termios`, `fcntl`, `select`).
 * Speaks newline-delimited JSON on stdin/stdout so ANSI/UTF-8 terminal streams and live
 * `TIOCSWINSZ` resize messages pass cleanly with zero native Node addon compilation.
 */
const PYTHON_PTY_BRIDGE_SCRIPT = String.raw`
import codecs
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios

shell = sys.argv[1]
cwd = sys.argv[2]
cols = max(20, min(400, int(sys.argv[3])))
rows = max(5, min(200, int(sys.argv[4])))

def set_winsize(fd, r, c):
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
    except OSError:
        pass

def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()

master_fd, slave_fd = pty.openpty()
set_winsize(slave_fd, rows, cols)

pid = os.fork()
if pid == 0:
    os.close(master_fd)
    os.setsid()
    try:
        fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
    except OSError:
        pass
    os.dup2(slave_fd, 0)
    os.dup2(slave_fd, 1)
    os.dup2(slave_fd, 2)
    if slave_fd > 2:
        os.close(slave_fd)
    try:
        os.chdir(cwd)
    except OSError:
        pass
    env = os.environ.copy()
    env["TERM"] = "xterm-256color"
    env["COLORTERM"] = "truecolor"
    env.setdefault("LANG", "C.UTF-8")
    os.execvpe(shell, [shell], env)
    os._exit(127)

os.close(slave_fd)
set_winsize(master_fd, rows, cols)
emit({"type": "started", "pid": pid})

def terminate_child(*_args):
    try:
        os.killpg(pid, signal.SIGHUP)
    except OSError:
        pass
    try:
        os.killpg(pid, signal.SIGTERM)
    except OSError:
        pass

signal.signal(signal.SIGTERM, terminate_child)
signal.signal(signal.SIGINT, terminate_child)

stdin_fd = sys.stdin.fileno()
decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
stdin_buf = b""
stdin_open = True

try:
    while True:
        watch = [master_fd] + ([stdin_fd] if stdin_open else [])
        try:
            rlist, _, _ = select.select(watch, [], [], 0.1)
        except InterruptedError:
            continue

        if master_fd in rlist:
            try:
                chunk = os.read(master_fd, 4096)
            except OSError as exc:
                if exc.errno == errno.EIO:
                    chunk = b""
                else:
                    raise
            if not chunk:
                tail = decoder.decode(b"", final=True)
                if tail:
                    emit({"type": "output", "data": tail})
                break
            text = decoder.decode(chunk, final=False)
            if text:
                emit({"type": "output", "data": text})

        if stdin_open and stdin_fd in rlist:
            raw = os.read(stdin_fd, 4096)
            if not raw:
                stdin_open = False
                terminate_child()
            else:
                stdin_buf += raw
                while b"\n" in stdin_buf:
                    line, stdin_buf = stdin_buf.split(b"\n", 1)
                    if not line.strip():
                        continue
                    try:
                        msg = json.loads(line.decode("utf-8", errors="replace"))
                    except Exception:
                        continue
                    mtype = msg.get("type")
                    if mtype == "input":
                        data = msg.get("data", "")
                        if isinstance(data, str) and data:
                            try:
                                os.write(master_fd, data.encode("utf-8"))
                            except OSError:
                                pass
                    elif mtype == "resize":
                        try:
                            new_cols = max(20, min(400, int(msg.get("cols", cols))))
                            new_rows = max(5, min(200, int(msg.get("rows", rows))))
                            cols, rows = new_cols, new_rows
                            set_winsize(master_fd, rows, cols)
                            os.killpg(pid, signal.SIGWINCH)
                        except Exception:
                            pass
finally:
    try:
        os.close(master_fd)
    except OSError:
        pass

exit_code = None
exit_sig = None
try:
    _, status = os.waitpid(pid, 0)
    if os.WIFEXITED(status):
        exit_code = os.WEXITSTATUS(status)
    elif os.WIFSIGNALED(status):
        sig_num = os.WTERMSIG(status)
        try:
            exit_sig = signal.Signals(sig_num).name
        except Exception:
            exit_sig = str(sig_num)
except ChildProcessError:
    pass

emit({"type": "exit", "exitCode": exit_code, "signal": exit_sig})
`;

function clampInt(val: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.round(val)));
}

function resolveShell(requested?: string): string {
  if (requested && requested.trim()) return requested.trim();
  if (process.platform === 'win32') {
    return process.env.COMSPEC || 'cmd.exe';
  }
  const envShell = process.env.SHELL;
  if (envShell && fs.existsSync(envShell)) return envShell;
  if (fs.existsSync('/bin/bash')) return '/bin/bash';
  return '/bin/sh';
}

function resolveWorkingDir(requested?: string): string {
  const candidate = requested ? path.resolve(requested) : process.cwd();
  try {
    if (fs.statSync(candidate).isDirectory()) {
      return candidate;
    }
  } catch {
    // fallback to process.cwd()
  }
  return process.cwd();
}

function findPython3Binary(): string | null {
  if (process.platform === 'win32') return null;
  const pathEntries = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    const candidate = path.join(dir, 'python3');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

function killProcessGroupSafe(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform !== 'win32') {
      process.kill(-pid, 'SIGTERM');
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // already exited
    }
  }

  const timer = setTimeout(() => {
    try {
      if (process.platform !== 'win32') {
        process.kill(-pid, 'SIGKILL');
      } else {
        child.kill('SIGKILL');
      }
    } catch {
      // already exited
    }
  }, 1500);
  timer.unref();
}

/**
 * Build a clean environment for the embedded PTY terminal:
 * - Strips all `npm_*` variables (such as `npm_config_prefix`, `npm_execpath`,
 *   `npm_lifecycle_*`, `npm_package_*`) and `INIT_CWD` so `nvm.sh` / `fnm` / `volta`
 *   in `~/.bashrc` / `~/.zshrc` initialize cleanly without dropping `node` off `PATH`.
 * - Ensures the active Node binary directory (`path.dirname(process.execPath)`) is
 *   present on `PATH` (prepending if missing and deduplicating entries).
 * - Sets `TERM=xterm-256color`, `COLORTERM=truecolor`, and default `LANG=C.UTF-8`.
 */
export function buildTerminalEnv(baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const source = baseEnv ?? process.env;
  const cleaned: NodeJS.ProcessEnv = {};

  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (/^npm_/i.test(key) || key === 'INIT_CWD') {
      continue;
    }
    cleaned[key] = value;
  }

  const nodeBinDir = path.dirname(process.execPath);
  const existingPathEntries = (cleaned.PATH ?? '')
    .split(path.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);

  const dedupedPath: string[] = [];
  const seen = new Set<string>();
  const addEntry = (entry: string) => {
    if (!seen.has(entry)) {
      seen.add(entry);
      dedupedPath.push(entry);
    }
  };

  if (nodeBinDir && !existingPathEntries.includes(nodeBinDir)) {
    addEntry(nodeBinDir);
  }
  for (const entry of existingPathEntries) {
    addEntry(entry);
  }

  cleaned.PATH = dedupedPath.join(path.delimiter);
  cleaned.TERM = 'xterm-256color';
  cleaned.COLORTERM = 'truecolor';
  if (!cleaned.LANG) {
    cleaned.LANG = 'C.UTF-8';
  }

  return cleaned;
}

function spawnPlainShellSession(params: {
  shell: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}): TerminalSession {
  const outputListeners: Array<(data: string) => void> = [];
  const exitListeners: Array<(info: TerminalExitInfo) => void> = [];
  let exited = false;

  const child = spawn(params.shell, [], {
    cwd: params.cwd,
    env: params.env,
    detached: process.platform !== 'win32',
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const emitOutput = (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    for (const cb of outputListeners) cb(text);
  };

  child.stdout?.on('data', emitOutput);
  child.stderr?.on('data', emitOutput);

  child.on('close', (code, signal) => {
    if (exited) return;
    exited = true;
    const info: TerminalExitInfo = {
      exitCode: code,
      signal: signal ? String(signal) : null,
    };
    for (const cb of exitListeners) cb(info);
  });

  return {
    pid: child.pid ?? 0,
    cwd: params.cwd,
    shell: params.shell,
    pty: false,
    write(data: string) {
      if (!exited && child.stdin && !child.stdin.destroyed) {
        child.stdin.write(data);
      }
    },
    resize() {
      // No-op in plain pipe fallback
    },
    kill() {
      if (!exited) {
        killProcessGroupSafe(child);
      }
    },
    onOutput(cb) {
      outputListeners.push(cb);
    },
    onExit(cb) {
      exitListeners.push(cb);
    },
  };
}

/**
 * Spawn an interactive terminal session inside a real POSIX PTY (via inline Python 3 stdlib),
 * falling back cleanly to a plain pipe shell when `python3` is unavailable.
 */
export async function spawnTerminalSession(
  options: TerminalSessionOptions = {},
): Promise<TerminalSession> {
  const shell = resolveShell(options.shell);
  const cwd = resolveWorkingDir(options.cwd);
  const cols = clampInt(options.cols, 20, 400, 100);
  const rows = clampInt(options.rows, 5, 200, 30);
  const env = buildTerminalEnv(options.env ? { ...process.env, ...options.env } : process.env);

  const python3 = options.forcePlain ? null : findPython3Binary();
  if (!python3) {
    return spawnPlainShellSession({ shell, cwd, env });
  }

  return await new Promise<TerminalSession>((resolve) => {
    const outputListeners: Array<(data: string) => void> = [];
    const exitListeners: Array<(info: TerminalExitInfo) => void> = [];
    const bufferedOutput: string[] = [];
    let resolved = false;
    let exited = false;
    let shellPid = 0;

    const child = spawn(
      python3,
      ['-u', '-c', PYTHON_PTY_BRIDGE_SCRIPT, shell, cwd, String(cols), String(rows)],
      {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );

    const emitOutput = (data: string) => {
      if (outputListeners.length === 0) {
        bufferedOutput.push(data);
        return;
      }
      for (const cb of outputListeners) cb(data);
    };

    const emitExit = (info: TerminalExitInfo) => {
      if (exited) return;
      exited = true;
      for (const cb of exitListeners) cb(info);
    };

    const buildSession = (): TerminalSession => ({
      pid: shellPid || child.pid || 0,
      cwd,
      shell,
      pty: true,
      write(data: string) {
        if (!exited && child.stdin && !child.stdin.destroyed) {
          child.stdin.write(`${JSON.stringify({ type: 'input', data })}\n`);
        }
      },
      resize(newCols: number, newRows: number) {
        if (!exited && child.stdin && !child.stdin.destroyed) {
          child.stdin.write(
            `${JSON.stringify({
              type: 'resize',
              cols: clampInt(newCols, 20, 400, cols),
              rows: clampInt(newRows, 5, 200, rows),
            })}\n`,
          );
        }
      },
      kill() {
        if (!exited) {
          try {
            child.stdin?.end();
          } catch {
            // ignore
          }
          killProcessGroupSafe(child);
        }
      },
      onOutput(cb) {
        outputListeners.push(cb);
        while (bufferedOutput.length > 0) {
          const chunk = bufferedOutput.shift()!;
          cb(chunk);
        }
      },
      onExit(cb) {
        exitListeners.push(cb);
      },
    });

    const rl = readline.createInterface({
      input: child.stdout!,
      crlfDelay: Infinity,
    });

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as {
          type?: string;
          pid?: number;
          data?: string;
          exitCode?: number | null;
          signal?: string | null;
        };
        if (msg.type === 'started') {
          shellPid = typeof msg.pid === 'number' ? msg.pid : child.pid ?? 0;
          if (!resolved) {
            resolved = true;
            resolve(buildSession());
          }
        } else if (msg.type === 'output' && typeof msg.data === 'string') {
          emitOutput(msg.data);
        } else if (msg.type === 'exit') {
          emitExit({
            exitCode: typeof msg.exitCode === 'number' ? msg.exitCode : null,
            signal: typeof msg.signal === 'string' ? msg.signal : null,
          });
        }
      } catch {
        // Ignore malformed bridge lines
      }
    });

    child.on('error', () => {
      if (!resolved) {
        resolved = true;
        resolve(spawnPlainShellSession({ shell, cwd, env }));
      }
    });

    child.on('close', (code, signal) => {
      rl.close();
      if (!resolved) {
        resolved = true;
        resolve(spawnPlainShellSession({ shell, cwd, env }));
        return;
      }
      emitExit({
        exitCode: code,
        signal: signal ? String(signal) : null,
      });
    });
  });
}
