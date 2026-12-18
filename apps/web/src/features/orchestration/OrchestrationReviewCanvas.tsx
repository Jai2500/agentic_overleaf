import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Check,
  CheckCircle2,
  X,
  XCircle,
  Zap,
  AlertTriangle,
  AlertCircle,
  MessageSquare,
  MessagesSquare,
  Share2,
  ArrowUpRight,
  Layers,
  Columns2,
  AlignLeft,
  FileText,
  MessageSquarePlus,
  Copy,
  Pin,
  ThumbsUp,
  Send,
  Lock,
  GitPullRequest,
  GitMerge,
  RotateCcw,
  Sparkles,
  PanelRightOpen,
  Eye,
  EyeOff,
  CheckSquare,
  Square,
  History,
} from 'lucide-react';
import type {
  CommentThread,
  DiscussionMessageType,
  DiscussionThread,
  DocumentFile,
  Principal,
  Project,
  ProjectMemberRole,
  Proposal,
  TrackChangeOverlap,
} from '@colatex/shared';
import { ApiClientError, apiClient, type ProposalDetail } from '../../api/client';
import {
  queryKeys,
  useCompareProposals,
  useCreateComment,
  useCreateDiscussion,
  useDiscussionMessages,
  useDiscussionReadTracker,
  useEndorseMessage,
  useMergeProposal,
  usePostDiscussionMessage,
  useProposalDetail,
  useProposalRevisionDiff,
  useProposalRevisions,
  useRejectProposal,
  useUpdateDiscussionStage,
  useUpdateProposalVisibility,
} from '../../api/queries';
import { buildProposalPreview } from '../../api/daemon';
import { getRoleCapabilities } from '../../stores/permissions';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import type { ProjectYjsManager } from '../../stores/yjsManager';
import {
  acceptAllTrackedChanges,
  acceptTrackedChange,
  rejectTrackedChange,
} from '../../editor/trackChanges';
import { PrincipalBadge } from '../../components/PrincipalBadge';
import {
  ProposalCompileDiagnosticsPanel,
  formatProposalCompileFailureMessage,
  hasCompileReportPdf,
} from '../../components/ProposalCompileDiagnosticsPanel';
import { MentionTextarea } from '../../components/MentionTextarea';
import { LinkedMarkdownMessage, LinkedMessageText } from '../../components/LinkedMessageText';
import {
  buildSideBySideRows,
  classifyProposalFileChanges,
  collapseDiffContext,
  computeLineDiff,
  computeWordDiffTokens,
  extractExpectedMergedHashes,
  isProposalAllNoOp,
  resolveProposalFileDiffView,
  type ProposalDiffLens,
} from '../lineDiff';
import { resolveSupersededProposal } from '../ProposalsPanel';
import {
  buildRevisionOptions,
  createDefaultRevisionSelection,
  formatBinaryChangeBadge,
  isHistoricalRevisionSelection,
  normalizeRevisionSelection,
  shouldFetchProposalRevisionDiff,
  type ProposalRevisionSelection,
} from '../proposalRevisionState';
import {
  buildDiscussionAgentPrompt,
  countSynthesisPoints,
  formatMessageTypeBadge,
  isDiscussionClosed,
  resolveDiscussionLinkedProposalIds,
} from '../DiscussionsPanel';
import { extractInlineMentions, isDiscussionMessageUnreadMention } from '../discussionMentions';
import {
  resolveCommentLocation,
  resolveLinkedCommentsForDiscussion,
} from '../commentLinkage';
import {
  buildDiagnosticAgentPrompt,
  getProposalReviewedFileKey,
  requiresAcceptConfirmation,
  type ProposalWithWarningCounts,
  type SectionActivityEntry,
  type TriageQueueItem,
} from './triageQueue';

interface OrchestrationReviewCanvasProps {
  project: Project;
  currentPrincipal: Principal;
  currentUserRole?: ProjectMemberRole;
  principalsById: Map<string, Principal>;
  agents: Principal[];
  files: DocumentFile[];
  yjsManager: ProjectYjsManager | null;
  proposals: ProposalWithWarningCounts[];
  discussions?: DiscussionThread[];
  comments?: CommentThread[];
  sections: SectionActivityEntry[];
  selectedItem: TriageQueueItem | null;
  activeFileIndex: number;
  lensOverride: ProposalDiffLens | null;
  acceptTriggerNonce: number;
  rejectTriggerNonce: number;
  onChangeActiveFileIndex: (idx: number) => void;
  onChangeLensOverride: (lens: ProposalDiffLens | null) => void;
  onSelectProposalById: (proposalId: string) => void;
  onSelectDiscussionById?: (discussionId: string) => void;
  onSelectComment?: (threadId: string, filePath?: string, line?: number) => void;
  onFocusDiscussionComposer: () => void;
  onAdvanceQueue: () => void;
  onJumpToEditor: (filePath: string, line: number, exitToCoWriting?: boolean) => void;
  onSwitchCompanionTab: (tab: 'discussion' | 'pdf' | 'editor') => void;
}

const WordDiffLineText: React.FC<{
  baseText: string;
  targetText: string;
  side: 'left' | 'right';
}> = ({ baseText, targetText, side }) => {
  const tokens = useMemo(
    () => computeWordDiffTokens(baseText, targetText),
    [baseText, targetText],
  );
  return (
    <>
      {tokens.map((tok, idx) => {
        if (side === 'left') {
          if (tok.kind === 'add') return null;
          if (tok.kind === 'del') {
            return (
              <mark
                key={idx}
                className="bg-red-200/80 text-red-950 rounded-xs px-0.5 [data-appearance='dark']:bg-red-500/35"
              >
                {tok.text}
              </mark>
            );
          }
          return <React.Fragment key={idx}>{tok.text}</React.Fragment>;
        }
        if (tok.kind === 'del') return null;
        if (tok.kind === 'add') {
          return (
            <mark
              key={idx}
              className="bg-emerald-200/80 text-emerald-950 rounded-xs px-0.5 [data-appearance='dark']:bg-emerald-500/35"
            >
              {tok.text}
            </mark>
          );
        }
        return <React.Fragment key={idx}>{tok.text}</React.Fragment>;
      })}
    </>
  );
};

// ---- Standalone Discussion Wide View ----

