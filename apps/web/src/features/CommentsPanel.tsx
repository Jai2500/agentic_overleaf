import React, { useMemo, useState } from 'react';
import {
  MessageSquare,
  CheckCircle2,
  RotateCcw,
  ArrowUpRight,
  Send,
  MapPin,
  AlignLeft,
  List,
  Check,
  X,
} from 'lucide-react';
import type {
  CommentThread,
  DocumentFile,
  Principal,
  ProjectMemberRole,
  Proposal,
} from '@colatex/shared';
import {
  useCreateComment,
  usePromoteComment,
  useUpdateCommentStatus,
} from '../api/queries';
import type { ProjectYjsManager } from '../stores/yjsManager';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { getRoleCapabilities } from '../stores/permissions';
import { PrincipalBadge } from '../components/PrincipalBadge';
import { MentionTextarea } from '../components/MentionTextarea';
import { LinkedMarkdownMessage } from '../components/LinkedMessageText';
import { extractInlineMentions } from './discussionMentions';
import {
  acceptAllTrackedChanges,
  acceptTrackedChange,
  rejectAllTrackedChanges,
  rejectTrackedChange,
  type ResolvedTrackedChange,
} from '../editor/trackChanges';
import { computeAlignedCardPositions } from './alignedLayout';
import { TrackedChangeCard } from './TrackedChangeCard';

const EMPTY_LINE_OFFSETS: Record<number, number> = {};

interface CommentsPanelProps {
  projectId: string;
  currentPrincipal?: Principal;
  currentUserRole?: ProjectMemberRole;
  files: DocumentFile[];
  yjsManager: ProjectYjsManager | null;
  principalsById: Map<string, Principal>;
  comments: CommentThread[];
  proposals?: Proposal[];
  isVisible?: boolean;
}

