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
  Copy,
  Download,
  Link2,
  Loader2,
  LogOut,
  X,
  Code2,
  Columns2,
  FileText,
  Terminal as TerminalIcon,
} from 'lucide-react';
import type { CalmnessMode, Principal, Project } from '@colatex/shared';
import { apiClient } from '../api/client';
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
  onSignOut: () => void | Promise<void>;
}

export const TopWorkspaceBar: React.FC<TopWorkspaceBarProps> = ({
  project,
  principals,
  presenceUsers,
  syncState,
  onBackToProjects,
  onQuickCheckpoint,
  onSignOut,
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

  const [shareOpen, setShareOpen] = useState(false);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);

  const caps = getCalmnessCapabilities(calmnessMode);
  const digestSummary = summarizeDigestItems(digestItems);

  const agents = principals.filter((p) => p.kind === 'agent' && p.status !== 'revoked');
  const activeAgents = agents.filter((a) => a.status === 'active');
  const humanPresence = presenceUsers.filter((u) => u.kind === 'human');
  const principalsById = new Map(principals.map((p) => [p.id, p]));

  const inviteCode =
    (project as Project & { invite_code?: string | null }).invite_code?.trim() || null;
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const inviteLink = inviteCode
    ? `${origin}/?project=${encodeURIComponent(project.id)}&invite=${encodeURIComponent(inviteCode)}`
    : `${origin}/?project=${encodeURIComponent(project.id)}`;

  const handleCopyInviteLink = async () => {
    try {
      await navigator.clipboard.writeText(inviteLink);
      setCopiedInvite(true);
      setTimeout(() => setCopiedInvite(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleCopyInviteCode = async () => {
    if (!inviteCode) return;
    try {
      await navigator.clipboard.writeText(inviteCode);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleExportZip = async () => {
    if (downloadingZip) return;
    setDownloadingZip(true);
    setExportError(null);
    try {
      await apiClient.downloadProjectZip(project.id, project.name);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to export .zip';
      setExportError(msg);
      setTimeout(() => setExportError(null), 4000);
    } finally {
      setDownloadingZip(false);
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
          onClick={() => void handleExportZip()}
          disabled={downloadingZip}
          className="hidden md:inline-flex items-center gap-1 px-2 py-1 rounded-md border border-gray-200 text-[11px] text-gray-600 hover:bg-gray-50 hover:text-gray-900 disabled:opacity-60 transition-colors"
          title={exportError ? `Export failed: ${exportError}` : 'Export full project as .zip archive'}
        >
          {downloadingZip ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-600" />
          ) : (
            <Download className="w-3.5 h-3.5 text-gray-500" />
          )}
          {downloadingZip ? 'Exporting...' : exportError ? 'Export Failed' : 'Export .zip'}
        </button>

        <div className="relative">
          <button
            type="button"
            onClick={() => setShareOpen((v) => !v)}
            className={`hidden md:inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] transition-colors ${
              shareOpen
                ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200 font-medium'
                : 'text-gray-500 hover:bg-gray-100 hover:text-gray-800'
            }`}
            title="Share invite link & code with co-authors"
          >
            <Link2 className="w-3.5 h-3.5" />
            Share
          </button>

          {shareOpen && (
            <div className="absolute left-0 top-full mt-2 w-80 sm:w-96 bg-white rounded-xl border border-gray-200 shadow-lg p-3.5 z-50 space-y-3 select-text">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-gray-900">Invite Co-Authors</span>
                <button
                  type="button"
                  onClick={() => setShareOpen(false)}
                  className="p-0.5 rounded text-gray-400 hover:text-gray-700"
                  aria-label="Close share popover"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="space-y-1">
                <span className="block text-[10px] font-medium uppercase tracking-wide text-gray-500">
                  1-Click Invite Link
                </span>
                <div className="flex items-center gap-1.5">
                  <input
                    readOnly
                    value={inviteLink}
                    onFocus={(e) => e.currentTarget.select()}
                    className="flex-1 min-w-0 rounded-md border border-gray-300 bg-gray-50 px-2 py-1 text-[11px] font-mono text-gray-800"
                  />
                  <button
                    type="button"
                    onClick={() => void handleCopyInviteLink()}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-600 text-white text-[11px] font-medium hover:bg-indigo-700 shrink-0"
                  >
                    {copiedInvite ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                    {copiedInvite ? 'Copied' : 'Copy Link'}
                  </button>
                </div>
              </div>

              {inviteCode && (
                <div className="space-y-1">
                  <span className="block text-[10px] font-medium uppercase tracking-wide text-gray-500">
                    Invite Code
                  </span>
                  <div className="flex items-center justify-between gap-2 rounded-md border border-gray-200 bg-gray-50 px-2.5 py-1.5">
                    <code className="text-xs font-mono font-semibold text-gray-900 truncate">
                      {inviteCode}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopyInviteCode()}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-gray-300 bg-white text-[11px] text-gray-700 hover:bg-gray-100 shrink-0"
                    >
                      {copiedCode ? (
                        <Check className="w-3 h-3 text-emerald-600" />
                      ) : (
                        <Copy className="w-3 h-3" />
                      )}
                      {copiedCode ? 'Copied' : 'Copy Code'}
                    </button>
                  </div>
                </div>
              )}

              <p className="text-[11px] text-gray-500 leading-snug">
                Share the Invite Link or <code className="font-mono">inv_...</code> code (not{' '}
                <code className="font-mono">prj_...</code>) with collaborators.
              </p>
            </div>
          )}
        </div>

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
          title={
            daemon.compileBackend === 'hub_server'
              ? 'Compiling on Hub server (zero local install). Start colatex daemon anytime for local compiling.'
              : 'Local compiler status (colatex daemon @ 127.0.0.1:47821)'
          }
        >
          <Circle
            className={`w-2 h-2 fill-current ${
              daemon.status === 'disconnected'
                ? 'text-gray-400'
                : errorCount > 0
                  ? 'text-red-500'
                  : daemon.status === 'compiling'
                    ? 'text-amber-500 animate-pulse'
                    : daemon.compileBackend === 'hub_server'
                      ? 'text-indigo-500'
                      : 'text-emerald-500'
            }`}
          />
          <span className="hidden md:inline">
            {daemon.status === 'disconnected'
              ? 'Compiler Offline'
              : daemon.status === 'pna_blocked'
                ? 'Daemon Blocked'
                : daemon.status === 'compiling'
                  ? daemon.stageLabel ?? 'Compiling...'
                  : errorCount > 0
                    ? `${errorCount} Error${errorCount === 1 ? '' : 's'}`
                    : `${daemon.compileBackend === 'hub_server' ? 'Hub' : 'Local'} · ${daemon.engineName}${daemon.lastCompileCached ? ` · Cached · ${daemon.lastCompileMs ?? 0}ms` : daemon.lastCompileMs !== null ? ` · ${(daemon.lastCompileMs / 1000).toFixed(1)}s` : ''}${daemon.pageCount ? ` · ${daemon.pageCount}p` : ''}`}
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

        {/* Compact Sign Out button */}
        <button
          type="button"
          onClick={() => void onSignOut()}
          className="p-1.5 rounded-md text-gray-500 hover:bg-gray-100 hover:text-gray-900 transition-colors"
          title="Sign out"
          aria-label="Sign out"
        >
          <LogOut className="w-4 h-4" />
        </button>
      </div>
    </header>
  );
};
