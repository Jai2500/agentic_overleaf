import React from 'react';
import {
  Zap,
  MessageSquare,
  CheckCircle2,
  AlertCircle,
  FileText,
  Bot,
  PauseCircle,
  PlayCircle,
  BookOpen,
  Keyboard,
  Radio,
} from 'lucide-react';
import type { Principal, Project, ProjectMemberRole } from '@colatex/shared';
import { useUpdateProjectPolicy } from '../../api/queries';
import { getRoleCapabilities } from '../../stores/permissions';
import { useWorkspaceStore } from '../../stores/workspaceStore';
import type { TriageQueueCounts, TriageQuickFilter } from './triageQueue';

interface OrchestrationCommandStripProps {
  project: Project;
  currentUserRole?: ProjectMemberRole;
  agents: Principal[];
  counts: TriageQueueCounts;
  quickFilter: TriageQuickFilter;
  onChangeQuickFilter: (next: TriageQuickFilter) => void;
  onOpenAgentsMd: () => void;
  onOpenShortcutsHelp: () => void;
}

export const OrchestrationCommandStrip: React.FC<OrchestrationCommandStripProps> = ({
  project,
  currentUserRole,
  agents,
  counts,
  quickFilter,
  onChangeQuickFilter,
  onOpenAgentsMd,
  onOpenShortcutsHelp,
}) => {
  const { canEdit, canManagePolicy } = getRoleCapabilities(currentUserRole);
  const daemonPageBudgetLimit = useWorkspaceStore((s) => s.daemon.pageBudgetLimit);
  const daemonPageCount = useWorkspaceStore((s) => s.daemon.pageCount);
  const orchestrationCompanionOpen = useWorkspaceStore((s) => s.orchestrationCompanionOpen);
  const orchestrationCompanionTab = useWorkspaceStore((s) => s.orchestrationCompanionTab);
  const setOrchestrationCompanionOpen = useWorkspaceStore((s) => s.setOrchestrationCompanionOpen);
  const setOrchestrationCompanionTab = useWorkspaceStore((s) => s.setOrchestrationCompanionTab);
  const setOrchestrationNavTab = useWorkspaceStore((s) => s.setOrchestrationNavTab);
  const setLeftPaneOpen = useWorkspaceStore((s) => s.setLeftPaneOpen);
  const orchestrationLiveEventCount = useWorkspaceStore((s) => s.orchestrationLiveEventCount);
  const resetOrchestrationLiveEventCount = useWorkspaceStore(
    (s) => s.resetOrchestrationLiveEventCount,
  );
  const updatePolicy = useUpdateProjectPolicy(project.id);

  const activeAgents = agents.filter((a) => a.status === 'active');
  const agentsPaused = Boolean(project.policy?.agents_paused);
  const pdfCompanionActive =
    orchestrationCompanionOpen && orchestrationCompanionTab === 'pdf';
  const pageLimit = project.policy?.page_budget_limit ?? daemonPageBudgetLimit;
  const pageCount = daemonPageCount;
  const overPageBudget = Boolean(pageLimit && pageCount && pageCount > pageLimit);

  const toggleFilter = (target: TriageQuickFilter) => {
    onChangeQuickFilter(quickFilter === target ? 'all' : target);
  };

  const handleTogglePdf = () => {
    if (pdfCompanionActive) {
      setOrchestrationCompanionOpen(false);
    } else {
      setOrchestrationCompanionTab('pdf', true);
      setOrchestrationCompanionOpen(true);
    }
  };

  return (
    <div
      style={{
        backgroundColor: 'var(--cx-surface)',
        borderColor: 'var(--cx-border)',
      }}
      className="h-10 border-b px-3 flex items-center justify-between gap-2 shrink-0 select-none overflow-x-auto no-scrollbar"
      role="region"
      aria-label="Orchestration Command Strip"
    >
      {/* Left: Actionable Triage Filter Pills */}
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={() => toggleFilter('clashes')}
          aria-pressed={quickFilter === 'clashes'}
          className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium whitespace-nowrap transition-colors ${
            quickFilter === 'clashes'
              ? 'bg-red-600 text-white border-red-600'
              : counts.clashes > 0
                ? 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'
                : 'bg-gray-50 text-gray-500 border-gray-200 hover:bg-gray-100'
          }`}
          title="Filter queue to overlapping clashes and conflicted proposals"
        >
          <Zap className="w-3 h-3 shrink-0" />
          <span>
            {counts.clashes} Clash{counts.clashes === 1 ? '' : 'es'}
          </span>
        </button>

        <button
          type="button"
          onClick={() => toggleFilter('awaiting')}
          aria-pressed={quickFilter === 'awaiting'}
          className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium whitespace-nowrap transition-colors ${
            quickFilter === 'awaiting'
              ? 'bg-amber-600 text-white border-amber-600'
              : counts.awaitingHuman > 0
                ? 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100'
                : 'bg-gray-50 text-gray-500 border-gray-200 hover:bg-gray-100'
          }`}
          title="Filter queue to discussions awaiting your decision, auto-rebased proposals, or novel claims"
        >
          <MessageSquare className="w-3 h-3 shrink-0" />
          <span>{counts.awaitingHuman} Awaiting You</span>
        </button>

        <button
          type="button"
          onClick={() => toggleFilter('ready')}
          aria-pressed={quickFilter === 'ready'}
          className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium whitespace-nowrap transition-colors ${
            quickFilter === 'ready'
              ? 'bg-emerald-600 text-white border-emerald-600'
              : counts.ready > 0
                ? 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
                : 'bg-gray-50 text-gray-500 border-gray-200 hover:bg-gray-100'
          }`}
          title="Filter queue to clean proposals ready for review"
        >
          <CheckCircle2 className="w-3 h-3 shrink-0" />
          <span>{counts.ready} Ready</span>
        </button>

        {counts.errors > 0 && (
          <button
            type="button"
            onClick={() => toggleFilter('errors')}
            aria-pressed={quickFilter === 'errors'}
            className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium whitespace-nowrap transition-colors ${
              quickFilter === 'errors'
                ? 'bg-red-600 text-white border-red-600'
                : 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'
            }`}
            title="Filter queue to LaTeX compile errors"
          >
            <AlertCircle className="w-3 h-3 shrink-0" />
            <span>
              {counts.errors} Error{counts.errors === 1 ? '' : 's'}
            </span>
          </button>
        )}

        {(pageCount !== null || pageLimit !== null) && (
          <span
            className={`inline-flex items-center px-2 py-1 rounded-md border text-[11px] font-mono whitespace-nowrap ${
              overPageBudget
                ? 'bg-red-50 text-red-700 border-red-200 font-semibold'
                : 'bg-gray-50 text-gray-600 border-gray-200'
            }`}
            title={
              pageLimit
                ? `Current PDF page count vs. ${pageLimit}-page target`
                : 'Current compiled PDF page count'
            }
          >
            {pageCount ?? '—'}
            {pageLimit ? `/${pageLimit}p` : 'p'}
          </span>
        )}

        {orchestrationLiveEventCount > 0 && (
          <button
            type="button"
            onClick={resetOrchestrationLiveEventCount}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-indigo-50 border border-indigo-200 text-[10.5px] font-medium text-indigo-800 hover:bg-indigo-100 whitespace-nowrap transition-colors"
            title="Queue updated live in the background without shifting your active diff — click to dismiss"
          >
            <Radio className="w-3 h-3 text-indigo-600 shrink-0" />
            <span>
              +{orchestrationLiveEventCount} live update
              {orchestrationLiveEventCount === 1 ? '' : 's'}
            </span>
          </button>
        )}
      </div>

      {/* Right: Always-available 1-click PDF toggle + Honest MCP Fleet Controls (Zero-Agent Parity!) */}
      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          onClick={handleTogglePdf}
          aria-pressed={pdfCompanionActive}
          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] font-medium whitespace-nowrap transition-colors ${
            pdfCompanionActive
              ? 'bg-indigo-600 text-white border-indigo-600'
              : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
          }`}
          title="Toggle live PDF / Visual Diff companion pane (p)"
        >
          <FileText className="w-3.5 h-3.5 shrink-0" />
          <span>PDF</span>
        </button>

        {/* Zero-Agent Parity: Fleet controls appear ONLY when 1+ agents are connected */}
        {agents.length > 0 && (
          <>
            <div className="h-4 w-px bg-gray-200 mx-0.5 shrink-0" />
            <button
              type="button"
              onClick={() => {
                setLeftPaneOpen(true);
                setOrchestrationNavTab('fleet');
              }}
              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md border border-gray-200 bg-gray-50 text-[11px] font-medium text-gray-700 hover:bg-gray-100 whitespace-nowrap transition-colors"
              title="Inspect connected MCP/CLI agents, scopes, leases, and audit activity (3)"
            >
              <Bot className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
              <span>
                Fleet: {activeAgents.length} active
                {agentsPaused ? ' (Paused)' : ''}
              </span>
            </button>

            {canManagePolicy && (
              <button
                type="button"
                disabled={updatePolicy.isPending}
                onClick={() =>
                  void updatePolicy.mutateAsync({ agents_paused: !agentsPaused }).catch(() => {
                    // Server 403/network errors handled gracefully without unhandled rejection
                  })
                }
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium whitespace-nowrap disabled:opacity-50 transition-colors ${
                  agentsPaused
                    ? 'bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700'
                    : 'bg-white text-red-600 border-red-200 hover:bg-red-50'
                }`}
                title={
                  agentsPaused
                    ? 'Resume agent write access across this project'
                    : 'Immediately pause all agent writes (returns 423 Locked to MCP/CLI clients)'
                }
              >
                {agentsPaused ? (
                  <>
                    <PlayCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>Resume All</span>
                  </>
                ) : (
                  <>
                    <PauseCircle className="w-3.5 h-3.5 shrink-0" />
                    <span>Pause All</span>
                  </>
                )}
              </button>
            )}

            {canEdit && (
              <button
                type="button"
                onClick={onOpenAgentsMd}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-gray-200 bg-white text-[11px] font-medium text-gray-700 hover:bg-gray-50 whitespace-nowrap transition-colors"
                title="Edit project AGENTS.md standing rules for external AI agents"
              >
                <BookOpen className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                <span>AGENTS.md</span>
              </button>
            )}
          </>
        )}

        <button
          type="button"
          onClick={onOpenShortcutsHelp}
          className="inline-flex items-center justify-center p-1.5 rounded-md border border-gray-200 bg-white text-gray-500 hover:text-gray-800 hover:bg-gray-50 transition-colors"
          title="Orchestration keyboard shortcuts (?)"
          aria-label="Orchestration keyboard shortcuts"
        >
          <Keyboard className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};
