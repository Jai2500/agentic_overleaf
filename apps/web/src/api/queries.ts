import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CreateCommentRequest,
  CreateDiscussionRequest,
  CreateFileRequest,
  CreateProjectRequest,
  CreateProposalRequest,
  CreateRevisionRequest,
  DiscussionThread,
  EndorseMessageRequest,
  LinkCommentRequest,
  MergeProposalRequest,
  PostDiscussionMessageRequest,
  ProjectInviteRole,
  ProjectMemberRole,
  PromoteCommentRequest,
  ProposalRevisionCompareMode,
  RegisterAgentRequest,
  RejectProposalRequest,
  RenameFileRequest,
  UpdateAgentRequest,
  UpdateCommentStatusRequest,
  UpdateDiscussionStageRequest,
  UpdateProjectPolicyRequest,
  UpdateProposalVisibilityRequest,
} from '@colatex/shared';
import { apiClient } from './client';
import { isProjectSseConnected } from './sse';
import { applyMarkDiscussionReadToThreads } from '../features/discussionMentions';
import {
  sanitizeSyncPollIntervalMs,
  useWorkspaceStore,
} from '../stores/workspaceStore';

/**
 * Resolves the effective collaboration polling interval for proposals,
 * discussions, discussion messages, and comments:
 * - Configured positive interval (`5s`, `10s`, `15s`, `30s`): always poll on
 *   that cadence in foreground tabs (reliable even if an SSE tunnel silently stalls).
 * - `0` (`SSE`-only mode): quiet 5-minute safety poll while SSE is connected,
 *   tightening to a 15-second fallback when SSE is disconnected.
 */
export function resolveCollabPollIntervalMs(
  configuredMs: number,
  sseConnected: boolean,
): number | false {
  const safeMs = sanitizeSyncPollIntervalMs(configuredMs);
  if (safeMs > 0) return safeMs;
  return sseConnected ? 300_000 : 15_000;
}

export const queryKeys = {
  me: ['auth', 'me'] as const,
  projects: ['projects'] as const,
  manifest: (projectId: string) => ['project', projectId, 'manifest'] as const,
  proposals: (projectId: string) => ['project', projectId, 'proposals'] as const,
  proposal: (projectId: string, proposalId: string) =>
    ['project', projectId, 'proposal', proposalId] as const,
  proposalRevisions: (projectId: string, proposalId: string) =>
    ['project', projectId, 'proposal-revisions', proposalId] as const,
  proposalRevisionDiff: (
    projectId: string,
    proposalId: string,
    revNum: number,
    compareTo: ProposalRevisionCompareMode,
  ) => ['project', projectId, 'proposal-revision-diff', proposalId, revNum, compareTo] as const,
  proposalConflicts: (projectId: string, proposalId: string) =>
    ['project', projectId, 'proposal-conflicts', proposalId] as const,
  clashGroups: (projectId: string) => ['project', projectId, 'clash-groups'] as const,
  compareProposals: (projectId: string, proposalIds: readonly string[]) =>
    ['project', projectId, 'compare-proposals', ...[...proposalIds].sort()] as const,
  sections: (projectId: string) => ['project', projectId, 'sections'] as const,
  audit: (projectId: string) => ['project', projectId, 'audit'] as const,
  leases: (projectId: string) => ['project', projectId, 'leases'] as const,
  comments: (projectId: string) => ['project', projectId, 'comments'] as const,
  discussions: (projectId: string) => ['project', projectId, 'discussions'] as const,
  discussionMessages: (projectId: string, threadId: string) =>
    ['project', projectId, 'discussion', threadId, 'messages'] as const,
  revisions: (projectId: string) => ['project', projectId, 'revisions'] as const,
  revisionDiff: (projectId: string, fromId: string, toId: string) =>
    ['project', projectId, 'revision-diff', fromId, toId] as const,
  provenance: (projectId: string) => ['project', projectId, 'provenance'] as const,
  diagnostics: (projectId: string) => ['project', projectId, 'diagnostics'] as const,
  proposalCompileReport: (projectId: string, proposalId: string) =>
    ['project', projectId, 'proposal-compile-report', proposalId] as const,
};

