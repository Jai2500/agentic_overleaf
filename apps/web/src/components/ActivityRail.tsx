import React, { useEffect, useState } from 'react';
import {
  GitPullRequest,
  MessageSquare,
  MessagesSquare,
  History,
  Bot,
  X,
} from 'lucide-react';
import type {
  CommentThread,
  DiscussionThread,
  DocumentFile,
  Principal,
  Project,
  ProjectMemberRole,
  Proposal,
  Revision,
} from '@colatex/shared';
import {
  RIGHT_DRAWER_DEFAULT,
  useWorkspaceStore,
  type ActivityTab,
} from '../stores/workspaceStore';
import { getCalmnessCapabilities } from '../stores/calmness';
import type { ProjectYjsManager } from '../stores/yjsManager';
import { ResizeHandle } from './ResizeHandle';
import { ProposalsPanel } from '../features/ProposalsPanel';
import { CommentsPanel } from '../features/CommentsPanel';
import { DiscussionsPanel, isDiscussionClosed } from '../features/DiscussionsPanel';
import { countTotalUnreadDiscussionMentions } from '../features/discussionMentions';
import { HistoryPanel } from '../features/HistoryPanel';
import { AgentsPanel } from '../features/AgentsPanel';

interface ActivityRailProps {
  project: Project;
  currentPrincipal: Principal;
  currentUserRole?: ProjectMemberRole;
  principals: Principal[];
  principalsById: Map<string, Principal>;
  files: DocumentFile[];
  yjsManager: ProjectYjsManager | null;
  proposals: Proposal[];
  proposalsLoading?: boolean;
  proposalsFetching?: boolean;
  proposalsError?: string | null;
  onRefreshProposals?: () => void;
  comments: CommentThread[];
  discussions: DiscussionThread[];
  revisions: Revision[];
  activeCollaboratorCount: number;
}

