import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  Zap,
  CheckCircle2,
  AlertTriangle,
  Sparkles,
  Code2,
  Check,
  RefreshCw,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';
import type {
  ConflictHunk,
  HunkResolutionAction,
  Principal,
  Proposal,
  TrackChangeOverlap,
} from '@colatex/shared';
import {
  ApiClientError,
  apiClient,
  type ProposalConflictReport,
} from '../api/client';
import { useMergeProposal } from '../api/queries';
import { useWorkspaceStore } from '../stores/workspaceStore';
import {
  buildMergeResolutionPayload,
  evaluateHunkPreview,
  evaluateResolutionReadiness,
  formatRawConflictPreview,
  getDefaultKeepBothSeparator,
  preserveChoicesOnRefresh,
  type HunkChoiceMap,
} from '../stores/clashPayload';
import { computeWordDiffTokens } from './lineDiff';

interface ClashResolverModalProps {
  projectId: string;
  proposal: Proposal | null;
  agents: Principal[];
  onClose: () => void;
}

/**
 * Stable identity key governing when `ClashResolverModal` triggers a backend
 * conflict evaluation. Intentionally excludes `proposal` object identity and
 * `agents` array identity so background query refetches never reset choices
 * or cause flicker loops.
 */
export function buildConflictCheckKey(
  projectId: string,
  proposalId: string | null,
  recheckNonce: number,
): string | null {
  if (!proposalId) return null;
  return `${projectId}:${proposalId}:${recheckNonce}`;
}

function shouldAutoExpandBase(hunk: ConflictHunk): boolean {
  const base = hunk.base_text.trim();
  if (!base) return false;
  const ours = hunk.ours_text.trim();
  const theirs = hunk.theirs_text.trim();
  return !ours || !theirs || ours.length < base.length * 0.7 || theirs.length < base.length * 0.7;
}

const WordDiffHighlight: React.FC<{
  baseText: string;
  targetText: string;
  accent: 'ours' | 'theirs';
}> = ({ baseText, targetText, accent }) => {
  if (!targetText) {
    return <span className="italic opacity-65">(deleted / empty)</span>;
  }
  const tokens = computeWordDiffTokens(baseText, targetText);
  const addCls =
    accent === 'ours'
      ? 'bg-emerald-500/20 text-emerald-900 dark:text-emerald-200 rounded-xs px-0.5'
      : 'bg-indigo-500/20 text-indigo-950 rounded-xs px-0.5';

  return (
    <>
      {tokens.map((tok, i) => {
        if (tok.kind === 'same') {
          return <React.Fragment key={i}>{tok.text}</React.Fragment>;
        }
        if (tok.kind === 'add') {
          return (
            <mark
              key={i}
              style={{
                backgroundColor:
                  accent === 'ours'
                    ? 'rgba(16, 185, 129, 0.22)'
                    : 'color-mix(in srgb, var(--cx-accent) 22%, transparent)',
                color: 'inherit',
              }}
              className={`${addCls} font-medium`}
            >
              {tok.text}
            </mark>
          );
        }
        return (
          <del
            key={i}
            style={{ backgroundColor: 'rgba(239, 68, 68, 0.16)' }}
            className="text-red-700 line-through rounded-xs px-0.5 opacity-85"
          >
            {tok.text}
          </del>
        );
      })}
    </>
  );
};

