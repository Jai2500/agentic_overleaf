import React, { useEffect, useRef, useState } from 'react';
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
  MoreHorizontal,
  X,
  Code2,
  Columns2,
  FileText,
  Feather,
  PenLine,
  Layers,
  Terminal as TerminalIcon,
} from 'lucide-react';
import type { CalmnessMode, Principal, Project } from '@colatex/shared';
import { apiClient } from '../api/client';
import {
  formatPresenceTooltip,
  type AwarenessPresenceUser,
  type SyncConnectionState,
} from '../stores/yjsManager';
import { useWorkspaceStore, type WorkspaceViewMode } from '../stores/workspaceStore';
import {
  CALMNESS_MODES,
  CALMNESS_MODE_ORDER,
  getCalmnessCapabilities,
  summarizeDigestItems,
} from '../stores/calmness';
import { PrincipalAvatar, getPrincipalAvatarUrl } from './PrincipalBadge';
import { ThemePicker } from './ThemePicker';

const CALMNESS_MODE_ICONS: Record<CalmnessMode, React.ComponentType<{ className?: string }>> = {
  focus: Feather,
  co_writing: PenLine,
  review_orchestration: Layers,
};

interface TopWorkspaceBarProps {
  project: Project;
  principals: Principal[];
  presenceUsers: AwarenessPresenceUser[];
  syncState: SyncConnectionState;
  onBackToProjects: () => void;
  onQuickCheckpoint: () => void;
  onOpenAgentsMd?: () => void;
  onJumpToUser?: (user: AwarenessPresenceUser) => void;
}

