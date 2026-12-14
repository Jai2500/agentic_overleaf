import React, { useState } from 'react';
import {
  BookOpen,
  PanelLeft,
  BookmarkCheck,
  Bell,
  Bot,
  Circle,
  WifiOff,
  Check,
  Link2,
  X,
  Code2,
  Columns2,
  FileText,
  Terminal as TerminalIcon,
} from 'lucide-react';
import type { CalmnessMode, Principal, Project } from '@colatex/shared';
import type { AwarenessPresenceUser, SyncConnectionState } from '../stores/yjsManager';
import { useWorkspaceStore, type WorkspaceViewMode } from '../stores/workspaceStore';
import {
  CALMNESS_MODES,
  CALMNESS_MODE_ORDER,
  getCalmnessCapabilities,
  summarizeDigestItems,
} from '../stores/calmness';
import { PrincipalAvatar, getPrincipalAvatarUrl } from './PrincipalBadge';
import { ThemePicker } from './ThemePicker';

interface TopWorkspaceBarProps {
  project: Project;
  principals: Principal[];
  presenceUsers: AwarenessPresenceUser[];
  syncState: SyncConnectionState;
  onBackToProjects: () => void;
  onQuickCheckpoint: () => void;
}

export const TopWorkspaceBar: React.FC<TopWorkspaceBarProps> = ({
  project,
  principals,
  presenceUsers,
  syncState,
  onBackToProjects,
  onQuickCheckpoint,
}) => {
  const leftPaneOpen = useWorkspaceStore((s) => s.leftPaneOpen);
  const setLeftPaneOpen = useWorkspaceStore((s) => s.setLeftPaneOpen);
  const viewMode = useWorkspaceStore((s) => s.viewMode);
  const setViewMode = useWorkspaceStore((s) => s.setViewMode);
  const calmnessMode = useWorkspaceStore((s) => s.calmnessMode);
  const setCalmnessMode = useWorkspaceStore((s) => s.setCalmnessMode);
  const digestItems = useWorkspaceStore((s) => s.digestItems);
  const digestPopoverOpen = useWorkspaceStore((s) => s.digestPopoverOpen);
  const setDigestPopoverOpen = useWorkspaceStore((s) => s.setDigestPopoverOpen);
  const clearDigest = useWorkspaceStore((s) => s.clearDigest);
  const openDrawerTab = useWorkspaceStore((s) => s.openDrawerTab);
  const setConnectAgentModalOpen = useWorkspaceStore((s) => s.setConnectAgentModalOpen);
  const setDiagnosticsDrawerOpen = useWorkspaceStore((s) => s.setDiagnosticsDrawerOpen);
  const terminalDrawerOpen = useWorkspaceStore((s) => s.terminalDrawerOpen);
  const setTerminalDrawerOpen = useWorkspaceStore((s) => s.setTerminalDrawerOpen);
  const daemon = useWorkspaceStore((s) => s.daemon);

  const [copiedInvite, setCopiedInvite] = useState(false);

  const caps = getCalmnessCapabilities(calmnessMode);
  const digestSummary = summarizeDigestItems(digestItems);

  const agents = principals.filter((p) => p.kind === 'agent' && p.status !== 'revoked');
  const activeAgents = agents.filter((a) => a.status === 'active');
  const humanPresence = presenceUsers.filter((u) => u.kind === 'human');
  const principalsById = new Map(principals.map((p) => [p.id, p]));

  const handleCopyInvite = async () => {
    const url = `${window.location.origin}/?project=${encodeURIComponent(project.id)}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedInvite(true);
      setTimeout(() => setCopiedInvite(false), 1800);
    } catch {
      // ignore
    }
  };

  const errorCount = daemon.diagnostics.filter((d) => d.severity === 'error').length;

  return (
    <header className="h-12 bg-white border-b border-gray-200 px-3 flex items-center justify-between gap-2 shrink-0 select-none relative z-20">
      {/* Left: Pane toggles + Project Breadcrumb + Checkpoint */}
      <div className="flex items-center gap-2 min-w-0">
        <button
          type="button"
          onClick={() => setLeftPaneOpen(!leftPaneOpen)}
          className={`p-1.5 rounded-md transition-colors ${
            leftPaneOpen ? 'bg-gray-100 text-gray-800' : 'text-gray-500 hover:bg-gray-100'
          }`}
          title="Toggle Files & Outline"
        >
          <PanelLeft className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={onBackToProjects}
          className="inline-flex items-center gap-1.5 text-gray-600 hover:text-indigo-700 text-xs font-medium"
          title="Back to project list"
        >
          <BookOpen className="w-4 h-4 text-indigo-600" />
          <span className="hidden sm:inline" style={{ fontFamily: 'var(--font-serif)' }}>
            CoLaTeX
          </span>
        </button>

        <span className="text-gray-300">/</span>
        <h1 className="text-sm font-semibold text-gray-900 truncate max-w-[180px] md:max-w-[240px]">
          {project.name}
        </h1>

        <button
          type="button"
          onClick={onQuickCheckpoint}
          className="hidden md:inline-flex items-center gap-1 px-2 py-1 rounded-md border border-gray-200 text-[11px] text-gray-600 hover:bg-gray-50 hover:text-gray-900"
          title="Save a named revision checkpoint"
        >
          <BookmarkCheck className="w-3.5 h-3.5 text-indigo-600" />
          Checkpoint
        </button>

        <button
          type="button"
          onClick={() => void handleCopyInvite()}
          className="hidden lg:inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] text-gray-500 hover:bg-gray-100 hover:text-gray-800"
          title="Copy project share URL"
        >
          {copiedInvite ? (
            <Check className="w-3.5 h-3.5 text-emerald-600" />
          ) : (
            <Link2 className="w-3.5 h-3.5" />
          )}
          {copiedInvite ? 'Copied' : 'Share'}
        </button>

        {syncState === 'offline' && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-[11px] text-amber-800">
            <WifiOff className="w-3 h-3" />
            Offline (local cache)
          </span>
        )}
      </div>

      {/* Center: Calmness Mode Selector + Breakpoint Digest Pill */}
      <div className="flex items-center gap-2">
        <div
          className="inline-flex items-center rounded-lg bg-gray-100 p-0.5 border border-gray-200/80"
          role="group"
          aria-label="Calmness Mode"
        >
          {CALMNESS_MODE_ORDER.map((mode: CalmnessMode) => {
            const info = CALMNESS_MODES[mode];
            const active = calmnessMode === mode;
            return (
              <button
                key={mode}
                type="button"
                onClick={() => setCalmnessMode(mode)}
                title={info.description}
                className={`px-2.5 py-1 rounded-md text-[11px] font-medium transition-all ${
                  active
                    ? 'bg-white text-gray-900 shadow-xs'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
              >
                {info.shortLabel}
              </button>
            );
          })}
        </div>

        {/* Breakpoint-Batched Digest Pill */}
        {digestSummary.total > 0 && (
          <div className="relative">
            <button
              type="button"
              onClick={() => setDigestPopoverOpen(!digestPopoverOpen)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-indigo-50 border border-indigo-200 text-[11px] font-medium text-indigo-800 hover:bg-indigo-100 transition-colors"
            >
              <Bell className="w-3 h-3" />
              <span>{digestSummary.headline}</span>
            </button>

            {digestPopoverOpen && (
              <div className="absolute right-0 mt-2 w-80 bg-white rounded-xl border border-gray-200 shadow-lg p-3 space-y-2.5 z-50">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-gray-900">
                    Breakpoint Digest ({digestSummary.total})
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={clearDigest}
                      className="text-[11px] text-indigo-600 hover:underline"
                    >
                      Mark read
                    </button>
                    <button
                      type="button"
                      onClick={() => setDigestPopoverOpen(false)}
                      className="text-gray-400 hover:text-gray-600"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
                <div className="max-h-60 overflow-y-auto divide-y divide-gray-100">
                  {digestItems.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        if (calmnessMode === 'focus') setCalmnessMode('co_writing');
                        openDrawerTab(item.targetTab);
                        setDigestPopoverOpen(false);
                      }}
                      className="w-full text-left py-2 px-1 hover:bg-gray-50 rounded transition-colors"
                    >
                      <div className="text-xs font-medium text-gray-900 truncate">{item.title}</div>
                      <div className="text-[11px] text-gray-500 truncate">{item.detail}</div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Right: Presence Cluster, Connect Agent (Zero-Agent friendly), Compiler Pill */}
      <div className="flex items-center gap-2 shrink-0">
        {/* Presence Cluster */}
        {caps.showAgentPresence && (
          <div className="hidden xl:flex items-center gap-1.5 pr-2 border-r border-gray-200">
            <div className="flex -space-x-1.5">
              {humanPresence.slice(0, 4).map((u) => (
                <PrincipalAvatar
                  key={u.principalId}
                  kind="human"
                  displayName={u.displayName}
                  color={u.color}
                  size="sm"
                  title={`${u.displayName} (online)`}
                />
              ))}
            </div>
            {/* Only show agent squircle cluster when 1+ agents are connected (Zero-Agent Parity!) */}
            {activeAgents.length > 0 && (
              <button
                type="button"
                onClick={() => openDrawerTab('agents')}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-slate-300 bg-slate-50 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                title={activeAgents
                  .map((a) => {
                    const owner = a.owner_user_id ? principalsById.get(a.owner_user_id) : null;
                    return `${a.display_name} · ${owner?.display_name ?? 'Owner'}`;
                  })
                  .join(', ')}
              >
                <span className="flex items-center -space-x-1">
                  {activeAgents.slice(0, 3).map((agent) => (
                    <PrincipalAvatar
                      key={agent.id}
                      kind="agent"
                      displayName={agent.display_name}
                      color={agent.avatar_color}
                      avatarUrl={getPrincipalAvatarUrl(agent)}
                      harnessHint={agent.harness_hint}
                      size="xs"
                    />
                  ))}
                </span>
                <span className="px-0.5">{activeAgents.length}</span>
              </button>
            )}
          </div>
        )}

        {/* Connect Agent button — subtle when zero agents, highlighted badge when agents active */}
        {calmnessMode !== 'focus' && (
          <button
            type="button"
            onClick={() => setConnectAgentModalOpen(true)}
            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
              agents.length > 0
                ? 'border border-indigo-200 bg-indigo-50/70 text-indigo-800 hover:bg-indigo-100'
                : 'border border-gray-200 bg-white text-gray-600 hover:bg-gray-50 hover:text-gray-900'
            }`}
            title="Connect an external agent (MCP, CLI Worktree, or REST/SSE)"
          >
            <Bot className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">{agents.length > 0 ? '+ Agent' : 'Connect Agent'}</span>
          </button>
        )}

        {/* Local Compiler Status Pill */}
        <button
          type="button"
          onClick={() => setDiagnosticsDrawerOpen(true)}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-medium transition-colors ${
            daemon.status === 'disconnected' || daemon.status === 'pna_blocked'
              ? 'border-gray-200 bg-gray-50 text-gray-600 hover:bg-gray-100'
              : errorCount > 0
                ? 'border-red-200 bg-red-50 text-red-700'
                : daemon.status === 'compiling'
                  ? 'border-amber-200 bg-amber-50 text-amber-800'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-800'
          }`}
          title="Local compiler status (colatex daemon @ 127.0.0.1:47821)"
        >
          <Circle
            className={`w-2 h-2 fill-current ${
              daemon.status === 'disconnected'
                ? 'text-gray-400'
                : errorCount > 0
                  ? 'text-red-500'
                  : daemon.status === 'compiling'
                    ? 'text-amber-500 animate-pulse'
                    : 'text-emerald-500'
            }`}
          />
          <span className="hidden md:inline">
            {daemon.status === 'disconnected'
              ? 'Daemon Offline'
              : daemon.status === 'pna_blocked'
                ? 'Daemon Blocked'
                : daemon.status === 'compiling'
                  ? daemon.stageLabel ?? 'Compiling...'
                  : errorCount > 0
                    ? `${errorCount} Error${errorCount === 1 ? '' : 's'}`
                    : `Local TeX${daemon.lastCompileMs ? ` · ${(daemon.lastCompileMs / 1000).toFixed(1)}s` : ''}${daemon.pageCount ? ` · ${daemon.pageCount}p` : ''}`}
          </span>
        </button>

        {/* View Mode Segmented Toggle: Editor | Split | PDF */}
        <div
          className="inline-flex items-center rounded-lg bg-gray-100 p-0.5 border border-gray-200/80"
          role="group"
          aria-label="Workspace view mode"
        >
          {(
            [
              { id: 'editor_only', label: 'Editor', icon: Code2, title: 'Editor only' },
              { id: 'split', label: 'Split', icon: Columns2, title: 'Split Editor & PDF' },
              { id: 'pdf_only', label: 'PDF', icon: FileText, title: 'PDF only' },
            ] as Array<{
              id: WorkspaceViewMode;
              label: string;
              icon: React.ComponentType<{ className?: string }>;
              title: string;
            }>
          ).map((opt) => {
            const Icon = opt.icon;
            const active = viewMode === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => setViewMode(opt.id)}
                title={opt.title}
                className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium transition-all ${
                  active
                    ? 'bg-white text-gray-900 shadow-xs'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span className="hidden lg:inline">{opt.label}</span>
              </button>
            );
          })}
        </div>

        {/* Subtle Opt-In Local Agent Terminal Toggle */}
        <button
          type="button"
          onClick={() => setTerminalDrawerOpen(!terminalDrawerOpen)}
          className={`relative p-1.5 rounded-md transition-colors ${
            terminalDrawerOpen
              ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200'
              : 'text-gray-500 hover:bg-gray-100 hover:text-gray-900'
          }`}
          title={
            daemon.terminalEnabled
              ? 'Local Agent Terminal (Ctrl+`) — live PTY ready'
              : 'Local Agent Terminal (Ctrl+`) — opt-in via --enable-terminal'
          }
          aria-label="Toggle local agent terminal"
        >
          <TerminalIcon className="w-4 h-4" />
          {daemon.terminalEnabled && (
            <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-emerald-500" />
          )}
        </button>

        <ThemePicker />
      </div>
    </header>
  );
};