export function useCurrentPrincipal() {
  return useQuery({
    queryKey: queryKeys.me,
    queryFn: () => apiClient.getMe(),
    retry: false,
    staleTime: 60_000,
  });
}

export function useProjects(enabled = true) {
  return useQuery({
    queryKey: queryKeys.projects,
    queryFn: () => apiClient.listProjects(),
    enabled,
  });
}

export function useProjectManifest(projectId: string | null) {
  return useQuery({
    queryKey: projectId ? queryKeys.manifest(projectId) : ['project', 'none', 'manifest'],
    queryFn: () => apiClient.getProjectManifest(projectId!),
    enabled: Boolean(projectId),
  });
}

export function useProposals(projectId: string | null) {
  const syncPollIntervalMs = useWorkspaceStore((s) => s.syncPollIntervalMs);
  return useQuery({
    queryKey: projectId ? queryKeys.proposals(projectId) : ['project', 'none', 'proposals'],
    queryFn: () => apiClient.listProposals(projectId!),
    enabled: Boolean(projectId),
    staleTime: 5_000,
    refetchOnWindowFocus: true,
    refetchInterval: () =>
      resolveCollabPollIntervalMs(syncPollIntervalMs, isProjectSseConnected(projectId)),
    refetchIntervalInBackground: false,
  });
}

export function useProposalDetail(projectId: string | null, proposalId: string | null) {
  return useQuery({
    queryKey:
      projectId && proposalId
        ? queryKeys.proposal(projectId, proposalId)
        : ['project', 'none', 'proposal'],
    queryFn: () => apiClient.getProposal(projectId!, proposalId!),
    enabled: Boolean(projectId && proposalId),
    staleTime: 30_000,
  });
}

export function useProposalRevisions(
  projectId: string | null,
  proposalId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey:
      projectId && proposalId
        ? queryKeys.proposalRevisions(projectId, proposalId)
        : ['project', 'none', 'proposal-revisions'],
    queryFn: () => apiClient.listProposalRevisions(projectId!, proposalId!),
    enabled: Boolean(projectId && proposalId && enabled),
    staleTime: 30_000,
    retry: false,
  });
}

export function useProposalRevisionDiff(
  projectId: string | null,
  proposalId: string | null,
  revNum: number | null,
  compareTo: ProposalRevisionCompareMode,
  enabled: boolean,
) {
  return useQuery({
    queryKey:
      projectId && proposalId && revNum !== null
        ? queryKeys.proposalRevisionDiff(projectId, proposalId, revNum, compareTo)
        : ['project', 'none', 'proposal-revision-diff'],
    queryFn: () => apiClient.getProposalRevisionDiff(projectId!, proposalId!, revNum!, compareTo),
    enabled: Boolean(projectId && proposalId && revNum !== null && revNum >= 1 && enabled),
    staleTime: 60_000,
    retry: false,
  });
}

export function useClashGroups(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: projectId ? queryKeys.clashGroups(projectId) : ['project', 'none', 'clash-groups'],
    queryFn: () => apiClient.listClashGroups(projectId!),
    enabled: Boolean(projectId && enabled),
    staleTime: 20_000,
    retry: false,
  });
}

export function useProjectSections(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: projectId ? queryKeys.sections(projectId) : ['project', 'none', 'sections'],
    queryFn: () => apiClient.listSections(projectId!),
    enabled: Boolean(projectId && enabled),
    staleTime: 30_000,
    retry: false,
  });
}

export function useCompareProposals(
  projectId: string | null,
  proposalIds: readonly string[],
  enabled = true,
) {
  const normalizedIds = [...proposalIds].filter(Boolean);
  return useQuery({
    queryKey:
      projectId && normalizedIds.length >= 2
        ? queryKeys.compareProposals(projectId, normalizedIds)
        : ['project', 'none', 'compare-proposals'],
    queryFn: () => apiClient.compareProposals(projectId!, normalizedIds),
    enabled: Boolean(projectId && enabled && normalizedIds.length >= 2),
    staleTime: 20_000,
    retry: false,
  });
}

