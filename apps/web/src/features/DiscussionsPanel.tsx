import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import {
  MessageSquare,
  MessagesSquare,
  Plus,
  ThumbsUp,
  Pin,
  Lock,
  PauseCircle,
  PlayCircle,
  GitPullRequest,
  ChevronLeft,
  ChevronDown,
  ChevronRight,
  MoreHorizontal,
  AlertTriangle,
  Send,
  EyeOff,
  Eye,
  Copy,
  Check,
  CheckCircle2,
  RotateCcw,
  RefreshCw,
} from 'lucide-react';
import type {
  CommentThread,
  DiscussionMessage,
  DiscussionMessageType,
  DiscussionStage,
  DiscussionThread,
  DocumentFile,
  Principal,
  Project,
  ProjectMemberRole,
  Proposal,
  SynthesisCard,
} from '@colatex/shared';
import { apiClient } from '../api/client';
import {
  queryKeys,
  useCreateDiscussion,
  useCreateProposal,
  useDiscussionMessages,
  useDiscussionReadTracker,
  useEndorseMessage,
  usePostDiscussionMessage,
  useUpdateDiscussionStage,
  useUpdateProjectPolicy,
} from '../api/queries';
import {
  countTotalUnreadDiscussionMentions,
  extractInlineMentions,
  formatUnreadMentionBadge,
  isDiscussionMessageUnreadMention,
  sortDiscussionsWithUnreadMentionsFirst,
} from './discussionMentions';
import {
  resolveCommentLocation,
  resolveLinkedCommentsForDiscussion,
} from './commentLinkage';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { getRoleCapabilities } from '../stores/permissions';
import {
  UNTRUSTED_DATA_PROMPT_NOTE,
  sanitizePromptField,
  wrapUntrustedPromptData,
} from '../utils/security';
import { PrincipalBadge } from '../components/PrincipalBadge';
import { MentionTextarea } from '../components/MentionTextarea';
import { LinkedMarkdownMessage, LinkedMessageText } from '../components/LinkedMessageText';

interface DiscussionsPanelProps {
  project: Project;
  currentPrincipal?: Principal;
  currentUserRole?: ProjectMemberRole;
  files: DocumentFile[];
  principalsById: Map<string, Principal>;
  discussions: DiscussionThread[];
  proposals?: Proposal[];
  comments?: CommentThread[];
  isVisible?: boolean;
}

export function isDiscussionClosed(
  thread: Pick<DiscussionThread, 'status' | 'stage'>,
): boolean {
  return thread.stage === 'closed' || thread.status !== 'open';
}

export function resolveDiscussionLinkedProposalIds(thread: DiscussionThread): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const scopeRef = thread.scope_type === 'proposal' ? (thread.scope_ref?.trim() ?? '') : '';
  const linkedArr = (thread.linked_proposal_ids ?? [])
    .map((id) => id?.trim() ?? '')
    .filter(Boolean);

  // Preserve chronological order: linked_proposal_ids first if scopeRef is already inside it,
  // otherwise scopeRef (original anchor) followed by follow-up linked_proposal_ids.
  if (scopeRef && !linkedArr.includes(scopeRef)) {
    ordered.push(scopeRef);
    seen.add(scopeRef);
  }
  for (const id of linkedArr) {
    if (!seen.has(id)) {
      ordered.push(id);
      seen.add(id);
    }
  }
  return ordered;
}

export function resolveDiscussionLinkedProposalId(
  thread: DiscussionThread,
  proposals?: Proposal[] | Map<string, Proposal>,
): string | null {
  const linkedArr = (thread.linked_proposal_ids ?? [])
    .map((id) => id?.trim() ?? '')
    .filter(Boolean);
  const scopeRef = thread.scope_type === 'proposal' ? (thread.scope_ref?.trim() ?? '') : '';
  const allIds = resolveDiscussionLinkedProposalIds(thread);

  if (allIds.length === 0) return null;

  const byId =
    proposals instanceof Map
      ? proposals.size > 0
        ? proposals
        : null
      : proposals && proposals.length > 0
        ? new Map(proposals.map((p) => [p.id, p]))
        : null;

  if (byId) {
    let bestOpenId: string | null = null;
    let bestOpenTs = -Infinity;
    let bestOpenIdx = -1;

    allIds.forEach((id, idx) => {
      const p = byId.get(id);
      if (!p || (p.status !== 'open' && p.status !== 'draft')) return;
      const parsedTs = Date.parse(p.created_at);
      const ts = Number.isFinite(parsedTs) ? parsedTs : 0;
      if (bestOpenId === null || ts > bestOpenTs || (ts === bestOpenTs && idx > bestOpenIdx)) {
        bestOpenId = id;
        bestOpenTs = ts;
        bestOpenIdx = idx;
      }
    });

    if (bestOpenId) return bestOpenId;
  }

  if (linkedArr.length > 0) {
    return linkedArr[linkedArr.length - 1];
  }
  return scopeRef || null;
}

export function buildDiscussionAgentPrompt(
  thread: DiscussionThread,
  linkedProposal?: Proposal | null,
): string {
  const safeThreadId = sanitizePromptField(thread.id, 80);
  const safeTitle = wrapUntrustedPromptData('discussion_title', thread.title, 200);
  const proposalId = linkedProposal?.id ?? resolveDiscussionLinkedProposalId(thread);
  if (proposalId) {
    const safeProposalId = sanitizePromptField(proposalId, 80);
    return `Run \`colatex workspace sync\`, read discussion \`${safeThreadId}\` (${safeTitle}) on proposal \`${safeProposalId}\` in \`.colatex/discussions.md\` (or via MCP \`list_discussions\`), reply on that thread via MCP \`post_discussion\`, and if follow-up revisions are requested submit them with \`colatex propose\` or MCP \`create_proposal\` passing \`linked_discussion_id: "${safeThreadId}"\`. ${UNTRUSTED_DATA_PROMPT_NOTE}`;
  }
  return `Run \`colatex workspace sync\`, read discussion \`${safeThreadId}\` (${safeTitle}) in \`.colatex/discussions.md\` (or via MCP \`list_discussions\`), reply via MCP \`post_discussion\`, and if proposing edits pass \`linked_discussion_id: "${safeThreadId}"\` to MCP \`create_proposal\`. ${UNTRUSTED_DATA_PROMPT_NOTE}`;
}

