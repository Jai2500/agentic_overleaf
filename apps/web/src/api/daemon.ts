import { useEffect } from 'react';
import {
  DEFAULT_DAEMON_URL,
  type CompileReport,
  type SyncTeXForwardResult,
  type SyncTeXInverseResult,
} from '@colatex/shared';
import { getAuthToken } from './client';
import { useWorkspaceStore, type LocalDaemonState } from '../stores/workspaceStore';

export interface DaemonHealthResponse {
  ok?: boolean;
  status?: 'ok';
  engine?: string;
  project_id?: string | null;
  active_build_id?: string | null;
  latest_build_id?: string | null;
  latest_report?: CompileReport | null;
  page_count?: number | null;
  auto_compile?: boolean;
  pairing_required?: boolean;
  terminal_enabled?: boolean;
  terminal_cwd?: string | null;
}

export interface DaemonEventMessage {
  type:
    | 'connected'
    | 'config.updated'
    | 'build.status'
    | 'compile.report'
    | 'build.started'
    | 'build.stage'
    | 'build.succeeded'
    | 'build.failed'
    | 'health';
  status?: 'building' | 'succeeded' | 'failed' | 'cancelled';
  build_id?: string | null;
  latest_build_id?: string | null;
  latest_report?: CompileReport | null;
  auto_compile?: boolean;
  terminal_enabled?: boolean;
  terminal_cwd?: string | null;
  stage?: string;
  report?: CompileReport | null;
  error?: string;
}

export function normalizeDaemonUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  return trimmed || DEFAULT_DAEMON_URL;
}

export function daemonPdfUrl(daemonUrl: string, buildId: string): string {
  return `${normalizeDaemonUrl(daemonUrl)}/builds/${encodeURIComponent(buildId)}/output.pdf`;
}

export function daemonProposalPdfUrl(
  daemonUrl: string,
  proposalId: string,
  cacheBust?: string | null,
): string {
  const base = `${normalizeDaemonUrl(daemonUrl)}/builds/proposal/${encodeURIComponent(proposalId)}/output.pdf`;
  return cacheBust ? `${base}?v=${encodeURIComponent(cacheBust)}` : base;
}

export function buildDaemonLaunchCommand(
  projectId: string,
  origin?: string,
  pairingToken?: string,
): string {
  const hubOrigin =
    origin ?? (typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:8443');
  const token = getAuthToken() ?? '<YOUR_TOKEN>';
  const effectivePairing =
    pairingToken !== undefined
      ? pairingToken
      : useWorkspaceStore.getState().daemon.pairingToken;
  const pairingFlag = effectivePairing.trim()
    ? `--pairing-token ${effectivePairing.trim()}`
    : '--no-pairing';
  return `npm run colatex -- daemon --hub ${hubOrigin} --project ${projectId} --token ${token} ${pairingFlag}`;
}

export function buildDaemonTerminalLaunchCommand(
  projectId: string,
  origin?: string,
  pairingToken?: string,
): string {
  const base = buildDaemonLaunchCommand(projectId, origin, pairingToken);
  return `${base} --enable-terminal --terminal-cwd ./claude-work`;
}

export function buildDaemonTerminalWsUrl(
  daemonUrl: string,
  cols: number,
  rows: number,
  pairingToken?: string,
): string {
  const wsBase = normalizeDaemonUrl(daemonUrl).replace(/^http/, 'ws');
  const params = new URLSearchParams({
    cols: String(Math.max(20, Math.floor(cols))),
    rows: String(Math.max(5, Math.floor(rows))),
  });
  if (pairingToken && pairingToken.trim()) {
    params.set('pairing', pairingToken.trim());
  }
  return `${wsBase}/ws/terminal?${params.toString()}`;
}

export function buildDaemonSseUrl(daemonUrl: string, pairingToken?: string): string {
  const base = normalizeDaemonUrl(daemonUrl);
  if (pairingToken && pairingToken.trim()) {
    return `${base}/events/sse?pairing=${encodeURIComponent(pairingToken.trim())}`;
  }
  return `${base}/events/sse`;
}

export function getLoopbackFallbackUrl(daemonUrl: string): string | null {
  const base = normalizeDaemonUrl(daemonUrl);
  if (/^http:\/\/127\.0\.0\.1(?::\d+)?$/i.test(base)) {
    return base.replace(/127\.0\.0\.1/, 'localhost');
  }
  return null;
}

export function healthResponseToDaemonPatch(
  health: DaemonHealthResponse | undefined,
  current: Pick<
    LocalDaemonState,
    | 'activeBuildId'
    | 'lastCompileStatus'
    | 'lastCompileMs'
    | 'pageCount'
    | 'diagnostics'
    | 'autoCompile'
    | 'terminalEnabled'
    | 'terminalCwd'
  >,
): Partial<LocalDaemonState> {
  const latestReport = health?.latest_report ?? null;
  return {
    status: 'connected',
    engineName: health?.engine ?? 'latexmk',
    activeBuildId:
      health?.active_build_id ??
      health?.latest_build_id ??
      latestReport?.build_id ??
      current.activeBuildId,
    lastCompileStatus: latestReport?.status ?? current.lastCompileStatus,
    lastCompileMs: latestReport?.duration_ms ?? current.lastCompileMs,
    pageCount: health?.page_count ?? latestReport?.page_count ?? current.pageCount,
    diagnostics: latestReport?.diagnostics ?? current.diagnostics,
    autoCompile:
      typeof health?.auto_compile === 'boolean' ? health.auto_compile : current.autoCompile,
    terminalEnabled:
      typeof health?.terminal_enabled === 'boolean'
        ? health.terminal_enabled
        : current.terminalEnabled,
    terminalCwd:
      health?.terminal_cwd !== undefined ? health.terminal_cwd : current.terminalCwd,
    lastError: null,
  };
}

export async function setDaemonAutoCompile(
  daemonUrl: string,
  autoCompile: boolean,
  pairingToken?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ auto_compile: boolean }> {
  const base = normalizeDaemonUrl(daemonUrl);
  const res = await fetchImpl(`${base}/config`, {
    method: 'POST',
    headers: {
      ...buildDaemonHeaders(pairingToken),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ auto_compile: autoCompile }),
  });
  if (!res.ok) {
    throw new Error(`Failed to update daemon auto-compile (${res.status})`);
  }
  const data = (await res.json()) as { auto_compile?: boolean };
  return { auto_compile: typeof data.auto_compile === 'boolean' ? data.auto_compile : autoCompile };
}

