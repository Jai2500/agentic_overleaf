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

export async function probeDaemonHealth(
  daemonUrl: string,
  pairingToken?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ reachable: boolean; pnaBlocked: boolean; health?: DaemonHealthResponse }> {
  const base = normalizeDaemonUrl(daemonUrl);
  try {
    const res = await fetchImpl(`${base}/health`, {
      method: 'GET',
      headers: buildDaemonHeaders(pairingToken),
    });
    if (!res.ok) {
      return { reachable: false, pnaBlocked: false };
    }
    const health = (await res.json()) as DaemonHealthResponse;
    return { reachable: true, pnaBlocked: false, health };
  } catch (err) {
    const isHttpsOrigin =
      typeof window !== 'undefined' && window.location.protocol === 'https:' && base.startsWith('http://');
    const msg = err instanceof Error ? err.message : '';
    const pnaBlocked = isHttpsOrigin && /fetch|network|cors|mixed/i.test(msg);
    return { reachable: false, pnaBlocked };
  }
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

/**
 * Connects to local `colatex daemon` health probe + `/ws/events` stream, updating Domain 3 Zustand store.
 */
export function useLocalDaemonConnection(projectId: string | null): void {
  const daemonUrl = useWorkspaceStore((s) => s.daemon.daemonUrl);
  const pairingToken = useWorkspaceStore((s) => s.daemon.pairingToken);
  const updateDaemon = useWorkspaceStore((s) => s.updateDaemon);

  useEffect(() => {
    if (!projectId) return;

    let cancelled = false;
    let ws: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = async () => {
      if (cancelled) return;
      const probe = await probeDaemonHealth(daemonUrl, pairingToken);
      if (cancelled) return;

      if (!probe.reachable) {
        updateDaemon({
          status: probe.pnaBlocked ? 'pna_blocked' : 'disconnected',
          stageLabel: null,
        });
        retryTimer = setTimeout(connect, 5000);
        return;
      }

      updateDaemon(
        healthResponseToDaemonPatch(probe.health, useWorkspaceStore.getState().daemon),
      );

      // Connect WS /ws/events for real-time compile updates
      try {
        const wsBase = normalizeDaemonUrl(daemonUrl).replace(/^http/, 'ws');
        const wsUrl = pairingToken
          ? `${wsBase}/ws/events?pairing=${encodeURIComponent(pairingToken)}`
          : `${wsBase}/ws/events`;
        ws = new WebSocket(wsUrl);

        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data)) as DaemonEventMessage;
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
              updateDaemon({
                status: 'connected',
                lastCompileStatus:
                  report?.status ??
                  (msg.type === 'build.failed' || msg.status === 'failed' ? 'failed' : 'success'),
                activeBuildId: isCanonical
                  ? (report?.build_id ?? msg.build_id ?? useWorkspaceStore.getState().daemon.activeBuildId)
                  : useWorkspaceStore.getState().daemon.activeBuildId,
                lastCompileMs: report?.duration_ms ?? null,
                pageCount: isCanonical ? (report?.page_count ?? null) : useWorkspaceStore.getState().daemon.pageCount,
                diagnostics: report?.diagnostics ?? [],
                stageLabel: null,
                lastError: msg.error ?? null,
              });
            }
          } catch {
            // Ignore malformed daemon events
          }
        };

        ws.onclose = () => {
          ws = null;
          if (!cancelled) {
            updateDaemon({ status: 'disconnected', stageLabel: null });
            retryTimer = setTimeout(connect, 4000);
          }
        };

        ws.onerror = () => {
          ws?.close();
        };
      } catch {
        retryTimer = setTimeout(connect, 5000);
      }
    };

    void connect();

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
      ws?.close();
    };
  }, [projectId, daemonUrl, pairingToken, updateDaemon]);
}