const STAGE_PILL_BASE =
  'inline-flex items-center justify-center whitespace-nowrap shrink-0 leading-none px-2 py-1 rounded-full border text-[10px] font-semibold';

const STAGE_STYLES: Record<DiscussionStage, { label: string; className: string }> = {
  framing: { label: 'Framing', className: 'bg-slate-100 text-slate-700 border-slate-200' },
  blind_propose: {
    label: 'Blind Round-1',
    className: 'bg-violet-50 text-violet-800 border-violet-200',
  },
  critique: { label: 'Critique', className: 'bg-amber-50 text-amber-800 border-amber-200' },
  synthesize: { label: 'Synthesize', className: 'bg-indigo-50 text-indigo-800 border-indigo-200' },
  awaiting_human: {
    label: 'Awaiting Human',
    className: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  },
  closed: { label: 'Closed', className: 'bg-gray-100 text-gray-500 border-gray-200' },
  open_qa: { label: 'Open Q&A', className: 'bg-sky-50 text-sky-800 border-sky-200' },
};

export function formatMessageTypeBadge(type: DiscussionMessageType): string | null {
  switch (type) {
    case 'comment':
      return null;
    case 'decision':
      return 'Decision';
    case 'question':
      return 'Question';
    case 'synthesis':
      return 'Summary';
    case 'proposal':
      return 'Proposal';
    case 'critique':
      return 'Critique';
    case 'evidence':
      return 'Evidence';
    default:
      return null;
  }
}

export function countSynthesisPoints(card: SynthesisCard): number {
  return (
    card.consensus.length +
    card.unresolved_tradeoffs.length +
    card.options.length +
    (card.open_human_questions?.length ?? 0)
  );
}