/**
 * Triggers a local compile using current Zustand daemon state when connected.
 * Used by Ctrl+S / Cmd+S, the Recompile button, and SSE `proposal.merged` events.
 */
export async function triggerLocalCompileFromStore(): Promise<void> {
  const store = useWorkspaceStore.getState();
  const { daemon, updateDaemon } = store;
  if (daemon.status === 'disconnected' || daemon.status === 'pna_blocked') {
    return;
  }
  updateDaemon({
    status: 'compiling',
    lastCompileStatus: 'compiling',
    stageLabel: 'Building...',
  });
  try {
    if (
      (daemon.pdfViewMode === 'proposal_preview' || daemon.pdfViewMode === 'visual_diff') &&
      daemon.previewingProposalId
    ) {
      const report = await buildProposalPreview(
        daemon.daemonUrl,
        daemon.previewingProposalId,
        daemon.pairingToken,
      );
      updateDaemon({
        status: 'connected',
        lastCompileStatus: report.status,
        lastCompileMs: report.duration_ms,
        pageCount: report.page_count,
        proposalPreviewBuildId: report.build_id || String(Date.now()),
        proposalPreviewPageDelta: report.page_count_delta ?? null,
        diagnostics: report.diagnostics,
        stageLabel: null,
      });
    } else {
      const res = await triggerDaemonBuild(daemon.daemonUrl, daemon.pairingToken);
      const latest = useWorkspaceStore.getState().daemon;
      updateDaemon({
        status: 'connected',
        activeBuildId: res.build_id ?? res.report?.build_id ?? latest.activeBuildId,
        lastCompileStatus: res.report?.status ?? 'success',
        lastCompileMs: res.report?.duration_ms ?? latest.lastCompileMs,
        pageCount: res.report?.page_count ?? latest.pageCount,
        diagnostics: res.report?.diagnostics ?? latest.diagnostics,
        stageLabel: null,
      });
    }
  } catch (err) {
    updateDaemon({
      status: 'connected',
      lastCompileStatus: 'failed',
      stageLabel: null,
      lastError: err instanceof Error ? err.message : 'Compile failed',
    });
  }
}

function buildDaemonHeaders(pairingToken?: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (pairingToken) {
    headers['X-Colatex-Pairing'] = pairingToken;
  }
  return headers;
}

export interface DaemonHealthProbeResult {
  reachable: boolean;
  pnaBlocked: boolean;
  health?: DaemonHealthResponse;
  resolvedUrl?: string;
  error?: string | null;
}

