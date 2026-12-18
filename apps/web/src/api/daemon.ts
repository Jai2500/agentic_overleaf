import { useEffect } from 'react';
import {
  DEFAULT_DAEMON_URL,
  type CompileDiagnostic,
  type CompileReport,
  type SyncTeXForwardResult,
  type SyncTeXInverseResult,
} from '@colatex/shared';
import {
  apiClient,
  buildHubBuildPdfUrl,
  getAuthToken,
  type HubCompileStatusResponse,
} from './client';
import {
  sanitizeLoopbackDaemonUrl,
  useWorkspaceStore,
  type CompileBackend,
  type DaemonStatus,
  type LocalDaemonState,
} from '../stores/workspaceStore';
import { shellQuote } from '../utils/security';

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
  cached?: boolean;
  error?: string;
}

export interface CompileTriggerOptions {
  force?: boolean;
  fastDraft?: boolean;
  fetchImpl?: typeof fetch;
}

export function normalizeDaemonUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  return sanitizeLoopbackDaemonUrl(trimmed || DEFAULT_DAEMON_URL);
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
  const pairingValue = effectivePairing.trim() || '<GENERATE_SECRET_TOKEN>';
  return `npm run colatex -- daemon --hub ${shellQuote(hubOrigin)} --project ${shellQuote(projectId)} --token ${shellQuote(token)} --pairing-token ${shellQuote(pairingValue)}`;
}

