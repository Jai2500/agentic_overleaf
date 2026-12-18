import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { ProjectEvent } from '@colatex/shared';
import { buildSseUrl } from './client';
import { triggerLocalCompileFromStore } from './daemon';
import { queryKeys } from './queries';
import { eventTypeToDigestKind, shouldDeferEventToDigest } from '../stores/calmness';
import { useWorkspaceStore } from '../stores/workspaceStore';

const VALID_BUILD_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
export const SSE_INVALIDATION_COALESCE_MS = 150;

const connectedSseProjects = new Set<string>();
const sseStatusListeners = new Set<() => void>();

function setProjectSseConnected(projectId: string, connected: boolean): void {
  const prev = connectedSseProjects.has(projectId);
  if (prev === connected) return;
  if (connected) {
    connectedSseProjects.add(projectId);
  } else {
    connectedSseProjects.delete(projectId);
  }
  for (const listener of sseStatusListeners) {
    listener();
  }
}

export function isProjectSseConnected(projectId: string | null): boolean {
  return Boolean(projectId && connectedSseProjects.has(projectId));
}

export function useProjectSseConnected(projectId: string | null): boolean {
  return useSyncExternalStore(
    (onStoreChange) => {
      sseStatusListeners.add(onStoreChange);
      return () => {
        sseStatusListeners.delete(onStoreChange);
      };
    },
    () => isProjectSseConnected(projectId),
    () => false,
  );
}

export interface CoalescedInvalidator {
  invalidate: (queryKey: readonly unknown[]) => void;
  flush: () => void;
  cancel: () => void;
}

/**
 * Coalesces rapid bursts of identical query-key invalidations (e.g., an agent emitting
 * multiple proposal/discussion/comment events within milliseconds) into a single
 * TanStack Query invalidation per unique key per `windowMs`.
 */
export function createCoalescedInvalidator(
  queryClient: QueryClient,
  windowMs = SSE_INVALIDATION_COALESCE_MS,
): CoalescedInvalidator {
  const pending = new Map<string, readonly unknown[]>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.size === 0) return;
    const keys = Array.from(pending.values());
    pending.clear();
    for (const queryKey of keys) {
      void queryClient.invalidateQueries({ queryKey });
    }
  };

  const invalidate = (queryKey: readonly unknown[]) => {
    const serialized = JSON.stringify(queryKey);
    pending.set(serialized, queryKey);
    if (timer === null) {
      timer = setTimeout(flush, windowMs);
    }
  };

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    pending.clear();
  };

  return { invalidate, flush, cancel };
}

/**
 * Invalidates relevant TanStack Query slices for an incoming ProjectEvent and
 * optionally enqueues a calm Breakpoint Digest item respecting Calmness Mode
 * and the 15-second Active Typing Shield.
 */
