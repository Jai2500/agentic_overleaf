import React, { useState } from 'react';
import { FileCheck2, X, Download, Copy, Check } from 'lucide-react';
import { useProvenanceReport } from '../api/queries';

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
        report.summary.agents_involved
          .map((a) => `${a.display_name} (${a.harness_hint ?? 'external'})`)
          .join(', ') || 'none';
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
              {copied ? (
                <Check className="w-3.5 h-3.5 text-emerald-600" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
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
