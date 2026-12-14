import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal as XTerm, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {
  Terminal as TerminalIcon,
  X,
  RefreshCw,
  Trash2,
  Copy,
  Check,
  ShieldCheck,
  Play,
} from 'lucide-react';
import {
  TERMINAL_HEIGHT_DEFAULT,
  useWorkspaceStore,
} from '../stores/workspaceStore';
import { useResolvedTheme } from '../stores/useResolvedTheme';
import type { ThemeDefinition } from '../stores/themes';
import {
  buildDaemonTerminalLaunchCommand,
  buildDaemonTerminalWsUrl,
} from '../api/daemon';

interface TerminalReadyMeta {
  pid: number;
  cwd: string;
  shell: string;
  pty: boolean;
}

type TerminalServerMessage =
  | { type: 'ready'; pid: number; cwd: string; shell: string; pty: boolean }
  | { type: 'output'; data: string }
  | { type: 'exit'; exitCode: number | null; signal: string | null };

const QUICK_LAUNCH_COMMANDS = [
  { label: 'claude', command: 'claude' },
  { label: 'codex', command: 'codex' },
  { label: 'opencode', command: 'opencode' },
  { label: 'agy', command: 'agy' },
  { label: 'colatex check', command: 'npm run colatex -- check --dir .' },
] as const;

function buildXtermTheme(theme: ThemeDefinition): ITheme {
  const isDark = theme.appearance === 'dark';
  return {
    background: theme.colors.editorBg,
    foreground: theme.colors.editorFg,
    cursor: theme.colors.accent,
    cursorAccent: theme.colors.editorBg,
    selectionBackground: isDark ? 'rgba(129, 140, 248, 0.32)' : 'rgba(79, 70, 229, 0.22)',
    black: isDark ? '#1e293b' : '#1f2937',
    red: isDark ? '#f87171' : '#dc2626',
    green: isDark ? '#34d399' : '#059669',
    yellow: isDark ? '#fbbf24' : '#d97706',
    blue: isDark ? '#60a5fa' : '#2563eb',
    magenta: isDark ? '#c084fc' : '#7c3aed',
    cyan: isDark ? '#22d3ee' : '#0891b2',
    white: isDark ? '#e2e8f0' : '#f3f4f6',
    brightBlack: isDark ? '#64748b' : '#6b7280',
    brightRed: isDark ? '#fca5a5' : '#ef4444',
    brightGreen: isDark ? '#6ee7b7' : '#10b981',
    brightYellow: isDark ? '#fde68a' : '#f59e0b',
    brightBlue: isDark ? '#93c5fd' : '#3b82f6',
    brightMagenta: isDark ? '#e9d5ff' : '#8b5cf6',
    brightCyan: isDark ? '#67e8f9' : '#06b6d4',
    brightWhite: '#ffffff',
  };
}

export function isTerminalToggleShortcut(e: {
  ctrlKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  code?: string;
  key?: string;
}): boolean {
  return Boolean(
    e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      (e.code === 'Backquote' || e.key === '`' || e.key === '~'),
  );
}

interface LocalTerminalDrawerProps {
  projectId: string;
}