export function handleProjectEvent(
  projectId: string,
  event: ProjectEvent,
  queryClient: QueryClient,
  currentPrincipalId: string | null,
  invalidateFn?: (queryKey: readonly unknown[]) => void,
): void {
  const type = event.type;
  const eventType = type as string;
  const invalidate =
    invalidateFn ??
    ((queryKey: readonly unknown[]) => {
      void queryClient.invalidateQueries({ queryKey });
    });
  const invalidateImmediate = (queryKey: readonly unknown[]) => {
    void queryClient.invalidateQueries({ queryKey });
  };

  if (
    eventType.startsWith('member.') ||
    eventType === 'project.updated' ||
    eventType.startsWith('agent.')
  ) {
    // Security-critical role, membership, policy, and agent status changes bypass
    // the 150ms coalescer so demotions, revocations, and pause flags apply immediately.
    invalidateImmediate(queryKeys.manifest(projectId));
    invalidateImmediate(queryKeys.audit(projectId));
    invalidateImmediate(queryKeys.proposals(projectId));
    if (eventType.startsWith('agent.')) {
      invalidateImmediate(queryKeys.sections(projectId));
    }
  } else if (type.startsWith('proposal.') || type === 'synthesis.requested') {
    invalidate(queryKeys.proposals(projectId));
    invalidate(queryKeys.clashGroups(projectId));
    invalidate(queryKeys.audit(projectId));
    const proposalId =
      typeof event.payload.proposal_id === 'string' ? event.payload.proposal_id : null;
    if (proposalId) {
      invalidate(queryKeys.proposal(projectId, proposalId));
      invalidate(queryKeys.proposalRevisions(projectId, proposalId));
      invalidate(['project', projectId, 'proposal-revision-diff', proposalId]);
    }
    if (type === 'proposal.merged') {
      invalidate(queryKeys.revisions(projectId));
      invalidate(queryKeys.manifest(projectId));
      invalidate(queryKeys.sections(projectId));
      // Auto-refresh PDF when a proposal is merged even when typing auto-compile is off
      if (useWorkspaceStore.getState().daemon.status === 'connected') {
        void triggerLocalCompileFromStore();
      }
    }
  } else if (type.startsWith('comment.')) {
    invalidate(queryKeys.comments(projectId));
    if (type === 'comment.promoted') {
      invalidate(queryKeys.discussions(projectId));
    }
  } else if (type.startsWith('discussion.')) {
    invalidate(queryKeys.discussions(projectId));
    invalidate(queryKeys.audit(projectId));
    if (
      type === 'discussion.created' ||
      type === 'discussion.stage_changed' ||
      eventType === 'discussion.proposal_linked'
    ) {
      invalidate(queryKeys.proposals(projectId));
    }
    const threadId = typeof event.payload.thread_id === 'string' ? event.payload.thread_id : null;
    if (threadId) {
      invalidate(queryKeys.discussionMessages(projectId, threadId));
    }
  } else if (type.startsWith('file.')) {
    invalidate(queryKeys.manifest(projectId));
    invalidate(queryKeys.sections(projectId));
    invalidate(queryKeys.audit(projectId));
  } else if (type.startsWith('lease.')) {
    invalidate(queryKeys.leases(projectId));
    invalidate(queryKeys.audit(projectId));
  } else if (type === 'revision.created') {
    invalidate(queryKeys.revisions(projectId));
    invalidate(queryKeys.sections(projectId));
  } else if (type.startsWith('compile.')) {
    invalidate(queryKeys.diagnostics(projectId));
    if (type === 'compile.report_published') {
      const target = event.payload.target as
        | { kind?: unknown; proposal_id?: unknown; ref?: unknown }
        | null
        | undefined;
      if (target?.kind === 'proposal') {
        const targetProposalId =
          typeof target.proposal_id === 'string' && target.proposal_id.length > 0
            ? target.proposal_id
            : typeof target.ref === 'string' && target.ref.length > 0
              ? target.ref
              : null;
        if (targetProposalId) {
          invalidate(queryKeys.proposalCompileReport(projectId, targetProposalId));
          invalidate(queryKeys.proposals(projectId));
          invalidate(queryKeys.proposal(projectId, targetProposalId));
        }
      }
      const buildId = event.payload.build_id;
      const status = event.payload.status;
      const hasPdf = event.payload.has_pdf;
      const pageCount = event.payload.page_count;
      const durationMs = event.payload.duration_ms;
      if (
        target?.kind === 'canonical' &&
        typeof buildId === 'string' &&
        VALID_BUILD_ID_RE.test(buildId) &&
        status !== 'failed' &&
        hasPdf === true
      ) {
        const store = useWorkspaceStore.getState();
        if (store.daemon.compileBackend === 'hub_server') {
          const validPageCount =
            typeof pageCount === 'number' &&
            Number.isInteger(pageCount) &&
            pageCount >= 0 &&
            pageCount <= 50_000;
          const validDurationMs =
            typeof durationMs === 'number' &&
            Number.isFinite(durationMs) &&
            durationMs >= 0 &&
            durationMs <= 3_600_000;
          store.updateDaemon({
            activeBuildId: buildId,
            lastCompileStatus: status === 'warnings' ? 'warnings' : 'success',
            ...(validPageCount ? { pageCount } : {}),
            ...(validDurationMs ? { lastCompileMs: durationMs } : {}),
            pdfReloadNonce: (store.daemon.pdfReloadNonce ?? 0) + 1,
          });
        }
      }
    }
  }

  // Skip self-originated digest noise
  if (currentPrincipalId && event.actor_principal_id === currentPrincipalId) {
    return;
  }

  const digestMeta = eventTypeToDigestKind(type);
  if (!digestMeta) return;

  const store = useWorkspaceStore.getState();
  const defer = shouldDeferEventToDigest(store.calmnessMode, store.lastKeystrokeAt);
  if (defer) {
    const titleStr =
      typeof event.payload.title === 'string'
        ? event.payload.title
        : typeof event.payload.message === 'string'
          ? event.payload.message
          : digestMeta.label;
    const detailStr =
      typeof event.payload.rationale === 'string'
        ? event.payload.rationale
        : typeof event.payload.summary === 'string'
          ? event.payload.summary
          : type.replace('.', ' ');

    store.enqueueDigestItem({
      id: event.id || `evt-${event.seq}`,
      eventSeq: event.seq,
      kind: digestMeta.kind,
      title: titleStr,
      detail: detailStr,
      targetTab: digestMeta.targetTab,
      targetId:
        typeof event.payload.proposal_id === 'string'
          ? event.payload.proposal_id
          : typeof event.payload.thread_id === 'string'
            ? event.payload.thread_id
            : undefined,
      createdAt: event.created_at,
    });
  } else if (store.calmnessMode === 'review_orchestration') {
    store.bumpOrchestrationLiveEventCount();
  }
}

