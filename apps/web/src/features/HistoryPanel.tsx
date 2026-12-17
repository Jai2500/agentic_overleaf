import React, { useMemo, useState } from 'react';
import {
  History,
  BookmarkPlus,
  RotateCcw,
  FileCheck2,
  GitCommit,
  X,
  Diff,
} from 'lucide-react';
import type { Principal, ProjectMemberRole, Revision } from '@colatex/shared';
import {
  useCreateRevision,
  useRestoreRevision,
} from '../api/queries';
import { apiClient, type RevisionDiffResponse } from '../api/client';
import { getRoleCapabilities } from '../stores/permissions';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { PrincipalBadge } from '../components/PrincipalBadge';
export { ProvenanceReportModal } from './ProvenanceReportModal';

interface HistoryPanelProps {
  projectId: string;
  currentUserRole?: ProjectMemberRole;
  principalsById: Map<string, Principal>;
  revisions: Revision[];
  activeCollaboratorCount: number;
}

export const HistoryPanel: React.FC<HistoryPanelProps> = React.memo(({
  projectId,
  currentUserRole,
  principalsById,
  revisions,
  activeCollaboratorCount,
}) => {
  const { canEdit } = getRoleCapabilities(currentUserRole);
  const setProvenanceModalOpen = useWorkspaceStore((s) => s.setProvenanceModalOpen);
  const createRevision = useCreateRevision(projectId);
  const restoreRevision = useRestoreRevision(projectId);

  const [label, setLabel] = useState('');
  const [creating, setCreating] = useState(false);
  const [namedOnly, setNamedOnly] = useState(false);
  const [diffResult, setDiffResult] = useState<RevisionDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const visibleRevisions = useMemo(
    () => (namedOnly ? revisions.filter((r) => Boolean(r.label)) : revisions),
    [namedOnly, revisions],
  );

  const handleSaveCheckpoint = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canEdit || !label.trim()) return;
    setActionError(null);
    try {
      await createRevision.mutateAsync({
        kind: 'manual',
        label: label.trim(),
        summary: `Named checkpoint: ${label.trim()}`,
      });
      setLabel('');
      setCreating(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to save checkpoint');
    }
  };

  const handleRestore = async (revisionId: string) => {
    if (!canEdit) return;
    setActionError(null);
    try {
      await restoreRevision.mutateAsync({
        revisionId,
        mode: preferProposalRestore ? 'proposal' : 'direct',
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Unable to restore revision');
    }
  };

  const handleInspectDiff = async (rev: Revision, idx: number) => {
    const prevRev = revisions[idx + 1];
    if (!prevRev) return;
    setDiffLoading(true);
    try {
      const diff = await apiClient.getRevisionDiff(projectId, prevRev.id, rev.id);
      setDiffResult(diff);
    } finally {
      setDiffLoading(false);
    }
  };

  const preferProposalRestore = activeCollaboratorCount > 1;

  return (
    <div className="flex flex-col h-full">
      {/* Header */}
      <div className="px-3 py-2 border-b border-gray-200 space-y-2 shrink-0">
        <div className="flex items-center justify-between gap-2">
          {canEdit ? (
            <button
              type="button"
              onClick={() => setCreating((v) => !v)}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-600 text-white text-[11px] font-medium hover:bg-indigo-700"
            >
              <BookmarkPlus className="w-3.5 h-3.5" />
              Save Checkpoint
            </button>
          ) : (
            <span className="text-[11px] text-gray-500">Read-only history</span>
          )}

          <button
            type="button"
            onClick={() => setProvenanceModalOpen(true)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-gray-200 bg-white text-[11px] text-gray-700 hover:bg-gray-50 font-medium"
            title="Export academic venue AI assistance & authorship disclosure report"
          >
            <FileCheck2 className="w-3.5 h-3.5 text-indigo-600" />
            Provenance
          </button>
        </div>

        <label className="inline-flex items-center gap-1.5 text-[11px] text-gray-600 cursor-pointer">
          <input
            type="checkbox"
            checked={namedOnly}
            onChange={(e) => setNamedOnly(e.target.checked)}
            className="rounded border-gray-300 text-indigo-600"
          />
          Named checkpoints only
        </label>
      </div>

      {actionError && (
        <div className="mx-3 mt-2 rounded-lg bg-red-50 border border-red-200 px-2.5 py-1.5 text-[11px] text-red-700 flex items-center justify-between gap-2 shrink-0">
          <span className="truncate">{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-red-500 hover:text-red-700 shrink-0"
            aria-label="Dismiss error"
          >
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {canEdit && creating && (
        <form
          onSubmit={(e) => void handleSaveCheckpoint(e)}
          className="p-3 border-b border-gray-200 bg-indigo-50/40 space-y-2 shrink-0"
        >
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="e.g., ICML Submission Draft v2"
            required
            autoFocus
            className="w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-xs"
          />
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="px-2 py-1 text-xs text-gray-600"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!label.trim() || createRevision.isPending}
              className="px-3 py-1 rounded-md bg-indigo-600 text-white text-xs font-medium"
            >
              Pin Checkpoint
            </button>
          </div>
        </form>
      )}

      {/* Diff Drawer */}
      {(diffLoading || diffResult) && (
        <div className="p-3 border-b border-gray-200 bg-slate-50 max-h-56 overflow-y-auto space-y-2 shrink-0">
          <div className="flex items-center justify-between text-xs font-semibold text-gray-800">
            <span>Revision Diff</span>
            <button
              type="button"
              onClick={() => setDiffResult(null)}
              className="text-gray-400 hover:text-gray-700"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          {diffLoading ? (
            <p className="text-[11px] text-gray-500">Loading diff...</p>
          ) : diffResult && diffResult.files.length > 0 ? (
            diffResult.files.map((f) => (
              <div key={f.path} className="rounded border border-gray-200 bg-white p-2 text-[11px] font-mono">
                <div className="flex justify-between text-[10px] text-gray-600 pb-1 border-b border-gray-100">
                  <span>{f.path}</span>
                  <span>
                    <span className="text-emerald-700">+{f.additions}</span> /{' '}
                    <span className="text-red-700">-{f.deletions}</span>
                  </span>
                </div>
                <pre className="mt-1 text-[10px] whitespace-pre-wrap text-gray-800 max-h-28 overflow-y-auto">
                  {f.new_content.slice(0, 600)}
                </pre>
              </div>
            ))
          ) : (
            <p className="text-[11px] text-gray-500">No text changes in this revision.</p>
          )}
        </div>
      )}

      {/* Timeline */}
      <div className="flex-1 overflow-y-auto p-3 space-y-2.5">
        {visibleRevisions.length === 0 ? (
          <div className="text-center py-10 text-xs text-gray-500 space-y-1.5">
            <History className="w-7 h-7 text-gray-300 mx-auto" />
            <p className="font-medium text-gray-700">No revisions recorded yet</p>
          </div>
        ) : (
          visibleRevisions.map((rev, idx) => {
            const creator = principalsById.get(rev.created_by_principal_id);
            const isMerge = rev.kind === 'proposal_merge';

            return (
              <div
                key={rev.id}
                className="rounded-xl border border-gray-200 bg-white p-3 space-y-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <GitCommit className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                      <span className="text-xs font-semibold text-gray-900 truncate">
                        {rev.label || (isMerge ? 'Merged Proposal' : `Revision (${rev.kind})`)}
                      </span>
                    </div>
                    {rev.summary && (
                      <p className="text-[11px] text-gray-600 mt-0.5 leading-snug">{rev.summary}</p>
                    )}
                  </div>
                  <span className="font-mono text-[10px] text-gray-400 shrink-0">
                    {rev.git_commit_oid.slice(0, 7)}
                  </span>
                </div>

                {/* Dual Attribution Line */}
                <div className="flex items-center justify-between text-[11px]">
                  <div className="flex items-center gap-1.5 text-gray-500">
                    <span>{isMerge ? 'Approved by' : 'By'}</span>
                    <PrincipalBadge
                      principal={creator}
                      principalsById={principalsById}
                      fallbackId={rev.created_by_principal_id}
                      size="xs"
                    />
                  </div>
                  <span className="text-[10px] text-gray-400">
                    {new Date(rev.created_at).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                    })}
                  </span>
                </div>

                {/* Actions */}
                <div className="flex items-center gap-1.5 pt-1 border-t border-gray-100">
                  {idx < revisions.length - 1 && (
                    <button
                      type="button"
                      onClick={() => void handleInspectDiff(rev, idx)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded border border-gray-200 text-[11px] text-gray-700 hover:bg-gray-50"
                    >
                      <Diff className="w-3 h-3" />
                      Diff
                    </button>
                  )}
                  {canEdit && (
                    <button
                      type="button"
                      disabled={restoreRevision.isPending}
                      onClick={() => void handleRestore(rev.id)}
                      className="inline-flex items-center gap-1 px-2 py-1 rounded border border-gray-200 text-[11px] text-gray-700 hover:bg-gray-50"
                      title={
                        preferProposalRestore
                          ? 'Other co-authors are editing — restores safely as a new Proposal'
                          : 'Creates a forward rollback commit'
                      }
                    >
                      <RotateCcw className="w-3 h-3" />
                      {preferProposalRestore ? 'Restore as Proposal' : 'Restore'}
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
});