export const LocalTerminalDrawer: React.FC<LocalTerminalDrawerProps> = ({ projectId }) => {
  const daemon = useWorkspaceStore((s) => s.daemon);
  const terminalDrawerOpen = useWorkspaceStore((s) => s.terminalDrawerOpen);
  const terminalDrawerHeight = useWorkspaceStore((s) => s.terminalDrawerHeight);
  const setTerminalDrawerOpen = useWorkspaceStore((s) => s.setTerminalDrawerOpen);
  const setTerminalDrawerHeight = useWorkspaceStore((s) => s.setTerminalDrawerHeight);
  const { activeTheme, config: themeConfig } = useResolvedTheme();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const dragStartYRef = useRef<number | null>(null);

  const [connStatus, setConnStatus] = useState<'idle' | 'connecting' | 'connected' | 'exited' | 'error'>('idle');
  const [readyMeta, setReadyMeta] = useState<TerminalReadyMeta | null>(null);
  const [exitInfo, setExitInfo] = useState<string | null>(null);
  const [sessionNonce, setSessionNonce] = useState(0);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const daemonConnected = daemon.status === 'connected' || daemon.status === 'compiling';
  const canConnect = terminalDrawerOpen && daemonConnected && daemon.terminalEnabled;

  // Mount xterm.js & connect WS /ws/terminal when drawer is open and terminal is enabled
  useEffect(() => {
    const container = containerRef.current;
    if (!canConnect || !container) {
      return;
    }

    let disposed = false;
    setConnStatus('connecting');
    setReadyMeta(null);
    setExitInfo(null);

    const term = new XTerm({
      cursorBlink: true,
      fontFamily: "var(--font-mono), 'JetBrains Mono', ui-monospace, monospace",
      fontSize: Math.max(11, Math.min(16, themeConfig.editorFontSize)),
      theme: buildXtermTheme(activeTheme),
      scrollback: 3000,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);

    // Allow Ctrl+` inside xterm.js to toggle the terminal closed cleanly without sending bytes to bash
    term.attachCustomKeyEventHandler((ev) => {
      if (isTerminalToggleShortcut(ev)) {
        if (ev.type === 'keydown') {
          ev.preventDefault();
          ev.stopPropagation();
          useWorkspaceStore.getState().setTerminalDrawerOpen(false);
        }
        return false;
      }
      return true;
    });

    try {
      fitAddon.fit();
    } catch {
      // ignore initial fit if zero-sized
    }
    requestAnimationFrame(() => term.focus());

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    const cols = term.cols || 100;
    const rows = term.rows || 24;
    const wsUrl = buildDaemonTerminalWsUrl(daemon.daemonUrl, cols, rows, daemon.pairingToken);
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    const dataDisposable = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    ws.onopen = () => {
      if (disposed) return;
      setConnStatus('connected');
      try {
        fitAddon.fit();
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      } catch {
        // ignore
      }
      term.focus();
    };

    ws.onmessage = (ev) => {
      if (disposed) return;
      try {
        const msg = JSON.parse(String(ev.data)) as TerminalServerMessage;
        if (msg.type === 'ready') {
          setReadyMeta({ pid: msg.pid, cwd: msg.cwd, shell: msg.shell, pty: msg.pty });
        } else if (msg.type === 'output') {
          term.write(msg.data);
        } else if (msg.type === 'exit') {
          setConnStatus('exited');
          const detail =
            msg.exitCode !== null
              ? `Process exited (code ${msg.exitCode})`
              : `Process terminated (${msg.signal ?? 'signal'})`;
          setExitInfo(detail);
          term.writeln(`\r\n\x1b[2m[${detail}]\x1b[0m`);
        }
      } catch {
        // ignore non-JSON frames
      }
    };

    ws.onerror = () => {
      if (!disposed) {
        setConnStatus('error');
      }
    };

    ws.onclose = () => {
      if (!disposed) {
        setConnStatus((prev) => (prev === 'exited' ? 'exited' : 'exited'));
      }
    };

    const resizeObserver = new ResizeObserver(() => {
      if (disposed) return;
      try {
        fitAddon.fit();
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      } catch {
        // ignore resize errors
      }
    });
    resizeObserver.observe(container);

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      dataDisposable.dispose();
      try {
        ws.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canConnect, daemon.daemonUrl, daemon.pairingToken, sessionNonce]);

  // Live-sync xterm theme & font size with active CoLaTeX theme without restarting the shell
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = buildXtermTheme(activeTheme);
    term.options.fontSize = Math.max(11, Math.min(16, themeConfig.editorFontSize));
    try {
      fitAddonRef.current?.fit();
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    } catch {
      // ignore
    }
  }, [activeTheme, themeConfig.editorFontSize]);

  const sendCommand = useCallback((cmd: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'input', data: `${cmd}\r` }));
    termRef.current?.focus();
  }, []);

  const handleCopyEnableCommand = async () => {
    const cmd = buildDaemonTerminalLaunchCommand(projectId, undefined, daemon.pairingToken);
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // ignore
    }
  };

  if (!terminalDrawerOpen) return null;

  const enableCmd = buildDaemonTerminalLaunchCommand(projectId, undefined, daemon.pairingToken);

  return (
    <section
      style={{ height: `${terminalDrawerHeight}px` }}
      aria-label="Local Agent Terminal Drawer"
      className="flex flex-col border-t border-gray-200 bg-white shrink-0 relative z-10"
    >
      {/* Top Horizontal Drag Handle */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize local terminal drawer"
        title="Drag to resize terminal height (double-click to reset)"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          dragStartYRef.current = e.clientY;
        }}
        onPointerMove={(e) => {
          if (dragStartYRef.current === null) return;
          const dy = e.clientY - dragStartYRef.current;
          if (dy !== 0) {
            dragStartYRef.current = e.clientY;
            setTerminalDrawerHeight(useWorkspaceStore.getState().terminalDrawerHeight - dy);
          }
        }}
        onPointerUp={(e) => {
          if (dragStartYRef.current === null) return;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          dragStartYRef.current = null;
        }}
        onDoubleClick={() => setTerminalDrawerHeight(TERMINAL_HEIGHT_DEFAULT)}
        className="h-1.5 w-full cursor-row-resize hover:bg-indigo-500/20 transition-colors shrink-0"
      />

      {/* Terminal Header Bar */}
      <div className="h-8 px-3 border-b border-gray-200 bg-[#FBFBFC] flex items-center justify-between gap-2 text-xs shrink-0 select-none">
        <div className="flex items-center gap-2 min-w-0">
          <TerminalIcon className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
          <span className="font-semibold text-gray-800 shrink-0">Local Terminal</span>
          <kbd className="hidden sm:inline-block px-1.5 py-0.5 rounded bg-white border border-gray-200 font-mono text-[10px] text-gray-500 shrink-0">
            Ctrl+`
          </kbd>
          {canConnect && readyMeta && (
            <>
              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 shrink-0">
                {readyMeta.pty ? 'PTY' : 'PIPE'} · {readyMeta.shell.split('/').pop()}
              </span>
              <span
                className="text-[11px] font-mono text-gray-500 truncate hidden md:inline"
                title={readyMeta.cwd}
              >
                {readyMeta.cwd}
              </span>
            </>
          )}
          {exitInfo && (
            <span className="text-[10px] font-mono text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded">
              {exitInfo}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {/* Quick-Launch Agent CLI Pills */}
          {canConnect && connStatus === 'connected' && (
            <div className="hidden lg:flex items-center gap-1 pr-2 mr-1 border-r border-gray-200">
              {QUICK_LAUNCH_COMMANDS.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  onClick={() => sendCommand(item.command)}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-gray-200 bg-white hover:bg-indigo-50 hover:border-indigo-300 hover:text-indigo-700 text-[10px] font-mono text-gray-700 transition-colors"
                  title={`Run "${item.command}" in local terminal`}
                >
                  <Play className="w-2.5 h-2.5" />
                  {item.label}
                </button>
              ))}
            </div>
          )}

          {canConnect && (
            <>
              <button
                type="button"
                onClick={() => termRef.current?.clear()}
                className="p-1 rounded hover:bg-gray-200/70 text-gray-500 hover:text-gray-800"
                title="Clear terminal"
              >
                <Trash2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setSessionNonce((n) => n + 1)}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:bg-gray-200/70 text-[11px] text-gray-600 hover:text-gray-900"
                title="Restart terminal session"
              >
                <RefreshCw className="w-3 h-3" />
                {connStatus === 'exited' || connStatus === 'error' ? 'Restart' : ''}
              </button>
            </>
          )}

          <button
            type="button"
            onClick={() => setTerminalDrawerOpen(false)}
            className="p-1 rounded hover:bg-gray-200/70 text-gray-500 hover:text-gray-800"
            aria-label="Close local terminal drawer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Terminal Body or Opt-In Helper Card */}
      {!canConnect ? (
        <div className="flex-1 overflow-auto p-4 flex items-center justify-center bg-[#F8F9FA]">
          <div className="max-w-xl w-full bg-white rounded-xl border border-gray-200 p-4 space-y-2.5 shadow-2xs">
            <div className="flex items-start gap-2.5">
              <ShieldCheck className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <h3 className="text-xs font-semibold text-gray-900">
                  {daemonConnected
                    ? 'Local Terminal is Opt-In (Disabled on Daemon)'
                    : 'Local Daemon Offline'}
                </h3>
                <p className="text-[11px] text-gray-600 leading-relaxed">
                  For strict loopback security, the embedded shell is disabled by default. Restart
                  your local <code className="font-mono">colatex daemon</code> with{' '}
                  <code className="font-mono font-semibold">--enable-terminal</code> to launch
                  Claude Code, Codex, OpenCode, or Antigravity right inside CoLaTeX:
                </p>
              </div>
            </div>

            <div className="rounded-lg bg-slate-900 text-slate-100 p-2.5 font-mono text-[11px] relative">
              <div className="pr-14 break-all leading-relaxed">{enableCmd}</div>
              <button
                type="button"
                onClick={() => void handleCopyEnableCommand()}
                className="absolute top-2 right-2 inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-700 hover:bg-slate-600 text-white text-[10px] font-sans"
              >
                {copiedCmd ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                {copiedCmd ? 'Copied' : 'Copy'}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div
          ref={containerRef}
          className="flex-1 min-h-0 w-full overflow-hidden p-1.5"
          style={{ backgroundColor: activeTheme.colors.editorBg }}
        />
      )}
    </section>
  );
};