export function useProjectAudit(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: projectId ? queryKeys.audit(projectId) : ['project', 'none', 'audit'],
    queryFn: () => apiClient.listAuditEvents(projectId!),
    enabled: Boolean(projectId && enabled),
    staleTime: 30_000,
    retry: false,
  });
}

export function useProjectLeases(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: projectId ? queryKeys.leases(projectId) : ['project', 'none', 'leases'],
    queryFn: () => apiClient.listLeases(projectId!),
    enabled: Boolean(projectId && enabled),
    staleTime: 15_000,
    retry: false,
  });
}

export function useComments(projectId: string | null) {
  const syncPollIntervalMs = useWorkspaceStore((s) => s.syncPollIntervalMs);
  return useQuery({
    queryKey: projectId ? queryKeys.comments(projectId) : ['project', 'none', 'comments'],
    queryFn: () => apiClient.listComments(projectId!),
    enabled: Boolean(projectId),
    staleTime: 5_000,
    refetchOnWindowFocus: true,
    refetchInterval: () =>
      resolveCollabPollIntervalMs(syncPollIntervalMs, isProjectSseConnected(projectId)),
    refetchIntervalInBackground: false,
  });
}

export function useDiscussions(projectId: string | null) {
  const syncPollIntervalMs = useWorkspaceStore((s) => s.syncPollIntervalMs);
  return useQuery({
    queryKey: projectId ? queryKeys.discussions(projectId) : ['project', 'none', 'discussions'],
    queryFn: () => apiClient.listDiscussions(projectId!),
    enabled: Boolean(projectId),
    staleTime: 5_000,
    refetchOnWindowFocus: true,
    refetchInterval: () =>
      resolveCollabPollIntervalMs(syncPollIntervalMs, isProjectSseConnected(projectId)),
    refetchIntervalInBackground: false,
  });
}

export function useDiscussionMessages(projectId: string | null, threadId: string | null) {
  const syncPollIntervalMs = useWorkspaceStore((s) => s.syncPollIntervalMs);
  return useQuery({
    queryKey:
      projectId && threadId
        ? queryKeys.discussionMessages(projectId, threadId)
        : ['project', 'none', 'discussion', 'messages'],
    queryFn: () => apiClient.listDiscussionMessages(projectId!, threadId!),
    enabled: Boolean(projectId && threadId),
    staleTime: 5_000,
    refetchOnWindowFocus: true,
    refetchInterval: () =>
      resolveCollabPollIntervalMs(syncPollIntervalMs, isProjectSseConnected(projectId)),
    refetchIntervalInBackground: false,
  });
}

export function useRevisions(projectId: string | null, enabled = true) {
  return useQuery({
    queryKey: projectId ? queryKeys.revisions(projectId) : ['project', 'none', 'revisions'],
    queryFn: () => apiClient.listRevisions(projectId!),
    enabled: Boolean(projectId && enabled),
  });
}

export function useProvenanceReport(projectId: string | null, enabled: boolean) {
  return useQuery({
    queryKey: projectId ? queryKeys.provenance(projectId) : ['project', 'none', 'provenance'],
    queryFn: () => apiClient.getProvenanceReport(projectId!),
    enabled: Boolean(projectId && enabled),
  });
}

export function useLatestDiagnostics(projectId: string | null) {
  return useQuery({
    queryKey: projectId ? queryKeys.diagnostics(projectId) : ['project', 'none', 'diagnostics'],
    queryFn: () => apiClient.getLatestDiagnostics(projectId!),
    enabled: Boolean(projectId),
    retry: false,
  });
}

export function useProposalCompileReport(
  projectId: string | null,
  proposalId: string | null,
  enabled: boolean,
) {
  return useQuery({
    queryKey:
      projectId && proposalId
        ? queryKeys.proposalCompileReport(projectId, proposalId)
        : ['project', 'none', 'proposal-compile-report', 'none'],
    queryFn: () =>
      apiClient.getLatestCompileReport(projectId!, {
        proposalId: proposalId!,
        severity: 'all',
      }),
    enabled: Boolean(projectId && proposalId && enabled),
    staleTime: 15_000,
    retry: false,
  });
}

// ---- Mutations ----

export function useCreateProject() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateProjectRequest) => apiClient.createProject(input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.projects });
    },
  });
}

