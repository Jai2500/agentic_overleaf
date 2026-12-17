import React, { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Zap,
  MessageSquare,
  GitPullRequest,
  AlertCircle,
  FileDiff,
  Lock,
  Search,
  X,
  ChevronDown,
  ChevronRight,
  ListTree,
  Bot,
  PauseCircle,
  PlayCircle,
  Trash2,
  Copy,
  Check,
  Terminal,
  Send,
  ArrowUpRight,
  Filter,
  Shield,
  Clock,
  GitMerge,
  AlertTriangle,
} from 'lucide-react';
import type {
  AuditEvent,
  DiscussionThread,
  Principal,
  Project,
  ProjectMemberRole,
  Proposal,
  SoftLease,
} from '@colatex/shared';
import { apiClient } from '../../api/client';
import {
  queryKeys,
  useCreateDiscussion,
  useUpdateAgent,
  useUpdateProjectPolicy,
} from '../../api/queries';
import { getRoleCapabilities } from '../../stores/permissions';
import { useWorkspaceStore, type OrchestrationNavTab } from '../../stores/workspaceStore';
import { PrincipalAvatar, PrincipalBadge, getPrincipalAvatarUrl } from '../../components/PrincipalBadge';
import {
  buildSectionAgentPrompt,
  type SectionActivityEntry,
  type TriageBucket,
  type TriageQueueItem,
  type TriageQuickFilter,
} from './triageQueue';
import { sanitizePromptField } from '../../utils/security';
import { formatUnreadMentionBadge } from '../discussionMentions';

interface OrchestrationNavPaneProps {
  project: Project;
  currentPrincipalId: string;
  currentUserRole?: ProjectMemberRole;
  width: number;
  principalsById: Map<string, Principal>;
  agents: Principal[];
  proposals: Proposal[];
  discussions: DiscussionThread[];
  sections: SectionActivityEntry[];
  activeItems: TriageQueueItem[];
  historyItems: TriageQueueItem[];
  selectedItemId: string | null;
  quickFilter: TriageQuickFilter;
  queueMode: 'open' | 'history';
  search: string;
  auditEvents: AuditEvent[];
  leases: SoftLease[];
  onSelectItem: (item: TriageQueueItem) => void;
  onChangeQuickFilter: (next: TriageQuickFilter) => void;
  onChangeQueueMode: (next: 'open' | 'history') => void;
  onChangeSearch: (next: string) => void;
  onJumpToSection: (section: SectionActivityEntry) => void;
  onOpenDiscussionThread: (threadId: string) => void;
}

const BUCKET_META: Record<TriageBucket, { label: string; tone: string }> = {
  needs_attention: { label: 'Needs Attention', tone: 'text-red-700' },
  awaiting_human: { label: 'Awaiting Human', tone: 'text-amber-800' },
  ready: { label: 'Ready to Review', tone: 'text-emerald-800' },
  staged_and_tc: { label: 'Staged, Notes & Track Changes', tone: 'text-slate-600' },
  history: { label: 'Closed & History', tone: 'text-gray-500' },
};

