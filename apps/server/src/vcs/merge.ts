import { createHash } from 'node:crypto';
import {
  assembleResolvedMerge,
  checkLatexSyntax,
  checkRefIntegrity,
  computeMinimalTextOps,
  threeWayBibMerge,
  threeWayTextMerge,
  type LatexMergeWarning,
} from '@colatex/latex-merge';
import {
  CANONICAL_MAIN_REF,
  GIT_TRAILERS,
  createPrefixedId,
  type ClashGroup,
  type ConflictHunk,
  type HunkResolutionAction,
  type MergeWarning,
  type MergeabilityStatus,
  type ProposalHunk,
  type Revision,
  type TrackChangeOverlap,
  type VerificationBadges,
} from '@colatex/shared';
import type { RealtimeEventBus } from '../adapters/eventBus.js';
import type { BareGitStore } from '../adapters/git.js';
import type {
  DiscussionMessageInternal,
  DiscussionThreadInternal,
  ProposalInternal,
  SqliteStore,
} from '../adapters/sqlite.js';
import type { BatchFileMergeInput, CrdtManager } from '../crdt/hocuspocus.js';
import { AppError } from '../errors.js';
import type { AuthContext } from '../middleware/auth.js';
import type { MiddlewarePipeline } from '../middleware/guardrails.js';

export interface EvaluatedProposalResult {
  proposalId: string;
  mergeability: MergeabilityStatus;
  liveHeadOid: string;
  liveHeadVector: Record<string, string>;
  conflicts: ConflictHunk[];
  resolvedFiles: Record<string, string>;
  mergedHashes: Record<string, string>;
  warnings: MergeWarning[];
  trackChangeOverlaps: TrackChangeOverlap[];
  noOpMerge: boolean;
  clashGroups: ClashGroup[];
  competingOpenProposals: string[];
  baseFiles: Record<string, string>;
  liveFiles: Record<string, string>;
  proposedFiles: Record<string, string>;
}

interface PreloadedLiveContext {
  liveHeadOid: string;
  liveHeadVector: Record<string, string>;
  liveStateVectorHash: string;
  rawLiveFiles: Record<string, string>;
  activeFiles: ReturnType<SqliteStore['listDocumentFiles']>;
  trackChangesHash: string;
}

interface MemoizedPureEval {
  mergeability: MergeabilityStatus;
  conflicts: ConflictHunk[];
  resolvedFiles: Record<string, string>;
  mergedHashes: Record<string, string>;
  warnings: MergeWarning[];
  trackChangeOverlaps: TrackChangeOverlap[];
  noOpMerge: boolean;
  baseFiles: Record<string, string>;
  liveFiles: Record<string, string>;
  proposedFiles: Record<string, string>;
  bytes: number;
}

const MAX_EVAL_MEMO_CACHE_ENTRIES = 256;
const MAX_EVAL_MEMO_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_SINGLE_EVAL_MEMO_BYTES = 8 * 1024 * 1024;

function pickFileMap(
  source: Record<string, string>,
  paths: readonly string[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of paths) {
    if (Object.prototype.hasOwnProperty.call(source, p)) {
      out[p] = source[p];
    }
  }
  return out;
}

function estimateFileMapBytes(map: Record<string, string>): number {
  let bytes = 0;
  for (const [k, v] of Object.entries(map)) {
    bytes += Buffer.byteLength(k, 'utf8') + Buffer.byteLength(v, 'utf8');
  }
  return bytes;
}

export interface CandidateMergeEvaluation {
  resolvedFiles: Record<string, string>;
  mergedHashes: Record<string, string>;
  conflicts: ConflictHunk[];
  warnings: MergeWarning[];
  trackChangeOverlaps: TrackChangeOverlap[];
  noOpMerge: boolean;
}

export interface FlexibleHunkResolutionAction {
  kind:
    | 'accept_canonical'
    | 'keep_canonical'
    | 'accept_incoming'
    | 'accept_both'
    | 'manual_edit'
    | 'delegate_agent_synthesis'
    | 'request_synthesis';
  order?: 'canonical_first' | 'incoming_first';
  separator?: string;
  resolved_text?: string;
  resolvedText?: string;
  target_agent_id?: string;
  targetAgentId?: string;
  instruction?: string;
}

export interface MergeProposalInput {
  expected_live_head_vector?: Record<string, string>;
  expected_merged_hashes?: Record<string, string>;
  expected_proposal_revision?: number;
  expected_head_commit_oid?: string;
  acknowledge_warnings?: boolean;
  track_change_policy?: 'block_on_overlap' | 'mark_stale';
  hunk_resolutions?: Record<string, HunkResolutionAction | FlexibleHunkResolutionAction>;
  commit_message?: string;
}

export interface MergeProposalResult {
  delegated_synthesis?: boolean;
  proposal: ProposalInternal;
  revision?: Revision;
  synthesis_event_id?: string;
  discussion_id?: string;
}

function truncateSynthesisSnippet(text: string, maxChars = 1200): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`;
}

function formatSynthesisRequestBody(params: {
  mentionHandle: string;
  proposalId: string;
  proposalTitle: string;
  instruction?: string;
  conflicts: ConflictHunk[];
}): string {
  const { mentionHandle, proposalId, proposalTitle, instruction, conflicts } = params;
  const parts: string[] = [
    `@${mentionHandle} Please synthesize the merge conflict(s) on Proposal \`${proposalId}\` ("${proposalTitle}").`,
  ];
  if (instruction && instruction.trim().length > 0) {
    parts.push(`**Guidance:** ${instruction.trim()}`);
  }
  if (conflicts.length > 0) {
    const maxConflictsShown = 8;
    const shown = conflicts.slice(0, maxConflictsShown);
    for (let i = 0; i < shown.length; i++) {
      const c = shown[i];
      parts.push(
        [
          `### Conflict ${i + 1}: \`${c.file_path}:${c.start_line}-${c.end_line}\` (\`${c.id}\`)`,
          '**Current Live Canonical:**',
          '```latex',
          truncateSynthesisSnippet(c.ours_text),
          '```',
          '**Incoming Proposal:**',
          '```latex',
          truncateSynthesisSnippet(c.theirs_text),
          '```',
        ].join('\n'),
      );
    }
    if (conflicts.length > maxConflictsShown) {
      parts.push(`*(and ${conflicts.length - maxConflictsShown} additional conflict hunk(s))*`);
    }
  }
  parts.push(
    `Call \`read_document\` to get the latest \`rev_id\`, then update proposal \`${proposalId}\` via \`update_proposal\` passing \`base_rev_id\` (or submit a new proposal with \`base_rev_id\` and \`supersedes_proposal_ids: ["${proposalId}"]\`), and reply on this thread.`,
  );
  const combined = parts.join('\n\n');
  return combined.length > 15_000 ? `${combined.slice(0, 14_950)}\n\n... [truncated]` : combined;
}

function deterministicConflictHunkId(
  proposalId: string,
  filePath: string,
  index: number,
  baseText: string,
): string {
  const hash = createHash('sha256')
    .update(`${proposalId}\0${filePath}\0${index}\0${baseText}`)
    .digest('hex')
    .slice(0, 16);
  return `hnk_${hash}`;
}

function detectNovelClaimFlags(baseFiles: Record<string, string>, proposedFiles: Record<string, string>): string[] {
  const flags: string[] = [];
  const claimRe = /\b(?:\d+(?:\.\d+)?%|\d+(?:\.\d+)?x\s+(?:faster|better|higher|lower)|outperforms|state-of-the-art|sota)\b/i;

  for (const [filePath, proposedText] of Object.entries(proposedFiles)) {
    if (!filePath.toLowerCase().endsWith('.tex')) continue;
    const baseLines = new Set((baseFiles[filePath] ?? '').split('\n').map((l) => l.trim()));
    const lines = proposedText.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line || line.startsWith('%') || baseLines.has(line)) continue;
      if (claimRe.test(line) && !/\\(?:[a-zA-Z]*cite|ref|eqref|autoref|cref)\b/.test(line)) {
        flags.push(`${filePath}:${i + 1}: Uncited quantitative/novel claim`);
        if (flags.length >= 5) return flags;
      }
    }
  }
  return flags;
}

/**
 * Compute InkSync Warn-Verify-Audit badges (`checkLatexSyntax` + `checkRefIntegrity` + novel claims + compile report).
 */
export function computeVerificationBadges(
  baseFiles: Record<string, string>,
  proposedFiles: Record<string, string>,
  latestProposalCompileStatus?: 'success' | 'warnings' | 'failed' | null,
): VerificationBadges {
  let syntaxBad = false;
  for (const [filePath, content] of Object.entries(proposedFiles)) {
    if (filePath.toLowerCase().endsWith('.tex')) {
      const check = checkLatexSyntax(content);
      if (!check.valid) {
        syntaxBad = true;
        break;
      }
    }
  }

  const refCheck = checkRefIntegrity(proposedFiles);
  const novelClaims = detectNovelClaimFlags(baseFiles, proposedFiles);

  let compile_status: VerificationBadges['compile_status'] = 'unchecked';
  if (latestProposalCompileStatus === 'success') compile_status = 'pass';
  else if (latestProposalCompileStatus === 'warnings') compile_status = 'warn';
  else if (latestProposalCompileStatus === 'failed') compile_status = 'fail';
  else if (syntaxBad) compile_status = 'fail';

  return {
    compile_status,
    ref_integrity: refCheck.ref_integrity,
    novel_claim_flags: novelClaims,
    ...(refCheck.missingCites.length > 0 ? { missing_cites: refCheck.missingCites } : {}),
    ...(refCheck.missingRefs.length > 0 ? { missing_refs: refCheck.missingRefs } : {}),
  };
}

interface LineEditSpan {
  baseStart: number;
  baseEnd: number;
  propStart: number;
  propEnd: number;
}

/**
 * Compute minimal line-level edit spans using Myers O(ND) shortest edit script
 * (with common prefix/suffix trimming and bounded fallback for huge diffs).
 */