export function useImportProjectZip() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ file, projectName }: { file: File; projectName?: string }) =>
      apiClient.importProjectZip(file, projectName),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.projects });
    },
  });
}

export function useCreateFile(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateFileRequest) => apiClient.createFile(projectId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
    },
  });
}

export function useRenameFile(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ fileId, input }: { fileId: string; input: RenameFileRequest }) =>
      apiClient.renameFile(projectId, fileId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
    },
  });
}

export function useDeleteFile(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (fileId: string) => apiClient.deleteFile(projectId, fileId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
    },
  });
}

export function useCreateProposal(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateProposalRequest) => apiClient.createProposal(projectId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.clashGroups(projectId) });
    },
  });
}

export function useUpdateProposalVisibility(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      proposalId,
      input,
    }: {
      proposalId: string;
      input: UpdateProposalVisibilityRequest;
    }) => apiClient.updateProposalVisibility(projectId, proposalId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
    },
  });
}

export function useMergeProposal(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ proposalId, input }: { proposalId: string; input: MergeProposalRequest }) =>
      apiClient.mergeProposal(projectId, proposalId, input),
    onSuccess: (_data, variables) => {
      void qc.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
      void qc.invalidateQueries({
        queryKey: queryKeys.proposal(projectId, variables.proposalId),
      });
      void qc.invalidateQueries({ queryKey: queryKeys.clashGroups(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.revisions(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.discussions(projectId) });
    },
  });
}

export function useRejectProposal(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ proposalId, input }: { proposalId: string; input: RejectProposalRequest }) =>
      apiClient.rejectProposal(projectId, proposalId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.clashGroups(projectId) });
    },
  });
}

export function useCreateComment(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateCommentRequest) => apiClient.createComment(projectId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.comments(projectId) });
    },
  });
}

export function useUpdateCommentStatus(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ threadId, input }: { threadId: string; input: UpdateCommentStatusRequest }) =>
      apiClient.updateCommentStatus(projectId, threadId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.comments(projectId) });
    },
  });
}

export function usePromoteComment(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ threadId, input }: { threadId: string; input: PromoteCommentRequest }) =>
      apiClient.promoteComment(projectId, threadId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.comments(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.discussions(projectId) });
    },
  });
}

export function useLinkComment(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ threadId, input }: { threadId: string; input: LinkCommentRequest }) =>
      apiClient.linkComment(projectId, threadId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.comments(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.discussions(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
    },
  });
}

export function useCreateDiscussion(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateDiscussionRequest) => apiClient.createDiscussion(projectId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.discussions(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
    },
  });
}

export function usePostDiscussionMessage(projectId: string, threadId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: PostDiscussionMessageRequest) =>
      apiClient.postDiscussionMessage(projectId, threadId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.discussionMessages(projectId, threadId) });
      void qc.invalidateQueries({ queryKey: queryKeys.discussions(projectId) });
    },
  });
}

export function useEndorseMessage(projectId: string, threadId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ messageId, input }: { messageId: string; input: EndorseMessageRequest }) =>
      apiClient.endorseMessage(projectId, threadId, messageId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.discussionMessages(projectId, threadId) });
    },
  });
}

export function useUpdateDiscussionStage(projectId: string, threadId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateDiscussionStageRequest) =>
      apiClient.updateDiscussionStage(projectId, threadId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.discussions(projectId) });
    },
  });
}

export function useLinkProposalToDiscussion(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ threadId, proposalId }: { threadId: string; proposalId: string }) =>
      apiClient.linkProposalToDiscussion(projectId, threadId, proposalId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.discussions(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
    },
  });
}

export function useMarkDiscussionRead(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (threadId: string) => apiClient.markDiscussionRead(projectId, threadId),
    onSuccess: (res) => {
      qc.setQueryData<DiscussionThread[]>(queryKeys.discussions(projectId), (prev) =>
        applyMarkDiscussionReadToThreads(prev, res),
      );
    },
  });
}