function formatRelativeTime(iso: string): string {
  const diffMs = Date.now() - Date.parse(iso);
  if (!Number.isFinite(diffMs) || diffMs < 60_000) return 'just now';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function heatBarClass(heat: SectionActivityEntry['heat']): string {
  if (heat === 'critical') return 'bg-red-500';
  if (heat === 'attention') return 'bg-amber-500';
  if (heat === 'active') return 'bg-indigo-500';
  return 'bg-gray-200';
}

export const OrchestrationNavPane: React.FC<OrchestrationNavPaneProps> = ({
  project,
  currentPrincipalId,
  currentUserRole,
  width,
  principalsById,
  agents,
  proposals,
  sections,
  activeItems,
  historyItems,
  selectedItemId,
  quickFilter,
  queueMode,
  search,
  auditEvents,
  leases,
  onSelectItem,
  onChangeQuickFilter,
  onChangeQueueMode,
  onChangeSearch,
  onJumpToSection,
  onOpenDiscussionThread,
}) => {
  const queryClient = useQueryClient();
  const { isOwner, canEdit, canComment, canManagePolicy, canManageAgents } =
    getRoleCapabilities(currentUserRole);
  const navTab = useWorkspaceStore((s) => s.orchestrationNavTab);
  const setNavTab = useWorkspaceStore((s) => s.setOrchestrationNavTab);
  const sectionFilter = useWorkspaceStore((s) => s.orchestrationSectionFilter);
  const setSectionFilter = useWorkspaceStore((s) => s.setOrchestrationSectionFilter);
  const agentFilter = useWorkspaceStore((s) => s.orchestrationAgentFilter);
  const setAgentFilter = useWorkspaceStore((s) => s.setOrchestrationAgentFilter);
  const daemonTerminalEnabled = useWorkspaceStore((s) => s.daemon.terminalEnabled);
  const setTerminalDrawerOpen = useWorkspaceStore((s) => s.setTerminalDrawerOpen);

  const updatePolicy = useUpdateProjectPolicy(project.id);
  const updateAgent = useUpdateAgent(project.id);
  const createDiscussion = useCreateDiscussion(project.id);

  const [sectionsFilterExpanded, setSectionsFilterExpanded] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [promptTargetSectionId, setPromptTargetSectionId] = useState<string>('');
  const [promptInstruction, setPromptInstruction] = useState('');
  const [promptAgentHandle, setPromptAgentHandle] = useState<string>('');
  const [dispatchBusy, setDispatchBusy] = useState(false);
  const [dispatchNotice, setDispatchNotice] = useState<string | null>(null);

  const activeAgents = useMemo(
    () => agents.filter((a) => a.status !== 'revoked'),
    [agents],
  );
  // Zero-Agent Parity: automatically fall back to 'queue' if Fleet tab has 0 agents
  const effectiveNavTab: OrchestrationNavTab =
    navTab === 'fleet' && activeAgents.length === 0 ? 'queue' : navTab;

  const topLevelSections = useMemo(
    () => sections.filter((s) => s.isSynthetic || s.level <= 2),
    [sections],
  );

  const selectedSectionObj = useMemo(
    () => sections.find((s) => s.sectionId === sectionFilter) ?? null,
    [sections, sectionFilter],
  );
  const selectedAgentObj = agentFilter ? principalsById.get(agentFilter) ?? null : null;

  const visibleItems = queueMode === 'open' ? activeItems : historyItems;

  const groupedOpenItems = useMemo(() => {
    const order: TriageBucket[] = [
      'needs_attention',
      'awaiting_human',
      'ready',
      'staged_and_tc',
    ];
    return order
      .map((bucket) => ({
        bucket,
        items: activeItems.filter((item) => item.bucket === bucket),
      }))
      .filter((group) => group.items.length > 0);
  }, [activeItems]);

  const lastAuditByPrincipal = useMemo(() => {
    const map = new Map<string, AuditEvent>();
    for (const ev of auditEvents) {
      if (!map.has(ev.actor_principal_id)) {
        map.set(ev.actor_principal_id, ev);
      }
    }
    return map;
  }, [auditEvents]);

  const openProposalCountByAgent = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of proposals) {
      if (p.status !== 'open' && p.status !== 'draft') continue;
      map.set(p.author_principal_id, (map.get(p.author_principal_id) ?? 0) + 1);
    }
    return map;
  }, [proposals]);

  const prefetchItem = (item: TriageQueueItem) => {
    if (item.kind === 'proposal') {
      void queryClient.prefetchQuery({
        queryKey: queryKeys.proposal(project.id, item.proposal.id),
        queryFn: () => apiClient.getProposal(project.id, item.proposal.id),
        staleTime: 30_000,
      });
      if (item.linkedDiscussion) {
        const tid = item.linkedDiscussion.id;
        void queryClient.prefetchQuery({
          queryKey: queryKeys.discussionMessages(project.id, tid),
          queryFn: () => apiClient.listDiscussionMessages(project.id, tid),
          staleTime: 30_000,
        });
      }
    } else if (item.kind === 'discussion') {
      const tid = item.discussion.id;
      void queryClient.prefetchQuery({
        queryKey: queryKeys.discussionMessages(project.id, tid),
        queryFn: () => apiClient.listDiscussionMessages(project.id, tid),
        staleTime: 30_000,
      });
    } else if (item.kind === 'clash_group') {
      const ids = item.clashGroup.proposal_ids;
      void queryClient.prefetchQuery({
        queryKey: queryKeys.compareProposals(project.id, ids),
        queryFn: () => apiClient.compareProposals(project.id, ids),
        staleTime: 20_000,
      });
    }
  };

  const copyText = async (id: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleDispatchDiscussionDirective = async () => {
    if (!canComment || !promptInstruction.trim()) return;
    setDispatchBusy(true);
    setDispatchNotice(null);
    try {
      const sec = sections.find((s) => s.sectionId === promptTargetSectionId) ?? null;
      const handle = promptAgentHandle || activeAgents[0]?.handle || '';
      const mentionPrefix = handle ? `@${handle} ` : '';
      const created = await createDiscussion.mutateAsync({
        title: sec
          ? `Directive for ${sec.title}`
          : `Agent directive: ${promptInstruction.trim().slice(0, 60)}`,
        scope_type: sec && !sec.isSynthetic ? 'section' : 'project',
        scope_ref: sec && !sec.isSynthetic ? sec.sectionId : null,
        stage: 'open_qa',
        topics: ['orchestration'],
        initial_message: {
          message_type: 'question',
          body_md: `${mentionPrefix}${promptInstruction.trim()}${
            sec?.path ? `\n\nTarget: \`${sec.path}\` (L${sec.startLine}–L${sec.endLine})` : ''
          }`,
          mentions: handle ? [handle] : [],
        },
      });
      setPromptInstruction('');
      setDispatchNotice('Posted directive to Discussions (live via SSE & .colatex/discussions.md).');
      onOpenDiscussionThread(created.id);
    } catch (err) {
      setDispatchNotice(err instanceof Error ? err.message : 'Failed to post directive');
    } finally {
      setDispatchBusy(false);
    }
  };

  const renderQueueRow = (item: TriageQueueItem) => {
    const selected = selectedItemId === item.id;
    const unreadMentionCount =
      item.kind === 'discussion'
        ? (item.discussion.unread_mention_count ?? 0)
        : item.kind === 'proposal'
          ? (item.linkedDiscussion?.unread_mention_count ?? 0)
          : 0;

    let icon: React.ReactNode;
    let badges: React.ReactNode = null;
    if (item.kind === 'clash_group') {
      icon = <Zap className="w-3.5 h-3.5 text-red-600 shrink-0" />;
      badges = (
        <span className="px-1.5 py-0.2 rounded bg-red-50 border border-red-200 text-red-700 text-[9.5px] font-semibold">
          {item.proposals.length}P Clash
        </span>
      );
    } else if (item.kind === 'diagnostic_group') {
      icon = <AlertCircle className="w-3.5 h-3.5 text-red-600 shrink-0" />;
      badges = (
        <span className="px-1.5 py-0.2 rounded bg-red-50 border border-red-200 text-red-700 text-[9.5px] font-semibold">
          Compile Error
        </span>
      );
    } else if (item.kind === 'discussion') {
      icon = (
        <MessageSquare
          className={`w-3.5 h-3.5 shrink-0 ${
            item.needsHumanDecision || unreadMentionCount > 0 ? 'text-amber-600' : 'text-indigo-600'
          }`}
        />
      );
      badges =
        item.needsHumanDecision || unreadMentionCount > 0 ? (
          <div className="flex flex-wrap items-center gap-1 mt-1">
            {unreadMentionCount > 0 && (
              <span
                className="px-1.5 py-0.25 rounded-full bg-amber-100 border border-amber-300 text-amber-900 text-[9.5px] font-semibold leading-none"
                title={`${unreadMentionCount} unread @mention${unreadMentionCount === 1 ? '' : 's'} for you`}
              >
                {formatUnreadMentionBadge(unreadMentionCount)}
              </span>
            )}
            {item.needsHumanDecision && (
              <span className="px-1.5 py-0.2 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[9.5px] font-semibold">
                Decision
              </span>
            )}
          </div>
        ) : null;
    } else if (item.kind === 'track_change_group') {
      icon = <FileDiff className="w-3.5 h-3.5 text-emerald-600 shrink-0" />;
    } else {
      const p = item.proposal;
      const author = principalsById.get(p.author_principal_id);
      const isConflicted = p.mergeability === 'conflicted';
      const isStaged = p.visibility === 'owner_staged';
      const novelCount = p.verification_badges.novel_claim_flags?.length ?? 0;
      const blockingCount = p.blocking_warning_count ?? 0;

      icon = isConflicted ? (
        <Zap className="w-3.5 h-3.5 text-red-600 shrink-0" />
      ) : isStaged ? (
        <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
      ) : (
        <GitPullRequest className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
      );

      badges = (
        <div className="flex flex-wrap items-center gap-1 mt-1">
          {author && (
            <span className="inline-flex items-center gap-1 text-[10px] text-gray-500 truncate max-w-[125px]">
              <PrincipalAvatar
                kind={author.kind}
                displayName={author.display_name}
                color={author.avatar_color}
                avatarUrl={getPrincipalAvatarUrl(author)}
                harnessHint={author.harness_hint}
                size="xs"
              />
              <span className="truncate">{author.display_name}</span>
            </span>
          )}
          {p.revision_number > 1 && (
            <span className="font-mono text-[9.5px] px-1 rounded bg-gray-100 text-gray-600">
              v{p.revision_number}
            </span>
          )}
          {isConflicted && (
            <span className="px-1 rounded bg-red-50 border border-red-200 text-red-700 text-[9.5px] font-semibold">
              Clash
            </span>
          )}
          {blockingCount > 0 && (
            <span className="px-1 rounded bg-red-50 border border-red-200 text-red-700 text-[9.5px] font-semibold">
              {blockingCount} warn
            </span>
          )}
          {p.mergeability === 'auto_rebased' && (
            <span className="inline-flex items-center gap-0.5 px-1 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[9.5px] font-medium">
              <GitMerge className="w-2.5 h-2.5" />
              Rebased
            </span>
          )}
          {novelCount > 0 && (
            <span className="inline-flex items-center gap-0.5 px-1 rounded bg-amber-50 border border-amber-200 text-amber-800 text-[9.5px] font-medium">
              <AlertTriangle className="w-2.5 h-2.5" />
              {novelCount} claim{novelCount === 1 ? '' : 's'}
            </span>
          )}
          {p.verification_badges.compile_status === 'fail' && (
            <span className="px-1 rounded bg-red-50 border border-red-200 text-red-700 text-[9.5px] font-semibold">
              Compile fail
            </span>
          )}
          {typeof p.verification_badges.page_delta === 'number' &&
            Math.abs(p.verification_badges.page_delta) >= 0.05 && (
              <span className="font-mono text-[9.5px] px-1 rounded bg-slate-100 text-slate-700">
                {p.verification_badges.page_delta >= 0 ? '+' : ''}
                {p.verification_badges.page_delta.toFixed(1)}p
              </span>
            )}
          {item.linkedDiscussion && unreadMentionCount > 0 ? (
            <span
              className="inline-flex items-center gap-0.5 px-1.5 py-0.25 rounded-full bg-amber-100 border border-amber-300 text-amber-900 text-[9.5px] font-semibold leading-none"
              title={`${unreadMentionCount} unread @mention${unreadMentionCount === 1 ? '' : 's'} in linked discussion: ${item.linkedDiscussion.title}`}
            >
              {formatUnreadMentionBadge(unreadMentionCount)}
            </span>
          ) : item.linkedDiscussion ? (
            <span
              className="inline-flex items-center text-[9.5px] text-indigo-700"
              title={`Linked discussion: ${item.linkedDiscussion.title}`}
            >
              <MessageSquare className="w-2.5 h-2.5" />
            </span>
          ) : null}
        </div>
      );
    }

    return (
      <button
        key={item.id}
        type="button"
        onPointerEnter={() => prefetchItem(item)}
        onFocus={() => prefetchItem(item)}
        onClick={() => onSelectItem(item)}
        className={`w-full text-left px-2.5 py-2 rounded-lg border transition-colors ${
          selected
            ? 'bg-indigo-50/90 border-indigo-300 ring-1 ring-indigo-200'
            : unreadMentionCount > 0
              ? 'bg-amber-50/50 border-amber-300 hover:border-amber-400 hover:bg-amber-50/80'
              : 'bg-white border-gray-200/80 hover:border-indigo-200 hover:bg-gray-50/70'
        }`}
      >
        <div className="flex items-start gap-2">
          <div className="mt-0.5">{icon}</div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-[11.5px] font-semibold text-gray-900 truncate">
                {item.title}
              </span>
              <span className="text-[9.5px] text-gray-400 shrink-0 tabular-nums">
                {formatRelativeTime(item.updatedAt)}
              </span>
            </div>
            {item.kind !== 'proposal' && (
              <p className="text-[10.5px] text-gray-500 truncate mt-0.5">{item.subtitle}</p>
            )}
            {badges}
          </div>
        </div>
      </button>
    );
  };

  return (
    <aside
      style={{
        width: `${width}px`,
        backgroundColor: 'var(--cx-bg)',
        borderColor: 'var(--cx-border)',
      }}
      className="border-r flex flex-col h-full shrink-0 overflow-hidden select-none"
      aria-label="Orchestration Navigator"
    >
      {/* Top Navigator Tabs: Queue | Sections | Fleet (hidden when 0 agents) */}
      <div
        style={{
          backgroundColor: 'var(--cx-surface)',
          borderColor: 'var(--cx-border)',
        }}
        className="h-9 px-2 border-b flex items-center gap-1 shrink-0"
      >
        <button
          type="button"
          onClick={() => setNavTab('queue')}
          className={`flex-1 py-1 px-2 rounded-md text-[11px] font-medium transition-colors ${
            effectiveNavTab === 'queue'
              ? 'bg-indigo-50 text-indigo-800 border border-indigo-200'
              : 'text-gray-600 hover:bg-gray-100'
          }`}
        >
          Queue ({activeItems.length})
        </button>
        <button
          type="button"
          onClick={() => setNavTab('sections')}
          className={`flex-1 py-1 px-2 rounded-md text-[11px] font-medium transition-colors ${
            effectiveNavTab === 'sections'
              ? 'bg-indigo-50 text-indigo-800 border border-indigo-200'
              : 'text-gray-600 hover:bg-gray-100'
          }`}
        >
          Sections
        </button>
        {activeAgents.length > 0 && (
          <button
            type="button"
            onClick={() => setNavTab('fleet')}
            className={`flex-1 py-1 px-2 rounded-md text-[11px] font-medium transition-colors ${
              effectiveNavTab === 'fleet'
                ? 'bg-indigo-50 text-indigo-800 border border-indigo-200'
                : 'text-gray-600 hover:bg-gray-100'
            }`}
          >
            Fleet ({activeAgents.length})
          </button>
        )}
      </div>

      {/* TAB 1: QUEUE (with compact collapsible "Sections" outline filter) */}
      {effectiveNavTab === 'queue' && (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
          {/* Collapsible Sections Outline Filter (clear jargon-free label) */}
          {topLevelSections.length > 0 && (
            <div className="border-b border-gray-200 bg-white shrink-0">
              <div className="px-2.5 py-1.5 flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => setSectionsFilterExpanded((v) => !v)}
                  className="inline-flex items-center gap-1 text-[10.5px] font-semibold uppercase tracking-wide text-gray-500 hover:text-gray-800"
                >
                  {sectionsFilterExpanded ? (
                    <ChevronDown className="w-3 h-3" />
                  ) : (
                    <ChevronRight className="w-3 h-3" />
                  )}
                  <ListTree className="w-3 h-3" />
                  <span>Sections</span>
                </button>
                {sectionFilter && (
                  <button
                    type="button"
                    onClick={() => setSectionFilter(null)}
                    className="text-[10px] text-indigo-600 hover:underline"
                  >
                    Clear
                  </button>
                )}
              </div>

              {sectionsFilterExpanded && (
                <div className="max-h-36 overflow-y-auto px-1.5 pb-1.5 space-y-0.5">
                  {topLevelSections.map((sec) => {
                    const active = sectionFilter === sec.sectionId;
                    return (
                      <button
                        key={sec.sectionId}
                        type="button"
                        onClick={() => setSectionFilter(active ? null : sec.sectionId)}
                        className={`w-full flex items-center justify-between gap-1.5 px-2 py-1 rounded text-[11px] transition-colors ${
                          active
                            ? 'bg-indigo-50 text-indigo-900 font-medium'
                            : 'text-gray-700 hover:bg-gray-100'
                        }`}
                        title={
                          sec.path
                            ? `${sec.title} (${sec.path}:${sec.startLine}–${sec.endLine})`
                            : sec.title
                        }
                      >
                        <span className="inline-flex items-center gap-1.5 min-w-0">
                          <span
                            className={`w-1 h-3.5 rounded-full shrink-0 ${heatBarClass(sec.heat)}`}
                          />
                          <span className="truncate">{sec.title}</span>
                        </span>
                        <span className="inline-flex items-center gap-1 shrink-0 text-[9.5px] font-mono">
                          {sec.clashCount > 0 && (
                            <span className="text-red-600 font-semibold">⚡{sec.clashCount}</span>
                          )}
                          {sec.errorCount > 0 && (
                            <span className="text-red-600 font-semibold">!{sec.errorCount}</span>
                          )}
                          {sec.openProposals > 0 && (
                            <span className="text-indigo-700">{sec.openProposals}P</span>
                          )}
                          {sec.discussionCount > 0 && (
                            <span className="text-amber-700">💬{sec.discussionCount}</span>
                          )}
                          {sec.activeHumans.length > 0 && (
                            <span
                              className="w-2 h-2 rounded-full bg-emerald-500 inline-block"
                              title={sec.activeHumans
                                .map((u) => `${u.displayName} editing L${u.cursorLine ?? 1}`)
                                .join(', ')}
                            />
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Search + Open/Closed Mode + Active Filter Chips */}
          <div className="p-2 border-b border-gray-200 bg-white space-y-1.5 shrink-0">
            <div className="flex items-center gap-1.5">
              <div className="relative flex-1 min-w-0">
                <Search className="w-3 h-3 text-gray-400 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => onChangeSearch(e.target.value)}
                  placeholder="Filter queue..."
                  className="w-full pl-6 pr-6 py-1 rounded-md border border-gray-200 bg-gray-50 text-[11px] focus:outline-none focus:ring-1 focus:ring-indigo-500"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => onChangeSearch('')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600"
                    aria-label="Clear search"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
              <div className="inline-flex rounded-md bg-gray-100 p-0.5 text-[10px] shrink-0">
                <button
                  type="button"
                  onClick={() => onChangeQueueMode('open')}
                  className={`px-1.5 py-0.5 rounded font-medium ${
                    queueMode === 'open'
                      ? 'bg-white text-gray-900 shadow-2xs'
                      : 'text-gray-500 hover:text-gray-800'
                  }`}
                >
                  Open
                </button>
                <button
                  type="button"
                  onClick={() => onChangeQueueMode('history')}
                  className={`px-1.5 py-0.5 rounded font-medium ${
                    queueMode === 'history'
                      ? 'bg-white text-gray-900 shadow-2xs'
                      : 'text-gray-500 hover:text-gray-800'
                  }`}
                >
                  Closed
                </button>
              </div>
            </div>

            {(selectedSectionObj || selectedAgentObj || quickFilter !== 'all') && (
              <div className="flex flex-wrap items-center gap-1">
                {quickFilter !== 'all' && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-indigo-50 border border-indigo-200 text-[10px] font-medium text-indigo-800">
                    Filter: {quickFilter}
                    <button type="button" onClick={() => onChangeQuickFilter('all')}>
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </span>
                )}
                {selectedSectionObj && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-indigo-50 border border-indigo-200 text-[10px] font-medium text-indigo-800 max-w-full">
                    <span className="truncate">Section: {selectedSectionObj.title}</span>
                    <button type="button" onClick={() => setSectionFilter(null)}>
                      <X className="w-2.5 h-2.5 shrink-0" />
                    </button>
                  </span>
                )}
                {selectedAgentObj && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-indigo-50 border border-indigo-200 text-[10px] font-medium text-indigo-800 max-w-full">
                    <span className="truncate">Author: {selectedAgentObj.display_name}</span>
                    <button type="button" onClick={() => setAgentFilter(null)}>
                      <X className="w-2.5 h-2.5 shrink-0" />
                    </button>
                  </span>
                )}
              </div>
            )}
          </div>

          {/* Priority Triage Queue List */}
          <div className="flex-1 overflow-y-auto p-2 space-y-3">
            {visibleItems.length === 0 ? (
              <div className="text-center py-8 px-3 text-xs text-gray-500 space-y-1.5">
                <p className="font-medium text-gray-700">
                  {queueMode === 'open' ? 'Queue is clear' : 'No closed items matching filter'}
                </p>
                <p className="text-[11px] text-gray-400">
                  {sectionFilter || agentFilter || quickFilter !== 'all' || search
                    ? 'Try clearing active filters to see all items.'
                    : 'Incoming proposals, clashes, and discussions appear here automatically.'}
                </p>
              </div>
            ) : queueMode === 'open' ? (
              groupedOpenItems.map((group) => (
                <div key={group.bucket} className="space-y-1.5">
                  <div
                    className={`px-1 text-[10px] font-semibold uppercase tracking-wider flex items-center justify-between ${BUCKET_META[group.bucket].tone}`}
                  >
                    <span>{BUCKET_META[group.bucket].label}</span>
                    <span>{group.items.length}</span>
                  </div>
                  <div className="space-y-1">{group.items.map(renderQueueRow)}</div>
                </div>
              ))
            ) : (
              <div className="space-y-1">{historyItems.map(renderQueueRow)}</div>
            )}
          </div>
        </div>
      )}

      {/* TAB 2: EXPANDED SECTIONS OUTLINE */}
      {effectiveNavTab === 'sections' && (
        <div className="flex-1 overflow-y-auto p-2 space-y-2">
          {sections.length === 0 ? (
            <div className="text-center py-10 text-xs text-gray-500">
              No LaTeX sections detected yet.
            </div>
          ) : (
            sections.map((sec) => {
              const active = sectionFilter === sec.sectionId;
              const indent = sec.isSynthetic ? 0 : Math.max(0, Math.min(2, sec.level - 2)) * 10;
              return (
                <div
                  key={sec.sectionId}
                  style={{ marginLeft: `${indent}px` }}
                  className={`rounded-lg border p-2.5 bg-white space-y-1.5 transition-colors ${
                    active ? 'border-indigo-400 ring-1 ring-indigo-100' : 'border-gray-200'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-1.5 min-w-0">
                      <span
                        className={`w-1 h-4 rounded-full mt-0.5 shrink-0 ${heatBarClass(sec.heat)}`}
                      />
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-gray-900 truncate">
                          {sec.title}
                        </div>
                        <div className="text-[10px] text-gray-400 font-mono truncate">
                          {sec.path
                            ? `${sec.path}:L${sec.startLine}–${sec.endLine}`
                            : 'BibTeX, figures, preamble'}
                          {sec.wordCount > 0 ? ` · ${sec.wordCount.toLocaleString()}w` : ''}
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Quiet activity metrics */}
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                    {sec.clashCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded bg-red-50 border border-red-200 text-red-700 font-semibold">
                        ⚡ {sec.clashCount} clash{sec.clashCount === 1 ? '' : 'es'}
                      </span>
                    )}
                    {sec.errorCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded bg-red-50 border border-red-200 text-red-700 font-semibold">
                        {sec.errorCount} error{sec.errorCount === 1 ? '' : 's'}
                      </span>
                    )}
                    {sec.openProposals > 0 && (
                      <span className="px-1.5 py-0.5 rounded bg-indigo-50 border border-indigo-200 text-indigo-800 font-medium">
                        {sec.openProposals} proposal{sec.openProposals === 1 ? '' : 's'}
                      </span>
                    )}
                    {sec.discussionCount > 0 && (
                      <span className="px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 font-medium">
                        {sec.discussionCount} discussion{sec.discussionCount === 1 ? '' : 's'}
                      </span>
                    )}
                    {sec.activeHumans.map((u) => (
                      <span
                        key={u.principalId}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-800"
                        title={`${u.displayName} editing line ${u.cursorLine ?? 1}`}
                      >
                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                        {u.displayName}
                      </span>
                    ))}
                    {sec.activeLeases.map((lease) => {
                      const holder = principalsById.get(lease.principal_id);
                      return (
                        <span
                          key={lease.lease_id}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-violet-50 border border-violet-200 text-violet-800"
                          title={`Advisory lease: ${lease.intent}`}
                        >
                          <Clock className="w-2.5 h-2.5" />
                          {holder?.display_name ?? lease.principal_id}: {lease.intent}
                        </span>
                      );
                    })}
                  </div>

                  {/* Quick section actions */}
                  <div className="flex flex-wrap items-center gap-1 pt-1 border-t border-gray-100">
                    <button
                      type="button"
                      onClick={() => {
                        setSectionFilter(active ? null : sec.sectionId);
                        setNavTab('queue');
                      }}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-gray-200 bg-gray-50 text-[10px] font-medium text-gray-700 hover:bg-indigo-50 hover:text-indigo-800"
                    >
                      <Filter className="w-2.5 h-2.5" />
                      {active ? 'Clear Filter' : 'Filter Queue'}
                    </button>
                    {sec.path && (
                      <button
                        type="button"
                        onClick={() => onJumpToSection(sec)}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-gray-200 bg-white text-[10px] font-medium text-gray-700 hover:bg-gray-50"
                      >
                        <ArrowUpRight className="w-2.5 h-2.5" />
                        Editor
                      </button>
                    )}
                    {activeAgents.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          void copyText(
                            `sec:${sec.sectionId}`,
                            buildSectionAgentPrompt({ projectId: project.id, section: sec }),
                          )
                        }
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-gray-200 bg-white text-[10px] font-medium text-gray-700 hover:bg-gray-50"
                        title="Copy MCP prompt targeting this section for Claude Code / Codex / agy"
                      >
                        {copiedId === `sec:${sec.sectionId}` ? (
                          <Check className="w-2.5 h-2.5 text-emerald-600" />
                        ) : (
                          <Copy className="w-2.5 h-2.5" />
                        )}
                        {copiedId === `sec:${sec.sectionId}` ? 'Copied' : 'Copy Prompt'}
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* TAB 3: HONEST MCP-NATIVE AGENT FLEET & GUARDRAILS */}
      {effectiveNavTab === 'fleet' && activeAgents.length > 0 && (
        <div className="flex-1 overflow-y-auto p-2 space-y-2.5">
          {/* Policy Guardrails Card */}
          <div className="rounded-xl border border-gray-200 bg-white p-2.5 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-gray-800">
                <Shield className="w-3.5 h-3.5 text-indigo-600" />
                Project Guardrails
              </span>
              {!canManagePolicy && (
                <span className="text-[10px] text-gray-400">Owner only</span>
              )}
            </div>

            <div className="space-y-1.5 text-[11px]">
              <label className="flex items-center justify-between gap-2">
                <span className="text-gray-600">Pause all agent writes</span>
                <input
                  type="checkbox"
                  disabled={!canManagePolicy || updatePolicy.isPending}
                  checked={Boolean(project.policy?.agents_paused)}
                  onChange={(e) =>
                    void updatePolicy
                      .mutateAsync({ agents_paused: e.target.checked })
                      .catch(() => {})
                  }
                  className="rounded border-gray-300 text-indigo-600"
                />
              </label>

              <label className="flex items-center justify-between gap-2">
                <span className="text-gray-600">Read-only lock</span>
                <input
                  type="checkbox"
                  disabled={!canManagePolicy || updatePolicy.isPending}
                  checked={Boolean(project.policy?.agents_read_only)}
                  onChange={(e) =>
                    void updatePolicy
                      .mutateAsync({ agents_read_only: e.target.checked })
                      .catch(() => {})
                  }
                  className="rounded border-gray-300 text-indigo-600"
                />
              </label>

              <div className="flex items-center justify-between gap-2">
                <span className="text-gray-600">Default visibility</span>
                <select
                  disabled={!canManagePolicy || updatePolicy.isPending}
                  value={project.policy?.default_proposal_visibility ?? 'team_visible'}
                  onChange={(e) =>
                    void updatePolicy
                      .mutateAsync({
                        default_proposal_visibility: e.target.value as
                          | 'team_visible'
                          | 'owner_staged',
                      })
                      .catch(() => {})
                  }
                  className="rounded border border-gray-200 bg-gray-50 px-1.5 py-0.5 text-[10.5px]"
                >
                  <option value="team_visible">Team visible</option>
                  <option value="owner_staged">Owner staged</option>
                </select>
              </div>

              <div className="flex items-center justify-between text-[10.5px] text-gray-500 pt-1 border-t border-gray-100">
                <span>
                  Quota: {project.policy?.max_open_proposals_per_agent ?? 5} open/agent
                </span>
                <span>
                  Turns: {project.policy?.max_agent_turns_without_human ?? 6} max
                </span>
              </div>
            </div>
          </div>

          {/* Per-Agent Roster Cards with Honest Audit Activity + Leases */}
          <div className="space-y-2">
            {activeAgents.map((agent) => {
              const lastAudit = lastAuditByPrincipal.get(agent.id);
              const openCount = openProposalCountByAgent.get(agent.id) ?? 0;
              const quotaMax = project.policy?.max_open_proposals_per_agent ?? 5;
              const agentLeases = leases.filter((l) => l.principal_id === agent.id);
              const isPaused = agent.status === 'paused';
              const isFiltered = agentFilter === agent.id;

              return (
                <div
                  key={agent.id}
                  className={`rounded-xl border p-2.5 bg-white space-y-2 ${
                    isFiltered ? 'border-indigo-400 ring-1 ring-indigo-100' : 'border-gray-200'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <PrincipalBadge
                      principal={agent}
                      principalsById={principalsById}
                      size="sm"
                    />
                    <span
                      className={`px-1.5 py-0.5 rounded-full text-[9.5px] font-semibold border shrink-0 ${
                        isPaused
                          ? 'bg-amber-50 text-amber-800 border-amber-200'
                          : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                      }`}
                    >
                      {isPaused ? 'Paused' : 'Active'}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1 text-[10px] text-gray-500">
                    {agent.capability && (
                      <span className="px-1.5 py-0.5 rounded bg-gray-100 text-gray-700 font-medium">
                        {agent.capability}
                      </span>
                    )}
                    {agent.harness_hint && (
                      <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 font-mono">
                        {agent.harness_hint}
                      </span>
                    )}
                    <span className="px-1.5 py-0.5 rounded bg-gray-50 border border-gray-200 font-mono">
                      {openCount}/{quotaMax} open
                    </span>
                  </div>

                  {/* Honest Last Activity from GET /audit */}
                  <div className="text-[10.5px] text-gray-500 leading-snug">
                    {lastAudit ? (
                      <span>
                        Last active{' '}
                        <strong className="font-medium text-gray-700">
                          {formatRelativeTime(lastAudit.created_at)}
                        </strong>{' '}
                        via <code className="font-mono text-[10px]">{lastAudit.adapter}</code>:{' '}
                        <span className="font-mono text-[10px]">{lastAudit.action}</span>
                      </span>
                    ) : (
                      <span>No recent MCP/CLI activity recorded yet.</span>
                    )}
                  </div>

                  {/* Active Advisory Leases from GET /leases */}
                  {agentLeases.length > 0 && (
                    <div className="space-y-1">
                      {agentLeases.map((lease) => (
                        <div
                          key={lease.lease_id}
                          className="rounded bg-violet-50 border border-violet-200 px-2 py-1 text-[10px] text-violet-900 flex items-center gap-1.5"
                        >
                          <Clock className="w-3 h-3 shrink-0" />
                          <span className="truncate">
                            Drafting <code className="font-mono">{lease.path}</code>: {lease.intent}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Agent Actions */}
                  <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-gray-100">
                    <button
                      type="button"
                      onClick={() => {
                        setAgentFilter(isFiltered ? null : agent.id);
                        setNavTab('queue');
                      }}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-gray-200 bg-gray-50 text-[10px] font-medium text-gray-700 hover:bg-indigo-50 hover:text-indigo-800"
                    >
                      <Filter className="w-2.5 h-2.5" />
                      {isFiltered ? 'Show All' : 'Filter Queue'}
                    </button>
                    {canManageAgents &&
                      (isOwner || agent.owner_user_id === currentPrincipalId) && (
                      <>
                        <button
                          type="button"
                          disabled={updateAgent.isPending}
                          onClick={() =>
                            void updateAgent
                              .mutateAsync({
                                agentId: agent.id,
                                input: { status: isPaused ? 'active' : 'paused' },
                              })
                              .catch(() => {})
                          }
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-gray-200 bg-white text-[10px] font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                        >
                          {isPaused ? (
                            <PlayCircle className="w-2.5 h-2.5 text-emerald-600" />
                          ) : (
                            <PauseCircle className="w-2.5 h-2.5 text-amber-600" />
                          )}
                          {isPaused ? 'Resume' : 'Pause'}
                        </button>
                        <button
                          type="button"
                          disabled={updateAgent.isPending}
                          onClick={() => {
                            if (
                              window.confirm(
                                `Revoke token for ${agent.display_name}? It will no longer be able to connect.`,
                              )
                            ) {
                              void updateAgent
                                .mutateAsync({
                                  agentId: agent.id,
                                  input: { status: 'revoked' },
                                })
                                .catch(() => {});
                            }
                          }}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-red-200 bg-white text-[10px] font-medium text-red-600 hover:bg-red-50 disabled:opacity-50"
                        >
                          <Trash2 className="w-2.5 h-2.5" />
                          Revoke
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Honest Targeted Dispatch Bridge (Copy Prompt / @mention Discussion / Local Terminal) */}
          <div className="rounded-xl border border-gray-200 bg-white p-2.5 space-y-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-gray-800">
              <Bot className="w-3.5 h-3.5 text-indigo-600" />
              <span>Targeted Agent Prompt</span>
            </div>
            <p className="text-[10px] text-gray-500 leading-snug">
              External MCP/CLI agents pull tasks on demand. Copy a scoped prompt for Claude Code,
              Codex, or agy, or post an <code className="font-mono">@mention</code> directive.
            </p>
            <div className="space-y-1.5">
              <select
                value={promptTargetSectionId}
                onChange={(e) => setPromptTargetSectionId(e.target.value)}
                className="w-full rounded-md border border-gray-200 bg-gray-50 px-2 py-1 text-[11px]"
              >
                <option value="">Whole manuscript (project scope)</option>
                {sections.map((s) => (
                  <option key={s.sectionId} value={s.sectionId}>
                    {s.title}
                    {s.path ? ` (${s.path})` : ''}
                  </option>
                ))}
              </select>
              <select
                value={promptAgentHandle}
                onChange={(e) => setPromptAgentHandle(e.target.value)}
                className="w-full rounded-md border border-gray-200 bg-gray-50 px-2 py-1 text-[11px]"
              >
                <option value="">Any active agent</option>
                {activeAgents.map((a) => (
                  <option key={a.id} value={a.handle}>
                    @{a.handle} ({a.display_name})
                  </option>
                ))}
              </select>
              <textarea
                rows={2}
                value={promptInstruction}
                onChange={(e) => setPromptInstruction(e.target.value)}
                placeholder="e.g., Tighten proof of Lemma 2 by 6 lines while preserving notation..."
                className="w-full rounded-md border border-gray-200 bg-gray-50 px-2 py-1.5 text-[11px] focus:outline-none focus:ring-1 focus:ring-indigo-500"
              />
              {dispatchNotice && (
                <div className="text-[10px] text-indigo-700 bg-indigo-50 border border-indigo-200 rounded px-2 py-1">
                  {dispatchNotice}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    const sec = sections.find((s) => s.sectionId === promptTargetSectionId);
                    const prompt = sec
                      ? buildSectionAgentPrompt({
                          projectId: project.id,
                          section: sec,
                          instruction: promptInstruction,
                        })
                      : `In CoLaTeX project \`${sanitizePromptField(project.id, 80)}\`, sync workspace (\`colatex workspace sync\` or MCP \`list_sections\`). Task: ${
                          promptInstruction.trim()
                            ? sanitizePromptField(promptInstruction, 600)
                            : 'Review open proposals and manuscript clarity.'
                        } Submit changes via MCP \`create_proposal\`.`;
                    void copyText('fleet-prompt', prompt);
                  }}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-gray-200 bg-white text-[10.5px] font-medium text-gray-700 hover:bg-gray-50"
                >
                  {copiedId === 'fleet-prompt' ? (
                    <Check className="w-3 h-3 text-emerald-600" />
                  ) : (
                    <Copy className="w-3 h-3" />
                  )}
                  {copiedId === 'fleet-prompt' ? 'Copied' : 'Copy Prompt'}
                </button>
                {canComment && (
                  <button
                    type="button"
                    disabled={!promptInstruction.trim() || dispatchBusy}
                    onClick={() => void handleDispatchDiscussionDirective()}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-indigo-600 text-white text-[10.5px] font-medium hover:bg-indigo-700 disabled:opacity-50"
                  >
                    <Send className="w-3 h-3" />
                    Post @Directive
                  </button>
                )}
                {daemonTerminalEnabled && (
                  <button
                    type="button"
                    onClick={() => setTerminalDrawerOpen(true)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-gray-200 bg-gray-50 text-[10.5px] font-medium text-gray-700 hover:bg-gray-100"
                    title="Open Local Agent Terminal"
                  >
                    <Terminal className="w-3 h-3" />
                    Terminal
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
};
