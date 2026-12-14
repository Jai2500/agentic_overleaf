import React, { useMemo, useState } from 'react';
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
} from 'lucide-react';
import type { DocumentFile, Proposal } from '@colatex/shared';
import {
  useWorkspaceStore,
  type ProposalPreviewTab,
} from '../stores/workspaceStore';
import {
  useMergeProposal,
  useProposalDetail,
} from '../api/queries';
import { buildProposalPreview } from '../api/daemon';
import { computeLineDiff } from '../features/lineDiff';
import { BinaryAssetViewer } from './BinaryAssetViewer';

interface ProposalFilePreviewProps {
  projectId: string;
  tab: ProposalPreviewTab;
  proposal?: Proposal | null;
}

export const ProposalFilePreview: React.FC<ProposalFilePreviewProps> = ({
  projectId,
  tab,
  proposal,
}) => {
  const daemon = useWorkspaceStore((s) => s.daemon);
  const setProposalPreview = useWorkspaceStore((s) => s.setProposalPreview);
  const closeProposalFileTab = useWorkspaceStore((s) => s.closeProposalFileTab);
  const closeProposalTabsForProposal = useWorkspaceStore((s) => s.closeProposalTabsForProposal);
  const setClashResolverProposalId = useWorkspaceStore((s) => s.setClashResolverProposalId);
  const setInspectedProposalId = useWorkspaceStore((s) => s.setInspectedProposalId);

  const detailQuery = useProposalDetail(projectId, tab.proposalId);
  const mergeProposal = useMergeProposal(projectId);

  const [textView, setTextView] = useState<'full' | 'diff'>(
    tab.changeKind === 'added' ? 'full' : 'diff',
  );
  const [previewBusy, setPreviewBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const activeProposal = detailQuery.data ?? proposal ?? null;
  const isOpen =
    activeProposal?.status === 'open' || activeProposal?.status === 'draft';

  const { baseText, proposedText } = useMemo(() => {
    const fileDetail = detailQuery.data?.files?.[tab.filePath];
    if (fileDetail) {
      return {
        baseText: fileDetail.base ?? '',
        proposedText: fileDetail.proposed ?? '',
      };
    }
    const matchingHunks = (activeProposal?.hunks ?? []).filter(
      (h) => h.file_path === tab.filePath,
    );
    return {
      baseText: matchingHunks.map((h) => h.base_text).join('\n'),
      proposedText: matchingHunks.map((h) => h.proposed_text).join('\n'),
    };
  }, [detailQuery.data, activeProposal, tab.filePath]);

  const diffLines = useMemo(
    () => (tab.kind === 'text' ? computeLineDiff(baseText, proposedText, 1) : []),
    [tab.kind, baseText, proposedText],
  );

  const proposedLines = useMemo(() => {
    if (tab.kind !== 'text') return [];
    const normalized = proposedText.replace(/\r\n?/g, '\n');
    return normalized.length === 0 ? [] : normalized.split('\n');
  }, [tab.kind, proposedText]);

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
    if (daemon.status === 'disconnected') {
      setActionError('Start local colatex daemon to build Proposal PDF previews.');
      return;
    }
    setPreviewBusy(true);
    try {
      const report = await buildProposalPreview(
        daemon.daemonUrl,
        tab.proposalId,
        daemon.pairingToken,
        projectId,
      );
      setProposalPreview(tab.proposalId, report.page_count_delta ?? null, report.build_id, mode);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'PDF preview build failed');
    } finally {
      setPreviewBusy(false);
    }
  };

  const handleAcceptProposal = async () => {
    setActionError(null);
    if (activeProposal?.mergeability === 'conflicted') {
      setClashResolverProposalId(tab.proposalId);
      return;
    }
    try {
      await mergeProposal.mutateAsync({
        proposalId: tab.proposalId,
        input: { hunk_resolutions: {} },
      });
      setInspectedProposalId(null);
      closeProposalTabsForProposal(tab.proposalId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Merge failed';
      if (/conflict|clash|409/i.test(msg)) {
        setClashResolverProposalId(tab.proposalId);
      } else {
        setActionError(msg);
      }
    }
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-white">
      {/* Crisp Read-Only Proposal Header Bar */}
      <div className="px-3 py-2 border-b border-gray-200 bg-[#FBFBFC] flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10px] font-bold tracking-wide shrink-0 ${badge.cls}`}
          >
            <BadgeIcon className="w-3 h-3" />
            {badge.label}
          </span>
          <span className="font-mono font-semibold text-gray-900 truncate">
            {tab.filePath}
          </span>
          <span className="text-[11px] text-gray-500 truncate hidden md:inline">
            · {tab.proposalTitle}
          </span>
          <span className="inline-flex items-center gap-1 text-[10px] text-gray-500 bg-gray-100 border border-gray-200 px-1.5 py-0.5 rounded shrink-0">
            <Lock className="w-2.5 h-2.5" />
            Read-Only · Not Yet on main
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {tab.kind === 'text' && (
            <div className="inline-flex rounded-md border border-gray-200 bg-gray-100 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setTextView('full')}
                className={`px-2 py-0.5 rounded font-medium ${
                  textView === 'full'
                    ? 'bg-white text-gray-900 shadow-xs'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                Full Proposed File
              </button>
              <button
                type="button"
                onClick={() => setTextView('diff')}
                className={`px-2 py-0.5 rounded font-medium ${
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
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-gray-200 bg-white text-[11px] text-gray-700 hover:bg-gray-50 font-medium disabled:opacity-40"
          >
            <Layers className="w-3 h-3" />
            PDF Preview
          </button>

          <button
            type="button"
            disabled={previewBusy}
            onClick={() => void handleBuildPdf('visual_diff')}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-emerald-200 bg-emerald-50 text-[11px] text-emerald-800 hover:bg-emerald-100 font-medium disabled:opacity-40"
          >
            <ScanEye className="w-3 h-3" />
            Visual Diff
          </button>

          {isOpen && (
            <button
              type="button"
              disabled={mergeProposal.isPending}
              onClick={() => void handleAcceptProposal()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600 text-white text-[11px] font-medium hover:bg-emerald-700 disabled:opacity-50"
            >
              <Check className="w-3 h-3" />
              Accept Proposal
            </button>
          )}

          <button
            type="button"
            onClick={() => closeProposalFileTab(tab.id)}
            className="p-1 rounded hover:bg-gray-200 text-gray-500 hover:text-gray-800"
            title="Close preview tab"
            aria-label="Close preview tab"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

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
          <BinaryAssetViewer projectId={projectId} file={virtualAssetFile} />
        ) : (
          <div className="flex-1 flex items-center justify-center text-xs text-gray-500">
            Asset metadata unavailable.
          </div>
        )
      ) : detailQuery.isLoading && !proposedText && !baseText ? (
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