/**
 * Snapshots the thread's pre-open `last_read_at` for the active viewing session
 * and marks the thread read on the server only while both the panel (`isVisible`)
 * and the browser tab (`document.visibilityState !== 'hidden'`) are actively visible.
 * Keeping the snapshot stable during the session lets newly-unread messages
 * stay gently highlighted while the user reads them even as rail/list badges clear.
 */
export function useDiscussionReadTracker(
  projectId: string,
  thread: Pick<DiscussionThread, 'id' | 'unread_mention_count' | 'last_mentioned_at' | 'last_read_at'>,
  isVisible = true,
): string | null {
  const { mutate: markRead } = useMarkDiscussionRead(projectId);
  const [isTabVisible, setIsTabVisible] = useState<boolean>(() =>
    typeof document === 'undefined' ? true : document.visibilityState !== 'hidden',
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const handleVisibilityChange = () => {
      setIsTabVisible(document.visibilityState !== 'hidden');
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, []);

  const activeViewing = isVisible && isTabVisible;

  const [baseline, setBaseline] = useState<{ threadId: string; readAt: string | null }>(() => ({
    threadId: thread.id,
    readAt: thread.last_read_at ?? null,
  }));
  const prevViewingRef = useRef<{ threadId: string; active: boolean }>({
    threadId: thread.id,
    active: activeViewing,
  });
  const lastMarkedKeyRef = useRef<string | null>(null);

  const unreadCount = thread.unread_mention_count ?? 0;
  const lastMentionedAt = thread.last_mentioned_at ?? '';
  const threadLastReadAt = thread.last_read_at ?? null;

  useEffect(() => {
    const prev = prevViewingRef.current;
    const threadChanged = prev.threadId !== thread.id;
    const becameVisible = !prev.active && activeViewing;

    if (threadChanged || becameVisible) {
      lastMarkedKeyRef.current = null;
      setBaseline({ threadId: thread.id, readAt: threadLastReadAt });
    }
    prevViewingRef.current = { threadId: thread.id, active: activeViewing };

    if (!activeViewing || unreadCount <= 0) return;

    const dedupeKey = `${thread.id}:${lastMentionedAt}:${unreadCount}`;
    if (lastMarkedKeyRef.current === dedupeKey) return;
    lastMarkedKeyRef.current = dedupeKey;

    markRead(thread.id, {
      onError: () => {
        if (lastMarkedKeyRef.current === dedupeKey) {
          lastMarkedKeyRef.current = null;
        }
      },
    });
  }, [activeViewing, thread.id, threadLastReadAt, unreadCount, lastMentionedAt, markRead]);

  return baseline.threadId === thread.id ? baseline.readAt : threadLastReadAt;
}

export function useCreateRevision(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateRevisionRequest) => apiClient.createRevision(projectId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.revisions(projectId) });
    },
  });
}

export function useRestoreRevision(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ revisionId, mode }: { revisionId: string; mode: 'direct' | 'proposal' }) =>
      apiClient.restoreRevision(projectId, revisionId, mode),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.revisions(projectId) });
      void qc.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
    },
  });
}

export function useRegisterAgent(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (
      input: RegisterAgentRequest & {
        avatar_color?: string;
        avatar_url?: string | null;
      },
    ) => apiClient.registerAgent(projectId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
    },
  });
}

export function useUpdateAgent(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      agentId,
      input,
    }: {
      agentId: string;
      input: UpdateAgentRequest & {
        display_name?: string;
        role_tag?: string | null;
        harness_hint?: string | null;
        avatar_color?: string;
        avatar_url?: string | null;
      };
    }) => apiClient.updateAgent(projectId, agentId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
    },
  });
}

export function useUpdateProjectPolicy(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateProjectPolicyRequest) =>
      apiClient.updateProjectPolicy(projectId, input),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
    },
  });
}

export function useUpdateMemberRole(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      principalId,
      role,
    }: {
      principalId: string;
      role: ProjectMemberRole;
    }) => apiClient.updateMemberRole(projectId, principalId, role),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
    },
  });
}

export function useRemoveMember(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (principalId: string) => apiClient.removeMember(projectId, principalId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
    },
  });
}

export function useRotateInviteLink(projectId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (role: ProjectInviteRole) => apiClient.rotateInviteLink(projectId, role),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.manifest(projectId) });
    },
  });
}