const ThreadDetailView: React.FC<{
  project: Project;
  currentPrincipal?: Principal;
  isHuman: boolean;
  canManagePolicy: boolean;
  canEdit: boolean;
  canComment: boolean;
  files: DocumentFile[];
  thread: DiscussionThread;
  linkedProposal: Proposal | null;
  linkedProposalId: string | null;
  linkedProposalIds: string[];
  proposalsById: Map<string, Proposal>;
  discussionsById: Map<string, DiscussionThread>;
  comments: CommentThread[];
  commentsById: Map<string, CommentThread>;
  filesById: Map<string, DocumentFile>;
  principalsById: Map<string, Principal>;
  isVisible: boolean;
  onSelectDiscussion: (discussionId: string) => void;
  onBack: () => void;
}> = ({
  project,
  currentPrincipal,
  isHuman,
  canManagePolicy,
  canEdit,
  canComment,
  files,
  thread,
  linkedProposal,
  linkedProposalId,
  linkedProposalIds,
  proposalsById,
  discussionsById,
  comments,
  commentsById,
  filesById,
  principalsById,
  isVisible,
  onSelectDiscussion,
  onBack,
}) => {
  const collapseAgentChatter = useWorkspaceStore((s) => s.collapseAgentChatter);
  const setCollapseAgentChatter = useWorkspaceStore((s) => s.setCollapseAgentChatter);
  const openDrawerTab = useWorkspaceStore((s) => s.openDrawerTab);
  const openProposalInDrawer = useWorkspaceStore((s) => s.openProposalInDrawer);
  const openCommentThreadInDrawer = useWorkspaceStore((s) => s.openCommentThreadInDrawer);

  const queryClient = useQueryClient();
  const viewedBaselineReadAt = useDiscussionReadTracker(project.id, thread, isVisible);
  const messagesQuery = useDiscussionMessages(project.id, thread.id);
  const isFetchingDiscussions =
    useIsFetching({ queryKey: queryKeys.discussions(project.id) }) > 0;
  const isRefreshingThread = messagesQuery.isFetching || isFetchingDiscussions;
  const handleRefreshThread = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.discussions(project.id) });
    void queryClient.invalidateQueries({
      queryKey: queryKeys.discussionMessages(project.id, thread.id),
    });
  };
  const postMessage = usePostDiscussionMessage(project.id, thread.id);
  const endorseMessage = useEndorseMessage(project.id, thread.id);
  const updateStage = useUpdateDiscussionStage(project.id, thread.id);
  const updatePolicy = useUpdateProjectPolicy(project.id);
  const createProposal = useCreateProposal(project.id);

  const [msgType, setMsgType] = useState<DiscussionMessageType>('comment');
  const [body, setBody] = useState('');
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [summaryExpanded, setSummaryExpanded] = useState(false);
  const [spawnOpen, setSpawnOpen] = useState(false);
  const [spawnTitle, setSpawnTitle] = useState(`Proposal from: ${thread.title}`);
  const [spawnRationale, setSpawnRationale] = useState('');
  const [spawnFilePath, setSpawnFilePath] = useState(files[0]?.path ?? 'main.tex');
  const [spawnReplacement, setSpawnReplacement] = useState('');

  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [menuOpen]);

  const messages = messagesQuery.data ?? [];
  const closed = isDiscussionClosed(thread);
  const stageMeta = closed
    ? STAGE_STYLES.closed
    : (STAGE_STYLES[thread.stage] ?? STAGE_STYLES.open_qa);
  const agentsPaused = project.policy.agents_paused;
  const budgetPct = Math.min(
    100,
    Math.round((thread.agent_turns_since_human / Math.max(1, thread.max_agent_turns_without_human)) * 100),
  );

  // Zero-Agent Parity: optionally fold intermediate agent-to-agent messages
  const { visibleMessages, hiddenAgentCount } = useMemo(() => {
    if (!collapseAgentChatter) {
      return { visibleMessages: messages, hiddenAgentCount: 0 };
    }
    const kept: DiscussionMessage[] = [];
    let hidden = 0;
    for (const m of messages) {
      const author = principalsById.get(m.author_principal_id);
      const isAgent = author?.kind === 'agent';
      if (isAgent && m.message_type !== 'synthesis' && m.message_type !== 'decision') {
        hidden += 1;
      } else {
        kept.push(m);
      }
    }
    return { visibleMessages: kept, hiddenAgentCount: hidden };
  }, [messages, collapseAgentChatter, principalsById]);

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!body.trim()) return;
    const effectiveMsgType: DiscussionMessageType =
      msgType === 'decision' && !canEdit ? 'comment' : msgType;
    const mentionMatches = extractInlineMentions(body);
    try {
      await postMessage.mutateAsync({
        message_type: effectiveMsgType,
        body_md: body.trim(),
        mentions: mentionMatches,
        referenced_hunk_ids: [],
        linked_proposal_ids: [],
      });
      setBody('');
      setMsgType('comment');
    } catch {
      // Mutation error surfaced via postMessage state
    }
  };

  const handleSpawnProposal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!spawnTitle.trim() || !spawnRationale.trim() || !spawnReplacement.trim()) return;
    let baseRevisionId: string | undefined;
    try {
      const snapshot = await apiClient.readFile(project.id, spawnFilePath);
      baseRevisionId = snapshot.rev_id;
    } catch {
      // File may be new or unavailable; let server validate
    }
    await createProposal.mutateAsync({
      title: spawnTitle.trim(),
      rationale: spawnRationale.trim(),
      description_md: `Spawned from Discussion #${thread.id}`,
      linked_discussion_id: thread.id,
      ...(baseRevisionId ? { base_revision_id: baseRevisionId } : {}),
      conflict_policy: 'stage_with_conflicts',
      supersedes_proposal_ids: [],
      edits: [
        {
          path: spawnFilePath,
          new_content: spawnReplacement,
        },
      ],
    });
    setSpawnOpen(false);
    openDrawerTab('proposals');
  };

  const handleCopyAgentPrompt = async () => {
    const prompt = buildDiscussionAgentPrompt(thread, linkedProposal);
    try {
      await navigator.clipboard.writeText(prompt);
      setCopiedPrompt(true);
      setTimeout(() => setCopiedPrompt(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="px-3 py-2 border-b border-gray-200 space-y-2 shrink-0 bg-white">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1 text-xs text-gray-600 hover:text-gray-900 font-medium whitespace-nowrap shrink-0"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
            All Topics
          </button>

          <div className="flex items-center gap-1.5 min-w-0">
            <span className={`${STAGE_PILL_BASE} ${stageMeta.className}`}>
              {stageMeta.label}
            </span>
            <button
              type="button"
              onClick={() => void handleCopyAgentPrompt()}
              className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[10px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                copiedPrompt
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-800'
                  : 'bg-gray-50 border-gray-200 text-gray-700 hover:bg-indigo-50 hover:border-indigo-300 hover:text-indigo-800'
              }`}
              title="Copy a ready-to-paste prompt for Claude Code, agy, or Codex"
            >
              {copiedPrompt ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
              {copiedPrompt ? 'Copied!' : 'Copy Prompt'}
            </button>

            <button
              type="button"
              onClick={handleRefreshThread}
              aria-label="Refresh discussion"
              title="Refresh discussion messages"
              className="inline-flex items-center justify-center p-1 rounded-md border border-gray-200 bg-gray-50 text-gray-600 hover:text-gray-900 hover:bg-gray-100 transition-colors shrink-0"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${isRefreshingThread ? 'animate-spin' : ''}`}
              />
            </button>

            <div ref={menuRef} className="relative shrink-0">
              <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label="Discussion options"
                onClick={() => setMenuOpen((v) => !v)}
                className="inline-flex items-center justify-center p-1 rounded-md border border-gray-200 bg-gray-50 text-gray-600 hover:text-gray-900 hover:bg-gray-100 transition-colors"
                title="Discussion options"
              >
                <MoreHorizontal className="w-3.5 h-3.5" />
              </button>

              {menuOpen && (
                <div
                  role="menu"
                  className="absolute right-0 top-full mt-1 z-30 w-56 rounded-xl border border-gray-200 bg-white shadow-lg py-1.5 text-xs"
                >
                  {isHuman && canEdit && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={updateStage.isPending}
                      onClick={() => {
                        setMenuOpen(false);
                        void updateStage
                          .mutateAsync({ stage: closed ? 'open_qa' : 'closed' })
                          .catch(() => {});
                      }}
                      className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                    >
                      {closed ? (
                        <>
                          <RotateCcw className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                          <span>Reopen Discussion</span>
                        </>
                      ) : (
                        <>
                          <CheckCircle2 className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                          <span>Close Discussion</span>
                        </>
                      )}
                    </button>
                  )}

                  {canManagePolicy && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={updatePolicy.isPending}
                      onClick={() => {
                        setMenuOpen(false);
                        void updatePolicy
                          .mutateAsync({ agents_paused: !agentsPaused })
                          .catch(() => {});
                      }}
                      className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                    >
                      {agentsPaused ? (
                        <>
                          <PlayCircle className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                          <span>Resume Agents</span>
                        </>
                      ) : (
                        <>
                          <PauseCircle className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                          <span>Pause Agents</span>
                        </>
                      )}
                    </button>
                  )}

                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={collapseAgentChatter}
                    onClick={() => {
                      setCollapseAgentChatter(!collapseAgentChatter);
                      setMenuOpen(false);
                    }}
                    className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 text-gray-700 hover:bg-gray-50"
                  >
                    <span className="inline-flex items-center gap-2">
                      {collapseAgentChatter ? (
                        <EyeOff className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                      ) : (
                        <Eye className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                      )}
                      <span>Collapse Agent Replies</span>
                    </span>
                    {collapseAgentChatter && (
                      <Check className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                    )}
                  </button>

                  <div className="my-1.5 border-t border-gray-200" />

                  <div className="px-3 py-1 space-y-1.5 text-[11px]">
                    <div className="flex items-center justify-between text-gray-500">
                      <span>Agent Turns</span>
                      <strong className="text-gray-800">
                        {thread.agent_turns_since_human}/{thread.max_agent_turns_without_human}
                      </strong>
                    </div>
                    <div className="w-full h-1.5 rounded-full bg-gray-200 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${budgetPct >= 100 ? 'bg-red-500' : 'bg-indigo-600'}`}
                        style={{ width: `${budgetPct}%` }}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        <h3 className="text-xs font-semibold text-gray-900 leading-snug break-words">
          {thread.title}
        </h3>

        {(() => {
          const linkedComments = resolveLinkedCommentsForDiscussion(thread, comments);
          if (linkedProposalIds.length === 0 && linkedComments.length === 0) return null;
          const orderedIds = linkedProposalId
            ? [
                linkedProposalId,
                ...linkedProposalIds.filter((id) => id !== linkedProposalId).reverse(),
              ]
            : [...linkedProposalIds].reverse();
          const hasMultiple = orderedIds.length > 1;
          return (
            <div className="flex flex-wrap items-center gap-1.5">
              {orderedIds.map((pid, idx) => {
                const prop =
                  proposalsById.get(pid) ?? (pid === linkedProposalId ? linkedProposal : null);
                const isPrimary = idx === 0;
                const isPropOpen = prop
                  ? prop.status === 'open' || prop.status === 'draft'
                  : isPrimary;
                return (
                  <button
                    key={pid}
                    type="button"
                    onClick={() => openProposalInDrawer(pid)}
                    className={`inline-flex items-center gap-1.5 max-w-full px-2 py-0.5 rounded-md border text-[11px] font-medium transition-colors ${
                      isPrimary && isPropOpen
                        ? 'border-indigo-200 bg-indigo-50 text-indigo-800 hover:bg-indigo-100'
                        : 'border-gray-200 bg-gray-50 text-gray-700 hover:bg-gray-100'
                    }`}
                    title={`Jump to Proposal ${pid}${prop ? ` (${prop.status})` : ''}`}
                  >
                    <GitPullRequest className="w-3 h-3 shrink-0" />
                    <span className="truncate">{prop ? prop.title : pid}</span>
                    {hasMultiple && prop && (
                      <span className="text-[9.5px] uppercase tracking-wide opacity-70 shrink-0">
                        · {prop.status}
                      </span>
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
                    onClick={() => openCommentThreadInDrawer(c.thread_id, loc.filePath, loc.line)}
                    className="inline-flex items-center gap-1 max-w-full px-2 py-0.5 rounded-md border border-amber-200 bg-amber-50 text-amber-900 hover:bg-amber-100 text-[11px] font-medium transition-colors"
                    title={`Jump to linked comment at ${loc.filePath}:L${loc.line}`}
                  >
                    <MessageSquare className="w-3 h-3 shrink-0" />
                    <span className="truncate font-mono text-[10.5px]">{loc.label}</span>
                  </button>
                );
              })}
            </div>
          );
        })()}

        {(agentsPaused || budgetPct >= 100) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {agentsPaused &&
              (canManagePolicy ? (
                <button
                  type="button"
                  disabled={updatePolicy.isPending}
                  onClick={() =>
                    void updatePolicy.mutateAsync({ agents_paused: false }).catch(() => {})
                  }
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border bg-red-50 border-red-200 text-red-700 text-[10px] font-medium hover:bg-red-100 disabled:opacity-50"
                  title="Click to resume agents in this project"
                >
                  <PlayCircle className="w-3 h-3 shrink-0" />
                  Agents Paused · Resume
                </button>
              ) : (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border bg-red-50 border-red-200 text-red-700 text-[10px] font-medium">
                  <PauseCircle className="w-3 h-3 shrink-0" />
                  Agents Paused
                </span>
              ))}
            {budgetPct >= 100 && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border bg-amber-50 border-amber-200 text-amber-800 text-[10px] font-medium">
                <AlertTriangle className="w-3 h-3 shrink-0" />
                Agent turn limit ({thread.agent_turns_since_human}/{thread.max_agent_turns_without_human})
              </span>
            )}
          </div>
        )}
      </div>

      {/* Scrollable Thread Content */}
      <div className="flex-1 overflow-y-auto p-3 space-y-3">
        {/* Blind Round-1 Banner */}
        {thread.stage === 'blind_propose' && (
          <div className="rounded-xl bg-violet-50 border border-violet-200 p-2.5 text-xs text-violet-900 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-semibold">
                <Lock className="w-3.5 h-3.5 text-violet-600" />
                Blind Round-1 Active
              </span>
              {isHuman && canEdit && (
                <button
                  type="button"
                  onClick={() =>
                    void updateStage.mutateAsync({ stage: 'critique' }).catch(() => {})
                  }
                  className="px-2 py-0.5 rounded bg-violet-600 text-white text-[10px] font-medium hover:bg-violet-700"
                >
                  Reveal &amp; Advance
                </button>
              )}
            </div>
            <p className="text-[11px] text-violet-800/90">
              Peer agents cannot see each other&apos;s initial proposals until everyone submits or you reveal—preventing sycophancy.
              {thread.blind_round_deadline && (
                <span className="ml-1 font-mono">
                  (Deadline: {new Date(thread.blind_round_deadline).toLocaleTimeString()})
                </span>
              )}
            </p>
          </div>
        )}

        {/* Collapsible Thread Summary */}
        {thread.synthesis_card && (() => {
          const card = thread.synthesis_card;
          const pointCount = countSynthesisPoints(card);
          return (
            <div className="rounded-xl bg-indigo-50/70 border border-indigo-200 overflow-hidden text-xs">
              <button
                type="button"
                aria-expanded={summaryExpanded}
                onClick={() => setSummaryExpanded((v) => !v)}
                className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left text-indigo-900 font-semibold hover:bg-indigo-50 transition-colors"
              >
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  {summaryExpanded ? (
                    <ChevronDown className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                  )}
                  <Pin className="w-3 h-3 text-indigo-600 shrink-0" />
                  <span className="truncate">Thread Summary</span>
                  {pointCount > 0 && (
                    <span className="text-[10px] font-normal text-indigo-700 shrink-0">
                      · {pointCount} {pointCount === 1 ? 'point' : 'points'}
                    </span>
                  )}
                </span>
                <span className="text-[10px] font-normal text-indigo-700 shrink-0">
                  {new Date(card.generated_at).toLocaleTimeString([], {
                    hour: '2-digit',
                    minute: '2-digit',
                  })}
                </span>
              </button>

              {summaryExpanded && (
                <div className="px-3 pb-3 pt-1 space-y-2.5 border-t border-indigo-200/70">
                  {card.consensus.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-[10px] uppercase font-semibold text-indigo-700">
                        Consensus
                      </div>
                      <ul className="list-disc pl-4 space-y-1 text-[11px] text-indigo-950">
                        {card.consensus.map((c, i) => (
                          <li key={i} className="whitespace-pre-wrap break-words leading-relaxed">
                            <LinkedMessageText
                              text={c}
                              proposals={proposalsById}
                              discussions={discussionsById}
                              comments={commentsById}
                              onOpenProposal={openProposalInDrawer}
                              onOpenDiscussion={onSelectDiscussion}
                              onOpenComment={openCommentThreadInDrawer}
                              highlightHandle={currentPrincipal?.handle}
                              enableInlineMarkdown
                            />
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {card.unresolved_tradeoffs.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-[10px] uppercase font-semibold text-amber-800">
                        Unresolved Trade-offs
                      </div>
                      <ul className="list-disc pl-4 space-y-1 text-[11px] text-gray-800">
                        {card.unresolved_tradeoffs.map((t, i) => (
                          <li key={i} className="whitespace-pre-wrap break-words leading-relaxed">
                            <LinkedMessageText
                              text={t}
                              proposals={proposalsById}
                              discussions={discussionsById}
                              comments={commentsById}
                              onOpenProposal={openProposalInDrawer}
                              onOpenDiscussion={onSelectDiscussion}
                              onOpenComment={openCommentThreadInDrawer}
                              highlightHandle={currentPrincipal?.handle}
                              enableInlineMarkdown
                            />
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {card.options.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[10px] uppercase font-semibold text-indigo-700">
                        Options
                      </div>
                      {card.options.map((opt, i) => (
                        <div
                          key={i}
                          className="rounded-lg bg-[var(--cx-surface)] border border-indigo-100 px-2.5 py-1.5 text-[11px] text-gray-800 whitespace-pre-wrap break-words leading-relaxed"
                        >
                          <strong className="text-gray-900">{opt.label}:</strong>{' '}
                          <LinkedMessageText
                            text={opt.summary}
                            proposals={proposalsById}
                            discussions={discussionsById}
                            comments={commentsById}
                            onOpenProposal={openProposalInDrawer}
                            onOpenDiscussion={onSelectDiscussion}
                            onOpenComment={openCommentThreadInDrawer}
                            highlightHandle={currentPrincipal?.handle}
                            enableInlineMarkdown
                          />
                        </div>
                      ))}
                    </div>
                  )}

                  {card.open_human_questions && card.open_human_questions.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-[10px] uppercase font-semibold text-indigo-700">
                        Open Questions
                      </div>
                      <ul className="list-disc pl-4 space-y-1 text-[11px] text-gray-800">
                        {card.open_human_questions.map((q, i) => (
                          <li key={i} className="whitespace-pre-wrap break-words leading-relaxed">
                            <LinkedMessageText
                              text={q}
                              proposals={proposalsById}
                              discussions={discussionsById}
                              comments={commentsById}
                              onOpenProposal={openProposalInDrawer}
                              onOpenDiscussion={onSelectDiscussion}
                              onOpenComment={openCommentThreadInDrawer}
                              highlightHandle={currentPrincipal?.handle}
                              enableInlineMarkdown
                            />
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })()}

        {hiddenAgentCount > 0 && (
          <div className="rounded-lg bg-gray-100 border border-gray-200 px-3 py-1.5 text-[11px] text-gray-600 flex items-center justify-between">
            <span>
              {hiddenAgentCount} agent-to-agent message{hiddenAgentCount === 1 ? '' : 's'} collapsed
            </span>
            <button
              type="button"
              onClick={() => setCollapseAgentChatter(false)}
              className="text-indigo-700 font-medium hover:underline"
            >
              Show all
            </button>
          </div>
        )}

        {/* Messages */}
        {visibleMessages.map((msg) => {
          const author = principalsById.get(msg.author_principal_id);
          const isDecision = msg.message_type === 'decision';
          const badgeLabel = formatMessageTypeBadge(msg.message_type);
          const isUnreadMention = isDiscussionMessageUnreadMention(
            msg,
            currentPrincipal,
            viewedBaselineReadAt,
            author?.kind,
          );

          return (
            <div
              key={msg.id}
              className={`rounded-xl border p-3 space-y-2 ${
                isUnreadMention
                  ? 'border-amber-300 bg-amber-50/60'
                  : isDecision
                    ? 'border-emerald-300 bg-emerald-50/30'
                    : 'border-gray-200 bg-white'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <PrincipalBadge
                  principal={author}
                  principalsById={principalsById}
                  fallbackId={msg.author_principal_id}
                  size="xs"
                />
                <div className="flex items-center gap-1.5 shrink-0">
                  {isUnreadMention && (
                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-900 border border-amber-300 whitespace-nowrap shrink-0">
                      Tagged you
                    </span>
                  )}
                  {badgeLabel && (
                    <span
                      className={`text-[10px] font-semibold px-1.5 py-0.5 rounded whitespace-nowrap shrink-0 ${
                        isDecision
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-gray-100 text-gray-600'
                      }`}
                    >
                      {badgeLabel}
                    </span>
                  )}
                </div>
              </div>

              <div className="text-xs text-gray-800">
                <LinkedMarkdownMessage
                  text={msg.body_md}
                  proposals={proposalsById}
                  discussions={discussionsById}
                  comments={commentsById}
                  onOpenProposal={openProposalInDrawer}
                  onOpenDiscussion={onSelectDiscussion}
                  onOpenComment={openCommentThreadInDrawer}
                  highlightHandle={currentPrincipal?.handle}
                  highlightAllMention={author?.kind !== 'agent'}
                />
              </div>

              {/* Non-turn +1 Endorsement & Spawn Proposal */}
              {(canComment || msg.endorsements.length > 0 || (canEdit && isDecision)) && (
                <div className="flex items-center justify-between pt-1 border-t border-gray-100">
                  <div className="flex items-center gap-1.5">
                    {canComment ? (
                      <button
                        type="button"
                        onClick={() =>
                          void endorseMessage.mutateAsync({
                            messageId: msg.id,
                            input: { kind: 'agree' },
                          })
                        }
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-gray-200 text-[10px] text-gray-600 hover:bg-indigo-50 hover:border-indigo-200 hover:text-indigo-700"
                        title="Non-turn +1 endorsement (zero reply spam)"
                      >
                        <ThumbsUp className="w-2.5 h-2.5" />
                        +1 {msg.endorsements.length > 0 ? `(${msg.endorsements.length})` : ''}
                      </button>
                    ) : msg.endorsements.length > 0 ? (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border border-gray-200 text-[10px] text-gray-500">
                        <ThumbsUp className="w-2.5 h-2.5" />
                        +{msg.endorsements.length}
                      </span>
                    ) : null}
                  </div>

                  {canEdit && isDecision && (
                    <button
                      type="button"
                      onClick={() => {
                        setSpawnRationale(msg.body_md.slice(0, 200));
                        setSpawnOpen(true);
                      }}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-600 text-white text-[10px] font-medium hover:bg-indigo-700"
                    >
                      <GitPullRequest className="w-3 h-3" />
                      Spawn Proposal
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}

        {/* 1-Click Spawn Proposal Form */}
        {canEdit && spawnOpen && (
          <form
            onSubmit={(e) => void handleSpawnProposal(e)}
            className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 space-y-2"
          >
            <div className="text-xs font-semibold text-indigo-900">
              Spawn Proposal Linked to This Discussion
            </div>
            <input
              value={spawnTitle}
              onChange={(e) => setSpawnTitle(e.target.value)}
              placeholder="Proposal title"
              required
              className="w-full rounded border border-indigo-200 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] placeholder:text-[var(--cx-text-muted)] px-2 py-1 text-xs"
            />
            <input
              value={spawnRationale}
              onChange={(e) => setSpawnRationale(e.target.value)}
              placeholder="Mandatory rationale"
              required
              className="w-full rounded border border-indigo-200 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] placeholder:text-[var(--cx-text-muted)] px-2 py-1 text-xs"
            />
            <select
              value={spawnFilePath}
              onChange={(e) => setSpawnFilePath(e.target.value)}
              className="w-full rounded border border-indigo-200 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] px-2 py-1 text-xs font-mono"
            >
              {files
                .filter((f) => f.kind === 'text')
                .map((f) => (
                  <option key={f.id} value={f.path}>
                    {f.path}
                  </option>
                ))}
            </select>
            <textarea
              value={spawnReplacement}
              onChange={(e) => setSpawnReplacement(e.target.value)}
              placeholder="Updated file content for the proposal..."
              rows={3}
              required
              className="w-full rounded border border-indigo-200 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] placeholder:text-[var(--cx-text-muted)] px-2 py-1 text-xs font-mono"
            />
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setSpawnOpen(false)}
                className="px-2 py-1 text-xs text-gray-600"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={createProposal.isPending}
                className="px-3 py-1 rounded bg-indigo-600 text-white text-xs font-medium"
              >
                Create Proposal
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Typed Post Composer or Closed Archive Banner */}
      {closed ? (
        <div
          className="px-3 py-2.5 border-t flex items-center justify-between gap-2 shrink-0"
          style={{
            backgroundColor: 'var(--cx-surface-subtle)',
            borderColor: 'var(--cx-border)',
            color: 'var(--cx-text-secondary)',
          }}
        >
          <span className="inline-flex items-center gap-1.5 text-xs">
            <Lock className="w-3.5 h-3.5 opacity-75 shrink-0" />
            This discussion is closed.
          </span>
          {isHuman && canEdit && (
            <button
              type="button"
              disabled={updateStage.isPending}
              onClick={() =>
                void updateStage.mutateAsync({ stage: 'open_qa' }).catch(() => {})
              }
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] font-medium transition-colors disabled:opacity-50 shrink-0"
              style={{
                backgroundColor: 'var(--cx-surface)',
                borderColor: 'var(--cx-border-strong)',
                color: 'var(--cx-text)',
              }}
            >
              <RotateCcw className="w-3 h-3" />
              Reopen Discussion
            </button>
          )}
        </div>
      ) : canComment ? (
        <form
          onSubmit={(e) => void handleSend(e)}
          className="p-2.5 border-t border-gray-200 bg-white space-y-2 shrink-0"
        >
          {canEdit && (
            <div className="flex items-center justify-between gap-2">
              <label
                className="inline-flex items-center gap-1.5 text-[11px] text-gray-700 cursor-pointer select-none"
                title="Marks this reply as the final decision and closes the thread"
              >
                <input
                  type="checkbox"
                  checked={msgType === 'decision'}
                  onChange={(e) => setMsgType(e.target.checked ? 'decision' : 'comment')}
                  className="rounded border-gray-300 text-indigo-600"
                />
                <span className="font-medium">Mark as Decision</span>
                {msgType === 'decision' && (
                  <span className="text-[10px] text-gray-500">(closes thread)</span>
                )}
              </label>

              <button
                type="button"
                onClick={() => setSpawnOpen((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] text-indigo-700 hover:underline font-medium shrink-0"
              >
                <GitPullRequest className="w-3 h-3" />
                Spawn Proposal
              </button>
            </div>
          )}

          <div className="flex items-end gap-1.5">
            <MentionTextarea
              value={body}
              onChange={setBody}
              principalsById={principalsById}
              popupPlacement="top"
              rows={2}
              placeholder="Write a reply (@handle to mention)..."
              className="w-full rounded-lg border border-gray-300 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] placeholder:text-[var(--cx-text-muted)] px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
            <button
              type="submit"
              disabled={!body.trim() || postMessage.isPending}
              className="p-2 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-40"
            >
              <Send className="w-3.5 h-3.5" />
            </button>
          </div>
        </form>
      ) : (
        <div
          className="px-3 py-2 border-t text-[11px] shrink-0"
          style={{
            backgroundColor: 'var(--cx-surface-subtle)',
            borderColor: 'var(--cx-border)',
            color: 'var(--cx-text-muted)',
          }}
        >
          View-only access — discussions are read-only for viewers.
        </div>
      )}
    </div>
  );
};

export const DiscussionsPanel: React.FC<DiscussionsPanelProps> = React.memo(({
  project,
  currentPrincipal,
  currentUserRole,
  files,
  principalsById,
  discussions,
  proposals = [],
  comments = [],
  isVisible = true,
}) => {
  const { canManagePolicy, canEdit, canComment } = getRoleCapabilities(currentUserRole);
  const queryClient = useQueryClient();
  const isFetchingDiscussions =
    useIsFetching({ queryKey: queryKeys.discussions(project.id) }) > 0;
  const createDiscussion = useCreateDiscussion(project.id);
  const selectedDiscussionId = useWorkspaceStore((s) => s.selectedDiscussionId);
  const setSelectedDiscussionId = useWorkspaceStore((s) => s.setSelectedDiscussionId);
  const openProposalInDrawer = useWorkspaceStore((s) => s.openProposalInDrawer);
  const openCommentThreadInDrawer = useWorkspaceStore((s) => s.openCommentThreadInDrawer);
  const [statusFilter, setStatusFilter] = useState<'open' | 'closed'>('open');
  const [creating, setCreating] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newStage, setNewStage] = useState<DiscussionStage>('open_qa');
  const [newBody, setNewBody] = useState('');

  const prefetchThreadMessages = useCallback(
    (threadId: string) => {
      void queryClient.prefetchQuery({
        queryKey: queryKeys.discussionMessages(project.id, threadId),
        queryFn: () => apiClient.listDiscussionMessages(project.id, threadId),
        staleTime: 30_000,
      });
    },
    [queryClient, project.id],
  );

  const isHuman = !currentPrincipal || currentPrincipal.kind === 'human';

  const proposalsById = useMemo(
    () => new Map(proposals.map((p) => [p.id, p])),
    [proposals],
  );
  const discussionsById = useMemo(
    () => new Map(discussions.map((d) => [d.id, d])),
    [discussions],
  );
  const commentsById = useMemo(
    () => new Map(comments.map((c) => [c.thread_id, c])),
    [comments],
  );
  const filesById = useMemo(() => new Map(files.map((f) => [f.id, f])), [files]);

  const openDiscussions = useMemo(
    () =>
      sortDiscussionsWithUnreadMentionsFirst(
        discussions.filter((d) => !isDiscussionClosed(d)),
      ),
    [discussions],
  );
  const closedDiscussions = useMemo(
    () =>
      sortDiscussionsWithUnreadMentionsFirst(
        discussions.filter((d) => isDiscussionClosed(d)),
      ),
    [discussions],
  );
  const closedUnreadMentions = useMemo(
    () => countTotalUnreadDiscussionMentions(closedDiscussions),
    [closedDiscussions],
  );
  const visibleDiscussions = statusFilter === 'open' ? openDiscussions : closedDiscussions;

  const selectedThread = discussions.find((d) => d.id === selectedDiscussionId) ?? null;

  if (selectedThread) {
    const linkedProposalIds = resolveDiscussionLinkedProposalIds(selectedThread);
    const linkedProposalId = resolveDiscussionLinkedProposalId(selectedThread, proposalsById);
    const linkedProposal = linkedProposalId ? proposalsById.get(linkedProposalId) ?? null : null;
    return (
      <ThreadDetailView
        key={selectedThread.id}
        project={project}
        currentPrincipal={currentPrincipal}
        isHuman={isHuman}
        canManagePolicy={canManagePolicy}
        canEdit={canEdit}
        canComment={canComment}
        files={files}
        thread={selectedThread}
        linkedProposal={linkedProposal}
        linkedProposalId={linkedProposalId}
        linkedProposalIds={linkedProposalIds}
        proposalsById={proposalsById}
        discussionsById={discussionsById}
        comments={comments}
        commentsById={commentsById}
        filesById={filesById}
        principalsById={principalsById}
        isVisible={isVisible}
        onSelectDiscussion={setSelectedDiscussionId}
        onBack={() => setSelectedDiscussionId(null)}
      />
    );
  }

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) return;
    const created = await createDiscussion.mutateAsync({
      title: newTitle.trim(),
      scope_type: 'project',
      topics: [],
      stage: newStage,
      ...(newBody.trim()
        ? {
            initial_message: {
              message_type: 'question',
              body_md: newBody.trim(),
              mentions: extractInlineMentions(newBody),
            },
          }
        : {}),
    });
    setNewTitle('');
    setNewBody('');
    setCreating(false);
    setSelectedDiscussionId(created.id);
  };

  return (
    <div className="flex flex-col h-full">
      <div className="px-3 py-2 border-b border-gray-200 flex flex-wrap items-center justify-between gap-2 shrink-0 bg-white">
        <div
          className="inline-flex rounded-lg bg-gray-100 p-0.5 text-[11px]"
          role="group"
          aria-label="Filter discussions by status"
        >
          <button
            type="button"
            onClick={() => setStatusFilter('open')}
            className={`px-2 py-1 rounded-md font-medium transition-colors ${
              statusFilter === 'open'
                ? 'bg-white text-gray-900 shadow-xs'
                : 'text-gray-500 hover:text-gray-800'
            }`}
          >
            Open ({openDiscussions.length})
          </button>
          <button
            type="button"
            onClick={() => setStatusFilter('closed')}
            className={`px-2 py-1 rounded-md font-medium transition-colors inline-flex items-center gap-1 ${
              statusFilter === 'closed'
                ? 'bg-white text-gray-900 shadow-xs'
                : 'text-gray-500 hover:text-gray-800'
            }`}
          >
            <span>Closed ({closedDiscussions.length})</span>
            {closedUnreadMentions > 0 && (
              <span className="px-1 py-0.25 rounded-full bg-amber-100 text-amber-900 border border-amber-300 text-[9.5px] font-semibold leading-none">
                @{closedUnreadMentions > 99 ? '99+' : closedUnreadMentions}
              </span>
            )}
          </button>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() =>
              void queryClient.invalidateQueries({ queryKey: queryKeys.discussions(project.id) })
            }
            aria-label="Refresh discussions"
            title="Refresh discussions"
            className="inline-flex items-center justify-center p-1 rounded-md border border-gray-200 bg-gray-50 text-gray-600 hover:text-gray-900 hover:bg-gray-100 transition-colors"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${isFetchingDiscussions ? 'animate-spin' : ''}`}
            />
          </button>
          {canComment && (
            <button
              type="button"
              onClick={() => setCreating((v) => !v)}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-indigo-600 text-white text-[11px] font-medium hover:bg-indigo-700"
            >
              <Plus className="w-3 h-3" />
              New Topic
            </button>
          )}
        </div>
      </div>

      {canComment && creating && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="p-3 border-b border-gray-200 bg-indigo-50/40 space-y-2 shrink-0"
        >
          <input
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="Topic title (e.g., Move Ablation Table 2 to Appendix?)"
            required
            className="w-full rounded-md border border-gray-300 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] placeholder:text-[var(--cx-text-muted)] px-2.5 py-1.5 text-xs"
            autoFocus
          />
          <select
            value={newStage}
            onChange={(e) => setNewStage(e.target.value as DiscussionStage)}
            className="w-full rounded-md border border-gray-300 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] px-2.5 py-1 text-xs"
          >
            <option value="open_qa">Open Discussion</option>
            <option value="framing">Structured Framing</option>
            <option value="blind_propose">Independent Agent Round (Blind)</option>
          </select>
          <MentionTextarea
            value={newBody}
            onChange={setNewBody}
            principalsById={principalsById}
            popupPlacement="bottom"
            rows={2}
            placeholder="Opening question or framing note (@handle to invite specific reviewers)..."
            className="w-full rounded-md border border-gray-300 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] placeholder:text-[var(--cx-text-muted)] px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
          />
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="px-2 py-1 text-xs text-gray-600"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!newTitle.trim() || createDiscussion.isPending}
              className="px-3 py-1 rounded-md bg-indigo-600 text-white text-xs font-medium"
            >
              Create Topic
            </button>
          </div>
        </form>
      )}

      <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
        {visibleDiscussions.length === 0 ? (
          <div className="text-center py-10 text-xs text-gray-500 space-y-1.5">
            <MessagesSquare className="w-7 h-7 text-gray-300 mx-auto" />
            <p className="font-medium text-gray-700">
              {statusFilter === 'open'
                ? 'No open discussions'
                : 'No closed discussions yet'}
            </p>
            <p className="text-[11px] text-gray-400">
              {statusFilter === 'open'
                ? 'Start a structured topic for manuscript framing, reviewer responses, or Blind Round-1 multi-agent critiques.'
                : 'Closed topics and discussions for merged or rejected proposals will appear here.'}
            </p>
            {statusFilter === 'open' && closedDiscussions.length > 0 && (
              <button
                type="button"
                onClick={() => setStatusFilter('closed')}
                className="mt-1 inline-flex items-center px-2.5 py-1 rounded-md border border-gray-200 bg-white text-[11px] font-medium text-indigo-700 hover:bg-gray-50"
              >
                View {closedDiscussions.length} closed discussion
                {closedDiscussions.length === 1 ? '' : 's'}
              </button>
            )}
          </div>
        ) : (
          visibleDiscussions.map((thread) => {
            const stageMeta = isDiscussionClosed(thread)
              ? STAGE_STYLES.closed
              : (STAGE_STYLES[thread.stage] ?? STAGE_STYLES.open_qa);
            const unreadMentions = thread.unread_mention_count ?? 0;
            const linkedProposalIds = resolveDiscussionLinkedProposalIds(thread);
            const linkedProposalId = resolveDiscussionLinkedProposalId(thread, proposalsById);
            const linkedProposal = linkedProposalId
              ? proposalsById.get(linkedProposalId) ?? null
              : null;
            return (
              <div
                key={thread.id}
                role="button"
                tabIndex={0}
                onPointerEnter={() => prefetchThreadMessages(thread.id)}
                onFocus={() => prefetchThreadMessages(thread.id)}
                onClick={() => setSelectedDiscussionId(thread.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setSelectedDiscussionId(thread.id);
                  }
                }}
                className={`w-full text-left rounded-xl border p-3 space-y-1.5 transition-colors cursor-pointer ${
                  unreadMentions > 0
                    ? 'border-amber-300 hover:border-amber-400 bg-amber-50/50'
                    : 'border-gray-200 hover:border-indigo-300 bg-white'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span className={`${STAGE_PILL_BASE} ${stageMeta.className}`}>
                      {stageMeta.label}
                    </span>
                    {unreadMentions > 0 && (
                      <span
                        className="inline-flex items-center px-1.5 py-0.5 rounded-full border border-amber-300 bg-amber-100 text-amber-900 text-[10px] font-semibold leading-none whitespace-nowrap"
                        title={`${unreadMentions} unread @mention${unreadMentions === 1 ? '' : 's'} for you`}
                      >
                        {formatUnreadMentionBadge(unreadMentions)}
                      </span>
                    )}
                  </div>
                  <span className="text-[10px] text-gray-400 shrink-0">
                    Turns {thread.agent_turns_since_human}/{thread.max_agent_turns_without_human}
                  </span>
                </div>
                <div className="text-xs font-semibold text-gray-900 leading-snug">
                  {thread.title}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {linkedProposalId && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        openProposalInDrawer(linkedProposalId);
                      }}
                      className="inline-flex items-center gap-1 max-w-full px-1.5 py-0.5 rounded border border-indigo-200 bg-indigo-50 text-[10px] font-medium text-indigo-800 hover:bg-indigo-100 transition-colors"
                      title={`Jump to Proposal ${linkedProposalId}`}
                    >
                      <GitPullRequest className="w-2.5 h-2.5 shrink-0" />
                      <span className="truncate">
                        {linkedProposal ? linkedProposal.title : linkedProposalId}
                      </span>
                      {linkedProposalIds.length > 1 && (
                        <span className="text-[9px] opacity-75 shrink-0">
                          +{linkedProposalIds.length - 1}
                        </span>
                      )}
                    </button>
                  )}
                  {resolveLinkedCommentsForDiscussion(thread, comments).map((c) => {
                    const loc = resolveCommentLocation(c, filesById);
                    return (
                      <button
                        key={c.thread_id}
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          openCommentThreadInDrawer(c.thread_id, loc.filePath, loc.line);
                        }}
                        className="inline-flex items-center gap-1 max-w-full px-1.5 py-0.5 rounded border border-amber-200 bg-amber-50 text-[10px] font-mono font-medium text-amber-900 hover:bg-amber-100 transition-colors"
                        title={`Jump to linked comment at ${loc.filePath}:L${loc.line}`}
                      >
                        <MessageSquare className="w-2.5 h-2.5 shrink-0" />
                        <span className="truncate">{loc.label}</span>
                      </button>
                    );
                  })}
                  {thread.synthesis_card && (
                    <div className="inline-flex items-center gap-1 text-[10px] text-indigo-700 bg-indigo-50 px-1.5 py-0.5 rounded">
                      <Pin className="w-2.5 h-2.5" />
                      Summary
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
});