function computeMinimalLineSpans(
  baseLines: readonly string[],
  propLines: readonly string[],
  maxD = 2500,
): LineEditSpan[] {
  const n = baseLines.length;
  const m = propLines.length;

  let prefix = 0;
  const minLen = Math.min(n, m);
  while (prefix < minLen && baseLines[prefix] === propLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    baseLines[n - 1 - suffix] === propLines[m - 1 - suffix]
  ) {
    suffix += 1;
  }

  const a = baseLines.slice(prefix, n - suffix);
  const b = propLines.slice(prefix, m - suffix);
  const aLen = a.length;
  const bLen = b.length;

  if (aLen === 0 && bLen === 0) return [];
  if (aLen === 0 || bLen === 0) {
    return [
      {
        baseStart: prefix,
        baseEnd: prefix + aLen,
        propStart: prefix,
        propEnd: prefix + bLen,
      },
    ];
  }

  // Myers O(ND) over middle slice [prefix .. len - suffix) storing only compact [-d..d] slices
  const limit = Math.min(aLen + bLen, maxD);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      const kIdx = k + offset;
      let x =
        k === -d || (k !== d && v[kIdx - 1] < v[kIdx + 1]) ? v[kIdx + 1] : v[kIdx - 1] + 1;
      let y = x - k;
      while (x < aLen && y < bLen && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[kIdx] = x;
      if (x >= aLen && y >= bLen) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  if (foundD === -1) {
    return [
      {
        baseStart: prefix,
        baseEnd: prefix + aLen,
        propStart: prefix,
        propEnd: prefix + bLen,
      },
    ];
  }

  // Backtrack matched (aIdx, bIdx) pairs using compact [-d..d] trace slices
  const matches: Array<[number, number]> = [];
  let x = aLen;
  let y = bLen;
  for (let d = foundD; d > 0; d--) {
    const vd = trace[d];
    const k = x - y;
    const kIdx = k + d;
    const prevK = k === -d || (k !== d && vd[kIdx - 1] < vd[kIdx + 1]) ? k + 1 : k - 1;
    const prevX = vd[prevK + d];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      matches.push([x - 1, y - 1]);
      x -= 1;
      y -= 1;
    }
    if (x === prevX) y -= 1;
    else x -= 1;
  }
  while (x > 0 && y > 0) {
    matches.push([x - 1, y - 1]);
    x -= 1;
    y -= 1;
  }
  matches.reverse();

  // Convert gaps between matched lines into minimal contiguous edit spans
  const spans: LineEditSpan[] = [];
  let aCur = 0;
  let bCur = 0;
  for (const [ax, by] of matches) {
    if (aCur < ax || bCur < by) {
      spans.push({
        baseStart: prefix + aCur,
        baseEnd: prefix + ax,
        propStart: prefix + bCur,
        propEnd: prefix + by,
      });
    }
    aCur = ax + 1;
    bCur = by + 1;
  }
  if (aCur < aLen || bCur < bLen) {
    spans.push({
      baseStart: prefix + aCur,
      baseEnd: prefix + aLen,
      propStart: prefix + bCur,
      propEnd: prefix + bLen,
    });
  }

  return spans;
}

/**
 * Compute minimal LCS/Myers line-level diff hunks between `baseText` and `proposedText`
 * for a single file (normalizing CRLF -> LF so line-ending differences produce 0 hunks).
 */
