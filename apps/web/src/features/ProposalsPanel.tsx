import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  GitPullRequest,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Lock,
  Share2,
  Eye,
  EyeOff,
  Zap,
  Check,
  X,
  RotateCcw,
  FileText,
  Layers,
  ScanEye,
  ExternalLink,
  ChevronDown,
  ChevronUp,
  AlignLeft,
  List,
  MapPin,
  RefreshCw,
  MessageSquare,
  MessagesSquare,
  GitMerge,
  MoreHorizontal,
  Link2,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import type {
  CommentThread,
  DiscussionThread,
  DocumentFile,
  Principal,
  ProjectMemberRole,
  Proposal,
  ProposalRevisionCompareMode,
  TrackChangeOverlap,
  VerificationBadges,
} from '@colatex/shared';
import type { ProjectYjsManager } from '../stores/yjsManager';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { getRoleCapabilities } from '../stores/permissions';
import {
  ApiClientError,
  apiClient,
  type ProposalDetail,
} from '../api/client';
import {
  queryKeys,
  useCreateDiscussion,
  useCreateProposal,
  useLinkProposalToDiscussion,
  useMergeProposal,
  useProposalDetail,
  useProposalRevisionDiff,
  useProposalRevisions,
  useRejectProposal,
  useUpdateProposalVisibility,
} from '../api/queries';
import { buildProposalPreview } from '../api/daemon';
import { PrincipalAvatar, getPrincipalAvatarUrl } from '../components/PrincipalBadge';
import {
  ProposalCompileDiagnosticsPanel,
  formatProposalCompileFailureMessage,
  hasCompileReportPdf,
} from '../components/ProposalCompileDiagnosticsPanel';
import {
  acceptTrackedChange,
  buildProposedTextFromTrackedChanges,
  rejectTrackedChange,
  removeTrackedChangesByIds,
  type ResolvedTrackedChange,
} from '../editor/trackChanges';
import { computeAlignedCardPositions } from './alignedLayout';
import { TrackedChangeCard } from './TrackedChangeCard';
import {
  resolveCommentLocation,
  resolveLinkedCommentsForProposal,
} from './commentLinkage';
import {
  buildSideBySideRows,
  classifyProposalFileChanges,
  collapseDiffContext,
  computeLineDiff,
  extractExpectedMergedHashes,
  isProposalAllNoOp,
  resolveProposalFileDiffView,
  type ProposalDiffLens,
  type ProposalFileChangeSummary,
} from './lineDiff';
import {
  buildRevisionOptions,
  createDefaultRevisionSelection,
  formatBinaryChangeBadge,
  isHistoricalRevisionSelection,
  normalizeRevisionSelection,
  shouldFetchProposalRevisionDiff,
  type ProposalRevisionSelection,
} from './proposalRevisionState';

/**
 * Resolves the discussion thread linked to a proposal across all 3 linkage paths:
 * 1. Explicit `proposal.linked_discussion_id`
 * 2. Bidirectional `discussion.linked_proposal_ids` inclusion (including follow-up/reopened links)
 * 3. Legacy/direct `discussion.scope_type === 'proposal' && discussion.scope_ref === proposal.id`
 */
export function findLinkedDiscussionForProposal(
  proposal: Pick<Proposal, 'id' | 'linked_discussion_id'>,
  discussions: DiscussionThread[],
): DiscussionThread | null {
  return (
    discussions.find((d) => d.id === proposal.linked_discussion_id) ??
    discussions.find((d) => d.linked_proposal_ids?.includes(proposal.id)) ??
    discussions.find((d) => d.scope_type === 'proposal' && d.scope_ref === proposal.id) ??
    null
  );
}

const EMPTY_LINE_OFFSETS: Record<number, number> = {};

export const DEFAULT_VISIBLE_FILE_PILLS = 3;
export const DEFAULT_VISIBLE_DIFF_FILES = 3;

export interface CollapsibleSlice<T> {
  visible: readonly T[];
  hiddenCount: number;
  hasOverflow: boolean;
}

export function sliceCollapsibleList<T>(
  items: readonly T[],
  expanded: boolean,
  defaultLimit: number,
): CollapsibleSlice<T> {
  const safeLimit = Math.max(0, Math.floor(defaultLimit));
  const hasOverflow = items.length > safeLimit;
  if (!hasOverflow || expanded) {
    return {
      visible: items,
      hiddenCount: 0,
      hasOverflow,
    };
  }
  return {
    visible: items.slice(0, safeLimit),
    hiddenCount: items.length - safeLimit,
    hasOverflow: true,
  };
}

interface ProposalsPanelProps {
  projectId: string;
  currentPrincipal: Principal;
  currentUserRole?: ProjectMemberRole;
  principalsById: Map<string, Principal>;
  files: DocumentFile[];
  yjsManager?: ProjectYjsManager | null;
  proposals: Proposal[];
  discussions?: DiscussionThread[];
  comments?: CommentThread[];
  loading?: boolean;
  fetching?: boolean;
  loadError?: string | null;
  onRefresh?: () => void;
  isVisible?: boolean;
}

export function parseRevisionRequests(descriptionMd: string | null | undefined): string[] {
  if (!descriptionMd) return [];
  const entries: string[] = [];
  const pattern = /\*\*Revision Requested:\*\*\s*([\s\S]*?)(?=\n\n\*\*(?:Revision Requested|Rejected):\*\*|$)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(descriptionMd)) !== null) {
    const note = match[1]?.trim();
    if (note) entries.push(note);
  }
  return entries;
}

/**
 * Resolves a superseded proposal reference (full UUID or >=10-char short prefix)
 * against the project's proposals list.
 */
export function resolveSupersededProposal<T extends Pick<Proposal, 'id'>>(
  supId: string,
  proposals: readonly T[],
): T | null {
  const exact = proposals.find((p) => p.id === supId);
  if (exact) return exact;
  if (supId.length >= 10) {
    const prefixMatches = proposals.filter((p) => p.id.startsWith(supId));
    if (prefixMatches.length === 1) return prefixMatches[0];
  }
  return null;
}

/**
 * Excludes older open proposals that are explicitly superseded by another open proposal
 * in the same list (matching exact IDs or unique >=10-char prefixes), keeping only the
 * latest top-level proposals while preventing pathological cycle hiding.
 */
export function filterTopLevelActiveProposals<
  T extends Pick<Proposal, 'id' | 'supersedes_proposal_ids' | 'updated_at'>,
>(activeProposals: readonly T[]): { visible: T[]; supersededIds: Set<string> } {
  const supersededIds = new Set<string>();
  const supersedesMap = new Map<string, Set<string>>();

  for (const p of activeProposals) {
    const targets = new Set<string>();
    for (const supId of p.supersedes_proposal_ids ?? []) {
      const matched = resolveSupersededProposal(supId, activeProposals);
      if (matched && matched.id !== p.id) {
        targets.add(matched.id);
      }
    }
    if (targets.size > 0) {
      supersedesMap.set(p.id, targets);
    }
  }

  for (const p of activeProposals) {
    const targets = supersedesMap.get(p.id);
    if (!targets) continue;
    for (const targetId of targets) {
      // Defensive cycle guard: if target also supersedes p, only suppress the older one
      const reverseTargets = supersedesMap.get(targetId);
      if (reverseTargets?.has(p.id)) {
        const target = activeProposals.find((x) => x.id === targetId);
        if (target && target.updated_at > p.updated_at) {
          continue;
        }
      }
      supersededIds.add(targetId);
    }
  }

  return {
    visible: activeProposals.filter((p) => !supersededIds.has(p.id)),
    supersededIds,
  };
}

function formatVerificationSummary(badges: VerificationBadges): string {
  const parts = [
    `Compile: ${badges.compile_status}`,
    `Refs: ${badges.ref_integrity.replace(/_/g, ' ')}`,
  ];
  const claimCount = badges.novel_claim_flags?.length ?? 0;
  if (claimCount > 0) {
    parts.push(`${claimCount} novel claim${claimCount === 1 ? '' : 's'}`);
  }
  if (typeof badges.page_delta === 'number' && Math.abs(badges.page_delta) >= 0.05) {
    parts.push(
      `Page delta: ${badges.page_delta >= 0 ? '+' : ''}${badges.page_delta.toFixed(1)}p`,
    );
  }
  return parts.join(' · ');
}

function hasNotableVerificationBadges(badges: VerificationBadges): boolean {
  const showCompile = badges.compile_status === 'fail' || badges.compile_status === 'warn';
  const showRefs =
    badges.ref_integrity !== 'ok' && badges.ref_integrity !== 'unchecked';
  const showPageDelta =
    typeof badges.page_delta === 'number' && Math.abs(badges.page_delta) >= 0.05;
  return showCompile || showRefs || showPageDelta;
}

function formatRefsTooltip(badges: VerificationBadges, fallback: string): string {
  const parts: string[] = [];
  const missingRefs = badges.missing_refs ?? [];
  const missingCites = badges.missing_cites ?? [];
  if (missingRefs.length > 0) {
    const shown = missingRefs.slice(0, 5).join(', ');
    const extra = missingRefs.length > 5 ? ` (+${missingRefs.length - 5} more)` : '';
    parts.push(`Missing refs: ${shown}${extra}`);
  }
  if (missingCites.length > 0) {
    const shown = missingCites.slice(0, 5).join(', ');
    const extra = missingCites.length > 5 ? ` (+${missingCites.length - 5} more)` : '';
    parts.push(`Missing cites: ${shown}${extra}`);
  }
  return parts.length > 0 ? parts.join(' · ') : fallback;
}

/**
 * Renders ONLY notable verification signals inline on a proposal card.
 * Routine states (`Compile: unchecked`, `Compile: pass`, `Refs: ok`, `Refs: unchecked`, `0p`)
 * and novel-claim notices stay quiet so cards remain calm and scannable; full status is
 * surfaced via hover tooltips.
 */
const NotableVerificationPills: React.FC<{
  badges: VerificationBadges;
  compileExpanded?: boolean;
  onToggleCompile?: () => void;
}> = ({ badges, compileExpanded = false, onToggleCompile }) => {
  const showCompile = badges.compile_status === 'fail' || badges.compile_status === 'warn';
  const showRefs =
    badges.ref_integrity !== 'ok' && badges.ref_integrity !== 'unchecked';
  const showPageDelta =
    typeof badges.page_delta === 'number' && Math.abs(badges.page_delta) >= 0.05;

  if (!showCompile && !showRefs && !showPageDelta) {
    return null;
  }

  const fullSummary = formatVerificationSummary(badges);
  const refsTooltip = formatRefsTooltip(badges, fullSummary);

  return (
    <>
      {showCompile && (
        <button
          type="button"
          aria-expanded={compileExpanded}
          onClick={onToggleCompile}
          className={`inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] font-medium transition-colors cursor-pointer ${
            badges.compile_status === 'fail'
              ? 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'
              : 'bg-amber-50 text-amber-800 border-amber-200 hover:bg-amber-100'
          } ${compileExpanded ? 'ring-1 ring-indigo-300' : ''}`}
          title="Click to view compile errors/warnings"
        >
          {badges.compile_status === 'fail' ? (
            <XCircle className="w-2.5 h-2.5 shrink-0" />
          ) : (
            <AlertTriangle className="w-2.5 h-2.5 shrink-0" />
          )}
          Compile: {badges.compile_status}
        </button>
      )}

      {showRefs && (
        <span
          className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border text-[10px] font-medium bg-red-50 text-red-700 border-red-200"
          title={refsTooltip}
        >
          <XCircle className="w-2.5 h-2.5 shrink-0" />
          Refs: {badges.ref_integrity.replace(/_/g, ' ')}
        </span>
      )}

      {showPageDelta && typeof badges.page_delta === 'number' && (
        <span
          className="inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-mono font-medium bg-slate-50 text-slate-700 border-slate-200"
          title={fullSummary}
        >
          {badges.page_delta >= 0 ? '+' : ''}
          {Math.abs(badges.page_delta - Math.round(badges.page_delta)) < 0.05
            ? Math.round(badges.page_delta)
            : badges.page_delta.toFixed(1)}
          p
        </span>
      )}
    </>
  );
};