export function buildDaemonTerminalLaunchCommand(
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
  const pairingValue = effectivePairing.trim() || '<GENERATE_SECRET_TOKEN>';
  return `npm run colatex -- daemon --hub ${shellQuote(hubOrigin)} --project ${shellQuote(projectId)} --token ${shellQuote(token)} --pairing-token ${shellQuote(pairingValue)} --enable-terminal --terminal-cwd ./claude-work`;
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

/**
 * Pure backend resolution rule:
 * 1. Local daemon always wins if reachable.
 * 2. Otherwise seamlessly fall back to Hub server compiler when available (even if browser blocked PNA).
 * 3. Otherwise report `pna_blocked` or `disconnected`.
 */
export function resolveCompileBackend(input: {
  localReachable: boolean;
  pnaBlocked: boolean;
  hubAvailable: boolean;
}): { compileBackend: CompileBackend; status: DaemonStatus } {
  if (input.localReachable) {
    return { compileBackend: 'local_daemon', status: 'connected' };
  }
  if (input.hubAvailable) {
    return { compileBackend: 'hub_server', status: 'connected' };
  }
  if (input.pnaBlocked) {
    return { compileBackend: 'none', status: 'pna_blocked' };
  }
  return { compileBackend: 'none', status: 'disconnected' };
}

export interface ActivePdfRequest {
  url: string | null;
  headers: Record<string, string>;
  credentials?: RequestCredentials;
}

/**
 * Resolves the exact PDF URL + fetch headers/credentials for either the active PDF view
 * (`live` | `proposal_preview` | `visual_diff`) or the canonical Base PDF (`kind: 'live'`),
 * transparently supporting both `local_daemon` and `hub_server` compile backends.
 */
export function resolveActivePdfRequest(
  projectId: string,
  daemon: Pick<
    LocalDaemonState,
    | 'compileBackend'
    | 'daemonUrl'
    | 'pairingToken'
    | 'activeBuildId'
    | 'pdfViewMode'
    | 'previewingProposalId'
    | 'proposalPreviewBuildId'
  >,
  kind: 'active' | 'live' = 'active',
  authToken?: string | null,
): ActivePdfRequest {
  const wantProposal =
    kind === 'active' &&
    (daemon.pdfViewMode === 'proposal_preview' || daemon.pdfViewMode === 'visual_diff') &&
    Boolean(daemon.previewingProposalId);

  if (daemon.compileBackend === 'hub_server') {
    const targetBuildId = wantProposal ? daemon.proposalPreviewBuildId : daemon.activeBuildId;
    const headers: Record<string, string> = {};
    const token = authToken !== undefined ? authToken : getAuthToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    return {
      url: targetBuildId ? buildHubBuildPdfUrl(projectId, targetBuildId) : null,
      headers,
      credentials: 'include',
    };
  }

  const headers: Record<string, string> = {};
  if (daemon.pairingToken) {
    headers['X-Colatex-Pairing'] = daemon.pairingToken;
  }
  const url =
    wantProposal && daemon.previewingProposalId
      ? daemonProposalPdfUrl(
          daemon.daemonUrl,
          daemon.previewingProposalId,
          daemon.proposalPreviewBuildId,
        )
      : daemon.activeBuildId
        ? daemonPdfUrl(daemon.daemonUrl, daemon.activeBuildId)
        : null;

  return { url, headers };
}

export function hubStatusToDaemonPatch(
  hubStatus: HubCompileStatusResponse,
  current: Pick<
    LocalDaemonState,
    | 'activeBuildId'
    | 'lastCompileStatus'
    | 'lastCompileMs'
    | 'pageCount'
    | 'diagnostics'
  >,
): Partial<LocalDaemonState> {
  const latestReport = hubStatus.latest_report ?? null;
  return {
    status: 'connected',
    compileBackend: 'hub_server',
    hubCompileAvailable: true,
    hubCompileEngine: hubStatus.engine ?? 'tectonic',
    engineName: hubStatus.engine ?? 'tectonic',
    activeBuildId:
      hubStatus.active_build_id ??
      latestReport?.build_id ??
      current.activeBuildId,
    lastCompileStatus: latestReport?.status ?? current.lastCompileStatus,
    lastCompileMs: latestReport?.duration_ms ?? current.lastCompileMs,
    pageCount: latestReport?.page_count ?? current.pageCount,
    diagnostics: latestReport?.diagnostics ?? current.diagnostics,
    terminalEnabled: false,
    terminalCwd: null,
    lastError: null,
  };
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

function hasProducedPdf(
  report?: Pick<CompileReport, 'pdf_url'> | null,
  topLevelPdfUrl?: string | null,
): boolean {
  const url = (report?.pdf_url || topLevelPdfUrl || '').trim();
  return url.length > 0;
}

function formatFirstCompileError(diagnostics?: readonly CompileDiagnostic[] | null): string | null {
  if (!diagnostics || diagnostics.length === 0) return null;
  const firstErr = diagnostics.find((d) => d.severity === 'error') ?? diagnostics[0];
  if (!firstErr) return null;
  const loc = firstErr.path
    ? `${firstErr.path}${firstErr.line !== null ? `:${firstErr.line}` : ''} — `
    : '';
  return `${loc}${firstErr.message}`;
}

/**
 * Triggers a compile using current Zustand compiler state (`local_daemon` OR `hub_server`).
 * Used by Ctrl+S / Cmd+S, the Recompile button (Shift+Click for `force: true`), Fast Draft toggle,
 * and SSE `proposal.merged` events.
 */
export async function triggerLocalCompileFromStore(opts?: {
  force?: boolean;
  fastDraft?: boolean;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const store = useWorkspaceStore.getState();
  const { daemon, updateDaemon, activeProjectId } = store;
  if (daemon.status === 'disconnected' || daemon.status === 'pna_blocked') {
    return;
  }
  const isHub = daemon.compileBackend === 'hub_server';
  const effectiveFastDraft = opts?.fastDraft ?? daemon.fastDraft;
  const effectiveForce = opts?.force ?? false;
  const compileOpts: CompileTriggerOptions = {
    force: effectiveForce,
    fastDraft: effectiveFastDraft,
    fetchImpl: opts?.fetchImpl,
  };
  updateDaemon({
    status: 'compiling',
    lastCompileStatus: 'compiling',
    lastCompileCached: false,
    stageLabel: isHub ? 'Hub compiling...' : 'Building...',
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
        activeProjectId ?? undefined,
        compileOpts,
      );
      const latest = useWorkspaceStore.getState().daemon;
      const hasPdf = hasProducedPdf(report);
      updateDaemon({
        status: 'connected',
        lastCompileStatus: report.status,
        lastCompileMs: report.duration_ms,
        lastCompileCached: Boolean(report.cached),
        ...(hasPdf
          ? {
              pageCount: report.page_count,
              proposalPreviewBuildId: report.build_id || String(Date.now()),
              proposalPreviewPageDelta: report.page_count_delta ?? null,
              pdfReloadNonce: (latest.pdfReloadNonce ?? 0) + 1,
              lastError: null,
            }
          : {
              lastError:
                formatFirstCompileError(report.diagnostics) ??
                'Proposal compile failed without producing a PDF',
            }),
        diagnostics: report.diagnostics,
        stageLabel: null,
      });
    } else if (isHub) {
      if (!activeProjectId) {
        throw new Error('No active project selected');
      }
      const res = await apiClient.triggerHubCompile(
        activeProjectId,
        {
          force: effectiveForce,
          fastDraft: effectiveFastDraft,
        },
        opts?.fetchImpl,
      );
      const latest = useWorkspaceStore.getState().daemon;
      const hasPdf = hasProducedPdf(res.report, res.pdf_url);
      updateDaemon({
        status: 'connected',
        compileBackend: 'hub_server',
        ...(hasPdf
          ? {
              activeBuildId: res.build_id || res.report?.build_id || latest.activeBuildId,
              pdfReloadNonce: (latest.pdfReloadNonce ?? 0) + 1,
              pageCount: res.report?.page_count ?? latest.pageCount,
              lastError: null,
            }
          : {
              lastError:
                formatFirstCompileError(res.report?.diagnostics) ??
                'Compile failed without producing a PDF',
            }),
        lastCompileStatus: res.report?.status ?? (hasPdf ? 'success' : 'failed'),
        lastCompileMs: res.report?.duration_ms ?? latest.lastCompileMs,
        lastCompileCached: Boolean(res.cached),
        diagnostics: res.report?.diagnostics ?? latest.diagnostics,
        stageLabel: null,
      });
    } else {
      const res = await triggerDaemonBuild(daemon.daemonUrl, daemon.pairingToken, compileOpts);
      const latest = useWorkspaceStore.getState().daemon;
      const hasPdf = res.report ? hasProducedPdf(res.report) : Boolean(res.build_id);
      updateDaemon({
        status: 'connected',
        compileBackend: 'local_daemon',
        ...(hasPdf
          ? {
              activeBuildId: res.build_id ?? res.report?.build_id ?? latest.activeBuildId,
              pdfReloadNonce: (latest.pdfReloadNonce ?? 0) + 1,
              pageCount: res.report?.page_count ?? latest.pageCount,
              lastError: null,
            }
          : {
              lastError:
                formatFirstCompileError(res.report?.diagnostics) ??
                'Compile failed without producing a PDF',
            }),
        lastCompileStatus: res.report?.status ?? (hasPdf ? 'success' : 'failed'),
        lastCompileMs: res.report?.duration_ms ?? latest.lastCompileMs,
        lastCompileCached: Boolean(res.cached),
        diagnostics: res.report?.diagnostics ?? latest.diagnostics,
        stageLabel: null,
      });
    }
  } catch (err) {
    updateDaemon({
      status: 'connected',
      lastCompileStatus: 'failed',
      lastCompileCached: false,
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
  optsOrFetch?: CompileTriggerOptions | typeof fetch,
  fetchImplArg?: typeof fetch,
): Promise<{ build_id?: string; report?: CompileReport; cached?: boolean }> {
  const opts = typeof optsOrFetch === 'function' ? undefined : optsOrFetch;
  const fetchImpl =
    typeof optsOrFetch === 'function' ? optsOrFetch : (fetchImplArg ?? opts?.fetchImpl ?? fetch);
  const body: Record<string, unknown> = {};
  if (opts?.force !== undefined) body.force = opts.force;
  if (opts?.fastDraft !== undefined) body.fast_draft = opts.fastDraft;

  const base = normalizeDaemonUrl(daemonUrl);
  const res = await fetchImpl(`${base}/builds/trigger`, {
    method: 'POST',
    headers: {
      ...buildDaemonHeaders(pairingToken),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Daemon build trigger failed (${res.status})`);
  }
  const data = (await res.json()) as {
    build_id?: string;
    report?: CompileReport;
    cached?: boolean;
  } & Partial<CompileReport>;

  // Normalize both wrapped `{ build_id, report, cached }` and bare `CompileReport` payloads
  const isBareReport =
    !data.report &&
    typeof data.build_id === 'string' &&
    typeof data.status === 'string' &&
    Array.isArray(data.diagnostics);

  const report: CompileReport | undefined =
    data.report ?? (isBareReport ? (data as CompileReport) : undefined);
  return {
    build_id: data.build_id ?? report?.build_id,
    report,
    cached: Boolean(data.cached),
  };
}

export async function buildProposalPreview(
  daemonUrl: string,
  proposalId: string,
  pairingToken?: string,
  projectIdOrOpts?: string | (CompileTriggerOptions & { projectId?: string }),
  optsArg?: CompileTriggerOptions,
): Promise<CompileReport & { cached?: boolean }> {
  const state = useWorkspaceStore.getState();
  const projectId =
    typeof projectIdOrOpts === 'string' ? projectIdOrOpts : projectIdOrOpts?.projectId;
  const opts = typeof projectIdOrOpts === 'string' ? optsArg : (projectIdOrOpts ?? optsArg);
  const effectiveFastDraft = opts?.fastDraft ?? state.daemon.fastDraft;
  const effectiveForce = opts?.force;
  const fetchImpl = opts?.fetchImpl ?? fetch;

  if (state.daemon.compileBackend === 'hub_server') {
    const pid = projectId ?? state.activeProjectId;
    if (!pid) {
      throw new Error('No active project for Hub proposal preview compile');
    }
    const res = await apiClient.triggerHubProposalCompile(
      pid,
      proposalId,
      {
        ...(effectiveForce !== undefined ? { force: effectiveForce } : {}),
        fastDraft: effectiveFastDraft,
      },
      opts?.fetchImpl,
    );
    const normalizedPdfUrl = (res.report.pdf_url || res.pdf_url || '').trim();
    return {
      ...res.report,
      build_id: res.build_id || res.report.build_id,
      ...(normalizedPdfUrl ? { pdf_url: normalizedPdfUrl } : { pdf_url: undefined }),
      cached: Boolean(res.cached),
    };
  }

  const body: Record<string, unknown> = { fast_draft: effectiveFastDraft };
  if (effectiveForce !== undefined) body.force = effectiveForce;

  const base = normalizeDaemonUrl(daemonUrl);
  const res = await fetchImpl(`${base}/builds/proposal/${encodeURIComponent(proposalId)}`, {
    method: 'POST',
    headers: {
      ...buildDaemonHeaders(pairingToken),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Proposal preview build failed (${res.status})`);
  }
  const data = (await res.json()) as {
    report?: CompileReport;
    cached?: boolean;
  } & Partial<CompileReport>;
  const report = (data.report ?? data) as CompileReport;
  return {
    ...report,
    cached: Boolean(data.cached),
  };
}

export async function synctexForward(
  daemonUrl: string,
  buildId: string,
  file: string,
  line: number,
  col = 1,
  pairingToken?: string,
  projectId?: string,
): Promise<SyncTeXForwardResult | null> {
  const state = useWorkspaceStore.getState();
  if (state.daemon.compileBackend === 'hub_server') {
    const pid = projectId ?? state.activeProjectId;
    if (!pid) return null;
    return apiClient.hubSynctexForward(pid, buildId, file, line, col);
  }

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
  projectId?: string,
): Promise<SyncTeXInverseResult | null> {
  const state = useWorkspaceStore.getState();
  if (state.daemon.compileBackend === 'hub_server') {
    const pid = projectId ?? state.activeProjectId;
    if (!pid) return null;
    return apiClient.hubSynctexInverse(pid, buildId, page, x, y);
  }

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
      lastCompileCached: false,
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
    const isFailed =
      report?.status === 'failed' ||
      msg.type === 'build.failed' ||
      msg.status === 'failed' ||
      msg.status === 'cancelled';
    const hasPdf = report ? hasProducedPdf(report) : !isFailed && Boolean(msg.build_id);
    const currentDaemon = useWorkspaceStore.getState().daemon;
    updateDaemon({
      status: 'connected',
      lastCompileStatus:
        report?.status ??
        (msg.type === 'build.failed' || msg.status === 'failed' ? 'failed' : 'success'),
      activeBuildId:
        isCanonical && hasPdf
          ? (report?.build_id ?? msg.build_id ?? currentDaemon.activeBuildId)
          : currentDaemon.activeBuildId,
      lastCompileMs: report?.duration_ms ?? null,
      lastCompileCached:
        typeof msg.cached === 'boolean' ? msg.cached : currentDaemon.lastCompileCached,
      pageCount:
        isCanonical && hasPdf
          ? (report?.page_count ?? currentDaemon.pageCount)
          : currentDaemon.pageCount,
      diagnostics: report?.diagnostics ?? [],
      stageLabel: null,
      lastError:
        msg.error ??
        (!hasPdf && isFailed
          ? (formatFirstCompileError(report?.diagnostics) ?? 'Compile failed without producing a PDF')
          : null),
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
    let initialHubCompileTriggered = false;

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

    const startLocalPromotionWatch = () => {
      if (cancelled || pollTimer) return;
      pollTimer = setInterval(() => {
        if (cancelled) return;
        void probeDaemonHealth(daemonUrl, pairingToken).then((localProbe) => {
          if (cancelled) return;
          if (localProbe.reachable) {
            // Local daemon came online! Automatically promote from hub_server -> local_daemon.
            if (pollTimer) {
              clearInterval(pollTimer);
              pollTimer = null;
            }
            void connect();
          }
        });
      }, 8000);
    };

    const startHealthPolling = (effectiveUrl: string) => {
      if (cancelled || pollTimer) return;
      pollTimer = setInterval(() => {
        if (cancelled) return;
        void probeDaemonHealth(effectiveUrl, pairingToken).then((probe) => {
          if (cancelled) return;
          if (probe.reachable) {
            updateDaemon({
              compileBackend: 'local_daemon',
              ...healthResponseToDaemonPatch(probe.health, useWorkspaceStore.getState().daemon),
            });
          } else {
            if (pollTimer) {
              clearInterval(pollTimer);
              pollTimer = null;
            }
            retryTimer = setTimeout(connect, 500);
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

      // Probe BOTH local daemon and Hub fallback compiler in parallel
      const [probe, hubStatus] = await Promise.all([
        probeDaemonHealth(daemonUrl, pairingToken),
        apiClient.getHubCompileStatus(projectId).catch(() => null),
      ]);
      if (cancelled) return;

      const hubAvailable = Boolean(hubStatus?.enabled && hubStatus?.available);
      const resolved = resolveCompileBackend({
        localReachable: probe.reachable,
        pnaBlocked: probe.pnaBlocked,
        hubAvailable,
      });

      if (resolved.compileBackend === 'none') {
        updateDaemon({
          compileBackend: 'none',
          hubCompileAvailable: false,
          hubCompileEngine: hubStatus?.engine ?? null,
          status: resolved.status,
          stageLabel: null,
          lastError: probe.error ?? null,
        });
        retryTimer = setTimeout(connect, 5000);
        return;
      }

      if (resolved.compileBackend === 'hub_server' && hubStatus) {
        updateDaemon(hubStatusToDaemonPatch(hubStatus, useWorkspaceStore.getState().daemon));
        if (!hubStatus.active_build_id && !hubStatus.latest_report && !initialHubCompileTriggered) {
          initialHubCompileTriggered = true;
          void triggerLocalCompileFromStore();
        }
        startLocalPromotionWatch();
        return;
      }

      // Local daemon is reachable (always preferred over Hub fallback)
      const effectiveUrl = probe.resolvedUrl ?? normalizeDaemonUrl(daemonUrl);
      const patch: Partial<LocalDaemonState> = {
        compileBackend: 'local_daemon',
        hubCompileAvailable: hubAvailable,
        hubCompileEngine: hubStatus?.engine ?? null,
        ...healthResponseToDaemonPatch(probe.health, useWorkspaceStore.getState().daemon),
      };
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
            connectSseFallback(effectiveUrl);
          } else {
            // Re-run connect immediately so if Hub compile fallback is available, we fail over seamlessly
            retryTimer = setTimeout(connect, 1500);
          }
        };

        socket.onerror = () => {
          socket.close();
        };
      } catch {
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
