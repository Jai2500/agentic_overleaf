import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  ChevronLeft,
  Maximize2,
  Minimize2,
  ShieldAlert,
  MessagesSquare,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import {
  Compartment,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  StateField,
  Transaction,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
  type DecorationSet,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import type {
  ConflictHunk,
  HunkResolutionAction,
  MergeWarning,
  Principal,
  Proposal,
  TrackChangeOverlap,
} from '@colatex/shared';
import {
  ApiClientError,
  apiClient,
  type ProposalConflictReport,
} from '../api/client';
import {
  queryKeys,
  useCreateDiscussion,
  useMergeProposal,
} from '../api/queries';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useResolvedTheme } from '../stores/useResolvedTheme';
import {
  createLatexThemeExtensions,
  latexLanguageSupport,
} from '../editor/latexLanguage';
import {
  buildMergeResolutionPayload,
  classifyCombinedResultLines,
  evaluateHunkPreview,
  extractBlockingWarningsFromMergeError,
  formatRawConflictPreview,
  getDefaultKeepBothSeparator,
  mergeUniqueBlockingWarnings,
  preserveChoicesOnRefresh,
  type HunkChoiceMap,
  type HunkPreviewState,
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
}> = React.memo(({ baseText, targetText, accent }) => {
  const tokens = useMemo(
    () => (targetText ? computeWordDiffTokens(baseText, targetText) : []),
    [baseText, targetText],
  );
  if (!targetText) {
    return <span className="italic opacity-65">(deleted / empty)</span>;
  }
  const addCls =
    accent === 'ours'
      ? 'cx-clash-mark-ours rounded-xs px-0.5 font-medium'
      : 'cx-clash-mark-theirs rounded-xs px-0.5 font-medium';

  return (
    <>
      {tokens.map((tok, i) => {
        if (tok.kind === 'same') {
          return <React.Fragment key={i}>{tok.text}</React.Fragment>;
        }
        if (tok.kind === 'add') {
          return (
            <mark key={i} className={addCls}>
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
});

const setOriginHighlightEffect = StateEffect.define<{
  baseText: string;
  oursText: string;
  theirsText: string;
}>();

function buildOriginDecorations(
  doc: EditorState['doc'],
  ctx: { baseText: string; oursText: string; theirsText: string },
): DecorationSet {
  const origins = classifyCombinedResultLines(
    doc.toString(),
    ctx.baseText,
    ctx.oursText,
    ctx.theirsText,
  );
  const builder = new RangeSetBuilder<Decoration>();
  const lineCount = doc.lines;
  for (let i = 1; i <= lineCount; i++) {
    const origin = origins[i - 1] ?? 'both';
    if (origin === 'both') continue;
    const line = doc.line(i);
    builder.add(
      line.from,
      line.from,
      Decoration.line({ class: `cm-clash-line-${origin}` }),
    );
  }
  return builder.finish();
}

interface OriginHighlightState {
  baseText: string;
  oursText: string;
  theirsText: string;
  decos: DecorationSet;
}

const originHighlightField = StateField.define<OriginHighlightState>({
  create(state) {
    const initial = { baseText: '', oursText: '', theirsText: '' };
    return {
      ...initial,
      decos: buildOriginDecorations(state.doc, initial),
    };
  },
  update(value, tr) {
    let ctx = {
      baseText: value.baseText,
      oursText: value.oursText,
      theirsText: value.theirsText,
    };
    let ctxChanged = false;
    for (const eff of tr.effects) {
      if (eff.is(setOriginHighlightEffect)) {
        ctx = eff.value;
        ctxChanged = true;
      }
    }
    if (!tr.docChanged && !ctxChanged) return value;
    return {
      ...ctx,
      decos: buildOriginDecorations(tr.state.doc, ctx),
    };
  },
  provide: (field) => EditorView.decorations.from(field, (v) => v.decos),
});

interface CombinedResultCodeMirrorProps {
  value: string;
  baseText: string;
  oursText: string;
  theirsText: string;
  hasError: boolean;
  onChange: (nextValue: string) => void;
}

const CombinedResultCodeMirror: React.FC<CombinedResultCodeMirrorProps> = ({
  value,
  baseText,
  oursText,
  theirsText,
  hasError,
  onChange,
}) => {
  const { activeTheme, config } = useResolvedTheme();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const themeCompartmentRef = useRef<Compartment>(new Compartment());
  const syncingExternalRef = useRef(false);
  const lastOriginCtxRef = useRef({ baseText, oursText, theirsText });
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const initialPropsRef = useRef({
    value,
    baseText,
    oursText,
    theirsText,
    activeTheme,
    editorFontSize: config.editorFontSize,
  });

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const init = initialPropsRef.current;

    const state = EditorState.create({
      doc: init.value,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.lineWrapping,
        latexLanguageSupport,
        themeCompartmentRef.current.of(
          createLatexThemeExtensions(init.activeTheme, Math.max(12, init.editorFontSize - 1)),
        ),
        originHighlightField,
        EditorView.updateListener.of((update) => {
          if (!update.docChanged || syncingExternalRef.current) return;
          onChangeRef.current(update.state.doc.toString());
        }),
        EditorView.theme({
          '&': { height: '100%' },
          '.cm-scroller': { overflow: 'auto', lineHeight: '1.6' },
          '.cm-content': { padding: '8px 0' },
          '.cm-line': { paddingLeft: '9px', paddingRight: '10px' },
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    view.dispatch({
      effects: setOriginHighlightEffect.of({
        baseText: init.baseText,
        oursText: init.oursText,
        theirsText: init.theirsText,
      }),
      annotations: Transaction.addToHistory.of(false),
    });
    lastOriginCtxRef.current = {
      baseText: init.baseText,
      oursText: init.oursText,
      theirsText: init.theirsText,
    };
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: themeCompartmentRef.current.reconfigure(
        createLatexThemeExtensions(activeTheme, Math.max(12, config.editorFontSize - 1)),
      ),
    });
  }, [activeTheme, config.editorFontSize]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const currentDoc = view.state.doc.toString();
    const needsDocSync = currentDoc !== value;
    const prevCtx = lastOriginCtxRef.current;
    const ctxChanged =
      prevCtx.baseText !== baseText ||
      prevCtx.oursText !== oursText ||
      prevCtx.theirsText !== theirsText;
    if (!needsDocSync && !ctxChanged) return;

    lastOriginCtxRef.current = { baseText, oursText, theirsText };
    syncingExternalRef.current = true;
    try {
      view.dispatch({
        ...(needsDocSync
          ? {
              changes: { from: 0, to: view.state.doc.length, insert: value },
              annotations: Transaction.addToHistory.of(false),
            }
          : {}),
        ...(ctxChanged
          ? { effects: setOriginHighlightEffect.of({ baseText, oursText, theirsText }) }
          : {}),
      });
    } finally {
      syncingExternalRef.current = false;
    }
  }, [value, baseText, oursText, theirsText]);

  return (
    <div
      ref={hostRef}
      className={`flex-1 min-h-0 w-full rounded-lg border overflow-hidden ${
        hasError
          ? 'border-red-300 ring-1 ring-red-200'
          : 'border-gray-300 focus-within:ring-2 focus-within:ring-indigo-500/40'
      }`}
    />
  );
};

export const ClashResolverModal: React.FC<ClashResolverModalProps> = ({
  projectId,
  proposal,
  agents,
  onClose,
}) => {
  const qc = useQueryClient();
  const mergeProposal = useMergeProposal(projectId);
  const createDiscussion = useCreateDiscussion(projectId);
  const openDiscussionThread = useWorkspaceStore((s) => s.openDiscussionThread);
  const openDrawerTab = useWorkspaceStore((s) => s.openDrawerTab);

  const [loading, setLoading] = useState(false);
  const [report, setReport] = useState<ProposalConflictReport | null>(null);
  const [choices, setChoices] = useState<HunkChoiceMap>({});
  const [baseExpandedMap, setBaseExpandedMap] = useState<Record<string, boolean>>({});
  const [activeHunkIdx, setActiveHunkIdx] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);
  const [rawView, setRawView] = useState(false);
  const [synthesisAgentId, setSynthesisAgentId] = useState<string>('');
  const [synthesisNote, setSynthesisNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const [pendingOverlaps, setPendingOverlaps] = useState<TrackChangeOverlap[] | null>(null);
  const [postResolutionWarnings, setPostResolutionWarnings] = useState<MergeWarning[]>([]);
  const [blockingAcknowledged, setBlockingAcknowledged] = useState(false);
  const [askingFix, setAskingFix] = useState(false);
  const [recheckNonce, setRecheckNonce] = useState(0);

  const proposalId = proposal?.id ?? null;
  const proposalMergeabilityRef = useRef<Proposal['mergeability'] | null>(
    proposal?.mergeability ?? null,
  );
  proposalMergeabilityRef.current = proposal?.mergeability ?? null;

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
      setActiveHunkIdx(0);
      setError(null);
      setRefreshNotice(null);
      setPendingOverlaps(null);
      setPostResolutionWarnings([]);
      setBlockingAcknowledged(false);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setPendingOverlaps(null);
    setPostResolutionWarnings([]);
    setBlockingAcknowledged(false);

    apiClient
      .checkProposalConflicts(projectId, proposalId)
      .then((res) => {
        if (cancelled) return;
        setReport(res);
        setChoices((prev) =>
          recheckNonce > 0 ? preserveChoicesOnRefresh(prev, res.conflicts ?? []) : {},
        );
        setActiveHunkIdx((idx) =>
          res.conflicts.length > 0 ? Math.min(idx, res.conflicts.length - 1) : 0,
        );
        setBaseExpandedMap((prev) => {
          const next = { ...prev };
          for (const h of res.conflicts ?? []) {
            if (next[h.id] === undefined) {
              next[h.id] = shouldAutoExpandBase(h);
            }
          }
          return next;
        });
        if (
          proposalMergeabilityRef.current &&
          res.mergeability !== proposalMergeabilityRef.current
        ) {
          void qc.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
        }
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
  }, [projectId, proposalId, recheckNonce, qc]);

  const hunks: ConflictHunk[] = useMemo(() => report?.conflicts ?? [], [report?.conflicts]);
  const hunkPreviewCacheRef = useRef<
    Map<
      string,
      {
        hunk: ConflictHunk;
        choice: HunkResolutionAction | undefined;
        preview: HunkPreviewState;
      }
    >
  >(new Map());

  const readiness = useMemo(() => {
    const cache = hunkPreviewCacheRef.current;
    const activeIds = new Set(hunks.map((h) => h.id));
    for (const cachedId of Array.from(cache.keys())) {
      if (!activeIds.has(cachedId)) cache.delete(cachedId);
    }
    const previews = hunks.map((hunk) => {
      const choice = choices[hunk.id];
      const cached = cache.get(hunk.id);
      if (cached && cached.hunk === hunk && cached.choice === choice) {
        return cached.preview;
      }
      const preview = evaluateHunkPreview(hunk, choice);
      cache.set(hunk.id, { hunk, choice, preview });
      return preview;
    });
    const resolvedCount = previews.filter((p) => p.action !== null).length;
    const hasSyntaxIssues = previews.some(
      (p) => p.action !== null && !p.delegatesSynthesis && !p.syntaxCheck.valid,
    );
    const hasConflictMarkers = previews.some(
      (p) => p.action !== null && !p.delegatesSynthesis && p.hasConflictMarkers,
    );
    const hasSynthesisDelegation = previews.some((p) => p.delegatesSynthesis);
    return {
      resolvedCount,
      totalCount: hunks.length,
      allResolved: hunks.length === 0 || resolvedCount === hunks.length,
      hasSyntaxIssues,
      hasConflictMarkers,
      hasSynthesisDelegation,
      previews,
    };
  }, [hunks, choices]);

  if (!proposal) return null;

  const blockingWarnings = mergeUniqueBlockingWarnings(
    report?.merge_warnings,
    postResolutionWarnings,
  );
  const overlapsToDisplay =
    pendingOverlaps ??
    (report?.track_change_overlaps && report.track_change_overlaps.length > 0
      ? report.track_change_overlaps
      : null);

  const safeIdx = hunks.length > 0 ? Math.min(activeHunkIdx, hunks.length - 1) : 0;
  const activeHunk = hunks[safeIdx] ?? null;
  const activeChoice = activeHunk ? choices[activeHunk.id] : undefined;
  const activePreview = activeHunk ? readiness.previews[safeIdx] ?? null : null;

  const setHunkChoice = (hunkId: string, action: HunkResolutionAction) => {
    setChoices((prev) => ({ ...prev, [hunkId]: action }));
    setPostResolutionWarnings((prev) => (prev.length > 0 ? [] : prev));
    setBlockingAcknowledged(false);
  };

  const handleApply = async (options?: {
    trackChangePolicy?: 'block_on_overlap' | 'mark_stale';
    acknowledgeWarnings?: boolean;
  }) => {
    setError(null);
    setRefreshNotice(null);
    const shouldAcknowledgeWarnings =
      options?.acknowledgeWarnings === true && blockingWarnings.length > 0;
    try {
      const payload = buildMergeResolutionPayload({
        hunks,
        choices,
        expectedLiveHeadVector: report?.live_head_vector,
        expectedMergedHashes: report?.merged_hashes ?? {},
        expectedProposalRevision: report?.proposal_revision ?? proposal.revision_number,
        expectedHeadCommitOid: report?.proposal_head_commit_oid ?? proposal.head_commit_oid,
        ...(shouldAcknowledgeWarnings ? { acknowledgeWarnings: true } : {}),
        trackChangePolicy: options?.trackChangePolicy,
        commitMessage: `Resolve clash and merge proposal: ${proposal.title}`,
      });
      const res = await mergeProposal.mutateAsync({ proposalId: proposal.id, input: payload });
      onClose();
      if (res?.delegated_synthesis && res.discussion_id) {
        openDiscussionThread(res.discussion_id);
      }
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        if (err.code === 'merge_warnings_require_acknowledgement') {
          const extracted = extractBlockingWarningsFromMergeError(err.details, {
            filePath: activeHunk?.file_path ?? proposal.files_touched[0] ?? '',
            startLine: activeHunk?.start_line ?? 1,
            endLine: activeHunk?.end_line ?? activeHunk?.start_line ?? 1,
            message: err.message,
          });
          setPostResolutionWarnings(extracted);
          setBlockingAcknowledged(false);
          setRefreshNotice(
            'Your chosen resolution triggered blocking structural or verification warnings. Fix the edit below or confirm the checkbox to merge anyway.',
          );
          return;
        }
        if (err.code === 'live_head_changed') {
          try {
            const refreshed = await apiClient.checkProposalConflicts(projectId, proposal.id);
            setReport(refreshed);
            setPostResolutionWarnings([]);
            setBlockingAcknowledged(false);
            setChoices((prev) => preserveChoicesOnRefresh(prev, refreshed.conflicts ?? []));
            setActiveHunkIdx((idx) =>
              refreshed.conflicts.length > 0 ? Math.min(idx, refreshed.conflicts.length - 1) : 0,
            );
            void qc.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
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

  const handleAskAgentToFixBlocking = async () => {
    setError(null);
    setAskingFix(true);
    try {
      if (proposal.linked_discussion_id) {
        onClose();
        openDiscussionThread(proposal.linked_discussion_id);
        return;
      }
      const targetAgent =
        activeAgents.find((a) => a.id === proposal.author_principal_id) ?? activeAgents[0] ?? null;
      const mentionPrefix = targetAgent ? `@${targetAgent.handle} ` : '';
      const warningBullets = blockingWarnings
        .map((w) => `- **${w.file_path}:${w.start_line}** (${w.kind}): ${w.message}`)
        .join('\n');
      const thread = await createDiscussion.mutateAsync({
        title: `Fix blocking merge warnings: ${proposal.title}`,
        scope_type: 'proposal',
        scope_ref: proposal.id,
        stage: 'synthesize',
        topics: ['merge-gate'],
        initial_message: {
          message_type: 'question',
          body_md: `${mentionPrefix}Please update proposal \`${proposal.id}\` to resolve the following blocking structural / verification gate warnings:\n\n${warningBullets}\n\nCall \`read_document\` to fetch the latest \`rev_id\`, then call \`update_proposal\` with \`base_rev_id\`.`,
          mentions: targetAgent ? [targetAgent.handle] : [],
        },
      });
      onClose();
      openDiscussionThread(thread.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create fix request discussion');
    } finally {
      setAskingFix(false);
    }
  };

  const isStructuralGateOnly = hunks.length === 0 && blockingWarnings.length > 0;

  return (
    <div
      className={`fixed inset-0 z-50 bg-black/60 flex items-center justify-center ${
        fullscreen ? 'p-0' : 'p-4'
      }`}
    >
      <div
        className={`bg-white border border-gray-200 shadow-2xl flex flex-col overflow-hidden ${
          fullscreen
            ? 'w-screen h-screen max-w-none rounded-none'
            : 'w-[95vw] max-w-[1440px] h-[90vh] rounded-2xl'
        }`}
      >
        {/* Header */}
        <div className="px-4 py-2.5 border-b border-gray-200 flex items-center justify-between gap-3 shrink-0 bg-white">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-red-50 border border-red-200 flex items-center justify-center shrink-0">
              {isStructuralGateOnly ? (
                <ShieldAlert className="w-4 h-4 text-red-600" />
              ) : (
                <Zap className="w-4 h-4 text-red-600" />
              )}
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-gray-900 truncate">
                {isStructuralGateOnly
                  ? `Structural / Verification Gate · ${proposal.title}`
                  : `3-Way Semantic Clash Resolver · ${proposal.title}`}
              </h2>
              <p className="text-[11px] text-gray-500 truncate">
                Live `.tex` files are never polluted with conflict markers.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={loading}
              onClick={() => setRecheckNonce((n) => n + 1)}
              className="inline-flex items-center gap-1 text-xs text-gray-600 px-2 py-1 rounded-md border border-gray-200 hover:bg-gray-50 disabled:opacity-50 whitespace-nowrap"
              title="Re-evaluate conflicts against latest canonical manuscript"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              Re-check
            </button>
            <button
              type="button"
              onClick={() => setFullscreen((v) => !v)}
              className="inline-flex items-center gap-1 text-xs text-gray-600 px-2 py-1 rounded-md border border-gray-200 hover:bg-gray-50 whitespace-nowrap"
              title={fullscreen ? 'Exit fullscreen' : 'Expand to fullscreen'}
              aria-label={fullscreen ? 'Exit fullscreen' : 'Expand to fullscreen'}
            >
              {fullscreen ? (
                <Minimize2 className="w-3.5 h-3.5" />
              ) : (
                <Maximize2 className="w-3.5 h-3.5" />
              )}
              <span className="hidden sm:inline">{fullscreen ? 'Restore' : 'Fullscreen'}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 rounded-md text-gray-400 hover:text-gray-700 hover:bg-gray-100"
              aria-label="Close clash resolver"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Single-Clash Focus Stepper Bar (when hunks.length > 1) */}
        {!loading && hunks.length > 1 && (
          <div className="px-4 py-1.5 border-b border-gray-200 bg-gray-50 flex flex-wrap items-center justify-between gap-2 shrink-0 text-xs">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={safeIdx === 0}
                onClick={() => setActiveHunkIdx((i) => Math.max(0, i - 1))}
                className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded border border-gray-200 bg-white text-gray-700 hover:bg-gray-100 disabled:opacity-35"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                Prev
              </button>
              <span className="text-[11px] font-semibold text-gray-700 px-1">
                Clash {safeIdx + 1} of {hunks.length}
              </span>
              <button
                type="button"
                disabled={safeIdx >= hunks.length - 1}
                onClick={() => setActiveHunkIdx((i) => Math.min(hunks.length - 1, i + 1))}
                className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded border border-gray-200 bg-white text-gray-700 hover:bg-gray-100 disabled:opacity-35"
              >
                Next
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1">
              {hunks.map((h, i) => {
                const isResolved = Boolean(choices[h.id]);
                const isActive = i === safeIdx;
                return (
                  <button
                    key={h.id}
                    type="button"
                    onClick={() => setActiveHunkIdx(i)}
                    title={`${h.file_path}:${h.start_line}–${h.end_line}`}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[10.5px] font-medium transition-colors ${
                      isActive
                        ? 'bg-indigo-600 text-white border-indigo-600'
                        : isResolved
                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
                          : 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'
                    }`}
                  >
                    <span>{isResolved ? '✓' : '⚡'}</span>
                    <span>#{i + 1}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Alerts Strip (Refresh notice / Blocking Warnings alongside hunks / Track-Change Overlaps / Error) */}
        {(refreshNotice ||
          (!isStructuralGateOnly && blockingWarnings.length > 0) ||
          (overlapsToDisplay && overlapsToDisplay.length > 0) ||
          error) && (
          <div className="px-4 py-2 border-b border-gray-200 bg-[#F8F9FA] space-y-2 shrink-0">
            {refreshNotice && (
              <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-1.5 text-xs text-amber-800 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{refreshNotice}</span>
              </div>
            )}

            {!isStructuralGateOnly && blockingWarnings.length > 0 && (
              <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-2 text-xs text-red-900 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-red-800">
                    <ShieldAlert className="w-4 h-4 shrink-0" />
                    {blockingWarnings.length} Blocking Structural / Verification Warning
                    {blockingWarnings.length === 1 ? '' : 's'}
                  </span>
                  <button
                    type="button"
                    disabled={askingFix || createDiscussion.isPending}
                    onClick={() => void handleAskAgentToFixBlocking()}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-violet-300 bg-violet-50 text-violet-800 text-[11px] font-medium hover:bg-violet-100 disabled:opacity-40"
                  >
                    <MessagesSquare className="w-3 h-3" />
                    {askingFix ? 'Opening...' : 'Ask Agent to Fix'}
                  </button>
                </div>
                <ul className="space-y-1 text-[11px] text-red-800">
                  {blockingWarnings.map((w, idx) => (
                    <li key={idx} className="leading-snug">
                      <span className="font-mono font-semibold">
                        {w.file_path}:{w.start_line}
                      </span>{' '}
                      ({w.kind}): {w.message}
                    </li>
                  ))}
                </ul>
                <label className="inline-flex items-center gap-1.5 text-[11px] font-medium text-red-900 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={blockingAcknowledged}
                    onChange={(e) => setBlockingAcknowledged(e.target.checked)}
                    className="rounded border-red-300 text-red-600"
                  />
                  I have reviewed these blocking warnings and confirm merging anyway
                </label>
              </div>
            )}

            {overlapsToDisplay && overlapsToDisplay.length > 0 && (
              <div className="rounded-lg bg-amber-50 border border-amber-300 px-3 py-2 text-xs text-amber-900 flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
                  <span>
                    <strong>
                      {overlapsToDisplay.length} open Track Change
                      {overlapsToDisplay.length === 1 ? '' : 's'} overlap this merge.
                    </strong>{' '}
                    Review human suggestions first, or flag overlapping suggestions stale.
                  </span>
                </span>
                <div className="flex items-center gap-2">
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
                    disabled={
                      !readiness.allResolved ||
                      readiness.hasConflictMarkers ||
                      (!isStructuralGateOnly && blockingWarnings.length > 0 && !blockingAcknowledged) ||
                      mergeProposal.isPending
                    }
                    onClick={() =>
                      void handleApply({
                        trackChangePolicy: 'mark_stale',
                        acknowledgeWarnings:
                          isStructuralGateOnly || (blockingWarnings.length > 0 && blockingAcknowledged),
                      })
                    }
                    className="px-2.5 py-1 rounded-md bg-amber-600 text-white text-[11px] font-medium hover:bg-amber-700 disabled:opacity-40"
                  >
                    Merge &amp; Flag Suggestions Stale
                  </button>
                </div>
              </div>
            )}

            {error && (
              <div className="rounded-lg bg-red-50 border border-red-200 px-3 py-1.5 text-xs text-red-700">
                {error}
              </div>
            )}
          </div>
        )}

        {/* Fixed-Height 3-Way Split Viewport */}
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden bg-[#F8F9FA]">
          {loading ? (
            <div className="flex-1 flex items-center justify-center text-xs text-gray-500">
              Running Stage-2 LaTeX semantic 3-way merge check...
            </div>
          ) : isStructuralGateOnly ? (
            <div className="flex-1 overflow-y-auto p-6 flex items-start justify-center">
              <div className="w-full max-w-2xl bg-white rounded-xl border border-red-200 p-5 space-y-4 shadow-2xs">
                <div className="flex items-start gap-3">
                  <div className="w-9 h-9 rounded-lg bg-red-50 border border-red-200 flex items-center justify-center shrink-0">
                    <ShieldAlert className="w-5 h-5 text-red-600" />
                  </div>
                  <div className="space-y-1">
                    <h3 className="text-sm font-semibold text-gray-900">
                      Structural / Verification Gate Blocked Auto-Merge
                    </h3>
                    <p className="text-xs text-gray-600 leading-relaxed">
                      Text lines merged without raw clashes, but deterministic LaTeX verification
                      flagged {blockingWarnings.length} blocking issue
                      {blockingWarnings.length === 1 ? '' : 's'}. Review below before merging or
                      send back to the agent to fix.
                    </p>
                  </div>
                </div>

                <div className="space-y-2">
                  {blockingWarnings.map((w, idx) => (
                    <div
                      key={idx}
                      className="rounded-lg bg-red-50 border border-red-200 px-3 py-2.5 text-xs text-red-800 space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2 font-mono text-[11px] font-semibold">
                        <span>
                          {w.file_path}:{w.start_line}
                          {w.end_line > w.start_line ? `–${w.end_line}` : ''}
                        </span>
                        <span className="uppercase tracking-wide text-[10px] opacity-80">
                          {w.kind}
                        </span>
                      </div>
                      <p className="leading-relaxed">{w.message}</p>
                    </div>
                  ))}
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-gray-200">
                  <button
                    type="button"
                    disabled={askingFix || createDiscussion.isPending}
                    onClick={() => void handleAskAgentToFixBlocking()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-violet-300 bg-violet-50 text-violet-800 text-xs font-medium hover:bg-violet-100 disabled:opacity-40"
                  >
                    <MessagesSquare className="w-3.5 h-3.5" />
                    {askingFix ? 'Opening Discussion...' : 'Ask Agent to Fix'}
                  </button>
                  <button
                    type="button"
                    disabled={mergeProposal.isPending}
                    onClick={() => void handleApply({ acknowledgeWarnings: true })}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 disabled:opacity-40"
                  >
                    <Check className="w-3.5 h-3.5" />
                    {mergeProposal.isPending ? 'Merging...' : 'Acknowledge Warning & Merge'}
                  </button>
                </div>
              </div>
            </div>
          ) : !activeHunk || !activePreview ? (
            <div className="flex-1 flex items-center justify-center p-6">
              <div className="bg-white rounded-xl border border-emerald-200 p-6 text-center space-y-2 max-w-md">
                <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto" />
                <p className="text-sm font-semibold text-gray-900">No remaining semantic clashes</p>
                <p className="text-xs text-gray-600">
                  This proposal merges cleanly into the current canonical manuscript.
                </p>
              </div>
            </div>
          ) : (
            <div className="flex-1 min-h-0 flex flex-col bg-white overflow-hidden">
              {/* Active Hunk Metadata Header */}
              <div className="px-4 py-1.5 bg-gray-50 border-b border-gray-200 flex items-center justify-between gap-2 text-xs shrink-0">
                <div className="flex items-center gap-2 font-medium text-gray-800 min-w-0">
                  <span className="px-2 py-0.5 rounded-full bg-red-100 text-red-700 text-[10px] font-semibold shrink-0">
                    Clash {safeIdx + 1} of {hunks.length}
                  </span>
                  <span className="font-mono text-gray-700 truncate">
                    {activeHunk.file_path}:{activeHunk.start_line}–{activeHunk.end_line}
                  </span>
                  {activeHunk.section_path && (
                    <span className="text-gray-500 truncate">({activeHunk.section_path})</span>
                  )}
                </div>
                <span className="text-[10.5px] uppercase tracking-wide text-gray-400 shrink-0">
                  {activeHunk.unit_kind}
                </span>
              </div>

              {/* Collapsible Common Base (at draft time) */}
              {!rawView && (
                <div className="border-b border-gray-200 bg-[var(--cx-surface-subtle)] shrink-0">
                  <button
                    type="button"
                    aria-expanded={Boolean(baseExpandedMap[activeHunk.id])}
                    onClick={() =>
                      setBaseExpandedMap((prev) => ({
                        ...prev,
                        [activeHunk.id]: !prev[activeHunk.id],
                      }))
                    }
                    className="w-full px-4 py-1.5 flex items-center justify-between gap-2 text-left text-[11px] font-medium text-gray-600 hover:text-gray-900 transition-colors"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      {baseExpandedMap[activeHunk.id] ? (
                        <ChevronDown className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span className="uppercase tracking-wide font-semibold">
                        Common Base (at draft time)
                      </span>
                    </span>
                    <span className="text-[10px] text-gray-400">
                      {baseExpandedMap[activeHunk.id] ? 'Hide base' : 'Show base'}
                    </span>
                  </button>
                  {baseExpandedMap[activeHunk.id] && (
                    <div className="px-4 pb-2.5 max-h-36 overflow-y-auto">
                      <pre className="p-2.5 rounded-lg bg-[var(--cx-surface)] border border-gray-200 font-mono text-xs text-gray-700 whitespace-pre-wrap break-words leading-relaxed">
                        {activeHunk.base_text || '(empty in base)'}
                      </pre>
                    </div>
                  )}
                </div>
              )}

              {/* Top Half: Independently Scrollable Current Live (Ours) & Incoming (Theirs) */}
              {rawView ? (
                <div className="flex-1 min-h-0 overflow-y-auto bg-slate-900">
                  <pre className="p-4 text-slate-100 font-mono text-xs overflow-x-auto leading-relaxed">
                    {formatRawConflictPreview(activeHunk, 'CURRENT LIVE', proposal.title)}
                  </pre>
                </div>
              ) : (
                <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-gray-200 overflow-hidden">
                  <div className="flex flex-col min-h-0 p-3 gap-1.5">
                    <div className="cx-clash-label-ours inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide shrink-0">
                      <span
                        className="w-2.5 h-2.5 rounded-xs shrink-0"
                        style={{ backgroundColor: 'var(--cx-clash-ours)' }}
                      />
                      Current Live (Ours)
                    </div>
                    <pre className="cx-clash-pane-ours flex-1 min-h-0 overflow-y-auto p-3 rounded-lg font-mono text-xs whitespace-pre-wrap break-words leading-relaxed">
                      <WordDiffHighlight
                        baseText={activeHunk.base_text}
                        targetText={activeHunk.ours_text}
                        accent="ours"
                      />
                    </pre>
                  </div>
                  <div className="flex flex-col min-h-0 p-3 gap-1.5">
                    <div className="cx-clash-label-theirs inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide shrink-0">
                      <span
                        className="w-2.5 h-2.5 rounded-xs shrink-0"
                        style={{ backgroundColor: 'var(--cx-clash-theirs)' }}
                      />
                      Incoming Proposal (Theirs)
                    </div>
                    <pre className="cx-clash-pane-theirs flex-1 min-h-0 overflow-y-auto p-3 rounded-lg font-mono text-xs whitespace-pre-wrap break-words leading-relaxed">
                      <WordDiffHighlight
                        baseText={activeHunk.base_text}
                        targetText={activeHunk.theirs_text}
                        accent="theirs"
                      />
                    </pre>
                  </div>
                </div>
              )}

              {/* Middle Compact Action Strip */}
              <div className="px-4 py-2 bg-gray-50 border-y border-gray-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide mr-0.5">
                    Resolve:
                  </span>
                  <button
                    type="button"
                    onClick={() => setHunkChoice(activeHunk.id, { kind: 'accept_canonical' })}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium border transition-colors ${
                      activeChoice?.kind === 'accept_canonical'
                        ? 'bg-[var(--cx-text)] text-[var(--cx-surface)] border-[var(--cx-text)]'
                        : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-100'
                    }`}
                  >
                    1. Keep Current
                  </button>
                  <button
                    type="button"
                    onClick={() => setHunkChoice(activeHunk.id, { kind: 'accept_incoming' })}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium border transition-colors ${
                      activeChoice?.kind === 'accept_incoming'
                        ? 'bg-indigo-600 text-white border-indigo-600'
                        : 'bg-white text-indigo-700 border-indigo-300 hover:bg-indigo-50'
                    }`}
                  >
                    2. Accept Incoming
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setHunkChoice(activeHunk.id, {
                        kind: 'accept_both',
                        order:
                          activeChoice?.kind === 'accept_both'
                            ? activeChoice.order
                            : 'canonical_first',
                        separator: getDefaultKeepBothSeparator(activeHunk.unit_kind),
                      })
                    }
                    className={`px-2.5 py-1 rounded-md text-xs font-medium border transition-colors ${
                      activeChoice?.kind === 'accept_both'
                        ? 'bg-emerald-600 text-white border-emerald-600'
                        : 'bg-white text-emerald-800 border-emerald-300 hover:bg-emerald-50'
                    }`}
                  >
                    3. Keep Both
                  </button>
                  {activeChoice?.kind === 'accept_both' && (
                    <div
                      className="inline-flex items-center rounded-md border border-emerald-300 bg-[var(--cx-surface)] p-0.5 text-[10.5px]"
                      role="group"
                      aria-label="Keep Both order"
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setHunkChoice(activeHunk.id, {
                            ...activeChoice,
                            order: 'canonical_first',
                          })
                        }
                        className={`px-2 py-0.5 rounded font-medium transition-colors ${
                          activeChoice.order === 'canonical_first'
                            ? 'bg-emerald-600 text-white'
                            : 'text-gray-600 hover:text-gray-900'
                        }`}
                      >
                        Current first
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setHunkChoice(activeHunk.id, {
                            ...activeChoice,
                            order: 'incoming_first',
                          })
                        }
                        className={`px-2 py-0.5 rounded font-medium transition-colors ${
                          activeChoice.order === 'incoming_first'
                            ? 'bg-emerald-600 text-white'
                            : 'text-gray-600 hover:text-gray-900'
                        }`}
                      >
                        Incoming first
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      setHunkChoice(activeHunk.id, {
                        kind: 'manual_edit',
                        resolved_text: formatRawConflictPreview(
                          activeHunk,
                          'Current Live',
                          'Incoming Proposal',
                        ),
                      })
                    }
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium border bg-white text-gray-700 border-gray-300 hover:bg-gray-100 transition-colors"
                    title="Populate Combined Result with standard Git diff3 conflict markers for manual editing"
                  >
                    <Code2 className="w-3.5 h-3.5" />
                    Insert &lt;&lt;&lt; &gt;&gt;&gt; Markers
                  </button>
                  {activeAgents.length > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        setHunkChoice(activeHunk.id, {
                          kind: 'delegate_agent_synthesis',
                          target_agent_id: synthesisAgentId || activeAgents[0].id,
                          instruction: synthesisNote.trim() || undefined,
                        })
                      }
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-xs font-medium border transition-colors ${
                        activeChoice?.kind === 'delegate_agent_synthesis'
                          ? 'bg-violet-600 text-white border-violet-600'
                          : 'bg-white text-violet-700 border-violet-300 hover:bg-violet-50'
                      }`}
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      Ask Agent to Synthesize
                    </button>
                  )}
                </div>

                <label className="inline-flex items-center gap-1.5 text-xs text-gray-600 cursor-pointer px-2 py-1 rounded-md border border-gray-200 bg-white hover:bg-gray-100 whitespace-nowrap shrink-0">
                  <input
                    type="checkbox"
                    checked={rawView}
                    onChange={(e) => setRawView(e.target.checked)}
                    className="rounded border-gray-300 text-indigo-600"
                  />
                  <Code2 className="w-3.5 h-3.5" />
                  Raw LaTeX
                </label>
              </div>

              {/* Synthesis delegation options */}
              {activeChoice?.kind === 'delegate_agent_synthesis' && activeAgents.length > 0 && (
                <div className="px-4 py-2 bg-violet-50/60 border-b border-violet-200 flex flex-wrap items-center gap-2 text-xs shrink-0">
                  <select
                    value={activeChoice.target_agent_id}
                    onChange={(e) => {
                      setSynthesisAgentId(e.target.value);
                      setHunkChoice(activeHunk.id, {
                        kind: 'delegate_agent_synthesis',
                        target_agent_id: e.target.value,
                        instruction: activeChoice.instruction,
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
                    value={activeChoice.instruction ?? ''}
                    onChange={(e) => {
                      setSynthesisNote(e.target.value);
                      setHunkChoice(activeHunk.id, {
                        kind: 'delegate_agent_synthesis',
                        target_agent_id: activeChoice.target_agent_id,
                        instruction: e.target.value,
                      });
                    }}
                    placeholder="Optional guidance (e.g., keep Eq. 1 wording and new citations)"
                    className="flex-1 min-w-[200px] rounded-md border border-violet-300 bg-[var(--cx-surface-subtle)] text-[var(--cx-text)] placeholder:text-[var(--cx-text-muted)] px-2.5 py-1 text-xs"
                  />
                </div>
              )}

              {/* Bottom Half: Spacious Full-Height Color-Coded Combined Result CodeMirror Editor */}
              <div className="flex-1 min-h-[200px] flex flex-col p-3 gap-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="font-semibold text-gray-700">
                      Combined Result (Editable)
                    </span>
                    <div
                      className="inline-flex items-center gap-2.5 text-[10.5px] text-gray-500"
                      aria-label="Line origin color legend"
                    >
                      <span className="inline-flex items-center gap-1">
                        <span
                          className="w-2.5 h-2.5 rounded-xs inline-block"
                          style={{ backgroundColor: 'var(--cx-clash-ours)' }}
                        />
                        Current
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span
                          className="w-2.5 h-2.5 rounded-xs inline-block"
                          style={{ backgroundColor: 'var(--cx-clash-theirs)' }}
                        />
                        Incoming
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <span
                          className="w-2.5 h-2.5 rounded-xs inline-block"
                          style={{ backgroundColor: 'var(--cx-clash-custom)' }}
                        />
                        Edited
                      </span>
                    </div>
                  </div>
                  {activePreview.hasConflictMarkers ? (
                    <span className="inline-flex items-center gap-1 text-[11px] text-red-700 font-medium">
                      <AlertTriangle className="w-3.5 h-3.5" />
                      Remove &lt;&lt;&lt; &gt;&gt;&gt; conflict markers before applying
                    </span>
                  ) : activePreview.syntaxCheck.valid ? (
                    <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 font-medium">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      TeX Delimiters Valid
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[11px] text-red-700 font-medium">
                      <AlertTriangle className="w-3.5 h-3.5" />
                      {activePreview.syntaxCheck.issues[0]?.message ?? 'Unbalanced LaTeX syntax'}
                    </span>
                  )}
                </div>
                <CombinedResultCodeMirror
                  key={activeHunk.id}
                  value={activePreview.combinedText}
                  baseText={activeHunk.base_text}
                  oursText={activeHunk.ours_text}
                  theirsText={activeHunk.theirs_text}
                  hasError={activePreview.hasConflictMarkers || !activePreview.syntaxCheck.valid}
                  onChange={(nextText) =>
                    setHunkChoice(activeHunk.id, {
                      kind: 'manual_edit',
                      resolved_text: nextText,
                    })
                  }
                />
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-4 py-2.5 border-t border-gray-200 bg-white flex items-center justify-between shrink-0">
          <div className="text-xs text-gray-600">
            {isStructuralGateOnly
              ? `${blockingWarnings.length} blocking verification warning${blockingWarnings.length === 1 ? '' : 's'}`
              : hunks.length > 0
                ? `${readiness.resolvedCount} of ${readiness.totalCount} hunks resolved`
                : 'Ready to merge cleanly'}
            {readiness.hasConflictMarkers && (
              <span className="ml-2 text-red-600 font-medium">
                (Remove unresolved &lt;&lt;&lt; &gt;&gt;&gt; conflict markers before applying)
              </span>
            )}
            {!readiness.hasConflictMarkers && readiness.hasSyntaxIssues && (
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
            {!isStructuralGateOnly && (
              <button
                type="button"
                disabled={
                  !readiness.allResolved ||
                  readiness.hasConflictMarkers ||
                  (blockingWarnings.length > 0 && !blockingAcknowledged) ||
                  mergeProposal.isPending
                }
                onClick={() =>
                  void handleApply({
                    acknowledgeWarnings: blockingWarnings.length > 0 && blockingAcknowledged,
                  })
                }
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
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