/**
 * React hook subscribing to `/api/v1/projects/:projectId/events/sse` with
 * exponential backoff reconnection and `after_seq` resumption.
 */
export function useProjectEventsSse(
  projectId: string | null,
  currentPrincipalId: string | null,
): void {
  const queryClient = useQueryClient();
  const lastSeqRef = useRef<number>(0);

  useEffect(() => {
    lastSeqRef.current = 0;
    if (!projectId || typeof EventSource === 'undefined') return;

    let cancelled = false;
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryDelayMs = 1000;
    let hasConnectedOnce = false;
    const coalescer = createCoalescedInvalidator(queryClient, SSE_INVALIDATION_COALESCE_MS);

    const closeNow = () => {
      cancelled = true;
      setProjectSseConnected(projectId, false);
      coalescer.cancel();
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (source) {
        source.close();
        source = null;
      }
    };

    const connect = () => {
      if (cancelled) return;
      const url = buildSseUrl(projectId, lastSeqRef.current);
      source = new EventSource(url, { withCredentials: true });

      const onData = (raw: string) => {
        try {
          const parsed = JSON.parse(raw) as ProjectEvent;
          if (parsed && typeof parsed.type === 'string') {
            if (typeof parsed.seq === 'number' && parsed.seq > lastSeqRef.current) {
              lastSeqRef.current = parsed.seq;
            }
            handleProjectEvent(
              projectId,
              parsed,
              queryClient,
              currentPrincipalId,
              coalescer.invalidate,
            );
          }
        } catch {
          // Ignore keepalive / heartbeat comments
        }
      };

      source.onopen = () => {
        retryDelayMs = 1000;
        setProjectSseConnected(projectId, true);
        if (hasConnectedOnce) {
          // Resync collaboration queries immediately after a dropped SSE stream reconnects
          void queryClient.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
          void queryClient.invalidateQueries({ queryKey: ['project', projectId, 'proposal'] });
          void queryClient.invalidateQueries({
            queryKey: ['project', projectId, 'proposal-revisions'],
          });
          void queryClient.invalidateQueries({
            queryKey: ['project', projectId, 'proposal-revision-diff'],
          });
          void queryClient.invalidateQueries({
            queryKey: ['project', projectId, 'proposal-compile-report'],
          });
          void queryClient.invalidateQueries({ queryKey: queryKeys.clashGroups(projectId) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.comments(projectId) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.discussions(projectId) });
          void queryClient.invalidateQueries({ queryKey: ['project', projectId, 'discussion'] });
          void queryClient.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.sections(projectId) });
        }
        hasConnectedOnce = true;
      };

      source.onmessage = (ev) => {
        retryDelayMs = 1000;
        onData(ev.data);
      };

      source.addEventListener('project_event', (ev) => {
        retryDelayMs = 1000;
        onData((ev as MessageEvent<string>).data);
      });

      source.onerror = () => {
        hasConnectedOnce = true;
        setProjectSseConnected(projectId, false);
        source?.close();
        source = null;
        if (!cancelled) {
          retryTimer = setTimeout(connect, retryDelayMs);
          retryDelayMs = Math.min(retryDelayMs * 2, 15_000);
        }
      };
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', closeNow);
      window.addEventListener('pagehide', closeNow);
    }

    connect();

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('beforeunload', closeNow);
        window.removeEventListener('pagehide', closeNow);
      }
      closeNow();
    };
  }, [projectId, currentPrincipalId, queryClient]);
}
