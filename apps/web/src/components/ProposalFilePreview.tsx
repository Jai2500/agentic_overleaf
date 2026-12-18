import React, { Suspense, useMemo, useState } from 'react';
import {
  FilePlus2,
  FileCode2,
  FileX2,
  Image as ImageIcon,
  Layers,
  ScanEye,
  Check,
  X,
  Lock,
  AlertTriangle,
  GitMerge,
} from 'lucide-react';
import type { DocumentFile, ProjectMemberRole, Proposal, TrackChangeOverlap } from '@colatex/shared';
import { useQueryClient } from '@tanstack/react-query';
import {
  useWorkspaceStore,
  type ProposalPreviewTab,
} from '../stores/workspaceStore';
import { getRoleCapabilities } from '../stores/permissions';
import {
  ApiClientError,
  apiClient,
} from '../api/client';
import {
  queryKeys,
  useMergeProposal,
  useProposalDetail,
  useRejectProposal,
} from '../api/queries';
import { buildProposalPreview } from '../api/daemon';
import {
  computeLineDiff,
  extractExpectedMergedHashes,
  isProposalAllNoOp,
  resolveProposalFileDiffView,
  type ProposalDiffLens,
} from '../features/lineDiff';
const BinaryAssetViewer = React.lazy(() =>
  import('./BinaryAssetViewer').then((m) => ({ default: m.BinaryAssetViewer })),
);

interface ProposalFilePreviewProps {
  projectId: string;
  currentUserRole?: ProjectMemberRole;
  tab: ProposalPreviewTab;
  proposal?: Proposal | null;
}

