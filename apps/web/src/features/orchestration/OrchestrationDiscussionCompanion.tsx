import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  MessageSquare,
  MessagesSquare,
  Pin,
  ThumbsUp,
  Send,
  Copy,
  Check,
  EyeOff,
  Eye,
  Lock,
  AlertTriangle,
  GitPullRequest,
  FileText,
  Code2,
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
} from '@colatex/shared';
import {
  useCreateDiscussion,
  useDiscussionMessages,
  useDiscussionReadTracker,
  useEndorseMessage,
  usePostDiscussionMessage,
  useUpdateDiscussionStage,
} from '../../api/queries';
import { extractInlineMentions, isDiscussionMessageUnreadMention } from '../discussionMentions';
import {
  resolveCommentLocation,
  resolveLinkedCommentsForDiscussion,
} from '../commentLinkage';
import { getRoleCapabilities } from '../../stores/permissions';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import { PrincipalBadge } from '../../components/PrincipalBadge';
import { MentionTextarea } from '../../components/MentionTextarea';
import { LinkedMarkdownMessage, LinkedMessageText } from '../../components/LinkedMessageText';
import {
  buildDiscussionAgentPrompt,
  countSynthesisPoints,
  formatMessageTypeBadge,
  isDiscussionClosed,
  resolveDiscussionLinkedProposalIds,
} from '../DiscussionsPanel';
import type { TriageQueueItem } from './triageQueue';

interface OrchestrationDiscussionCompanionProps {
  project: Project;
  currentPrincipal?: Principal;
  currentUserRole?: ProjectMemberRole;
  principalsById: Map<string, Principal>;
  proposals: Proposal[];
  discussions?: DiscussionThread[];
  comments?: CommentThread[];
  files?: DocumentFile[];
  selectedItem: TriageQueueItem | null;
  focusComposerNonce: number;
  onSelectProposalById: (proposalId: string) => void;
  onSelectDiscussionById?: (discussionId: string) => void;
  onSelectComment?: (threadId: string, filePath?: string, line?: number) => void;
  onSwitchCompanionTab: (tab: 'discussion' | 'pdf' | 'editor') => void;
}

