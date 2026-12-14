import React, { useState } from 'react';
import {
  History,
  BookmarkPlus,
  RotateCcw,
  FileCheck2,
  GitCommit,
  X,
  Download,
  Copy,
  Check,
  Diff,
} from 'lucide-react';
import type { Principal, Revision } from '@colatex/shared';
import {
  useCreateRevision,
  useProvenanceReport,
  useRestoreRevision,
} from '../api/queries';
import { apiClient, type RevisionDiffResponse } from '../api/client';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { PrincipalBadge } from '../components/PrincipalBadge';

interface HistoryPanelProps {
  projectId: string;
  principalsById: Map<string, Principal>;
  revisions: Revision[];
  activeCollaboratorCount: number;
}

export const ProvenanceReportModal: React.FC<{
  projectId: string;
  open: boolean;
  onClose: () => void;
}> = ({ projectId, open, onClose }) => {
  const query = useProvenanceReport(projectId, open);
  const [format, setFormat] = useState<'markdown' | 'latex' | 'json'>('markdown');
  const [copied, setCopied] = useState(false);

  if (!open) return null;

  const report = query.data;

  const renderedText = (() => {
    if (!report) return '';
    if (format === 'json') return JSON.stringify(report, null, 2);
    if (format === 'latex') {
      if (report.disclosure_latex) return report.disclosure_latex;
      const agentNames =
        report.summary.agents_involved.map((a) => `${a.display_name} (${a.harness_hint ?? 'external'})`).join(', ') ||
        'none';
      return `\\paragraph{AI Assistance Disclosure.} This manuscript (${report.project_name}) was authored collaboratively in CoLaTeX across ${report.summary.total_revisions} recorded revisions (${report.summary.agent_assisted_merges} agent-assisted proposals reviewed and merged by human co-authors). Connected assistants: ${agentNames}. Every merged edit was explicitly approved by a human co-author.`;
    }
    if (report.disclosure_markdown) return report.disclosure_markdown;
    const lines = [
      `# Provenance & AI Assistance Disclosure — ${report.project_name}`,
      '',
      `- Generated: ${report.generated_at}`,
      `- Total Revisions: ${report.summary.total_revisions}`,
      `- Agent-Assisted Merges: ${report.summary.agent_assisted_merges}`,
      `- Human Approvers: ${report.summary.human_approvers.join(', ') || 'N/A'}`,
      '',
      '## Revision Ledger',
      ...report.entries.map(
        (e) =>
          `- \`${e.git_commit_oid.slice(0, 8)}\` (${e.created_at}): ${e.proposal_title ?? 'Checkpoint'} — Proposed by: ${e.proposed_by ?? 'Human'}, Approved by: ${e.approved_by ?? 'Human'}`,
      ),
    ];
    return lines.join('\n');
  })();

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(renderedText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleDownload = () => {
    const ext = format === 'json' ? 'json' : format === 'latex' ? 'tex' : 'md';
    const blob = new Blob([renderedText], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `provenance-disclosure.${ext}`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="fixed inset-0 z-50 bg-gray-900/50 backdrop-blur-[1px] flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl border border-gray-200 shadow-2xl w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b border-gray-200 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <FileCheck2 className="w-4 h-4 text-indigo-600" />
            <h2 className="text-sm font-semibold text-gray-900">
              Provenance &amp; Disclosure Report (Venue Compliance)
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-md text-gray-400 hover:text-gray-700 hover:bg-gray-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="px-5 py-2.5 border-b border-gray-100 flex items-center justify-between bg-gray-50">
          <div className="inline-flex rounded-lg bg-white border border-gray-200 p-0.5 text-xs">
            {(['markdown', 'latex', 'json'] as const).map((fmt) => (
              <button
                key={fmt}
                type="button"
                onClick={() => setFormat(fmt)}
                className={`px-2.5 py-1 rounded-md font-medium capitalize ${
                  format === fmt ? 'bg-indigo-600 text-white' : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                {fmt}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void handleCopy()}
              disabled={!report}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-gray-200 bg-white text-xs text-gray-700 hover:bg-gray-50"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
              {copied ? 'Copied' : 'Copy'}
            </button>
            <button
              type="button"
              onClick={handleDownload}
              disabled={!report}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-gray-900 text-white text-xs font-medium hover:bg-gray-800"
            >
              <Download className="w-3.5 h-3.5" />
              Export
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5">
          {query.isLoading ? (
            <div className="py-10 text-center text-xs text-gray-500">
              Generating Git attribution &amp; disclosure ledger...
            </div>
          ) : query.isError ? (
            <div className="rounded-lg bg-red-50 border border-red-200 p-3 text-xs text-red-700">
              Unable to load provenance report.
            </div>
          ) : (
            <pre className="p-3.5 rounded-xl bg-slate-900 text-slate-100 font-mono text-xs whitespace-pre-wrap leading-relaxed">
              {renderedText}
            </pre>
          )}
        </div>
      </div>
    </div>
  );
};

export const HistoryPanel: React.FC<HistoryPanelProps> = ({
  projectId,
  principalsById,
  revisions,
  activeCollaboratorCount,
}) => {
  const setProvenanceModalOpen = useWorkspaceStore((s) => s.setProvenanceModalOpen);
  const createRevision = useCreateRevision(projectId);
  const restoreRevision = useRestoreRevision(projectId);

  const [label, setLabel] = useState('');
  const [creating, setCreating] = useState(false);
  const [namedOnly, setNamedOnly] = useState(false);
  const [diffResult, setDiffResult] = useState<RevisionDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);

  const visibleRevisions = namedOnly
    ? revisions.filter((r) => Boolean(r.label))
    : revisions;

  const handleSaveCheckpoint = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!label.trim()) return;
    await createRevision.mutateAsync({
      kind: 'manual',
      label: label.trim(),
      summary: `Named checkpoint: ${label.trim()}`,
    });
    setLabel('');
    setCreating(false);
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
          <button
            type="button"
            onClick={() => setCreating((v) => !v)}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-600 text-white text-[11px] font-medium hover:bg-indigo-700"
          >
            <BookmarkPlus className="w-3.5 h-3.5" />
            Save Checkpoint
          </button>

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

      {creating && (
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
                  <button
                    type="button"
                    disabled={restoreRevision.isPending}
                    onClick={() =>
                      void restoreRevision.mutateAsync({
                        revisionId: rev.id,
                        mode: preferProposalRestore ? 'proposal' : 'direct',
                      })
                    }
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
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