export const CommentsPanel: React.FC<CommentsPanelProps> = React.memo(({
  projectId,
  currentPrincipal,
  currentUserRole,
  files,
  yjsManager,
  principalsById,
  comments,
  proposals,
  isVisible = true,
}) => {
  const { canEdit, canComment } = getRoleCapabilities(currentUserRole);
  const activeFileId = useWorkspaceStore((s) => s.activeFileId);
  const activeCommentThreadId = useWorkspaceStore((s) => s.activeCommentThreadId);
  const setActiveCommentThreadId = useWorkspaceStore((s) => s.setActiveCommentThreadId);
  const reviewAlignmentMode = useWorkspaceStore((s) => s.reviewAlignmentMode);
  const setReviewAlignmentMode = useWorkspaceStore((s) => s.setReviewAlignmentMode);
  const activeTrackedChangeId = useWorkspaceStore((s) => s.activeTrackedChangeId);
  const setActiveTrackedChangeId = useWorkspaceStore((s) => s.setActiveTrackedChangeId);
  const activeFileTrackedChanges = useWorkspaceStore((s) => s.activeFileTrackedChanges);
  const subscribeAlignedMetrics = isVisible && reviewAlignmentMode === 'aligned';
  const editorLineOffsets = useWorkspaceStore((s) =>
    subscribeAlignedMetrics ? s.editorLineOffsets : EMPTY_LINE_OFFSETS,
  );
  const editorViewportHeight = useWorkspaceStore((s) =>
    subscribeAlignedMetrics ? s.editorViewportHeight : 600,
  );
  const jumpToEditorLine = useWorkspaceStore((s) => s.jumpToEditorLine);
  const openDrawerTab = useWorkspaceStore((s) => s.openDrawerTab);
  const openProposalInDrawer = useWorkspaceStore((s) => s.openProposalInDrawer);
  const proposalsById = useMemo(
    () => new Map((proposals ?? []).map((p) => [p.id, p])),
    [proposals],
  );

  const createComment = useCreateComment(projectId);
  const updateStatus = useUpdateCommentStatus(projectId);
  const promoteComment = usePromoteComment(projectId);

  const [statusFilter, setStatusFilter] = useState<'open' | 'resolved'>('open');
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [promotingId, setPromotingId] = useState<string | null>(null);
  const [promoteTitle, setPromoteTitle] = useState('');
  const [promoteStage, setPromoteStage] = useState<'open_qa' | 'framing' | 'blind_propose'>('open_qa');

  const filesById = useMemo(() => new Map(files.map((f) => [f.id, f])), [files]);
  const activeFile = activeFileId ? filesById.get(activeFileId) ?? null : null;

  const filtered = useMemo(
    () =>
      comments.filter((t) =>
        statusFilter === 'open' ? t.status !== 'resolved' : t.status === 'resolved',
      ),
    [comments, statusFilter],
  );

  const isCommentInActiveFile = (thread: CommentThread): boolean => {
    if (!activeFile) return true;
    return thread.file_id === activeFile.id || thread.file_path === activeFile.path;
  };

  const activeFileComments = useMemo(
    () => filtered.filter(isCommentInActiveFile),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filtered, activeFile?.id, activeFile?.path],
  );
  const otherFileGroups = useMemo(() => {
    const activeIds = new Set(activeFileComments.map((t) => t.thread_id));
    const grouped = new Map<string, { filePath: string; count: number; firstLine: number }>();
    for (const thread of filtered) {
      if (activeIds.has(thread.thread_id)) continue;
      const filePath = thread.file_path ?? filesById.get(thread.file_id)?.path ?? 'main.tex';
      const line = Math.max(1, thread.fallback_start_line ?? 1);
      const existing = grouped.get(filePath);
      if (existing) {
        existing.count += 1;
        existing.firstLine = Math.min(existing.firstLine, line);
      } else {
        grouped.set(filePath, { filePath, count: 1, firstLine: line });
      }
    }
    return Array.from(grouped.values());
  }, [filtered, activeFileComments, filesById]);
  const otherFileCommentCount = filtered.length - activeFileComments.length;

  const visibleTrackedChanges = statusFilter === 'open' ? activeFileTrackedChanges : [];
  const alignedTotalCount = activeFileComments.length + visibleTrackedChanges.length;
  const listAllTotalCount = filtered.length + visibleTrackedChanges.length;

  const alignedLayout = useMemo(() => {
    if (reviewAlignmentMode !== 'aligned') return null;
    const layoutItems: Array<{ id: string; line: number; estimatedHeight: number }> = [];
    for (const tc of visibleTrackedChanges) {
      layoutItems.push({
        id: `tc:${tc.id}`,
        line: tc.line,
        estimatedHeight: 124,
      });
    }
    for (const thread of activeFileComments) {
      const msgLines = thread.comments.length;
      layoutItems.push({
        id: `cmt:${thread.thread_id}`,
        line: thread.fallback_start_line ?? 1,
        estimatedHeight: 148 + Math.min(3, Math.max(0, msgLines - 1)) * 44,
      });
    }
    return computeAlignedCardPositions(
      layoutItems,
      editorLineOffsets,
      10,
      editorViewportHeight,
    );
  }, [
    reviewAlignmentMode,
    visibleTrackedChanges,
    activeFileComments,
    editorLineOffsets,
    editorViewportHeight,
  ]);

  const nearestAboveLine = useMemo(() => {
    if (!alignedLayout) return null;
    const above = alignedLayout.positions.filter((p) => p.visibility === 'above');
    return above.length > 0 ? above[above.length - 1].line : null;
  }, [alignedLayout]);

  const nearestBelowLine = useMemo(() => {
    if (!alignedLayout) return null;
    const below = alignedLayout.positions.filter((p) => p.visibility === 'below');
    return below.length > 0 ? below[0].line : null;
  }, [alignedLayout]);

  const allAlignedOffscreen = Boolean(
    alignedLayout &&
      alignedLayout.positions.length > 0 &&
      alignedLayout.aboveCount + alignedLayout.belowCount === alignedLayout.positions.length,
  );
  const primaryOffscreenLine =
    nearestBelowLine ?? nearestAboveLine ?? alignedLayout?.positions[0]?.line ?? 1;

  const handleAcceptTracked = (change: ResolvedTrackedChange) => {
    if (!canEdit || !yjsManager || !activeFileId) return;
    const managed = yjsManager.getOrOpenFileDoc(activeFileId);
    acceptTrackedChange(managed.ydoc, managed.ytext, change.id);
    if (activeTrackedChangeId === change.id) setActiveTrackedChangeId(null);
  };

  const handleRejectTracked = (change: ResolvedTrackedChange) => {
    if (!canEdit || !yjsManager || !activeFileId) return;
    const managed = yjsManager.getOrOpenFileDoc(activeFileId);
    rejectTrackedChange(managed.ydoc, change.id);
    if (activeTrackedChangeId === change.id) setActiveTrackedChangeId(null);
  };

  const handleAcceptAllTracked = () => {
    if (!canEdit || !yjsManager || !activeFileId) return;
    const managed = yjsManager.getOrOpenFileDoc(activeFileId);
    acceptAllTrackedChanges(managed.ydoc, managed.ytext);
    setActiveTrackedChangeId(null);
  };

  const handleRejectAllTracked = () => {
    if (!canEdit || !yjsManager || !activeFileId) return;
    const managed = yjsManager.getOrOpenFileDoc(activeFileId);
    rejectAllTrackedChanges(managed.ydoc);
    setActiveTrackedChangeId(null);
  };

  const handleReply = async (thread: CommentThread) => {
    const body = (replyDrafts[thread.thread_id] ?? '').trim();
    if (!body) return;
    const mentions = extractInlineMentions(body);
    await createComment.mutateAsync({
      file_id: thread.file_id,
      thread_id: thread.thread_id,
      anchor_start_relpos: thread.anchor_start_relpos,
      anchor_end_relpos: thread.anchor_end_relpos,
      quote_selector: thread.quote_selector,
      fallback_start_line: thread.fallback_start_line,
      fallback_end_line: thread.fallback_end_line,
      category: 'comment',
      body_md: body,
      mentions,
    });
    setReplyDrafts((prev) => ({ ...prev, [thread.thread_id]: '' }));
  };

  const handlePromote = async (thread: CommentThread) => {
    const title = promoteTitle.trim() || `Discuss: ${thread.quote_selector.exact.slice(0, 60)}`;
    await promoteComment.mutateAsync({
      threadId: thread.thread_id,
      input: {
        title,
        topics: [],
        initial_stage: promoteStage,
        invited_handles: [],
      },
    });
    setPromotingId(null);
    setPromoteTitle('');
    openDrawerTab('discussions');
  };

  const renderCommentCard = (thread: CommentThread, showConnector: boolean) => {
    const file = filesById.get(thread.file_id);
    const filePath = thread.file_path ?? file?.path ?? 'main.tex';
    const isSelected = activeCommentThreadId === thread.thread_id;

    return (
      <div
        onClick={() => setActiveCommentThreadId(thread.thread_id)}
        className={`relative rounded-xl border bg-white p-3 space-y-2.5 transition-colors ${
          isSelected ? 'border-amber-400 ring-1 ring-amber-200/70 shadow-sm' : 'border-gray-200'
        }`}
      >
        {showConnector && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -left-3 top-4 w-2.5 h-0.5 rounded-full bg-amber-500/75"
          />
        )}

        {/* Quote Anchor Header */}
        <div className="flex items-start justify-between gap-2">
          <button
            type="button"
            onClick={() =>
              jumpToEditorLine(filePath, thread.fallback_start_line ?? 1, 1)
            }
            className="text-left min-w-0 group"
          >
            <div className="inline-flex items-center gap-1 text-[10px] font-mono text-amber-800 group-hover:underline">
              <MapPin className="w-3 h-3" />
              {reviewAlignmentMode === 'aligned'
                ? `Ln ${thread.fallback_start_line ?? 1}`
                : `${filePath}${thread.fallback_start_line ? `:L${thread.fallback_start_line}` : ''}`}
            </div>
            {thread.quote_selector.exact && (
              <blockquote className="mt-1 pl-2 border-l-2 border-amber-300 text-[11px] italic text-gray-600 line-clamp-2">
                &ldquo;{thread.quote_selector.exact}&rdquo;
              </blockquote>
            )}
          </button>

          {canComment && (
            <div className="flex items-center gap-1 shrink-0">
              {thread.status !== 'resolved' ? (
                <button
                  type="button"
                  onClick={() =>
                    void updateStatus.mutateAsync({
                      threadId: thread.thread_id,
                      input: { status: 'resolved' },
                    })
                  }
                  className="p-1 rounded hover:bg-emerald-50 text-gray-500 hover:text-emerald-700"
                  title="Resolve thread"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() =>
                    void updateStatus.mutateAsync({
                      threadId: thread.thread_id,
                      input: { status: 'open' },
                    })
                  }
                  className="p-1 rounded hover:bg-gray-100 text-gray-500 hover:text-gray-800"
                  title="Reopen thread"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}
        </div>

        {/* Thread Messages */}
        <div className="space-y-2 divide-y divide-gray-100">
          {thread.comments.map((msg) => {
            const author = principalsById.get(msg.author_principal_id);
            return (
              <div key={msg.id} className="pt-2 first:pt-0 space-y-1">
                <div className="flex items-center justify-between">
                  <PrincipalBadge
                    principal={author}
                    principalsById={principalsById}
                    fallbackId={msg.author_principal_id}
                    size="xs"
                  />
                  <span className="text-[10px] text-gray-400">
                    {new Date(msg.created_at).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                </div>
                <div className="text-xs text-gray-800 break-words leading-relaxed">
                  <LinkedMarkdownMessage
                    text={msg.body_md}
                    proposals={proposalsById}
                    onOpenProposal={openProposalInDrawer}
                    highlightHandle={currentPrincipal?.handle}
                    highlightAllMention={author?.kind !== 'agent'}
                  />
                </div>
              </div>
            );
          })}
        </div>

        {/* Promote to Board */}
        {thread.promoted_to_discussion_id ? (
          <div className="text-[11px] text-indigo-700 bg-indigo-50 border border-indigo-100 rounded-md px-2 py-1 flex items-center justify-between">
            <span>Promoted to Discussion Board</span>
            <button
              type="button"
              onClick={() => openDrawerTab('discussions')}
              className="font-medium underline"
            >
              Open
            </button>
          </div>
        ) : promotingId === thread.thread_id ? (
          <div className="p-2 rounded-lg bg-indigo-50/70 border border-indigo-200 space-y-2">
            <input
              value={promoteTitle}
              onChange={(e) => setPromoteTitle(e.target.value)}
              placeholder="Discussion topic title..."
              className="w-full rounded border border-indigo-200 bg-white px-2 py-1 text-xs"
            />
            <div className="flex items-center justify-between gap-2">
              <select
                value={promoteStage}
                onChange={(e) =>
                  setPromoteStage(e.target.value as 'open_qa' | 'framing' | 'blind_propose')
                }
                className="rounded border border-indigo-200 bg-white px-2 py-1 text-[11px]"
              >
                <option value="open_qa">Open Q&amp;A</option>
                <option value="framing">SOP: Framing</option>
                <option value="blind_propose">SOP: Blind Round-1</option>
              </select>
              <div className="flex gap-1">
                <button
                  type="button"
                  onClick={() => setPromotingId(null)}
                  className="px-2 py-1 text-[11px] text-gray-600"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => void handlePromote(thread)}
                  className="px-2.5 py-1 rounded bg-indigo-600 text-white text-[11px] font-medium"
                >
                  Promote
                </button>
              </div>
            </div>
          </div>
        ) : canComment ? (
          <div className="flex items-center justify-between pt-1 border-t border-gray-100">
            <button
              type="button"
              onClick={() => {
                setPromotingId(thread.thread_id);
                setPromoteTitle(
                  `Discuss: ${thread.quote_selector.exact.slice(0, 50) || filePath}`,
                );
              }}
              className="inline-flex items-center gap-1 text-[11px] text-indigo-700 hover:underline font-medium"
            >
              <ArrowUpRight className="w-3 h-3" />
              Promote to Board
            </button>
          </div>
        ) : null}

        {/* Reply Input */}
        {canComment && thread.status !== 'resolved' && (
          <div className="flex items-end gap-1.5 pt-1">
            <MentionTextarea
              value={replyDrafts[thread.thread_id] ?? ''}
              onChange={(next) =>
                setReplyDrafts((prev) => ({
                  ...prev,
                  [thread.thread_id]: next,
                }))
              }
              principalsById={principalsById}
              popupPlacement="top"
              rows={1}
              autoGrowMaxRows={3}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleReply(thread);
                }
              }}
              placeholder="Reply (@handle to mention · Shift+Enter for newline)..."
              className="block w-full rounded-md border border-gray-200 px-2.5 py-1 text-xs leading-4 focus:outline-none focus:ring-2 focus:ring-amber-400 resize-none"
            />
            <button
              type="button"
              onClick={() => void handleReply(thread)}
              disabled={!(replyDrafts[thread.thread_id] ?? '').trim()}
              className="p-1.5 rounded-md bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-40"
            >
              <Send className="w-3 h-3" />
            </button>
          </div>
        )}
      </div>
    );
  };

  const hasAnyAlignedItems = visibleTrackedChanges.length > 0 || activeFileComments.length > 0;

  return (
    <div className="flex flex-col h-full">
      {/* Header: Status Filter + Aligned / List All Switcher */}
      <div className="px-3 py-2 border-b border-gray-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="inline-flex rounded-lg bg-gray-100 p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => setStatusFilter('open')}
            className={`px-2 py-1 rounded-md font-medium ${
              statusFilter === 'open'
                ? 'bg-white text-gray-900 shadow-xs'
                : 'text-gray-500 hover:text-gray-800'
            }`}
          >
            Open ({comments.filter((c) => c.status !== 'resolved').length + activeFileTrackedChanges.length})
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter('resolved')}
            className={`px-2 py-1 rounded-md font-medium ${
              statusFilter === 'resolved'
                ? 'bg-white text-gray-900 shadow-xs'
                : 'text-gray-500 hover:text-gray-800'
            }`}
          >
            Resolved ({comments.filter((c) => c.status === 'resolved').length})
          </button>
        </div>

        {/* Editor-Aligned vs List All Switcher */}
        <div
          className="inline-flex rounded-lg bg-gray-100 p-0.5 text-[10.5px]"
          role="group"
          aria-label="Review alignment mode"
        >
          <button
            type="button"
            onClick={() => setReviewAlignmentMode('aligned')}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md font-medium transition-colors ${
              reviewAlignmentMode === 'aligned'
                ? 'bg-white text-gray-900 shadow-xs'
                : 'text-gray-500 hover:text-gray-800'
            }`}
            title="Align review cards vertically to their LaTeX editor lines (active file)"
          >
            <AlignLeft className="w-3 h-3" />
            Aligned ({alignedTotalCount})
          </button>
          <button
            type="button"
            onClick={() => setReviewAlignmentMode('list_all')}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md font-medium transition-colors ${
              reviewAlignmentMode === 'list_all'
                ? 'bg-white text-gray-900 shadow-xs'
                : 'text-gray-500 hover:text-gray-800'
            }`}
            title="Show all review items across every project file in a stacked list"
          >
            <List className="w-3 h-3" />
            List All ({listAllTotalCount})
          </button>
        </div>
      </div>

      {/* Off-screen / Other-Files Context Strip in Aligned Mode */}
      {reviewAlignmentMode === 'aligned' &&
        (otherFileCommentCount > 0 ||
          (alignedLayout && (alignedLayout.aboveCount > 0 || alignedLayout.belowCount > 0))) && (
          <div className="px-3 py-1.5 bg-gray-50 border-b border-gray-200 space-y-1.5 text-[10.5px] text-gray-600 shrink-0">
            {alignedLayout && (alignedLayout.aboveCount > 0 || alignedLayout.belowCount > 0) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {alignedLayout.aboveCount > 0 && nearestAboveLine !== null && activeFile && (
                  <button
                    type="button"
                    onClick={() => jumpToEditorLine(activeFile.path, nearestAboveLine, 1)}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white border border-gray-200 font-mono text-[10px] text-amber-800 hover:border-amber-300 hover:bg-amber-50"
                    title={`Jump editor up to Ln ${nearestAboveLine}`}
                  >
                    ↑ {alignedLayout.aboveCount} above (Ln {nearestAboveLine})
                  </button>
                )}
                {alignedLayout.belowCount > 0 && nearestBelowLine !== null && activeFile && (
                  <button
                    type="button"
                    onClick={() => jumpToEditorLine(activeFile.path, nearestBelowLine, 1)}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white border border-gray-200 font-mono text-[10px] text-amber-800 hover:border-amber-300 hover:bg-amber-50"
                    title={`Jump editor down to Ln ${nearestBelowLine}`}
                  >
                    ↓ {alignedLayout.belowCount} below (Ln {nearestBelowLine})
                  </button>
                )}
              </div>
            )}

            {otherFileGroups.length > 0 && (
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-gray-500">Other files:</span>
                {otherFileGroups.map((grp) => (
                  <button
                    key={grp.filePath}
                    type="button"
                    onClick={() => jumpToEditorLine(grp.filePath, grp.firstLine, 1)}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white border border-gray-200 font-mono text-[10px] text-gray-700 hover:border-amber-300 hover:text-amber-800"
                    title={`Open ${grp.filePath} at Ln ${grp.firstLine}`}
                  >
                    {grp.filePath} ({grp.count})
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setReviewAlignmentMode('list_all')}
                  className="text-indigo-700 hover:underline font-medium ml-auto"
                >
                  List All
                </button>
              </div>
            )}
          </div>
        )}

      {/* Body: Editor-Aligned Margin OR List All Stacked View */}
      {reviewAlignmentMode === 'aligned' ? (
        <div className="flex-1 overflow-y-auto relative">
          {!hasAnyAlignedItems ? (
            <div className="text-center py-10 px-4 text-xs text-gray-500 space-y-1.5">
              <MessageSquare className="w-7 h-7 text-gray-300 mx-auto" />
              <p className="font-medium text-gray-700">
                No {statusFilter} comments or tracked changes in {activeFile?.path ?? 'this file'}
              </p>
              <p className="text-[11px] text-gray-400">
                Switch to <strong>Suggesting</strong> mode to track edits live, or highlight text to add an anchored comment.
              </p>
            </div>
          ) : (
            <div
              className="relative w-full"
              style={{ minHeight: `${alignedLayout?.totalHeight ?? 600}px` }}
            >
              {/* Never show a blank void when all active-file items are scrolled off-screen */}
              {allAlignedOffscreen && activeFile && (
                <div className="sticky top-2 z-20 mx-3 mb-2">
                  <button
                    type="button"
                    onClick={() => jumpToEditorLine(activeFile.path, primaryOffscreenLine, 1)}
                    className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900 hover:bg-amber-100 shadow-xs transition-colors"
                  >
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <MapPin className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                      {alignedTotalCount === 1
                        ? `1 item at Ln ${primaryOffscreenLine}`
                        : `${alignedTotalCount} items off-screen (nearest Ln ${primaryOffscreenLine})`}
                    </span>
                    <span className="font-semibold text-amber-800 shrink-0">
                      Jump to Ln {primaryOffscreenLine} →
                    </span>
                  </button>
                </div>
              )}

              {visibleTrackedChanges.map((tc) => {
                const pos = alignedLayout?.byId[`tc:${tc.id}`];
                if (!pos) return null;
                return (
                  <div
                    key={`tc:${tc.id}`}
                    style={{ top: `${pos.top}px` }}
                    className="absolute left-3 right-3 transition-[top] duration-100 ease-out"
                  >
                    <TrackedChangeCard
                      change={tc}
                      isActive={activeTrackedChangeId === tc.id}
                      canEdit={canEdit}
                      showConnectorLine
                      onSelect={() => setActiveTrackedChangeId(tc.id)}
                      onJumpToLine={() => jumpToEditorLine(tc.filePath, tc.line, 1)}
                      onAccept={() => handleAcceptTracked(tc)}
                      onReject={() => handleRejectTracked(tc)}
                    />
                  </div>
                );
              })}

              {activeFileComments.map((thread) => {
                const pos = alignedLayout?.byId[`cmt:${thread.thread_id}`];
                if (!pos) return null;
                return (
                  <div
                    key={`cmt:${thread.thread_id}`}
                    style={{ top: `${pos.top}px` }}
                    className="absolute left-3 right-3 transition-[top] duration-100 ease-out"
                  >
                    {renderCommentCard(thread, true)}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto p-3 space-y-3">
          {/* Active File Tracked Changes Section */}
          {visibleTrackedChanges.length > 0 && (
            <div className="space-y-2 pb-2 border-b border-gray-200">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10.5px] font-semibold uppercase tracking-wider text-emerald-700">
                  Tracked Changes ({visibleTrackedChanges.length})
                </span>
                {canEdit && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={handleAcceptAllTracked}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-medium hover:bg-emerald-700"
                    >
                      <Check className="w-2.5 h-2.5" />
                      Accept All
                    </button>
                    <button
                      type="button"
                      onClick={handleRejectAllTracked}
                      className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-red-200 bg-white text-red-700 text-[10px] font-medium hover:bg-red-50"
                    >
                      <X className="w-2.5 h-2.5" />
                      Reject All
                    </button>
                  </div>
                )}
              </div>
              {visibleTrackedChanges.map((tc) => (
                <TrackedChangeCard
                  key={tc.id}
                  change={tc}
                  isActive={activeTrackedChangeId === tc.id}
                  canEdit={canEdit}
                  onSelect={() => setActiveTrackedChangeId(tc.id)}
                  onJumpToLine={() => jumpToEditorLine(tc.filePath, tc.line, 1)}
                  onAccept={() => handleAcceptTracked(tc)}
                  onReject={() => handleRejectTracked(tc)}
                />
              ))}
            </div>
          )}

          {filtered.length === 0 && visibleTrackedChanges.length === 0 ? (
            <div className="text-center py-10 text-xs text-gray-500 space-y-1.5">
              <MessageSquare className="w-7 h-7 text-gray-300 mx-auto" />
              <p className="font-medium text-gray-700">No {statusFilter} inline comments</p>
              <p className="text-[11px] text-gray-400">
                Highlight any passage in the LaTeX editor and click &ldquo;Comment on selection&rdquo;.
              </p>
            </div>
          ) : (
            filtered.map((thread) => (
              <React.Fragment key={thread.thread_id}>
                {renderCommentCard(thread, false)}
              </React.Fragment>
            ))
          )}
        </div>
      )}
    </div>
  );
});