async function fetchSingleDaemonHealth(
  base: string,
  pairingToken: string | undefined,
  fetchImpl: typeof fetch,
): Promise<{
  ok: boolean;
  health?: DaemonHealthResponse;
  status?: number;
  error?: string;
}> {
  try {
    const res = await fetchImpl(`${base}/health`, {
      method: 'GET',
      headers: buildDaemonHeaders(pairingToken),
    });
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error:
          res.status === 401 || res.status === 403
            ? `Daemon rejected request (HTTP ${res.status} — check pairing token)`
            : `Daemon health check returned HTTP ${res.status}`,
      };
    }
    const health = (await res.json()) as DaemonHealthResponse;
    return { ok: true, health };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err || 'Network request failed'),
    };
  }
}

export async function probeDaemonHealth(
  daemonUrl: string,
  pairingToken?: string,
  fetchImpl: typeof fetch = fetch,
  options?: { isHttpsOrigin?: boolean },
): Promise<DaemonHealthProbeResult> {
  const base = normalizeDaemonUrl(daemonUrl);
  const first = await fetchSingleDaemonHealth(base, pairingToken, fetchImpl);
  if (first.ok) {
    return {
      reachable: true,
      pnaBlocked: false,
      health: first.health,
      resolvedUrl: base,
      error: null,
    };
  }

  // Auto-fallback http://127.0.0.1:<port> -> http://localhost:<port> (browsers often treat
  // `localhost` as a potentially trustworthy secure context even when blocking raw 127.0.0.1)
  const fallbackBase = getLoopbackFallbackUrl(base);
  if (fallbackBase) {
    const second = await fetchSingleDaemonHealth(fallbackBase, pairingToken, fetchImpl);
    if (second.ok) {
      return {
        reachable: true,
        pnaBlocked: false,
        health: second.health,
        resolvedUrl: fallbackBase,
        error: null,
      };
    }
  }

  const isHttpsOrigin =
    options?.isHttpsOrigin ??
    (typeof window !== 'undefined' && window.location.protocol === 'https:');
  const errMsg = first.error ?? '';
  const pnaBlocked =
    isHttpsOrigin &&
    base.startsWith('http://') &&
    first.status === undefined &&
    /fetch|network|cors|mixed|load failed|private/i.test(errMsg);

  return {
    reachable: false,
    pnaBlocked,
    error: errMsg || 'Unable to reach local daemon on port 47821',
  };
}

