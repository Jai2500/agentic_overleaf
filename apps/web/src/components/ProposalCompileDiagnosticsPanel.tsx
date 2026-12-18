import React, { useEffect, useMemo, useState } from 'react';
import { AlertCircle, AlertTriangle, Loader2, RefreshCw, X } from 'lucide-react';
import type { CompileDiagnostic, CompileReport } from '@colatex/shared';
import { useProposalCompileReport } from '../api/queries';

export const INITIAL_VISIBLE_DIAGNOSTICS = 10;

export interface PartitionedProposalDiagnostics {
  errors: CompileDiagnostic[];
  warnings: CompileDiagnostic[];
  sorted: CompileDiagnostic[];
}

/**
 * Partitions proposal compile diagnostics with errors strictly sorted before
 * warnings/info while preserving relative order within each bucket.
 */
export function partitionProposalDiagnostics(
  diagnostics: readonly CompileDiagnostic[],
): PartitionedProposalDiagnostics {
  const errors: CompileDiagnostic[] = [];
  const warnings: CompileDiagnostic[] = [];
  for (const diag of diagnostics) {
    if (diag.severity === 'error') {
      errors.push(diag);
    } else {
      warnings.push(diag);
    }
  }
  return {
    errors,
    warnings,
    sorted: [...errors, ...warnings],
  };
}

/**
 * Returns true iff the compile report produced a fetchable PDF (`pdf_url` is a
 * non-empty string). Used to guard `setProposalPreview` so failed compiles never
 * point PdfViewer at a nonexistent 404 PDF URL.
 */
export function hasCompileReportPdf(
  report: Pick<CompileReport, 'pdf_url'> | null | undefined,
): boolean {
  return Boolean(report && typeof report.pdf_url === 'string' && report.pdf_url.trim().length > 0);
}

/**
 * Formats a concise human-readable error message from a failed proposal compile
 * report, leading with the first error's `path:line — message` when available.
 */
export function formatProposalCompileFailureMessage(
  report: Pick<CompileReport, 'diagnostics' | 'status'>,
): string {
  const { errors, warnings } = partitionProposalDiagnostics(report.diagnostics ?? []);
  const first = errors[0] ?? warnings[0];
  if (!first) {
    return 'Proposal PDF preview failed to compile — no PDF output was produced.';
  }
  const location = first.path
    ? `${first.path}${first.line !== null ? `:${first.line}` : ''} — `
    : '';
  return `Proposal PDF preview failed to compile: ${location}${first.message}`;
}

export interface ProposalCompileDiagnosticsPanelProps {
  projectId: string;
  proposalId: string;
  onJumpToLine?: (path: string, line: number) => void;
  onClose?: () => void;
  compact?: boolean;
}