const ProposalDetailInsights: React.FC<{
  projectId: string;
  proposal: Proposal;
  isOpen: boolean;
  canEdit: boolean;
  shouldLoad: boolean;
  onCloseAsAlreadyApplied: () => void;
  closingAlreadyApplied: boolean;
}> = ({
  projectId,
  proposal,
  isOpen,
  canEdit,
  shouldLoad,
  onCloseAsAlreadyApplied,
  closingAlreadyApplied,
}) => {
  const detailQuery = useProposalDetail(projectId, shouldLoad ? proposal.id : null);
  const detail = detailQuery.data;
  if (!detail) return null;

  const warnings = detail.merge_warnings ?? [];
  const blocking = warnings.filter((w) => w.severity === 'blocking');
  const advisory = warnings.filter((w) => w.severity !== 'blocking');
  const allNoOp = proposal.mergeability !== 'conflicted' && isProposalAllNoOp(detail);

  if (blocking.length === 0 && advisory.length === 0 && !allNoOp) {
    return null;
  }

  return (
    <div className="space-y-1.5">
      {allNoOp && isOpen && (
        <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-2.5 py-2 text-[11px] text-emerald-900 flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
            Already on main — all proposed edits are already present.
          </span>
          {canEdit && (
            <button
              type="button"
              disabled={closingAlreadyApplied}
              onClick={onCloseAsAlreadyApplied}
              className="px-2 py-0.5 rounded-md bg-emerald-600 text-white text-[10.5px] font-medium hover:bg-emerald-700 disabled:opacity-50"
            >
              Close as Already Applied
            </button>
          )}
        </div>
      )}

      {blocking.length > 0 && (
        <div className="rounded-lg bg-red-50 border border-red-200 px-2.5 py-2 text-[11px] text-red-700 space-y-1">
          {blocking.map((w, i) => (
            <div key={i} className="flex items-start gap-1.5 leading-snug">
              <XCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{w.message}</span>
            </div>
          ))}
        </div>
      )}

      {advisory.length > 0 && (
        <div className="rounded-lg bg-amber-50 border border-amber-200 px-2.5 py-2 text-[11px] text-amber-800 space-y-1">
          {advisory.map((w, i) => (
            <div key={i} className="flex items-start gap-1.5 leading-snug">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{w.message}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

const ProposalExpandedDiff: React.FC<{
  projectId: string;
  proposal: Proposal;
  diffLayout: 'inline' | 'side-by-side';
  fileChangeByPath: Map<string, ProposalFileChangeSummary>;
  onOpenFileTab: (filePath: string) => void;
  isInspecting?: boolean;
  onToggleOverlay?: () => void;
  initialCompareTo?: ProposalRevisionCompareMode;
  initialCompareNonce?: number;
}> = React.memo(({
  projectId,
  proposal,
  diffLayout,
  fileChangeByPath,
  onOpenFileTab,
  isInspecting = false,
  onToggleOverlay,
  initialCompareTo = 'base',
  initialCompareNonce = 0,
}) => {
  const detailQuery = useProposalDetail(projectId, proposal.id);
  const [preferredLens, setPreferredLens] = useState<ProposalDiffLens | undefined>(undefined);
  const [allDiffFilesExpanded, setAllDiffFilesExpanded] = useState(false);
  const [revSelection, setRevSelection] = useState<ProposalRevisionSelection>(() =>
    createDefaultRevisionSelection(proposal.revision_number, initialCompareTo),
  );
  const prevProposalMetaRef = useRef<{ id: string; rev: number; nonce: number }>({
    id: proposal.id,
    rev: proposal.revision_number,
    nonce: initialCompareNonce,
  });

  useEffect(() => {
    const prevMeta = prevProposalMetaRef.current;
    const switchedProposalOrExplicitClick =
      prevMeta.id !== proposal.id || prevMeta.nonce !== initialCompareNonce;
    prevProposalMetaRef.current = {
      id: proposal.id,
      rev: proposal.revision_number,
      nonce: initialCompareNonce,
    };

    if (switchedProposalOrExplicitClick) {
      setAllDiffFilesExpanded(false);
      setRevSelection(createDefaultRevisionSelection(proposal.revision_number, initialCompareTo));
      return;
    }

    if (prevMeta.rev !== proposal.revision_number) {
      // Advance to the new latest revision ONLY if already viewing the previous latest
      setRevSelection((cur) =>
        cur.revNum >= prevMeta.rev
          ? normalizeRevisionSelection(
              { revNum: proposal.revision_number, compareTo: cur.compareTo },
              proposal.revision_number,
            )
          : normalizeRevisionSelection(cur, proposal.revision_number),
      );
    }
  }, [proposal.id, initialCompareTo, initialCompareNonce, proposal.revision_number]);

  const normalizedSelection = useMemo(
    () => normalizeRevisionSelection(revSelection, proposal.revision_number),
    [revSelection, proposal.revision_number],
  );
  const hasMultipleRevisions = proposal.revision_number > 1;
  const usesRevisionDiffApi = shouldFetchProposalRevisionDiff(
    normalizedSelection,
    proposal.revision_number,
  );
  const isHistoricalView = isHistoricalRevisionSelection(
    normalizedSelection,
    proposal.revision_number,
  );

  const revisionsQuery = useProposalRevisions(projectId, proposal.id, hasMultipleRevisions);
  const revDiffQuery = useProposalRevisionDiff(
    projectId,
    proposal.id,
    normalizedSelection.revNum,
    normalizedSelection.compareTo,
    usesRevisionDiffApi,
  );
  const revisionOptions = useMemo(
    () => buildRevisionOptions(proposal.revision_number, revisionsQuery.data?.revisions),
    [proposal.revision_number, revisionsQuery.data?.revisions],
  );
  const selectedRevOption = useMemo(
    () =>
      revisionOptions.find((o) => o.revisionNumber === normalizedSelection.revNum) ??
      revisionOptions[0] ??
      null,
    [revisionOptions, normalizedSelection.revNum],
  );

  const isConflicted =
    proposal.mergeability === 'conflicted' ||
    detailQuery.data?.mergeability === 'conflicted' ||
    (detailQuery.data?.conflicts?.length ?? 0) > 0;

  const fileEntries = useMemo(() => {
    if (usesRevisionDiffApi) return null;
    const files = detailQuery.data?.files;
    if (!files) return null;
    return Object.entries(files).map(([filePath, fileDetail]) => ({
      filePath,
      view: resolveProposalFileDiffView(fileDetail, preferredLens, isConflicted),
    }));
  }, [usesRevisionDiffApi, detailQuery.data, preferredLens, isConflicted]);

  const anyCanToggleLens =
    !usesRevisionDiffApi && Boolean(fileEntries?.some((e) => e.view.canToggleLens));
  const defaultLens: ProposalDiffLens = isConflicted ? 'author_diff' : 'merge_preview';
  const activeLens: ProposalDiffLens =
    anyCanToggleLens ? (preferredLens ?? defaultLens) : 'author_diff';

  const rawDiffItems = useMemo(() => {
    if (usesRevisionDiffApi) {
      const revData = revDiffQuery.data;
      if (!revData) return [];
      const statusLabel =
        revData.compare_to === 'prev' && revData.compared_from_revision !== null
          ? `v${revData.compared_from_revision} → v${revData.revision_number}`
          : `base → v${revData.revision_number}`;
      return Object.entries(revData.files).map(([filePath, fileDiff]) => ({
        key: `${revData.revision_number}:${revData.compare_to}:${filePath}`,
        filePath,
        oldText: fileDiff.before,
        newText: fileDiff.after,
        startLine: 1,
        statusLabel,
        noOpBadge: false,
        changeKindOverride: fileDiff.change_kind,
      }));
    }

    return fileEntries && fileEntries.length > 0
      ? fileEntries.map(({ filePath, view }) => ({
          key: filePath,
          filePath,
          oldText: view.oldText,
          newText: view.newText,
          startLine: 1,
          statusLabel: view.lens === 'merge_preview' ? 'live → merged' : 'base → proposed',
          noOpBadge: view.noOpMerge,
          changeKindOverride: undefined as 'added' | 'modified' | 'deleted' | undefined,
        }))
      : (proposal.hunks ?? []).map((hunk) => ({
          key: hunk.id,
          filePath: hunk.file_path,
          oldText: hunk.base_text,
          newText: hunk.proposed_text,
          startLine: hunk.start_line ?? 1,
          statusLabel: hunk.status,
          noOpBadge: false,
          changeKindOverride: undefined as 'added' | 'modified' | 'deleted' | undefined,
        }));
  }, [usesRevisionDiffApi, revDiffQuery.data, fileEntries, proposal.hunks]);

  const diffSlice = useMemo(
    () => sliceCollapsibleList(rawDiffItems, allDiffFilesExpanded, DEFAULT_VISIBLE_DIFF_FILES),
    [rawDiffItems, allDiffFilesExpanded],
  );

  const computedBlocks = useMemo(() => {
    return diffSlice.visible.map((item) => {
      const diffLines = computeLineDiff(item.oldText, item.newText, item.startLine);
      const displayRows = collapseDiffContext(diffLines, 2);
      const sideBySideRows =
        diffLayout === 'side-by-side' ? buildSideBySideRows(displayRows) : null;
      const hasDiffChanges = diffLines.some((l) => l.kind !== 'context');
      let addCount = 0;
      let delCount = 0;
      for (const l of diffLines) {
        if (l.kind === 'add') addCount += 1;
        else if (l.kind === 'del') delCount += 1;
      }
      return {
        ...item,
        displayRows,
        sideBySideRows,
        hasDiffChanges,
        addCount,
        delCount,
      };
    });
  }, [diffSlice.visible, diffLayout]);

  const binaryChanges = usesRevisionDiffApi ? revDiffQuery.data?.binary_changes ?? [] : [];
  const showRebasedChip =
    usesRevisionDiffApi &&
    normalizedSelection.compareTo === 'prev' &&
    Boolean(revDiffQuery.data?.rebased);

  return (
    <div className="mt-2 space-y-2">
      {/* Compact Revision Switcher & Interdiff Toolbar (only when proposal has > 1 revision) */}
      {hasMultipleRevisions && (
        <div
          style={{
            backgroundColor: 'var(--cx-surface-subtle)',
            borderColor: 'var(--cx-border)',
          }}
          className="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border px-2 py-1 text-[10.5px]"
        >
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <select
              aria-label="Proposal revision"
              value={normalizedSelection.revNum}
              title={selectedRevOption?.title ?? `v${normalizedSelection.revNum}`}
              onChange={(e) => {
                const nextRev = Number(e.target.value);
                setAllDiffFilesExpanded(false);
                setRevSelection((prev) =>
                  normalizeRevisionSelection(
                    { revNum: nextRev, compareTo: prev.compareTo },
                    proposal.revision_number,
                  ),
                );
              }}
              style={{
                backgroundColor: 'var(--cx-surface)',
                borderColor: 'var(--cx-border-strong)',
                color: 'var(--cx-text)',
              }}
              className="rounded border px-1.5 py-0.5 font-mono text-[10px] font-medium focus:outline-none focus:ring-1 focus:ring-indigo-500"
            >
              {revisionOptions.map((opt) => (
                <option key={opt.revisionNumber} value={opt.revisionNumber} title={opt.title}>
                  {opt.label}
                </option>
              ))}
            </select>

            {normalizedSelection.revNum > 1 && (
              <div
                style={{
                  backgroundColor: 'var(--cx-surface)',
                  borderColor: 'var(--cx-border)',
                }}
                className="inline-flex rounded-md border p-0.5 text-[10px]"
              >
                <button
                  type="button"
                  onClick={() => {
                    setAllDiffFilesExpanded(false);
                    setRevSelection((prev) => ({ ...prev, compareTo: 'base' }));
                  }}
                  className={`px-1.5 py-0.5 rounded font-medium cursor-pointer ${
                    normalizedSelection.compareTo === 'base'
                      ? 'bg-indigo-600 text-white'
                      : 'text-gray-600 hover:text-gray-900'
                  }`}
                >
                  vs Base
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setAllDiffFilesExpanded(false);
                    setRevSelection((prev) => ({ ...prev, compareTo: 'prev' }));
                  }}
                  className={`px-1.5 py-0.5 rounded font-medium cursor-pointer ${
                    normalizedSelection.compareTo === 'prev'
                      ? 'bg-indigo-600 text-white'
                      : 'text-gray-600 hover:text-gray-900'
                  }`}
                >
                  Since v{normalizedSelection.revNum - 1}
                </button>
              </div>
            )}

            {showRebasedChip && (
              <span
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-amber-200 bg-amber-50 text-amber-800 text-[9.5px] font-medium"
                title="This revision was rebased onto a newer canonical base; unrelated main edits are filtered out"
              >
                <GitMerge className="w-2.5 h-2.5 shrink-0" />
                Rebased
              </span>
            )}
          </div>
          {selectedRevOption?.summary?.subject && (
            <span
              className="text-[10px] text-gray-500 truncate max-w-[180px]"
              title={selectedRevOption.title}
            >
              {selectedRevOption.summary.subject}
            </span>
          )}
        </div>
      )}

      {/* Read-only Historical Snapshot Banner */}
      {isHistoricalView && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[10.5px] text-amber-900">
          <span>
            Viewing <strong className="font-mono">v{normalizedSelection.revNum}</strong>{' '}
            (historical snapshot)
          </span>
          <button
            type="button"
            onClick={() => {
              setAllDiffFilesExpanded(false);
              setRevSelection(createDefaultRevisionSelection(proposal.revision_number, 'base'));
            }}
            className="font-medium text-indigo-700 hover:underline cursor-pointer shrink-0"
          >
            Back to v{proposal.revision_number}
          </button>
        </div>
      )}

      {(anyCanToggleLens || (onToggleOverlay && !usesRevisionDiffApi)) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-indigo-50/50 border border-indigo-200 px-2 py-1 text-[10.5px]">
          <span className="text-indigo-900 font-medium">
            {anyCanToggleLens
              ? activeLens === 'merge_preview'
                ? 'Merge Preview (Live → After Merge)'
                : "Author's Diff (Base → Proposed)"
              : 'Proposed Changes'}
          </span>
          <div className="flex items-center gap-1.5">
            {anyCanToggleLens && (
              <div className="inline-flex rounded-md border border-indigo-200 bg-[var(--cx-surface)] p-0.5 text-[10px]">
                <button
                  type="button"
                  onClick={() => setPreferredLens('merge_preview')}
                  className={`px-1.5 py-0.5 rounded font-medium ${
                    activeLens === 'merge_preview'
                      ? 'bg-indigo-600 text-white'
                      : 'text-gray-600 hover:text-gray-900'
                  }`}
                >
                  Merge Preview
                </button>
                <button
                  type="button"
                  onClick={() => setPreferredLens('author_diff')}
                  className={`px-1.5 py-0.5 rounded font-medium ${
                    activeLens === 'author_diff'
                      ? 'bg-indigo-600 text-white'
                      : 'text-gray-600 hover:text-gray-900'
                  }`}
                >
                  Author&apos;s Diff
                </button>
              </div>
            )}
            {onToggleOverlay && !usesRevisionDiffApi && (
              <button
                type="button"
                onClick={onToggleOverlay}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-medium transition-colors ${
                  isInspecting
                    ? 'bg-indigo-600 text-white border-indigo-600'
                    : 'bg-[var(--cx-surface)] text-gray-700 border-indigo-200 hover:bg-indigo-50'
                }`}
                title={isInspecting ? 'Hide inline diff overlay in editor' : 'Preview diff inline in editor'}
              >
                {isInspecting ? <EyeOff className="w-2.5 h-2.5" /> : <Eye className="w-2.5 h-2.5" />}
                {isInspecting ? 'Hide Overlay' : 'Overlay'}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Binary asset changes for historical/interdiff view */}
      {binaryChanges.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
          {binaryChanges.map((bc) => {
            const meta = formatBinaryChangeBadge(bc);
            return (
              <span
                key={`bin:${bc.path}`}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-mono ${meta.badgeCls}`}
                title={`${meta.tag}: ${bc.path}${meta.sizeText ? ` (${meta.sizeText})` : ''}`}
              >
                <span className="font-sans text-[9px] font-bold tracking-wide shrink-0">
                  {meta.tag}
                </span>
                <span className="truncate max-w-[180px]">{bc.path}</span>
                {meta.sizeText && <span className="opacity-75 shrink-0">{meta.sizeText}</span>}
              </span>
            );
          })}
        </div>
      )}

      {usesRevisionDiffApi && revDiffQuery.isLoading ? (
        <div className="rounded-lg border border-gray-200 bg-white px-3 py-3 text-[11px] text-gray-500 text-center">
          Loading revision diff...
        </div>
      ) : usesRevisionDiffApi && revDiffQuery.isError ? (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[11px] text-red-700">
          {revDiffQuery.error instanceof Error
            ? revDiffQuery.error.message
            : 'Unable to load revision diff.'}
        </div>
      ) : usesRevisionDiffApi && computedBlocks.length === 0 && binaryChanges.length === 0 ? (
        <div className="rounded-lg border border-gray-200 bg-white px-3 py-3 text-[11px] text-gray-500 text-center">
          {normalizedSelection.compareTo === 'prev' && normalizedSelection.revNum > 1
            ? `No changes between v${normalizedSelection.revNum - 1} and v${normalizedSelection.revNum}.`
            : `No changes recorded in v${normalizedSelection.revNum}.`}
        </div>
      ) : (
        computedBlocks.map((block) => {
          const fileInfo = fileChangeByPath.get(block.filePath);
          const effectiveKind = block.changeKindOverride ?? fileInfo?.changeKind;
          const isNewFile = effectiveKind === 'added';
          const isDeletedFile = effectiveKind === 'deleted';

          return (
            <div
              key={block.key}
              className="rounded-lg border border-gray-200 overflow-hidden text-[11px] font-mono"
            >
              <div className="px-2 py-1 bg-gray-50 border-b border-gray-200 text-[10px] text-gray-600 flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 min-w-0 truncate">
                  <span className="font-semibold text-gray-800 truncate">
                    {block.filePath}
                    {!isNewFile && !isDeletedFile && block.startLine > 1 ? `:${block.startLine}` : ''}
                  </span>
                  {block.noOpBadge && (
                    <span className="font-sans text-[9px] font-bold px-1.5 py-0.2 rounded bg-emerald-100 text-emerald-800 shrink-0">
                      ALREADY ON MAIN
                    </span>
                  )}
                  {isNewFile && (
                    <span className="font-sans text-[9px] font-bold px-1.5 py-0.2 rounded bg-emerald-100 text-emerald-800 shrink-0">
                      NEW FILE · +{block.addCount} line{block.addCount === 1 ? '' : 's'}
                    </span>
                  )}
                  {isDeletedFile && (
                    <span className="font-sans text-[9px] font-bold px-1.5 py-0.2 rounded bg-red-100 text-red-700 shrink-0">
                      DELETED FILE · -{block.delCount} line{block.delCount === 1 ? '' : 's'}
                    </span>
                  )}
                  {!isNewFile && !isDeletedFile && !block.noOpBadge && (
                    <span className="text-[10px] text-gray-400 shrink-0">
                      +{block.addCount}/-{block.delCount}
                    </span>
                  )}
                </span>
                <div className="flex items-center gap-2 shrink-0">
                  {!usesRevisionDiffApi && (
                    <button
                      type="button"
                      onClick={() => onOpenFileTab(block.filePath)}
                      className="font-sans text-[10px] font-medium text-indigo-700 hover:underline inline-flex items-center gap-0.5"
                    >
                      <ExternalLink className="w-2.5 h-2.5" />
                      Open Full Tab
                    </button>
                  )}
                  <span>{block.statusLabel}</span>
                </div>
              </div>
              {!block.hasDiffChanges ? (
                <div className="px-2.5 py-2 text-[11px] text-gray-500 bg-white font-sans">
                  {block.noOpBadge
                    ? 'No remaining changes — this file already matches main.'
                    : 'No textual line changes (line endings normalized).'}
                </div>
              ) : diffLayout === 'side-by-side' && block.sideBySideRows ? (
                <div className="max-h-72 overflow-y-auto divide-y divide-gray-100 bg-white">
                  {block.sideBySideRows.map((row, idx) => {
                    if (row.kind === 'collapsed') {
                      return (
                        <div
                          key={`col-${idx}`}
                          className="px-2 py-0.5 bg-gray-50 text-[10px] text-gray-400 text-center select-none"
                        >
                          ⋯ {row.hiddenCount} unchanged line{row.hiddenCount === 1 ? '' : 's'} ⋯
                        </div>
                      );
                    }
                    if (row.kind === 'context') {
                      return (
                        <div
                          key={`ctx-${idx}`}
                          className="grid grid-cols-2 divide-x divide-gray-200 text-gray-600"
                        >
                          <div className="flex gap-1.5 px-2 py-0.5 whitespace-pre-wrap break-words">
                            <span className="w-6 text-right text-gray-400 select-none shrink-0">
                              {row.oldLine ?? ''}
                            </span>
                            <span className="min-w-0 flex-1">{row.text || ' '}</span>
                          </div>
                          <div className="flex gap-1.5 px-2 py-0.5 whitespace-pre-wrap break-words">
                            <span className="w-6 text-right text-gray-400 select-none shrink-0">
                              {row.newLine ?? ''}
                            </span>
                            <span className="min-w-0 flex-1">{row.text || ' '}</span>
                          </div>
                        </div>
                      );
                    }
                    return (
                      <div key={`chg-${idx}`} className="grid grid-cols-2 divide-x divide-gray-200">
                        <div
                          className={`flex gap-1.5 px-2 py-0.5 whitespace-pre-wrap break-words ${
                            row.left ? 'bg-red-50/80 text-red-900' : 'bg-gray-50/40 text-gray-300'
                          }`}
                        >
                          <span className="w-6 text-right text-red-400 select-none shrink-0">
                            {row.left?.line ?? ''}
                          </span>
                          <span className="min-w-0 flex-1">{row.left ? row.left.text || ' ' : ''}</span>
                        </div>
                        <div
                          className={`flex gap-1.5 px-2 py-0.5 whitespace-pre-wrap break-words ${
                            row.right
                              ? 'bg-emerald-50/80 text-emerald-900'
                              : 'bg-gray-50/40 text-gray-300'
                          }`}
                        >
                          <span className="w-6 text-right text-emerald-500 select-none shrink-0">
                            {row.right?.line ?? ''}
                          </span>
                          <span className="min-w-0 flex-1">{row.right ? row.right.text || ' ' : ''}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="max-h-72 overflow-y-auto bg-white divide-y divide-gray-100/60">
                  {block.displayRows.map((row, idx) => {
                    if (row.kind === 'collapsed') {
                      return (
                        <div
                          key={`ucol-${idx}`}
                          className="px-2 py-0.5 bg-gray-50 text-[10px] text-gray-400 text-center select-none"
                        >
                          ⋯ {row.hiddenCount} unchanged line{row.hiddenCount === 1 ? '' : 's'} ⋯
                        </div>
                      );
                    }
                    const isDel = row.kind === 'del';
                    const isAdd = row.kind === 'add';
                    return (
                      <div
                        key={`uln-${idx}`}
                        className={`flex gap-1.5 px-2 py-0.5 whitespace-pre-wrap break-words ${
                          isDel
                            ? 'bg-red-50/80 text-red-900'
                            : isAdd
                              ? 'bg-emerald-50/80 text-emerald-900'
                              : 'text-gray-600'
                        }`}
                      >
                        <span className="w-6 text-right text-gray-400 select-none shrink-0">
                          {isAdd ? row.newLine ?? '' : row.oldLine ?? ''}
                        </span>
                        <span
                          className={`w-3 select-none shrink-0 font-semibold ${
                            isDel ? 'text-red-600' : isAdd ? 'text-emerald-600' : 'text-gray-300'
                          }`}
                        >
                          {isDel ? '-' : isAdd ? '+' : ' '}
                        </span>
                        <span className="min-w-0 flex-1">{row.text || ' '}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })
      )}

      {diffSlice.hasOverflow && (
        <button
          type="button"
          onClick={() => setAllDiffFilesExpanded((prev) => !prev)}
          className="w-full py-1.5 px-2.5 rounded-lg border border-gray-200 bg-gray-50 hover:bg-gray-100 text-[11px] font-medium text-gray-700 hover:text-gray-900 transition-colors cursor-pointer text-center"
        >
          {allDiffFilesExpanded
            ? 'Show less'
            : `+${diffSlice.hiddenCount} more file${diffSlice.hiddenCount === 1 ? '' : 's'}`}
        </button>
      )}
    </div>
  );
});

export const ProposalsPanel: React.FC<ProposalsPanelProps> = React.memo(({
  projectId,
  currentPrincipal,
  currentUserRole,
  principalsById,
  files,
  yjsManager = null,
  proposals,
  discussions = [],
  comments = [],
  loading = false,
  fetching = false,
  loadError = null,
  onRefresh,
  isVisible = true,
}) => {
  const { canEdit, canComment } = getRoleCapabilities(currentUserRole);
  const qc = useQueryClient();
  const activeFileId = useWorkspaceStore((s) => s.activeFileId);
  const inspectedProposalId = useWorkspaceStore((s) => s.inspectedProposalId);
  const proposalJumpNonce = useWorkspaceStore((s) => s.proposalJumpNonce);
  const setInspectedProposalId = useWorkspaceStore((s) => s.setInspectedProposalId);
  const setClashResolverProposalId = useWorkspaceStore((s) => s.setClashResolverProposalId);
  const setProposalPreview = useWorkspaceStore((s) => s.setProposalPreview);
  const openProposalFileTab = useWorkspaceStore((s) => s.openProposalFileTab);
  const closeProposalTabsForProposal = useWorkspaceStore((s) => s.closeProposalTabsForProposal);
  const openDiscussionThread = useWorkspaceStore((s) => s.openDiscussionThread);
  const openCommentThreadInDrawer = useWorkspaceStore((s) => s.openCommentThreadInDrawer);
  const openDrawerTab = useWorkspaceStore((s) => s.openDrawerTab);
  const reviewAlignmentMode = useWorkspaceStore((s) => s.reviewAlignmentMode);
  const setReviewAlignmentMode = useWorkspaceStore((s) => s.setReviewAlignmentMode);
  const activeTrackedChangeId = useWorkspaceStore((s) => s.activeTrackedChangeId);
  const setActiveTrackedChangeId = useWorkspaceStore((s) => s.setActiveTrackedChangeId);
  const activeFileTrackedChanges = useWorkspaceStore((s) => s.activeFileTrackedChanges);
  const subscribeAlignedMetrics = isVisible && reviewAlignmentMode === 'aligned';
  const editorLineOffsets = useWorkspaceStore((s) =>
    subscribeAlignedMetrics ? s.editorLineOffsets : EMPTY_LINE_OFFSETS,
  );
  const editorViewportHeight = useWorkspaceStore((s) =>
    subscribeAlignedMetrics ? s.editorViewportHeight : 600,
  );
  const jumpToEditorLine = useWorkspaceStore((s) => s.jumpToEditorLine);

  const createDiscussion = useCreateDiscussion(projectId);
  const linkProposalToDiscussion = useLinkProposalToDiscussion(projectId);
  const createProposal = useCreateProposal(projectId);
  const updateVisibility = useUpdateProposalVisibility(projectId);
  const mergeProposal = useMergeProposal(projectId);
  const rejectProposal = useRejectProposal(projectId);

  const [filter, setFilter] = useState<'open' | 'staged' | 'history'>('open');
  const [expandedDiffId, setExpandedDiffId] = useState<string | null>(null);
  const [expandedDiffCompareInit, setExpandedDiffCompareInit] = useState<{
    proposalId: string;
    compareTo: ProposalRevisionCompareMode;
    nonce: number;
  } | null>(null);
  const [expandedSupersedesId, setExpandedSupersedesId] = useState<string | null>(null);
  const [expandedCompileDiagId, setExpandedCompileDiagId] = useState<string | null>(null);
  const [expandedNestedDiffId, setExpandedNestedDiffId] = useState<string | null>(null);
  const [expandedRationaleIds, setExpandedRationaleIds] = useState<Record<string, boolean>>({});
  const [expandedFilesByProposalId, setExpandedFilesByProposalId] = useState<
    Record<string, boolean>
  >({});
  const [openActionMenuId, setOpenActionMenuId] = useState<string | null>(null);
  const [linkingMenuProposalId, setLinkingMenuProposalId] = useState<string | null>(null);
  const [diffLayout, setDiffLayout] = useState<'inline' | 'side-by-side'>('inline');
  const panelListRef = useRef<HTMLDivElement | null>(null);
  const lastHandledJumpNonceRef = useRef<number>(0);

  useEffect(() => {
    if (!openActionMenuId) {
      setLinkingMenuProposalId(null);
      return;
    }
    const handleMouseDown = (ev: MouseEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target?.closest('[data-proposal-menu]')) return;
      setOpenActionMenuId(null);
    };
    const handleKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setOpenActionMenuId(null);
    };
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openActionMenuId]);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [overlapPrompt, setOverlapPrompt] = useState<{
    proposal: Proposal;
    overlaps: TrackChangeOverlap[];
  } | null>(null);
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null);
  const [openingDiscussionForId, setOpeningDiscussionForId] = useState<string | null>(null);
  const [promoteTcOpen, setPromoteTcOpen] = useState(false);
  const [promoteTcTitle, setPromoteTcTitle] = useState('');
  const [promoteTcRationale, setPromoteTcRationale] = useState('');

  const existingFilePaths = useMemo(
    () => new Set(files.filter((f) => !f.deleted_at).map((f) => f.path)),
    [files],
  );
  const filesById = useMemo(() => new Map(files.map((f) => [f.id, f])), [files]);
  const existingPathsKey = useMemo(
    () => Array.from(existingFilePaths).sort().join('\0'),
    [existingFilePaths],
  );
  const fileChangesEntryCacheRef = useRef<
    Map<
      string,
      {
        versionKey: string;
        list: ProposalFileChangeSummary[];
        byPath: Map<string, ProposalFileChangeSummary>;
      }
    >
  >(new Map());

  useEffect(() => {
    const cache = fileChangesEntryCacheRef.current;
    return () => {
      cache.clear();
    };
  }, [projectId]);

  const openDiscussions = useMemo(
    () => discussions.filter((d) => d.status === 'open' && d.stage !== 'closed'),
    [discussions],
  );
  const activeFile = useMemo(
    () => (activeFileId ? files.find((f) => f.id === activeFileId) ?? null : null),
    [files, activeFileId],
  );

  useEffect(() => {
    if (!isVisible || !inspectedProposalId || proposalJumpNonce <= lastHandledJumpNonceRef.current) {
      return;
    }
    const target = proposals.find((p) => p.id === inspectedProposalId);
    if (!target) return;
    lastHandledJumpNonceRef.current = proposalJumpNonce;

    const isClosed =
      target.status === 'merged' ||
      target.status === 'rejected' ||
      target.status === 'superseded' ||
      target.status === 'withdrawn';

    if (isClosed) {
      setFilter('history');
      setExpandedDiffId(target.id);
      if (reviewAlignmentMode === 'aligned') {
        setReviewAlignmentMode('list_all');
      }
    } else {
      const isPrivateOwn =
        target.visibility === 'owner_staged' && target.owner_user_id === currentPrincipal.id;
      if (filter === 'history' || (filter === 'staged' && !isPrivateOwn)) {
        setFilter('open');
      }
      // If target is hidden as a superseded older version under another open proposal, auto-expand that parent.
      const rawOpen = proposals.filter((p) => p.status === 'open' || p.status === 'draft');
      const { supersededIds } = filterTopLevelActiveProposals(rawOpen);
      if (supersededIds.has(target.id)) {
        const parent = rawOpen.find(
          (p) =>
            !supersededIds.has(p.id) &&
            (p.supersedes_proposal_ids ?? []).some(
              (sid) => sid === target.id || (sid.length >= 6 && target.id.startsWith(sid)),
            ),
        );
        if (parent) {
          setExpandedSupersedesId(parent.id);
          setExpandedNestedDiffId(target.id);
        }
      }
      // If aligned mode would hide a proposal touching a different file, switch to list_all so it's visible.
      if (reviewAlignmentMode === 'aligned') {
        const touchesActiveFile = Boolean(
          activeFile &&
            (target.files_touched.includes(activeFile.path) ||
              (target.hunks ?? []).some((h) => h.file_path === activeFile.path)),
        );
        if (!touchesActiveFile) {
          setReviewAlignmentMode('list_all');
        }
      }
    }

    const rafId = window.requestAnimationFrame(() => {
      const escaped =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(target.id)
          : target.id.replace(/["\\]/g, '\\$&');
      const container = panelListRef.current ?? document;
      const el = container.querySelector<HTMLElement>(`[data-proposal-card-id="${escaped}"]`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [
    isVisible,
    inspectedProposalId,
    proposalJumpNonce,
    proposals,
    currentPrincipal.id,
    filter,
    reviewAlignmentMode,
    setReviewAlignmentMode,
    activeFile,
  ]);

  const filtered = useMemo(() => {
    if (filter === 'history') {
      return proposals.filter(
        (p) =>
          p.status === 'merged' ||
          p.status === 'rejected' ||
          p.status === 'superseded' ||
          p.status === 'withdrawn',
      );
    }
    const rawActive = proposals.filter((p) => {
      if (filter === 'staged') {
        return (
          (p.status === 'open' || p.status === 'draft') &&
          p.visibility === 'owner_staged' &&
          p.owner_user_id === currentPrincipal.id
        );
      }
      return p.status === 'open' || p.status === 'draft';
    });
    return filterTopLevelActiveProposals(rawActive).visible;
  }, [proposals, filter, currentPrincipal.id]);

  const proposalFileChangesCache = useMemo(() => {
    const result = new Map<
      string,
      {
        list: ProposalFileChangeSummary[];
        byPath: Map<string, ProposalFileChangeSummary>;
      }
    >();
    if (!isVisible) return result;

    const entryCache = fileChangesEntryCacheRef.current;
    const targets: Proposal[] = [...filtered];
    if (expandedSupersedesId) {
      const parent = filtered.find((p) => p.id === expandedSupersedesId);
      for (const supId of parent?.supersedes_proposal_ids ?? []) {
        const sup = resolveSupersededProposal(supId, proposals);
        if (sup) targets.push(sup);
      }
    }

    for (const p of targets) {
      const versionKey = `${p.revision_number}:${p.updated_at}:${p.hunks?.length ?? 0}:${existingPathsKey}`;
      const cached = entryCache.get(p.id);
      if (cached && cached.versionKey === versionKey) {
        result.set(p.id, { list: cached.list, byPath: cached.byPath });
      } else {
        const list = classifyProposalFileChanges(p, existingFilePaths);
        const byPath = new Map(list.map((fc) => [fc.path, fc]));
        entryCache.set(p.id, { versionKey, list, byPath });
        result.set(p.id, { list, byPath });
      }
    }

    if (entryCache.size > proposals.length + 32) {
      const knownIds = new Set(proposals.map((p) => p.id));
      for (const id of Array.from(entryCache.keys())) {
        if (!knownIds.has(id)) entryCache.delete(id);
      }
    }

    return result;
  }, [isVisible, filtered, expandedSupersedesId, proposals, existingFilePaths, existingPathsKey]);

  const getProposalAnchorLineInActiveFile = (proposal: Proposal): number | null => {
    if (!activeFile) return proposal.hunks?.[0]?.start_line ?? 1;
    const matchingHunks = (proposal.hunks ?? []).filter(
      (h) => h.file_id === activeFile.id || h.file_path === activeFile.path,
    );
    if (matchingHunks.length > 0) {
      const minLine = Math.min(
        ...matchingHunks.map((h) => Math.max(1, h.start_line ?? 1)),
      );
      return minLine;
    }
    if (proposal.files_touched.includes(activeFile.path)) {
      return 1;
    }
    return null;
  };

  const activeFileProposals = useMemo(
    () =>
      filtered
        .map((proposal) => ({
          proposal,
          anchorLine: getProposalAnchorLineInActiveFile(proposal),
        }))
        .filter((item): item is { proposal: Proposal; anchorLine: number } => item.anchorLine !== null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filtered, activeFile?.id, activeFile?.path],
  );
  const otherFileGroups = useMemo(() => {
    const activeIds = new Set(activeFileProposals.map((item) => item.proposal.id));
    const grouped = new Map<string, { filePath: string; count: number; firstLine: number }>();
    for (const proposal of filtered) {
      if (activeIds.has(proposal.id)) continue;
      const firstHunk = proposal.hunks?.[0];
      const filePath = firstHunk?.file_path ?? proposal.files_touched[0] ?? 'main.tex';
      const line = Math.max(1, firstHunk?.start_line ?? 1);
      const existing = grouped.get(filePath);
      if (existing) {
        existing.count += 1;
        existing.firstLine = Math.min(existing.firstLine, line);
      } else {
        grouped.set(filePath, { filePath, count: 1, firstLine: line });
      }
    }
    return Array.from(grouped.values());
  }, [filtered, activeFileProposals]);
  const otherFileProposalCount = filtered.length - activeFileProposals.length;
  const visibleTrackedChanges = filter === 'open' ? activeFileTrackedChanges : [];
  const alignedTotalCount = activeFileProposals.length + visibleTrackedChanges.length;
  const listAllTotalCount = filtered.length + visibleTrackedChanges.length;

  const alignedLayout = useMemo(() => {
    if (reviewAlignmentMode !== 'aligned') return null;
    const layoutItems: Array<{ id: string; line: number; estimatedHeight: number }> = [];
    for (const tc of visibleTrackedChanges) {
      layoutItems.push({
        id: `tc:${tc.id}`,
        line: tc.line,
        estimatedHeight: 124,
      });
    }
    for (const item of activeFileProposals) {
      const expandedExtra = expandedDiffId === item.proposal.id ? 220 : 0;
      layoutItems.push({
        id: `prp:${item.proposal.id}`,
        line: item.anchorLine,
        estimatedHeight: 230 + expandedExtra,
      });
    }
    return computeAlignedCardPositions(
      layoutItems,
      editorLineOffsets,
      10,
      editorViewportHeight,
    );
  }, [
    reviewAlignmentMode,
    visibleTrackedChanges,
    activeFileProposals,
    expandedDiffId,
    editorLineOffsets,
    editorViewportHeight,
  ]);

  const nearestAboveLine = useMemo(() => {
    if (!alignedLayout) return null;
    const above = alignedLayout.positions.filter((p) => p.visibility === 'above');
    return above.length > 0 ? above[above.length - 1].line : null;
  }, [alignedLayout]);

  const nearestBelowLine = useMemo(() => {
    if (!alignedLayout) return null;
    const below = alignedLayout.positions.filter((p) => p.visibility === 'below');
    return below.length > 0 ? below[0].line : null;
  }, [alignedLayout]);

  const allAlignedOffscreen = Boolean(
    alignedLayout &&
      alignedLayout.positions.length > 0 &&
      alignedLayout.aboveCount + alignedLayout.belowCount === alignedLayout.positions.length,
  );
  const primaryOffscreenLine =
    nearestBelowLine ?? nearestAboveLine ?? alignedLayout?.positions[0]?.line ?? 1;

  const handleAcceptTracked = (change: ResolvedTrackedChange) => {
    if (!yjsManager || !activeFileId) return;
    const managed = yjsManager.getOrOpenFileDoc(activeFileId);
    const res = acceptTrackedChange(managed.ydoc, managed.ytext, change.id);
    if (!res.ok && res.reason === 'stale_target_text') {
      setActionError(
        'Target text changed after merge — review the updated source and discard this stale suggestion.',
      );
      return;
    }
    if (activeTrackedChangeId === change.id) setActiveTrackedChangeId(null);
  };

  const handleRejectTracked = (change: ResolvedTrackedChange) => {
    if (!yjsManager || !activeFileId) return;
    const managed = yjsManager.getOrOpenFileDoc(activeFileId);
    rejectTrackedChange(managed.ydoc, change.id);
    if (activeTrackedChangeId === change.id) setActiveTrackedChangeId(null);
  };

  const openPromoteTrackedChanges = () => {
    if (!activeFile || visibleTrackedChanges.length === 0) return;
    const count = visibleTrackedChanges.length;
    setPromoteTcTitle(
      `Promote ${count} tracked change${count === 1 ? '' : 's'} in ${activeFile.path}`,
    );
    setPromoteTcRationale(
      `Promoted ${count} inline editorial suggestion${count === 1 ? '' : 's'} for PDF preview & review.`,
    );
    setActionError(null);
    setPromoteTcOpen(true);
  };

  const handlePromoteTrackedChanges = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!yjsManager || !activeFile || !promoteTcTitle.trim() || !promoteTcRationale.trim()) return;
    setActionError(null);
    const managed = yjsManager.getOrOpenFileDoc(activeFile.id);
    const built = buildProposedTextFromTrackedChanges(
      managed.ytext.toString(),
      managed.ydoc,
      managed.ytext,
    );
    if (built.count === 0) {
      setPromoteTcOpen(false);
      return;
    }
    try {
      const fileSnapshot = await apiClient.readFile(projectId, activeFile.path);
      const created = await createProposal.mutateAsync({
        title: promoteTcTitle.trim(),
        rationale: promoteTcRationale.trim(),
        description_md: '',
        ...(fileSnapshot.rev_id ? { base_revision_id: fileSnapshot.rev_id } : {}),
        conflict_policy: 'stage_with_conflicts',
        supersedes_proposal_ids: [],
        edits: [
          {
            path: activeFile.path,
            new_content: built.proposedText,
          },
        ],
      });
      removeTrackedChangesByIds(managed.ydoc, built.appliedIds);
      setActiveTrackedChangeId(null);
      setPromoteTcOpen(false);
      setInspectedProposalId(created.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to promote tracked changes');
    }
  };

  const stagedCount = useMemo(() => {
    const rawStaged = proposals.filter(
      (p) =>
        (p.status === 'open' || p.status === 'draft') &&
        p.visibility === 'owner_staged' &&
        p.owner_user_id === currentPrincipal.id,
    );
    return filterTopLevelActiveProposals(rawStaged).visible.length;
  }, [proposals, currentPrincipal.id]);

  const handleAccept = async (
    proposal: Proposal,
    trackChangePolicy?: 'block_on_overlap' | 'mark_stale',
  ) => {
    setActionError(null);
    setActionNotice(null);
    setOverlapPrompt(null);
    if (proposal.mergeability === 'conflicted') {
      setClashResolverProposalId(proposal.id);
      return;
    }
    try {
      const cachedDetail = qc.getQueryData<ProposalDetail>(
        queryKeys.proposal(projectId, proposal.id),
      );
      const detail = cachedDetail ?? (await apiClient.getProposal(projectId, proposal.id));
      const hasBlockingWarnings = (detail.merge_warnings ?? []).some(
        (w) => w.severity === 'blocking',
      );
      if (
        detail.mergeability === 'conflicted' ||
        (detail.conflicts?.length ?? 0) > 0 ||
        hasBlockingWarnings
      ) {
        setClashResolverProposalId(proposal.id);
        return;
      }
      const expectedMergedHashes = extractExpectedMergedHashes(detail) ?? {};
      await mergeProposal.mutateAsync({
        proposalId: proposal.id,
        input: {
          hunk_resolutions: {},
          ...(detail.live_head_vector ? { expected_live_head_vector: detail.live_head_vector } : {}),
          expected_merged_hashes: expectedMergedHashes,
          expected_proposal_revision: detail.revision_number,
          ...(detail.head_commit_oid ? { expected_head_commit_oid: detail.head_commit_oid } : {}),
          ...(trackChangePolicy ? { track_change_policy: trackChangePolicy } : {}),
        },
      });
      if (inspectedProposalId === proposal.id) {
        setInspectedProposalId(null);
      }
      closeProposalTabsForProposal(proposal.id);
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 409) {
        if (err.code === 'merge_warnings_require_acknowledgement') {
          setClashResolverProposalId(proposal.id);
          return;
        }
        if (err.code === 'live_head_changed') {
          await qc.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
          await qc.invalidateQueries({
            queryKey: queryKeys.proposal(projectId, proposal.id),
          });
          try {
            const refreshed = await apiClient.getProposal(projectId, proposal.id);
            qc.setQueryData(queryKeys.proposal(projectId, proposal.id), refreshed);
            if (
              refreshed.mergeability === 'conflicted' ||
              (refreshed.conflicts?.length ?? 0) > 0 ||
              (refreshed.merge_warnings ?? []).some((w) => w.severity === 'blocking')
            ) {
              setClashResolverProposalId(proposal.id);
              return;
            }
          } catch {
            // Fall through to notice
          }
          setExpandedDiffId(proposal.id);
          setActionNotice(
            'Manuscript updated while reviewing — refreshed Merge Preview. Review and confirm.',
          );
          return;
        }
        if (err.code === 'track_change_overlap') {
          const raw = err.details?.track_change_overlaps;
          setOverlapPrompt({
            proposal,
            overlaps: Array.isArray(raw) ? (raw as TrackChangeOverlap[]) : [],
          });
          return;
        }
      }
      // If server reports 409 conflict, open 3-Way Clash Resolver immediately
      const msg = err instanceof Error ? err.message : 'Merge failed';
      if (/conflict|clash|409/i.test(msg)) {
        setClashResolverProposalId(proposal.id);
      } else {
        setActionError(msg);
      }
    }
  };

  const handleReject = async (proposalId: string, customReason?: string) => {
    setActionError(null);
    const trimmedReason = customReason?.trim();
    try {
      await rejectProposal.mutateAsync({
        proposalId,
        input: {
          request_revision: false,
          reason: trimmedReason || 'Rejected during review.',
        },
      });
      closeProposalTabsForProposal(proposalId);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Action failed');
    }
  };

  const handleShareStaged = async (proposalId: string) => {
    setActionError(null);
    try {
      await updateVisibility.mutateAsync({
        proposalId,
        input: { visibility: 'team_visible' },
      });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to share proposal');
    }
  };

  const handlePdfPreview = async (
    proposalId: string,
    mode: 'proposal_preview' | 'visual_diff' = 'proposal_preview',
  ) => {
    setActionError(null);
    const stateDaemon = useWorkspaceStore.getState().daemon;
    if (stateDaemon.previewingProposalId === proposalId && stateDaemon.pdfViewMode === mode) {
      setProposalPreview(null);
      return;
    }
    if (stateDaemon.status === 'disconnected') {
      setActionError('Start local colatex daemon to build isolated Proposal PDF previews.');
      return;
    }
    setPreviewLoadingId(proposalId);
    try {
      const report = await buildProposalPreview(
        stateDaemon.daemonUrl,
        proposalId,
        stateDaemon.pairingToken,
        projectId,
      );
      qc.setQueryData(queryKeys.proposalCompileReport(projectId, proposalId), report);
      void qc.invalidateQueries({ queryKey: queryKeys.proposals(projectId) });
      if (!hasCompileReportPdf(report)) {
        setExpandedCompileDiagId(proposalId);
        setActionError(formatProposalCompileFailureMessage(report));
        return;
      }
      setProposalPreview(proposalId, report.page_count_delta ?? null, report.build_id, mode);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'PDF preview build failed');
    } finally {
      setPreviewLoadingId(null);
    }
  };

  const handleDiscussProposal = async (
    proposal: Proposal,
    linkedDiscussion: DiscussionThread | null,
  ) => {
    setActionError(null);
    if (linkedDiscussion) {
      openDiscussionThread(linkedDiscussion.id);
      return;
    }
    setOpeningDiscussionForId(proposal.id);
    try {
      const created = await createDiscussion.mutateAsync({
        title: `Proposal: ${proposal.title}`,
        scope_type: 'proposal',
        scope_ref: proposal.id,
        stage: 'open_qa',
        topics: ['proposal-review'],
        idempotency_key: `proposal-discuss:${proposal.id}`,
      });
      openDiscussionThread(created.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to open proposal discussion');
    } finally {
      setOpeningDiscussionForId(null);
    }
  };

  const handleLinkToDiscussion = async (proposal: Proposal, thread: DiscussionThread) => {
    setActionError(null);
    setActionNotice(null);
    try {
      await linkProposalToDiscussion.mutateAsync({
        threadId: thread.id,
        proposalId: proposal.id,
      });
      setOpenActionMenuId(null);
      setLinkingMenuProposalId(null);
      setActionNotice(`Linked to discussion "${thread.title}".`);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to link proposal to discussion');
    }
  };

  const renderProposalCard = (
    proposal: Proposal,
    anchorLine: number | null,
    showConnector: boolean,
  ) => {
    const author = principalsById.get(proposal.author_principal_id);
    const isStaged = proposal.visibility === 'owner_staged';
    const isConflicted = proposal.mergeability === 'conflicted';
    const isInspecting = inspectedProposalId === proposal.id;
    const isDiffExpanded = expandedDiffId === proposal.id;
    const isOpen = proposal.status === 'open' || proposal.status === 'draft';
    const revisionNotes = parseRevisionRequests(proposal.description_md);
    const linkedDiscussion = findLinkedDiscussionForProposal(proposal, discussions);
    const isOpeningDiscussion = openingDiscussionForId === proposal.id;
    const cachedChanges = proposalFileChangesCache.get(proposal.id);
    const fileChanges =
      cachedChanges?.list ?? classifyProposalFileChanges(proposal, existingFilePaths);
    const fileChangeByPath =
      cachedChanges?.byPath ?? new Map(fileChanges.map((fc) => [fc.path, fc]));
    const authorName = author?.display_name ?? proposal.author_principal_id;
    const authorKind = author?.kind ?? 'human';
    const authorOwner =
      author?.kind === 'agent' && author.owner_user_id
        ? principalsById.get(author.owner_user_id) ?? null
        : null;
    const authorTooltipParts = [authorName];
    if (author?.kind === 'agent') {
      if (authorOwner) authorTooltipParts.push(`Owner: ${authorOwner.display_name}`);
      if (author.harness_hint) authorTooltipParts.push(`Harness: ${author.harness_hint}`);
      if (author.model_hint) authorTooltipParts.push(`Model: ${author.model_hint}`);
    }
    const authorTooltip = authorTooltipParts.join(' · ');
    const isRationaleExpanded = Boolean(expandedRationaleIds[proposal.id]);
    const isFileListExpanded = Boolean(expandedFilesByProposalId[proposal.id]);
    const filePillsSlice = sliceCollapsibleList(
      fileChanges,
      isFileListExpanded,
      DEFAULT_VISIBLE_FILE_PILLS,
    );
    const hasLongRationale = (proposal.rationale?.length ?? 0) > 140;
    const isActionMenuOpen = openActionMenuId === proposal.id;
    const hasHunks = Boolean(proposal.hunks && proposal.hunks.length > 0);
    const hunkCount = proposal.hunks?.length ?? 0;
    const verificationSummary = formatVerificationSummary(proposal.verification_badges);
    const hasSupersedes =
      Boolean(proposal.supersedes_proposal_ids && proposal.supersedes_proposal_ids.length > 0);

    return (
      <article
        key={proposal.id}
        data-proposal-card-id={proposal.id}
        className={`relative rounded-xl border p-3 space-y-2 transition-colors bg-white ${
          isConflicted
            ? 'border-red-300 ring-1 ring-red-100'
            : isStaged
              ? 'border-dashed border-slate-300 bg-slate-50/40'
              : isInspecting
                ? 'border-indigo-400 ring-1 ring-indigo-100'
                : 'border-gray-200'
        }`}
      >
        {showConnector && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -left-3 top-4 w-2.5 h-0.5 rounded-full bg-indigo-500/75"
          />
        )}

        {/* Header Row: Crisp Title + Notable Status Chips Only */}
        <div className="flex items-start justify-between gap-2">
          <h3 className="text-xs font-semibold text-gray-900 leading-snug min-w-0 flex-1">
            {proposal.title}
          </h3>
          <div className="flex items-center gap-1 shrink-0">
            {proposal.revision_number > 1 && (
              <button
                type="button"
                onClick={() => {
                  setExpandedDiffId(proposal.id);
                  setExpandedDiffCompareInit((prev) => ({
                    proposalId: proposal.id,
                    compareTo: 'prev',
                    nonce: (prev?.nonce ?? 0) + 1,
                  }));
                }}
                title={`Inspect revision history (v1–v${proposal.revision_number})`}
                className="font-mono text-[10px] font-medium px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 hover:bg-indigo-100 hover:text-indigo-800 transition-colors cursor-pointer"
              >
                v{proposal.revision_number}
              </button>
            )}
            {isStaged && (
              <span
                className="inline-flex items-center gap-0.5 text-[10px] font-medium px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 border border-slate-300"
                title="Private agent draft visible only to you until shared"
              >
                <Lock className="w-2.5 h-2.5" />
                Private
              </span>
            )}
            {isConflicted && isOpen && (
              <span className="inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-red-50 text-red-700 border border-red-200">
                <Zap className="w-2.5 h-2.5" />
                Clash
              </span>
            )}
            {proposal.mergeability === 'auto_rebased' && isOpen && (
              <span
                className="inline-flex items-center gap-0.5 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200"
                title="Cleanly auto-rebased onto recent canonical edits"
              >
                <GitMerge className="w-2.5 h-2.5" />
                Rebased
              </span>
            )}
            {!isOpen && (
              <span className="text-[10px] uppercase tracking-wide font-semibold px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">
                {proposal.status}
              </span>
            )}
          </div>
        </div>

        {/* Single Compact Author & Timestamp Row */}
        <div className="flex items-center justify-between gap-2 text-[11px]">
          <div className="inline-flex items-center gap-1.5 min-w-0" title={authorTooltip}>
            <PrincipalAvatar
              kind={authorKind}
              displayName={authorName}
              color={author?.avatar_color || '#4F46E5'}
              avatarUrl={getPrincipalAvatarUrl(author)}
              harnessHint={author?.harness_hint}
              size="xs"
              title={authorTooltip}
            />
            <span className="font-medium text-gray-800 truncate">{authorName}</span>
            {author?.kind === 'agent' && (
              <span className="text-[10.5px] text-gray-400 truncate">
                · {authorOwner ? authorOwner.display_name : 'Agent'}
              </span>
            )}
          </div>
          <span
            className="text-[10px] text-gray-400 shrink-0 tabular-nums"
            title={verificationSummary}
          >
            {new Date(proposal.updated_at).toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
            })}
          </span>
        </div>

        {/* Clean Rationale (no loud header box) */}
        {proposal.rationale && (
          <div className="text-[11.5px] text-gray-600 leading-relaxed">
            <p className={hasLongRationale && !isRationaleExpanded ? 'line-clamp-2' : ''}>
              {proposal.rationale}
            </p>
            {hasLongRationale && (
              <button
                type="button"
                onClick={() =>
                  setExpandedRationaleIds((prev) => ({
                    ...prev,
                    [proposal.id]: !prev[proposal.id],
                  }))
                }
                className="mt-0.5 text-[10.5px] font-medium text-indigo-700 hover:underline"
              >
                {isRationaleExpanded ? 'less' : 'more'}
              </button>
            )}
          </div>
        )}

        {/* Compact Files, Anchor Line, Linked Comments, Supersedes & Notable Verification Badges Row */}
        {(() => {
          const linkedComments = resolveLinkedCommentsForProposal(proposal, comments);
          if (
            !(
              fileChanges.length > 0 ||
              (anchorLine !== null && activeFile) ||
              linkedComments.length > 0 ||
              hasSupersedes ||
              hasNotableVerificationBadges(proposal.verification_badges)
            )
          ) {
            return null;
          }
          return (
          <div
            className="flex flex-wrap items-center gap-1.5 text-[10px]"
            title={verificationSummary}
          >
            {filePillsSlice.visible.map((fc) => {
              const badgeCls =
                fc.changeKind === 'added'
                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
                  : fc.changeKind === 'deleted'
                    ? 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'
                    : fc.kind === 'asset'
                      ? 'bg-indigo-50 text-indigo-800 border-indigo-200 hover:bg-indigo-100'
                      : 'bg-gray-50 text-gray-700 border-gray-200 hover:bg-gray-100';
              const tag =
                fc.kind === 'asset'
                  ? fc.changeKind === 'added'
                    ? 'NEW FIG'
                    : fc.changeKind === 'deleted'
                      ? 'DEL FIG'
                      : 'UPD FIG'
                  : fc.changeKind === 'added'
                    ? 'NEW'
                    : fc.changeKind === 'deleted'
                      ? 'DEL'
                      : null;
              const countText =
                fc.kind === 'asset'
                  ? ''
                  : fc.changeKind === 'added' && fc.addedLines > 0
                    ? `+${fc.addedLines}`
                    : fc.changeKind === 'deleted' && fc.deletedLines > 0
                      ? `-${fc.deletedLines}`
                      : fc.addedLines > 0 || fc.deletedLines > 0
                        ? `+${fc.addedLines}/-${fc.deletedLines}`
                        : '';
              return (
                <button
                  key={fc.path}
                  type="button"
                  onClick={() =>
                    openProposalFileTab({
                      id: `prop:${proposal.id}:${fc.path}`,
                      proposalId: proposal.id,
                      proposalTitle: proposal.title,
                      filePath: fc.path,
                      kind: fc.kind,
                      changeKind: fc.changeKind,
                      asset: fc.asset,
                    })
                  }
                  title={`Open full read-only preview tab for ${fc.path}`}
                  className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border font-mono transition-colors cursor-pointer max-w-full ${badgeCls}`}
                >
                  <FileText className="w-2.5 h-2.5 opacity-60 shrink-0" />
                  {tag && (
                    <span className="font-sans text-[9px] font-bold tracking-wide shrink-0">
                      {tag}
                    </span>
                  )}
                  <span className="truncate">{fc.path}</span>
                  {countText && <span className="opacity-70 shrink-0">{countText}</span>}
                </button>
              );
            })}

            {filePillsSlice.hasOverflow && (
              <button
                type="button"
                onClick={() =>
                  setExpandedFilesByProposalId((prev) => ({
                    ...prev,
                    [proposal.id]: !prev[proposal.id],
                  }))
                }
                className="inline-flex items-center px-1.5 py-0.5 rounded border border-gray-200 bg-gray-100 text-gray-700 hover:bg-gray-200 hover:text-gray-900 font-medium transition-colors cursor-pointer shrink-0"
                title={
                  isFileListExpanded
                    ? 'Collapse file list'
                    : `Show all ${fileChanges.length} files`
                }
              >
                {isFileListExpanded ? 'Show less' : `+${filePillsSlice.hiddenCount} more`}
              </button>
            )}

            {anchorLine !== null && activeFile && (
              <button
                type="button"
                onClick={() => jumpToEditorLine(activeFile.path, anchorLine, 1)}
                className="inline-flex items-center gap-0.5 font-mono text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 hover:underline shrink-0"
                title={`Jump to ${activeFile.path}:${anchorLine}`}
              >
                <MapPin className="w-2.5 h-2.5" />
                Ln {anchorLine}
              </button>
            )}

            <NotableVerificationPills
              badges={proposal.verification_badges}
              compileExpanded={expandedCompileDiagId === proposal.id}
              onToggleCompile={() =>
                setExpandedCompileDiagId((cur) => (cur === proposal.id ? null : proposal.id))
              }
            />

            {hasSupersedes && proposal.supersedes_proposal_ids && (
              <button
                type="button"
                onClick={() =>
                  setExpandedSupersedesId((cur) => (cur === proposal.id ? null : proposal.id))
                }
                className="inline-flex items-center gap-0.5 text-[10px] font-medium px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 border border-gray-200 hover:border-indigo-300 hover:text-indigo-700 transition-colors shrink-0"
                title="Inspect earlier superseded version(s)"
              >
                <RotateCcw className="w-2.5 h-2.5" />
                Replaces {proposal.supersedes_proposal_ids.length} earlier{' '}
                {proposal.supersedes_proposal_ids.length === 1 ? 'version' : 'versions'}
              </button>
            )}

            {linkedComments.map((c) => {
              const loc = resolveCommentLocation(c, filesById);
              return (
                <button
                  key={c.thread_id}
                  type="button"
                  onClick={() => openCommentThreadInDrawer(c.thread_id, loc.filePath, loc.line)}
                  className="inline-flex items-center gap-1 font-mono text-[10px] px-1.5 py-0.5 rounded border border-amber-200 bg-amber-50 text-amber-900 hover:bg-amber-100 transition-colors shrink-0"
                  title={`Jump to linked comment at ${loc.filePath}:L${loc.line}`}
                >
                  <MessageSquare className="w-2.5 h-2.5 shrink-0" />
                  <span>{loc.label}</span>
                </button>
              );
            })}
          </div>
          );
        })()}

        {/* Expandable Compile Diagnostics */}
        {expandedCompileDiagId === proposal.id && (
          <ProposalCompileDiagnosticsPanel
            projectId={projectId}
            proposalId={proposal.id}
            compact
            onJumpToLine={(path, line) => jumpToEditorLine(path, line, 1)}
            onClose={() => setExpandedCompileDiagId(null)}
          />
        )}

        {/* Expandable Superseded History Preview */}
        {expandedSupersedesId === proposal.id &&
          proposal.supersedes_proposal_ids &&
          proposal.supersedes_proposal_ids.length > 0 && (
            <div className="rounded-lg bg-gray-50 border border-gray-200 p-2 space-y-1.5 text-[11px]">
              <div className="flex items-center justify-between gap-2 text-[10px] font-semibold uppercase tracking-wide text-gray-500">
                <span>
                  Superseded Earlier Version
                  {proposal.supersedes_proposal_ids.length === 1 ? '' : 's'}
                </span>
                <button
                  type="button"
                  onClick={() => setExpandedSupersedesId(null)}
                  className="text-gray-400 hover:text-gray-700"
                  aria-label="Close superseded preview"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
              {proposal.supersedes_proposal_ids.map((supId) => {
                const sup = resolveSupersededProposal(supId, proposals);
                const resolvedId = sup?.id ?? supId;
                const supIsOpen = sup ? sup.status === 'open' || sup.status === 'draft' : false;
                const supIsConflicted = sup?.mergeability === 'conflicted';
                const supDiffExpanded = expandedNestedDiffId === resolvedId;
                const cachedSupChanges = sup ? proposalFileChangesCache.get(sup.id) : undefined;
                const supFileChanges = cachedSupChanges
                  ? cachedSupChanges.list
                  : sup
                    ? classifyProposalFileChanges(sup, existingFilePaths)
                    : [];
                const supFileChangeByPath =
                  cachedSupChanges?.byPath ?? new Map(supFileChanges.map((fc) => [fc.path, fc]));

                return (
                  <div
                    key={supId}
                    data-proposal-card-id={resolvedId}
                    className={`rounded-md bg-white border px-2.5 py-2 space-y-1 ${
                      inspectedProposalId === resolvedId
                        ? 'border-indigo-400 ring-1 ring-indigo-100'
                        : 'border-gray-200'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="font-medium text-gray-800 truncate">
                          {sup ? `v${sup.revision_number} · ${sup.title}` : supId}
                        </span>
                        {supIsConflicted && (
                          <span className="inline-flex items-center gap-0.5 text-[9.5px] font-semibold px-1 py-0.2 rounded bg-red-50 text-red-700 border border-red-200 shrink-0">
                            <Zap className="w-2.5 h-2.5" />
                            Clash
                          </span>
                        )}
                        {sup && (
                          <span className="text-[9.5px] uppercase tracking-wide font-semibold px-1 py-0.2 rounded bg-gray-100 text-gray-500 shrink-0">
                            {sup.status}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {sup && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedNestedDiffId((cur) =>
                                cur === resolvedId ? null : resolvedId,
                              )
                            }
                            className="text-[10px] font-medium text-indigo-700 hover:underline whitespace-nowrap"
                          >
                            {supDiffExpanded ? 'Hide Diff' : 'Inspect Diff'}
                          </button>
                        )}
                        {!supIsOpen && (
                          <button
                            type="button"
                            onClick={() => {
                              setFilter('history');
                              setExpandedDiffId(resolvedId);
                              setExpandedSupersedesId(null);
                              setExpandedNestedDiffId(null);
                            }}
                            className="text-[10px] font-medium text-indigo-700 hover:underline whitespace-nowrap"
                          >
                            View in Closed →
                          </button>
                        )}
                      </div>
                    </div>
                    {sup?.rationale && (
                      <p className="text-[10.5px] text-gray-500 line-clamp-2 leading-snug">
                        {sup.rationale}
                      </p>
                    )}
                    {sup && supDiffExpanded && (
                      <ProposalExpandedDiff
                        projectId={projectId}
                        proposal={sup}
                        diffLayout={diffLayout}
                        fileChangeByPath={supFileChangeByPath}
                        onOpenFileTab={(filePath) => {
                          const fileInfo = supFileChangeByPath.get(filePath);
                          openProposalFileTab({
                            id: `prop:${sup.id}:${filePath}`,
                            proposalId: sup.id,
                            proposalTitle: sup.title,
                            filePath,
                            kind: fileInfo?.kind ?? 'text',
                            changeKind: fileInfo?.changeKind ?? 'modified',
                            asset: fileInfo?.asset,
                          });
                        }}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          )}

        {/* Visible Revision Requested Banner */}
        {revisionNotes.length > 0 && (
          <div
            style={{
              backgroundColor: 'var(--cx-surface-subtle)',
              borderColor: 'var(--cx-border-strong)',
              color: 'var(--cx-text)',
            }}
            className="rounded-lg border border-l-2 border-l-amber-500 px-2.5 py-2 text-xs space-y-1.5"
          >
            <div className="flex items-center gap-1 text-[10px] uppercase tracking-wider font-semibold text-amber-700">
              <RotateCcw className="w-3 h-3 shrink-0" />
              <span>
                Revision Requested{revisionNotes.length > 1 ? ` (${revisionNotes.length})` : ''}
              </span>
            </div>
            <ul className="space-y-1">
              {revisionNotes.map((note, idx) => (
                <li key={idx} className="leading-relaxed whitespace-pre-wrap break-words">
                  {note}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Merge Warnings / Genuine No-Op Banners */}
        <ProposalDetailInsights
          projectId={projectId}
          proposal={proposal}
          isOpen={isOpen}
          canEdit={canEdit}
          shouldLoad={isDiffExpanded || isInspecting}
          onCloseAsAlreadyApplied={() =>
            void handleReject(proposal.id, 'Already applied on main.')
          }
          closingAlreadyApplied={rejectProposal.isPending}
        />

        {/* Expanded Inline Diff */}
        {(hasHunks || proposal.revision_number > 1) && isDiffExpanded && (
          <ProposalExpandedDiff
            projectId={projectId}
            proposal={proposal}
            diffLayout={diffLayout}
            fileChangeByPath={fileChangeByPath}
            isInspecting={isInspecting}
            initialCompareTo={
              expandedDiffCompareInit?.proposalId === proposal.id
                ? expandedDiffCompareInit.compareTo
                : 'base'
            }
            initialCompareNonce={
              expandedDiffCompareInit?.proposalId === proposal.id
                ? expandedDiffCompareInit.nonce
                : 0
            }
            onToggleOverlay={
              isOpen ? () => setInspectedProposalId(isInspecting ? null : proposal.id) : undefined
            }
            onOpenFileTab={(filePath) => {
              const fileInfo = fileChangeByPath.get(filePath);
              openProposalFileTab({
                id: `prop:${proposal.id}:${filePath}`,
                proposalId: proposal.id,
                proposalTitle: proposal.title,
                filePath,
                kind: fileInfo?.kind ?? 'text',
                changeKind: fileInfo?.changeKind ?? 'modified',
                asset: fileInfo?.asset,
              });
            }}
          />
        )}

        {/* Clean Action Footer (Open: Primary CTA + Diff + ⋯ More Dropdown) */}
        {isOpen && (
          <div className="pt-1.5 border-t border-gray-100 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              {canEdit &&
                (isConflicted ? (
                  <button
                    type="button"
                    onClick={() => setClashResolverProposalId(proposal.id)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-red-600 text-white text-[11px] font-medium hover:bg-red-700 transition-colors"
                  >
                    <Zap className="w-3 h-3" />
                    Resolve Clash
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleAccept(proposal)}
                    disabled={mergeProposal.isPending}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600 text-white text-[11px] font-medium hover:bg-emerald-700 disabled:opacity-50 transition-colors"
                  >
                    <Check className="w-3 h-3" />
                    Accept
                  </button>
                ))}

              {(hasHunks || proposal.revision_number > 1) && (
                <button
                  type="button"
                  onClick={() => {
                    if (isDiffExpanded) {
                      setExpandedDiffId(null);
                    } else {
                      setExpandedDiffId(proposal.id);
                      setExpandedDiffCompareInit((prev) => ({
                        proposalId: proposal.id,
                        compareTo: 'base',
                        nonce: (prev?.nonce ?? 0) + 1,
                      }));
                    }
                  }}
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium transition-colors ${
                    isDiffExpanded
                      ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                      : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                  }`}
                  title={
                    isDiffExpanded
                      ? 'Collapse inline diff'
                      : `Inspect ${hunkCount} proposed hunk${hunkCount === 1 ? '' : 's'}`
                  }
                >
                  {isDiffExpanded ? (
                    <ChevronUp className="w-3 h-3" />
                  ) : (
                    <ChevronDown className="w-3 h-3" />
                  )}
                  Diff
                </button>
              )}

              {!canEdit && (canComment || linkedDiscussion) && (
                <button
                  type="button"
                  disabled={isOpeningDiscussion}
                  onClick={() => void handleDiscussProposal(proposal, linkedDiscussion)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 text-[11px] font-medium disabled:opacity-50 transition-colors"
                >
                  <MessagesSquare className="w-3 h-3" />
                  {linkedDiscussion ? 'Discussion' : 'Discuss'}
                </button>
              )}

              {isInspecting && (
                <span className="text-[10px] font-medium text-indigo-700 px-1.5 py-0.5 rounded bg-indigo-50 border border-indigo-200">
                  Overlay on
                </span>
              )}
            </div>

            <div className="relative shrink-0" data-proposal-menu>
              <button
                type="button"
                aria-haspopup="menu"
                aria-expanded={isActionMenuOpen}
                aria-label="More proposal actions"
                onClick={() =>
                  setOpenActionMenuId((cur) => (cur === proposal.id ? null : proposal.id))
                }
                className={`inline-flex items-center justify-center w-7 h-7 rounded-md border text-gray-600 transition-colors ${
                  isActionMenuOpen
                    ? 'bg-gray-100 border-gray-300 text-gray-900'
                    : 'bg-white border-gray-200 hover:bg-gray-50 hover:text-gray-900'
                }`}
                title="More actions"
              >
                <MoreHorizontal className="w-3.5 h-3.5" />
              </button>

              {isActionMenuOpen && (
                <div
                  role="menu"
                  className="absolute right-0 top-full mt-1 z-30 w-48 rounded-lg border border-gray-200 bg-white shadow-lg py-1 text-[11.5px] text-gray-700"
                >
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setInspectedProposalId(isInspecting ? null : proposal.id);
                      setOpenActionMenuId(null);
                    }}
                    className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-gray-50 transition-colors"
                  >
                    {isInspecting ? (
                      <EyeOff className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                    ) : (
                      <Eye className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                    )}
                    <span>{isInspecting ? 'Hide Overlay' : 'Overlay in Editor'}</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    disabled={previewLoadingId === proposal.id}
                    onClick={() => {
                      setOpenActionMenuId(null);
                      void handlePdfPreview(proposal.id, 'proposal_preview');
                    }}
                    className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-gray-50 disabled:opacity-50 transition-colors"
                  >
                    <Layers className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                    <span>
                      {previewLoadingId === proposal.id ? 'Building PDF...' : 'PDF Preview'}
                    </span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    disabled={previewLoadingId === proposal.id}
                    onClick={() => {
                      setOpenActionMenuId(null);
                      void handlePdfPreview(proposal.id, 'visual_diff');
                    }}
                    className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-gray-50 disabled:opacity-50 transition-colors"
                  >
                    <ScanEye className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                    <span>Visual Diff</span>
                  </button>

                  {(canComment || linkedDiscussion) && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={isOpeningDiscussion}
                      onClick={() => {
                        setOpenActionMenuId(null);
                        void handleDiscussProposal(proposal, linkedDiscussion);
                      }}
                      className="w-full px-3 py-1.5 text-left flex items-center gap-2 hover:bg-gray-50 disabled:opacity-50 transition-colors"
                    >
                      <MessagesSquare className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                      <span>
                        {isOpeningDiscussion
                          ? 'Opening...'
                          : linkedDiscussion
                            ? 'Open Discussion'
                            : 'Discuss'}
                      </span>
                    </button>
                  )}

                  {!linkedDiscussion && canEdit && openDiscussions.length > 0 && (
                    <div>
                      <button
                        type="button"
                        role="menuitem"
                        aria-expanded={linkingMenuProposalId === proposal.id}
                        disabled={linkProposalToDiscussion.isPending}
                        onClick={() =>
                          setLinkingMenuProposalId((cur) =>
                            cur === proposal.id ? null : proposal.id,
                          )
                        }
                        className="w-full px-3 py-1.5 text-left flex items-center justify-between gap-2 hover:bg-gray-50 disabled:opacity-50 transition-colors"
                      >
                        <span className="inline-flex items-center gap-2 min-w-0">
                          <Link2 className="w-3.5 h-3.5 text-gray-500 shrink-0" />
                          <span className="truncate">Link to Discussion</span>
                        </span>
                        {linkingMenuProposalId === proposal.id ? (
                          <ChevronUp className="w-3 h-3 text-gray-400 shrink-0" />
                        ) : (
                          <ChevronDown className="w-3 h-3 text-gray-400 shrink-0" />
                        )}
                      </button>
                      {linkingMenuProposalId === proposal.id && (
                        <div className="mx-2 mb-1 mt-0.5 rounded-md border border-gray-200 bg-gray-50/80 max-h-40 overflow-y-auto divide-y divide-gray-100">
                          {openDiscussions.map((thread) => (
                            <button
                              key={thread.id}
                              type="button"
                              role="menuitem"
                              disabled={linkProposalToDiscussion.isPending}
                              onClick={() => void handleLinkToDiscussion(proposal, thread)}
                              className="w-full px-2.5 py-1.5 text-left text-[11px] text-gray-700 hover:bg-indigo-50 hover:text-indigo-800 disabled:opacity-50 transition-colors truncate"
                              title={`Link proposal to "${thread.title}"`}
                            >
                              {thread.title}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {canEdit && isStaged && proposal.owner_user_id === currentPrincipal.id && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={updateVisibility.isPending}
                      onClick={() => {
                        setOpenActionMenuId(null);
                        void handleShareStaged(proposal.id);
                      }}
                      className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-indigo-700 hover:bg-indigo-50 disabled:opacity-50 transition-colors"
                    >
                      <Share2 className="w-3.5 h-3.5 shrink-0" />
                      <span>Share with Co-Authors</span>
                    </button>
                  )}

                  {canEdit && (
                    <>
                      <div className="my-1 border-t border-gray-100" />
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setOpenActionMenuId(null);
                          void handleReject(proposal.id);
                        }}
                        className="w-full px-3 py-1.5 text-left flex items-center gap-2 text-red-600 hover:bg-red-50 transition-colors"
                      >
                        <X className="w-3.5 h-3.5 shrink-0" />
                        <span>Reject</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Closed Proposal Footer */}
        {!isOpen && (
          <div className="pt-1.5 border-t border-gray-100 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {(hasHunks || proposal.revision_number > 1) && (
                <button
                  type="button"
                  onClick={() => {
                    if (isDiffExpanded) {
                      setExpandedDiffId(null);
                    } else {
                      setExpandedDiffId(proposal.id);
                      setExpandedDiffCompareInit((prev) => ({
                        proposalId: proposal.id,
                        compareTo: 'base',
                        nonce: (prev?.nonce ?? 0) + 1,
                      }));
                    }
                  }}
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium transition-colors ${
                    isDiffExpanded
                      ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                      : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                  }`}
                >
                  {isDiffExpanded ? (
                    <ChevronUp className="w-3 h-3" />
                  ) : (
                    <ChevronDown className="w-3 h-3" />
                  )}
                  Diff
                </button>
              )}
              {(canComment || linkedDiscussion) && (
                <button
                  type="button"
                  disabled={isOpeningDiscussion}
                  onClick={() => void handleDiscussProposal(proposal, linkedDiscussion)}
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-medium transition-colors disabled:opacity-50 ${
                    linkedDiscussion
                      ? 'bg-indigo-50 border-indigo-200 text-indigo-800 hover:bg-indigo-100'
                      : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
                  }`}
                  title={
                    linkedDiscussion
                      ? `Open linked discussion: ${linkedDiscussion.title}`
                      : 'Start a discussion thread referencing this proposal'
                  }
                >
                  <MessagesSquare className="w-3 h-3" />
                  {isOpeningDiscussion
                    ? 'Opening...'
                    : linkedDiscussion
                      ? 'Open Discussion'
                      : 'Discuss'}
                </button>
              )}
            </div>
          </div>
        )}
      </article>
    );
  };

  return (
    <div ref={panelListRef} className="flex flex-col h-full">
      {/* Filter Header */}
      <div className="px-3 py-2 border-b border-gray-200 flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="inline-flex rounded-lg bg-gray-100 p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => setFilter('open')}
            className={`px-2 py-1 rounded-md font-medium ${
              filter === 'open' ? 'bg-white text-gray-900 shadow-xs' : 'text-gray-500 hover:text-gray-800'
            }`}
          >
            Open
          </button>
          <button
            type="button"
            onClick={() => setFilter('staged')}
            title="Private agent drafts visible only to you until shared"
            className={`px-2 py-1 rounded-md font-medium inline-flex items-center gap-1 ${
              filter === 'staged' ? 'bg-white text-gray-900 shadow-xs' : 'text-gray-500 hover:text-gray-800'
            }`}
          >
            <Lock className="w-3 h-3" />
            Private {stagedCount > 0 ? `(${stagedCount})` : ''}
          </button>
          <button
            type="button"
            onClick={() => setFilter('history')}
            className={`px-2 py-1 rounded-md font-medium ${
              filter === 'history' ? 'bg-white text-gray-900 shadow-xs' : 'text-gray-500 hover:text-gray-800'
            }`}
          >
            Closed
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <div
            className="inline-flex rounded-lg bg-gray-100 p-0.5 text-[10.5px]"
            role="group"
            aria-label="Proposal alignment mode"
          >
            <button
              type="button"
              onClick={() => setReviewAlignmentMode('aligned')}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md font-medium transition-colors ${
                reviewAlignmentMode === 'aligned'
                  ? 'bg-white text-gray-900 shadow-xs'
                  : 'text-gray-500 hover:text-gray-800'
              }`}
              title="Align proposals and tracked changes to active editor lines"
            >
              <AlignLeft className="w-3 h-3" />
              Aligned ({alignedTotalCount})
            </button>
            <button
              type="button"
              onClick={() => setReviewAlignmentMode('list_all')}
              className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md font-medium transition-colors ${
                reviewAlignmentMode === 'list_all'
                  ? 'bg-white text-gray-900 shadow-xs'
                  : 'text-gray-500 hover:text-gray-800'
              }`}
              title="List all proposals across every project file"
            >
              <List className="w-3 h-3" />
              List All ({listAllTotalCount})
            </button>
          </div>

          <button
            type="button"
            onClick={() => setDiffLayout((l) => (l === 'inline' ? 'side-by-side' : 'inline'))}
            className="text-[11px] text-gray-500 hover:text-gray-800 px-1.5 py-0.5 rounded hover:bg-gray-100"
            title="Toggle diff layout"
          >
            {diffLayout === 'inline' ? 'Inline' : 'Split'}
          </button>

          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              disabled={fetching}
              className="p-1 rounded text-gray-500 hover:text-gray-800 hover:bg-gray-100 disabled:opacity-50"
              title="Refresh proposals"
              aria-label="Refresh proposals"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${fetching ? 'animate-spin' : ''}`} />
            </button>
          )}
        </div>
      </div>

      {reviewAlignmentMode === 'aligned' &&
        (otherFileProposalCount > 0 ||
          (alignedLayout && (alignedLayout.aboveCount > 0 || alignedLayout.belowCount > 0))) && (
          <div className="px-3 py-1.5 bg-gray-50 border-b border-gray-200 space-y-1.5 text-[10.5px] text-gray-600 shrink-0">
            {alignedLayout && (alignedLayout.aboveCount > 0 || alignedLayout.belowCount > 0) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {alignedLayout.aboveCount > 0 && nearestAboveLine !== null && activeFile && (
                  <button
                    type="button"
                    onClick={() => jumpToEditorLine(activeFile.path, nearestAboveLine, 1)}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white border border-gray-200 font-mono text-[10px] text-indigo-700 hover:border-indigo-300 hover:bg-indigo-50"
                    title={`Jump editor up to Ln ${nearestAboveLine}`}
                  >
                    ↑ {alignedLayout.aboveCount} above (Ln {nearestAboveLine})
                  </button>
                )}
                {alignedLayout.belowCount > 0 && nearestBelowLine !== null && activeFile && (
                  <button
                    type="button"
                    onClick={() => jumpToEditorLine(activeFile.path, nearestBelowLine, 1)}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white border border-gray-200 font-mono text-[10px] text-indigo-700 hover:border-indigo-300 hover:bg-indigo-50"
                    title={`Jump editor down to Ln ${nearestBelowLine}`}
                  >
                    ↓ {alignedLayout.belowCount} below (Ln {nearestBelowLine})
                  </button>
                )}
              </div>
            )}

            {otherFileGroups.length > 0 && (
              <div className="flex flex-wrap items-center gap-1">
                <span className="text-gray-500">Other files:</span>
                {otherFileGroups.map((grp) => (
                  <button
                    key={grp.filePath}
                    type="button"
                    onClick={() => jumpToEditorLine(grp.filePath, grp.firstLine, 1)}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white border border-gray-200 font-mono text-[10px] text-gray-700 hover:border-indigo-300 hover:text-indigo-700"
                    title={`Open ${grp.filePath} at Ln ${grp.firstLine}`}
                  >
                    {grp.filePath} ({grp.count})
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setReviewAlignmentMode('list_all')}
                  className="text-indigo-700 hover:underline font-medium ml-auto"
                >
                  List All
                </button>
              </div>
            )}
          </div>
        )}

      {loadError && (
        <div className="mx-3 mt-2 px-2.5 py-2 rounded-lg bg-red-50 border border-red-200 text-[11px] text-red-700 flex items-center justify-between gap-2 shrink-0">
          <span className="min-w-0 break-words">Failed to load proposals: {loadError}</span>
          {onRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              className="px-2 py-0.5 rounded bg-red-600 text-white text-[10.5px] font-medium hover:bg-red-700 shrink-0"
            >
              Retry
            </button>
          )}
        </div>
      )}

      {actionNotice && (
        <div className="mx-3 mt-2 px-2.5 py-2 rounded-lg bg-amber-50 border border-amber-200 text-[11px] text-amber-800 flex items-start justify-between gap-2 shrink-0">
          <span className="inline-flex items-start gap-1.5 leading-snug">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>{actionNotice}</span>
          </span>
          <button type="button" onClick={() => setActionNotice(null)}>
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {overlapPrompt && (
        <div className="mx-3 mt-2 p-2.5 rounded-xl bg-amber-50 border border-amber-300 text-[11px] text-amber-900 space-y-2 shrink-0">
          <div className="flex items-start justify-between gap-2">
            <span className="inline-flex items-start gap-1.5 leading-snug">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
              <span>
                <strong>
                  {overlapPrompt.overlaps.length || 'Open'} Track Change
                  {overlapPrompt.overlaps.length === 1 ? '' : 's'} overlap &ldquo;
                  {overlapPrompt.proposal.title}&rdquo;.
                </strong>{' '}
                Review human suggestions first, or merge and flag overlapping suggestions stale.
              </span>
            </span>
            <button type="button" onClick={() => setOverlapPrompt(null)}>
              <X className="w-3 h-3" />
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 pl-5">
            <button
              type="button"
              onClick={() => {
                setOverlapPrompt(null);
                openDrawerTab('comments');
              }}
              className="px-2 py-1 rounded-md border border-amber-300 bg-[var(--cx-surface)] text-[var(--cx-text)] text-[10.5px] font-medium hover:bg-amber-100"
            >
              Review Track Changes First
            </button>
            <button
              type="button"
              disabled={mergeProposal.isPending}
              onClick={() => void handleAccept(overlapPrompt.proposal, 'mark_stale')}
              className="px-2 py-1 rounded-md bg-amber-600 text-white text-[10.5px] font-medium hover:bg-amber-700 disabled:opacity-50"
            >
              Merge &amp; Flag Suggestions Stale
            </button>
          </div>
        </div>
      )}

      {actionError && (
        <div className="mx-3 mt-2 px-2.5 py-1.5 rounded-lg bg-red-50 border border-red-200 text-[11px] text-red-700 flex items-center justify-between gap-2">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError(null)}>
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {/* Quick Promote Track Changes → Proposal Banner & Inline Composer */}
      {canEdit && visibleTrackedChanges.length > 0 && activeFile && (
        <div
          style={{
            backgroundColor: 'var(--cx-surface-subtle)',
            borderColor: 'var(--cx-border-strong)',
          }}
          className="px-3 py-2 border-b space-y-2 shrink-0"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[10.5px] font-semibold text-emerald-700">
              {visibleTrackedChanges.length} tracked change
              {visibleTrackedChanges.length === 1 ? '' : 's'} in{' '}
              <code className="font-mono">{activeFile.path}</code>
            </span>
            <button
              type="button"
              onClick={() => (promoteTcOpen ? setPromoteTcOpen(false) : openPromoteTrackedChanges())}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-600 text-white text-[10.5px] font-medium hover:bg-indigo-700 shrink-0"
              title="Promote tracked changes to a reviewable Proposal"
            >
              <GitPullRequest className="w-3 h-3" />
              → Proposal
            </button>
          </div>

          {promoteTcOpen && (
            <form
              onSubmit={(e) => void handlePromoteTrackedChanges(e)}
              className="space-y-2 pt-1"
            >
              <input
                value={promoteTcTitle}
                onChange={(e) => setPromoteTcTitle(e.target.value)}
                placeholder="Proposal title"
                required
                style={{
                  backgroundColor: 'var(--cx-surface)',
                  borderColor: 'var(--cx-border-strong)',
                  color: 'var(--cx-text)',
                }}
                className="w-full rounded-md border px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500/60"
              />
              <textarea
                value={promoteTcRationale}
                onChange={(e) => setPromoteTcRationale(e.target.value)}
                placeholder="Rationale (required)"
                rows={2}
                required
                style={{
                  backgroundColor: 'var(--cx-surface)',
                  borderColor: 'var(--cx-border-strong)',
                  color: 'var(--cx-text)',
                }}
                className="w-full rounded-md border px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500/60"
              />
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => setPromoteTcOpen(false)}
                  className="px-2 py-1 text-[11px] text-gray-600 hover:text-gray-900"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    !promoteTcTitle.trim() ||
                    !promoteTcRationale.trim() ||
                    createProposal.isPending
                  }
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-indigo-600 text-white text-[11px] font-medium hover:bg-indigo-700 disabled:opacity-50"
                >
                  <GitPullRequest className="w-3 h-3" />
                  {createProposal.isPending ? 'Promoting...' : 'Promote to Proposal'}
                </button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* Proposal Cards (Aligned Margin vs List All) */}
      {loading && proposals.length === 0 ? (
        <div className="flex-1 flex items-center justify-center p-6 text-xs text-gray-500 gap-2">
          <RefreshCw className="w-3.5 h-3.5 animate-spin text-indigo-600" />
          <span>Loading proposals...</span>
        </div>
      ) : reviewAlignmentMode === 'aligned' ? (
        <div className="flex-1 overflow-y-auto relative">
          {visibleTrackedChanges.length === 0 && activeFileProposals.length === 0 ? (
            <div className="text-center py-10 px-4 text-xs text-gray-500 space-y-1.5">
              <GitPullRequest className="w-7 h-7 text-gray-300 mx-auto" />
              <p className="font-medium text-gray-700">
                No proposals or tracked changes in {activeFile?.path ?? 'this file'}
              </p>
              <p className="text-[11px] text-gray-400">
                Switch to <strong>Suggesting</strong> mode for live Track Changes, or let an agent submit an isolated proposal.
              </p>
            </div>
          ) : (
            <div
              className="relative w-full"
              style={{ minHeight: `${alignedLayout?.totalHeight ?? 600}px` }}
            >
              {/* Never show a blank void when all active-file items are scrolled off-screen */}
              {allAlignedOffscreen && activeFile && (
                <div className="sticky top-2 z-20 mx-3 mb-2">
                  <button
                    type="button"
                    onClick={() => jumpToEditorLine(activeFile.path, primaryOffscreenLine, 1)}
                    className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-indigo-50 border border-indigo-200 text-xs text-indigo-900 hover:bg-indigo-100 shadow-xs transition-colors"
                  >
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <MapPin className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
                      {alignedTotalCount === 1
                        ? `1 item at Ln ${primaryOffscreenLine}`
                        : `${alignedTotalCount} items off-screen (nearest Ln ${primaryOffscreenLine})`}
                    </span>
                    <span className="font-semibold text-indigo-700 shrink-0">
                      Jump to Ln {primaryOffscreenLine} →
                    </span>
                  </button>
                </div>
              )}

              {visibleTrackedChanges.map((tc) => {
                const pos = alignedLayout?.byId[`tc:${tc.id}`];
                if (!pos) return null;
                return (
                  <div
                    key={`tc:${tc.id}`}
                    style={{ top: `${pos.top}px` }}
                    className="absolute left-3 right-3 transition-[top] duration-100 ease-out"
                  >
                    <TrackedChangeCard
                      change={tc}
                      isActive={activeTrackedChangeId === tc.id}
                      showConnectorLine
                      onSelect={() => setActiveTrackedChangeId(tc.id)}
                      onJumpToLine={() => jumpToEditorLine(tc.filePath, tc.line, 1)}
                      onAccept={() => handleAcceptTracked(tc)}
                      onReject={() => handleRejectTracked(tc)}
                    />
                  </div>
                );
              })}

              {activeFileProposals.map(({ proposal, anchorLine }) => {
                const pos = alignedLayout?.byId[`prp:${proposal.id}`];
                if (!pos) return null;
                return (
                  <div
                    key={`prp:${proposal.id}`}
                    style={{ top: `${pos.top}px` }}
                    className="absolute left-3 right-3 transition-[top] duration-100 ease-out"
                  >
                    {renderProposalCard(proposal, anchorLine, true)}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="flex-1 overflow-y-auto p-3 space-y-3">
          {visibleTrackedChanges.length > 0 && (
            <div className="space-y-2 pb-2 border-b border-gray-200">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider text-emerald-700 block">
                Tracked Changes in {activeFile?.path ?? 'Active File'} ({visibleTrackedChanges.length})
              </span>
              {visibleTrackedChanges.map((tc) => (
                <TrackedChangeCard
                  key={tc.id}
                  change={tc}
                  isActive={activeTrackedChangeId === tc.id}
                  onSelect={() => setActiveTrackedChangeId(tc.id)}
                  onJumpToLine={() => jumpToEditorLine(tc.filePath, tc.line, 1)}
                  onAccept={() => handleAcceptTracked(tc)}
                  onReject={() => handleRejectTracked(tc)}
                />
              ))}
            </div>
          )}

          {filtered.length === 0 && visibleTrackedChanges.length === 0 ? (
            <div className="text-center py-10 text-xs text-gray-500 space-y-1.5">
              <GitPullRequest className="w-7 h-7 text-gray-300 mx-auto" />
              <p className="font-medium text-gray-700">No proposals in this view</p>
              <p className="text-[11px] text-gray-400">
                Select text in the editor to suggest an edit, or let a connected agent submit isolated proposals.
              </p>
            </div>
          ) : (
            filtered.map((proposal) =>
              renderProposalCard(proposal, getProposalAnchorLineInActiveFile(proposal), false),
            )
          )}
        </div>
      )}
    </div>
  );
});
