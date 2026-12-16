import { useEffect, useRef } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import type { ProjectEvent } from '@colatex/shared';
import { buildSseUrl } from './client';
import { triggerLocalCompileFromStore } from './daemon';
import { queryKeys } from './queries';
import { eventTypeToDigestKind, shouldDeferEventToDigest } from '../stores/calmness';
import { useWorkspaceStore } from '../stores/workspaceStore';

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
): void {
  const type = event.type;

  if (type.startsWith('proposal.') || type === 'synthesis.requested') {
    void queryClient.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.clashGroups(projectId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.sections(projectId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.audit(projectId) });
    if (type === 'proposal.merged') {
      void queryClient.invalidateQueries({ queryKey: queryKeys.revisions(projectId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
      // Auto-refresh PDF when a proposal is merged even when typing auto-compile is off
      if (useWorkspaceStore.getState().daemon.status === 'connected') {
        void triggerLocalCompileFromStore();
      }
    }
  } else if (type.startsWith('comment.')) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.comments(projectId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.sections(projectId) });
    if (type === 'comment.promoted') {
      void queryClient.invalidateQueries({ queryKey: queryKeys.discussions(projectId) });
    }
  } else if (type.startsWith('discussion.')) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.discussions(projectId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.audit(projectId) });
    if (
      type === 'discussion.created' ||
      type === 'discussion.stage_changed' ||
      (type as string) === 'discussion.proposal_linked'
    ) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
    }
    const threadId = typeof event.payload.thread_id === 'string' ? event.payload.thread_id : null;
    if (threadId) {
      void queryClient.invalidateQueries({
        queryKey: queryKeys.discussionMessages(projectId, threadId),
      });
    }
  } else if (type.startsWith('file.') || type.startsWith('agent.')) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.sections(projectId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.audit(projectId) });
  } else if (type.startsWith('lease.')) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.leases(projectId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.audit(projectId) });
  } else if (type === 'revision.created') {
    void queryClient.invalidateQueries({ queryKey: queryKeys.revisions(projectId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.sections(projectId) });
  } else if (type.startsWith('compile.')) {
    void queryClient.invalidateQueries({ queryKey: queryKeys.diagnostics(projectId) });
    if (type === 'compile.report_published') {
      const target = event.payload.target as { kind?: unknown } | null | undefined;
      const buildId = event.payload.build_id;
      const status = event.payload.status;
      const hasPdf = event.payload.has_pdf;
      const pageCount = event.payload.page_count;
      const durationMs = event.payload.duration_ms;
      if (
        target?.kind === 'canonical' &&
        typeof buildId === 'string' &&
        buildId.length > 0 &&
        status !== 'failed' &&
        hasPdf !== false
      ) {
        const store = useWorkspaceStore.getState();
        if (store.daemon.compileBackend === 'hub_server') {
          store.updateDaemon({
            activeBuildId: buildId,
            lastCompileStatus: status === 'warnings' ? 'warnings' : 'success',
            ...(typeof pageCount === 'number' ? { pageCount } : {}),
            ...(typeof durationMs === 'number' ? { lastCompileMs: durationMs } : {}),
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

    const closeNow = () => {
      cancelled = true;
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
            handleProjectEvent(projectId, parsed, queryClient, currentPrincipalId);
          }
        } catch {
          // Ignore keepalive / heartbeat comments
        }
      };

      source.onopen = () => {
        retryDelayMs = 1000;
        if (hasConnectedOnce) {
          // Resync collaboration queries immediately after a dropped SSE stream reconnects
          void queryClient.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.clashGroups(projectId) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.comments(projectId) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.discussions(projectId) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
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