export const ClashResolverModal: React.FC<ClashResolverModalProps> = ({
  projectId,
  proposal,
  agents,
  onClose,
}) => {
  const mergeProposal = useMergeProposal(projectId);
  const openDiscussionThread = useWorkspaceStore((s) => s.openDiscussionThread);
  const openDrawerTab = useWorkspaceStore((s) => s.openDrawerTab);

  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<ProposalConflictReport | null>(null);
  const [choices, setChoices] = useState<HunkChoiceMap>({});
  const [baseExpandedMap, setBaseExpandedMap] = useState<Record<string, boolean>>({});
  const [rawView, setRawView] = useState(false);
  const [synthesisAgentId, setSynthesisAgentId] = useState<string>('');
  const [synthesisNote, setSynthesisNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const [pendingOverlaps, setPendingOverlaps] = useState<TrackChangeOverlap[] | null>(null);
  const [recheckNonce, setRecheckNonce] = useState(0);

  const proposalId = proposal?.id ?? null;

  const activeAgents = useMemo(
    () => agents.filter((a) => a.status === 'active'),
    [agents],
  );
  const firstActiveAgentId = activeAgents[0]?.id ?? '';

  useEffect(() => {
    if (!synthesisAgentId && firstActiveAgentId) {
      setSynthesisAgentId(firstActiveAgentId);
    }
  }, [synthesisAgentId, firstActiveAgentId]);

  useEffect(() => {
    if (!proposalId) {
      setReport(null);
      setChoices({});
      setBaseExpandedMap({});
      setError(null);
      setRefreshNotice(null);
      setPendingOverlaps(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPendingOverlaps(null);

    apiClient
      .checkProposalConflicts(projectId, proposalId)
      .then((res) => {
        if (cancelled) return;
        setReport(res);
        setChoices((prev) => (recheckNonce > 0 ? preserveChoicesOnRefresh(prev, res.conflicts ?? []) : {}));
        setBaseExpandedMap((prev) => {
          const next = { ...prev };
          for (const h of res.conflicts ?? []) {
            if (next[h.id] === undefined) {
              next[h.id] = shouldAutoExpandBase(h);
            }
          }
          return next;
        });
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to evaluate conflicts');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [projectId, proposalId, recheckNonce]);

  if (!proposal) return null;

  const hunks: ConflictHunk[] = report?.conflicts ?? [];
  const readiness = evaluateResolutionReadiness(hunks, choices);
  const overlapsToDisplay =
    pendingOverlaps ??
    (report?.track_change_overlaps && report.track_change_overlaps.length > 0
      ? report.track_change_overlaps
      : null);

  const setHunkChoice = (hunkId: string, action: HunkResolutionAction) => {
    setChoices((prev) => ({ ...prev, [hunkId]: action }));
  };

  const handleApply = async (trackChangePolicy?: 'block_on_overlap' | 'mark_stale') => {
    setError(null);
    setRefreshNotice(null);
    try {
      const payload = buildMergeResolutionPayload({
        hunks,
        choices,
        expectedLiveHeadVector: report?.live_head_vector,
        expectedMergedHashes: report?.merged_hashes,
        acknowledgeWarnings: true,
        trackChangePolicy,
        commitMessage: `Resolve clash and merge proposal: ${proposal.title}`,
      });
      const res = await mergeProposal.mutateAsync({ proposalId: proposal.id, input: payload });
      onClose();
      if (res?.delegated_synthesis && res.discussion_id) {
        openDiscussionThread(res.discussion_id);
      }
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        if (err.code === 'live_head_changed') {
          try {
            const refreshed = await apiClient.checkProposalConflicts(projectId, proposal.id);
            setReport(refreshed);
            setChoices((prev) => preserveChoicesOnRefresh(prev, refreshed.conflicts ?? []));
            setRefreshNotice(
              'Manuscript updated while resolving — conflicts refreshed and surviving choices were preserved. Please review and apply.',
            );
            return;
          } catch {
            // Fall through to error message
          }
        }
        if (err.code === 'track_change_overlap') {
          const rawOverlaps = err.details?.track_change_overlaps;
          setPendingOverlaps(
            Array.isArray(rawOverlaps)
              ? (rawOverlaps as TrackChangeOverlap[])
              : report?.track_change_overlaps ?? [],
          );
          return;
        }
      }
      setError(err instanceof Error ? err.message : 'Failed to apply merged resolution');
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/60 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl border border-gray-200 shadow-2xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-gray-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-red-50 border border-red-200 flex items-center justify-center shrink-0">
              <Zap className="w-4 h-4 text-red-600" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-gray-900 truncate">
                3-Way Semantic Clash Resolver · {proposal.title}
              </h2>
              <p className="text-[11px] text-gray-500">
                Live `.tex` files are never polluted with conflict markers. Resolve each hunk cleanly below.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={loading}
              onClick={() => setRecheckNonce((n) => n + 1)}
              className="inline-flex items-center gap-1 text-xs text-gray-600 px-2.5 py-1 rounded-md border border-gray-200 hover:bg-gray-50 disabled:opacity-50 whitespace-nowrap"
              title="Re-evaluate conflicts against latest canonical manuscript"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Re-check
            </button>
            <label className="inline-flex items-center gap-1.5 text-xs text-gray-600 cursor-pointer px-2.5 py-1 rounded-md border border-gray-200 hover:bg-gray-50 whitespace-nowrap">
              <input
                type="checkbox"
                checked={rawView}
                onChange={(e) => setRawView(e.target.checked)}
                className="rounded border-gray-300 text-indigo-600"
              />
              <Code2 className="w-3.5 h-3.5" />
              Raw LaTeX View
            </label>
            <button
              type="button"
              onClick={onClose}
              className="p-1 rounded-md text-gray-400 hover:text-gray-700 hover:bg-gray-100"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5 bg-[#F8F9FA]">
          {refreshNotice && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{refreshNotice}</span>
            </div>
          )}

          {overlapsToDisplay && overlapsToDisplay.length > 0 && (
            <div className="rounded-xl bg-amber-50 border border-amber-300 p-3 text-xs text-amber-900 space-y-2">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-semibold">
                    {overlapsToDisplay.length} open Track Change{overlapsToDisplay.length === 1 ? '' : 's'} overlap this merge
                  </div>
                  <p className="text-[11px] opacity-90">
                    Review human suggestions first, or proceed to merge and flag overlapping suggestions as stale so they cannot silently overwrite merged text.
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 pl-6">
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    openDrawerTab('comments');
                  }}
                  className="px-2.5 py-1 rounded-md border border-amber-300 bg-[var(--cx-surface)] text-[var(--cx-text)] text-[11px] font-medium hover:bg-amber-100"
                >
                  Review Track Changes First
                </button>
                <button
                  type="button"
                  disabled={!readiness.allResolved || mergeProposal.isPending}
                  onClick={() => void handleApply('mark_stale')}
                  className="px-2.5 py-1 rounded-md bg-amber-600 text-white text-[11px] font-medium hover:bg-amber-700 disabled:opacity-40"
                >
                  Merge &amp; Flag Suggestions Stale
                </button>
              </div>
            </div>
          )}

          {loading ? (
            <div className="py-12 text-center text-xs text-gray-500">
              Running Stage-2 LaTeX semantic 3-way merge check...
            </div>
          ) : hunks.length === 0 ? (
            <div className="bg-white rounded-xl border border-emerald-200 p-6 text-center space-y-2">
              <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto" />
              <p className="text-sm font-semibold text-gray-900">No remaining semantic clashes</p>
              <p className="text-xs text-gray-600">
                This proposal merges cleanly into the current canonical manuscript.
              </p>
            </div>
          ) : (
            hunks.map((hunk, idx) => {
              const choice = choices[hunk.id];
              const preview = evaluateHunkPreview(hunk, choice);

              return (
                <section
                  key={hunk.id}
                  className="bg-white rounded-xl border border-gray-200 overflow-hidden shadow-2xs"
                >
                  {/* Hunk header */}
                  <div className="px-4 py-2.5 bg-gray-50 border-b border-gray-200 flex items-center justify-between text-xs">
                    <div className="flex items-center gap-2 font-medium text-gray-800">
                      <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-700 text-[10px] font-semibold">
                        Clash {idx + 1} of {hunks.length}
                      </span>
                      <span className="font-mono text-gray-700">
                        {hunk.file_path}:{hunk.start_line}–{hunk.end_line}
                      </span>
                      {hunk.section_path && (
                        <span className="text-gray-500">({hunk.section_path})</span>
                      )}
                    </div>
                    <span className="text-[11px] uppercase tracking-wide text-gray-400">
                      {hunk.unit_kind}
                    </span>
                  </div>

                  {/* Side-by-side or Raw LaTeX comparison */}
                  {rawView ? (
                    <pre className="p-4 bg-slate-900 text-slate-100 font-mono text-xs overflow-x-auto leading-relaxed">
                      {formatRawConflictPreview(hunk, 'CURRENT LIVE', proposal.title)}
                    </pre>
                  ) : (
                    <div>
                      {/* Collapsible Common Base (at draft time) */}
                      <div className="border-b border-gray-200 bg-[var(--cx-surface-subtle)]">
                        <button
                          type="button"
                          aria-expanded={Boolean(baseExpandedMap[hunk.id])}
                          onClick={() =>
                            setBaseExpandedMap((prev) => ({
                              ...prev,
                              [hunk.id]: !prev[hunk.id],
                            }))
                          }
                          className="w-full px-3.5 py-2 flex items-center justify-between gap-2 text-left text-[11px] font-medium text-gray-600 hover:text-gray-900 transition-colors"
                        >
                          <span className="inline-flex items-center gap-1.5">
                            {baseExpandedMap[hunk.id] ? (
                              <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                            ) : (
                              <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span className="uppercase tracking-wide font-semibold">
                              Common Base (at draft time)
                            </span>
                          </span>
                          <span className="text-[10px] text-gray-400">
                            {baseExpandedMap[hunk.id] ? 'Hide base' : 'Show base'}
                          </span>
                        </button>
                        {baseExpandedMap[hunk.id] && (
                          <div className="px-3.5 pb-3">
                            <pre className="p-2.5 rounded-lg bg-[var(--cx-surface)] border border-gray-200 font-mono text-xs text-gray-700 whitespace-pre-wrap break-words leading-relaxed">
                              {hunk.base_text || '(empty in base)'}
                            </pre>
                          </div>
                        )}
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-gray-200">
                        <div className="p-3.5 space-y-1.5">
                          <div className="text-[11px] font-semibold text-gray-700 uppercase tracking-wide">
                            Current Live (Ours)
                          </div>
                          <pre className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 font-mono text-xs text-gray-900 whitespace-pre-wrap break-words leading-relaxed">
                            <WordDiffHighlight
                              baseText={hunk.base_text}
                              targetText={hunk.ours_text}
                              accent="ours"
                            />
                          </pre>
                        </div>
                        <div className="p-3.5 space-y-1.5">
                          <div className="text-[11px] font-semibold text-indigo-700 uppercase tracking-wide">
                            Incoming Proposal (Theirs)
                          </div>
                          <pre className="p-2.5 rounded-lg bg-indigo-50/50 border border-indigo-200 font-mono text-xs text-indigo-950 whitespace-pre-wrap break-words leading-relaxed">
                            <WordDiffHighlight
                              baseText={hunk.base_text}
                              targetText={hunk.theirs_text}
                              accent="theirs"
                            />
                          </pre>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Quick Resolution Actions */}
                  <div className="px-4 py-2.5 bg-gray-50 border-y border-gray-200 flex flex-wrap items-center gap-2">
                    <span className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide mr-1">
                      Resolve:
                    </span>
                    <button
                      type="button"
                      onClick={() => setHunkChoice(hunk.id, { kind: 'accept_canonical' })}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium border transition-colors ${
                        choice?.kind === 'accept_canonical'
                          ? 'bg-[var(--cx-text)] text-[var(--cx-surface)] border-[var(--cx-text)]'
                          : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-100'
                      }`}
                    >
                      1. Keep Current
                    </button>
                    <button
                      type="button"
                      onClick={() => setHunkChoice(hunk.id, { kind: 'accept_incoming' })}
                      className={`px-2.5 py-1 rounded-md text-xs font-medium border transition-colors ${
                        choice?.kind === 'accept_incoming'
                          ? 'bg-indigo-600 text-white border-indigo-600'
                          : 'bg-white text-indigo-700 border-indigo-300 hover:bg-indigo-50'
                      }`}
                    >
                      2. Accept Incoming
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setHunkChoice(hunk.id, {
                          kind: 'accept_both',
                          order:
                            choice?.kind === 'accept_both'
                              ? choice.order
                              : 'canonical_first',
                          separator: getDefaultKeepBothSeparator(hunk.unit_kind),
                        })
                      }
                      className={`px-2.5 py-1 rounded-md text-xs font-medium border transition-colors ${
                        choice?.kind === 'accept_both'
                          ? 'bg-emerald-600 text-white border-emerald-600'
                          : 'bg-white text-emerald-800 border-emerald-300 hover:bg-emerald-50'
                      }`}
                    >
                      3. Keep Both
                    </button>
                    {choice?.kind === 'accept_both' && (
                      <div
                        className="inline-flex items-center rounded-md border border-emerald-300 bg-[var(--cx-surface)] p-0.5 text-[10.5px]"
                        role="group"
                        aria-label="Keep Both order"
                      >
                        <button
                          type="button"
                          onClick={() =>
                            setHunkChoice(hunk.id, {
                              ...choice,
                              order: 'canonical_first',
                            })
                          }
                          className={`px-2 py-0.5 rounded font-medium transition-colors ${
                            choice.order === 'canonical_first'
                              ? 'bg-emerald-600 text-white'
                              : 'text-gray-600 hover:text-gray-900'
                          }`}
                        >
                          Current first
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setHunkChoice(hunk.id, {
                              ...choice,
                              order: 'incoming_first',
                            })
                          }
                          className={`px-2 py-0.5 rounded font-medium transition-colors ${
                            choice.order === 'incoming_first'
                              ? 'bg-emerald-600 text-white'
                              : 'text-gray-600 hover:text-gray-900'
                          }`}
                        >
                          Incoming first
                        </button>
                      </div>
                    )}
                    {activeAgents.length > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setHunkChoice(hunk.id, {
                            kind: 'delegate_agent_synthesis',
                            target_agent_id: synthesisAgentId || activeAgents[0].id,
                            instruction: synthesisNote.trim() || undefined,
                          })
                        }
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium border transition-colors ${
                          choice?.kind === 'delegate_agent_synthesis'
                            ? 'bg-violet-600 text-white border-violet-600'
                            : 'bg-white text-violet-700 border-violet-300 hover:bg-violet-50'
                        }`}
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        Ask Agent to Synthesize
                      </button>
                    )}
                  </div>

                  {/* Synthesis delegation options */}
                  {choice?.kind === 'delegate_agent_synthesis' && activeAgents.length > 0 && (
                    <div className="px-4 py-3 bg-violet-50/60 border-b border-violet-200 flex flex-wrap items-center gap-2 text-xs">
                      <select
                        value={choice.target_agent_id}
                        onChange={(e) => {
                          setSynthesisAgentId(e.target.value);
                          setHunkChoice(hunk.id, {
                            kind: 'delegate_agent_synthesis',
                            target_agent_id: e.target.value,
                            instruction: choice.instruction,
                          });
                        }}
                        className="rounded-md border border-violet-300 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] px-2 py-1 text-xs"
                      >
                        {activeAgents.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.display_name} (@{a.handle})
                          </option>
                        ))}
                      </select>
                      <input
                        value={choice.instruction ?? ''}
                        onChange={(e) => {
                          setSynthesisNote(e.target.value);
                          setHunkChoice(hunk.id, {
                            kind: 'delegate_agent_synthesis',
                            target_agent_id: choice.target_agent_id,
                            instruction: e.target.value,
                          });
                        }}
                        placeholder="Optional guidance (e.g., keep Eq. 1 wording and new citations)"
                        className="flex-1 min-w-[200px] rounded-md border border-violet-300 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] placeholder:text-[var(--cx-text-muted)] px-2.5 py-1 text-xs"
                      />
                    </div>
                  )}

                  {/* Editable Combined Result + Live LaTeX Syntax Guard */}
                  <div className="p-4 space-y-2">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-gray-700">
                        Combined Result (Editable)
                      </span>
                      {preview.syntaxCheck.valid ? (
                        <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 font-medium">
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          TeX Delimiters Valid
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-[11px] text-red-700 font-medium">
                          <AlertTriangle className="w-3.5 h-3.5" />
                          {preview.syntaxCheck.issues[0]?.message ?? 'Unbalanced LaTeX syntax'}
                        </span>
                      )}
                    </div>
                    <textarea
                      value={preview.combinedText}
                      onChange={(e) =>
                        setHunkChoice(hunk.id, {
                          kind: 'manual_edit',
                          resolved_text: e.target.value,
                        })
                      }
                      rows={4}
                      className={`w-full font-mono text-xs rounded-lg border p-2.5 focus:outline-none focus:ring-2 ${
                        preview.syntaxCheck.valid
                          ? 'bg-[var(--cx-editor-bg)] text-[var(--cx-editor-fg)] border-gray-300 focus:ring-indigo-500'
                          : 'bg-red-50/30 text-[var(--cx-editor-fg)] border-red-300 focus:ring-red-400'
                      }`}
                    />
                  </div>
                </section>
              );
            })
          )}

          {error && (
            <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-700">
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-gray-200 bg-white flex items-center justify-between">
          <div className="text-xs text-gray-600">
            {hunks.length > 0
              ? `${readiness.resolvedCount} of ${readiness.totalCount} hunks resolved`
              : 'Ready to merge cleanly'}
            {readiness.hasSyntaxIssues && (
              <span className="ml-2 text-red-600 font-medium">
                (Syntax warning detected — review before applying)
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-medium text-gray-700 hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!readiness.allResolved || mergeProposal.isPending}
              onClick={() => void handleApply()}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 disabled:opacity-40"
            >
              <Check className="w-3.5 h-3.5" />
              {mergeProposal.isPending
                ? readiness.hasSynthesisDelegation
                  ? 'Sending Synthesis Request...'
                  : 'Applying...'
                : readiness.hasSynthesisDelegation
                  ? 'Send Synthesis Request to Agent'
                  : 'Apply Merged Resolution'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