export const ProposalCompileDiagnosticsPanel: React.FC<ProposalCompileDiagnosticsPanelProps> =
  React.memo(({ projectId, proposalId, onJumpToLine, onClose, compact = false }) => {
    const reportQuery = useProposalCompileReport(projectId, proposalId, true);
    const [filter, setFilter] = useState<'errors' | 'all'>('errors');
    const [showAllRows, setShowAllRows] = useState(false);

    useEffect(() => {
      setFilter('errors');
      setShowAllRows(false);
    }, [proposalId]);

    const report = reportQuery.data ?? null;
    const { errors, warnings, sorted } = useMemo(
      () => partitionProposalDiagnostics(report?.diagnostics ?? []),
      [report?.diagnostics],
    );

    const activeItems = errors.length > 0 && filter === 'errors' ? errors : sorted;
    const visibleItems = showAllRows
      ? activeItems
      : activeItems.slice(0, INITIAL_VISIBLE_DIAGNOSTICS);
    const hiddenCount = Math.max(0, activeItems.length - visibleItems.length);

    return (
      <div
        className={`rounded-lg border border-gray-200 bg-gray-50/80 overflow-hidden ${
          compact ? 'text-[11px]' : 'text-xs'
        }`}
      >
        {/* Header Bar */}
        <div className="px-2.5 py-1.5 bg-white border-b border-gray-200 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2 min-w-0">
            <span className="text-[10.5px] font-semibold uppercase tracking-wide text-gray-700">
              Compile Diagnostics
            </span>
            {report && (
              <span className="text-[10px] font-mono text-gray-500">
                {report.engine} · {report.duration_ms}ms
              </span>
            )}
            {report && errors.length > 0 && warnings.length > 0 && (
              <div
                className="inline-flex items-center rounded-md bg-gray-100 p-0.5 text-[10px]"
                role="group"
                aria-label="Filter compile diagnostics"
              >
                <button
                  type="button"
                  onClick={() => {
                    setFilter('errors');
                    setShowAllRows(false);
                  }}
                  className={`px-1.5 py-0.5 rounded font-medium transition-colors ${
                    filter === 'errors'
                      ? 'bg-white text-red-700 shadow-2xs'
                      : 'text-gray-600 hover:text-gray-900'
                  }`}
                >
                  Errors ({errors.length})
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFilter('all');
                    setShowAllRows(false);
                  }}
                  className={`px-1.5 py-0.5 rounded font-medium transition-colors ${
                    filter === 'all'
                      ? 'bg-white text-gray-900 shadow-2xs'
                      : 'text-gray-600 hover:text-gray-900'
                  }`}
                >
                  All ({errors.length + warnings.length})
                </button>
              </div>
            )}
            {report && !(errors.length > 0 && warnings.length > 0) && sorted.length > 0 && (
              <span
                className={`text-[10px] font-medium ${
                  errors.length > 0 ? 'text-red-700' : 'text-amber-800'
                }`}
              >
                {errors.length > 0
                  ? `${errors.length} error${errors.length === 1 ? '' : 's'}`
                  : `${warnings.length} warning${warnings.length === 1 ? '' : 's'}`}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {reportQuery.isFetching && !reportQuery.isLoading && (
              <Loader2 className="w-3 h-3 text-gray-400 animate-spin" />
            )}
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="p-0.5 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-100"
                aria-label="Close compile diagnostics"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Body */}
        <div className="p-2.5 space-y-1.5 max-h-72 overflow-y-auto">
          {reportQuery.isLoading ? (
            <div className="flex items-center gap-1.5 py-2 text-[11px] text-gray-500">
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
              <span>Loading compile diagnostics...</span>
            </div>
          ) : reportQuery.isError ? (
            <div className="flex items-center justify-between gap-2 rounded-md border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700">
              <span className="truncate">
                {reportQuery.error instanceof Error
                  ? reportQuery.error.message
                  : 'Failed to load compile diagnostics'}
              </span>
              <button
                type="button"
                onClick={() => void reportQuery.refetch()}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-red-200 bg-white text-[10px] font-medium text-red-700 hover:bg-red-50 shrink-0"
              >
                <RefreshCw className="w-2.5 h-2.5" />
                Retry
              </button>
            </div>
          ) : !report ? (
            <div className="py-1.5 text-[11px] text-gray-500">
              No compile report recorded yet — click PDF Preview to compile this proposal.
            </div>
          ) : sorted.length === 0 ? (
            <div className="py-1.5 text-[11px] text-gray-600">
              {report.status === 'failed'
                ? 'Compile failed without parsed line diagnostics.'
                : 'Compile completed with 0 errors and 0 warnings.'}
            </div>
          ) : (
            <>
              {visibleItems.map((diag, idx) => {
                const isErr = diag.severity === 'error';
                const excerpt = diag.raw_excerpt?.trim() ?? '';
                const hasPath = Boolean(diag.path && diag.path.trim().length > 0);
                return (
                  <div
                    key={`${diag.id}-${idx}`}
                    className={`rounded-md border px-2.5 py-1.5 space-y-1 bg-white ${
                      isErr ? 'border-red-200' : 'border-amber-200'
                    }`}
                  >
                    <div className="flex items-start gap-1.5">
                      {isErr ? (
                        <AlertCircle className="w-3.5 h-3.5 text-red-600 shrink-0 mt-0.5" />
                      ) : (
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0 mt-0.5" />
                      )}
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          {hasPath && (
                            <button
                              type="button"
                              disabled={!onJumpToLine}
                              onClick={() => onJumpToLine?.(diag.path, diag.line ?? 1)}
                              className="font-mono text-[10.5px] font-medium text-indigo-700 hover:underline disabled:no-underline disabled:text-gray-600 text-left break-all cursor-pointer disabled:cursor-default"
                              title={
                                onJumpToLine
                                  ? `Jump to ${diag.path}:${diag.line ?? 1}`
                                  : undefined
                              }
                            >
                              {diag.path}
                              {diag.line !== null ? `:${diag.line}` : ''}
                            </button>
                          )}
                          <span className="text-[9.5px] font-mono uppercase text-gray-400">
                            {diag.source}
                          </span>
                        </div>
                        <div className="text-[11px] text-gray-800 break-words leading-snug">
                          {diag.message}
                        </div>
                        {diag.hint && (
                          <div className="text-[10.5px] text-indigo-700 break-words leading-snug">
                            Hint: {diag.hint}
                          </div>
                        )}
                        {excerpt && (
                          <pre className="mt-1 rounded border border-gray-200 bg-gray-50 px-1.5 py-1 font-mono text-[10px] text-gray-600 whitespace-pre-wrap break-words line-clamp-2 overflow-hidden">
                            {excerpt}
                          </pre>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}

              {(hiddenCount > 0 ||
                (showAllRows && activeItems.length > INITIAL_VISIBLE_DIAGNOSTICS)) && (
                <div className="pt-0.5 flex justify-center">
                  <button
                    type="button"
                    onClick={() => setShowAllRows((v) => !v)}
                    className="px-2.5 py-0.5 rounded-md border border-gray-200 bg-white text-[10.5px] font-medium text-indigo-700 hover:bg-gray-50 transition-colors"
                  >
                    {showAllRows ? 'Show less' : `+${hiddenCount} more`}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    );
  });

ProposalCompileDiagnosticsPanel.displayName = 'ProposalCompileDiagnosticsPanel';
