import type {
  ProposalRevisionBinaryChange,
  ProposalRevisionCompareMode,
  ProposalRevisionSummary,
} from '@colatex/shared';

export interface ProposalRevisionSelection {
  revNum: number;
  compareTo: ProposalRevisionCompareMode;
}

export interface ProposalRevisionOption {
  revisionNumber: number;
  label: string;
  title: string;
  rebased: boolean;
  summary: ProposalRevisionSummary | null;
}

/**
 * Creates the initial revision switcher selection for a proposal.
 * - Clicking `Diff` defaults to latest `vN` compared `vs Base`.
 * - Clicking the `vN` badge pill opens latest `vN` directly in `Since v(N-1)` mode (`prev`).
 */
export function createDefaultRevisionSelection(
  currentRevision: number,
  initialCompareTo: ProposalRevisionCompareMode = 'base',
): ProposalRevisionSelection {
  const safeCurrent = Math.max(1, Math.floor(currentRevision || 1));
  const compareTo: ProposalRevisionCompareMode =
    initialCompareTo === 'prev' && safeCurrent > 1 ? 'prev' : 'base';
  return {
    revNum: safeCurrent,
    compareTo,
  };
}

/**
 * Clamps a revision selection against the latest `currentRevision` and ensures
 * `v1` always compares against `base` (since there is no `v0`).
 */
export function normalizeRevisionSelection(
  selection: ProposalRevisionSelection,
  currentRevision: number,
): ProposalRevisionSelection {
  const safeCurrent = Math.max(1, Math.floor(currentRevision || 1));
  const revNum = Math.max(1, Math.min(safeCurrent, Math.floor(selection.revNum || safeCurrent)));
  const compareTo: ProposalRevisionCompareMode =
    revNum <= 1 ? 'base' : selection.compareTo === 'prev' ? 'prev' : 'base';
  return { revNum, compareTo };
}

/**
 * True only when the user is viewing a historical revision (`revNum < currentRevision`)
 * or an interdiff (`compareTo === 'prev'`). Viewing latest `vN` vs Base reuses
 * `useProposalDetail` directly with zero extra network requests.
 */
export function shouldFetchProposalRevisionDiff(
  selection: ProposalRevisionSelection,
  currentRevision: number,
): boolean {
  const safeCurrent = Math.max(1, Math.floor(currentRevision || 1));
  if (safeCurrent <= 1) return false;
  const normalized = normalizeRevisionSelection(selection, safeCurrent);
  return normalized.revNum < safeCurrent || normalized.compareTo === 'prev';
}

export function isHistoricalRevisionSelection(
  selection: ProposalRevisionSelection,
  currentRevision: number,
): boolean {
  const safeCurrent = Math.max(1, Math.floor(currentRevision || 1));
  return safeCurrent > 1 && normalizeRevisionSelection(selection, safeCurrent).revNum < safeCurrent;
}

/**
 * Builds descending version options (`vN (latest)` down to `v1`) enriched with
 * commit metadata when `listProposalRevisions` has loaded.
 */
export function buildRevisionOptions(
  currentRevision: number,
  revisions?: readonly ProposalRevisionSummary[],
): ProposalRevisionOption[] {
  const safeCurrent = Math.max(1, Math.floor(currentRevision || 1));
  const byNumber = new Map<number, ProposalRevisionSummary>();
  if (revisions) {
    for (const r of revisions) {
      byNumber.set(r.revision_number, r);
    }
  }

  const numbers =
    revisions && revisions.length > 0
      ? Array.from(new Set([...revisions.map((r) => r.revision_number), safeCurrent])).sort(
          (a, b) => b - a,
        )
      : Array.from({ length: safeCurrent }, (_, idx) => safeCurrent - idx);

  return numbers.map((revNum) => {
    const summary = byNumber.get(revNum) ?? null;
    const isLatest = revNum === safeCurrent;
    const label = isLatest ? `v${revNum} (latest)` : `v${revNum}`;
    const titleParts = [label];
    if (summary?.created_at) {
      titleParts.push(summary.created_at);
    }
    if (summary?.subject) {
      titleParts.push(summary.subject);
    }
    if (summary?.rebased) {
      titleParts.push('rebased');
    }
    return {
      revisionNumber: revNum,
      label,
      title: titleParts.join(' · '),
      rebased: Boolean(summary?.rebased),
      summary,
    };
  });
}

function formatCompactBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatBinaryChangeBadge(change: ProposalRevisionBinaryChange): {
  tag: 'NEW FIG' | 'MOD FIG' | 'DEL FIG';
  badgeCls: string;
  sizeText: string;
} {
  if (change.change_kind === 'added') {
    return {
      tag: 'NEW FIG',
      badgeCls: 'bg-emerald-50 text-emerald-800 border-emerald-200',
      sizeText: formatCompactBytes(change.after_size),
    };
  }
  if (change.change_kind === 'deleted') {
    return {
      tag: 'DEL FIG',
      badgeCls: 'bg-red-50 text-red-700 border-red-200',
      sizeText: formatCompactBytes(change.before_size),
    };
  }
  const beforeStr = formatCompactBytes(change.before_size);
  const afterStr = formatCompactBytes(change.after_size);
  const sizeText = beforeStr && afterStr ? `${beforeStr} → ${afterStr}` : afterStr || beforeStr;
  return {
    tag: 'MOD FIG',
    badgeCls: 'bg-indigo-50 text-indigo-800 border-indigo-200',
    sizeText,
  };
}
