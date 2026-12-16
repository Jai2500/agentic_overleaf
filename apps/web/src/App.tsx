import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Columns2, RefreshCw } from 'lucide-react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Principal } from '@colatex/shared';
import { apiClient, extractInviteCode } from './api/client';
import {
  queryKeys,
  useClashGroups,
  useComments,
  useCreateRevision,
  useCurrentPrincipal,
  useDiscussions,
  useLatestDiagnostics,
  useProjectAudit,
  useProjectLeases,
  useProjectManifest,
  useProjectSections,
  useProposals,
  useRevisions,
} from './api/queries';
import { useProjectEventsSse } from './api/sse';
import { triggerLocalCompileFromStore, useLocalDaemonConnection } from './api/daemon';
import {
  ProjectYjsManager,
  clearTrackedIndexedDbNames,
  getTrackedIndexedDbNames,
  resolvePresenceJumpTarget,
  type AwarenessPresenceUser,
  type SyncConnectionState,
} from './stores/yjsManager';
import {
  LEFT_PANE_DEFAULT,
  ORCHESTRATION_COMPANION_DEFAULT,
  PDF_SPLIT_DEFAULT,
  useWorkspaceStore,
} from './stores/workspaceStore';
import { useResolvedTheme } from './stores/useResolvedTheme';
import { getCalmnessCapabilities, nextCalmnessMode } from './stores/calmness';
import { getRoleCapabilities } from './stores/permissions';
import { AuthOnboarding } from './components/AuthOnboarding';
import { TopWorkspaceBar } from './components/TopWorkspaceBar';
import { LeftNavPane } from './components/LeftNavPane';
import { ActivityRail } from './components/ActivityRail';
import { ConnectAgentModal } from './components/ConnectAgentModal';
import { AgentsMdModal } from './components/AgentsMdModal';
import { HelpGuideModal } from './components/HelpGuideModal';
import { ResizeHandle } from './components/ResizeHandle';
import { LocalTerminalDrawer, isTerminalToggleShortcut } from './components/LocalTerminalDrawer';
import { LatexEditor } from './editor/LatexEditor';
import { PdfViewer } from './pdf/PdfViewer';
import { ClashResolverModal } from './features/ClashResolverModal';
import { ProvenanceReportModal } from './features/HistoryPanel';
import type { ProposalDiffLens } from './features/lineDiff';
import {
  buildSectionActivityList,
  buildTriageQueue,
  filterTriageItems,
  getProposalReviewedFileKey,
  resolveSmartCompanionTab,
  type ProposalWithWarningCounts,
  type SectionActivityEntry,
  type TriageQueueItem,
  type TriageQuickFilter,
} from './features/orchestration/triageQueue';
import { useOrchestrationShortcuts } from './features/orchestration/useOrchestrationShortcuts';
import { OrchestrationCommandStrip } from './features/orchestration/OrchestrationCommandStrip';
import { OrchestrationNavPane } from './features/orchestration/OrchestrationNavPane';
import { OrchestrationReviewCanvas } from './features/orchestration/OrchestrationReviewCanvas';
import { OrchestrationDiscussionCompanion } from './features/orchestration/OrchestrationDiscussionCompanion';
import {
  OrchestrationCompanionHeader,
  OrchestrationShortcutsModal,
} from './features/orchestration/OrchestrationOverlays';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15_000,
      refetchOnWindowFocus: false,
    },
  },
});

function stripProjectInviteParams(): void {
  if (typeof window === 'undefined') return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has('project') && !url.searchParams.has('invite')) return;
  url.searchParams.delete('project');
  url.searchParams.delete('invite');
  const nextUrl = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState({}, '', nextUrl || '/');
}