export const ActivityRail: React.FC<ActivityRailProps> = React.memo(({
  project,
  currentPrincipal,
  currentUserRole,
  principals,
  principalsById,
  files,
  yjsManager,
  proposals,
  proposalsLoading = false,
  proposalsFetching = false,
  proposalsError = null,
  onRefreshProposals,
  comments,
  discussions,
  revisions,
  activeCollaboratorCount,
}) => {
  const calmnessMode = useWorkspaceStore((s) => s.calmnessMode);
  const drawerOpen = useWorkspaceStore((s) => s.drawerOpen);
  const rightDrawerWidth = useWorkspaceStore((s) => s.rightDrawerWidth);
  const setRightDrawerWidth = useWorkspaceStore((s) => s.setRightDrawerWidth);
  const activeDrawerTab = useWorkspaceStore((s) => s.activeDrawerTab);
  const toggleDrawerTab = useWorkspaceStore((s) => s.toggleDrawerTab);
  const closeDrawer = useWorkspaceStore((s) => s.closeDrawer);
  const trackedChangesCount = useWorkspaceStore((s) => s.activeFileTrackedChanges.length);

  const [visitedTabs, setVisitedTabs] = useState<ActivityTab[]>(() =>
    drawerOpen ? [activeDrawerTab] : [],
  );

  useEffect(() => {
    if (!drawerOpen) return;
    setVisitedTabs((prev) =>
      prev.includes(activeDrawerTab) ? prev : [...prev, activeDrawerTab],
    );
  }, [drawerOpen, activeDrawerTab]);

  const caps = getCalmnessCapabilities(calmnessMode);
  if (!caps.showActivityRail) {
    return null;
  }

  const hasVisited = (tab: ActivityTab): boolean =>
    visitedTabs.includes(tab) || (drawerOpen && activeDrawerTab === tab);
  const keepDrawerMounted = drawerOpen || visitedTabs.length > 0;

  const agents = principals.filter((p) => p.kind === 'agent' && p.status !== 'revoked');
  const openProposalCount = proposals.filter((p) => p.status === 'open' || p.status === 'draft').length;
  const openCommentCount = comments.filter((c) => c.status !== 'resolved').length + trackedChangesCount;
  const openDiscussionCount = discussions.filter((d) => !isDiscussionClosed(d)).length;
  const unreadDiscussionMentions = countTotalUnreadDiscussionMentions(discussions);

  const railItems: Array<{
    id: ActivityTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: number;
    badgeLabel?: string;
    badgeTone?: 'indigo' | 'amber';
    tooltip?: string;
    hidden?: boolean;
  }> = [
    { id: 'proposals', label: 'Proposals', icon: GitPullRequest, badge: openProposalCount },
    { id: 'comments', label: 'Comments', icon: MessageSquare, badge: openCommentCount },
    {
      id: 'discussions',
      label: 'Discussions',
      icon: MessagesSquare,
      badge: unreadDiscussionMentions > 0 ? unreadDiscussionMentions : openDiscussionCount,
      badgeLabel:
        unreadDiscussionMentions > 0
          ? `@${unreadDiscussionMentions > 99 ? '99+' : unreadDiscussionMentions}`
          : undefined,
      badgeTone: unreadDiscussionMentions > 0 ? 'amber' : 'indigo',
      tooltip:
        unreadDiscussionMentions > 0
          ? `Discussions · ${unreadDiscussionMentions} unread @mention${unreadDiscussionMentions === 1 ? '' : 's'}`
          : 'Discussions',
    },
    { id: 'history', label: 'History', icon: History },
    // Zero-Agent Parity: hide Agents icon on the rail when 0 agents are connected (unless explicitly opened)
    {
      id: 'agents',
      label: 'Agents',
      icon: Bot,
      badge: agents.length,
      hidden: agents.length === 0 && activeDrawerTab !== 'agents',
    },
  ];

  const activeTitle =
    railItems.find((i) => i.id === activeDrawerTab)?.label ?? 'Collaboration';

  return (
    <div className="flex h-full shrink-0">
      {/* Collapsible & Resizable Collaboration Drawer (keeps visited tabs mounted via CSS hidden) */}
      {drawerOpen && (
        <ResizeHandle
          ariaLabel="Resize collaboration drawer"
          onDragDelta={(dx) =>
            setRightDrawerWidth(useWorkspaceStore.getState().rightDrawerWidth - dx)
          }
          onReset={() => setRightDrawerWidth(RIGHT_DRAWER_DEFAULT)}
        />
      )}
      {keepDrawerMounted && (
        <aside
          style={{ width: `${rightDrawerWidth}px` }}
          aria-hidden={!drawerOpen}
          className={
            drawerOpen
              ? 'max-w-[90vw] bg-[#FBFBFC] flex flex-col h-full overflow-hidden'
              : 'hidden'
          }
        >
          <div className="h-9 px-3 bg-white border-b border-gray-200 flex items-center justify-between shrink-0">
            <span className="text-xs font-semibold text-gray-800">{activeTitle}</span>
            <button
              type="button"
              onClick={closeDrawer}
              className="p-1 rounded hover:bg-gray-100 text-gray-500"
              aria-label="Close collaboration drawer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div key={project.id} className="flex-1 min-h-0">
            {hasVisited('proposals') && (
              <div className={activeDrawerTab === 'proposals' ? 'h-full' : 'hidden'}>
                <ProposalsPanel
                  projectId={project.id}
                  currentPrincipal={currentPrincipal}
                  currentUserRole={currentUserRole}
                  principalsById={principalsById}
                  files={files}
                  yjsManager={yjsManager}
                  proposals={proposals}
                  discussions={discussions}
                  comments={comments}
                  loading={proposalsLoading}
                  fetching={proposalsFetching}
                  loadError={proposalsError}
                  onRefresh={onRefreshProposals}
                  isVisible={drawerOpen && activeDrawerTab === 'proposals'}
                />
              </div>
            )}
            {hasVisited('comments') && (
              <div className={activeDrawerTab === 'comments' ? 'h-full' : 'hidden'}>
                <CommentsPanel
                  projectId={project.id}
                  currentPrincipal={currentPrincipal}
                  currentUserRole={currentUserRole}
                  files={files}
                  yjsManager={yjsManager}
                  principalsById={principalsById}
                  comments={comments}
                  proposals={proposals}
                  discussions={discussions}
                  isVisible={drawerOpen && activeDrawerTab === 'comments'}
                />
              </div>
            )}
            {hasVisited('discussions') && (
              <div className={activeDrawerTab === 'discussions' ? 'h-full' : 'hidden'}>
                <DiscussionsPanel
                  project={project}
                  currentPrincipal={currentPrincipal}
                  currentUserRole={currentUserRole}
                  files={files}
                  principalsById={principalsById}
                  discussions={discussions}
                  proposals={proposals}
                  comments={comments}
                  isVisible={drawerOpen && activeDrawerTab === 'discussions'}
                />
              </div>
            )}
            {hasVisited('history') && (
              <div className={activeDrawerTab === 'history' ? 'h-full' : 'hidden'}>
                <HistoryPanel
                  projectId={project.id}
                  currentUserRole={currentUserRole}
                  principalsById={principalsById}
                  revisions={revisions}
                  activeCollaboratorCount={activeCollaboratorCount}
                />
              </div>
            )}
            {hasVisited('agents') && (
              <div className={activeDrawerTab === 'agents' ? 'h-full' : 'hidden'}>
                <AgentsPanel
                  project={project}
                  currentPrincipal={currentPrincipal}
                  currentUserRole={currentUserRole}
                  principals={principals}
                  principalsById={principalsById}
                />
              </div>
            )}
          </div>
        </aside>
      )}

      {/* 36px Vertical Activity Rail */}
      <nav
        aria-label="Collaboration Activity Rail"
        className="w-11 bg-white border-l border-gray-200 flex flex-col items-center py-2 gap-2 shrink-0 select-none"
      >
        {railItems
          .filter((item) => !item.hidden)
          .map((item) => {
            const Icon = item.icon;
            const active = drawerOpen && activeDrawerTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => toggleDrawerTab(item.id)}
                title={item.tooltip ?? item.label}
                className={`relative w-8 h-8 rounded-lg flex items-center justify-center transition-colors ${
                  active
                    ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200'
                    : 'text-gray-500 hover:bg-gray-100 hover:text-gray-800'
                }`}
              >
                <Icon className="w-4 h-4" />
                {item.badge !== undefined && item.badge > 0 && (
                  <span
                    className={`absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full text-[9px] font-semibold flex items-center justify-center ${
                      item.badgeTone === 'amber'
                        ? 'bg-amber-500 text-white'
                        : 'bg-indigo-600 text-white'
                    }`}
                  >
                    {item.badgeLabel ?? (item.badge > 99 ? '99+' : item.badge)}
                  </span>
                )}
              </button>
            );
          })}
      </nav>
    </div>
  );
});
