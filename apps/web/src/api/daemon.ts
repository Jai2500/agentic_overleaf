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
  pairing_required?: boolean;
}

export interface DaemonEventMessage {
  type:
    | 'connected'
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

export function daemonProposalPdfUrl(daemonUrl: string, proposalId: string): string {
  return `${normalizeDaemonUrl(daemonUrl)}/builds/proposal/${encodeURIComponent(proposalId)}/output.pdf`;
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
  return `colatex daemon --hub ${hubOrigin} --project ${projectId} --token ${token} ${pairingFlag}`;
}

export function healthResponseToDaemonPatch(
  health: DaemonHealthResponse | undefined,
  current: Pick<
    LocalDaemonState,
    'activeBuildId' | 'lastCompileStatus' | 'lastCompileMs' | 'pageCount' | 'diagnostics'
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
    lastError: null,
  };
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
            if (msg.type === 'connected') {
              const rpt = msg.latest_report ?? null;
              updateDaemon({
                status: 'connected',
                activeBuildId:
                  msg.latest_build_id ??
                  rpt?.build_id ??
                  useWorkspaceStore.getState().daemon.activeBuildId,
                lastCompileStatus: rpt?.status ?? useWorkspaceStore.getState().daemon.lastCompileStatus,
                lastCompileMs: rpt?.duration_ms ?? useWorkspaceStore.getState().daemon.lastCompileMs,
                pageCount: rpt?.page_count ?? useWorkspaceStore.getState().daemon.pageCount,
                diagnostics: rpt?.diagnostics ?? useWorkspaceStore.getState().daemon.diagnostics,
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