export function computeSimpleFileHunks(
  proposalId: string,
  fileId: string,
  filePath: string,
  baseText: string,
  proposedText: string,
): ProposalHunk[] {
  const normBase = baseText.replace(/\r\n/g, '\n');
  const normProp = proposedText.replace(/\r\n/g, '\n');
  if (normBase === normProp) return [];

  const baseLines = normBase.split('\n');
  const propLines = normProp.split('\n');
  const spans = computeMinimalLineSpans(baseLines, propLines);
  if (spans.length === 0) return [];

  const syntax = filePath.toLowerCase().endsWith('.tex') ? checkLatexSyntax(normProp) : null;
  const unitKind: ProposalHunk['unit_kind'] = filePath.toLowerCase().endsWith('.bib')
    ? 'bib_entry'
    : 'sentence';

  return spans.map((span) => {
    const startLine = Math.max(1, span.baseStart + 1);
    const endLine = span.baseEnd > span.baseStart ? span.baseEnd : startLine;
    return {
      id: createPrefixedId('hnk'),
      proposal_id: proposalId,
      file_id: fileId,
      file_path: filePath,
      section_path: null,
      unit_kind: unitKind,
      base_start_relpos: null,
      base_end_relpos: null,
      start_line: startLine,
      end_line: endLine,
      base_text: baseLines.slice(span.baseStart, span.baseEnd).join('\n'),
      proposed_text: propLines.slice(span.propStart, span.propEnd).join('\n'),
      canonical_text_at_eval: null,
      status: 'clean',
      syntax_risk: syntax?.syntax_risk ?? 'none',
    };
  });
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function lineNumberAtOffset(text: string, offset: number): number {
  const clamped = Math.max(0, Math.min(text.length, offset));
  let line = 1;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function resolveHunkActionText(
  hunk: ConflictHunk,
  action: HunkResolutionAction | FlexibleHunkResolutionAction | undefined,
  isBib: boolean,
): string {
  if (!action) {
    throw new AppError(
      409,
      'unresolved_conflict_hunks',
      `Conflict hunk ${hunk.id} in ${hunk.file_path} has no resolution specified`,
      { unresolved_hunk_id: hunk.id, file_path: hunk.file_path },
    );
  }
  if (action.kind === 'accept_canonical' || action.kind === 'keep_canonical') {
    return hunk.ours_text;
  }
  if (action.kind === 'accept_incoming') {
    return hunk.theirs_text;
  }
  if (action.kind === 'accept_both') {
    const sep = action.separator ?? (isBib ? '\n\n' : '');
    return action.order === 'incoming_first'
      ? `${hunk.theirs_text}${sep}${hunk.ours_text}`
      : `${hunk.ours_text}${sep}${hunk.theirs_text}`;
  }
  if (action.kind === 'manual_edit') {
    const text =
      action.resolved_text ?? ('resolvedText' in action ? action.resolvedText : undefined);
    if (typeof text !== 'string') {
      throw new AppError(400, 'invalid_resolution', 'manual_edit requires resolved_text');
    }
    return text;
  }
  throw new AppError(400, 'invalid_resolution', `Unsupported resolution kind: ${action.kind}`);
}

/**
 * Segment-based resolution assembly using `assembleResolvedMerge` from `@colatex/latex-merge`.
 * Eliminates `indexOf` string search corruption on duplicate substrings and pure deletions.
 */
export function applyResolutionsToMergedText(
  baseText: string,
  oursText: string,
  theirsText: string,
  conflicts: ConflictHunk[],
  resolutions: Record<string, HunkResolutionAction | FlexibleHunkResolutionAction>,
  filePath?: string,
): string {
  const isBib =
    conflicts[0]?.unit_kind === 'bib_entry' || Boolean(filePath?.toLowerCase().endsWith('.bib'));
  const initialMerge = isBib
    ? threeWayBibMerge(baseText, oursText, theirsText, { filePath })
    : threeWayTextMerge(baseText, oursText, theirsText, { filePath });

  const hasSegmentConflicts = initialMerge.segments.some((s) => s.kind === 'conflict');
  if (!hasSegmentConflicts && conflicts.length === 1) {
    // Synthetic structural escalation conflict (e.g., post-merge syntax or ref regression)
    return resolveHunkActionText(conflicts[0], resolutions[conflicts[0].id], isBib);
  }

  return assembleResolvedMerge(initialMerge.segments, conflicts, (hunk) =>
    resolveHunkActionText(hunk, resolutions[hunk.id], isBib),
  );
}

export function autoCloseProposalDiscussions(params: {
  sqlite: SqliteStore;
  eventBus: RealtimeEventBus;
  projectId: string;
  proposal: {
    id: string;
    linked_discussion_id?: string | null;
    visibility?: ProposalInternal['visibility'];
    owner_user_id?: string;
    author_principal_id?: string;
  };
  actorPrincipalId: string;
  reason: 'proposal_merged' | 'proposal_rejected';
  now?: string;
}): string[] {
  const { sqlite, eventBus, projectId, proposal, actorPrincipalId, reason } = params;
  const now = params.now ?? new Date().toISOString();
  const threads = sqlite.listDiscussionThreads(projectId);
  const closedIds: string[] = [];

  for (const thread of threads) {
    if (thread.scope_type !== 'proposal') continue;
    if (thread.stage === 'closed' && thread.status !== 'open') continue;
    const isLinked =
      thread.id === proposal.linked_discussion_id || thread.scope_ref === proposal.id;
    if (!isLinked) continue;

    if (thread.stage === 'blind_propose') {
      sqlite.revealBlindMessages(thread.id);
    }

    sqlite.updateDiscussionThread(projectId, thread.id, {
      status: 'resolved',
      stage: 'closed',
      updated_at: now,
    });
    eventBus.cancelThreadWakeups(thread.id);
    const visibleTo: string[] | undefined =
      proposal.visibility === 'owner_staged' &&
      proposal.owner_user_id &&
      proposal.author_principal_id
        ? Array.from(new Set([proposal.owner_user_id, proposal.author_principal_id]))
        : undefined;
    eventBus.publish({
      projectId,
      type: 'discussion.stage_changed',
      actorPrincipalId,
      payload: {
        thread_id: thread.id,
        stage: 'closed',
        status: 'resolved',
        reason,
        proposal_id: proposal.id,
        ...(visibleTo ? { visible_to_principal_ids: visibleTo } : {}),
      },
    });
    closedIds.push(thread.id);
  }

  return closedIds;
}

function extractBoundedLineWindow(
  text: string,
  startLine: number | null | undefined,
  endLine: number | null | undefined,
  maxChars = 600,
): string {
  if (text.length <= maxChars) return text;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const s = Math.max(0, (startLine ?? 1) - 4);
  const e = Math.min(lines.length, (endLine ?? startLine ?? 1) + 3);
  const snippet = lines.slice(s, e).join('\n');
  if (snippet.length <= maxChars) return snippet;
  return `${snippet.slice(0, maxChars)}…`;
}

const MAX_EVAL_SUMMARY_CACHE_ENTRIES = 500;

export class MergeEngine {
  private readonly sqlite: SqliteStore;
  private readonly git: BareGitStore;
  private readonly crdt: CrdtManager;
  private readonly eventBus: RealtimeEventBus;
  private readonly middleware: MiddlewarePipeline;
  private onProposalClosed?: (projectId: string, proposalId: string) => Promise<void> | void;
  /** Per-project merge serialization mutex (prevents interleaved CRDT+Git merges). */
  private readonly projectMergeLocks = new Map<string, Promise<unknown>>();
  /** LRU-bounded last evaluated warnings/overlaps cache keyed by proposalId. */
  private readonly lastEvalSummaryByProposal = new Map<
    string,
    {
      projectId: string;
      warnings: MergeWarning[];
      trackChangeOverlaps: TrackChangeOverlap[];
      noOpMerge: boolean;
      conflictsCount: number;
    }
  >();
  /**
   * LRU-bounded, byte-capped memoization cache for pure `evaluateProposal` outputs (strictly
   * storing ONLY `touchedTextPaths` and strictly EXCLUDING caller-filtered `clashGroups` and
   * `competingOpenProposals`).
   */
  private readonly evalMemoCache = new Map<string, MemoizedPureEval>();
  private evalMemoCacheBytes = 0;

  constructor(deps: {
    sqlite: SqliteStore;
    git: BareGitStore;
    crdt: CrdtManager;
    eventBus: RealtimeEventBus;
    middleware: MiddlewarePipeline;
  }) {
    this.sqlite = deps.sqlite;
    this.git = deps.git;
    this.crdt = deps.crdt;
    this.eventBus = deps.eventBus;
    this.middleware = deps.middleware;
  }

  setProposalCleanupHandler(
    handler: (projectId: string, proposalId: string) => Promise<void> | void,
  ): void {
    this.onProposalClosed = handler;
  }

  private setLastEvaluationSummary(
    proposalId: string,
    summary: {
      projectId: string;
      warnings: MergeWarning[];
      trackChangeOverlaps: TrackChangeOverlap[];
      noOpMerge: boolean;
      conflictsCount: number;
    },
  ): void {
    this.lastEvalSummaryByProposal.delete(proposalId);
    this.lastEvalSummaryByProposal.set(proposalId, summary);
    while (this.lastEvalSummaryByProposal.size > MAX_EVAL_SUMMARY_CACHE_ENTRIES) {
      const oldestKey = this.lastEvalSummaryByProposal.keys().next().value;
      if (oldestKey === undefined) break;
      this.lastEvalSummaryByProposal.delete(oldestKey);
    }
  }

  private deleteEvalMemoEntry(key: string): void {
    const existing = this.evalMemoCache.get(key);
    if (!existing) return;
    this.evalMemoCache.delete(key);
    this.evalMemoCacheBytes = Math.max(0, this.evalMemoCacheBytes - existing.bytes);
  }

  evictEvaluationSummary(proposalId: string): void {
    this.lastEvalSummaryByProposal.delete(proposalId);
    const token = `:${proposalId}:`;
    for (const key of Array.from(this.evalMemoCache.keys())) {
      if (key.includes(token)) {
        this.deleteEvalMemoEntry(key);
      }
    }
  }

  clearProjectCaches(projectId: string): void {
    const prefix = `${projectId}:`;
    for (const key of Array.from(this.evalMemoCache.keys())) {
      if (key.startsWith(prefix)) {
        this.deleteEvalMemoEntry(key);
      }
    }
    for (const [proposalId, summary] of Array.from(this.lastEvalSummaryByProposal.entries())) {
      if (summary.projectId === projectId) {
        this.lastEvalSummaryByProposal.delete(proposalId);
      }
    }
  }

  getEvalMemoCacheStats(): { entries: number; bytes: number } {
    return { entries: this.evalMemoCache.size, bytes: this.evalMemoCacheBytes };
  }

  private computeLiveStateVectorHash(liveHeadVector: Record<string, string>): string {
    const entries = Object.entries(liveHeadVector).sort(([a], [b]) => a.localeCompare(b));
    return createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 16);
  }

  private computeTrackChangesHash(projectId: string): string {
    const changes = this.crdt.listTrackChanges(projectId);
    if (changes.length === 0) return 'none';
    const summary = changes.map(
      (c) =>
        `${c.id}:${c.file_id}:${c.from}:${c.to}:${c.updated_at}:${c.stale_after_merge?.proposalId ?? ''}`,
    );
    return createHash('sha256').update(summary.join('|')).digest('hex').slice(0, 16);
  }

  private getMemoizedPureEval(key: string): MemoizedPureEval | undefined {
    const entry = this.evalMemoCache.get(key);
    if (!entry) return undefined;
    // Refresh LRU order
    this.evalMemoCache.delete(key);
    this.evalMemoCache.set(key, entry);
    return entry;
  }

  private setMemoizedPureEval(key: string, value: MemoizedPureEval): void {
    this.deleteEvalMemoEntry(key);
    if (value.bytes > MAX_SINGLE_EVAL_MEMO_BYTES) return;
    while (
      this.evalMemoCache.size >= MAX_EVAL_MEMO_CACHE_ENTRIES ||
      this.evalMemoCacheBytes + value.bytes > MAX_EVAL_MEMO_CACHE_BYTES
    ) {
      const oldest = this.evalMemoCache.keys().next().value;
      if (oldest === undefined) break;
      this.deleteEvalMemoEntry(oldest);
    }
    this.evalMemoCache.set(key, value);
    this.evalMemoCacheBytes += value.bytes;
  }

  getLastEvaluationSummary(proposalId: string): {
    warnings: MergeWarning[];
    trackChangeOverlaps: TrackChangeOverlap[];
    noOpMerge: boolean;
  } | null {
    const entry = this.lastEvalSummaryByProposal.get(proposalId);
    if (!entry) return null;
    // Refresh LRU order on read
    this.lastEvalSummaryByProposal.delete(proposalId);
    this.lastEvalSummaryByProposal.set(proposalId, entry);
    return {
      warnings: entry.warnings,
      trackChangeOverlaps: entry.trackChangeOverlaps,
      noOpMerge: entry.noOpMerge,
    };
  }

  private async withProjectLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.projectMergeLocks.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.projectMergeLocks.set(projectId, chained);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.projectMergeLocks.get(projectId) === chained) {
        this.projectMergeLocks.delete(projectId);
      }
    }
  }

  /**
   * Pairwise interval index detecting overlapping open proposals (`ClashGroup[]`)
   * using live-mapped coordinates from `Y.RelativePosition` anchors when available.
   * Respects `owner_staged` proposal visibility for `viewerPrincipalId`.
   */
  computeClashGroups(projectId: string, viewerPrincipalId?: string | null): ClashGroup[] {
    const openProposals = this.sqlite
      .listProposals(projectId, { status: 'open' })
      .filter((p) => {
        if (p.visibility === 'team_visible') return true;
        if (!viewerPrincipalId) return false;
        return p.owner_user_id === viewerPrincipalId || p.author_principal_id === viewerPrincipalId;
      });
    const byFile = new Map<
      string,
      Array<{ proposalId: string; fileId: string; filePath: string; start: number; end: number }>
    >();
    const activeByPath = new Map(
      this.sqlite
        .listDocumentFiles(projectId, false)
        .filter((f) => f.kind === 'text')
        .map((f) => [f.path, f]),
    );

    // Collect hunks and batch relative-anchor resolution ONCE per fileId (avoiding N cold Y.Doc hydrations)
    const pendingItems: Array<{
      proposalId: string;
      fileId: string;
      filePath: string;
      start: number;
      end: number;
      activeFileId?: string;
      startRelPos?: string;
      endRelPos?: string;
    }> = [];
    const anchorIndicesByFileId = new Map<string, number[]>();

    for (const p of openProposals) {
      const hunks = p.hunks ?? this.sqlite.listProposalHunks(p.id);
      for (const h of hunks) {
        const start = h.start_line ?? 1;
        const end = h.end_line ?? start;
        const activeFile = activeByPath.get(h.file_path);
        const resolvedFileId = activeFile?.id ?? h.file_id;
        const idx = pendingItems.length;
        const hasAnchor = Boolean(activeFile && h.base_start_relpos && h.base_end_relpos);
        pendingItems.push({
          proposalId: p.id,
          fileId: resolvedFileId,
          filePath: h.file_path,
          start,
          end,
          ...(hasAnchor
            ? {
                activeFileId: activeFile!.id,
                startRelPos: h.base_start_relpos!,
                endRelPos: h.base_end_relpos!,
              }
            : {}),
        });
        if (hasAnchor) {
          let indices = anchorIndicesByFileId.get(activeFile!.id);
          if (!indices) {
            indices = [];
            anchorIndicesByFileId.set(activeFile!.id, indices);
          }
          indices.push(idx);
        }
      }
    }

    for (const [fileId, indices] of anchorIndicesByFileId.entries()) {
      const batch = this.crdt.resolveRelativeAnchorsBatch(
        projectId,
        fileId,
        indices.map((i) => ({
          startRelPos: pendingItems[i].startRelPos!,
          endRelPos: pendingItems[i].endRelPos!,
        })),
      );
      for (let k = 0; k < indices.length; k++) {
        const anchor = batch.resolved[k];
        if (anchor) {
          const item = pendingItems[indices[k]];
          item.start = lineNumberAtOffset(batch.liveText, anchor.startIndex);
          item.end = Math.max(item.start, lineNumberAtOffset(batch.liveText, anchor.endIndex));
        }
      }
    }

    for (const item of pendingItems) {
      const list = byFile.get(item.filePath) ?? [];
      list.push({
        proposalId: item.proposalId,
        fileId: item.fileId,
        filePath: item.filePath,
        start: item.start,
        end: item.end,
      });
      byFile.set(item.filePath, list);
    }

    const groups: ClashGroup[] = [];
    for (const [filePath, spans] of byFile.entries()) {
      spans.sort((a, b) => a.start - b.start || a.end - b.end);
      let i = 0;
      while (i < spans.length) {
        let clusterStart = spans[i].start;
        let clusterEnd = spans[i].end;
        const fileId = spans[i].fileId;
        const proposalIds = new Set<string>([spans[i].proposalId]);
        let hasTrueOverlap = false;

        let j = i + 1;
        while (j < spans.length && spans[j].start <= clusterEnd + 1) {
          if (spans[j].start <= clusterEnd) {
            hasTrueOverlap = true;
          }
          clusterEnd = Math.max(clusterEnd, spans[j].end);
          proposalIds.add(spans[j].proposalId);
          j += 1;
        }

        if (proposalIds.size >= 2) {
          const sortedIds = Array.from(proposalIds).sort();
          const idHash = createHash('sha256')
            .update(`${filePath}:${clusterStart}:${clusterEnd}:${sortedIds.join(',')}`)
            .digest('hex')
            .slice(0, 12);
          groups.push({
            id: `clsh_${idHash}`,
            file_id: fileId,
            file_path: filePath,
            start_line: clusterStart,
            end_line: clusterEnd,
            proposal_ids: sortedIds,
            clash_type: hasTrueOverlap ? 'overlapping' : 'adjacent',
          });
        }
        i = j;
      }
    }

    return groups;
  }

  /**
   * Shared Stage-2 `@colatex/latex-merge` + 6 deterministic structural gates + Track-Change overlap evaluator.
   * Used both before persisting (`conflict_policy: 'reject_on_conflict'`) and during `evaluateProposal`.
   */
  evaluateCandidateFiles(params: {
    projectId: string;
    proposalId: string;
    baseFiles: Record<string, string>;
    liveFiles: Record<string, string>;
    proposedFiles: Record<string, string>;
    touchedPaths: string[];
    fileIdByPath: Map<string, string>;
    baseDiffersFromLiveHead: boolean;
  }): CandidateMergeEvaluation {
    const {
      projectId,
      proposalId,
      baseFiles,
      liveFiles,
      proposedFiles,
      touchedPaths,
      fileIdByPath,
      baseDiffersFromLiveHead,
    } = params;

    const resolvedFiles: Record<string, string> = {};
    const mergedHashes: Record<string, string> = {};
    const conflicts: ConflictHunk[] = [];
    const warnings: MergeWarning[] = [];
    const trackChangeOverlaps: TrackChangeOverlap[] = [];
    let anyTouchedFileDrifted = false;

    const toMergeWarning = (filePath: string, w: LatexMergeWarning): MergeWarning => ({
      kind: w.kind,
      severity: w.severity,
      file_path: filePath,
      start_line: Math.max(1, w.start_line),
      end_line: Math.max(1, w.end_line),
      message: w.message,
      ...(w.details ? { details: w.details } : {}),
    });

    for (const filePath of touchedPaths) {
      const baseText = baseFiles[filePath] ?? '';
      const oursText = liveFiles[filePath] ?? '';
      const theirsText = proposedFiles[filePath] ?? '';
      const fileId = fileIdByPath.get(filePath) ?? null;
      const fileDrifted = baseText !== oursText;
      if (fileDrifted) anyTouchedFileDrifted = true;

      if (!baseDiffersFromLiveHead && !fileDrifted) {
        resolvedFiles[filePath] = theirsText;
        mergedHashes[filePath] = sha256Text(theirsText);
      } else {
        // NEVER skip Stage-2 `@colatex/latex-merge` on drifted proposals: runs balanced atomic
        // environments, sentence/paragraph co-edit detection, move-vs-edit, and large-rewrite checks.
        const mergeRes = filePath.toLowerCase().endsWith('.bib')
          ? threeWayBibMerge(baseText, oursText, theirsText, { filePath, fileId })
          : threeWayTextMerge(baseText, oursText, theirsText, { filePath, fileId });

        resolvedFiles[filePath] = mergeRes.mergedText;
        mergedHashes[filePath] = sha256Text(mergeRes.mergedText);

        for (const w of mergeRes.warnings ?? []) {
          warnings.push(toMergeWarning(filePath, w));
        }

        if (!mergeRes.clean) {
          mergeRes.conflicts.forEach((c, idx) => {
            conflicts.push({
              ...c,
              id: deterministicConflictHunkId(proposalId, filePath, idx, c.base_text),
              file_id: fileId,
              file_path: filePath,
            });
          });
        } else if (fileDrifted && filePath.toLowerCase().endsWith('.tex')) {
          // Gate 1: Post-merge LaTeX syntax check on cleanly auto-merged drifted .tex files
          const oursSyntax = checkLatexSyntax(oursText);
          const mergedSyntax = checkLatexSyntax(mergeRes.mergedText);
          if (
            (oursSyntax.valid && !mergedSyntax.valid) ||
            mergedSyntax.issues.length > oursSyntax.issues.length
          ) {
            const firstIssue = mergedSyntax.issues[0];
            const issueLine = Math.max(1, firstIssue?.line ?? 1);
            warnings.push({
              kind: 'post_merge_syntax_error',
              severity: 'blocking',
              file_path: filePath,
              start_line: issueLine,
              end_line: issueLine,
              message:
                firstIssue?.message ??
                `Auto-merging '${filePath}' introduced a LaTeX syntax error (${mergedSyntax.syntax_risk}).`,
              details: {
                syntax_risk: mergedSyntax.syntax_risk,
                issues_count: mergedSyntax.issues.length,
              },
            });
            conflicts.push({
              id: deterministicConflictHunkId(proposalId, filePath, conflicts.length, `syntax:${baseText.slice(0, 64)}`),
              file_id: fileId,
              file_path: filePath,
              section_path: null,
              unit_kind: 'latex_block',
              start_line: issueLine,
              end_line: Math.max(issueLine, oursText.split('\n').length),
              base_text: baseText,
              ours_text: oursText,
              theirs_text: theirsText,
              syntax_risk: mergedSyntax.syntax_risk,
            });
          }
        }
      }

      // Track-Change overlap detection against live pending human CRDT marks
      const mergedText = resolvedFiles[filePath] ?? theirsText;
      if (fileId && oursText !== mergedText) {
        const pendingChanges = this.crdt.listTrackChanges(projectId, filePath);
        if (pendingChanges.length > 0) {
          const ops = computeMinimalTextOps(oursText, mergedText);
          const editIntervals: Array<{ start: number; end: number }> = [];
          let cursor = 0;
          for (const op of ops) {
            if (op.type === 'retain') {
              cursor += op.count;
            } else if (op.type === 'delete') {
              editIntervals.push({ start: cursor, end: cursor + op.count });
              cursor += op.count;
            } else if (op.type === 'insert') {
              editIntervals.push({ start: cursor, end: cursor });
            }
          }

          for (const tc of pendingChanges) {
            const overlaps = editIntervals.some((iv) => {
              if (iv.start === iv.end && tc.from === tc.to) {
                return iv.start === tc.from;
              }
              return iv.start <= tc.to && tc.from <= iv.end;
            });
            if (overlaps) {
              const summary =
                tc.kind === 'insert'
                  ? `Pending insertion of "${tc.inserted_text.slice(0, 48)}"`
                  : tc.kind === 'delete'
                    ? `Pending deletion of "${tc.deleted_text.slice(0, 48)}"`
                    : `Pending replacement of "${tc.deleted_text.slice(0, 32)}"`;
              trackChangeOverlaps.push({
                change_id: tc.id,
                file_path: filePath,
                kind: tc.kind,
                author_principal_id: tc.author_principal_id || 'unknown',
                from: tc.from,
                to: tc.to,
                summary,
              });
              warnings.push({
                kind: 'track_change_overlap',
                severity: 'warn',
                file_path: filePath,
                start_line: Math.max(1, tc.line),
                end_line: Math.max(1, tc.line),
                message: `Proposal edits overlap pending Track Change (${tc.kind}) at ${filePath}:${tc.line}.`,
                details: { change_id: tc.id, author_principal_id: tc.author_principal_id },
              });
            }
          }
        }
      }
    }

    // Gate 2: Post-merge cross-file reference integrity regression check (only on drifted merges)
    if (anyTouchedFileDrifted) {
      const liveRef = checkRefIntegrity(liveFiles);
      const postMergeProjectFiles: Record<string, string> = {
        ...liveFiles,
        ...resolvedFiles,
      };
      const postRef = checkRefIntegrity(postMergeProjectFiles);

      const liveMissingRefs = new Set(liveRef.missingRefs);
      const liveMissingCites = new Set(liveRef.missingCites);
      const liveDupLabels = new Set(liveRef.duplicateLabels);

      const newMissingRefs = postRef.missingRefs.filter((r) => !liveMissingRefs.has(r));
      const newMissingCites = postRef.missingCites.filter((c) => !liveMissingCites.has(c));
      const newDupLabels = postRef.duplicateLabels.filter((l) => !liveDupLabels.has(l));

      if (newMissingRefs.length > 0 || newMissingCites.length > 0 || newDupLabels.length > 0) {
        const primaryPath =
          touchedPaths.find((p) => p.toLowerCase().endsWith('.tex')) ?? touchedPaths[0] ?? 'main.tex';
        const parts: string[] = [];
        if (newMissingRefs.length > 0) parts.push(`missing \\ref: ${newMissingRefs.join(', ')}`);
        if (newMissingCites.length > 0) parts.push(`missing \\cite: ${newMissingCites.join(', ')}`);
        if (newDupLabels.length > 0) parts.push(`duplicate \\label: ${newDupLabels.join(', ')}`);
        warnings.push({
          kind: 'ref_integrity_regression',
          severity: 'blocking',
          file_path: primaryPath,
          start_line: 1,
          end_line: 1,
          message: `Post-merge reference integrity regression detected (${parts.join('; ')}).`,
          details: {
            new_missing_refs: newMissingRefs,
            new_missing_cites: newMissingCites,
            new_duplicate_labels: newDupLabels,
          },
        });
      }
    }

    const hasBlockingWarning = warnings.some((w) => w.severity === 'blocking');
    const noOpMerge =
      conflicts.length === 0 &&
      !hasBlockingWarning &&
      touchedPaths.length > 0 &&
      touchedPaths.every((p) => (resolvedFiles[p] ?? '') === (liveFiles[p] ?? ''));

    return {
      resolvedFiles,
      mergedHashes,
      conflicts,
      warnings,
      trackChangeOverlaps,
      noOpMerge,
    };
  }

  /**
   * Two-Stage Hybrid Merge Evaluation:
   * - Stage 1: Snapshot CRDT to Git + compute `liveHeadOid` & `liveHeadVector`
   * - Stage 2: Always run `@colatex/latex-merge` + 6 structural gates + Track-Change overlap check on drifted files
   */
  async evaluateProposal(
    projectId: string,
    proposalId: string,
    snapshotActor?: { id: string; handle: string; display_name: string },
    preloadedLive?: PreloadedLiveContext,
  ): Promise<EvaluatedProposalResult> {
    const proposal = this.sqlite.getProposalById(projectId, proposalId);
    if (!proposal) {
      throw new AppError(404, 'proposal_not_found', `Proposal ${proposalId} not found`);
    }

    let liveHeadOid: string;
    let liveHeadVector: Record<string, string>;
    let liveStateVectorHash: string;
    let activeFiles: ReturnType<SqliteStore['listDocumentFiles']>;
    let trackChangesHash: string;

    if (preloadedLive) {
      liveHeadOid = preloadedLive.liveHeadOid;
      liveHeadVector = preloadedLive.liveHeadVector;
      liveStateVectorHash = preloadedLive.liveStateVectorHash;
      activeFiles = preloadedLive.activeFiles;
      trackChangesHash = preloadedLive.trackChangesHash;
    } else {
      // Ensure latest live CRDT text is materialized in Git if there are unsaved changes.
      // Call snapshotToGit FIRST (zero-git clean fast-path!) and only fall back to git.resolveRef when !author.
      const author =
        this.sqlite.getPrincipalById(snapshotActor?.id ?? proposal.owner_user_id) ??
        this.sqlite.getPrincipalById(proposal.author_principal_id);
      let resolvedHeadOid: string | null = null;
      if (author) {
        const snap = await this.crdt.snapshotToGit(projectId, {
          kind: 'auto',
          summary: 'Auto-snapshot before conflict evaluation',
          authorPrincipal: author,
        });
        resolvedHeadOid = snap.git_commit_oid;
      } else {
        resolvedHeadOid = await this.git.resolveRef(projectId, CANONICAL_MAIN_REF);
      }
      if (!resolvedHeadOid) {
        throw new AppError(500, 'missing_main_ref', 'Project has no canonical main commit');
      }
      liveHeadOid = resolvedHeadOid;
      liveHeadVector = this.crdt.getProjectStateVectors(projectId);
      liveStateVectorHash = this.computeLiveStateVectorHash(liveHeadVector);
      activeFiles = this.sqlite.listDocumentFiles(projectId, false);
      trackChangesHash = this.computeTrackChangesHash(projectId);
    }

    const memoKey = `${projectId}:${proposalId}:r${proposal.revision_number}:${proposal.head_commit_oid}:${proposal.base_commit_oid}:${liveHeadOid}:${liveStateVectorHash}:${trackChangesHash}`;
    let pureEval = this.getMemoizedPureEval(memoKey);

    if (!pureEval) {
      const fileIdByPath = new Map(activeFiles.map((f) => [f.path, f.id]));
      const binaryAssetPaths = new Set([
        ...activeFiles.filter((f) => f.kind === 'binary').map((f) => f.path),
        ...(proposal.proposed_assets ?? []).map((a) => a.path),
      ]);

      const touchedTextPaths = proposal.files_touched.filter((p) => !binaryAssetPaths.has(p));
      const [rawBaseFiles, rawLiveFiles, rawProposedFiles] = await Promise.all([
        this.git.readAllTextFilesAtCommit(projectId, proposal.base_commit_oid),
        preloadedLive
          ? Promise.resolve(preloadedLive.rawLiveFiles)
          : this.git.readAllTextFilesAtCommit(projectId, liveHeadOid),
        this.git.readAllTextFilesAtCommit(projectId, proposal.head_commit_oid),
      ]);

      const filterText = (map: Record<string, string>): Record<string, string> => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(map)) {
          if (!binaryAssetPaths.has(k)) out[k] = v;
        }
        return out;
      };
      const baseFiles = filterText(rawBaseFiles);
      const liveFiles = filterText(rawLiveFiles);
      const proposedFiles = filterText(rawProposedFiles);

      const cand = this.evaluateCandidateFiles({
        projectId,
        proposalId,
        baseFiles,
        liveFiles,
        proposedFiles,
        touchedPaths: touchedTextPaths,
        fileIdByPath,
        baseDiffersFromLiveHead: proposal.base_commit_oid !== liveHeadOid,
      });

      const hasBlockingWarning = cand.warnings.some((w) => w.severity === 'blocking');
      let mergeability: MergeabilityStatus;
      if (cand.conflicts.length > 0 || hasBlockingWarning) {
        mergeability = 'conflicted';
      } else if (proposal.base_commit_oid === liveHeadOid) {
        mergeability = 'clean';
      } else {
        mergeability = 'auto_rebased';
      }

      const noOpMerge =
        cand.conflicts.length === 0 &&
        !hasBlockingWarning &&
        cand.noOpMerge &&
        (proposal.proposed_assets?.length ?? 0) === 0;

      // Retain ONLY touchedTextPaths inside pureEval so evalMemoCache never duplicates full-project maps
      const touchedBaseFiles = pickFileMap(baseFiles, touchedTextPaths);
      const touchedLiveFiles = pickFileMap(liveFiles, touchedTextPaths);
      const touchedProposedFiles = pickFileMap(proposedFiles, touchedTextPaths);
      const entryBytes =
        estimateFileMapBytes(touchedBaseFiles) +
        estimateFileMapBytes(touchedLiveFiles) +
        estimateFileMapBytes(touchedProposedFiles) +
        estimateFileMapBytes(cand.resolvedFiles);

      pureEval = {
        mergeability,
        conflicts: cand.conflicts,
        resolvedFiles: cand.resolvedFiles,
        mergedHashes: cand.mergedHashes,
        warnings: cand.warnings,
        trackChangeOverlaps: cand.trackChangeOverlaps,
        noOpMerge,
        baseFiles: touchedBaseFiles,
        liveFiles: touchedLiveFiles,
        proposedFiles: touchedProposedFiles,
        bytes: entryBytes,
      };
      this.setMemoizedPureEval(memoKey, pureEval);
    }

    // Persist evaluated mergeability & updated hunk statuses (`clean` | `auto_rebased` | `conflicted`)
    if (
      (proposal.status === 'open' || proposal.status === 'draft') &&
      (proposal.evaluated_against_head_oid !== liveHeadOid ||
        proposal.mergeability !== pureEval.mergeability)
    ) {
      this.sqlite.updateProposal(projectId, proposalId, {
        mergeability: pureEval.mergeability,
        evaluated_against_head_oid: liveHeadOid,
      });

      const existingHunks = this.sqlite.listProposalHunks(proposalId);
      if (existingHunks.length > 0) {
        const conflictedPaths = new Set(pureEval.conflicts.map((c) => c.file_path));
        const updatedHunks = existingHunks.map((h) => {
          const baseText = pureEval!.baseFiles[h.file_path] ?? '';
          const liveText = pureEval!.liveFiles[h.file_path] ?? '';
          const status: ProposalHunk['status'] = conflictedPaths.has(h.file_path)
            ? 'conflicted'
            : baseText !== liveText
              ? 'auto_rebased'
              : 'clean';
          return {
            ...h,
            status,
            canonical_text_at_eval: extractBoundedLineWindow(liveText, h.start_line, h.end_line),
          };
        });
        this.sqlite.replaceProposalHunks(proposalId, updatedHunks);
      }
    }

    this.setLastEvaluationSummary(proposalId, {
      projectId,
      warnings: pureEval.warnings,
      trackChangeOverlaps: pureEval.trackChangeOverlaps,
      noOpMerge: pureEval.noOpMerge,
      conflictsCount: pureEval.conflicts.length,
    });

    // ALWAYS compute clashGroups fresh per caller (never cached across principals!)
    const clashGroups = this.computeClashGroups(projectId, snapshotActor?.id ?? null);
    const competingSet = new Set<string>();
    for (const g of clashGroups) {
      if (g.proposal_ids.includes(proposalId)) {
        for (const pid of g.proposal_ids) {
          if (pid !== proposalId) competingSet.add(pid);
        }
      }
    }

    return {
      proposalId,
      mergeability: pureEval.mergeability,
      liveHeadOid,
      liveHeadVector,
      conflicts: pureEval.conflicts,
      resolvedFiles: pureEval.resolvedFiles,
      mergedHashes: pureEval.mergedHashes,
      warnings: pureEval.warnings,
      trackChangeOverlaps: pureEval.trackChangeOverlaps,
      noOpMerge: pureEval.noOpMerge,
      clashGroups,
      competingOpenProposals: Array.from(competingSet),
      baseFiles: pureEval.baseFiles,
      liveFiles: pureEval.liveFiles,
      proposedFiles: pureEval.proposedFiles,
    };
  }

  /**
   * Re-evaluate open proposals in `projectId` (e.g., after an auto-snapshot or merge) and
   * emit `proposal.updated` over `eventBus` whenever mergeability, conflicts, warnings, or
   * evaluated head OID changes. Serialized inside `withProjectLock` to prevent snapshot/merge races.
   */
  async reEvaluateOpenProposalsForProject(
    projectId: string,
    actorPrincipalId: string,
    options?: { skipProposalId?: string; forceBroadcast?: boolean },
  ): Promise<void> {
    await this.withProjectLock(projectId, () =>
      this.reEvaluateOpenProposalsUnlocked(projectId, actorPrincipalId, options),
    );
  }

  private async reEvaluateOpenProposalsUnlocked(
    projectId: string,
    actorPrincipalId: string,
    options?: { skipProposalId?: string; forceBroadcast?: boolean },
  ): Promise<void> {
    const openProposals = this.sqlite
      .listProposals(projectId, { status: 'open' })
      .filter((p) => !(options?.skipProposalId && p.id === options.skipProposalId));
    if (openProposals.length === 0) return;

    const actor = this.sqlite.getPrincipalById(actorPrincipalId) ?? undefined;
    // Hoist snapshotToGit + liveFiles + state vectors + trackChangesHash ONCE outside the proposal loop.
    // Call snapshotToGit first (zero-git clean fast-path) and only fall back to git.resolveRef when !snapAuthor.
    let liveHeadOid: string | null = null;
    const snapAuthor =
      actor ??
      this.sqlite.getPrincipalById(openProposals[0].owner_user_id) ??
      this.sqlite.getPrincipalById(openProposals[0].author_principal_id);
    if (snapAuthor) {
      const snap = await this.crdt.snapshotToGit(projectId, {
        kind: 'auto',
        summary: 'Auto-snapshot before conflict re-evaluation',
        authorPrincipal: snapAuthor,
      });
      liveHeadOid = snap.git_commit_oid;
    } else {
      liveHeadOid = await this.git.resolveRef(projectId, CANONICAL_MAIN_REF);
    }

    let preloadedLive: PreloadedLiveContext | undefined;
    if (liveHeadOid) {
      const liveHeadVector = this.crdt.getProjectStateVectors(projectId);
      const rawLiveFiles = await this.git.readAllTextFilesAtCommit(projectId, liveHeadOid);
      preloadedLive = {
        liveHeadOid,
        liveHeadVector,
        liveStateVectorHash: this.computeLiveStateVectorHash(liveHeadVector),
        rawLiveFiles,
        activeFiles: this.sqlite.listDocumentFiles(projectId, false),
        trackChangesHash: this.computeTrackChangesHash(projectId),
      };
    }

    for (const other of openProposals) {
      const prevMergeability = other.mergeability;
      const prevHeadOid = other.evaluated_against_head_oid;
      const prevSummary = this.lastEvalSummaryByProposal.get(other.id);
      const prevConflictsCount =
        prevSummary?.conflictsCount ??
        (other.hunks ?? []).filter((h) => h.status === 'conflicted').length;
      const prevWarningsCount = prevSummary?.warnings.length ?? 0;
      try {
        const evalRes = await this.evaluateProposal(
          projectId,
          other.id,
          actor ? { id: actor.id, handle: actor.handle, display_name: actor.display_name } : undefined,
          preloadedLive,
        );
        const changed =
          evalRes.mergeability !== prevMergeability ||
          evalRes.conflicts.length !== prevConflictsCount ||
          evalRes.warnings.length !== prevWarningsCount ||
          evalRes.liveHeadOid !== prevHeadOid;
        if (options?.forceBroadcast || changed) {
          const stagedVisibleTo =
            other.visibility === 'owner_staged'
              ? Array.from(new Set([other.owner_user_id, other.author_principal_id]))
              : undefined;
          this.eventBus.publish({
            projectId,
            type: 'proposal.updated',
            actorPrincipalId,
            payload: {
              proposal_id: other.id,
              title: other.title,
              revision_number: other.revision_number,
              status: other.status,
              mergeability: evalRes.mergeability,
              conflicts_count: evalRes.conflicts.length,
              warnings_count: evalRes.warnings.length,
              evaluated_against_head_oid: evalRes.liveHeadOid,
              ...(stagedVisibleTo ? { visible_to_principal_ids: stagedVisibleTo } : {}),
            },
          });
        }
      } catch {
        // Best-effort re-evaluation
      }
    }
  }

  /**
   * Accept / Resolve a Proposal (Human-Only Gate).
   * Supports all 5 resolution actions, optimistic head check, minimal-delta CRDT injection,
   * and 2-parent Git merge commit with dual attribution trailers.
   */
  async resolveAndMergeProposal(
    ctx: AuthContext,
    projectId: string,
    proposalId: string,
    input: MergeProposalInput,
  ): Promise<MergeProposalResult> {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      isWrite: true,
      action: 'proposal.merge',
      targetType: 'proposal',
      targetId: proposalId,
    });

    return this.withProjectLock(projectId, async () => {
      const proposal = this.sqlite.getProposalById(projectId, proposalId);
      if (!proposal) {
        throw new AppError(404, 'proposal_not_found', `Proposal ${proposalId} not found`);
      }
      if (
        proposal.visibility === 'owner_staged' &&
        ctx.principal.id !== proposal.owner_user_id &&
        ctx.principal.id !== proposal.author_principal_id
      ) {
        throw new AppError(404, 'proposal_not_found', `Proposal ${proposalId} not found`);
      }
      if (proposal.status !== 'open' && proposal.status !== 'draft') {
        throw new AppError(
          409,
          'proposal_not_mergeable',
          `Proposal ${proposalId} is '${proposal.status}' and cannot be merged`,
        );
      }

      const resolutions = input.hunk_resolutions ?? {};

      // Check if any resolution requests agent synthesis (`delegate_agent_synthesis` / `request_synthesis`)
      const synthesisEntry = Object.entries(resolutions).find(
        ([, act]) => act.kind === 'delegate_agent_synthesis' || act.kind === 'request_synthesis',
      );
      if (synthesisEntry) {
        const [, act] = synthesisEntry;
        const targetAgentId =
          ('target_agent_id' in act ? act.target_agent_id : undefined) ??
          ('targetAgentId' in act ? act.targetAgentId : undefined) ??
          proposal.author_principal_id;
        const instruction = 'instruction' in act ? act.instruction : undefined;

        const targetAgent = this.sqlite.getPrincipalById(targetAgentId);
        if (
          !targetAgent ||
          targetAgent.kind !== 'agent' ||
          targetAgent.status === 'revoked' ||
          targetAgent.scope?.project_id !== projectId
        ) {
          throw new AppError(
            404,
            'target_agent_not_found',
            `Target synthesis agent '${targetAgentId}' was not found or is not active in project ${projectId}.`,
          );
        }
        const stagedVisibleTo =
          proposal.visibility === 'owner_staged'
            ? Array.from(new Set([proposal.owner_user_id, proposal.author_principal_id]))
            : undefined;
        if (stagedVisibleTo && !stagedVisibleTo.includes(targetAgent.id)) {
          throw new AppError(
            403,
            'private_proposal_synthesis_forbidden',
            `Target synthesis agent '${targetAgent.handle}' is not authorized to access owner_staged proposal ${proposalId}.`,
          );
        }
        const evaluation = await this.evaluateProposal(projectId, proposalId, ctx.principal);
        const now = new Date().toISOString();
        const mentionHandle = targetAgent.handle;
        const mentionNormalized = mentionHandle.toLowerCase();
        const filteredCompetingIds = evaluation.competingOpenProposals.filter((cid) => {
          const cp = this.sqlite.getProposalById(projectId, cid);
          if (!cp) return false;
          if (cp.visibility === 'team_visible') return true;
          if (proposal.visibility === 'team_visible') return false;
          const visibleToHuman =
            cp.owner_user_id === ctx.principal.id || cp.author_principal_id === ctx.principal.id;
          const visibleToAgent =
            cp.owner_user_id === targetAgent.id || cp.author_principal_id === targetAgent.id;
          return visibleToHuman && visibleToAgent;
        });
        const competingProposalIds = Array.from(new Set([proposalId, ...filteredCompetingIds]));

        // Reuse an existing open linked proposal discussion, or create a dedicated synthesis thread.
        // For owner_staged proposals, NEVER reuse a thread whose visibility scope is wider than
        // `stagedVisibleTo` (only threads strictly scoped to `scope_type === 'proposal' && scope_ref === proposalId`).
        let thread: DiscussionThreadInternal | null = null;
        if (proposal.linked_discussion_id) {
          const linked = this.sqlite.getDiscussionThreadById(
            projectId,
            proposal.linked_discussion_id,
          );
          const scopeSafeForStaged =
            !stagedVisibleTo ||
            (linked?.scope_type === 'proposal' && linked?.scope_ref === proposalId);
          if (linked && linked.status === 'open' && linked.stage !== 'closed' && scopeSafeForStaged) {
            thread = linked;
          }
        }
        if (!thread) {
          thread =
            this.sqlite
              .listDiscussionThreads(projectId)
              .find(
                (t) =>
                  t.scope_type === 'proposal' &&
                  t.scope_ref === proposalId &&
                  t.status === 'open' &&
                  t.stage !== 'closed',
              ) ?? null;
        }

        let threadId: string;
        if (!thread) {
          const project = this.sqlite.getProjectById(projectId);
          threadId = createPrefixedId('dsc');
          const newThread: DiscussionThreadInternal = {
            id: threadId,
            project_id: projectId,
            scope_type: 'proposal',
            scope_ref: proposalId,
            title: `Synthesis Request: ${proposal.title}`.slice(0, 200),
            topics: ['synthesis', 'clash-resolution'],
            status: 'open',
            stage: 'synthesize',
            blind_round_deadline: null,
            invited_handles: targetAgent?.handle ? [targetAgent.handle.toLowerCase()] : [],
            synthesis_card: null,
            promoted_from_comment_thread_id: null,
            max_agent_turns_without_human: project?.policy.max_agent_turns_without_human ?? 6,
            max_turns_per_agent_per_round: project?.policy.max_turns_per_agent_per_round ?? 2,
            agent_turns_since_human: 0,
            impasse_detected: false,
            linked_proposal_ids: competingProposalIds,
            created_by_principal_id: ctx.principal.id,
            created_at: now,
            updated_at: now,
          };
          this.sqlite.insertDiscussionThread(newThread);
          this.sqlite.setProposalLinkedDiscussionId(projectId, proposalId, threadId);

          this.eventBus.publish({
            projectId,
            type: 'discussion.created',
            actorPrincipalId: ctx.principal.id,
            payload: {
              thread_id: threadId,
              title: newThread.title,
              stage: newThread.stage,
              scope_type: newThread.scope_type,
              scope_ref: newThread.scope_ref,
              ...(stagedVisibleTo ? { visible_to_principal_ids: stagedVisibleTo } : {}),
            },
          });
          this.eventBus.publish({
            projectId,
            type: 'proposal.updated',
            actorPrincipalId: ctx.principal.id,
            payload: {
              proposal_id: proposalId,
              linked_discussion_id: threadId,
              ...(stagedVisibleTo ? { visible_to_principal_ids: stagedVisibleTo } : {}),
            },
          });
        } else {
          threadId = thread.id;
          if (proposal.linked_discussion_id !== threadId) {
            this.sqlite.setProposalLinkedDiscussionId(projectId, proposalId, threadId);
          }
          for (const linkedPid of competingProposalIds) {
            this.sqlite.addLinkedProposalToDiscussion(projectId, threadId, linkedPid);
          }
          this.sqlite.updateDiscussionThread(projectId, threadId, {
            stage: 'synthesize',
            agent_turns_since_human: 0,
            impasse_detected: false,
            updated_at: now,
          });
        }

        const bodyMd = formatSynthesisRequestBody({
          mentionHandle,
          proposalId,
          proposalTitle: proposal.title,
          instruction,
          conflicts: evaluation.conflicts,
        });
        const message: DiscussionMessageInternal = {
          id: createPrefixedId('msg'),
          thread_id: threadId,
          in_reply_to_id: null,
          author_principal_id: ctx.principal.id,
          message_type: 'question',
          body_md: bodyMd,
          blind_round_hidden: false,
          endorsements: [],
          mentions: [mentionNormalized],
          referenced_hunk_ids: evaluation.conflicts.map((c) => c.id),
          linked_proposal_ids: competingProposalIds,
          artifact_hash: null,
          created_at: now,
        };
        this.sqlite.insertDiscussionMessage(message);

        this.eventBus.publish({
          projectId,
          type: 'discussion.message_posted',
          actorPrincipalId: ctx.principal.id,
          payload: {
            thread_id: threadId,
            message_id: message.id,
            message_type: message.message_type,
            author_principal_id: message.author_principal_id,
            body_md: message.body_md,
            mentions: message.mentions,
            ...(stagedVisibleTo ? { visible_to_principal_ids: stagedVisibleTo } : {}),
          },
          mentions: Array.from(new Set([mentionNormalized, targetAgentId])),
        });

        const event = this.eventBus.publish({
          projectId,
          type: 'synthesis.requested',
          actorPrincipalId: ctx.principal.id,
          payload: {
            proposal_id: proposalId,
            discussion_id: threadId,
            target_agent_id: targetAgentId,
            instruction: instruction ?? 'Synthesize conflicting edits into a new child proposal.',
            competing_proposal_ids: competingProposalIds,
            conflicts: evaluation.conflicts,
            ...(stagedVisibleTo ? { visible_to_principal_ids: stagedVisibleTo } : {}),
          },
          mentions: Array.from(new Set([mentionNormalized, targetAgentId])),
        });

        this.middleware.logAudit(ctx, projectId, 'proposal.request_synthesis', 'proposal', proposalId, {
          target_agent_id: targetAgentId,
          discussion_id: threadId,
          event_id: event.id,
        });

        const updatedProposal = this.sqlite.getProposalById(projectId, proposalId) ?? proposal;

        return {
          delegated_synthesis: true,
          proposal: updatedProposal,
          synthesis_event_id: event.id,
          discussion_id: threadId,
        };
      }

      // 1. Evaluate + Unconditional OCC + Synchronous CRDT CAS (up to 3 automatic retries on in-flight edits)
      const MAX_CAS_ATTEMPTS = 3;
      const originMeta = {
        kind: 'proposal_merge' as const,
        proposalId: proposal.id,
        authorPrincipalId: proposal.author_principal_id,
        approvedByPrincipalId: ctx.principal.id,
      };
      let appliedSuccessfully = false;
      let manifestDirty = false;

      for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
        // Capture synchronous live CRDT vectors BEFORE async Git snapshot/evaluation
        const preVectors = this.crdt.getProjectStateVectors(projectId);
        const evaluation = await this.evaluateProposal(projectId, proposalId, ctx.principal);

        // Optional proposal revision / head-commit OID guards against TOCTOU bait-and-switch
        if (
          input.expected_proposal_revision !== undefined &&
          proposal.revision_number !== input.expected_proposal_revision
        ) {
          throw new AppError(
            409,
            'live_head_changed',
            `Proposal revision changed since review started (expected r${input.expected_proposal_revision}, current r${proposal.revision_number})`,
            {
              proposal_id: proposal.id,
              expected_proposal_revision: input.expected_proposal_revision,
              current_proposal_revision: proposal.revision_number,
              current_head_commit_oid: proposal.head_commit_oid,
              conflicts: evaluation.conflicts,
              merge_warnings: evaluation.warnings,
              track_change_overlaps: evaluation.trackChangeOverlaps,
              live_head_vector: evaluation.liveHeadVector,
              merged_hashes: evaluation.mergedHashes,
            },
          );
        }
        if (
          input.expected_head_commit_oid !== undefined &&
          proposal.head_commit_oid !== input.expected_head_commit_oid
        ) {
          throw new AppError(
            409,
            'live_head_changed',
            `Proposal head commit changed since review started`,
            {
              proposal_id: proposal.id,
              expected_head_commit_oid: input.expected_head_commit_oid,
              current_head_commit_oid: proposal.head_commit_oid,
              current_proposal_revision: proposal.revision_number,
              conflicts: evaluation.conflicts,
              merge_warnings: evaluation.warnings,
              track_change_overlaps: evaluation.trackChangeOverlaps,
              live_head_vector: evaluation.liveHeadVector,
              merged_hashes: evaluation.mergedHashes,
            },
          );
        }

        // Unconditional Optimistic Concurrency Control across ALL touched existing text files
        if (input.expected_live_head_vector || input.expected_merged_hashes) {
          const activeByPath = new Map(
            this.sqlite
              .listDocumentFiles(projectId, false)
              .filter((f) => f.kind === 'text')
              .map((f) => [f.path, f]),
          );
          const touchedPaths = Object.keys(evaluation.resolvedFiles);
          const blockingOrCoeditWarnings = evaluation.warnings.filter(
            (w) =>
              w.severity === 'blocking' ||
              w.kind === 'same_paragraph_coedit' ||
              w.kind === 'adjacent_sentence_coedit',
          );

          // When `expected_merged_hashes` is supplied, require exact key-set parity across ALL
          // touched files so a bait-and-switch update adding an unreviewed file cannot slip past!
          if (input.expected_merged_hashes) {
            const expectedPaths = Object.keys(input.expected_merged_hashes);
            const missingFromExpected = touchedPaths.filter(
              (p) => !Object.prototype.hasOwnProperty.call(input.expected_merged_hashes, p),
            );
            const extraInExpected = expectedPaths.filter(
              (p) => !Object.prototype.hasOwnProperty.call(evaluation.resolvedFiles, p),
            );
            if (missingFromExpected.length > 0 || extraInExpected.length > 0) {
              throw new AppError(
                409,
                'live_head_changed',
                `Proposal file set changed since review started (${missingFromExpected.length} unreviewed file(s), ${extraInExpected.length} removed file(s))`,
                {
                  missing_expected_paths: missingFromExpected,
                  extra_expected_paths: extraInExpected,
                  conflicts: evaluation.conflicts,
                  merge_warnings: evaluation.warnings,
                  track_change_overlaps: evaluation.trackChangeOverlaps,
                  live_head_vector: evaluation.liveHeadVector,
                  merged_hashes: evaluation.mergedHashes,
                },
              );
            }
          }

          for (const filePath of touchedPaths) {
            const docFile = activeByPath.get(filePath);
            const expectedVec =
              docFile && input.expected_live_head_vector
                ? input.expected_live_head_vector[docFile.id]
                : undefined;
            const currentVec = docFile ? evaluation.liveHeadVector[docFile.id] : undefined;
            const vectorDrifted = Boolean(expectedVec && currentVec && expectedVec !== currentVec);

            const expectedHash = input.expected_merged_hashes?.[filePath];
            const currentHash = evaluation.mergedHashes[filePath];
            const hashMismatched = Boolean(
              input.expected_merged_hashes && (!expectedHash || !currentHash || expectedHash !== currentHash),
            );

            if (vectorDrifted) {
              // On drift: reject if conflicts exist, warnings/overlaps appeared, OR reviewer's inspected merged hash changed
              if (
                evaluation.conflicts.length > 0 ||
                blockingOrCoeditWarnings.length > 0 ||
                evaluation.trackChangeOverlaps.length > 0 ||
                hashMismatched
              ) {
                throw new AppError(
                  409,
                  'live_head_changed',
                  `Live content of ${filePath} changed since review started`,
                  {
                    file_id: docFile?.id ?? null,
                    file_path: filePath,
                    conflicts: evaluation.conflicts,
                    merge_warnings: evaluation.warnings,
                    track_change_overlaps: evaluation.trackChangeOverlaps,
                    live_head_vector: evaluation.liveHeadVector,
                    merged_hashes: evaluation.mergedHashes,
                  },
                );
              }
            } else if (hashMismatched) {
              throw new AppError(
                409,
                'live_head_changed',
                `Merged preview hash for ${filePath} no longer matches current live document`,
                {
                  file_id: docFile?.id ?? null,
                  file_path: filePath,
                  conflicts: evaluation.conflicts,
                  merge_warnings: evaluation.warnings,
                  track_change_overlaps: evaluation.trackChangeOverlaps,
                  live_head_vector: evaluation.liveHeadVector,
                  merged_hashes: evaluation.mergedHashes,
                },
              );
            }
          }
        }

        // Pending Human Track-Change overlap gate (explicitly decoupled from acknowledge_warnings)
        if (
          evaluation.trackChangeOverlaps.length > 0 &&
          input.track_change_policy !== 'mark_stale'
        ) {
          throw new AppError(
            409,
            'track_change_overlap',
            `Proposal edits overlap ${evaluation.trackChangeOverlaps.length} pending Track Change(s). Resolve them or pass track_change_policy: 'mark_stale'.`,
            {
              track_change_overlaps: evaluation.trackChangeOverlaps,
              merge_warnings: evaluation.warnings,
              live_head_vector: evaluation.liveHeadVector,
              merged_hashes: evaluation.mergedHashes,
            },
          );
        }

        // Build final resolved text per touched file using segment-based assembly (zero indexOf!)
        const finalFiles: Record<string, string> = { ...evaluation.resolvedFiles };
        if (evaluation.conflicts.length > 0) {
          const conflictsByPath = new Map<string, ConflictHunk[]>();
          for (const c of evaluation.conflicts) {
            const list = conflictsByPath.get(c.file_path) ?? [];
            list.push(c);
            conflictsByPath.set(c.file_path, list);
          }

          for (const [filePath, fileConflicts] of conflictsByPath.entries()) {
            const baseText =
              (await this.git.readFileAtCommit(projectId, proposal.base_commit_oid, filePath)) ??
              '';
            const oursText =
              (await this.git.readFileAtCommit(projectId, evaluation.liveHeadOid, filePath)) ?? '';
            const theirsText =
              (await this.git.readFileAtCommit(projectId, proposal.head_commit_oid, filePath)) ??
              '';

            finalFiles[filePath] = applyResolutionsToMergedText(
              baseText,
              oursText,
              theirsText,
              fileConflicts,
              resolutions,
              filePath,
            );
          }
        }

        // Blocking structural warnings & post-resolution syntax/reference integrity gate
        // Enforced for BOTH clean merges and conflict-resolved (`manual_edit` / `accept_both`) merges!
        const postResolutionWarnings: MergeWarning[] =
          evaluation.conflicts.length === 0
            ? evaluation.warnings.filter((w) => w.severity === 'blocking')
            : evaluation.warnings.filter(
                (w) =>
                  w.severity === 'blocking' &&
                  w.kind !== 'post_merge_syntax_error' &&
                  w.kind !== 'ref_integrity_regression',
              );

        if (evaluation.conflicts.length > 0) {
          const liveTextFiles = this.crdt.readAllCanonicalTextFiles(projectId);
          for (const [filePath, resolvedText] of Object.entries(finalFiles)) {
            if (!filePath.toLowerCase().endsWith('.tex')) continue;
            const oursText = liveTextFiles[filePath] ?? '';
            const oursSyntax = checkLatexSyntax(oursText);
            const finalSyntax = checkLatexSyntax(resolvedText);
            if (
              (oursSyntax.valid && !finalSyntax.valid) ||
              finalSyntax.issues.length > oursSyntax.issues.length
            ) {
              const firstIssue = finalSyntax.issues[0];
              const issueLine = Math.max(1, firstIssue?.line ?? 1);
              postResolutionWarnings.push({
                kind: 'post_merge_syntax_error',
                severity: 'blocking',
                file_path: filePath,
                start_line: issueLine,
                end_line: issueLine,
                message:
                  firstIssue?.message ??
                  `Resolved merge for '${filePath}' introduced a LaTeX syntax error (${finalSyntax.syntax_risk}).`,
                details: {
                  syntax_risk: finalSyntax.syntax_risk,
                  issues_count: finalSyntax.issues.length,
                },
              });
            }
          }

          const liveRefCheck = checkRefIntegrity(liveTextFiles);
          const mergedAllFiles: Record<string, string> = { ...liveTextFiles, ...finalFiles };
          const postRefCheck = checkRefIntegrity(mergedAllFiles);
          const liveMissingRefs = new Set(liveRefCheck.missingRefs);
          const liveMissingCites = new Set(liveRefCheck.missingCites);
          const newBrokenRefs = postRefCheck.missingRefs.filter((r) => !liveMissingRefs.has(r));
          const newBrokenCites = postRefCheck.missingCites.filter((c) => !liveMissingCites.has(c));
          if (newBrokenRefs.length > 0 || newBrokenCites.length > 0) {
            const firstPath = Object.keys(finalFiles)[0] ?? 'main.tex';
            const parts: string[] = [];
            if (newBrokenRefs.length > 0) parts.push(`unresolved \\ref: ${newBrokenRefs.join(', ')}`);
            if (newBrokenCites.length > 0) parts.push(`unresolved \\cite: ${newBrokenCites.join(', ')}`);
            postResolutionWarnings.push({
              kind: 'ref_integrity_regression',
              severity: 'blocking',
              file_path: firstPath,
              start_line: 1,
              end_line: 1,
              message: `Resolved merge introduces ${parts.join(' and ')}.`,
              details: {
                missing_refs: newBrokenRefs,
                missing_cites: newBrokenCites,
              },
            });
          }
        }

        if (postResolutionWarnings.length > 0 && !input.acknowledge_warnings) {
          let combinedWarnings: MergeWarning[];
          if (evaluation.conflicts.length === 0) {
            combinedWarnings = evaluation.warnings;
          } else {
            const seenWarnKeys = new Set<string>();
            combinedWarnings = [];
            for (const w of [...evaluation.warnings, ...postResolutionWarnings]) {
              const key = `${w.kind}|${w.severity}|${w.file_path}|${w.start_line ?? ''}|${w.end_line ?? ''}|${w.message}`;
              if (seenWarnKeys.has(key)) continue;
              seenWarnKeys.add(key);
              combinedWarnings.push(w);
            }
          }
          throw new AppError(
            409,
            'merge_warnings_require_acknowledgement',
            postResolutionWarnings[0].message,
            {
              merge_warnings: combinedWarnings,
              live_head_vector: evaluation.liveHeadVector,
              merged_hashes: evaluation.mergedHashes,
            },
          );
        }

        // Prepare synchronous batch CAS over existing files + track newly created files
        const overlapsByPath = new Map<string, string[]>();
        if (input.track_change_policy === 'mark_stale') {
          for (const ov of evaluation.trackChangeOverlaps) {
            const ids = overlapsByPath.get(ov.file_path) ?? [];
            ids.push(ov.change_id);
            overlapsByPath.set(ov.file_path, ids);
          }
        }

        const existingBatch: BatchFileMergeInput[] = [];
        const newFileEntries: Array<{ filePath: string; mergedText: string }> = [];

        for (const [filePath, mergedText] of Object.entries(finalFiles)) {
          const docFile = this.sqlite.getActiveDocumentFileByPath(projectId, filePath);
          if (docFile) {
            const staleIds = overlapsByPath.get(filePath);
            existingBatch.push({
              fileId: docFile.id,
              mergedText,
              ...(staleIds && staleIds.length > 0 ? { staleTrackChangeIds: staleIds } : {}),
            });
          } else {
            newFileEntries.push({ filePath, mergedText });
          }
        }

        const casRes = this.crdt.applyMinimalDeltaMergeBatchIfUnchanged(
          projectId,
          existingBatch,
          preVectors,
          originMeta,
        );
        if (!casRes.applied) {
          if (attempt + 1 < MAX_CAS_ATTEMPTS) {
            continue;
          }
          throw new AppError(
            409,
            'live_head_changed',
            'Concurrent live CRDT edits occurred while applying merge; please retry.',
            {
              drifted_file_ids: casRes.driftedFileIds,
              live_head_vector: this.crdt.getProjectStateVectors(projectId),
            },
          );
        }

        // Create any brand-new text files introduced by the proposal
        for (const { filePath, mergedText } of newFileEntries) {
          const nowNew = new Date().toISOString();
          const newId = createPrefixedId('fil');
          const docFile = {
            id: newId,
            project_id: projectId,
            path: filePath,
            kind: 'text' as const,
            mime_type: filePath.toLowerCase().endsWith('.md')
              ? 'text/markdown'
              : filePath.toLowerCase().endsWith('.bib')
                ? 'text/x-bibtex'
                : 'text/x-tex',
            yjs_doc_key: `${projectId}:file:${newId}`,
            blob_sha256: null,
            size_bytes: Buffer.byteLength(mergedText, 'utf8'),
            deleted_at: null,
            updated_at: nowNew,
          };
          this.sqlite.insertDocumentFile(docFile);
          manifestDirty = true;
          this.crdt.applyMinimalDeltaMerge(projectId, docFile.id, mergedText, originMeta);
          this.eventBus.publish({
            projectId,
            type: 'file.created',
            actorPrincipalId: ctx.principal.id,
            payload: {
              file_id: docFile.id,
              path: docFile.path,
              kind: docFile.kind,
              proposal_id: proposal.id,
            },
          });
        }

        appliedSuccessfully = true;
        break;
      }

      if (!appliedSuccessfully) {
        throw new AppError(
          409,
          'live_head_changed',
          'Concurrent live CRDT edits prevented applying merge.',
        );
      }

      // 1b. Promote isolated proposed binary assets into canonical `document_files` on merge ONLY
      const proposedAssets = proposal.proposed_assets ?? [];
      if (proposedAssets.length > 0) {
        const now = new Date().toISOString();
        for (const asset of proposedAssets) {
          const existingBin = this.sqlite.getActiveDocumentFileByPath(projectId, asset.path);
          if (asset.action === 'delete') {
            if (existingBin && existingBin.kind === 'binary') {
              this.sqlite.updateDocumentFile(projectId, existingBin.id, {
                deleted_at: now,
                updated_at: now,
              });
              manifestDirty = true;
              this.eventBus.publish({
                projectId,
                type: 'file.deleted',
                actorPrincipalId: ctx.principal.id,
                payload: {
                  file_id: existingBin.id,
                  path: existingBin.path,
                  proposal_id: proposal.id,
                },
              });
            }
          } else {
            // action === 'upsert'
            if (existingBin && existingBin.kind === 'binary') {
              const updatedBin = this.sqlite.updateDocumentFile(projectId, existingBin.id, {
                mime_type: asset.mime_type,
                blob_sha256: asset.blob_sha256,
                size_bytes: asset.size_bytes,
                updated_at: now,
              })!;
              manifestDirty = true;
              this.eventBus.publish({
                projectId,
                type: 'file.created',
                actorPrincipalId: ctx.principal.id,
                payload: {
                  file_id: updatedBin.id,
                  path: updatedBin.path,
                  kind: 'binary',
                  blob_sha256: updatedBin.blob_sha256,
                  updated: true,
                  proposal_id: proposal.id,
                },
              });
            } else if (!existingBin) {
              const newAssetId = createPrefixedId('fil');
              const newAssetFile = {
                id: newAssetId,
                project_id: projectId,
                path: asset.path,
                kind: 'binary' as const,
                mime_type: asset.mime_type,
                yjs_doc_key: null,
                blob_sha256: asset.blob_sha256,
                size_bytes: asset.size_bytes,
                deleted_at: null,
                updated_at: now,
              };
              this.sqlite.insertDocumentFile(newAssetFile);
              manifestDirty = true;
              this.eventBus.publish({
                projectId,
                type: 'file.created',
                actorPrincipalId: ctx.principal.id,
                payload: {
                  file_id: newAssetFile.id,
                  path: newAssetFile.path,
                  kind: 'binary',
                  blob_sha256: newAssetFile.blob_sha256,
                  proposal_id: proposal.id,
                },
              });
            }
          }
        }
      }

      if (manifestDirty) {
        this.crdt.syncManifestDoc(projectId);
      }

      // 2. Write 2-parent Git merge commit onto refs/heads/main with dual attribution trailers
      const authorPrincipal = this.sqlite.getPrincipalById(proposal.author_principal_id);
      const ownerPrincipal = this.sqlite.getPrincipalById(proposal.owner_user_id);

      const trailers: Record<string, string | undefined> = {
        [GIT_TRAILERS.APPROVED_BY]: `${ctx.principal.display_name} <${ctx.principal.handle}@colatex.local>`,
        [GIT_TRAILERS.PROPOSAL_ID]: proposal.id,
        ...(proposal.linked_discussion_id
          ? { [GIT_TRAILERS.LINKED_DISCUSSION]: proposal.linked_discussion_id }
          : {}),
      };

      if (authorPrincipal?.kind === 'agent') {
        trailers[GIT_TRAILERS.PROPOSED_BY_AGENT] = `${authorPrincipal.display_name} (@${authorPrincipal.handle})`;
        if (ownerPrincipal) {
          trailers[GIT_TRAILERS.AGENT_OWNER] = `${ownerPrincipal.display_name} (@${ownerPrincipal.handle})`;
        }
        if (authorPrincipal.harness_hint) {
          trailers[GIT_TRAILERS.AGENT_HARNESS] = authorPrincipal.harness_hint;
        }
      }

      const mergeRevision = await this.crdt.snapshotToGit(projectId, {
        kind: 'proposal_merge',
        label: `Merge proposal: ${proposal.title}`,
        summary: input.commit_message?.trim() || `Merge proposal ${proposal.id}: ${proposal.title}`,
        authorPrincipal: ctx.principal,
        forceCommit: true,
        extraParents: [proposal.head_commit_oid],
        trailers,
      });

      const now = new Date().toISOString();
      const updatedProposal = this.sqlite.updateProposal(projectId, proposalId, {
        status: 'merged',
        mergeability: 'clean',
        merged_revision_id: mergeRevision.id,
        merged_by_principal_id: ctx.principal.id,
        evaluated_against_head_oid: mergeRevision.git_commit_oid,
        updated_at: now,
      })!;

      this.evictEvaluationSummary(proposalId);

      // Mark superseded proposals (only those visible to / owned by merging human)
      for (const supId of proposal.supersedes_proposal_ids) {
        const sup = this.sqlite.getProposalById(projectId, supId);
        if (
          sup &&
          (sup.status === 'open' || sup.status === 'draft') &&
          (sup.visibility === 'team_visible' || sup.owner_user_id === ctx.principal.id)
        ) {
          const updatedSup = this.sqlite.updateProposal(projectId, supId, {
            status: 'superseded',
            superseded_by_proposal_id: proposal.id,
            updated_at: now,
          });
          this.evictEvaluationSummary(supId);
          if (this.onProposalClosed) {
            void Promise.resolve(this.onProposalClosed(projectId, supId)).catch(() => {});
          }
          const supVisibleTo =
            sup.visibility === 'owner_staged'
              ? Array.from(new Set([sup.owner_user_id, sup.author_principal_id]))
              : undefined;
          this.eventBus.publish({
            projectId,
            type: 'proposal.updated',
            actorPrincipalId: ctx.principal.id,
            payload: {
              proposal_id: supId,
              title: updatedSup?.title ?? sup.title,
              revision_number: updatedSup?.revision_number ?? sup.revision_number,
              status: 'superseded',
              superseded_by_proposal_id: proposal.id,
              ...(supVisibleTo ? { visible_to_principal_ids: supVisibleTo } : {}),
            },
          });
        }
      }

      this.middleware.logAudit(ctx, projectId, 'proposal.merge', 'proposal', proposal.id, {
        merged_revision_id: mergeRevision.id,
        git_commit_oid: mergeRevision.git_commit_oid,
        author_principal_id: proposal.author_principal_id,
        files_touched: proposal.files_touched,
      });

      this.eventBus.publish({
        projectId,
        type: 'proposal.merged',
        actorPrincipalId: ctx.principal.id,
        payload: {
          proposal_id: proposal.id,
          title: proposal.title,
          merged_revision_id: mergeRevision.id,
          git_commit_oid: mergeRevision.git_commit_oid,
          author_principal_id: proposal.author_principal_id,
        },
      });

      // Auto-close open proposal-scoped discussions linked to this merged proposal
      autoCloseProposalDiscussions({
        sqlite: this.sqlite,
        eventBus: this.eventBus,
        projectId,
        proposal,
        actorPrincipalId: ctx.principal.id,
        reason: 'proposal_merged',
        now,
      });

      // Re-evaluate remaining open proposals and broadcast `proposal.updated` over eventBus
      await this.reEvaluateOpenProposalsUnlocked(projectId, ctx.principal.id, {
        skipProposalId: proposalId,
        forceBroadcast: true,
      });

      return {
        proposal: updatedProposal,
        revision: mergeRevision,
      };
    });
  }
}