const WideDiscussionView: React.FC<{
  project: Project;
  currentPrincipal?: Principal;
  thread: DiscussionThread;
  canEdit: boolean;
  canComment: boolean;
  principalsById: Map<string, Principal>;
  proposals: Proposal[];
  discussions: DiscussionThread[];
  comments: CommentThread[];
  filesById: Map<string, DocumentFile>;
  onSelectProposalById: (proposalId: string) => void;
  onSelectDiscussionById?: (discussionId: string) => void;
  onSelectComment?: (threadId: string, filePath?: string, line?: number) => void;
}> = ({
  project,
  currentPrincipal,
  thread,
  canEdit,
  canComment,
  principalsById,
  proposals,
  discussions,
  comments,
  filesById,
  onSelectProposalById,
  onSelectDiscussionById,
  onSelectComment,
}) => {
  const collapseAgentChatter = useWorkspaceStore((s) => s.collapseAgentChatter);
  const setCollapseAgentChatter = useWorkspaceStore((s) => s.setCollapseAgentChatter);
  const viewedBaselineReadAt = useDiscussionReadTracker(project.id, thread);
  const messagesQuery = useDiscussionMessages(project.id, thread.id);
  const postMessage = usePostDiscussionMessage(project.id, thread.id);
  const endorseMessage = useEndorseMessage(project.id, thread.id);
  const updateStage = useUpdateDiscussionStage(project.id, thread.id);

  const [body, setBody] = useState('');
  const [msgType, setMsgType] = useState<DiscussionMessageType>('comment');
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  const messages = messagesQuery.data ?? [];
  const visibleMessages = useMemo(() => {
    if (!collapseAgentChatter) return messages;
    return messages.filter((m) => {
      const author = principalsById.get(m.author_principal_id);
      return (
        !author ||
        author.kind === 'human' ||
        m.message_type === 'synthesis' ||
        m.message_type === 'decision'
      );
    });
  }, [messages, collapseAgentChatter, principalsById]);

  const linkedIds = resolveDiscussionLinkedProposalIds(thread);
  const proposalsById = useMemo(() => new Map(proposals.map((p) => [p.id, p])), [proposals]);
  const closed = isDiscussionClosed(thread);

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!body.trim() || !canComment) return;
    const effectiveMsgType: DiscussionMessageType =
      msgType === 'decision' && !canEdit ? 'comment' : msgType;
    const mentions = extractInlineMentions(body);
    try {
      await postMessage.mutateAsync({
        message_type: effectiveMsgType,
        body_md: body.trim(),
        mentions,
        referenced_hunk_ids: [],
        linked_proposal_ids: linkedIds,
      });
      setBody('');
      setMsgType('comment');
    } catch {
      // Mutation error surfaced via postMessage state
    }
  };

  return (
    <div className="flex flex-col h-full bg-[#FBFBFC]">
      <div className="px-5 py-3.5 bg-white border-b border-gray-200 space-y-2 shrink-0">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="px-2 py-0.5 rounded-full border border-amber-200 bg-amber-50 text-amber-800 text-[10.5px] font-semibold capitalize">
                {thread.stage.replace(/_/g, ' ')}
              </span>
              <span className="text-[11px] text-gray-500">
                Agent turns {thread.agent_turns_since_human}/{thread.max_agent_turns_without_human}
              </span>
            </div>
            <h2 className="text-sm font-semibold text-gray-900 leading-snug">{thread.title}</h2>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                const prompt = buildDiscussionAgentPrompt(thread);
                void navigator.clipboard.writeText(prompt).then(() => {
                  setCopiedPrompt(true);
                  setTimeout(() => setCopiedPrompt(false), 1800);
                });
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-gray-200 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50"
            >
              {copiedPrompt ? (
                <Check className="w-3.5 h-3.5 text-emerald-600" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              {copiedPrompt ? 'Copied Prompt' : 'Copy Agent Prompt'}
            </button>
            <button
              type="button"
              onClick={() => setCollapseAgentChatter(!collapseAgentChatter)}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-xs font-medium ${
                collapseAgentChatter
                  ? 'bg-indigo-50 border-indigo-200 text-indigo-800'
                  : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-50'
              }`}
            >
              {collapseAgentChatter ? (
                <EyeOff className="w-3.5 h-3.5" />
              ) : (
                <Eye className="w-3.5 h-3.5" />
              )}
              {collapseAgentChatter ? 'Agent Chatter Hidden' : 'Collapse Chatter'}
            </button>
            {canEdit && (
              <button
                type="button"
                disabled={updateStage.isPending}
                onClick={() =>
                  void updateStage
                    .mutateAsync({ stage: closed ? 'open_qa' : 'closed' })
                    .catch(() => {})
                }
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-gray-200 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50"
              >
                {closed ? 'Reopen' : 'Close Thread'}
              </button>
            )}
          </div>
        </div>

        {(() => {
          const linkedComments = resolveLinkedCommentsForDiscussion(thread, comments);
          if (linkedIds.length === 0 && linkedComments.length === 0) return null;
          return (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              {linkedIds.map((pid) => {
                const prop = proposalsById.get(pid);
                return (
                  <button
                    key={pid}
                    type="button"
                    onClick={() => onSelectProposalById(pid)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-indigo-200 bg-indigo-50 text-[11px] font-medium text-indigo-800 hover:bg-indigo-100"
                  >
                    <GitPullRequest className="w-3 h-3" />
                    <span>{prop ? prop.title : pid}</span>
                    {prop && (
                      <span className="text-[9.5px] uppercase opacity-75">· {prop.status}</span>
                    )}
                  </button>
                );
              })}
              {linkedComments.map((c) => {
                const loc = resolveCommentLocation(c, filesById);
                return (
                  <button
                    key={c.thread_id}
                    type="button"
                    onClick={() => onSelectComment?.(c.thread_id, loc.filePath, loc.line)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-amber-200 bg-amber-50 text-[11px] font-mono font-medium text-amber-900 hover:bg-amber-100"
                    title={`Jump to linked comment at ${loc.filePath}:L${loc.line}`}
                  >
                    <MessageSquare className="w-3 h-3" />
                    <span>{loc.label}</span>
                  </button>
                );
              })}
            </div>
          );
        })()}
      </div>

      <div className="flex-1 overflow-y-auto px-5 py-4 space-y-3 max-w-4xl w-full mx-auto">
        {thread.stage === 'blind_propose' && (
          <div className="rounded-xl bg-violet-50 border border-violet-200 p-3 flex items-center justify-between gap-3 text-xs text-violet-900">
            <span className="inline-flex items-center gap-1.5 font-semibold">
              <Lock className="w-4 h-4 text-violet-600" />
              Blind Round-1 Active — Independent agent proposals are sealed until revealed.
            </span>
            {canEdit && (
              <button
                type="button"
                onClick={() =>
                  void updateStage.mutateAsync({ stage: 'critique' }).catch(() => {})
                }
                className="px-3 py-1 rounded-md bg-violet-600 text-white text-xs font-medium hover:bg-violet-700 shrink-0"
              >
                Reveal &amp; Advance
              </button>
            )}
          </div>
        )}

        {thread.synthesis_card && (
          <div className="rounded-xl border border-indigo-200 bg-indigo-50/70 p-3.5 space-y-2 text-xs">
            <div className="flex items-center gap-1.5 font-semibold text-indigo-900">
              <Pin className="w-3.5 h-3.5 text-indigo-600" />
              Pinned Thread Summary ({countSynthesisPoints(thread.synthesis_card)} points)
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-indigo-950/90">
              {thread.synthesis_card.consensus.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] font-semibold uppercase tracking-wide text-indigo-700">
                    Consensus
                  </div>
                  <ul className="list-disc pl-4 space-y-0.5">
                    {thread.synthesis_card.consensus.map((c, i) => (
                      <li key={i}>
                        <LinkedMessageText
                          text={c}
                          proposals={proposals}
                          discussions={discussions}
                          comments={comments}
                          onOpenProposal={onSelectProposalById}
                          onOpenDiscussion={onSelectDiscussionById}
                          onOpenComment={onSelectComment}
                          highlightHandle={currentPrincipal?.handle}
                          enableInlineMarkdown
                        />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {thread.synthesis_card.unresolved_tradeoffs.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] font-semibold uppercase tracking-wide text-amber-800">
                    Unresolved Tradeoffs
                  </div>
                  <ul className="list-disc pl-4 space-y-0.5">
                    {thread.synthesis_card.unresolved_tradeoffs.map((t, i) => (
                      <li key={i}>
                        <LinkedMessageText
                          text={t}
                          proposals={proposals}
                          discussions={discussions}
                          comments={comments}
                          onOpenProposal={onSelectProposalById}
                          onOpenDiscussion={onSelectDiscussionById}
                          onOpenComment={onSelectComment}
                          highlightHandle={currentPrincipal?.handle}
                          enableInlineMarkdown
                        />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {thread.synthesis_card.open_human_questions &&
                thread.synthesis_card.open_human_questions.length > 0 && (
                  <div className="space-y-1 md:col-span-2">
                    <div className="text-[10.5px] font-semibold uppercase tracking-wide text-emerald-800">
                      Open Human Questions
                    </div>
                    <ul className="list-disc pl-4 space-y-0.5">
                      {thread.synthesis_card.open_human_questions.map((q, i) => (
                        <li key={i}>
                          <LinkedMessageText
                            text={q}
                            proposals={proposals}
                            discussions={discussions}
                            comments={comments}
                            onOpenProposal={onSelectProposalById}
                            onOpenDiscussion={onSelectDiscussionById}
                            onOpenComment={onSelectComment}
                            highlightHandle={currentPrincipal?.handle}
                            enableInlineMarkdown
                          />
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
            </div>
          </div>
        )}

        {visibleMessages.map((msg) => {
          const author = principalsById.get(msg.author_principal_id);
          const badge = formatMessageTypeBadge(msg.message_type);
          const isUnreadMention = isDiscussionMessageUnreadMention(
            msg,
            currentPrincipal,
            viewedBaselineReadAt,
            author?.kind,
          );
          return (
            <div
              key={msg.id}
              className={`rounded-xl border p-3.5 space-y-2 ${
                isUnreadMention
                  ? 'border-amber-300 bg-amber-50/60'
                  : 'border-gray-200 bg-white'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <PrincipalBadge
                  principal={author}
                  principalsById={principalsById}
                  fallbackId={msg.author_principal_id}
                  size="sm"
                />
                <div className="flex items-center gap-2">
                  {isUnreadMention && (
                    <span className="px-2 py-0.5 rounded-full bg-amber-100 border border-amber-300 text-amber-900 text-[10px] font-semibold whitespace-nowrap">
                      Tagged you
                    </span>
                  )}
                  {badge && (
                    <span className="px-2 py-0.5 rounded bg-indigo-50 border border-indigo-200 text-indigo-800 text-[10px] font-semibold">
                      {badge}
                    </span>
                  )}
                  <span className="text-[10.5px] text-gray-400">
                    {new Date(msg.created_at).toLocaleString([], {
                      month: 'short',
                      day: 'numeric',
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                </div>
              </div>
              <div className="text-xs text-gray-800">
                <LinkedMarkdownMessage
                  text={msg.body_md}
                  proposals={proposals}
                  discussions={discussions}
                  comments={comments}
                  onOpenProposal={onSelectProposalById}
                  onOpenDiscussion={onSelectDiscussionById}
                  onOpenComment={onSelectComment}
                  highlightHandle={currentPrincipal?.handle}
                  highlightAllMention={author?.kind !== 'agent'}
                />
              </div>
              {canComment && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={endorseMessage.isPending}
                    onClick={() =>
                      void endorseMessage.mutateAsync({
                        messageId: msg.id,
                        input: { kind: 'agree' },
                      })
                    }
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-gray-200 bg-gray-50 text-[11px] text-gray-600 hover:bg-indigo-50 hover:text-indigo-700"
                  >
                    <ThumbsUp className="w-3 h-3" />
                    <span>{msg.endorsements?.length ?? 0}</span>
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {canComment && !closed && (
        <form
          onSubmit={(e) => void handleSend(e)}
          className="px-5 py-3 border-t border-gray-200 bg-white shrink-0"
        >
          <div className="max-w-4xl mx-auto space-y-2">
            <MentionTextarea
              value={body}
              onChange={setBody}
              principalsById={principalsById}
              popupPlacement="top"
              rows={2}
              placeholder="Write a reply, decision, or @mention a co-author or agent..."
              className="w-full rounded-lg border border-gray-300 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] px-3 py-2 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
            <div className="flex items-center justify-between">
              <select
                value={msgType}
                onChange={(e) => setMsgType(e.target.value as DiscussionMessageType)}
                className="rounded-md border border-gray-200 bg-gray-50 px-2.5 py-1 text-xs"
              >
                <option value="comment">Comment</option>
                {canEdit && <option value="decision">Decision</option>}
                <option value="question">Question</option>
                <option value="critique">Critique</option>
              </select>
              <button
                type="submit"
                disabled={!body.trim() || postMessage.isPending}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 disabled:opacity-50"
              >
                <Send className="w-3.5 h-3.5" />
                {postMessage.isPending ? 'Posting...' : 'Post Reply'}
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
};

// ---- Competing Proposals Clash Deck View (ABScribe-style) ----

const ComparisonHunkDiff: React.FC<{
  baseText: string;
  proposedText: string;
  startLine: number;
}> = React.memo(({ baseText, proposedText, startLine }) => {
  const diffLines = useMemo(
    () => computeLineDiff(baseText, proposedText, startLine),
    [baseText, proposedText, startLine],
  );
  return (
    <div className="rounded-lg border border-gray-200 overflow-hidden divide-y divide-gray-100">
      {diffLines.map((dl, li) => (
        <div
          key={li}
          className={`px-2 py-0.5 whitespace-pre-wrap break-words ${
            dl.kind === 'add'
              ? 'bg-emerald-50 text-emerald-900'
              : dl.kind === 'del'
                ? 'bg-red-50 text-red-800 line-through opacity-80'
                : 'text-gray-600'
          }`}
        >
          <span className="inline-block w-4 select-none opacity-60">
            {dl.kind === 'add' ? '+' : dl.kind === 'del' ? '-' : ' '}
          </span>
          {dl.text || ' '}
        </div>
      ))}
    </div>
  );
});

const CompetingClashDeckView: React.FC<{
  project: Project;
  item: Extract<TriageQueueItem, { kind: 'clash_group' }>;
  canEdit: boolean;
  canComment: boolean;
  principalsById: Map<string, Principal>;
  files: DocumentFile[];
  yjsManager: ProjectYjsManager | null;
  sections: SectionActivityEntry[];
  onAcceptWinner: (proposal: Proposal) => Promise<void>;
  onSelectProposalById: (proposalId: string) => void;
  onOpenClashResolver: (proposalId: string) => void;
  onPreviewVisualDiff: (proposalId: string) => Promise<void>;
  onDelegateSynthesis: (proposals: Proposal[]) => Promise<void>;
  merging: boolean;
}> = ({
  project,
  item,
  canEdit,
  canComment,
  principalsById,
  files,
  yjsManager,
  sections,
  onAcceptWinner,
  onSelectProposalById,
  onOpenClashResolver,
  onPreviewVisualDiff,
  onDelegateSynthesis,
  merging,
}) => {
  const compareQuery = useCompareProposals(project.id, item.clashGroup.proposal_ids, true);
  const [showCanonical, setShowCanonical] = useState(true);
  const [delegating, setDelegating] = useState(false);

  const matchingSection = sections.find(
    (s) =>
      s.path === item.clashGroup.file_path &&
      item.clashGroup.start_line <= s.endLine &&
      item.clashGroup.end_line >= s.startLine,
  );

  const canonicalExcerpt = useMemo(() => {
    const file = files.find((f) => f.path === item.clashGroup.file_path);
    const fullText = file && yjsManager ? yjsManager.getFileText(file.id) : '';
    if (!fullText) return null;
    const lines = fullText.replace(/\r\n?/g, '\n').split('\n');
    const start = Math.max(1, item.clashGroup.start_line - 2);
    const end = Math.min(lines.length, item.clashGroup.end_line + 2);
    return {
      startLine: start,
      lines: lines.slice(start - 1, end),
    };
  }, [files, yjsManager, item.clashGroup]);

  const compareFile = compareQuery.data?.side_by_side_hunks.find(
    (f) => f.file_path === item.clashGroup.file_path,
  );

  return (
    <div className="flex flex-col h-full bg-[#FBFBFC]">
      <div className="px-5 py-3.5 bg-white border-b border-gray-200 space-y-2.5 shrink-0">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-700">
              <Zap className="w-4 h-4 shrink-0" />
              <span>
                CLASH GROUP · {item.clashGroup.file_path} (L{item.clashGroup.start_line}–
                {item.clashGroup.end_line})
              </span>
              {matchingSection && (
                <span className="font-normal text-gray-500">· § {matchingSection.title}</span>
              )}
            </div>
            <p className="text-xs text-gray-600">
              {item.proposals.length} competing proposals overlap on this region. Compare options
              side-by-side, accept a winner, open the 3-way hunk resolver, or delegate synthesis.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {canEdit && item.proposals[0] && (
              <button
                type="button"
                onClick={() => onOpenClashResolver(item.proposals[0].id)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-red-600 text-white text-xs font-medium hover:bg-red-700"
              >
                <Zap className="w-3.5 h-3.5" />
                3-Way Clash Resolver
              </button>
            )}
            {item.proposals[0] && (
              <button
                type="button"
                onClick={() => void onPreviewVisualDiff(item.proposals[0].id)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-gray-200 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50"
              >
                <Layers className="w-3.5 h-3.5" />
                Visual PDF
              </button>
            )}
            {canEdit && (
              <button
                type="button"
                disabled={delegating}
                onClick={() => {
                  setDelegating(true);
                  void onDelegateSynthesis(item.proposals)
                    .catch(() => {})
                    .finally(() => setDelegating(false));
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-indigo-200 bg-indigo-50 text-xs font-medium text-indigo-800 hover:bg-indigo-100 disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5" />
                {delegating ? 'Creating thread...' : 'Delegate Synthesis'}
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {/* Live Canonical Context */}
        {canonicalExcerpt && (
          <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
            <button
              type="button"
              onClick={() => setShowCanonical((v) => !v)}
              className="w-full px-3.5 py-2 bg-gray-50 border-b border-gray-200 flex items-center justify-between text-[11px] font-semibold text-gray-700"
            >
              <span>
                LIVE CANONICAL ({item.clashGroup.file_path} · L{canonicalExcerpt.startLine}–
                {canonicalExcerpt.startLine + canonicalExcerpt.lines.length - 1})
              </span>
              <span className="text-[10px] font-normal text-gray-500">
                {showCanonical ? 'Collapse' : 'Expand'}
              </span>
            </button>
            {showCanonical && (
              <pre className="p-3 text-[11.5px] font-mono leading-relaxed overflow-x-auto text-gray-800">
                {canonicalExcerpt.lines.map((line, i) => (
                  <div key={i} className="flex gap-3">
                    <span className="w-8 text-right text-gray-400 select-none shrink-0">
                      {canonicalExcerpt.startLine + i}
                    </span>
                    <span className="whitespace-pre-wrap break-words">{line || ' '}</span>
                  </div>
                ))}
              </pre>
            )}
          </div>
        )}

        {/* Side-by-Side Competing Options */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5">
          {item.proposals.map((prop, idx) => {
            const optionLabel = String.fromCharCode(65 + idx);
            const author = principalsById.get(prop.author_principal_id);
            const compared = compareFile?.proposals.find((c) => c.proposal_id === prop.id);
            const hunks =
              compared?.hunks ??
              (prop.hunks ?? []).filter((h) => h.file_path === item.clashGroup.file_path);

            return (
              <div
                key={prop.id}
                className="rounded-xl border border-gray-200 bg-white flex flex-col overflow-hidden"
              >
                <div className="p-3.5 border-b border-gray-200 space-y-2 bg-gray-50/60">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-indigo-700">
                        Option {optionLabel}
                      </span>
                      <h3 className="text-xs font-semibold text-gray-900 leading-snug">
                        {prop.title}
                      </h3>
                    </div>
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 shrink-0">
                      v{prop.revision_number}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <PrincipalBadge
                      principal={author}
                      principalsById={principalsById}
                      fallbackId={prop.author_principal_id}
                      size="xs"
                    />
                    <div className="flex items-center gap-1 text-[10px]">
                      <span
                        className={`px-1.5 py-0.5 rounded border font-medium ${
                          prop.verification_badges.compile_status === 'pass'
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : prop.verification_badges.compile_status === 'fail'
                              ? 'bg-red-50 text-red-700 border-red-200'
                              : 'bg-gray-50 text-gray-600 border-gray-200'
                        }`}
                      >
                        Compile: {prop.verification_badges.compile_status}
                      </span>
                      {typeof prop.verification_badges.page_delta === 'number' &&
                        Math.abs(prop.verification_badges.page_delta) >= 0.05 && (
                          <span className="px-1.5 py-0.5 rounded border border-slate-200 bg-slate-50 font-mono text-slate-700">
                            {prop.verification_badges.page_delta >= 0 ? '+' : ''}
                            {prop.verification_badges.page_delta.toFixed(1)}p
                          </span>
                        )}
                    </div>
                  </div>

                  {prop.rationale && (
                    <p className="text-[11px] text-gray-600 leading-relaxed">{prop.rationale}</p>
                  )}
                </div>

                {/* Overlapping Hunk Diff Preview */}
                <div className="flex-1 p-3 space-y-2 font-mono text-[11px] overflow-x-auto">
                  {hunks.length === 0 ? (
                    <div className="text-gray-400 font-sans text-xs">
                      {compareQuery.isLoading ? 'Loading comparison...' : 'No hunk preview available.'}
                    </div>
                  ) : (
                    hunks.map((h) => (
                      <ComparisonHunkDiff
                        key={h.id}
                        baseText={h.base_text}
                        proposedText={h.proposed_text}
                        startLine={h.start_line ?? 1}
                      />
                    ))
                  )}
                </div>

                {/* Option Footer CTAs */}
                <div className="px-3.5 py-2.5 border-t border-gray-200 bg-gray-50/50 flex items-center justify-between gap-2">
                  {canEdit ? (
                    <button
                      type="button"
                      disabled={merging}
                      onClick={() => void onAcceptWinner(prop)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600 text-white text-xs font-medium hover:bg-emerald-700 disabled:opacity-50"
                    >
                      <Check className="w-3.5 h-3.5" />
                      Accept Option {optionLabel}
                    </button>
                  ) : (
                    <span className="text-[10.5px] text-gray-400">Read-only review</span>
                  )}
                  <button
                    type="button"
                    onClick={() => onSelectProposalById(prop.id)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-gray-200 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50"
                  >
                    Inspect Full Diff
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};

// ---- Main Orchestration Review Canvas ----

export const OrchestrationReviewCanvas: React.FC<OrchestrationReviewCanvasProps> = ({
  project,
  currentPrincipal,
  currentUserRole,
  principalsById,
  agents,
  files,
  yjsManager,
  proposals,
  discussions = [],
  comments = [],
  sections,
  selectedItem,
  activeFileIndex,
  lensOverride,
  acceptTriggerNonce,
  rejectTriggerNonce,
  onChangeActiveFileIndex,
  onChangeLensOverride,
  onSelectProposalById,
  onSelectDiscussionById,
  onSelectComment,
  onFocusDiscussionComposer,
  onAdvanceQueue,
  onJumpToEditor,
  onSwitchCompanionTab,
}) => {
  const qc = useQueryClient();
  const { canEdit, canComment } = getRoleCapabilities(currentUserRole);
  const daemonPageBudgetLimit = useWorkspaceStore((s) => s.daemon.pageBudgetLimit);
  const daemonPageCount = useWorkspaceStore((s) => s.daemon.pageCount);
  const diffLayout = useWorkspaceStore((s) => s.orchestrationDiffLayout);
  const setDiffLayout = useWorkspaceStore((s) => s.setOrchestrationDiffLayout);
  const reviewedProposalFiles = useWorkspaceStore((s) => s.reviewedProposalFiles);
  const toggleReviewedProposalFile = useWorkspaceStore((s) => s.toggleReviewedProposalFile);
  const setClashResolverProposalId = useWorkspaceStore((s) => s.setClashResolverProposalId);
  const setProposalPreview = useWorkspaceStore((s) => s.setProposalPreview);
  const closeProposalTabsForProposal = useWorkspaceStore((s) => s.closeProposalTabsForProposal);
  const companionOpen = useWorkspaceStore((s) => s.orchestrationCompanionOpen);
  const setCompanionOpen = useWorkspaceStore((s) => s.setOrchestrationCompanionOpen);
  const setActiveTrackedChangeId = useWorkspaceStore((s) => s.setActiveTrackedChangeId);

  const mergeProposal = useMergeProposal(project.id);
  const rejectProposal = useRejectProposal(project.id);
  const updateVisibility = useUpdateProposalVisibility(project.id);
  const createComment = useCreateComment(project.id);
  const createDiscussion = useCreateDiscussion(project.id);

  const selectedProposal = selectedItem?.kind === 'proposal' ? selectedItem.proposal : null;
  const detailQuery = useProposalDetail(project.id, selectedProposal?.id ?? null);
  const detail = detailQuery.data;

  // In-place proposal revision history & interdiff switcher (strictly lazy when revision_number > 1)
  const [revSelection, setRevSelection] = useState<ProposalRevisionSelection>(() =>
    createDefaultRevisionSelection(selectedProposal?.revision_number ?? 1, 'base'),
  );
  const hasMultipleRevisions = Boolean(selectedProposal && selectedProposal.revision_number > 1);
  const normalizedRevSelection = useMemo(
    () =>
      selectedProposal
        ? normalizeRevisionSelection(revSelection, selectedProposal.revision_number)
        : { revNum: 1, compareTo: 'base' as const },
    [revSelection, selectedProposal],
  );
  const usesRevisionDiffApi = Boolean(
    selectedProposal &&
      shouldFetchProposalRevisionDiff(normalizedRevSelection, selectedProposal.revision_number),
  );
  const isHistoricalRevisionView = Boolean(
    selectedProposal &&
      isHistoricalRevisionSelection(normalizedRevSelection, selectedProposal.revision_number),
  );
  const proposalRevisionsQuery = useProposalRevisions(
    project.id,
    selectedProposal?.id ?? null,
    hasMultipleRevisions,
  );
  const proposalRevDiffQuery = useProposalRevisionDiff(
    project.id,
    selectedProposal?.id ?? null,
    normalizedRevSelection.revNum,
    normalizedRevSelection.compareTo,
    usesRevisionDiffApi,
  );
  const revisionOptions = useMemo(
    () =>
      selectedProposal
        ? buildRevisionOptions(
            selectedProposal.revision_number,
            proposalRevisionsQuery.data?.revisions,
          )
        : [],
    [selectedProposal, proposalRevisionsQuery.data?.revisions],
  );
  const selectedRevOption = useMemo(
    () =>
      revisionOptions.find((o) => o.revisionNumber === normalizedRevSelection.revNum) ??
      revisionOptions[0] ??
      null,
    [revisionOptions, normalizedRevSelection.revNum],
  );

  // Optional predecessor comparison ("Changes since v1")
  const [comparePrevVersion, setComparePrevVersion] = useState(false);
  const predecessorProposal = useMemo(() => {
    if (!selectedProposal?.supersedes_proposal_ids?.length) return null;
    const firstId = selectedProposal.supersedes_proposal_ids[0];
    return resolveSupersededProposal(firstId, proposals);
  }, [selectedProposal, proposals]);
  const prevDetailQuery = useProposalDetail(
    project.id,
    comparePrevVersion && predecessorProposal ? predecessorProposal.id : null,
  );

  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [confirmAcceptOpen, setConfirmAcceptOpen] = useState(false);
  const [rejectPopoverOpen, setRejectPopoverOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [overlapPrompt, setOverlapPrompt] = useState<{
    proposal: Proposal;
    overlaps: TrackChangeOverlap[];
  } | null>(null);
  const [refsExpanded, setRefsExpanded] = useState(false);
  const [compileDiagExpanded, setCompileDiagExpanded] = useState(false);
  const [showFullContext, setShowFullContext] = useState(false);
  const [previewBuilding, setPreviewBuilding] = useState(false);
  const [copiedDiagPrompt, setCopiedDiagPrompt] = useState(false);
  const [askingAgentDiagId, setAskingAgentDiagId] = useState<string | null>(null);

  // Inline line-level comment popover state
  const [commentLineTarget, setCommentLineTarget] = useState<{
    filePath: string;
    line: number;
    lineText: string;
  } | null>(null);
  const [inlineCommentBody, setInlineCommentBody] = useState('');

  // Reset transient per-item UI state ONLY when switching to a different triage item
  useEffect(() => {
    setActionError(null);
    setActionNotice(null);
    setConfirmAcceptOpen(false);
    setRejectPopoverOpen(false);
    setRejectReason('');
    setOverlapPrompt(null);
    setRefsExpanded(false);
    setCompileDiagExpanded(false);
    setShowFullContext(false);
    setComparePrevVersion(false);
    setCommentLineTarget(null);
    setInlineCommentBody('');
  }, [selectedItem?.id]);

  // Sync revision switcher independently: reset on proposal switch, or advance to new latest
  // ONLY when already viewing the previous latest (never interrupting historical review or form drafts)
  const prevSelectedProposalRef = useRef<{ id: string | null; rev: number }>({
    id: selectedProposal?.id ?? null,
    rev: selectedProposal?.revision_number ?? 1,
  });
  useEffect(() => {
    const nextId = selectedProposal?.id ?? null;
    const nextRev = selectedProposal?.revision_number ?? 1;
    const prev = prevSelectedProposalRef.current;
    prevSelectedProposalRef.current = { id: nextId, rev: nextRev };

    if (prev.id !== nextId) {
      setRevSelection(createDefaultRevisionSelection(nextRev, 'base'));
      return;
    }
    if (prev.rev !== nextRev) {
      setRevSelection((cur) =>
        cur.revNum >= prev.rev
          ? normalizeRevisionSelection({ revNum: nextRev, compareTo: cur.compareTo }, nextRev)
          : normalizeRevisionSelection(cur, nextRev),
      );
    }
  }, [selectedProposal?.id, selectedProposal?.revision_number]);

  const existingFilePaths = useMemo(
    () => new Set(files.filter((f) => !f.deleted_at).map((f) => f.path)),
    [files],
  );
  const filesById = useMemo(() => new Map(files.map((f) => [f.id, f])), [files]);

  const selectedProposalFileChanges = useMemo(
    () =>
      selectedProposal
        ? classifyProposalFileChanges(selectedProposal, existingFilePaths)
        : [],
    [selectedProposal, existingFilePaths],
  );

  const proposalDiffState = useMemo(() => {
    if (!selectedProposal) {
      return {
        allTouchedPaths: [] as string[],
        clampedFileIdx: 0,
        activeFilePath: null as string | null,
        activeFileChange: null,
        activeBinaryChange: null,
        activeFileDetail: null,
        resolvedDiffView: null,
        prevFileDetail: null,
        rawDiffLines: [],
        displayRows: [],
        sideBySideRows: [],
      };
    }

    if (usesRevisionDiffApi) {
      const revData = proposalRevDiffQuery.data;
      const textPaths = revData ? Object.keys(revData.files) : [];
      const binaryChanges = revData?.binary_changes ?? [];
      const allTouchedPaths = Array.from(
        new Set([...textPaths, ...binaryChanges.map((b) => b.path)]),
      );
      const clampedFileIdx = Math.max(
        0,
        Math.min(activeFileIndex, Math.max(0, allTouchedPaths.length - 1)),
      );
      const activeFilePath = allTouchedPaths[clampedFileIdx] ?? null;
      const activeBinaryChange =
        binaryChanges.find((b) => b.path === activeFilePath) ?? null;
      const textDiff = activeFilePath && revData ? revData.files[activeFilePath] ?? null : null;
      const rawDiffLines = textDiff ? computeLineDiff(textDiff.before, textDiff.after, 1) : [];
      const displayRows = showFullContext ? rawDiffLines : collapseDiffContext(rawDiffLines, 3);
      const sideBySideRows = diffLayout === 'side-by-side' ? buildSideBySideRows(displayRows) : [];
      return {
        allTouchedPaths,
        clampedFileIdx,
        activeFilePath,
        activeFileChange: null,
        activeBinaryChange,
        activeFileDetail: null,
        resolvedDiffView: null,
        prevFileDetail: null,
        rawDiffLines,
        displayRows,
        sideBySideRows,
      };
    }

    const isConflicted = selectedProposal.mergeability === 'conflicted';
    const detailFilePaths = detail?.files ? Object.keys(detail.files) : [];
    const allTouchedPaths =
      selectedProposalFileChanges.length > 0
        ? selectedProposalFileChanges.map((fc) => fc.path)
        : detailFilePaths.length > 0
          ? detailFilePaths
          : selectedProposal.files_touched;
    const clampedFileIdx = Math.max(
      0,
      Math.min(activeFileIndex, Math.max(0, allTouchedPaths.length - 1)),
    );
    const activeFilePath = allTouchedPaths[clampedFileIdx] ?? null;
    const activeFileChange =
      selectedProposalFileChanges.find((fc) => fc.path === activeFilePath) ?? null;
    const activeFileDetail = activeFilePath && detail?.files ? detail.files[activeFilePath] : null;
    const resolvedDiffView = activeFileDetail
      ? resolveProposalFileDiffView(activeFileDetail, lensOverride ?? undefined, isConflicted)
      : null;
    const prevFileDetail =
      comparePrevVersion && activeFilePath && prevDetailQuery.data?.files
        ? prevDetailQuery.data.files[activeFilePath]
        : null;

    let diffOldText = resolvedDiffView?.oldText ?? '';
    let diffNewText = resolvedDiffView?.newText ?? '';
    let diffStartLine = 1;
    if (comparePrevVersion && prevFileDetail && activeFileDetail) {
      diffOldText = prevFileDetail.proposed ?? prevFileDetail.merged ?? prevFileDetail.base ?? '';
      diffNewText = activeFileDetail.proposed ?? activeFileDetail.merged ?? '';
    } else if (!resolvedDiffView && activeFilePath) {
      const fileHunks = (selectedProposal.hunks ?? []).filter(
        (h) => h.file_path === activeFilePath,
      );
      if (fileHunks.length > 0) {
        diffOldText = fileHunks.map((h) => h.base_text).join('\n');
        diffNewText = fileHunks.map((h) => h.proposed_text).join('\n');
        diffStartLine = fileHunks[0].start_line ?? 1;
      }
    }

    const rawDiffLines = computeLineDiff(diffOldText, diffNewText, diffStartLine);
    const displayRows = showFullContext ? rawDiffLines : collapseDiffContext(rawDiffLines, 3);
    const sideBySideRows = diffLayout === 'side-by-side' ? buildSideBySideRows(displayRows) : [];

    return {
      allTouchedPaths,
      clampedFileIdx,
      activeFilePath,
      activeFileChange,
      activeBinaryChange: null,
      activeFileDetail,
      resolvedDiffView,
      prevFileDetail,
      rawDiffLines,
      displayRows,
      sideBySideRows,
    };
  }, [
    selectedProposal,
    selectedProposalFileChanges,
    usesRevisionDiffApi,
    proposalRevDiffQuery.data,
    detail,
    activeFileIndex,
    lensOverride,
    comparePrevVersion,
    prevDetailQuery.data,
    showFullContext,
    diffLayout,
  ]);

  const executeMerge = async (
    proposal: Proposal,
    trackChangePolicy?: 'block_on_overlap' | 'mark_stale',
  ) => {
    setActionError(null);
    setActionNotice(null);
    setOverlapPrompt(null);
    setConfirmAcceptOpen(false);

    if (proposal.mergeability === 'conflicted') {
      setClashResolverProposalId(proposal.id);
      return;
    }

    try {
      const cachedDetail = qc.getQueryData<ProposalDetail>(
        queryKeys.proposal(project.id, proposal.id),
      );
      const loadedDetail = cachedDetail ?? (await apiClient.getProposal(project.id, proposal.id));
      const hasBlockingWarnings = (loadedDetail.merge_warnings ?? []).some(
        (w) => w.severity === 'blocking',
      );
      if (
        loadedDetail.mergeability === 'conflicted' ||
        (loadedDetail.conflicts?.length ?? 0) > 0 ||
        hasBlockingWarnings
      ) {
        setClashResolverProposalId(proposal.id);
        return;
      }
      const expectedMergedHashes = extractExpectedMergedHashes(loadedDetail) ?? {};
      await mergeProposal.mutateAsync({
        proposalId: proposal.id,
        input: {
          hunk_resolutions: {},
          ...(loadedDetail.live_head_vector
            ? { expected_live_head_vector: loadedDetail.live_head_vector }
            : {}),
          expected_merged_hashes: expectedMergedHashes,
          expected_proposal_revision: loadedDetail.revision_number,
          ...(loadedDetail.head_commit_oid
            ? { expected_head_commit_oid: loadedDetail.head_commit_oid }
            : {}),
          ...(trackChangePolicy ? { track_change_policy: trackChangePolicy } : {}),
        },
      });
      closeProposalTabsForProposal(proposal.id);
      onAdvanceQueue();
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        if (err.code === 'merge_warnings_require_acknowledgement') {
          setClashResolverProposalId(proposal.id);
          return;
        }
        if (err.code === 'live_head_changed') {
          await qc.invalidateQueries({ queryKey: queryKeys.proposals(project.id) });
          await qc.invalidateQueries({ queryKey: queryKeys.proposal(project.id, proposal.id) });
          setActionNotice(
            'Manuscript changed while reviewing — Merge Preview refreshed. Review and accept again.',
          );
          return;
        }
        if (err.code === 'track_change_overlap') {
          const raw = err.details?.track_change_overlaps;
          setOverlapPrompt({
            proposal,
            overlaps: Array.isArray(raw) ? (raw as TrackChangeOverlap[]) : [],
          });
          return;
        }
      }
      const msg = err instanceof Error ? err.message : 'Merge failed';
      if (/conflict|clash|409/i.test(msg)) {
        setClashResolverProposalId(proposal.id);
      } else {
        setActionError(msg);
      }
    }
  };

  const handleAcceptClick = (proposal: ProposalWithWarningCounts) => {
    if (proposal.mergeability === 'conflicted') {
      setClashResolverProposalId(proposal.id);
      return;
    }
    if (requiresAcceptConfirmation(proposal) && !confirmAcceptOpen) {
      setConfirmAcceptOpen(true);
      return;
    }
    void executeMerge(proposal);
  };

  const handleRejectConfirm = async (proposalId: string, reason?: string) => {
    setActionError(null);
    try {
      await rejectProposal.mutateAsync({
        proposalId,
        input: {
          request_revision: false,
          reason: reason?.trim() || 'Rejected during review.',
        },
      });
      setRejectPopoverOpen(false);
      setRejectReason('');
      closeProposalTabsForProposal(proposalId);
      onAdvanceQueue();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Reject failed');
    }
  };

  // Trigger Accept / Reject from keyboard shortcuts (`a` / `x`)
  useEffect(() => {
    if (acceptTriggerNonce <= 0 || !selectedProposal || !canEdit) return;
    if (selectedProposal.status !== 'open' && selectedProposal.status !== 'draft') return;
    handleAcceptClick(selectedProposal);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [acceptTriggerNonce]);

  useEffect(() => {
    if (rejectTriggerNonce <= 0 || !selectedProposal || !canEdit) return;
    if (selectedProposal.status !== 'open' && selectedProposal.status !== 'draft') return;
    setRejectPopoverOpen(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rejectTriggerNonce]);

  const handleCompilePreview = async (
    proposalId: string,
    mode: 'proposal_preview' | 'visual_diff' = 'visual_diff',
  ) => {
    setActionError(null);
    const stateDaemon = useWorkspaceStore.getState().daemon;
    if (stateDaemon.status === 'disconnected' || stateDaemon.status === 'pna_blocked') {
      setActionError('Connect local colatex daemon or Hub compiler to build PDF previews.');
      return;
    }
    setPreviewBuilding(true);
    try {
      const report = await buildProposalPreview(
        stateDaemon.daemonUrl,
        proposalId,
        stateDaemon.pairingToken,
        project.id,
      );
      qc.setQueryData(queryKeys.proposalCompileReport(project.id, proposalId), report);
      void qc.invalidateQueries({ queryKey: queryKeys.proposals(project.id) });
      if (!hasCompileReportPdf(report)) {
        setCompileDiagExpanded(true);
        setActionError(formatProposalCompileFailureMessage(report));
        return;
      }
      setProposalPreview(proposalId, report.page_count_delta ?? null, report.build_id, mode);
      onSwitchCompanionTab('pdf');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'PDF preview build failed');
    } finally {
      setPreviewBuilding(false);
    }
  };

  const handleSubmitInlineComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!commentLineTarget || !inlineCommentBody.trim() || !canComment) return;
    const file = files.find((f) => f.path === commentLineTarget.filePath);
    if (!file) {
      setActionError(`File ${commentLineTarget.filePath} not found in manifest.`);
      return;
    }
    setActionError(null);
    try {
      const mentions = extractInlineMentions(inlineCommentBody);
      await createComment.mutateAsync({
        file_id: file.id,
        proposal_id: selectedProposal?.id ?? null,
        anchor_start_relpos: '',
        anchor_end_relpos: '',
        quote_selector: {
          exact: commentLineTarget.lineText.trim() || `Line ${commentLineTarget.line}`,
          prefix: '',
          suffix: '',
        },
        fallback_start_line: commentLineTarget.line,
        fallback_end_line: commentLineTarget.line,
        category: 'comment',
        body_md: inlineCommentBody.trim(),
        mentions,
      });
      setCommentLineTarget(null);
      setInlineCommentBody('');
      setActionNotice(`Comment added on ${commentLineTarget.filePath}:${commentLineTarget.line}.`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to post inline comment');
    }
  };

  // ---- EMPTY STATE ----
  if (!selectedItem) {
    return (
      <div className="h-full flex flex-col items-center justify-center p-8 text-center bg-[#FBFBFC] space-y-3">
        <CheckCircle2 className="w-10 h-10 text-emerald-500/70" />
        <div className="space-y-1 max-w-sm">
          <h2 className="text-sm font-semibold text-gray-900">All caught up</h2>
          <p className="text-xs text-gray-500 leading-relaxed">
            No open proposals, clashes, or discussions match your current filters. Switch back to
            Co-Writing to draft, or inspect closed items in the left queue.
          </p>
        </div>
        {!companionOpen && (
          <button
            type="button"
            onClick={() => setCompanionOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-gray-200 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50"
          >
            <PanelRightOpen className="w-3.5 h-3.5" />
            Open Companion Pane
          </button>
        )}
      </div>
    );
  }

  // ---- CLASH GROUP VIEW ----
  if (selectedItem.kind === 'clash_group') {
    return (
      <CompetingClashDeckView
        project={project}
        item={selectedItem}
        canEdit={canEdit}
        canComment={canComment}
        principalsById={principalsById}
        files={files}
        yjsManager={yjsManager}
        sections={sections}
        onAcceptWinner={(p) => executeMerge(p)}
        onSelectProposalById={onSelectProposalById}
        onOpenClashResolver={(pid) => setClashResolverProposalId(pid)}
        onPreviewVisualDiff={(pid) => handleCompilePreview(pid, 'visual_diff')}
        onDelegateSynthesis={async (clashProps) => {
          if (!canEdit) return;
          const ids = clashProps.map((p) => p.id);
          const created = await createDiscussion.mutateAsync({
            title: `Synthesize clash in ${selectedItem.clashGroup.file_path} (L${selectedItem.clashGroup.start_line}–${selectedItem.clashGroup.end_line})`,
            scope_type: 'project',
            stage: 'synthesize',
            topics: ['clash-synthesis'],
            initial_message: {
              message_type: 'question',
              body_md: `Competing proposals overlap on \`${selectedItem.clashGroup.file_path}\` (L${selectedItem.clashGroup.start_line}–${selectedItem.clashGroup.end_line}):\n${clashProps
                .map((p) => `- \`${p.id}\`: **${p.title}** — ${p.rationale}`)
                .join('\n')}\n\nPlease synthesize the best combined edit and submit a unified proposal via \`create_proposal\`.`,
              mentions: [],
            },
          });
          for (const pid of ids) {
            await apiClient.linkProposalToDiscussion(project.id, created.id, pid).catch(() => {});
          }
          await qc.invalidateQueries({ queryKey: queryKeys.discussions(project.id) });
          onSwitchCompanionTab('discussion');
        }}
        merging={mergeProposal.isPending}
      />
    );
  }

  // ---- STANDALONE DISCUSSION VIEW ----
  if (selectedItem.kind === 'discussion') {
    return (
      <WideDiscussionView
        key={selectedItem.discussion.id}
        project={project}
        currentPrincipal={currentPrincipal}
        thread={selectedItem.discussion}
        canEdit={canEdit}
        canComment={canComment}
        principalsById={principalsById}
        proposals={proposals}
        discussions={discussions}
        comments={comments}
        filesById={filesById}
        onSelectProposalById={onSelectProposalById}
        onSelectDiscussionById={onSelectDiscussionById}
        onSelectComment={onSelectComment}
      />
    );
  }

  // ---- DIAGNOSTICS GROUP VIEW ----
  if (selectedItem.kind === 'diagnostic_group') {
    const proposerAgents = agents.filter(
      (a) => a.status === 'active' && (a.capability === 'proposer' || a.capability === 'co-editor'),
    );
    return (
      <div className="flex flex-col h-full bg-[#FBFBFC]">
        <div className="px-5 py-3.5 bg-white border-b border-gray-200 flex items-center justify-between gap-3 shrink-0">
          <div>
            <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-red-700">
              <AlertCircle className="w-4 h-4" />
              <span>{selectedItem.title}</span>
            </div>
            <p className="text-[11px] text-gray-500 mt-0.5">
              Jump directly to the failing line in the editor or copy a targeted fix prompt for an
              agent.
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              const prompt = buildDiagnosticAgentPrompt({
                projectId: project.id,
                filePath: selectedItem.filePath,
                diagnostics: selectedItem.diagnostics,
              });
              void navigator.clipboard.writeText(prompt).then(() => {
                setCopiedDiagPrompt(true);
                setTimeout(() => setCopiedDiagPrompt(false), 1800);
              });
            }}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border border-gray-200 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50 shrink-0"
          >
            {copiedDiagPrompt ? (
              <Check className="w-3.5 h-3.5 text-emerald-600" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
            {copiedDiagPrompt ? 'Copied Fix Prompt' : 'Copy Fix Prompt'}
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-2.5 max-w-4xl w-full mx-auto">
          {selectedItem.diagnostics.map((diag) => (
            <div
              key={diag.id}
              className="rounded-xl border border-red-200 bg-white p-3.5 flex items-start justify-between gap-3"
            >
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-mono font-semibold text-red-700">
                    {diag.path}:{diag.line ?? 1}
                  </span>
                  <span className="text-[10px] uppercase tracking-wide text-gray-400">
                    {diag.source}
                  </span>
                </div>
                <p className="text-xs text-gray-900">{diag.message}</p>
                {diag.hint && <p className="text-[11px] text-gray-500">Hint: {diag.hint}</p>}
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => onJumpToEditor(diag.path, diag.line ?? 1, false)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-gray-200 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50"
                >
                  <ArrowUpRight className="w-3.5 h-3.5" />
                  Peek Line
                </button>
                {canEdit && proposerAgents[0] && (
                  <button
                    type="button"
                    disabled={askingAgentDiagId === diag.id}
                    onClick={() => {
                      setAskingAgentDiagId(diag.id);
                      void apiClient
                        .askAgentToFixDiagnostic(project.id, diag, proposerAgents[0].handle)
                        .finally(() => setAskingAgentDiagId(null));
                    }}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-50 border border-indigo-200 text-xs font-medium text-indigo-800 hover:bg-indigo-100 disabled:opacity-50"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    {askingAgentDiagId === diag.id ? 'Notified' : 'Ask Agent'}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  }

  // ---- TRACK CHANGES GROUP VIEW ----
  if (selectedItem.kind === 'track_change_group') {
    return (
      <div className="flex flex-col h-full bg-[#FBFBFC]">
        <div className="px-5 py-3.5 bg-white border-b border-gray-200 flex items-center justify-between gap-3 shrink-0">
          <div>
            <h2 className="text-sm font-semibold text-gray-900">{selectedItem.title}</h2>
            <p className="text-[11px] text-gray-500 mt-0.5">
              Review inline human tracked changes individually or accept all into canonical LaTeX.
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            {canEdit && yjsManager && (
              <button
                type="button"
                onClick={() => {
                  const managed = yjsManager.getOrOpenFileDoc(selectedItem.fileId);
                  acceptAllTrackedChanges(managed.ydoc, managed.ytext);
                  setActiveTrackedChangeId(null);
                  onAdvanceQueue();
                }}
                className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-emerald-600 text-white text-xs font-medium hover:bg-emerald-700"
              >
                <Check className="w-3.5 h-3.5" />
                Accept All ({selectedItem.changes.length})
              </button>
            )}
            <button
              type="button"
              onClick={() => onJumpToEditor(selectedItem.filePath, selectedItem.changes[0]?.line ?? 1, true)}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-gray-200 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50"
            >
              <ArrowUpRight className="w-3.5 h-3.5" />
              Open in Co-Writing
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-2.5 max-w-4xl w-full mx-auto">
          {selectedItem.changes.map((tc) => (
            <div
              key={tc.id}
              className="rounded-xl border border-gray-200 bg-white p-3.5 flex items-start justify-between gap-3"
            >
              <div className="space-y-1 min-w-0">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-emerald-800">
                    L{tc.line}
                  </span>
                  <span className="font-medium text-gray-800">{tc.authorName}</span>
                  <span className="text-[10.5px] uppercase text-gray-400">{tc.kind}</span>
                </div>
                <div className="text-xs font-mono space-y-1">
                  {tc.deletedText && (
                    <div className="px-2 py-1 rounded bg-red-50 text-red-800 line-through">
                      {tc.deletedText}
                    </div>
                  )}
                  {tc.insertedText && (
                    <div className="px-2 py-1 rounded bg-emerald-50 text-emerald-900">
                      {tc.insertedText}
                    </div>
                  )}
                </div>
              </div>
              {canEdit && yjsManager && (
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      const managed = yjsManager.getOrOpenFileDoc(selectedItem.fileId);
                      acceptTrackedChange(managed.ydoc, managed.ytext, tc.id);
                    }}
                    className="px-2.5 py-1 rounded-md bg-emerald-600 text-white text-xs font-medium hover:bg-emerald-700"
                  >
                    Accept
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const managed = yjsManager.getOrOpenFileDoc(selectedItem.fileId);
                      rejectTrackedChange(managed.ydoc, tc.id);
                    }}
                    className="px-2.5 py-1 rounded-md border border-gray-200 bg-white text-xs text-gray-700 hover:bg-red-50 hover:text-red-700"
                  >
                    Discard
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    );
  }

  // ---- PROPOSAL INTEGRATED REVIEW CANVAS ----
  const proposal = selectedItem.proposal;
  const author = principalsById.get(proposal.author_principal_id);
  const isOpen = proposal.status === 'open' || proposal.status === 'draft';
  const isConflicted = proposal.mergeability === 'conflicted';
  const isStaged = proposal.visibility === 'owner_staged';
  const badges = proposal.verification_badges;
  const novelClaims = badges.novel_claim_flags ?? [];
  const missingCites = badges.missing_cites ?? [];
  const missingRefs = badges.missing_refs ?? [];
  const warnings = detail?.merge_warnings ?? [];
  const allNoOp = detail ? !isConflicted && isProposalAllNoOp(detail) : false;

  const fileChanges = selectedProposalFileChanges;
  const {
    allTouchedPaths,
    clampedFileIdx,
    activeFilePath,
    activeFileChange,
    activeBinaryChange,
    activeFileDetail,
    resolvedDiffView,
    rawDiffLines,
    displayRows,
    sideBySideRows,
  } = proposalDiffState;

  const reviewedKey = activeFilePath
    ? getProposalReviewedFileKey(proposal.id, proposal.revision_number, activeFilePath)
    : '';
  const isActiveFileReviewed = Boolean(reviewedKey && reviewedProposalFiles[reviewedKey]);

  const activeSectionBreadcrumb = activeFilePath
    ? sections.find((s) => s.path === activeFilePath && !s.isSynthetic) ?? null
    : null;
  const firstAnchorLine =
    (proposal.hunks ?? []).find((h) => h.file_path === activeFilePath)?.start_line ??
    proposal.hunks?.[0]?.start_line ??
    1;

  const pageLimit = project.policy?.page_budget_limit ?? daemonPageBudgetLimit;
  const projectedPages =
    daemonPageCount !== null && typeof badges.page_delta === 'number'
      ? daemonPageCount + badges.page_delta
      : null;
  const exceedsPageBudget = Boolean(pageLimit && projectedPages && projectedPages > pageLimit);

  return (
    <div className="flex flex-col h-full bg-[#FBFBFC] min-w-0">
      {/* 1. Sticky Decision Header */}
      <div className="px-5 py-3 bg-white border-b border-gray-200 space-y-2 shrink-0">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="text-sm font-semibold text-gray-900 leading-snug">
                {proposal.title}
              </h2>
              {hasMultipleRevisions ? (
                <div className="inline-flex flex-wrap items-center gap-1">
                  <select
                    aria-label="Proposal revision"
                    value={normalizedRevSelection.revNum}
                    title={selectedRevOption?.title ?? `v${normalizedRevSelection.revNum}`}
                    onChange={(e) => {
                      const nextRev = Number(e.target.value);
                      onChangeActiveFileIndex(0);
                      setComparePrevVersion(false);
                      setRevSelection((prev) =>
                        normalizeRevisionSelection(
                          { revNum: nextRev, compareTo: prev.compareTo },
                          proposal.revision_number,
                        ),
                      );
                    }}
                    style={{
                      backgroundColor: 'var(--cx-surface)',
                      borderColor: 'var(--cx-border-strong)',
                      color: 'var(--cx-text)',
                    }}
                    className="rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium focus:outline-none focus:ring-1 focus:ring-indigo-500"
                  >
                    {revisionOptions.map((opt) => (
                      <option key={opt.revisionNumber} value={opt.revisionNumber} title={opt.title}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  {normalizedRevSelection.revNum > 1 && (
                    <div
                      style={{
                        backgroundColor: 'var(--cx-surface-subtle)',
                        borderColor: 'var(--cx-border)',
                      }}
                      className="inline-flex rounded-md border p-0.5 text-[10px]"
                    >
                      <button
                        type="button"
                        onClick={() => {
                          onChangeActiveFileIndex(0);
                          setComparePrevVersion(false);
                          setRevSelection((prev) => ({ ...prev, compareTo: 'base' }));
                        }}
                        className={`px-1.5 py-0.5 rounded font-medium cursor-pointer ${
                          normalizedRevSelection.compareTo === 'base'
                            ? 'bg-indigo-600 text-white'
                            : 'text-gray-600 hover:text-gray-900'
                        }`}
                      >
                        vs Base
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          onChangeActiveFileIndex(0);
                          setComparePrevVersion(false);
                          setRevSelection((prev) => ({ ...prev, compareTo: 'prev' }));
                        }}
                        className={`px-1.5 py-0.5 rounded font-medium cursor-pointer ${
                          normalizedRevSelection.compareTo === 'prev'
                            ? 'bg-indigo-600 text-white'
                            : 'text-gray-600 hover:text-gray-900'
                        }`}
                      >
                        Since v{normalizedRevSelection.revNum - 1}
                      </button>
                    </div>
                  )}
                  {usesRevisionDiffApi &&
                    normalizedRevSelection.compareTo === 'prev' &&
                    proposalRevDiffQuery.data?.rebased && (
                      <span
                        className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-amber-200 bg-amber-50 text-amber-800 text-[9.5px] font-medium"
                        title="This revision was rebased onto a newer canonical base; unrelated main edits are filtered out"
                      >
                        <GitMerge className="w-2.5 h-2.5" />
                        Rebased
                      </span>
                    )}
                </div>
              ) : (
                <span className="font-mono text-[10px] font-medium px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">
                  v{proposal.revision_number}
                </span>
              )}
              {isStaged && (
                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-slate-100 border border-slate-300 text-slate-700 text-[10px] font-medium">
                  <Lock className="w-2.5 h-2.5" />
                  Private
                </span>
              )}
              {isConflicted && isOpen && (
                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-red-50 border border-red-200 text-red-700 text-[10px] font-semibold">
                  <Zap className="w-2.5 h-2.5" />
                  Clash
                </span>
              )}
              {proposal.mergeability === 'auto_rebased' && isOpen && (
                <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-semibold">
                  <GitMerge className="w-2.5 h-2.5" />
                  Auto-Rebased
                </span>
              )}
              {!isOpen && (
                <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 text-[10px] uppercase font-semibold">
                  {proposal.status}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 text-[11px] text-gray-500">
              <PrincipalBadge
                principal={author}
                principalsById={principalsById}
                fallbackId={proposal.author_principal_id}
                size="xs"
              />
              <span>·</span>
              <span className="tabular-nums">
                Updated{' '}
                {new Date(proposal.updated_at).toLocaleString([], {
                  month: 'short',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </span>
              {predecessorProposal && (
                <button
                  type="button"
                  onClick={() => {
                    setComparePrevVersion((v) => {
                      const next = !v;
                      if (next) {
                        setRevSelection(
                          createDefaultRevisionSelection(proposal.revision_number, 'base'),
                        );
                      }
                      return next;
                    });
                  }}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[10px] font-medium transition-colors ${
                    comparePrevVersion
                      ? 'bg-indigo-600 text-white border-indigo-600'
                      : 'bg-gray-50 text-gray-700 border-gray-200 hover:bg-indigo-50 hover:text-indigo-800'
                  }`}
                  title={`Compare changes since v${predecessorProposal.revision_number} (${predecessorProposal.title})`}
                >
                  <History className="w-2.5 h-2.5" />
                  {comparePrevVersion
                    ? `Showing changes since v${predecessorProposal.revision_number}`
                    : `Changes since v${predecessorProposal.revision_number}`}
                </button>
              )}
            </div>
          </div>

          {/* Primary Decision CTA Cluster (Role-Aware) */}
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            {isOpen && canEdit && (
              <>
                {allNoOp ? (
                  <button
                    type="button"
                    disabled={rejectProposal.isPending}
                    onClick={() => void handleRejectConfirm(proposal.id, 'Already applied on main.')}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-emerald-600 text-white text-xs font-medium hover:bg-emerald-700 disabled:opacity-50"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Close as Already Applied
                  </button>
                ) : isConflicted ? (
                  <button
                    type="button"
                    onClick={() => setClashResolverProposalId(proposal.id)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-red-600 text-white text-xs font-medium hover:bg-red-700"
                  >
                    <Zap className="w-3.5 h-3.5" />
                    Resolve Clash
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={mergeProposal.isPending}
                    onClick={() => handleAcceptClick(proposal)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-emerald-600 text-white text-xs font-medium hover:bg-emerald-700 disabled:opacity-50"
                    title="Accept and merge proposal (a)"
                  >
                    <Check className="w-3.5 h-3.5" />
                    {mergeProposal.isPending ? 'Merging...' : 'Accept'}
                  </button>
                )}

                {isStaged && proposal.owner_user_id === currentPrincipal.id && (
                  <button
                    type="button"
                    disabled={updateVisibility.isPending}
                    onClick={() =>
                      void updateVisibility.mutateAsync({
                        proposalId: proposal.id,
                        input: { visibility: 'team_visible' },
                      })
                    }
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-indigo-200 bg-indigo-50 text-indigo-800 text-xs font-medium hover:bg-indigo-100 disabled:opacity-50"
                  >
                    <Share2 className="w-3.5 h-3.5" />
                    Share
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setRejectPopoverOpen((v) => !v)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-red-200 bg-white text-red-600 text-xs font-medium hover:bg-red-50"
                  title="Reject proposal (x)"
                >
                  <X className="w-3.5 h-3.5" />
                  Reject
                </button>
              </>
            )}

            {(canComment || selectedItem.linkedDiscussion) && (
              <button
                type="button"
                onClick={onFocusDiscussionComposer}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-gray-200 bg-white text-gray-700 text-xs font-medium hover:bg-gray-50"
                title="Focus coupled Discussion thread (d)"
              >
                <MessagesSquare className="w-3.5 h-3.5" />
                {selectedItem.linkedDiscussion ? 'Discussion' : 'Discuss'}
              </button>
            )}

            {activeFilePath && (
              <button
                type="button"
                onClick={() => onJumpToEditor(activeFilePath, firstAnchorLine, true)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md border border-gray-200 bg-white text-gray-700 text-xs font-medium hover:bg-gray-50"
                title="Jump to this file and line in Co-Writing Editor (Shift+E)"
              >
                <ArrowUpRight className="w-3.5 h-3.5" />
                Editor
              </button>
            )}

            {!companionOpen && (
              <button
                type="button"
                onClick={() => setCompanionOpen(true)}
                className="inline-flex items-center gap-1 px-2 py-1.5 rounded-md border border-gray-200 bg-gray-50 text-gray-700 text-xs font-medium hover:bg-gray-100"
                title="Open right companion pane"
              >
                <PanelRightOpen className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Full Readable Rationale */}
        {proposal.rationale && (
          <p className="text-xs text-gray-700 leading-relaxed bg-gray-50/80 border border-gray-200/80 rounded-lg px-3 py-2">
            {proposal.rationale}
          </p>
        )}

        {/* Cognitive-Forcing Confirm Banner on Novel Claims / Auto-Rebased */}
        {confirmAcceptOpen && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-950">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold">Confirm merge of high-attention proposal</div>
                <div className="text-[11px] text-amber-900">
                  {novelClaims.length > 0
                    ? `Contains ${novelClaims.length} novel claim flag${novelClaims.length === 1 ? '' : 's'}. `
                    : ''}
                  {proposal.mergeability === 'auto_rebased'
                    ? 'Auto-rebased onto recent concurrent edits — verify the Merge Preview lens.'
                    : ''}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setConfirmAcceptOpen(false)}
                className="px-2.5 py-1 rounded border border-amber-300 bg-white text-xs text-gray-700 hover:bg-gray-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={mergeProposal.isPending}
                onClick={() => void executeMerge(proposal)}
                className="px-3 py-1 rounded bg-emerald-600 text-white text-xs font-medium hover:bg-emerald-700 disabled:opacity-50"
              >
                Confirm Accept
              </button>
            </div>
          </div>
        )}

        {/* Inline Reject Confirmation */}
        {rejectPopoverOpen && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleRejectConfirm(proposal.id, rejectReason);
            }}
            className="rounded-lg border border-red-200 bg-red-50/60 p-2.5 flex flex-wrap items-center gap-2"
          >
            <input
              type="text"
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="Optional rejection reason (use Discussion for revision feedback)..."
              className="flex-1 min-w-[200px] rounded-md border border-red-200 bg-white px-2.5 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-red-400"
              autoFocus
            />
            <button
              type="button"
              onClick={() => setRejectPopoverOpen(false)}
              className="px-2.5 py-1 rounded text-xs text-gray-600 hover:text-gray-900"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={rejectProposal.isPending}
              className="px-3 py-1 rounded-md bg-red-600 text-white text-xs font-medium hover:bg-red-700 disabled:opacity-50"
            >
              {rejectProposal.isPending ? 'Rejecting...' : 'Confirm Reject'}
            </button>
          </form>
        )}

        {/* Track Change Overlap Resolution Banner */}
        {overlapPrompt && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-2.5 space-y-2 text-xs text-amber-950">
            <div className="font-semibold">
              Overlaps {overlapPrompt.overlaps.length} active human Track Change
              {overlapPrompt.overlaps.length === 1 ? '' : 's'}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void executeMerge(overlapPrompt.proposal, 'mark_stale')}
                className="px-2.5 py-1 rounded bg-amber-600 text-white text-xs font-medium hover:bg-amber-700"
              >
                Merge &amp; Mark Overlapping Suggestions Stale
              </button>
              <button
                type="button"
                onClick={() => setOverlapPrompt(null)}
                className="px-2.5 py-1 rounded border border-gray-300 bg-white text-xs text-gray-700"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {isHistoricalRevisionView && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-1.5 text-xs text-amber-900 flex flex-wrap items-center justify-between gap-2">
            <span>
              Viewing <strong className="font-mono">v{normalizedRevSelection.revNum}</strong>{' '}
              (read-only snapshot — Accept always applies{' '}
              <strong className="font-mono">v{proposal.revision_number}</strong>)
            </span>
            <button
              type="button"
              onClick={() => {
                onChangeActiveFileIndex(0);
                setRevSelection(createDefaultRevisionSelection(proposal.revision_number, 'base'));
              }}
              className="font-medium text-indigo-700 hover:underline cursor-pointer shrink-0"
            >
              Back to v{proposal.revision_number}
            </button>
          </div>
        )}

        {actionError && (
          <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-1.5 text-xs text-red-700 flex items-center justify-between gap-2">
            <span>{actionError}</span>
            <button type="button" onClick={() => setActionError(null)}>
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {actionNotice && (
          <div className="rounded-lg bg-indigo-50 border border-indigo-200 px-3 py-1.5 text-xs text-indigo-800 flex items-center justify-between gap-2">
            <span>{actionNotice}</span>
            <button type="button" onClick={() => setActionNotice(null)}>
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      {/* 2. Always-Visible InkSync Warn-Verify-Audit Strip */}
      <div className="px-5 py-2 bg-white border-b border-gray-200 space-y-1.5 shrink-0">
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="text-[10px] font-semibold uppercase tracking-wider text-gray-400 mr-1">
            Verify
          </span>

          {/* Compile Badge + 1-Click Compile Preview */}
          {badges.compile_status === 'fail' || badges.compile_status === 'warn' ? (
            <button
              type="button"
              aria-expanded={compileDiagExpanded}
              onClick={() => setCompileDiagExpanded((v) => !v)}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium transition-colors cursor-pointer ${
                badges.compile_status === 'fail'
                  ? 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'
                  : 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100'
              } ${compileDiagExpanded ? 'ring-1 ring-indigo-300' : ''}`}
              title="Click to view compile errors/warnings"
            >
              {badges.compile_status === 'fail' ? (
                <XCircle className="w-3 h-3" />
              ) : (
                <AlertTriangle className="w-3 h-3" />
              )}
              Compile: {badges.compile_status}
            </button>
          ) : (
            <span
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium ${
                badges.compile_status === 'pass'
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-gray-50 text-gray-600 border-gray-200'
              }`}
            >
              {badges.compile_status === 'pass' ? (
                <CheckCircle2 className="w-3 h-3" />
              ) : (
                <AlertTriangle className="w-3 h-3" />
              )}
              Compile: {badges.compile_status}
            </span>
          )}

          <button
            type="button"
            disabled={previewBuilding}
            onClick={() => void handleCompilePreview(proposal.id, 'visual_diff')}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-indigo-200 bg-indigo-50 text-indigo-800 font-medium hover:bg-indigo-100 disabled:opacity-50"
            title="Build isolated Proposal PDF and open Visual Diff in companion pane (p)"
          >
            <Layers className="w-3 h-3" />
            {previewBuilding ? 'Building PDF...' : 'Compile Preview'}
          </button>

          {/* Refs Integrity */}
          <button
            type="button"
            onClick={() => {
              if (missingCites.length > 0 || missingRefs.length > 0) {
                setRefsExpanded((v) => !v);
              }
            }}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border font-medium ${
              badges.ref_integrity === 'ok'
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                : badges.ref_integrity === 'unchecked'
                  ? 'bg-gray-50 text-gray-600 border-gray-200'
                  : 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'
            }`}
          >
            Refs: {badges.ref_integrity.replace(/_/g, ' ')}
          </button>

          {/* Page Delta */}
          {typeof badges.page_delta === 'number' && (
            <span
              className={`inline-flex items-center px-2 py-0.5 rounded-full border font-mono font-medium ${
                exceedsPageBudget
                  ? 'bg-red-50 text-red-700 border-red-200'
                  : 'bg-slate-50 text-slate-700 border-slate-200'
              }`}
              title={
                exceedsPageBudget
                  ? `Exceeds ${pageLimit}-page target budget!`
                  : 'Estimated page count impact'
              }
            >
              {badges.page_delta >= 0 ? '+' : ''}
              {badges.page_delta.toFixed(1)}p{exceedsPageBudget ? ` (> ${pageLimit}p!)` : ''}
            </span>
          )}

          {/* Novel Claims Indicator */}
          {novelClaims.length > 0 && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-amber-200 bg-amber-50 text-amber-800 font-medium">
              <AlertTriangle className="w-3 h-3" />
              {novelClaims.length} Novel Claim{novelClaims.length === 1 ? '' : 's'}
            </span>
          )}
        </div>

        {/* Expanded Proposal Compile Diagnostics */}
        {compileDiagExpanded && (
          <ProposalCompileDiagnosticsPanel
            projectId={project.id}
            proposalId={proposal.id}
            onJumpToLine={(path, line) => onJumpToEditor(path, line, false)}
            onClose={() => setCompileDiagExpanded(false)}
          />
        )}

        {/* Expanded Missing Refs/Cites */}
        {refsExpanded && (missingCites.length > 0 || missingRefs.length > 0) && (
          <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-1.5 text-[11px] text-red-800 flex flex-wrap gap-2">
            {missingCites.length > 0 && (
              <span>
                Missing citations:{' '}
                <code className="font-mono">{missingCites.join(', ')}</code>
              </span>
            )}
            {missingRefs.length > 0 && (
              <span>
                Missing labels: <code className="font-mono">{missingRefs.join(', ')}</code>
              </span>
            )}
          </div>
        )}

        {/* Explicit Novel Claim Flags */}
        {novelClaims.length > 0 && (
          <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-1.5 text-[11px] text-amber-900 space-y-0.5">
            {novelClaims.map((claim, i) => (
              <div key={i} className="flex items-start gap-1.5">
                <AlertTriangle className="w-3 h-3 text-amber-600 shrink-0 mt-0.5" />
                <span>
                  <strong>Novel claim:</strong> {claim}
                </span>
              </div>
            ))}
          </div>
        )}

        {/* Explicit Merge Warnings */}
        {warnings.length > 0 && (
          <div className="space-y-1">
            {warnings.map((w, i) => (
              <div
                key={i}
                className={`rounded-lg border px-3 py-1.5 text-[11px] flex items-center justify-between gap-2 ${
                  w.severity === 'blocking'
                    ? 'bg-red-50 border-red-200 text-red-800'
                    : 'bg-amber-50 border-amber-200 text-amber-900'
                }`}
              >
                <span className="inline-flex items-start gap-1.5">
                  {w.severity === 'blocking' ? (
                    <XCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  )}
                  <span>{w.message}</span>
                </span>
                <button
                  type="button"
                  onClick={() => onJumpToEditor(w.file_path, w.start_line, false)}
                  className="font-mono text-[10px] underline shrink-0"
                >
                  {w.file_path}:{w.start_line}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 3. Multi-File Bar + Two-Lens & Diff Layout Controls */}
      <div className="px-4 py-2 bg-[#FBFBFC] border-b border-gray-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
          {allTouchedPaths.map((fp, idx) => {
            const fc = fileChanges.find((c) => c.path === fp);
            const active = idx === clampedFileIdx;
            const fKey = getProposalReviewedFileKey(proposal.id, proposal.revision_number, fp);
            const reviewed = Boolean(reviewedProposalFiles[fKey]);
            return (
              <button
                key={fp}
                type="button"
                onClick={() => onChangeActiveFileIndex(idx)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-[11px] font-mono transition-colors shrink-0 ${
                  active
                    ? 'bg-white border-indigo-400 text-gray-900 font-semibold shadow-2xs'
                    : 'bg-gray-50 border-gray-200 text-gray-600 hover:bg-white'
                }`}
              >
                {reviewed ? (
                  <CheckCircle2 className="w-3 h-3 text-emerald-600 shrink-0" />
                ) : (
                  <FileText className="w-3 h-3 text-gray-400 shrink-0" />
                )}
                <span>{fp}</span>
                {!usesRevisionDiffApi && fc && (fc.addedLines > 0 || fc.deletedLines > 0) && (
                  <span className="text-[10px] opacity-75">
                    +{fc.addedLines}/-{fc.deletedLines}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {activeFilePath && !isHistoricalRevisionView && (
            <button
              type="button"
              onClick={() => toggleReviewedProposalFile(reviewedKey)}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium transition-colors ${
                isActiveFileReviewed
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
              }`}
              title="Mark this file reviewed at current revision (v)"
            >
              {isActiveFileReviewed ? (
                <CheckSquare className="w-3 h-3 text-emerald-600" />
              ) : (
                <Square className="w-3 h-3" />
              )}
              <span>Reviewed</span>
            </button>
          )}

          {resolvedDiffView?.canToggleLens && !comparePrevVersion && !usesRevisionDiffApi && (
            <div className="inline-flex rounded-md border border-gray-200 bg-gray-100 p-0.5 text-[10.5px]">
              <button
                type="button"
                onClick={() => onChangeLensOverride('merge_preview')}
                className={`px-2 py-0.5 rounded font-medium ${
                  resolvedDiffView.lens === 'merge_preview'
                    ? 'bg-white text-gray-900 shadow-2xs'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
                title="Live canonical -> post-merge result (l)"
              >
                Merge Preview
              </button>
              <button
                type="button"
                onClick={() => onChangeLensOverride('author_diff')}
                className={`px-2 py-0.5 rounded font-medium ${
                  resolvedDiffView.lens === 'author_diff'
                    ? 'bg-white text-gray-900 shadow-2xs'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
                title="Original base -> author's proposed text (l)"
              >
                Author&apos;s Diff
              </button>
            </div>
          )}

          <div className="inline-flex rounded-md border border-gray-200 bg-gray-100 p-0.5 text-[10.5px]">
            <button
              type="button"
              onClick={() => setDiffLayout('side-by-side')}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded font-medium ${
                diffLayout === 'side-by-side'
                  ? 'bg-white text-gray-900 shadow-2xs'
                  : 'text-gray-500 hover:text-gray-800'
              }`}
              title="Side-by-Side split diff (s)"
            >
              <Columns2 className="w-3 h-3" />
              Split
            </button>
            <button
              type="button"
              onClick={() => setDiffLayout('inline')}
              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded font-medium ${
                diffLayout === 'inline'
                  ? 'bg-white text-gray-900 shadow-2xs'
                  : 'text-gray-500 hover:text-gray-800'
              }`}
              title="Unified diff (s)"
            >
              <AlignLeft className="w-3 h-3" />
              Unified
            </button>
          </div>
        </div>
      </div>

      {/* 4. Wide Diff Canvas with Word-Level Prose Highlighting & Click-to-Comment */}
      <div className="flex-1 overflow-auto p-4 space-y-3">
        {usesRevisionDiffApi && proposalRevDiffQuery.isLoading ? (
          <div className="text-center py-12 text-xs text-gray-400">
            Loading revision diff...
          </div>
        ) : usesRevisionDiffApi && proposalRevDiffQuery.isError ? (
          <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-xs text-red-700">
            {proposalRevDiffQuery.error instanceof Error
              ? proposalRevDiffQuery.error.message
              : 'Unable to load revision diff.'}
          </div>
        ) : usesRevisionDiffApi && allTouchedPaths.length === 0 ? (
          <div className="rounded-xl border border-gray-200 bg-white p-6 text-center text-xs text-gray-500">
            {normalizedRevSelection.compareTo === 'prev' && normalizedRevSelection.revNum > 1
              ? `No changes between v${normalizedRevSelection.revNum - 1} and v${normalizedRevSelection.revNum}.`
              : `No changes recorded in v${normalizedRevSelection.revNum}.`}
          </div>
        ) : activeBinaryChange ? (
          (() => {
            const meta = formatBinaryChangeBadge(activeBinaryChange);
            return (
              <div className="rounded-xl border border-gray-200 bg-white p-6 text-center space-y-2">
                <FileText className="w-8 h-8 text-indigo-400 mx-auto" />
                <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-gray-800">
                  <span className={`px-1.5 py-0.5 rounded border text-[10px] font-bold ${meta.badgeCls}`}>
                    {meta.tag}
                  </span>
                  <span className="font-mono">{activeBinaryChange.path}</span>
                  {meta.sizeText && (
                    <span className="font-mono text-[11px] font-normal text-gray-500">
                      ({meta.sizeText})
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-gray-500">
                  Binary asset {activeBinaryChange.change_kind} in v{normalizedRevSelection.revNum}.
                </p>
              </div>
            );
          })()
        ) : !usesRevisionDiffApi && detailQuery.isLoading ? (
          <div className="text-center py-12 text-xs text-gray-400">
            Loading proposal diff preview...
          </div>
        ) : activeFileChange?.kind === 'asset' ? (
          <div className="rounded-xl border border-gray-200 bg-white p-6 text-center space-y-2">
            <FileText className="w-8 h-8 text-indigo-400 mx-auto" />
            <div className="text-xs font-semibold text-gray-800">
              Binary asset change: {activeFilePath} ({activeFileChange.changeKind})
            </div>
            <p className="text-[11px] text-gray-500">
              Use <strong>Compile Preview</strong> above to inspect this figure in the Visual PDF
              Diff.
            </p>
          </div>
        ) : (
          <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
            {/* Section Breadcrumb Header */}
            <div className="px-3.5 py-2 bg-gray-50 border-b border-gray-200 flex items-center justify-between text-[11px]">
              <div className="flex items-center gap-2 min-w-0">
                <span className="font-mono font-semibold text-gray-800 truncate">
                  {activeFilePath ?? 'main.tex'}
                </span>
                {activeSectionBreadcrumb && (
                  <span className="text-gray-500 truncate">
                    · § {activeSectionBreadcrumb.title}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0 text-[10.5px] text-gray-500">
                {usesRevisionDiffApi ? (
                  <span className="font-mono text-indigo-700 font-medium">
                    {proposalRevDiffQuery.data?.compare_to === 'prev' &&
                    proposalRevDiffQuery.data.compared_from_revision !== null
                      ? `v${proposalRevDiffQuery.data.compared_from_revision} → v${proposalRevDiffQuery.data.revision_number}`
                      : `Base → v${proposalRevDiffQuery.data?.revision_number ?? normalizedRevSelection.revNum}`}
                  </span>
                ) : comparePrevVersion && predecessorProposal ? (
                  <span className="font-mono text-indigo-700 font-medium">
                    v{predecessorProposal.revision_number} → v{proposal.revision_number}
                  </span>
                ) : (
                  <span className="font-mono">
                    {resolvedDiffView?.lens === 'merge_preview'
                      ? 'Live Canonical → After Merge'
                      : 'Base → Proposed'}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setShowFullContext((v) => !v)}
                  className="text-indigo-600 hover:underline font-medium"
                >
                  {showFullContext ? 'Collapse context' : 'Expand all'}
                </button>
              </div>
            </div>

            {/* Inline Line Comment Popover (when user clicks `+` on any diff line) */}
            {commentLineTarget && canComment && (
              <form
                onSubmit={(e) => void handleSubmitInlineComment(e)}
                className="p-3 bg-indigo-50/70 border-b border-indigo-200 space-y-2"
              >
                <div className="flex items-center justify-between text-[11px] text-indigo-900 font-medium">
                  <span>
                    Comment on{' '}
                    <code className="font-mono">
                      {commentLineTarget.filePath}:{commentLineTarget.line}
                    </code>
                  </span>
                  <button
                    type="button"
                    onClick={() => setCommentLineTarget(null)}
                    className="text-gray-500 hover:text-gray-800"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
                <textarea
                  rows={2}
                  value={inlineCommentBody}
                  onChange={(e) => setInlineCommentBody(e.target.value)}
                  placeholder="Write an anchored comment on this line..."
                  className="w-full rounded-md border border-indigo-200 bg-white px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  autoFocus
                />
                <div className="flex justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setCommentLineTarget(null)}
                    className="px-2.5 py-1 text-xs text-gray-600"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={!inlineCommentBody.trim() || createComment.isPending}
                    className="px-3 py-1 rounded-md bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 disabled:opacity-50"
                  >
                    {createComment.isPending ? 'Posting...' : 'Post Comment'}
                  </button>
                </div>
              </form>
            )}

            {/* Diff Table */}
            {displayRows.length === 0 ? (
              <div className="p-6 text-center text-xs text-gray-500">
                No textual changes in this file ({resolvedDiffView?.noOpMerge ? 'already present on main' : 'identical'}).
              </div>
            ) : diffLayout === 'side-by-side' ? (
              <div className="font-mono text-[11.5px] leading-relaxed overflow-x-auto">
                {sideBySideRows.map((row, idx) => {
                  if (row.kind === 'collapsed') {
                    return (
                      <button
                        key={`col-${idx}`}
                        type="button"
                        onClick={() => setShowFullContext(true)}
                        className="w-full py-1 px-3 bg-gray-50 border-y border-gray-100 text-[10.5px] font-sans text-gray-500 hover:text-indigo-700 hover:bg-indigo-50/40 text-center transition-colors"
                      >
                        ⋯ {row.hiddenCount} unchanged lines (click to expand) ⋯
                      </button>
                    );
                  }
                  if (row.kind === 'context') {
                    const lineNo = row.newLine ?? row.oldLine ?? 1;
                    return (
                      <div
                        key={`ctx-${idx}`}
                        className="group grid grid-cols-2 divide-x divide-gray-100 border-b border-gray-100/70 hover:bg-gray-50/60"
                      >
                        <div className="flex items-start px-2 py-0.5 min-w-0">
                          <span className="w-9 text-right pr-2 text-gray-400 select-none shrink-0">
                            {row.oldLine ?? ''}
                          </span>
                          <span className="whitespace-pre-wrap break-words text-gray-700 flex-1">
                            {row.text || ' '}
                          </span>
                        </div>
                        <div className="flex items-start px-2 py-0.5 min-w-0 relative">
                          <span className="w-9 text-right pr-2 text-gray-400 select-none shrink-0">
                            {row.newLine ?? ''}
                          </span>
                          <span className="whitespace-pre-wrap break-words text-gray-700 flex-1">
                            {row.text || ' '}
                          </span>
                          {activeFilePath && (
                            <div className="opacity-0 group-hover:opacity-100 flex items-center gap-0.5 pl-1 shrink-0">
                              {canComment && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setCommentLineTarget({
                                      filePath: activeFilePath,
                                      line: lineNo,
                                      lineText: row.text,
                                    })
                                  }
                                  className="p-0.5 rounded bg-indigo-50 text-indigo-700 hover:bg-indigo-100"
                                  title={`Comment on line ${lineNo}`}
                                >
                                  <MessageSquarePlus className="w-3 h-3" />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => onJumpToEditor(activeFilePath, lineNo, false)}
                                className="p-0.5 rounded bg-gray-100 text-gray-600 hover:text-gray-900"
                                title={`Peek line ${lineNo} in editor`}
                              >
                                <ArrowUpRight className="w-3 h-3" />
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  }
                  const hasBoth = Boolean(row.left && row.right);
                  const targetLine = row.right?.line ?? row.left?.line ?? 1;
                  const targetText = row.right?.text ?? row.left?.text ?? '';
                  return (
                    <div
                      key={`chg-${idx}`}
                      className="group grid grid-cols-2 divide-x divide-gray-200/70 border-b border-gray-100/70"
                    >
                      <div
                        className={`flex items-start px-2 py-0.5 min-w-0 ${
                          row.left ? 'bg-red-50/75 text-red-900' : 'bg-gray-50/40'
                        }`}
                      >
                        <span className="w-9 text-right pr-2 text-red-400 select-none shrink-0">
                          {row.left?.line ?? ''}
                        </span>
                        <span className="whitespace-pre-wrap break-words flex-1">
                          {row.left ? (
                            hasBoth ? (
                              <WordDiffLineText
                                baseText={row.left.text}
                                targetText={row.right!.text}
                                side="left"
                              />
                            ) : (
                              row.left.text || ' '
                            )
                          ) : (
                            ' '
                          )}
                        </span>
                      </div>
                      <div
                        className={`flex items-start px-2 py-0.5 min-w-0 ${
                          row.right ? 'bg-emerald-50/75 text-emerald-950' : 'bg-gray-50/40'
                        }`}
                      >
                        <span className="w-9 text-right pr-2 text-emerald-600/70 select-none shrink-0">
                          {row.right?.line ?? ''}
                        </span>
                        <span className="whitespace-pre-wrap break-words flex-1">
                          {row.right ? (
                            hasBoth ? (
                              <WordDiffLineText
                                baseText={row.left!.text}
                                targetText={row.right.text}
                                side="right"
                              />
                            ) : (
                              row.right.text || ' '
                            )
                          ) : (
                            ' '
                          )}
                        </span>
                        {activeFilePath && (
                          <div className="opacity-0 group-hover:opacity-100 flex items-center gap-0.5 pl-1 shrink-0">
                            {canComment && (
                              <button
                                type="button"
                                onClick={() =>
                                  setCommentLineTarget({
                                    filePath: activeFilePath,
                                    line: targetLine,
                                    lineText: targetText,
                                  })
                                }
                                className="p-0.5 rounded bg-indigo-50 text-indigo-700 hover:bg-indigo-100"
                                title={`Comment on line ${targetLine}`}
                              >
                                <MessageSquarePlus className="w-3 h-3" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => onJumpToEditor(activeFilePath, targetLine, false)}
                              className="p-0.5 rounded bg-white/80 text-gray-600 hover:text-gray-900"
                              title={`Peek line ${targetLine} in editor`}
                            >
                              <ArrowUpRight className="w-3 h-3" />
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              /* Unified Diff Layout */
              <div className="font-mono text-[11.5px] leading-relaxed overflow-x-auto">
                {displayRows.map((row, idx) => {
                  if (row.kind === 'collapsed') {
                    return (
                      <button
                        key={`ucol-${idx}`}
                        type="button"
                        onClick={() => setShowFullContext(true)}
                        className="w-full py-1 px-3 bg-gray-50 border-y border-gray-100 text-[10.5px] font-sans text-gray-500 hover:text-indigo-700 text-center"
                      >
                        ⋯ {row.hiddenCount} unchanged lines (click to expand) ⋯
                      </button>
                    );
                  }
                  const lineNo = row.newLine ?? row.oldLine ?? 1;
                  return (
                    <div
                      key={`u-${idx}`}
                      className={`group flex items-start px-2 py-0.5 border-b border-gray-100/60 ${
                        row.kind === 'add'
                          ? 'bg-emerald-50/75 text-emerald-950'
                          : row.kind === 'del'
                            ? 'bg-red-50/75 text-red-900'
                            : 'text-gray-700 hover:bg-gray-50/60'
                      }`}
                    >
                      <span className="w-8 text-right pr-2 text-gray-400 select-none shrink-0">
                        {row.oldLine ?? ''}
                      </span>
                      <span className="w-8 text-right pr-2 text-gray-400 select-none shrink-0">
                        {row.newLine ?? ''}
                      </span>
                      <span className="w-4 select-none shrink-0 font-bold opacity-60">
                        {row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' '}
                      </span>
                      <span className="whitespace-pre-wrap break-words flex-1">
                        {row.text || ' '}
                      </span>
                      {activeFilePath && canComment && (
                        <button
                          type="button"
                          onClick={() =>
                            setCommentLineTarget({
                              filePath: activeFilePath,
                              line: lineNo,
                              lineText: row.text,
                            })
                          }
                          className="opacity-0 group-hover:opacity-100 p-0.5 rounded bg-indigo-50 text-indigo-700 hover:bg-indigo-100 shrink-0"
                          title={`Comment on line ${lineNo}`}
                        >
                          <MessageSquarePlus className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