export const ProposalFilePreview: React.FC<ProposalFilePreviewProps> = ({
  projectId,
  currentUserRole,
  tab,
  proposal,
}) => {
  const { canEdit } = getRoleCapabilities(currentUserRole);
  const qc = useQueryClient();
  const setProposalPreview = useWorkspaceStore((s) => s.setProposalPreview);
  const closeProposalFileTab = useWorkspaceStore((s) => s.closeProposalFileTab);
  const closeProposalTabsForProposal = useWorkspaceStore((s) => s.closeProposalTabsForProposal);
  const setClashResolverProposalId = useWorkspaceStore((s) => s.setClashResolverProposalId);
  const setInspectedProposalId = useWorkspaceStore((s) => s.setInspectedProposalId);
  const openDrawerTab = useWorkspaceStore((s) => s.openDrawerTab);

  const detailQuery = useProposalDetail(projectId, tab.proposalId);
  const mergeProposal = useMergeProposal(projectId);
  const rejectProposal = useRejectProposal(projectId);

  const [textView, setTextView] = useState<'full' | 'diff'>(
    tab.changeKind === 'added' ? 'full' : 'diff',
  );
  const [preferredLens, setPreferredLens] = useState<ProposalDiffLens | undefined>(undefined);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [pendingOverlaps, setPendingOverlaps] = useState<TrackChangeOverlap[] | null>(null);

  const activeProposal = detailQuery.data ?? proposal ?? null;
  const isOpen =
    activeProposal?.status === 'open' || activeProposal?.status === 'draft';
  const isConflicted =
    activeProposal?.mergeability === 'conflicted' ||
    (detailQuery.data?.conflicts?.length ?? 0) > 0;
  const mergeWarnings = detailQuery.data?.merge_warnings ?? [];
  const blockingWarnings = mergeWarnings.filter((w) => w.severity === 'blocking');
  const advisoryWarnings = mergeWarnings.filter((w) => w.severity !== 'blocking');
  const allNoOp = !isConflicted && isProposalAllNoOp(detailQuery.data);

  const diffView = useMemo(() => {
    const fileDetail = detailQuery.data?.files?.[tab.filePath];
    if (fileDetail) {
      return resolveProposalFileDiffView(fileDetail, preferredLens, isConflicted);
    }
    const matchingHunks = (activeProposal?.hunks ?? []).filter(
      (h) => h.file_path === tab.filePath,
    );
    const baseText = matchingHunks.map((h) => h.base_text).join('\n');
    const proposedText = matchingHunks.map((h) => h.proposed_text).join('\n');
    return {
      lens: 'author_diff' as const,
      hasDrift: false,
      canToggleLens: false,
      oldText: baseText,
      newText: proposedText,
      fullPreviewText: proposedText,
      noOpMerge: false,
    };
  }, [detailQuery.data, activeProposal, tab.filePath, preferredLens, isConflicted]);

  const diffLines = useMemo(
    () => (tab.kind === 'text' ? computeLineDiff(diffView.oldText, diffView.newText, 1) : []),
    [tab.kind, diffView.oldText, diffView.newText],
  );

  const proposedLines = useMemo(() => {
    if (tab.kind !== 'text') return [];
    const normalized = diffView.fullPreviewText.replace(/\r\n?/g, '\n');
    return normalized.length === 0 ? [] : normalized.split('\n');
  }, [tab.kind, diffView.fullPreviewText]);

  const virtualAssetFile = useMemo<DocumentFile | null>(() => {
    if (tab.kind !== 'asset' || !tab.asset) return null;
    return {
      id: tab.id,
      project_id: projectId,
      path: tab.asset.path,
      kind: 'binary',
      mime_type: tab.asset.mime_type,
      yjs_doc_key: null,
      blob_sha256: tab.asset.blob_sha256,
      size_bytes: tab.asset.size_bytes,
      deleted_at: null,
      updated_at: activeProposal?.updated_at ?? new Date().toISOString(),
    };
  }, [tab, projectId, activeProposal?.updated_at]);

  const badge = (() => {
    if (tab.changeKind === 'deleted') {
      return {
        label: tab.kind === 'asset' ? 'PROPOSED DELETE FIGURE' : 'PROPOSED DELETE',
        cls: 'bg-red-100 text-red-800 border-red-200',
        icon: FileX2,
      };
    }
    if (tab.kind === 'asset') {
      return {
        label: tab.changeKind === 'added' ? 'PROPOSED FIGURE' : 'PROPOSED FIGURE UPDATE',
        cls:
          tab.changeKind === 'added'
            ? 'bg-emerald-100 text-emerald-900 border-emerald-200'
            : 'bg-indigo-100 text-indigo-900 border-indigo-200',
        icon: ImageIcon,
      };
    }
    if (tab.changeKind === 'added') {
      return {
        label: 'PROPOSED NEW FILE',
        cls: 'bg-emerald-100 text-emerald-900 border-emerald-200',
        icon: FilePlus2,
      };
    }
    return {
      label: 'PROPOSED EDIT',
      cls: 'bg-indigo-100 text-indigo-900 border-indigo-200',
      icon: FileCode2,
    };
  })();

  const BadgeIcon = badge.icon;

  const handleBuildPdf = async (mode: 'proposal_preview' | 'visual_diff') => {
    setActionError(null);
    const stateDaemon = useWorkspaceStore.getState().daemon;
    if (stateDaemon.status === 'disconnected') {
      setActionError('Start local colatex daemon to build Proposal PDF previews.');
      return;
    }
    setPreviewBusy(true);
    try {
      const report = await buildProposalPreview(
        stateDaemon.daemonUrl,
        tab.proposalId,
        stateDaemon.pairingToken,
        projectId,
      );
      setProposalPreview(tab.proposalId, report.page_count_delta ?? null, report.build_id, mode);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'PDF preview build failed');
    } finally {
      setPreviewBusy(false);
    }
  };

  const handleAcceptProposal = async (trackChangePolicy?: 'block_on_overlap' | 'mark_stale') => {
    setActionError(null);
    setActionNotice(null);
    setPendingOverlaps(null);
    if (activeProposal?.mergeability === 'conflicted') {
      setClashResolverProposalId(tab.proposalId);
      return;
    }
    try {
      const detail = detailQuery.data ?? (await apiClient.getProposal(projectId, tab.proposalId));
      const hasBlockingWarnings = (detail.merge_warnings ?? []).some(
        (w) => w.severity === 'blocking',
      );
      if (
        detail.mergeability === 'conflicted' ||
        (detail.conflicts?.length ?? 0) > 0 ||
        hasBlockingWarnings
      ) {
        setClashResolverProposalId(tab.proposalId);
        return;
      }
      const expectedMergedHashes = extractExpectedMergedHashes(detail) ?? {};
      await mergeProposal.mutateAsync({
        proposalId: tab.proposalId,
        input: {
          hunk_resolutions: {},
          ...(detail.live_head_vector ? { expected_live_head_vector: detail.live_head_vector } : {}),
          expected_merged_hashes: expectedMergedHashes,
          expected_proposal_revision: detail.revision_number,
          ...(detail.head_commit_oid ? { expected_head_commit_oid: detail.head_commit_oid } : {}),
          ...(trackChangePolicy ? { track_change_policy: trackChangePolicy } : {}),
        },
      });
      setInspectedProposalId(null);
      closeProposalTabsForProposal(tab.proposalId);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        if (err.code === 'merge_warnings_require_acknowledgement') {
          setClashResolverProposalId(tab.proposalId);
          return;
        }
        if (err.code === 'live_head_changed') {
          await qc.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
          await qc.invalidateQueries({
            queryKey: queryKeys.proposal(projectId, tab.proposalId),
          });
          const refreshed = await detailQuery.refetch();
          if (
            refreshed.data?.mergeability === 'conflicted' ||
            (refreshed.data?.conflicts?.length ?? 0) > 0 ||
            (refreshed.data?.merge_warnings ?? []).some((w) => w.severity === 'blocking')
          ) {
            setClashResolverProposalId(tab.proposalId);
          } else {
            setActionNotice(
              'Manuscript updated while reviewing — refreshed Merge Preview. Review and confirm.',
            );
          }
          return;
        }
        if (err.code === 'track_change_overlap') {
          const raw = err.details?.track_change_overlaps;
          setPendingOverlaps(
            Array.isArray(raw)
              ? (raw as TrackChangeOverlap[])
              : detailQuery.data?.track_change_overlaps ?? [],
          );
          return;
        }
      }
      const msg = err instanceof Error ? err.message : 'Merge failed';
      if (/conflict|clash|409/i.test(msg)) {
        setClashResolverProposalId(tab.proposalId);
      } else {
        setActionError(msg);
      }
    }
  };

  const handleCloseAsAlreadyApplied = async () => {
    setActionError(null);
    try {
      await rejectProposal.mutateAsync({
        proposalId: tab.proposalId,
        input: {
          request_revision: false,
          reason: 'Already applied on main.',
        },
      });
      setInspectedProposalId(null);
      closeProposalTabsForProposal(tab.proposalId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to close proposal');
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden bg-white">
      {/* Crisp Read-Only Proposal Header Bar */}
      <div className="px-3 py-2 border-b border-gray-200 bg-[#FBFBFC] flex flex-col gap-1.5 text-xs shrink-0 min-w-0 w-full">
        {/* Top Metadata Row (truncates cleanly at any pane width; Close X stays anchored right) */}
        <div className="flex flex-wrap items-center gap-1.5 min-w-0 w-full">
          <span
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-bold tracking-wide shrink-0 whitespace-nowrap ${badge.cls}`}
          >
            <BadgeIcon className="w-3 h-3 shrink-0" />
            {badge.label}
          </span>
          <span
            className="font-mono font-semibold text-gray-900 truncate min-w-0 max-w-[200px] shrink"
            title={tab.filePath}
          >
            {tab.filePath}
          </span>
          <span
            className="min-w-0 flex-1 basis-[120px] truncate text-[11px] text-gray-500"
            title={tab.proposalTitle}
          >
            · {tab.proposalTitle}
          </span>
          <span
            className="inline-flex items-center gap-1 text-[10px] text-gray-500 bg-gray-100 border border-gray-200 px-1.5 py-0.5 rounded shrink-0 whitespace-nowrap"
            title="Read-Only · Not Yet on main"
          >
            <Lock className="w-2.5 h-2.5 shrink-0" />
            Read-Only
          </span>
          {activeProposal?.mergeability === 'auto_rebased' && (
            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-sky-800 bg-sky-50 border border-sky-200 px-1.5 py-0.5 rounded shrink-0 whitespace-nowrap">
              <GitMerge className="w-2.5 h-2.5 shrink-0" />
              Auto-rebased
            </span>
          )}
          {allNoOp && (
            <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded shrink-0 whitespace-nowrap">
              Already on main
            </span>
          )}
          <button
            type="button"
            onClick={() => closeProposalFileTab(tab.id)}
            className="p-1 rounded hover:bg-gray-200 text-gray-500 hover:text-gray-800 shrink-0 ml-auto"
            title="Close preview tab"
            aria-label="Close preview tab"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Wrapping Controls Row (no shrink-0 so controls wrap smoothly on narrow panes) */}
        <div className="flex flex-wrap items-center gap-1.5 min-w-0 max-w-full">
          {tab.kind === 'text' && diffView.canToggleLens && (
            <div className="inline-flex flex-wrap max-w-full rounded-md border border-indigo-200 bg-indigo-50/60 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setPreferredLens('merge_preview')}
                className={`px-2 py-0.5 rounded font-medium whitespace-nowrap ${
                  diffView.lens === 'merge_preview'
                    ? 'bg-white text-indigo-800 shadow-xs'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
                title="Diff current live file against post-merge result (preserves recent human edits as context)"
              >
                Merge Preview
              </button>
              <button
                type="button"
                onClick={() => setPreferredLens('author_diff')}
                className={`px-2 py-0.5 rounded font-medium whitespace-nowrap ${
                  diffView.lens === 'author_diff'
                    ? 'bg-white text-gray-900 shadow-xs'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
                title="Diff original base snapshot against raw proposed content"
              >
                Author&apos;s Diff
              </button>
            </div>
          )}

          {tab.kind === 'text' && (
            <div className="inline-flex flex-wrap max-w-full rounded-md border border-gray-200 bg-gray-100 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setTextView('full')}
                className={`px-2 py-0.5 rounded font-medium whitespace-nowrap ${
                  textView === 'full'
                    ? 'bg-white text-gray-900 shadow-xs'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                {diffView.lens === 'merge_preview' ? 'After Merge' : 'Full Proposed File'}
              </button>
              <button
                type="button"
                onClick={() => setTextView('diff')}
                className={`px-2 py-0.5 rounded font-medium whitespace-nowrap ${
                  textView === 'diff'
                    ? 'bg-white text-gray-900 shadow-xs'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                Unified Diff
              </button>
            </div>
          )}

          <button
            type="button"
            disabled={previewBusy}
            onClick={() => void handleBuildPdf('proposal_preview')}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-gray-200 bg-white text-[11px] text-gray-700 hover:bg-gray-50 font-medium whitespace-nowrap disabled:opacity-40"
          >
            <Layers className="w-3 h-3 shrink-0" />
            PDF Preview
          </button>

          <button
            type="button"
            disabled={previewBusy}
            onClick={() => void handleBuildPdf('visual_diff')}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-emerald-200 bg-emerald-50 text-[11px] text-emerald-800 hover:bg-emerald-100 font-medium whitespace-nowrap disabled:opacity-40"
          >
            <ScanEye className="w-3 h-3 shrink-0" />
            Visual Diff
          </button>

          {canEdit && isOpen && allNoOp && (
            <button
              type="button"
              disabled={rejectProposal.isPending}
              onClick={() => void handleCloseAsAlreadyApplied()}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-emerald-300 bg-emerald-50 text-emerald-800 text-[11px] font-medium whitespace-nowrap hover:bg-emerald-100 disabled:opacity-50"
            >
              <Check className="w-3 h-3 shrink-0" />
              Close as Already Applied
            </button>
          )}

          {canEdit && isOpen && !allNoOp && (
            <button
              type="button"
              disabled={mergeProposal.isPending}
              onClick={() => void handleAcceptProposal()}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-emerald-600 text-white text-[11px] font-medium whitespace-nowrap hover:bg-emerald-700 disabled:opacity-50"
            >
              <Check className="w-3 h-3 shrink-0" />
              Accept Proposal
            </button>
          )}
        </div>
      </div>

      {actionNotice && (
        <div className="px-3 py-1.5 bg-amber-50 border-b border-amber-200 text-xs text-amber-800 flex items-center justify-between gap-2 shrink-0">
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
            {actionNotice}
          </span>
          <button type="button" onClick={() => setActionNotice(null)}>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {pendingOverlaps && (
        <div className="px-3 py-2 bg-amber-50 border-b border-amber-300 text-xs text-amber-900 flex flex-wrap items-center justify-between gap-2 shrink-0">
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
            <span>
              {pendingOverlaps.length} open Track Change{pendingOverlaps.length === 1 ? '' : 's'} overlap this merge.
            </span>
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => openDrawerTab('comments')}
              className="px-2 py-0.5 rounded border border-amber-300 bg-[var(--cx-surface)] text-[var(--cx-text)] text-[11px] font-medium hover:bg-amber-100"
            >
              Review Track Changes First
            </button>
            <button
              type="button"
              disabled={mergeProposal.isPending}
              onClick={() => void handleAcceptProposal('mark_stale')}
              className="px-2 py-0.5 rounded bg-amber-600 text-white text-[11px] font-medium hover:bg-amber-700 disabled:opacity-50"
            >
              Merge &amp; Flag Suggestions Stale
            </button>
          </div>
        </div>
      )}

      {blockingWarnings.length > 0 && (
        <div className="px-3 py-1.5 bg-red-50 border-b border-red-200 text-xs text-red-700 space-y-0.5 shrink-0">
          {blockingWarnings.map((w, i) => (
            <div key={i} className="flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{w.message}</span>
            </div>
          ))}
        </div>
      )}

      {advisoryWarnings.length > 0 && (
        <div className="px-3 py-1.5 bg-amber-50 border-b border-amber-200 text-xs text-amber-800 space-y-0.5 shrink-0">
          {advisoryWarnings.map((w, i) => (
            <div key={i} className="flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{w.message}</span>
            </div>
          ))}
        </div>
      )}

      {actionError && (
        <div className="px-3 py-1.5 bg-red-50 border-b border-red-200 text-xs text-red-700 flex items-center justify-between shrink-0">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError(null)}>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Full-Height Body */}
      {tab.kind === 'asset' ? (
        tab.changeKind === 'deleted' ? (
          <div className="flex-1 flex flex-col items-center justify-center p-8 text-center text-gray-600 space-y-2">
            <FileX2 className="w-10 h-10 text-red-400" />
            <p className="text-sm font-semibold text-gray-900">
              Proposed Deletion: <code className="font-mono">{tab.filePath}</code>
            </p>
            <p className="text-xs text-gray-500 max-w-md">
              Accepting this proposal will remove this binary asset from canonical <code className="font-mono">main</code>.
            </p>
          </div>
        ) : virtualAssetFile ? (
          <Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center text-xs text-gray-500">
                Loading asset preview...
              </div>
            }
          >
            <BinaryAssetViewer projectId={projectId} file={virtualAssetFile} />
          </Suspense>
        ) : (
          <div className="flex-1 flex items-center justify-center text-xs text-gray-500">
            Asset metadata unavailable.
          </div>
        )
      ) : detailQuery.isLoading && !diffView.newText && !diffView.oldText ? (
        <div className="flex-1 flex items-center justify-center text-xs text-gray-500">
          Loading proposed file contents...
        </div>
      ) : textView === 'full' ? (
        <div className="flex-1 overflow-auto font-mono text-[13px] leading-6 bg-white">
          {proposedLines.length === 0 ? (
            <div className="p-6 text-xs text-gray-500 font-sans">
              {tab.changeKind === 'deleted'
                ? 'This file is deleted in the proposal.'
                : 'Empty proposed file.'}
            </div>
          ) : (
            <div
              className={
                tab.changeKind === 'added'
                  ? 'border-l-4 border-emerald-400 py-2'
                  : 'py-2'
              }
            >
              {proposedLines.map((line, idx) => (
                <div
                  key={idx}
                  className={`flex gap-3 px-3 hover:bg-gray-50/80 ${
                    tab.changeKind === 'added' ? 'bg-emerald-50/20' : ''
                  }`}
                >
                  <span className="w-10 text-right text-gray-400 select-none shrink-0 text-[11.5px]">
                    {idx + 1}
                  </span>
                  <span className="whitespace-pre-wrap break-words min-w-0 flex-1 text-gray-900">
                    {line || ' '}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="flex-1 overflow-auto font-mono text-[12.5px] leading-6 bg-white divide-y divide-gray-100/60 py-1">
          {diffLines.length === 0 ? (
            <div className="p-6 text-xs text-gray-500 font-sans">No textual differences.</div>
          ) : (
            diffLines.map((row, idx) => {
              const isDel = row.kind === 'del';
              const isAdd = row.kind === 'add';
              return (
                <div
                  key={idx}
                  className={`flex gap-2 px-3 py-0.5 whitespace-pre-wrap break-words ${
                    isDel
                      ? 'bg-red-50/80 text-red-900'
                      : isAdd
                        ? 'bg-emerald-50/80 text-emerald-900'
                        : 'text-gray-600'
                  }`}
                >
                  <span className="w-8 text-right text-gray-400 select-none shrink-0 text-[11px]">
                    {row.oldLine ?? ''}
                  </span>
                  <span className="w-8 text-right text-gray-400 select-none shrink-0 text-[11px]">
                    {row.newLine ?? ''}
                  </span>
                  <span
                    className={`w-3 select-none shrink-0 font-semibold ${
                      isDel
                        ? 'text-red-600'
                        : isAdd
                          ? 'text-emerald-600'
                          : 'text-gray-300'
                    }`}
                  >
                    {isDel ? '-' : isAdd ? '+' : ' '}
                  </span>
                  <span className="min-w-0 flex-1">{row.text || ' '}</span>
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
};