export async function triggerDaemonBuild(
  daemonUrl: string,
  pairingToken?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ build_id?: string; report?: CompileReport }> {
  const base = normalizeDaemonUrl(daemonUrl);
  const res = await fetchImpl(`${base}/builds/trigger`, {
    method: 'POST',
    headers: {
      ...buildDaemonHeaders(pairingToken),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  if (!res.ok) {
    throw new Error(`Daemon build trigger failed (${res.status})`);
  }
  const data = (await res.json()) as {
    build_id?: string;
    report?: CompileReport;
  } & Partial<CompileReport>;

  // Normalize both wrapped `{ build_id, report }` and bare `CompileReport` payloads
  const isBareReport =
    !data.report &&
    typeof data.build_id === 'string' &&
    typeof data.status === 'string' &&
    Array.isArray(data.diagnostics);

  const report: CompileReport | undefined = data.report ?? (isBareReport ? (data as CompileReport) : undefined);
  return {
    build_id: data.build_id ?? report?.build_id,
    report,
  };
}

export async function buildProposalPreview(
  daemonUrl: string,
  proposalId: string,
  pairingToken?: string,
): Promise<CompileReport> {
  const base = normalizeDaemonUrl(daemonUrl);
  const res = await fetch(`${base}/builds/proposal/${encodeURIComponent(proposalId)}`, {
    method: 'POST',
    headers: {
      ...buildDaemonHeaders(pairingToken),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({}),
  });
  if (!res.ok) {
    throw new Error(`Proposal preview build failed (${res.status})`);
  }
  const data = (await res.json()) as { report?: CompileReport } & Partial<CompileReport>;
  return (data.report ?? data) as CompileReport;
}

export async function synctexForward(
  daemonUrl: string,
  buildId: string,
  file: string,
  line: number,
  col = 1,
  pairingToken?: string,
): Promise<SyncTeXForwardResult | null> {
  const base = normalizeDaemonUrl(daemonUrl);
  const qs = new URLSearchParams({
    file,
    line: String(line),
    col: String(col),
  });
  const res = await fetch(
    `${base}/builds/${encodeURIComponent(buildId)}/synctex/forward?${qs.toString()}`,
    { headers: buildDaemonHeaders(pairingToken) },
  );
  if (!res.ok) return null;
  return (await res.json()) as SyncTeXForwardResult;
}

export async function synctexInverse(
  daemonUrl: string,
  buildId: string,
  page: number,
  x: number,
  y: number,
  pairingToken?: string,
): Promise<SyncTeXInverseResult | null> {
  const base = normalizeDaemonUrl(daemonUrl);
  const qs = new URLSearchParams({
    page: String(page),
    x: String(Math.round(x * 100) / 100),
    y: String(Math.round(y * 100) / 100),
  });
  const res = await fetch(
    `${base}/builds/${encodeURIComponent(buildId)}/synctex/inverse?${qs.toString()}`,
    { headers: buildDaemonHeaders(pairingToken) },
  );
  if (!res.ok) return null;
  return (await res.json()) as SyncTeXInverseResult;
}

function applyDaemonEventMessage(
  msg: DaemonEventMessage,
  updateDaemon: (patch: Partial<LocalDaemonState>) => void,
): void {
  if (msg.type === 'config.updated' && typeof msg.auto_compile === 'boolean') {
    updateDaemon({ autoCompile: msg.auto_compile });
  } else if (msg.type === 'connected') {
    const rpt = msg.latest_report ?? null;
    const currentDaemon = useWorkspaceStore.getState().daemon;
    updateDaemon({
      status: 'connected',
      activeBuildId:
        msg.latest_build_id ??
        rpt?.build_id ??
        currentDaemon.activeBuildId,
      lastCompileStatus: rpt?.status ?? currentDaemon.lastCompileStatus,
      lastCompileMs: rpt?.duration_ms ?? currentDaemon.lastCompileMs,
      pageCount: rpt?.page_count ?? currentDaemon.pageCount,
      diagnostics: rpt?.diagnostics ?? currentDaemon.diagnostics,
      autoCompile:
        typeof msg.auto_compile === 'boolean'
          ? msg.auto_compile
          : currentDaemon.autoCompile,
      terminalEnabled:
        typeof msg.terminal_enabled === 'boolean'
          ? msg.terminal_enabled
          : currentDaemon.terminalEnabled,
      terminalCwd:
        msg.terminal_cwd !== undefined
          ? msg.terminal_cwd
          : currentDaemon.terminalCwd,
      lastError: null,
    });
  } else if (
    msg.type === 'build.started' ||
    msg.type === 'build.stage' ||
    (msg.type === 'build.status' && msg.status === 'building')
  ) {
    updateDaemon({
      status: 'compiling',
      lastCompileStatus: 'compiling',
      stageLabel: msg.stage ?? 'Compiling...',
    });
  } else if (
    msg.type === 'compile.report' ||
    msg.type === 'build.succeeded' ||
    msg.type === 'build.failed' ||
    (msg.type === 'build.status' &&
      (msg.status === 'succeeded' || msg.status === 'failed' || msg.status === 'cancelled'))
  ) {
    const report = msg.report ?? null;
    const isCanonical = !report || report.target.kind === 'canonical';
    const currentDaemon = useWorkspaceStore.getState().daemon;
    updateDaemon({
      status: 'connected',
      lastCompileStatus:
        report?.status ??
        (msg.type === 'build.failed' || msg.status === 'failed' ? 'failed' : 'success'),
      activeBuildId: isCanonical
        ? (report?.build_id ?? msg.build_id ?? currentDaemon.activeBuildId)
        : currentDaemon.activeBuildId,
      lastCompileMs: report?.duration_ms ?? null,
      pageCount: isCanonical ? (report?.page_count ?? null) : currentDaemon.pageCount,
      diagnostics: report?.diagnostics ?? [],
      stageLabel: null,
      lastError: msg.error ?? null,
    });
  }
}

/**
 * Connects to local `colatex daemon` health probe + `/ws/events` stream (with seamless
 * SSE `/events/sse` and 4s `/health` polling fallbacks when `https://` blocks `ws://`),
 * updating Domain 3 Zustand store.
 */
export function useLocalDaemonConnection(projectId: string | null): void {
  const daemonUrl = useWorkspaceStore((s) => s.daemon.daemonUrl);
  const pairingToken = useWorkspaceStore((s) => s.daemon.pairingToken);
  const updateDaemon = useWorkspaceStore((s) => s.updateDaemon);

  useEffect(() => {
    if (!projectId) return;

    let cancelled = false;
    let ws: WebSocket | null = null;
    let eventSource: EventSource | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanupTransport = () => {
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      if (ws) {
        ws.close();
        ws = null;
      }
    };

    const startHealthPolling = (effectiveUrl: string) => {
      if (cancelled || pollTimer) return;
      pollTimer = setInterval(() => {
        if (cancelled) return;
        void probeDaemonHealth(effectiveUrl, pairingToken).then((probe) => {
          if (cancelled) return;
          if (probe.reachable) {
            updateDaemon(
              healthResponseToDaemonPatch(probe.health, useWorkspaceStore.getState().daemon),
            );
          } else {
            if (pollTimer) {
              clearInterval(pollTimer);
              pollTimer = null;
            }
            updateDaemon({
              status: probe.pnaBlocked ? 'pna_blocked' : 'disconnected',
              stageLabel: null,
              lastError: probe.error ?? null,
            });
            retryTimer = setTimeout(connect, 5000);
          }
        });
      }, 4000);
    };

    const connectSseFallback = (effectiveUrl: string) => {
      if (cancelled) return;
      if (typeof EventSource === 'undefined') {
        startHealthPolling(effectiveUrl);
        return;
      }
      let sseOpened = false;
      try {
        const sseUrl = buildDaemonSseUrl(effectiveUrl, pairingToken);
        const es = new EventSource(sseUrl);
        eventSource = es;

        es.onopen = () => {
          sseOpened = true;
        };

        es.onmessage = (ev) => {
          sseOpened = true;
          try {
            const msg = JSON.parse(String(ev.data)) as DaemonEventMessage;
            applyDaemonEventMessage(msg, updateDaemon);
          } catch {
            // Ignore keepalive or malformed SSE frames
          }
        };

        es.onerror = () => {
          es.close();
          if (eventSource === es) {
            eventSource = null;
          }
          if (cancelled) return;
          if (!sseOpened) {
            // SSE blocked or unavailable on older daemon — fall back to 4s /health polling
            // without dropping `connected` status
            startHealthPolling(effectiveUrl);
          } else {
            retryTimer = setTimeout(connect, 3500);
          }
        };
      } catch {
        startHealthPolling(effectiveUrl);
      }
    };

    const connect = async () => {
      if (cancelled) return;
      cleanupTransport();

      const probe = await probeDaemonHealth(daemonUrl, pairingToken);
      if (cancelled) return;

      if (!probe.reachable) {
        updateDaemon({
          status: probe.pnaBlocked ? 'pna_blocked' : 'disconnected',
          stageLabel: null,
          lastError: probe.error ?? null,
        });
        retryTimer = setTimeout(connect, 5000);
        return;
      }

      const effectiveUrl = probe.resolvedUrl ?? normalizeDaemonUrl(daemonUrl);
      const patch = healthResponseToDaemonPatch(probe.health, useWorkspaceStore.getState().daemon);
      if (effectiveUrl !== normalizeDaemonUrl(daemonUrl)) {
        updateDaemon({ daemonUrl: effectiveUrl, ...patch });
        return;
      }
      updateDaemon(patch);

      // Connect WS /ws/events for real-time compile updates; if blocked by HTTPS Mixed Content
      // before opening, seamlessly fall back to HTTP SSE /events/sse (and then 4s /health poll).
      let wsOpened = false;
      try {
        const wsBase = effectiveUrl.replace(/^http/, 'ws');
        const wsUrl = pairingToken
          ? `${wsBase}/ws/events?pairing=${encodeURIComponent(pairingToken)}`
          : `${wsBase}/ws/events`;
        const socket = new WebSocket(wsUrl);
        ws = socket;

        socket.onopen = () => {
          wsOpened = true;
        };

        socket.onmessage = (ev) => {
          wsOpened = true;
          try {
            const msg = JSON.parse(String(ev.data)) as DaemonEventMessage;
            applyDaemonEventMessage(msg, updateDaemon);
          } catch {
            // Ignore malformed daemon events
          }
        };

        socket.onclose = () => {
          if (ws === socket) {
            ws = null;
          }
          if (cancelled) return;
          if (!wsOpened) {
            // Browser blocked ws:// from https:// (Mixed Content) — keep connected & use SSE!
            connectSseFallback(effectiveUrl);
          } else {
            updateDaemon({ status: 'disconnected', stageLabel: null });
            retryTimer = setTimeout(connect, 4000);
          }
        };

        socket.onerror = () => {
          socket.close();
        };
      } catch {
        // Synchronous SecurityError (e.g. Safari/Firefox blocking ws:// under https://)
        connectSseFallback(effectiveUrl);
      }
    };

    void connect();

    return () => {
      cancelled = true;
      cleanupTransport();
    };
  }, [projectId, daemonUrl, pairingToken, updateDaemon]);
}