const ProjectWorkspace: React.FC<{
  projectId: string;
  currentPrincipal: Principal;
  onBackToProjects: () => void;
  onSelectProject: (projectId: string) => void;
  onSignOut: () => void | Promise<void>;
}> = ({ projectId, currentPrincipal, onBackToProjects, onSelectProject, onSignOut }) => {
  const leftPaneOpen = useWorkspaceStore((s) => s.leftPaneOpen);
  const leftPaneWidth = useWorkspaceStore((s) => s.leftPaneWidth);
  const setLeftPaneWidth = useWorkspaceStore((s) => s.setLeftPaneWidth);
  const viewMode = useWorkspaceStore((s) => s.viewMode);
  const setViewMode = useWorkspaceStore((s) => s.setViewMode);
  const pdfSplitPercent = useWorkspaceStore((s) => s.pdfSplitPercent);
  const setPdfSplitPercent = useWorkspaceStore((s) => s.setPdfSplitPercent);
  const activeFileId = useWorkspaceStore((s) => s.activeFileId);
  const mainRef = useRef<HTMLElement | null>(null);
  const openFile = useWorkspaceStore((s) => s.openFile);
  const jumpToEditorLine = useWorkspaceStore((s) => s.jumpToEditorLine);
  const cursorLine = useWorkspaceStore((s) => s.cursorLine);
  const cursorCol = useWorkspaceStore((s) => s.cursorCol);
  const calmnessMode = useWorkspaceStore((s) => s.calmnessMode);
  const setCalmnessMode = useWorkspaceStore((s) => s.setCalmnessMode);
  const connectAgentModalOpen = useWorkspaceStore((s) => s.connectAgentModalOpen);
  const setConnectAgentModalOpen = useWorkspaceStore((s) => s.setConnectAgentModalOpen);
  const clashResolverProposalId = useWorkspaceStore((s) => s.clashResolverProposalId);
  const setClashResolverProposalId = useWorkspaceStore((s) => s.setClashResolverProposalId);
  const provenanceModalOpen = useWorkspaceStore((s) => s.provenanceModalOpen);
  const setProvenanceModalOpen = useWorkspaceStore((s) => s.setProvenanceModalOpen);
  const [agentsMdModalOpen, setAgentsMdModalOpen] = useState(false);
  const [helpGuideOpen, setHelpGuideOpen] = useState(false);
  const [orchestrationShortcutsOpen, setOrchestrationShortcutsOpen] = useState(false);
  const [orchestrationQuickFilter, setOrchestrationQuickFilter] =
    useState<TriageQuickFilter>('all');
  const [orchestrationQueueMode, setOrchestrationQueueMode] = useState<'open' | 'history'>('open');
  const [orchestrationSearch, setOrchestrationSearch] = useState('');
  const [orchestrationFileIdx, setOrchestrationFileIdx] = useState(0);
  const [orchestrationLensOverride, setOrchestrationLensOverride] =
    useState<ProposalDiffLens | null>(null);
  const [focusDiscussionNonce, setFocusDiscussionNonce] = useState(0);
  const [acceptTriggerNonce, setAcceptTriggerNonce] = useState(0);
  const [rejectTriggerNonce, setRejectTriggerNonce] = useState(0);

  const selectedOrchestrationItemId = useWorkspaceStore((s) => s.selectedOrchestrationItemId);
  const setSelectedOrchestrationItemId = useWorkspaceStore(
    (s) => s.setSelectedOrchestrationItemId,
  );
  const setOrchestrationNavTab = useWorkspaceStore((s) => s.setOrchestrationNavTab);
  const orchestrationCompanionTab = useWorkspaceStore((s) => s.orchestrationCompanionTab);
  const orchestrationCompanionTabPinned = useWorkspaceStore(
    (s) => s.orchestrationCompanionTabPinned,
  );
  const setOrchestrationCompanionTab = useWorkspaceStore((s) => s.setOrchestrationCompanionTab);
  const orchestrationCompanionOpen = useWorkspaceStore((s) => s.orchestrationCompanionOpen);
  const setOrchestrationCompanionOpen = useWorkspaceStore((s) => s.setOrchestrationCompanionOpen);
  const orchestrationCompanionWidth = useWorkspaceStore((s) => s.orchestrationCompanionWidth);
  const setOrchestrationCompanionWidth = useWorkspaceStore((s) => s.setOrchestrationCompanionWidth);
  const orchestrationSectionFilter = useWorkspaceStore((s) => s.orchestrationSectionFilter);
  const orchestrationAgentFilter = useWorkspaceStore((s) => s.orchestrationAgentFilter);
  const orchestrationDiffLayout = useWorkspaceStore((s) => s.orchestrationDiffLayout);
  const setOrchestrationDiffLayout = useWorkspaceStore((s) => s.setOrchestrationDiffLayout);
  const toggleReviewedProposalFile = useWorkspaceStore((s) => s.toggleReviewedProposalFile);
  const setInspectedProposalId = useWorkspaceStore((s) => s.setInspectedProposalId);
  const activeFileTrackedChanges = useWorkspaceStore((s) => s.activeFileTrackedChanges);
  const terminalDock = useWorkspaceStore((s) => s.terminalDock);
  const daemon = useWorkspaceStore((s) => s.daemon);

  const calmnessCaps = getCalmnessCapabilities(calmnessMode);
  const isOrchestration = calmnessCaps.workspaceLayout === 'workbench';

  // Domain 2: Collaboration & VCS Queries + SSE
  const manifestQuery = useProjectManifest(projectId);
  const proposalsQuery = useProposals(projectId);
  const commentsQuery = useComments(projectId);
  const discussionsQuery = useDiscussions(projectId);
  const revisionsQuery = useRevisions(projectId);
  const diagnosticsQuery = useLatestDiagnostics(projectId);
  // Orchestration-only queries (0 extra network calls in Focus or Co-Writing!)
  const clashGroupsQuery = useClashGroups(projectId, isOrchestration);
  const sectionsQuery = useProjectSections(projectId, isOrchestration);
  const auditQuery = useProjectAudit(projectId, isOrchestration);
  const leasesQuery = useProjectLeases(projectId, isOrchestration);
  const createRevision = useCreateRevision(projectId);

  useProjectEventsSse(projectId, currentPrincipal.id);
  useLocalDaemonConnection(projectId);

  // Domain 1: Multiplexed Yjs CRDT Manager
  const [yjsManager, setYjsManager] = useState<ProjectYjsManager | null>(null);
  const [syncState, setSyncState] = useState<SyncConnectionState>('connecting');
  const [presenceUsers, setPresenceUsers] = useState<AwarenessPresenceUser[]>([]);
  const [activeText, setActiveText] = useState('');
  const [fallbackInvite, setFallbackInvite] = useState('');
  const [fallbackJoinError, setFallbackJoinError] = useState<string | null>(null);
  const [fallbackJoining, setFallbackJoining] = useState(false);

  useEffect(() => {
    const manager = new ProjectYjsManager(projectId, currentPrincipal);
    setYjsManager(manager);
    const unsubConn = manager.subscribeConnection(setSyncState);
    const unsubPres = manager.subscribePresence(setPresenceUsers);
    return () => {
      unsubConn();
      unsubPres();
      manager.destroy();
      setYjsManager(null);
    };
  }, [projectId, currentPrincipal]);

  // Keyboard shortcuts: Ctrl+` terminal toggle, Ctrl/Cmd+S recompile on save, Calmness Mode cycle & Focus toggle
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (isTerminalToggleShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        const store = useWorkspaceStore.getState();
        store.setTerminalDrawerOpen(!store.terminalDrawerOpen);
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
        void triggerLocalCompileFromStore();
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        setCalmnessMode(nextCalmnessMode(useWorkspaceStore.getState().calmnessMode));
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        const current = useWorkspaceStore.getState().calmnessMode;
        setCalmnessMode(current === 'focus' ? 'co_writing' : 'focus');
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [setCalmnessMode]);

  const manifest = manifestQuery.data;
  const files = manifest?.files ?? [];
  const activeFile = useMemo(
    () => files.find((f) => f.id === activeFileId) ?? null,
    [files, activeFileId],
  );
  const activeFilePath = activeFile?.path ?? null;

  // Sync active file awareness immediately when switching files
  useEffect(() => {
    if (!yjsManager) return;
    const { cursorLine: line, cursorCol: col } = useWorkspaceStore.getState();
    yjsManager.updateLocalAwareness({
      activeFileId: activeFileId ?? null,
      activeFilePath,
      cursorLine: activeFileId ? line : null,
      cursorCol: activeFileId ? col : null,
    });
  }, [yjsManager, activeFileId, activeFilePath]);

  // Lightly debounce cursor position awareness updates while moving/typing
  useEffect(() => {
    if (!yjsManager || !activeFileId) return;
    const timer = window.setTimeout(() => {
      yjsManager.updateLocalAwareness({
        cursorLine,
        cursorCol,
      });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [yjsManager, activeFileId, cursorLine, cursorCol]);

  const handleJumpToUser = (user: AwarenessPresenceUser) => {
    const target = resolvePresenceJumpTarget(user, files);
    if (!target) return;
    openFile(target.fileId);
    jumpToEditorLine(target.filePath, target.line, target.col);
    if (useWorkspaceStore.getState().viewMode === 'pdf_only') {
      setViewMode('split');
    }
  };
  const currentUserRole = manifest?.current_user_role ?? 'owner';
  const roleCaps = getRoleCapabilities(currentUserRole);
  const principals = manifest?.principals ?? [];
  const principalsById = useMemo(
    () => new Map(principals.map((p) => [p.id, p])),
    [principals],
  );
  const agents = useMemo(() => principals.filter((p) => p.kind === 'agent'), [principals]);
  const proposals = proposalsQuery.data ?? [];
  const comments = commentsQuery.data ?? [];
  const discussions = discussionsQuery.data ?? [];
  const revisions = revisionsQuery.data ?? [];
  const serverDiagnostics = diagnosticsQuery.data?.diagnostics ?? [];
  const activeDiagnostics =
    daemon.diagnostics.length > 0 ? daemon.diagnostics : serverDiagnostics;
  const clashGroups = clashGroupsQuery.data ?? [];
  const projectSections = sectionsQuery.data?.sections ?? [];
  const auditEvents = auditQuery.data ?? [];
  const activeLeases = leasesQuery.data ?? [];

  // Orchestration Workbench derived state (memoized; lightweight when inactive)
  const sectionActivities = useMemo(
    () =>
      isOrchestration
        ? buildSectionActivityList({
            sections: projectSections,
            proposals: proposals as ProposalWithWarningCounts[],
            clashGroups,
            discussions,
            diagnostics: activeDiagnostics,
            presenceUsers,
            leases: activeLeases,
          })
        : [],
    [
      isOrchestration,
      projectSections,
      proposals,
      clashGroups,
      discussions,
      activeDiagnostics,
      presenceUsers,
      activeLeases,
    ],
  );

  const triageQueue = useMemo(
    () =>
      isOrchestration
        ? buildTriageQueue({
            proposals: proposals as ProposalWithWarningCounts[],
            clashGroups,
            discussions,
            diagnostics: activeDiagnostics,
            sections: projectSections,
            files,
            activeFileId,
            activeFileTrackedChanges,
            currentPrincipalId: currentPrincipal.id,
          })
        : {
            activeItems: [],
            historyItems: [],
            counts: {
              totalActive: 0,
              clashes: 0,
              awaitingHuman: 0,
              ready: 0,
              errors: 0,
              stagedAndTc: 0,
              history: 0,
            },
          },
    [
      isOrchestration,
      proposals,
      clashGroups,
      discussions,
      activeDiagnostics,
      projectSections,
      files,
      activeFileId,
      activeFileTrackedChanges,
      currentPrincipal.id,
    ],
  );

  const filteredOpenItems = useMemo(
    () =>
      filterTriageItems(triageQueue.activeItems, {
        quickFilter: orchestrationQuickFilter,
        sectionId: orchestrationSectionFilter,
        agentId: orchestrationAgentFilter,
        search: orchestrationSearch,
      }),
    [
      triageQueue.activeItems,
      orchestrationQuickFilter,
      orchestrationSectionFilter,
      orchestrationAgentFilter,
      orchestrationSearch,
    ],
  );

  const filteredHistoryItems = useMemo(
    () =>
      filterTriageItems(triageQueue.historyItems, {
        quickFilter: 'all',
        sectionId: orchestrationSectionFilter,
        agentId: orchestrationAgentFilter,
        search: orchestrationSearch,
      }),
    [
      triageQueue.historyItems,
      orchestrationSectionFilter,
      orchestrationAgentFilter,
      orchestrationSearch,
    ],
  );

  const visibleOrchestrationItems =
    orchestrationQueueMode === 'open' ? filteredOpenItems : filteredHistoryItems;

  const selectedOrchestrationItem = useMemo<TriageQueueItem | null>(() => {
    if (!isOrchestration) return null;
    if (selectedOrchestrationItemId) {
      const inVisible = visibleOrchestrationItems.find((i) => i.id === selectedOrchestrationItemId);
      if (inVisible) return inVisible;
      const inAny =
        triageQueue.activeItems.find((i) => i.id === selectedOrchestrationItemId) ??
        triageQueue.historyItems.find((i) => i.id === selectedOrchestrationItemId);
      if (inAny) return inAny;
    }
    return visibleOrchestrationItems[0] ?? null;
  }, [
    isOrchestration,
    selectedOrchestrationItemId,
    visibleOrchestrationItems,
    triageQueue.activeItems,
    triageQueue.historyItems,
  ]);

  // Reset per-item file index & lens when selected orchestration item changes
  useEffect(() => {
    setOrchestrationFileIdx(0);
    setOrchestrationLensOverride(null);
    if (isOrchestration && selectedOrchestrationItem?.kind === 'proposal') {
      setInspectedProposalId(selectedOrchestrationItem.proposal.id);
    }
  }, [isOrchestration, selectedOrchestrationItem?.id, selectedOrchestrationItem?.kind, setInspectedProposalId]);

  const effectiveCompanionTab = useMemo(
    () =>
      resolveSmartCompanionTab({
        pinned: orchestrationCompanionTabPinned,
        currentTab: orchestrationCompanionTab,
        selectedItem: selectedOrchestrationItem,
        daemonStatus: daemon.status,
      }),
    [
      orchestrationCompanionTabPinned,
      orchestrationCompanionTab,
      selectedOrchestrationItem,
      daemon.status,
    ],
  );

  const handleSelectOrchestrationItem = (item: TriageQueueItem) => {
    setSelectedOrchestrationItemId(item.id);
  };

  const handleSelectProposalById = (proposalId: string) => {
    const id = `prp:${proposalId}`;
    const inClosed = triageQueue.historyItems.some((i) => i.id === id);
    if (inClosed) {
      setOrchestrationQueueMode('history');
    } else {
      setOrchestrationQueueMode('open');
    }
    setSelectedOrchestrationItemId(id);
  };

  const handleAdvanceOrchestrationQueue = () => {
    if (visibleOrchestrationItems.length <= 1) {
      setSelectedOrchestrationItemId(null);
      return;
    }
    const idx = selectedOrchestrationItem
      ? visibleOrchestrationItems.findIndex((i) => i.id === selectedOrchestrationItem.id)
      : -1;
    const nextItem =
      visibleOrchestrationItems[idx + 1] ?? visibleOrchestrationItems[Math.max(0, idx - 1)] ?? null;
    setSelectedOrchestrationItemId(nextItem?.id ?? null);
  };

  const handleOrchestrationJumpToEditor = (
    filePath: string,
    line: number,
    exitToCoWriting = false,
  ) => {
    const targetFile = files.find((f) => !f.deleted_at && f.path === filePath);
    if (targetFile) {
      openFile(targetFile.id);
    }
    jumpToEditorLine(filePath, line, 1);
    if (exitToCoWriting) {
      setCalmnessMode('co_writing');
    } else {
      setOrchestrationCompanionTab('editor', true);
      setOrchestrationCompanionOpen(true);
    }
  };

  const handleOrchestrationJumpToSection = (sec: SectionActivityEntry) => {
    if (!sec.path) return;
    handleOrchestrationJumpToEditor(sec.path, sec.startLine, false);
  };

  const nonRevokedAgents = useMemo(
    () => agents.filter((a) => a.status !== 'revoked'),
    [agents],
  );

  useOrchestrationShortcuts({
    enabled: isOrchestration,
    canEdit: roleCaps.canEdit,
    hasAgents: nonRevokedAgents.length > 0,
    onNextItem: () => {
      if (visibleOrchestrationItems.length === 0) return;
      const idx = selectedOrchestrationItem
        ? visibleOrchestrationItems.findIndex((i) => i.id === selectedOrchestrationItem.id)
        : -1;
      const next = visibleOrchestrationItems[(idx + 1) % visibleOrchestrationItems.length];
      if (next) setSelectedOrchestrationItemId(next.id);
    },
    onPrevItem: () => {
      if (visibleOrchestrationItems.length === 0) return;
      const idx = selectedOrchestrationItem
        ? visibleOrchestrationItems.findIndex((i) => i.id === selectedOrchestrationItem.id)
        : 0;
      const prev =
        visibleOrchestrationItems[
          (idx - 1 + visibleOrchestrationItems.length) % visibleOrchestrationItems.length
        ];
      if (prev) setSelectedOrchestrationItemId(prev.id);
    },
    onAccept: () => setAcceptTriggerNonce((n) => n + 1),
    onDiscuss: () => {
      setOrchestrationCompanionTab('discussion', true);
      setOrchestrationCompanionOpen(true);
      setFocusDiscussionNonce((n) => n + 1);
    },
    onReject: () => setRejectTriggerNonce((n) => n + 1),
    onOpenClashResolver: () => {
      if (selectedOrchestrationItem?.kind === 'proposal') {
        setClashResolverProposalId(selectedOrchestrationItem.proposal.id);
      } else if (selectedOrchestrationItem?.kind === 'clash_group') {
        const firstId = selectedOrchestrationItem.proposals[0]?.id;
        if (firstId) setClashResolverProposalId(firstId);
      }
    },
    onTogglePdfCompanion: () => {
      if (orchestrationCompanionOpen && effectiveCompanionTab === 'pdf') {
        setOrchestrationCompanionOpen(false);
      } else {
        setOrchestrationCompanionTab('pdf', true);
        setOrchestrationCompanionOpen(true);
      }
    },
    onToggleEditorCompanion: () => {
      if (orchestrationCompanionOpen && effectiveCompanionTab === 'editor') {
        setOrchestrationCompanionOpen(false);
      } else {
        setOrchestrationCompanionTab('editor', true);
        setOrchestrationCompanionOpen(true);
      }
    },
    onJumpToCoWritingEditor: () => {
      const fp = selectedOrchestrationItem?.filePaths[0];
      if (fp) {
        handleOrchestrationJumpToEditor(fp, 1, true);
      } else {
        setCalmnessMode('co_writing');
      }
    },
    onToggleDiffLens: () => {
      setOrchestrationLensOverride((cur) =>
        cur === 'author_diff' ? 'merge_preview' : 'author_diff',
      );
    },
    onToggleDiffLayout: () => {
      setOrchestrationDiffLayout(
        orchestrationDiffLayout === 'side-by-side' ? 'inline' : 'side-by-side',
      );
    },
    onPrevFile: () => setOrchestrationFileIdx((idx) => Math.max(0, idx - 1)),
    onNextFile: () => {
      const total =
        selectedOrchestrationItem?.kind === 'proposal'
          ? selectedOrchestrationItem.proposal.files_touched.length
          : 1;
      setOrchestrationFileIdx((idx) => Math.min(Math.max(0, total - 1), idx + 1));
    },
    onMarkFileReviewed: () => {
      if (selectedOrchestrationItem?.kind !== 'proposal') return;
      const prop = selectedOrchestrationItem.proposal;
      const paths = prop.files_touched;
      const fp = paths[Math.max(0, Math.min(orchestrationFileIdx, paths.length - 1))];
      if (!fp) return;
      toggleReviewedProposalFile(getProposalReviewedFileKey(prop.id, prop.revision_number, fp));
      if (orchestrationFileIdx + 1 < paths.length) {
        setOrchestrationFileIdx(orchestrationFileIdx + 1);
      }
    },
    onSwitchNavTab: (tab) => {
      setOrchestrationNavTab(tab);
    },
    onToggleShortcutHelp: () => setOrchestrationShortcutsOpen((v) => !v),
    onEscape: () => setOrchestrationShortcutsOpen(false),
  });

  // Auto-open root .tex file on initial manifest load
  useEffect(() => {
    if (!manifest || activeFileId) return;
    const textFiles = manifest.files.filter((f) => !f.deleted_at && f.kind === 'text');
    const preferred =
      textFiles.find((f) => f.id === manifest.project.root_tex_file_id) ??
      textFiles.find((f) => f.path === 'main.tex') ??
      textFiles[0];
    if (preferred) {
      openFile(preferred.id);
    }
  }, [manifest, activeFileId, openFile]);

  const clashProposal = useMemo(
    () =>
      clashResolverProposalId
        ? proposals.find((p) => p.id === clashResolverProposalId) ?? null
        : null,
    [clashResolverProposalId, proposals],
  );

  const handleQuickCheckpoint = async () => {
    const label = window.prompt('Name this checkpoint (e.g. "Draft v2"):');
    if (!label?.trim()) return;
    await createRevision.mutateAsync({
      kind: 'manual',
      label: label.trim(),
      summary: `Pinned checkpoint: ${label.trim()}`,
    });
  };

  const handleFallbackJoin = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = extractInviteCode(fallbackInvite);
    if (!code) return;
    setFallbackJoining(true);
    setFallbackJoinError(null);
    try {
      const joined = await apiClient.joinProject(code);
      setFallbackInvite('');
      stripProjectInviteParams();
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      await queryClient.invalidateQueries({ queryKey: queryKeys.manifest(joined.id) });
      if (joined.id !== projectId) {
        onSelectProject(joined.id);
      } else {
        await manifestQuery.refetch();
      }
    } catch (err) {
      setFallbackJoinError(err instanceof Error ? err.message : 'Invalid invite code');
    } finally {
      setFallbackJoining(false);
    }
  };

  if (manifestQuery.isLoading) {
    return (
      <div className="h-screen flex items-center justify-center text-sm text-gray-500">
        Loading manuscript workspace...
      </div>
    );
  }

  if (manifestQuery.isError || !manifest) {
    return (
      <div className="h-screen flex items-center justify-center bg-[#F8F9FA] p-6">
        <div className="w-full max-w-md bg-white rounded-2xl border border-gray-200 shadow-xs p-6 space-y-4">
          <div className="space-y-1 text-center">
            <p className="text-sm font-semibold text-gray-900">Unable to load project workspace.</p>
            <p className="text-xs text-gray-500 leading-relaxed">
              If a collaborator shared this link with you, enter their Invite Code (
              <code className="font-mono">inv_...</code>) or full Invite Link below to join.
            </p>
          </div>

          <form onSubmit={(e) => void handleFallbackJoin(e)} className="space-y-2.5">
            <label className="block text-[11px] font-medium text-gray-700">
              Join this project with an Invite Code (<code className="font-mono">inv_...</code>)
            </label>
            <input
              type="text"
              value={fallbackInvite}
              onChange={(e) => setFallbackInvite(e.target.value)}
              placeholder="Paste invite code (inv_...) or invite link"
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
            {fallbackJoinError && (
              <div className="rounded-lg bg-red-50 border border-red-200 px-2.5 py-1.5 text-xs text-red-700">
                {fallbackJoinError}
              </div>
            )}
            <button
              type="submit"
              disabled={!fallbackInvite.trim() || fallbackJoining}
              className="w-full rounded-lg bg-indigo-600 text-white py-2 text-xs font-medium hover:bg-indigo-700 disabled:opacity-50"
            >
              {fallbackJoining ? 'Joining...' : 'Join Project'}
            </button>
          </form>

          <div className="flex items-center justify-between pt-2 border-t border-gray-100">
            <button
              type="button"
              onClick={onBackToProjects}
              className="px-3.5 py-1.5 rounded-lg bg-gray-900 text-white text-xs font-medium hover:bg-gray-800"
            >
              Back to Projects
            </button>
            <button
              type="button"
              onClick={() => void onSignOut()}
              className="px-3 py-1.5 rounded-lg border border-gray-200 text-xs text-gray-600 hover:bg-gray-50"
            >
              Sign out
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="h-screen flex flex-col overflow-hidden bg-[#F8F9FA]">
      <TopWorkspaceBar
        project={manifest.project}
        currentPrincipalId={currentPrincipal.id}
        currentUserRole={currentUserRole}
        members={manifest.members ?? []}
        roleInvites={manifest.role_invites ?? null}
        principals={principals}
        presenceUsers={presenceUsers}
        syncState={syncState}
        onBackToProjects={onBackToProjects}
        onQuickCheckpoint={() => void handleQuickCheckpoint()}
        onOpenAgentsMd={() => {
          if (roleCaps.canEdit) setAgentsMdModalOpen(true);
        }}
        onOpenHelp={() => setHelpGuideOpen(true)}
        onJumpToUser={handleJumpToUser}
      />

      {/* Orchestration Command Strip (40px — only in Editorial Control Room) */}
      {isOrchestration && (
        <OrchestrationCommandStrip
          project={manifest.project}
          currentUserRole={currentUserRole}
          agents={nonRevokedAgents}
          counts={triageQueue.counts}
          quickFilter={orchestrationQuickFilter}
          onChangeQuickFilter={(next) => {
            setOrchestrationQueueMode('open');
            setOrchestrationQuickFilter(next);
          }}
          onOpenAgentsMd={() => {
            if (roleCaps.canEdit) setAgentsMdModalOpen(true);
          }}
          onOpenShortcutsHelp={() => setOrchestrationShortcutsOpen(true)}
        />
      )}

      {/* Workspace + Single-Instance Dockable / Floating Local Terminal Container */}
      <div
        className={`flex-1 flex min-h-0 overflow-hidden ${
          terminalDock === 'left' || terminalDock === 'right' ? 'flex-row' : 'flex-col'
        }`}
      >
        {/* 3-Pane Resizable Core + Collapsible Right Activity Rail */}
        <div className="flex-1 flex min-w-0 min-h-0 overflow-hidden order-1">
          {leftPaneOpen && !isOrchestration && (
            <>
              <LeftNavPane
                projectId={projectId}
                files={files}
                activeText={activeText}
                proposals={proposals}
                width={leftPaneWidth}
                currentUserRole={currentUserRole}
                onOpenAgentsMd={() => {
                  if (roleCaps.canEdit) setAgentsMdModalOpen(true);
                }}
              />
              <ResizeHandle
                ariaLabel="Resize files and outline sidebar"
                onDragDelta={(dx) =>
                  setLeftPaneWidth(useWorkspaceStore.getState().leftPaneWidth + dx)
                }
                onReset={() => setLeftPaneWidth(LEFT_PANE_DEFAULT)}
              />
            </>
          )}

          {leftPaneOpen && isOrchestration && (
            <>
              <OrchestrationNavPane
                project={manifest.project}
                currentUserRole={currentUserRole}
                width={Math.max(270, leftPaneWidth)}
                principalsById={principalsById}
                agents={nonRevokedAgents}
                proposals={proposals}
                discussions={discussions}
                sections={sectionActivities}
                activeItems={filteredOpenItems}
                historyItems={filteredHistoryItems}
                selectedItemId={selectedOrchestrationItem?.id ?? null}
                quickFilter={orchestrationQuickFilter}
                queueMode={orchestrationQueueMode}
                search={orchestrationSearch}
                auditEvents={auditEvents}
                leases={activeLeases}
                onSelectItem={handleSelectOrchestrationItem}
                onChangeQuickFilter={setOrchestrationQuickFilter}
                onChangeQueueMode={setOrchestrationQueueMode}
                onChangeSearch={setOrchestrationSearch}
                onJumpToSection={handleOrchestrationJumpToSection}
                onOpenDiscussionThread={(threadId) => {
                  setOrchestrationQueueMode('open');
                  setSelectedOrchestrationItemId(`dsc:${threadId}`);
                }}
              />
              <ResizeHandle
                ariaLabel="Resize orchestration navigator"
                onDragDelta={(dx) =>
                  setLeftPaneWidth(useWorkspaceStore.getState().leftPaneWidth + dx)
                }
                onReset={() => setLeftPaneWidth(290)}
              />
            </>
          )}

          <main ref={mainRef} className="flex-1 flex min-w-0 overflow-hidden relative">
            {/* Slot 0: LatexEditor — ALWAYS MOUNTED across Focus, Co-Writing & Orchestration (zero CM6/Yjs loss) */}
            <div
              style={
                isOrchestration &&
                orchestrationCompanionOpen &&
                effectiveCompanionTab === 'editor'
                  ? { width: `${orchestrationCompanionWidth}px` }
                  : undefined
              }
              className={
                isOrchestration
                  ? orchestrationCompanionOpen && effectiveCompanionTab === 'editor'
                    ? 'order-3 shrink-0 h-full overflow-hidden flex flex-col border-l border-gray-200 bg-white max-xl:absolute max-xl:right-0 max-xl:top-0 max-xl:bottom-0 max-xl:z-30 max-xl:shadow-xl max-w-[90vw]'
                    : 'hidden'
                  : viewMode === 'pdf_only'
                    ? 'hidden'
                    : 'flex-1 min-w-[240px] h-full overflow-hidden flex flex-col'
              }
            >
              {isOrchestration && (
                <OrchestrationCompanionHeader
                  activeTab={effectiveCompanionTab}
                  onSelectTab={(tab) => setOrchestrationCompanionTab(tab, true)}
                  onClose={() => setOrchestrationCompanionOpen(false)}
                />
              )}
              <div className="flex-1 min-h-0 overflow-hidden">
                <LatexEditor
                  projectId={projectId}
                  currentUserRole={currentUserRole}
                  files={files}
                  principalsById={principalsById}
                  yjsManager={yjsManager}
                  proposals={proposals}
                  comments={comments}
                  diagnostics={activeDiagnostics}
                  onActiveTextChange={setActiveText}
                />
              </div>
            </div>

            {/* Slot 1: Orchestration Review Canvas (Center Editorial Workbench) */}
            {isOrchestration && (
              <div className="order-1 flex-1 min-w-[460px] h-full overflow-hidden">
                <OrchestrationReviewCanvas
                  project={manifest.project}
                  currentPrincipal={currentPrincipal}
                  currentUserRole={currentUserRole}
                  principalsById={principalsById}
                  agents={nonRevokedAgents}
                  files={files}
                  yjsManager={yjsManager}
                  proposals={proposals as ProposalWithWarningCounts[]}
                  sections={sectionActivities}
                  selectedItem={selectedOrchestrationItem}
                  activeFileIndex={orchestrationFileIdx}
                  lensOverride={orchestrationLensOverride}
                  acceptTriggerNonce={acceptTriggerNonce}
                  rejectTriggerNonce={rejectTriggerNonce}
                  onChangeActiveFileIndex={setOrchestrationFileIdx}
                  onChangeLensOverride={setOrchestrationLensOverride}
                  onSelectProposalById={handleSelectProposalById}
                  onFocusDiscussionComposer={() => {
                    setOrchestrationCompanionTab('discussion', true);
                    setOrchestrationCompanionOpen(true);
                    setFocusDiscussionNonce((n) => n + 1);
                  }}
                  onAdvanceQueue={handleAdvanceOrchestrationQueue}
                  onJumpToEditor={handleOrchestrationJumpToEditor}
                  onSwitchCompanionTab={(tab) => {
                    setOrchestrationCompanionTab(tab, true);
                    setOrchestrationCompanionOpen(true);
                  }}
                />
              </div>
            )}

            {/* Slot 2: Split ResizeHandle (Editor/PDF in manuscript mode; Canvas/Companion in orchestration) */}
            {!isOrchestration && viewMode === 'split' && (
              <ResizeHandle
                ariaLabel="Resize editor and PDF split"
                onDragDelta={(dx) => {
                  const containerWidth = mainRef.current?.clientWidth ?? 0;
                  if (containerWidth <= 0) return;
                  const deltaPct = (-dx / containerWidth) * 100;
                  setPdfSplitPercent(useWorkspaceStore.getState().pdfSplitPercent + deltaPct);
                }}
                onReset={() => setPdfSplitPercent(PDF_SPLIT_DEFAULT)}
                onCollapseLeft={() => setViewMode('pdf_only')}
                onCollapseRight={() => setViewMode('editor_only')}
                collapseLeftTitle="Expand PDF to full view (PDF only)"
                collapseRightTitle="Collapse PDF (Editor only)"
              />
            )}
            {isOrchestration && orchestrationCompanionOpen && (
              <div className="order-2 hidden xl:flex h-full shrink-0">
                <ResizeHandle
                  ariaLabel="Resize orchestration context companion"
                  onDragDelta={(dx) =>
                    setOrchestrationCompanionWidth(
                      useWorkspaceStore.getState().orchestrationCompanionWidth - dx,
                    )
                  }
                  onReset={() =>
                    setOrchestrationCompanionWidth(ORCHESTRATION_COMPANION_DEFAULT)
                  }
                />
              </div>
            )}

            {/* Slot 3: PdfViewer — ALWAYS MOUNTED across Focus, Co-Writing & Orchestration (zero PDF reload) */}
            <div
              style={
                isOrchestration
                  ? orchestrationCompanionOpen && effectiveCompanionTab === 'pdf'
                    ? { width: `${orchestrationCompanionWidth}px` }
                    : undefined
                  : viewMode === 'split'
                    ? { width: `${pdfSplitPercent}%` }
                    : undefined
              }
              className={
                isOrchestration
                  ? orchestrationCompanionOpen && effectiveCompanionTab === 'pdf'
                    ? 'order-3 shrink-0 h-full overflow-hidden flex flex-col border-l border-gray-200 bg-white max-xl:absolute max-xl:right-0 max-xl:top-0 max-xl:bottom-0 max-xl:z-30 max-xl:shadow-xl max-w-[90vw]'
                    : 'hidden'
                  : viewMode === 'editor_only'
                    ? 'hidden'
                    : viewMode === 'pdf_only'
                      ? 'flex-1 w-full h-full overflow-hidden flex flex-col relative'
                      : 'min-w-[240px] h-full overflow-hidden flex flex-col relative shrink-0'
              }
            >
              {isOrchestration && (
                <OrchestrationCompanionHeader
                  activeTab={effectiveCompanionTab}
                  onSelectTab={(tab) => setOrchestrationCompanionTab(tab, true)}
                  onClose={() => setOrchestrationCompanionOpen(false)}
                />
              )}
              <div className="flex-1 min-h-0 overflow-hidden relative">
                {!isOrchestration && viewMode === 'pdf_only' && (
                  <button
                    type="button"
                    onClick={() => setViewMode('split')}
                    style={{
                      backgroundColor: 'var(--cx-surface)',
                      borderColor: 'var(--cx-border-strong)',
                      color: 'var(--cx-text)',
                    }}
                    className="absolute bottom-11 left-3 z-20 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border shadow-sm text-xs font-medium hover:border-indigo-400 hover:text-indigo-700 transition-colors"
                    title="Restore Split Editor & PDF view"
                  >
                    <Columns2 className="w-3.5 h-3.5" />
                    Restore Split
                  </button>
                )}
                <PdfViewer
                  projectId={projectId}
                  agents={agents}
                  serverDiagnostics={serverDiagnostics}
                />
              </div>
            </div>

            {/* Slot 4: Coupled Discussion Companion (Orchestration only when Companion = Discussion) */}
            {isOrchestration &&
              orchestrationCompanionOpen &&
              effectiveCompanionTab === 'discussion' && (
                <div
                  style={{ width: `${orchestrationCompanionWidth}px` }}
                  className="order-3 shrink-0 h-full overflow-hidden flex flex-col border-l border-gray-200 bg-[#FBFBFC] max-xl:absolute max-xl:right-0 max-xl:top-0 max-xl:bottom-0 max-xl:z-30 max-xl:shadow-xl max-w-[90vw]"
                >
                  <OrchestrationCompanionHeader
                    activeTab={effectiveCompanionTab}
                    onSelectTab={(tab) => setOrchestrationCompanionTab(tab, true)}
                    onClose={() => setOrchestrationCompanionOpen(false)}
                  />
                  <OrchestrationDiscussionCompanion
                    project={manifest.project}
                    currentUserRole={currentUserRole}
                    principalsById={principalsById}
                    proposals={proposals}
                    selectedItem={selectedOrchestrationItem}
                    focusComposerNonce={focusDiscussionNonce}
                    onSelectProposalById={handleSelectProposalById}
                    onSwitchCompanionTab={(tab) => {
                      setOrchestrationCompanionTab(tab, true);
                      setOrchestrationCompanionOpen(true);
                    }}
                  />
                </div>
              )}
          </main>

          <ActivityRail
            project={manifest.project}
            currentPrincipal={currentPrincipal}
            currentUserRole={currentUserRole}
            principals={principals}
            principalsById={principalsById}
            files={files}
            yjsManager={yjsManager}
            proposals={proposals}
            proposalsLoading={proposalsQuery.isLoading}
            proposalsFetching={proposalsQuery.isFetching}
            proposalsError={
              proposalsQuery.isError
                ? proposalsQuery.error instanceof Error
                  ? proposalsQuery.error.message
                  : 'Failed to load proposals'
                : null
            }
            onRefreshProposals={() => void proposalsQuery.refetch()}
            comments={comments}
            discussions={discussions}
            revisions={revisions}
            activeCollaboratorCount={presenceUsers.filter((u) => u.kind === 'human').length}
          />
        </div>

        {/* Single-Instance Dockable / Floating Local Agent Terminal (never unmounts on dock switch) */}
        <LocalTerminalDrawer projectId={projectId} />
      </div>

      {/* Calm Status Footer */}
      <footer className="h-6 bg-white border-t border-gray-200 px-3 flex items-center justify-between text-[11px] text-gray-500 shrink-0 select-none">
        <div className="flex items-center gap-3 font-mono">
          <span>UTF-8 · LaTeX</span>
          {isOrchestration ? (
            <span>
              Queue{' '}
              {selectedOrchestrationItem
                ? `${
                    Math.max(
                      1,
                      visibleOrchestrationItems.findIndex(
                        (i) => i.id === selectedOrchestrationItem.id,
                      ) + 1,
                    )
                  }/${visibleOrchestrationItems.length}`
                : `0/${visibleOrchestrationItems.length}`}
            </span>
          ) : (
            <span>
              Ln {cursorLine}, Col {cursorCol}
            </span>
          )}
        </div>
        {isOrchestration && (
          <div className="hidden lg:flex items-center gap-2 text-[10.5px] text-gray-400">
            <span>j/k Move</span>
            <span>·</span>
            {roleCaps.canEdit && (
              <>
                <span>a Accept</span>
                <span>·</span>
                <span>c Clash</span>
                <span>·</span>
              </>
            )}
            <span>d Discuss</span>
            <span>·</span>
            <span>p PDF</span>
            <span>·</span>
            <span>e Editor</span>
            <span>·</span>
            <button
              type="button"
              onClick={() => setOrchestrationShortcutsOpen(true)}
              className="hover:text-gray-700 underline"
            >
              ? Shortcuts
            </button>
          </div>
        )}
        <div className="flex items-center gap-3">
          <span>
            CRDT: <strong className="font-medium text-gray-700">{syncState}</strong>
          </span>
          <span>Mode: {calmnessMode.replace('_', ' ')}</span>
          <span className="hidden sm:inline">
            {presenceUsers.filter((u) => u.kind === 'human').length} human
            {presenceUsers.filter((u) => u.kind === 'human').length === 1 ? '' : 's'}
            {agents.filter((a) => a.status === 'active').length > 0 &&
              ` · ${agents.filter((a) => a.status === 'active').length} agent${agents.filter((a) => a.status === 'active').length === 1 ? '' : 's'}`}
          </span>
        </div>
      </footer>

      {/* Modals */}
      <ConnectAgentModal
        projectId={projectId}
        projectName={manifest.project.name}
        open={roleCaps.canEdit && connectAgentModalOpen}
        onClose={() => setConnectAgentModalOpen(false)}
      />

      <ClashResolverModal
        projectId={projectId}
        proposal={roleCaps.canEdit ? clashProposal : null}
        agents={agents}
        onClose={() => setClashResolverProposalId(null)}
      />

      <ProvenanceReportModal
        projectId={projectId}
        open={provenanceModalOpen}
        onClose={() => setProvenanceModalOpen(false)}
      />

      <AgentsMdModal
        projectId={projectId}
        projectName={manifest.project.name}
        files={files}
        yjsManager={yjsManager}
        open={roleCaps.canEdit && agentsMdModalOpen}
        onClose={() => setAgentsMdModalOpen(false)}
      />

      <HelpGuideModal open={helpGuideOpen} onClose={() => setHelpGuideOpen(false)} />

      <OrchestrationShortcutsModal
        open={orchestrationShortcutsOpen}
        canEdit={roleCaps.canEdit}
        onClose={() => setOrchestrationShortcutsOpen(false)}
      />
    </div>
  );
};

const AppRoot: React.FC = () => {
  useResolvedTheme();
  const activeProjectId = useWorkspaceStore((s) => s.activeProjectId);
  const setActiveProjectId = useWorkspaceStore((s) => s.setActiveProjectId);

  const meQuery = useCurrentPrincipal();
  const [sessionPrincipal, setSessionPrincipal] = useState<Principal | null>(null);
  const [signedOutOverride, setSignedOutOverride] = useState(false);
  const [pendingInvite, setPendingInvite] = useState<{
    inviteCode: string;
    projectId: string | null;
  } | null>(null);
  const [joiningPendingInvite, setJoiningPendingInvite] = useState(false);
  const [pendingInviteError, setPendingInviteError] = useState<string | null>(null);

  const principal = signedOutOverride
    ? null
    : (sessionPrincipal ?? meQuery.data?.principal ?? null);

  // Support deep link `/?project=<id>&invite=<inv_...>` — confirm before joining to prevent link-click forced joins!
  useEffect(() => {
    if (!principal || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const urlInvite = params.get('invite')?.trim();
    const urlProject = params.get('project')?.trim();
    if (!urlInvite && (!urlProject || activeProjectId)) return;

    if (urlInvite) {
      stripProjectInviteParams();
      setPendingInviteError(null);
      setPendingInvite({
        inviteCode: extractInviteCode(urlInvite),
        projectId: urlProject || null,
      });
      return;
    }

    if (urlProject && !activeProjectId) {
      setActiveProjectId(urlProject);
    }
  }, [principal, activeProjectId, setActiveProjectId]);

  const handleConfirmPendingInvite = async () => {
    if (!pendingInvite) return;
    setJoiningPendingInvite(true);
    setPendingInviteError(null);
    try {
      const joined = await apiClient.joinProject(pendingInvite.inviteCode);
      void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
      const targetId = joined.id || pendingInvite.projectId || null;
      setPendingInvite(null);
      setActiveProjectId(targetId);
    } catch (err) {
      setPendingInviteError(err instanceof Error ? err.message : 'Unable to join project');
    } finally {
      setJoiningPendingInvite(false);
    }
  };

  const handleSignOut = async () => {
    await apiClient.signOut();
    useWorkspaceStore.getState().updateDaemon({ pairingToken: '' });
    if (typeof indexedDB !== 'undefined') {
      const dbNames = new Set<string>(getTrackedIndexedDbNames());
      if (typeof indexedDB.databases === 'function') {
        try {
          const dbs = await indexedDB.databases();
          for (const db of dbs) {
            if (db.name && db.name.startsWith('colatex:')) {
              dbNames.add(db.name);
            }
          }
        } catch {
          // Ignore browsers restricting indexedDB.databases()
        }
      }
      for (const name of dbNames) {
        try {
          indexedDB.deleteDatabase(name);
        } catch {
          // Ignore individual IndexedDB deletion errors
        }
      }
      clearTrackedIndexedDbNames();
    }
    setPendingInvite(null);
    setPendingInviteError(null);
    setSignedOutOverride(true);
    setSessionPrincipal(null);
    setActiveProjectId(null);
    queryClient.setQueryData(queryKeys.me, null);
    queryClient.clear();
    stripProjectInviteParams();
  };

  const inviteConfirmationModal =
    principal && pendingInvite ? (
      <div className="fixed inset-0 z-50 bg-gray-900/50 backdrop-blur-[1px] flex items-center justify-center p-4">
        <div
          className="w-full max-w-md rounded-2xl border shadow-xl p-6 space-y-4"
          style={{
            backgroundColor: 'var(--cx-surface)',
            borderColor: 'var(--cx-border-strong)',
            color: 'var(--cx-text)',
          }}
        >
          <div className="space-y-1">
            <h2 className="text-sm font-semibold" style={{ color: 'var(--cx-text)' }}>
              You were invited to join a CoLaTeX project
            </h2>
            <p className="text-xs leading-relaxed" style={{ color: 'var(--cx-text-secondary)' }}>
              Confirm below to join this collaborative manuscript workspace using invite code{' '}
              <code className="font-mono font-semibold" style={{ color: 'var(--cx-text)' }}>
                {pendingInvite.inviteCode}
              </code>
              {pendingInvite.projectId ? (
                <>
                  {' '}
                  (project <code className="font-mono">{pendingInvite.projectId}</code>)
                </>
              ) : null}
              .
            </p>
          </div>

          {pendingInviteError && (
            <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
              {pendingInviteError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={joiningPendingInvite}
              onClick={() => {
                setPendingInvite(null);
                setPendingInviteError(null);
              }}
              className="px-3 py-1.5 rounded-lg border text-xs font-medium transition-colors disabled:opacity-50"
              style={{
                backgroundColor: 'var(--cx-surface-subtle)',
                borderColor: 'var(--cx-border-strong)',
                color: 'var(--cx-text)',
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={joiningPendingInvite}
              onClick={() => void handleConfirmPendingInvite()}
              className="px-3.5 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 disabled:opacity-50 transition-colors"
            >
              {joiningPendingInvite ? 'Joining...' : 'Join Project'}
            </button>
          </div>
        </div>
      </div>
    ) : null;

  if (meQuery.isLoading && !sessionPrincipal && !signedOutOverride) {
    return (
      <div className="h-screen flex items-center justify-center bg-[#F8F9FA] text-sm text-gray-500">
        Connecting to CoLaTeX hub...
      </div>
    );
  }

  if (!principal || !activeProjectId) {
    return (
      <>
        <AuthOnboarding
          principal={principal}
          onAuthenticated={(p, joinedProjectId) => {
            setSignedOutOverride(false);
            setSessionPrincipal(p);
            void queryClient.invalidateQueries();
            if (joinedProjectId) {
              stripProjectInviteParams();
              setActiveProjectId(joinedProjectId);
            }
          }}
          onSelectProject={(id) => setActiveProjectId(id)}
          onSignOut={handleSignOut}
        />
        {inviteConfirmationModal}
      </>
    );
  }

  return (
    <>
      <ProjectWorkspace
        projectId={activeProjectId}
        currentPrincipal={principal}
        onBackToProjects={() => {
          stripProjectInviteParams();
          setActiveProjectId(null);
        }}
        onSelectProject={(id) => setActiveProjectId(id)}
        onSignOut={handleSignOut}
      />
      {inviteConfirmationModal}
    </>
  );
};

interface AppErrorBoundaryState {
  error: Error | null;
}

export class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  AppErrorBoundaryState
> {
  override state: AppErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // Log for browser devtools inspection without crashing the fallback UI
    console.error('[CoLaTeX] Unhandled render error:', error, info.componentStack);
  }

  override render(): React.ReactNode {
    if (!this.state.error) {
      return this.props.children;
    }

    const message = this.state.error.message || 'An unexpected rendering error occurred.';

    return (
      <div
        className="min-h-screen flex items-center justify-center p-6"
        style={{
          backgroundColor: 'var(--cx-bg, #f8f9fa)',
          color: 'var(--cx-text, #111827)',
        }}
      >
        <div
          role="alert"
          className="w-full max-w-md rounded-2xl border p-6 shadow-xl space-y-4"
          style={{
            backgroundColor: 'var(--cx-surface, #ffffff)',
            borderColor: 'var(--cx-border-strong, #e5e7eb)',
          }}
        >
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-xl bg-red-50 border border-red-200 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-4 h-4 text-red-600" />
            </div>
            <div className="min-w-0 space-y-1">
              <h1 className="text-sm font-semibold">Something went wrong</h1>
              <p
                className="text-xs leading-relaxed"
                style={{ color: 'var(--cx-text-muted, #6b7280)' }}
              >
                CoLaTeX hit an unexpected UI error. Your manuscript changes are safely persisted on
                the Hub — reload to continue.
              </p>
            </div>
          </div>

          <pre
            className="rounded-lg border px-3 py-2 text-[11px] font-mono whitespace-pre-wrap break-words max-h-36 overflow-auto"
            style={{
              backgroundColor: 'var(--cx-surface-subtle, #f9fafb)',
              borderColor: 'var(--cx-border, #e5e7eb)',
              color: 'var(--cx-text, #111827)',
            }}
          >
            {message}
          </pre>

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="px-3 py-1.5 rounded-lg border text-xs font-medium hover:bg-gray-100 transition-colors"
              style={{
                borderColor: 'var(--cx-border-strong, #d1d5db)',
                color: 'var(--cx-text, #111827)',
              }}
            >
              Try Again
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 transition-colors"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Reload Page
            </button>
          </div>
        </div>
      </div>
    );
  }
}

export const App: React.FC = () => (
  <AppErrorBoundary>
    <QueryClientProvider client={queryClient}>
      <AppRoot />
    </QueryClientProvider>
  </AppErrorBoundary>
);

export default App;
