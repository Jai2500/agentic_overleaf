import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Terminal as XTerm, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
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
  Minus,
  Plus,
  PanelLeft,
  PanelBottom,
  PanelRight,
  PictureInPicture2,
} from 'lucide-react';
import {
  TERMINAL_FONT_MAX,
  TERMINAL_FONT_MIN,
  TERMINAL_HEIGHT_DEFAULT,
  TERMINAL_SIDE_WIDTH_DEFAULT,
  type TerminalDockMode,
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

const TERMINAL_FONT_FAMILY =
  "'SF Mono', 'JetBrains Mono', Menlo, Monaco, 'Cascadia Mono', 'Fira Code', Consolas, 'DejaVu Sans Mono', monospace";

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

import { isTerminalToggleShortcut } from '../utils/shortcuts';
export { isTerminalToggleShortcut };

interface LocalTerminalDrawerProps {
  projectId: string;
}

export const LocalTerminalDrawer: React.FC<LocalTerminalDrawerProps> = ({ projectId }) => {
  const daemonStatus = useWorkspaceStore((s) => s.daemon.status);
  const daemonTerminalEnabled = useWorkspaceStore((s) => s.daemon.terminalEnabled);
  const daemonUrl = useWorkspaceStore((s) => s.daemon.daemonUrl);
  const daemonPairingToken = useWorkspaceStore((s) => s.daemon.pairingToken);
  const terminalDrawerOpen = useWorkspaceStore((s) => s.terminalDrawerOpen);
  const terminalDrawerHeight = useWorkspaceStore((s) => s.terminalDrawerHeight);
  const terminalDock = useWorkspaceStore((s) => s.terminalDock);
  const terminalSideWidth = useWorkspaceStore((s) => s.terminalSideWidth);
  const terminalFloatRect = useWorkspaceStore((s) => s.terminalFloatRect);
  const terminalFontSize = useWorkspaceStore((s) => s.terminalFontSize);
  const setTerminalDrawerOpen = useWorkspaceStore((s) => s.setTerminalDrawerOpen);
  const setTerminalDrawerHeight = useWorkspaceStore((s) => s.setTerminalDrawerHeight);
  const setTerminalDock = useWorkspaceStore((s) => s.setTerminalDock);
  const setTerminalSideWidth = useWorkspaceStore((s) => s.setTerminalSideWidth);
  const setTerminalFloatRect = useWorkspaceStore((s) => s.setTerminalFloatRect);
  const resetTerminalFloatRect = useWorkspaceStore((s) => s.resetTerminalFloatRect);
  const setTerminalFontSize = useWorkspaceStore((s) => s.setTerminalFontSize);
  const resetTerminalFontSize = useWorkspaceStore((s) => s.resetTerminalFontSize);
  const { activeTheme } = useResolvedTheme();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const dragStartPosRef = useRef<{ x: number; y: number } | null>(null);

  const [connStatus, setConnStatus] = useState<'idle' | 'connecting' | 'connected' | 'exited' | 'error'>('idle');
  const [readyMeta, setReadyMeta] = useState<TerminalReadyMeta | null>(null);
  const [exitInfo, setExitInfo] = useState<string | null>(null);
  const [sessionNonce, setSessionNonce] = useState(0);
  const [hasActivated, setHasActivated] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const daemonConnected = daemonStatus === 'connected' || daemonStatus === 'compiling';
  const terminalAvailable = daemonConnected && daemonTerminalEnabled;
  const sessionActive = hasActivated && terminalAvailable;

  // Activate persistent session on first open while terminal is available; reset if daemon disconnects
  useEffect(() => {
    if (!terminalAvailable) {
      setHasActivated(false);
    } else if (terminalDrawerOpen && !hasActivated) {
      setHasActivated(true);
    }
  }, [terminalDrawerOpen, terminalAvailable, hasActivated]);

  // Mount xterm.js + WebGL renderer & connect WS /ws/terminal while sessionActive
  useEffect(() => {
    const container = containerRef.current;
    if (!sessionActive || !container) {
      return;
    }

    let disposed = false;
    let webglAddon: WebglAddon | null = null;
    setConnStatus('connecting');
    setReadyMeta(null);
    setExitInfo(null);

    const term = new XTerm({
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: terminalFontSize,
      fontWeight: '400',
      fontWeightBold: '600',
      lineHeight: 1.25,
      letterSpacing: 0,
      cursorStyle: 'bar',
      cursorWidth: 2,
      cursorBlink: true,
      customGlyphs: true,
      macOptionIsMeta: true,
      theme: buildXtermTheme(activeTheme),
      scrollback: 3000,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);

    // Load VS Code-grade WebGL GPU renderer with graceful fallback to DOM renderer
    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        try {
          addon.dispose();
        } catch {
          // ignore
        }
        if (webglAddon === addon) {
          webglAddon = null;
        }
      });
      term.loadAddon(addon);
      webglAddon = addon;
    } catch {
      webglAddon = null;
    }

    // Prevent xterm.js from sending bytes on Ctrl+` (App.tsx capture listener handles the single toggle)
    term.attachCustomKeyEventHandler((ev) => {
      if (isTerminalToggleShortcut(ev)) {
        return false;
      }
      return true;
    });

    const fitAndNotifyResize = (wsSocket: WebSocket | null) => {
      if (disposed || container.clientWidth === 0 || container.clientHeight === 0) return;
      try {
        fitAddon.fit();
        if (wsSocket && wsSocket.readyState === WebSocket.OPEN) {
          wsSocket.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      } catch {
        // ignore resize errors
      }
    };

    fitAndNotifyResize(null);
    requestAnimationFrame(() => term.focus());

    termRef.current = term;
    fitAddonRef.current = fitAddon;

    const cols = term.cols || 100;
    const rows = term.rows || 24;
    const wsUrl = buildDaemonTerminalWsUrl(daemonUrl, cols, rows, daemonPairingToken);
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;

    // Re-fit once web fonts finish loading so Canvas/WebGL glyph metrics are pixel-perfect
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!disposed) {
          fitAndNotifyResize(ws);
        }
      });
    }

    const dataDisposable = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'input', data }));
      }
    });

    ws.onopen = () => {
      if (disposed) return;
      setConnStatus('connected');
      fitAndNotifyResize(ws);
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
      fitAndNotifyResize(ws);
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
      try {
        webglAddon?.dispose();
      } catch {
        // ignore
      }
      webglAddon = null;
      term.dispose();
      termRef.current = null;
      fitAddonRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionActive, daemonUrl, daemonPairingToken, sessionNonce]);

  // Refit and focus terminal immediately whenever drawer toggles open or switches dock mode
  useEffect(() => {
    if (!terminalDrawerOpen || !sessionActive) return;
    const frame = requestAnimationFrame(() => {
      const container = containerRef.current;
      const term = termRef.current;
      const fitAddon = fitAddonRef.current;
      if (!container || !term || !fitAddon || container.clientWidth === 0 || container.clientHeight === 0) {
        return;
      }
      try {
        fitAddon.fit();
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      } catch {
        // ignore
      }
      term.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [terminalDrawerOpen, sessionActive, terminalDock]);

  // Keep floating window inside viewport if the browser window is resized
  useEffect(() => {
    if (terminalDock !== 'float') return;
    const handleWindowResize = () => {
      const current = useWorkspaceStore.getState().terminalFloatRect;
      setTerminalFloatRect(current);
    };
    window.addEventListener('resize', handleWindowResize);
    return () => window.removeEventListener('resize', handleWindowResize);
  }, [terminalDock, setTerminalFloatRect]);

  // Live-sync xterm theme & independent terminal font size without restarting the shell
  useEffect(() => {
    const term = termRef.current;
    const container = containerRef.current;
    if (!term) return;
    term.options.theme = buildXtermTheme(activeTheme);
    term.options.fontSize = terminalFontSize;
    if (container && container.clientWidth > 0 && container.clientHeight > 0) {
      try {
        fitAddonRef.current?.fit();
        if (wsRef.current?.readyState === WebSocket.OPEN) {
          wsRef.current.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      } catch {
        // ignore
      }
    }
  }, [activeTheme, terminalFontSize]);

  const sendCommand = useCallback((cmd: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: 'input', data: `${cmd}\r` }));
    termRef.current?.focus();
  }, []);

  const handleCopyEnableCommand = async () => {
    const cmd = buildDaemonTerminalLaunchCommand(projectId, undefined, daemonPairingToken);
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      // ignore
    }
  };

  // Keep mounted via CSS `hidden` once activated so Ctrl+` hides without killing bash/Claude!
  if (!terminalDrawerOpen && !sessionActive) return null;

  const enableCmd = buildDaemonTerminalLaunchCommand(projectId, undefined, daemonPairingToken);
  const isSideDocked = terminalDock === 'left' || terminalDock === 'right';
  const isFloating = terminalDock === 'float';
  const isNarrowLayout =
    isSideDocked || (isFloating && terminalFloatRect.width < 600);
  const showClearButton =
    !isSideDocked || terminalSideWidth >= 340;

  const sectionStyle: React.CSSProperties =
    terminalDock === 'bottom'
      ? { height: `${terminalDrawerHeight}px` }
      : isSideDocked
        ? { width: `${terminalSideWidth}px` }
        : {
            left: `${terminalFloatRect.x}px`,
            top: `${terminalFloatRect.y}px`,
            width: `${terminalFloatRect.width}px`,
            height: `${terminalFloatRect.height}px`,
          };

  const dockContainerClass =
    terminalDock === 'bottom'
      ? 'order-2 flex flex-col border-t border-gray-200 bg-white shrink-0 relative z-10'
      : terminalDock === 'left'
        ? 'order-first h-full flex flex-col border-r border-gray-200 bg-white shrink-0 relative z-10'
        : terminalDock === 'right'
          ? 'order-last h-full flex flex-col border-l border-gray-200 bg-white shrink-0 relative z-10'
          : 'fixed z-40 flex flex-col rounded-xl shadow-2xl border border-gray-300 bg-white overflow-hidden';

  const dockOptions: Array<{
    mode: TerminalDockMode;
    label: string;
    icon: React.ReactNode;
  }> = [
    { mode: 'left', label: 'Dock Left', icon: <PanelLeft className="w-3 h-3" /> },
    { mode: 'bottom', label: 'Dock Bottom', icon: <PanelBottom className="w-3 h-3" /> },
    { mode: 'right', label: 'Dock Right', icon: <PanelRight className="w-3 h-3" /> },
    { mode: 'float', label: 'Float Window', icon: <PictureInPicture2 className="w-3 h-3" /> },
  ];

  return (
    <section
      style={sectionStyle}
      aria-label="Local Agent Terminal Drawer"
      data-terminal-dock={terminalDock}
      className={terminalDrawerOpen ? dockContainerClass : 'hidden'}
    >
      {/* Terminal Header Bar (also acts as drag handle in Float mode) */}
      <div
        onPointerDown={(e) => {
          if (!isFloating || e.button !== 0) return;
          if ((e.target as HTMLElement).closest('button')) return;
          e.preventDefault();
          e.currentTarget.setPointerCapture(e.pointerId);
          dragStartPosRef.current = { x: e.clientX, y: e.clientY };
        }}
        onPointerMove={(e) => {
          if (!isFloating || !dragStartPosRef.current) return;
          const dx = e.clientX - dragStartPosRef.current.x;
          const dy = e.clientY - dragStartPosRef.current.y;
          if (dx !== 0 || dy !== 0) {
            dragStartPosRef.current = { x: e.clientX, y: e.clientY };
            const cur = useWorkspaceStore.getState().terminalFloatRect;
            setTerminalFloatRect({ x: cur.x + dx, y: cur.y + dy });
          }
        }}
        onPointerUp={(e) => {
          if (!isFloating || !dragStartPosRef.current) return;
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            e.currentTarget.releasePointerCapture(e.pointerId);
          }
          dragStartPosRef.current = null;
        }}
        className={`h-8 ${isNarrowLayout ? 'px-2' : 'px-3'} border-b border-gray-200 bg-[#FBFBFC] flex items-center justify-between gap-1.5 text-xs shrink-0 select-none ${
          isFloating ? 'cursor-grab active:cursor-grabbing' : ''
        }`}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <TerminalIcon className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
          <span className="font-semibold text-gray-800 truncate">
            {isNarrowLayout ? 'Terminal' : 'Local Terminal'}
          </span>
          {!isNarrowLayout && (
            <kbd className="hidden sm:inline-block px-1.5 py-0.5 rounded bg-white border border-gray-200 font-mono text-[10px] text-gray-500 shrink-0">
              Ctrl+`
            </kbd>
          )}
          {!isNarrowLayout && sessionActive && readyMeta && (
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
          {!isNarrowLayout && exitInfo && (
            <span className="text-[10px] font-mono text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded shrink-0">
              {exitInfo}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {/* Quick-Launch Agent CLI Pills (hidden when docked narrow so header never overflows) */}
          {!isNarrowLayout && sessionActive && connStatus === 'connected' && (
            <div className="hidden lg:flex items-center gap-1 pr-2 mr-0.5 border-r border-gray-200">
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

          {/* Dock Position Switcher: Left | Bottom | Right | Float */}
          <div
            style={{
              backgroundColor: 'var(--cx-surface-subtle)',
              borderColor: 'var(--cx-border-strong)',
            }}
            className="inline-flex items-center gap-0.5 rounded border p-0.5 mr-0.5"
            role="group"
            aria-label="Terminal dock position"
          >
            {dockOptions.map((opt) => {
              const active = terminalDock === opt.mode;
              return (
                <button
                  key={opt.mode}
                  type="button"
                  onClick={() => setTerminalDock(opt.mode)}
                  aria-label={opt.label}
                  aria-pressed={active}
                  title={opt.label}
                  style={
                    active
                      ? { backgroundColor: 'var(--cx-accent)', color: '#ffffff' }
                      : { color: 'var(--cx-text)' }
                  }
                  className={`p-0.5 rounded transition-all ${
                    active
                      ? 'shadow-2xs opacity-100'
                      : 'opacity-75 hover:opacity-100 hover:bg-gray-200/70'
                  }`}
                >
                  {opt.icon}
                </button>
              );
            })}
          </div>

          {sessionActive && (
            <>
              {/* Independent Terminal Zoom Controls */}
              <div className="inline-flex items-center gap-0.5 pr-1 mr-0.5 border-r border-gray-200">
                <button
                  type="button"
                  disabled={terminalFontSize <= TERMINAL_FONT_MIN}
                  onClick={() => setTerminalFontSize(terminalFontSize - 1)}
                  className="p-0.5 rounded hover:bg-gray-200/70 disabled:opacity-35 text-gray-500 hover:text-gray-800"
                  title="Zoom out terminal"
                  aria-label="Zoom out terminal"
                >
                  <Minus className="w-3 h-3" />
                </button>
                <button
                  type="button"
                  onClick={resetTerminalFontSize}
                  className="px-0.5 py-0.5 rounded hover:bg-gray-200/70 font-mono text-[10px] text-gray-600 hover:text-gray-900"
                  title="Reset terminal zoom (13px)"
                >
                  {terminalFontSize}{isNarrowLayout ? '' : 'px'}
                </button>
                <button
                  type="button"
                  disabled={terminalFontSize >= TERMINAL_FONT_MAX}
                  onClick={() => setTerminalFontSize(terminalFontSize + 1)}
                  className="p-0.5 rounded hover:bg-gray-200/70 disabled:opacity-35 text-gray-500 hover:text-gray-800"
                  title="Zoom in terminal"
                  aria-label="Zoom in terminal"
                >
                  <Plus className="w-3 h-3" />
                </button>
              </div>

              {showClearButton && (
                <button
                  type="button"
                  onClick={() => termRef.current?.clear()}
                  className="p-1 rounded hover:bg-gray-200/70 text-gray-500 hover:text-gray-800"
                  title="Clear terminal"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setSessionNonce((n) => n + 1)}
                className="inline-flex items-center gap-1 p-1 rounded hover:bg-gray-200/70 text-[11px] text-gray-600 hover:text-gray-900"
                title="Restart terminal session"
              >
                <RefreshCw className="w-3 h-3" />
                {!isNarrowLayout && (connStatus === 'exited' || connStatus === 'error')
                  ? 'Restart'
                  : ''}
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

      {/* Terminal Body or Opt-In Helper Card — stays at fixed child index across all 4 dock modes! */}
      {!sessionActive ? (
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
          className="flex-1 min-h-0 w-full overflow-hidden px-3 py-2"
          style={{ backgroundColor: activeTheme.colors.editorBg }}
        >
          <div ref={containerRef} className="w-full h-full" />
        </div>
      )}

      {/* Dock-Specific Resize Handles (rendered after body so containerRef never remounts) */}
      {terminalDock === 'bottom' && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize local terminal height"
          title="Drag to resize terminal height (double-click to reset)"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            dragStartPosRef.current = { x: e.clientX, y: e.clientY };
          }}
          onPointerMove={(e) => {
            if (!dragStartPosRef.current) return;
            const dy = e.clientY - dragStartPosRef.current.y;
            if (dy !== 0) {
              dragStartPosRef.current = { x: e.clientX, y: e.clientY };
              setTerminalDrawerHeight(useWorkspaceStore.getState().terminalDrawerHeight - dy);
            }
          }}
          onPointerUp={(e) => {
            if (!dragStartPosRef.current) return;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            dragStartPosRef.current = null;
          }}
          onDoubleClick={() => setTerminalDrawerHeight(TERMINAL_HEIGHT_DEFAULT)}
          className="absolute top-0 left-0 right-0 h-1.5 cursor-row-resize hover:bg-indigo-500/25 transition-colors z-20"
        />
      )}

      {terminalDock === 'left' && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize left-docked terminal width"
          title="Drag to resize terminal width (double-click to reset)"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            dragStartPosRef.current = { x: e.clientX, y: e.clientY };
          }}
          onPointerMove={(e) => {
            if (!dragStartPosRef.current) return;
            const dx = e.clientX - dragStartPosRef.current.x;
            if (dx !== 0) {
              dragStartPosRef.current = { x: e.clientX, y: e.clientY };
              setTerminalSideWidth(useWorkspaceStore.getState().terminalSideWidth + dx);
            }
          }}
          onPointerUp={(e) => {
            if (!dragStartPosRef.current) return;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            dragStartPosRef.current = null;
          }}
          onDoubleClick={() => setTerminalSideWidth(TERMINAL_SIDE_WIDTH_DEFAULT)}
          className="absolute top-0 bottom-0 right-0 w-1.5 cursor-col-resize hover:bg-indigo-500/25 transition-colors z-20"
        />
      )}

      {terminalDock === 'right' && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize right-docked terminal width"
          title="Drag to resize terminal width (double-click to reset)"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.currentTarget.setPointerCapture(e.pointerId);
            dragStartPosRef.current = { x: e.clientX, y: e.clientY };
          }}
          onPointerMove={(e) => {
            if (!dragStartPosRef.current) return;
            const dx = e.clientX - dragStartPosRef.current.x;
            if (dx !== 0) {
              dragStartPosRef.current = { x: e.clientX, y: e.clientY };
              setTerminalSideWidth(useWorkspaceStore.getState().terminalSideWidth - dx);
            }
          }}
          onPointerUp={(e) => {
            if (!dragStartPosRef.current) return;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            dragStartPosRef.current = null;
          }}
          onDoubleClick={() => setTerminalSideWidth(TERMINAL_SIDE_WIDTH_DEFAULT)}
          className="absolute top-0 bottom-0 left-0 w-1.5 cursor-col-resize hover:bg-indigo-500/25 transition-colors z-20"
        />
      )}

      {terminalDock === 'float' && (
        <div
          role="separator"
          aria-label="Resize floating terminal window"
          title="Drag corner to resize floating terminal (double-click to reset)"
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            e.stopPropagation();
            e.currentTarget.setPointerCapture(e.pointerId);
            dragStartPosRef.current = { x: e.clientX, y: e.clientY };
          }}
          onPointerMove={(e) => {
            if (!dragStartPosRef.current) return;
            const dx = e.clientX - dragStartPosRef.current.x;
            const dy = e.clientY - dragStartPosRef.current.y;
            if (dx !== 0 || dy !== 0) {
              dragStartPosRef.current = { x: e.clientX, y: e.clientY };
              const cur = useWorkspaceStore.getState().terminalFloatRect;
              setTerminalFloatRect({
                width: cur.width + dx,
                height: cur.height + dy,
              });
            }
          }}
          onPointerUp={(e) => {
            if (!dragStartPosRef.current) return;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            dragStartPosRef.current = null;
          }}
          onDoubleClick={() => resetTerminalFloatRect()}
          className="absolute bottom-0 right-0 w-4 h-4 cursor-nwse-resize z-20 flex items-end justify-end p-0.5 text-gray-400 hover:text-indigo-500"
        >
          <svg viewBox="0 0 10 10" className="w-2.5 h-2.5" aria-hidden="true">
            <path
              d="M9 1L1 9M9 5L5 9"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
            />
          </svg>
        </div>
      )}
    </section>
  );
};