const CoupledThreadBody: React.FC<{
  project: Project;
  currentPrincipal?: Principal;
  thread: DiscussionThread;
  linkedProposal?: Proposal | null;
  proposals: Proposal[];
  discussions: DiscussionThread[];
  comments: CommentThread[];
  filesById: Map<string, DocumentFile>;
  onSelectProposalById: (proposalId: string) => void;
  onSelectDiscussionById?: (discussionId: string) => void;
  onSelectComment?: (threadId: string, filePath?: string, line?: number) => void;
  canEdit: boolean;
  canComment: boolean;
  principalsById: Map<string, Principal>;
  focusComposerNonce: number;
  composerPrefill?: string;
}> = ({
  project,
  currentPrincipal,
  thread,
  linkedProposal,
  proposals,
  discussions,
  comments,
  filesById,
  onSelectProposalById,
  onSelectDiscussionById,
  onSelectComment,
  canEdit,
  canComment,
  principalsById,
  focusComposerNonce,
  composerPrefill = '',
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
  const [summaryExpanded, setSummaryExpanded] = useState(true);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const composerBoxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (focusComposerNonce <= 0) return;
    if (composerPrefill && !body.trim()) {
      setBody(composerPrefill);
    }
    const ta = composerBoxRef.current?.querySelector('textarea');
    ta?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusComposerNonce]);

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

  const hiddenAgentCount = messages.length - visibleMessages.length;
  const closed = isDiscussionClosed(thread);
  const budgetExhausted =
    thread.agent_turns_since_human >= thread.max_agent_turns_without_human;

  const handleSubmit = async (e: React.FormEvent) => {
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
        linked_proposal_ids: linkedProposal ? [linkedProposal.id] : [],
      });
      setBody('');
      setMsgType('comment');
    } catch {
      // Mutation error surfaced via postMessage state
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0">
      {/* Thread Subheader */}
      <div className="px-3 py-2 border-b border-gray-200 bg-white space-y-1.5 shrink-0">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-xs font-semibold text-gray-900 leading-snug break-words">
              {thread.title}
            </div>
            <div className="flex items-center gap-1.5 text-[10px] text-gray-500 mt-0.5">
              <span className="capitalize">{thread.stage.replace(/_/g, ' ')}</span>
              <span>·</span>
              <span>
                Agent turns {thread.agent_turns_since_human}/{thread.max_agent_turns_without_human}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => {
                const prompt = buildDiscussionAgentPrompt(thread, linkedProposal);
                void navigator.clipboard.writeText(prompt).then(() => {
                  setCopiedPrompt(true);
                  setTimeout(() => setCopiedPrompt(false), 1800);
                });
              }}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-gray-200 bg-white text-[10px] font-medium text-gray-700 hover:bg-gray-50"
              title="Copy agent prompt for this discussion"
            >
              {copiedPrompt ? (
                <Check className="w-3 h-3 text-emerald-600" />
              ) : (
                <Copy className="w-3 h-3" />
              )}
              {copiedPrompt ? 'Copied' : 'Prompt'}
            </button>
            <button
              type="button"
              onClick={() => setCollapseAgentChatter(!collapseAgentChatter)}
              className={`p-1 rounded border text-gray-600 transition-colors ${
                collapseAgentChatter
                  ? 'bg-indigo-50 border-indigo-200 text-indigo-700'
                  : 'bg-white border-gray-200 hover:bg-gray-50'
              }`}
              title={
                collapseAgentChatter
                  ? 'Show agent-to-agent replies'
                  : 'Collapse agent-to-agent chatter'
              }
            >
              {collapseAgentChatter ? (
                <EyeOff className="w-3 h-3" />
              ) : (
                <Eye className="w-3 h-3" />
              )}
            </button>
          </div>
        </div>

        {budgetExhausted && !closed && (
          <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-medium">
            <AlertTriangle className="w-3 h-3" />
            Agent turn limit reached — awaiting human input
          </div>
        )}

        {(() => {
          const linkedComments = resolveLinkedCommentsForDiscussion(thread, comments);
          if (linkedComments.length === 0) return null;
          return (
            <div className="flex flex-wrap items-center gap-1.5">
              {linkedComments.map((c) => {
                const loc = resolveCommentLocation(c, filesById);
                return (
                  <button
                    key={c.thread_id}
                    type="button"
                    onClick={() => onSelectComment?.(c.thread_id, loc.filePath, loc.line)}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-amber-200 bg-amber-50 text-amber-900 hover:bg-amber-100 font-mono text-[10px] font-medium transition-colors"
                    title={`Jump to linked comment at ${loc.filePath}:L${loc.line}`}
                  >
                    <MessageSquare className="w-2.5 h-2.5 shrink-0" />
                    <span>{loc.label}</span>
                  </button>
                );
              })}
            </div>
          );
        })()}
      </div>

      {/* Messages + Pinned Thread Summary (Expanded by Default!) */}
      <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
        {thread.stage === 'blind_propose' && (
          <div className="rounded-lg bg-violet-50 border border-violet-200 p-2.5 text-[11px] text-violet-900 flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-semibold">
              <Lock className="w-3.5 h-3.5 text-violet-600" />
              Blind Round-1 Active
            </span>
            {canEdit && (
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
        )}

        {thread.synthesis_card && (
          <div className="rounded-xl border border-indigo-200 bg-indigo-50/70 p-2.5 space-y-1.5 text-[11px]">
            <button
              type="button"
              onClick={() => setSummaryExpanded((v) => !v)}
              className="w-full flex items-center justify-between text-indigo-900 font-semibold"
            >
              <span className="inline-flex items-center gap-1.5">
                <Pin className="w-3 h-3 text-indigo-600" />
                Thread Summary ({countSynthesisPoints(thread.synthesis_card)} pts)
              </span>
              <span className="text-[10px] font-normal text-indigo-700">
                {summaryExpanded ? 'Hide' : 'Show'}
              </span>
            </button>
            {summaryExpanded && (
              <div className="space-y-1.5 text-indigo-950/90 leading-relaxed pt-1 border-t border-indigo-200/70">
                {thread.synthesis_card.consensus.length > 0 && (
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-indigo-700">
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
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-amber-800">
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
                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wide text-emerald-800">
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
            )}
          </div>
        )}

        {hiddenAgentCount > 0 && (
          <button
            type="button"
            onClick={() => setCollapseAgentChatter(false)}
            className="w-full py-1 px-2 rounded-md border border-dashed border-gray-300 text-[10.5px] text-gray-500 hover:text-gray-800 hover:bg-gray-50"
          >
            {hiddenAgentCount} agent repl{hiddenAgentCount === 1 ? 'y' : 'ies'} collapsed — show all
          </button>
        )}

        {messagesQuery.isLoading ? (
          <div className="text-center py-6 text-xs text-gray-400">Loading messages...</div>
        ) : visibleMessages.length === 0 ? (
          <div className="text-center py-6 text-xs text-gray-400">
            No messages yet. Post feedback or @mention an author below.
          </div>
        ) : (
          visibleMessages.map((msg) => {
            const author = principalsById.get(msg.author_principal_id);
            const typeBadge = formatMessageTypeBadge(msg.message_type);
            const isUnreadMention = isDiscussionMessageUnreadMention(
              msg,
              currentPrincipal,
              viewedBaselineReadAt,
              author?.kind,
            );
            return (
              <div
                key={msg.id}
                className={`rounded-lg border p-2.5 space-y-1.5 ${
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
                    size="xs"
                  />
                  <div className="flex items-center gap-1.5 shrink-0">
                    {isUnreadMention && (
                      <span className="px-1.5 py-0.5 rounded-full bg-amber-100 border border-amber-300 text-amber-900 text-[9.5px] font-semibold whitespace-nowrap">
                        Tagged you
                      </span>
                    )}
                    {typeBadge && (
                      <span className="px-1.5 py-0.5 rounded bg-indigo-50 border border-indigo-200 text-indigo-800 text-[9.5px] font-semibold">
                        {typeBadge}
                      </span>
                    )}
                    <span className="text-[9.5px] text-gray-400 tabular-nums">
                      {new Date(msg.created_at).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>
                </div>
                <div className="text-[11.5px] text-gray-800">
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
                  <div className="flex items-center justify-end">
                    <button
                      type="button"
                      disabled={endorseMessage.isPending}
                      onClick={() =>
                        void endorseMessage.mutateAsync({
                          messageId: msg.id,
                          input: { kind: 'agree' },
                        })
                      }
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-gray-200 bg-gray-50 text-[10px] text-gray-600 hover:bg-indigo-50 hover:text-indigo-700 hover:border-indigo-200"
                    >
                      <ThumbsUp className="w-2.5 h-2.5" />
                      <span>{msg.endorsements?.length ?? 0}</span>
                    </button>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Inline Reply Composer */}
      {canComment && !closed && (
        <form
          onSubmit={(e) => void handleSubmit(e)}
          className="p-2.5 border-t border-gray-200 bg-white space-y-2 shrink-0"
        >
          <div ref={composerBoxRef}>
            <MentionTextarea
              value={body}
              onChange={setBody}
              principalsById={principalsById}
              popupPlacement="top"
              rows={2}
              placeholder="Reply, request revision, or @mention an author/agent..."
              className="w-full rounded-md border border-gray-300 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] placeholder:text-[var(--cx-text-muted)] px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <select
              value={msgType}
              onChange={(e) => setMsgType(e.target.value as DiscussionMessageType)}
              className="rounded border border-gray-200 bg-gray-50 px-2 py-1 text-[11px]"
            >
              <option value="comment">Comment</option>
              <option value="question">Question</option>
              <option value="critique">Critique</option>
              {canEdit && <option value="decision">Decision</option>}
            </select>
            <button
              type="submit"
              disabled={!body.trim() || postMessage.isPending}
              className="inline-flex items-center gap-1 px-3 py-1 rounded-md bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 disabled:opacity-50"
            >
              <Send className="w-3 h-3" />
              {postMessage.isPending ? 'Sending...' : 'Send'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
};

export const OrchestrationDiscussionCompanion: React.FC<
  OrchestrationDiscussionCompanionProps
> = ({
  project,
  currentPrincipal,
  currentUserRole,
  principalsById,
  proposals,
  discussions = [],
  comments = [],
  files = [],
  selectedItem,
  focusComposerNonce,
  onSelectProposalById,
  onSelectDiscussionById,
  onSelectComment,
  onSwitchCompanionTab,
}) => {
  const { canEdit, canComment } = getRoleCapabilities(currentUserRole);
  const filesById = useMemo(() => new Map(files.map((f) => [f.id, f])), [files]);
  const createDiscussion = useCreateDiscussion(project.id);
  const [starterBody, setStarterBody] = useState('');
  const [starterError, setStarterError] = useState<string | null>(null);
  const starterBoxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (focusComposerNonce <= 0) return;
    if (selectedItem?.kind === 'proposal' && !selectedItem.linkedDiscussion) {
      const author = principalsById.get(selectedItem.proposal.author_principal_id);
      if (author?.handle && !starterBody.trim()) {
        setStarterBody(`@${author.handle} `);
      }
      const ta = starterBoxRef.current?.querySelector('textarea');
      ta?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusComposerNonce]);

  if (!selectedItem) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center p-6 text-center text-xs text-gray-500 space-y-2">
        <MessagesSquare className="w-7 h-7 text-gray-300" />
        <p className="font-medium text-gray-700">No item selected</p>
        <p className="text-[11px] text-gray-400">
          Select a proposal, clash, or discussion from the queue to review coupled deliberation
          here.
        </p>
      </div>
    );
  }

  // Case 1: Proposal selected -> coupled discussion or zero-friction inline starter
  if (selectedItem.kind === 'proposal') {
    const proposal = selectedItem.proposal;
    const author = principalsById.get(proposal.author_principal_id);
    if (selectedItem.linkedDiscussion) {
      return (
        <CoupledThreadBody
          key={selectedItem.linkedDiscussion.id}
          project={project}
          currentPrincipal={currentPrincipal}
          thread={selectedItem.linkedDiscussion}
          linkedProposal={proposal}
          proposals={proposals}
          discussions={discussions}
          comments={comments}
          filesById={filesById}
          onSelectProposalById={onSelectProposalById}
          onSelectDiscussionById={onSelectDiscussionById}
          onSelectComment={onSelectComment}
          canEdit={canEdit}
          canComment={canComment}
          principalsById={principalsById}
          focusComposerNonce={focusComposerNonce}
          composerPrefill={author?.handle ? `@${author.handle} ` : ''}
        />
      );
    }

    const handleStartProposalDiscussion = async (e: React.FormEvent) => {
      e.preventDefault();
      if (!starterBody.trim() || !canComment) return;
      setStarterError(null);
      try {
        const mentions = extractInlineMentions(starterBody);
        await createDiscussion.mutateAsync({
          title: `Proposal: ${proposal.title}`,
          scope_type: 'proposal',
          scope_ref: proposal.id,
          stage: 'open_qa',
          topics: ['proposal-review'],
          idempotency_key: `proposal-discuss:${proposal.id}`,
          initial_message: {
            message_type: 'question',
            body_md: starterBody.trim(),
            mentions,
          },
        });
        setStarterBody('');
      } catch (err) {
        setStarterError(err instanceof Error ? err.message : 'Failed to start discussion');
      }
    };

    return (
      <div className="flex-1 flex flex-col justify-between p-4">
        <div className="space-y-2.5 text-center my-auto">
          <MessagesSquare className="w-7 h-7 text-indigo-300 mx-auto" />
          <p className="text-xs font-semibold text-gray-800">
            No discussion thread on this proposal yet
          </p>
          <p className="text-[11px] text-gray-500 leading-relaxed">
            Ask a question, request revisions from{' '}
            <strong className="font-medium text-gray-700">
              {author?.display_name ?? proposal.author_principal_id}
            </strong>
            , or record a review decision right beside the diff.
          </p>
        </div>

        {canComment && (
          <form
            onSubmit={(e) => void handleStartProposalDiscussion(e)}
            className="space-y-2 pt-3 border-t border-gray-200"
          >
            <div ref={starterBoxRef}>
              <MentionTextarea
                value={starterBody}
                onChange={setStarterBody}
                principalsById={principalsById}
                popupPlacement="top"
                rows={3}
                placeholder={`Ask a question or request changes from @${author?.handle ?? 'author'}...`}
                className="w-full rounded-md border border-gray-300 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] placeholder:text-[var(--cx-text-muted)] px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>
            {starterError && (
              <div className="text-[11px] text-red-600 bg-red-50 border border-red-200 rounded px-2 py-1">
                {starterError}
              </div>
            )}
            <button
              type="submit"
              disabled={!starterBody.trim() || createDiscussion.isPending}
              className="w-full inline-flex items-center justify-center gap-1.5 py-1.5 px-3 rounded-md bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 disabled:opacity-50"
            >
              <Send className="w-3.5 h-3.5" />
              {createDiscussion.isPending ? 'Starting thread...' : 'Start Linked Discussion'}
            </button>
          </form>
        )}
      </div>
    );
  }

  // Case 2: Standalone Discussion selected (already shown wide in Center Canvas)
  if (selectedItem.kind === 'discussion') {
    const linkedIds = resolveDiscussionLinkedProposalIds(selectedItem.discussion);
    const byId = new Map(proposals.map((p) => [p.id, p]));
    return (
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        <div className="space-y-1">
          <div className="text-xs font-semibold text-gray-800">Discussion Context</div>
          <p className="text-[11px] text-gray-500 leading-relaxed">
            The full discussion is open in the Center Canvas. Switch this companion pane to inspect
            the live PDF or edit the manuscript while deliberating.
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onSwitchCompanionTab('pdf')}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50"
          >
            <FileText className="w-3.5 h-3.5 text-indigo-600" />
            View PDF
          </button>
          <button
            type="button"
            onClick={() => onSwitchCompanionTab('editor')}
            className="flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50"
          >
            <Code2 className="w-3.5 h-3.5 text-indigo-600" />
            Peek Editor
          </button>
        </div>

        {linkedIds.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[10.5px] font-semibold uppercase tracking-wide text-gray-500">
              Linked Proposals ({linkedIds.length})
            </div>
            <div className="space-y-1.5">
              {linkedIds.map((pid) => {
                const prop = byId.get(pid);
                return (
                  <button
                    key={pid}
                    type="button"
                    onClick={() => onSelectProposalById(pid)}
                    className="w-full text-left p-2.5 rounded-lg border border-gray-200 bg-white hover:border-indigo-300 transition-colors space-y-0.5"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs font-medium text-gray-900">
                      <span className="inline-flex items-center gap-1.5 min-w-0">
                        <GitPullRequest className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                        <span className="truncate">{prop ? prop.title : pid}</span>
                      </span>
                      {prop && (
                        <span className="text-[9.5px] uppercase font-semibold px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 shrink-0">
                          {prop.status}
                        </span>
                      )}
                    </div>
                    {prop?.rationale && (
                      <p className="text-[10.5px] text-gray-500 line-clamp-2">{prop.rationale}</p>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  }

  // Case 3: Clash Group / Diagnostics / Track Changes -> quick synthesis or context switcher
  return (
    <div className="flex-1 flex flex-col justify-center items-center p-5 text-center space-y-3">
      <MessagesSquare className="w-7 h-7 text-gray-300" />
      <div className="space-y-1">
        <p className="text-xs font-semibold text-gray-800">{selectedItem.title}</p>
        <p className="text-[11px] text-gray-500 leading-relaxed">
          Use the tabs above to pull up the live <strong>PDF / Visual Diff</strong> or{' '}
          <strong>Live Editor</strong> right beside this item.
        </p>
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => onSwitchCompanionTab('pdf')}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50"
        >
          <FileText className="w-3.5 h-3.5 text-indigo-600" />
          Open PDF
        </button>
        <button
          type="button"
          onClick={() => onSwitchCompanionTab('editor')}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50"
        >
          <Code2 className="w-3.5 h-3.5 text-indigo-600" />
          Open Editor
        </button>
      </div>
    </div>
  );
};
