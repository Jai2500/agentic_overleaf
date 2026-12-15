import { checkLatexSyntax, type LatexSyntaxCheckResult } from '@colatex/latex-merge';
import type {
  ConflictHunk,
  HunkResolutionAction,
  MergeProposalRequest,
} from '@colatex/shared';

export type HunkChoiceMap = Record<string, HunkResolutionAction>;

export interface HunkPreviewState {
  hunkId: string;
  action: HunkResolutionAction | null;
  combinedText: string;
  syntaxCheck: LatexSyntaxCheckResult;
  delegatesSynthesis: boolean;
}

/**
 * Selects a unit-aware separator when combining canonical and incoming text via `Keep Both`.
 */
export function getDefaultKeepBothSeparator(unitKind: ConflictHunk['unit_kind']): string {
  switch (unitKind) {
    case 'sentence':
      return ' ';
    case 'bib_entry':
    case 'paragraph':
    case 'latex_block':
      return '\n\n';
    case 'line':
    default:
      return '\n';
  }
}

/**
 * Preserves existing user resolution choices across a conflict-report refresh
 * (e.g. after `409 live_head_changed`) for any hunk IDs still present in the refreshed report.
 */
export function preserveChoicesOnRefresh(
  prevChoices: HunkChoiceMap,
  nextHunks: readonly ConflictHunk[],
): HunkChoiceMap {
  const nextIds = new Set(nextHunks.map((h) => h.id));
  const preserved: HunkChoiceMap = {};
  for (const [id, choice] of Object.entries(prevChoices)) {
    if (nextIds.has(id)) {
      preserved[id] = choice;
    }
  }
  return preserved;
}

/**
 * Computes the resolved preview text for a single conflict hunk given a chosen action.
 * Never mutates the live CRDT document; strictly for preview & payload construction.
 */
export function resolveHunkPreviewText(
  hunk: ConflictHunk,
  action: HunkResolutionAction | null | undefined,
): string {
  if (!action) {
    return hunk.ours_text;
  }
  switch (action.kind) {
    case 'accept_canonical':
      return hunk.ours_text;
    case 'accept_incoming':
      return hunk.theirs_text;
    case 'accept_both': {
      const sep = action.separator ?? getDefaultKeepBothSeparator(hunk.unit_kind);
      return action.order === 'canonical_first'
        ? `${hunk.ours_text}${sep}${hunk.theirs_text}`
        : `${hunk.theirs_text}${sep}${hunk.ours_text}`;
    }
    case 'manual_edit':
      return action.resolved_text;
    case 'delegate_agent_synthesis':
      return hunk.ours_text;
  }
}

/**
 * Builds an academic-friendly preview + real-time LaTeX syntax validation (<5ms)
 * for a single conflict hunk.
 */
export function evaluateHunkPreview(
  hunk: ConflictHunk,
  action: HunkResolutionAction | null | undefined,
): HunkPreviewState {
  const combinedText = resolveHunkPreviewText(hunk, action);
  const syntaxCheck = checkLatexSyntax(combinedText);
  return {
    hunkId: hunk.id,
    action: action ?? null,
    combinedText,
    syntaxCheck,
    delegatesSynthesis: action?.kind === 'delegate_agent_synthesis',
  };
}

/**
 * Checks whether every conflict hunk has an explicit resolution chosen and whether
 * any resolved hunk has unbalanced LaTeX delimiters.
 */
export function evaluateResolutionReadiness(
  hunks: readonly ConflictHunk[],
  choices: HunkChoiceMap,
): {
  resolvedCount: number;
  totalCount: number;
  allResolved: boolean;
  hasSyntaxIssues: boolean;
  hasSynthesisDelegation: boolean;
  previews: HunkPreviewState[];
} {
  const previews = hunks.map((hunk) => evaluateHunkPreview(hunk, choices[hunk.id]));
  const resolvedCount = previews.filter((p) => p.action !== null).length;
  const hasSyntaxIssues = previews.some(
    (p) => p.action !== null && !p.delegatesSynthesis && !p.syntaxCheck.valid,
  );
  const hasSynthesisDelegation = previews.some((p) => p.delegatesSynthesis);

  return {
    resolvedCount,
    totalCount: hunks.length,
    allResolved: hunks.length === 0 || resolvedCount === hunks.length,
    hasSyntaxIssues,
    hasSynthesisDelegation,
    previews,
  };
}

/**
 * Builds a canonical MergeProposalRequest payload for POST /proposals/:id/merge.
 * Throws if any required conflict hunk is missing a resolution.
 */
export function buildMergeResolutionPayload(params: {
  hunks: readonly ConflictHunk[];
  choices: HunkChoiceMap;
  expectedLiveHeadVector?: Record<string, string>;
  expectedMergedHashes?: Record<string, string>;
  acknowledgeWarnings?: boolean;
  trackChangePolicy?: 'block_on_overlap' | 'mark_stale';
  commitMessage?: string;
  idempotencyKey?: string;
}): MergeProposalRequest {
  const {
    hunks,
    choices,
    expectedLiveHeadVector,
    expectedMergedHashes,
    acknowledgeWarnings,
    trackChangePolicy,
    commitMessage,
    idempotencyKey,
  } = params;
  const hunkResolutions: Record<string, HunkResolutionAction> = {};

  for (const hunk of hunks) {
    const choice = choices[hunk.id];
    if (!choice) {
      throw new Error(`Missing resolution for conflict hunk ${hunk.id} (${hunk.file_path})`);
    }
    hunkResolutions[hunk.id] = choice;
  }

  return {
    hunk_resolutions: hunkResolutions,
    ...(expectedLiveHeadVector ? { expected_live_head_vector: expectedLiveHeadVector } : {}),
    ...(expectedMergedHashes && Object.keys(expectedMergedHashes).length > 0
      ? { expected_merged_hashes: expectedMergedHashes }
      : {}),
    ...(acknowledgeWarnings !== undefined ? { acknowledge_warnings: acknowledgeWarnings } : {}),
    ...(trackChangePolicy ? { track_change_policy: trackChangePolicy } : {}),
    ...(commitMessage?.trim() ? { commit_message: commitMessage.trim() } : {}),
    ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
  };
}

/**
 * Renders a power-user Raw LaTeX 3-way conflict view string strictly for modal display.
 * CoLaTeX NEVER writes raw conflict fences into live `.tex` files.
 */
export function formatRawConflictPreview(
  hunk: ConflictHunk,
  canonicalLabel = 'CURRENT LIVE',
  incomingLabel = 'INCOMING PROPOSAL',
): string {
  return [
    `<<<<<<< ${canonicalLabel} (${hunk.file_path}:${hunk.start_line}-${hunk.end_line})`,
    hunk.ours_text,
    '||||||| BASE',
    hunk.base_text,
    '=======',
    hunk.theirs_text,
    `>>>>>>> ${incomingLabel}`,
  ].join('\n');
}