export const TopWorkspaceBar: React.FC<TopWorkspaceBarProps> = ({
  project,
  principals,
  presenceUsers,
  syncState,
  onBackToProjects,
  onQuickCheckpoint,
  onOpenAgentsMd,
  onJumpToUser,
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

  const [projectActionsOpen, setProjectActionsOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const projectActionsRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!projectActionsOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (projectActionsRef.current && !projectActionsRef.current.contains(e.target as Node)) {
        setProjectActionsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setProjectActionsOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [projectActionsOpen]);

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
      setProjectActionsOpen(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to export .zip';
      setExportError(msg);
      setTimeout(() => setExportError(null), 5000);
    } finally {
      setDownloadingZip(false);
    }
  };

  const errorCount = daemon.diagnostics.filter((d) => d.severity === 'error').length;

  const compilerTooltip = (() => {
    if (daemon.status === 'disconnected') {
      return 'Compiler offline — start local colatex daemon or enable Hub compiler';
    }
    if (daemon.status === 'pna_blocked') {
      return 'Local daemon blocked by browser Private Network Access (PNA)';
    }
    const backendLabel =
      daemon.compileBackend === 'hub_server'
        ? 'Hub server compiler (zero local install)'
        : 'Local daemon compiler (127.0.0.1:47821)';
    const parts: string[] = [backendLabel, daemon.engineName];
    if (daemon.status === 'compiling') {
      parts.push(daemon.stageLabel ?? 'Compiling…');
    } else if (daemon.lastCompileCached) {
      parts.push(`Cached (${daemon.lastCompileMs ?? 0}ms)`);
    } else if (daemon.lastCompileMs !== null) {
      parts.push(`${(daemon.lastCompileMs / 1000).toFixed(1)}s`);
    }
    if (daemon.pageCount) {
      parts.push(`${daemon.pageCount}p`);
    }
    if (errorCount > 0) {
      parts.push(`${errorCount} error${errorCount === 1 ? '' : 's'}`);
    }
    return parts.join(' · ');
  })();

  return (
    <header className="h-12 bg-white border-b border-gray-200 px-3 flex items-center justify-between gap-2 shrink-0 select-none relative z-20">
      {/* Left: Pane toggles + Project Breadcrumb + Project Actions + Share */}
      <div className="flex-1 min-w-0 flex items-center justify-start gap-1.5">
        <button
          type="button"
          onClick={() => setLeftPaneOpen(!leftPaneOpen)}
          className={`p-1.5 rounded-md transition-colors shrink-0 ${
            leftPaneOpen ? 'bg-gray-100 text-gray-800' : 'text-gray-500 hover:bg-gray-100'
          }`}
          title="Toggle Files & Outline"
        >
          <PanelLeft className="w-4 h-4" />
        </button>

        <button
          type="button"
          onClick={onBackToProjects}
          className="inline-flex items-center gap-1.5 text-gray-600 hover:text-indigo-700 text-xs font-medium whitespace-nowrap shrink-0"
          title="Back to project list"
        >
          <BookOpen className="w-4 h-4 text-indigo-600 shrink-0" />
          <span className="hidden sm:inline" style={{ fontFamily: 'var(--font-serif)' }}>
            CoLaTeX
          </span>
        </button>

        <span className="text-gray-300 shrink-0">/</span>
        <h1 className="text-sm font-semibold text-gray-900 truncate max-w-[140px] md:max-w-[200px]">
          {project.name}
        </h1>

        {/* Compact Project Actions Dropdown (Checkpoint & Export .zip) */}
        <div ref={projectActionsRef} className="relative shrink-0">
          <button
            type="button"
            onClick={() => {
              setShareOpen(false);
              setProjectActionsOpen((v) => !v);
            }}
            aria-haspopup="menu"
            aria-expanded={projectActionsOpen}
            aria-label="Project actions"
            className={`inline-flex items-center justify-center p-1.5 rounded-md border text-[11px] whitespace-nowrap shrink-0 transition-colors ${
              projectActionsOpen
                ? 'bg-indigo-50 border-indigo-200 text-indigo-700'
                : 'border-gray-200 text-gray-600 hover:bg-gray-100 hover:text-gray-900'
            }`}
            title="Project actions: AGENTS.md, Checkpoint & Export .zip"
          >
            {downloadingZip ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-600" />
            ) : (
              <MoreHorizontal className="w-3.5 h-3.5" />
            )}
          </button>

          {projectActionsOpen && (
            <div
              role="menu"
              style={{
                backgroundColor: 'var(--cx-surface)',
                borderColor: 'var(--cx-border-strong)',
                color: 'var(--cx-text)',
              }}
              className="absolute left-0 top-full mt-1.5 w-64 rounded-xl border shadow-lg p-1.5 z-50 space-y-0.5"
            >
              {onOpenAgentsMd && (
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setProjectActionsOpen(false);
                    onOpenAgentsMd();
                  }}
                  className="w-full text-left flex items-start gap-2.5 px-2.5 py-2 rounded-lg hover:bg-gray-100 transition-colors"
                >
                  <Bot className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <div className="text-xs font-medium leading-tight" style={{ color: 'var(--cx-text)' }}>
                      AGENTS.md (Agent Rules)
                    </div>
                    <div className="text-[10.5px] leading-snug mt-0.5" style={{ color: 'var(--cx-text-muted)' }}>
                      Templates, cross-project copy &amp; default rules
                    </div>
                  </div>
                </button>
              )}

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setProjectActionsOpen(false);
                  onQuickCheckpoint();
                }}
                className="w-full text-left flex items-start gap-2.5 px-2.5 py-2 rounded-lg hover:bg-gray-100 transition-colors"
              >
                <BookmarkCheck className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="text-xs font-medium leading-tight" style={{ color: 'var(--cx-text)' }}>
                    Save Checkpoint
                  </div>
                  <div className="text-[10.5px] leading-snug mt-0.5" style={{ color: 'var(--cx-text-muted)' }}>
                    Auto-checkpoints also run on idle
                  </div>
                </div>
              </button>

              <button
                type="button"
                role="menuitem"
                disabled={downloadingZip}
                onClick={() => void handleExportZip()}
                className="w-full text-left flex items-start gap-2.5 px-2.5 py-2 rounded-lg hover:bg-gray-100 disabled:opacity-60 transition-colors"
              >
                {downloadingZip ? (
                  <Loader2 className="w-4 h-4 animate-spin text-indigo-600 shrink-0 mt-0.5" />
                ) : (
                  <Download className="w-4 h-4 text-gray-500 shrink-0 mt-0.5" />
                )}
                <div className="min-w-0">
                  <div className="text-xs font-medium leading-tight" style={{ color: 'var(--cx-text)' }}>
                    {downloadingZip ? 'Exporting .zip…' : 'Export .zip'}
                  </div>
                  <div className="text-[10.5px] leading-snug mt-0.5" style={{ color: 'var(--cx-text-muted)' }}>
                    Download full manuscript &amp; figures
                  </div>
                </div>
              </button>

              {exportError && (
                <div className="mx-1.5 mt-1 rounded-md bg-red-50 border border-red-200 px-2 py-1.5 text-[11px] text-red-700">
                  {exportError}
                </div>
              )}
            </div>
          )}
        </div>

        <div className="relative shrink-0">
          <button
            type="button"
            onClick={() => {
              setProjectActionsOpen(false);
              setShareOpen((v) => !v);
            }}
            className={`hidden md:inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] whitespace-nowrap shrink-0 transition-colors ${
              shareOpen
                ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200 font-medium'
                : 'text-gray-500 hover:bg-gray-100 hover:text-gray-800'
            }`}
            title="Share invite link & code with co-authors"
          >
            <Link2 className="w-3.5 h-3.5 shrink-0" />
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
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-[11px] text-amber-800 whitespace-nowrap shrink-0">
            <WifiOff className="w-3 h-3 shrink-0" />
            Offline
          </span>
        )}
      </div>

      {/* Center: Calmness Mode Selector + Breakpoint Digest Pill */}
      <div className="shrink-0 flex items-center justify-center gap-2">
        <div
          className="inline-flex items-center rounded-lg bg-gray-100 p-0.5 border border-gray-200/80 shrink-0"
          role="group"
          aria-label="Calmness Mode"
        >
          {CALMNESS_MODE_ORDER.map((mode: CalmnessMode) => {
            const info = CALMNESS_MODES[mode];
            const Icon = CALMNESS_MODE_ICONS[mode];
            const active = calmnessMode === mode;
            return (
              <button
                key={mode}
                type="button"
                onClick={() => setCalmnessMode(mode)}
                aria-label={info.shortLabel}
                title={`${info.shortLabel} — ${info.description}`}
                className={`group inline-flex items-center px-2 py-1 rounded-md text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                  active
                    ? 'bg-white text-gray-900 shadow-xs'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span className="cx-expand-label">
                  <span className="cx-expand-label-inner">{info.shortLabel}</span>
                </span>
              </button>
            );
          })}
        </div>

        {/* Breakpoint-Batched Digest Pill */}
        {digestSummary.total > 0 && (
          <div className="relative shrink-0">
            <button
              type="button"
              onClick={() => setDigestPopoverOpen(!digestPopoverOpen)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-indigo-50 border border-indigo-200 text-[11px] font-medium text-indigo-800 hover:bg-indigo-100 whitespace-nowrap shrink-0 transition-colors"
            >
              <Bell className="w-3 h-3 shrink-0" />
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
      <div className="flex-1 min-w-0 flex items-center justify-end gap-2">
        {/* Presence Cluster */}
        {caps.showAgentPresence && (
          <div className="hidden md:flex items-center gap-1.5 pr-2 border-r border-gray-200">
            <div className="flex -space-x-1.5">
              {humanPresence.slice(0, 4).map((u) => {
                const tooltip = formatPresenceTooltip(u);
                return (
                  <button
                    key={u.principalId}
                    type="button"
                    onClick={() => onJumpToUser?.(u)}
                    title={tooltip}
                    aria-label={tooltip}
                    className="rounded-full transition-shadow hover:ring-2 hover:ring-indigo-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 cursor-pointer"
                  >
                    <PrincipalAvatar
                      kind="human"
                      displayName={u.displayName}
                      color={u.color}
                      size="sm"
                    />
                  </button>
                );
              })}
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
            aria-label={agents.length > 0 ? 'Add Agent' : 'Connect Agent'}
            className={`group inline-flex items-center px-2 py-1 rounded-md text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              agents.length > 0
                ? 'border border-indigo-200 bg-indigo-50/70 text-indigo-800 hover:bg-indigo-100'
                : 'border border-gray-200 bg-white text-gray-600 hover:bg-gray-50 hover:text-gray-900'
            }`}
            title="Connect an external agent (MCP, CLI Worktree, or REST/SSE)"
          >
            <Bot className="w-3.5 h-3.5 shrink-0" />
            <span className="cx-expand-label">
              <span className="cx-expand-label-inner">
                {agents.length > 0 ? '+ Agent' : 'Connect Agent'}
              </span>
            </span>
          </button>
        )}

        {/* Compact Compiler Status Pill (full engine/time/page details in tooltip) */}
        <button
          type="button"
          onClick={() => setDiagnosticsDrawerOpen(true)}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors ${
            daemon.status === 'disconnected' || daemon.status === 'pna_blocked'
              ? 'border-gray-200 bg-gray-50 text-gray-600 hover:bg-gray-100'
              : errorCount > 0
                ? 'border-red-200 bg-red-50 text-red-700'
                : daemon.status === 'compiling'
                  ? 'border-amber-200 bg-amber-50 text-amber-800'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-800'
          }`}
          title={compilerTooltip}
        >
          <Circle
            className={`w-2 h-2 fill-current shrink-0 ${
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
              ? 'Offline'
              : daemon.status === 'pna_blocked'
                ? 'Blocked'
                : daemon.status === 'compiling'
                  ? 'Compiling…'
                  : errorCount > 0
                    ? `${errorCount} Error${errorCount === 1 ? '' : 's'}`
                    : daemon.compileBackend === 'hub_server'
                      ? 'Hub'
                      : 'Local'}
          </span>
        </button>

        {/* View Mode Segmented Toggle: Editor | Split | PDF */}
        <div
          className="inline-flex items-center rounded-lg bg-gray-100 p-0.5 border border-gray-200/80 shrink-0"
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
                aria-label={opt.title}
                className={`group inline-flex items-center px-2 py-1 rounded-md text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors ${
                  active
                    ? 'bg-white text-gray-900 shadow-xs'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5 shrink-0" />
                <span className="cx-expand-label">
                  <span className="cx-expand-label-inner">{opt.label}</span>
                </span>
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
