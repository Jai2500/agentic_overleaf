import { createHash } from 'node:crypto';
import {
  checkLatexSyntax,
  checkRefIntegrity,
  threeWayBibMerge,
  threeWayTextMerge,
} from '@colatex/latex-merge';
import {
  CANONICAL_MAIN_REF,
  GIT_TRAILERS,
  createPrefixedId,
  type ClashGroup,
  type ConflictHunk,
  type HunkResolutionAction,
  type MergeabilityStatus,
  type ProposalHunk,
  type Revision,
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
import type { CrdtManager } from '../crdt/hocuspocus.js';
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
  clashGroups: ClashGroup[];
  competingOpenProposals: string[];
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
    `Update proposal \`${proposalId}\` via \`update_proposal\` (or submit a new proposal with \`supersedes_proposal_ids: ["${proposalId}"]\`), then reply on this thread.`,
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

  // Myers O(ND) over middle slice [prefix .. len - suffix)
  const limit = Math.min(aLen + bLen, maxD);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice());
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

  // Backtrack matched (aIdx, bIdx) pairs
  const matches: Array<[number, number]> = [];
  let x = aLen;
  let y = bLen;
  for (let d = foundD; d > 0; d--) {
    const vd = trace[d];
    const k = x - y;
    const kIdx = k + offset;
    const prevK = k === -d || (k !== d && vd[kIdx - 1] < vd[kIdx + 1]) ? k + 1 : k - 1;
    const prevX = vd[prevK + offset];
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

function applyResolutionsToMergedText(
  baseText: string,
  oursText: string,
  theirsText: string,
  conflicts: ConflictHunk[],
  resolutions: Record<string, HunkResolutionAction | FlexibleHunkResolutionAction>,
): string {
  // Replace each conflict's `ours_text` occurrence in order inside the base merged text
  // (Remember: threeWayTextMerge/threeWayBibMerge places `ours_text` at each conflicted span.)
  const isBib = conflicts[0]?.unit_kind === 'bib_entry';
  const initialMerge = isBib
    ? threeWayBibMerge(baseText, oursText, theirsText)
    : threeWayTextMerge(baseText, oursText, theirsText);

  let result = initialMerge.mergedText;
  let searchFrom = 0;

  for (const hunk of conflicts) {
    const action = resolutions[hunk.id];
    if (!action) {
      throw new AppError(
        409,
        'unresolved_conflict_hunks',
        `Conflict hunk ${hunk.id} in ${hunk.file_path} has no resolution specified`,
        { unresolved_hunk_id: hunk.id, file_path: hunk.file_path },
      );
    }

    let replacement: string;
    if (action.kind === 'accept_canonical' || action.kind === 'keep_canonical') {
      replacement = hunk.ours_text;
    } else if (action.kind === 'accept_incoming') {
      replacement = hunk.theirs_text;
    } else if (action.kind === 'accept_both') {
      const sep = action.separator ?? (isBib ? '\n\n' : '');
      replacement =
        action.order === 'incoming_first'
          ? `${hunk.theirs_text}${sep}${hunk.ours_text}`
          : `${hunk.ours_text}${sep}${hunk.theirs_text}`;
    } else if (action.kind === 'manual_edit') {
      const text =
        action.resolved_text ?? ('resolvedText' in action ? action.resolvedText : undefined);
      if (typeof text !== 'string') {
        throw new AppError(400, 'invalid_resolution', 'manual_edit requires resolved_text');
      }
      replacement = text;
    } else {
      throw new AppError(400, 'invalid_resolution', `Unsupported resolution kind: ${action.kind}`);
    }

    const needle = hunk.ours_text || hunk.theirs_text;
    if (needle.length > 0) {
      const idx = result.indexOf(needle, searchFrom);
      if (idx !== -1) {
        result = result.slice(0, idx) + replacement + result.slice(idx + needle.length);
        searchFrom = idx + replacement.length;
      } else {
        // Fallback: search from start
        const fallbackIdx = result.indexOf(needle);
        if (fallbackIdx !== -1) {
          result =
            result.slice(0, fallbackIdx) +
            replacement +
            result.slice(fallbackIdx + needle.length);
          searchFrom = fallbackIdx + replacement.length;
        }
      }
    } else {
      // Pure insertion conflict (ours_text was empty)
      result = result + replacement;
      searchFrom = result.length;
    }
  }

  return result;
}

export function autoCloseProposalDiscussions(params: {
  sqlite: SqliteStore;
  eventBus: RealtimeEventBus;
  projectId: string;
  proposal: { id: string; linked_discussion_id?: string | null };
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
      },
    });
    closedIds.push(thread.id);
  }

  return closedIds;
}

export class MergeEngine {
  private readonly sqlite: SqliteStore;
  private readonly git: BareGitStore;
  private readonly crdt: CrdtManager;
  private readonly eventBus: RealtimeEventBus;
  private readonly middleware: MiddlewarePipeline;
  /** Per-project merge serialization mutex (prevents interleaved CRDT+Git merges). */
  private readonly projectMergeLocks = new Map<string, Promise<unknown>>();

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
   * Pairwise interval index detecting overlapping open proposals (`ClashGroup[]`).
   */
  computeClashGroups(projectId: string): ClashGroup[] {
    const openProposals = this.sqlite.listProposals(projectId, { status: 'open' });
    const byFile = new Map<
      string,
      Array<{ proposalId: string; fileId: string; filePath: string; start: number; end: number }>
    >();

    for (const p of openProposals) {
      const hunks = p.hunks ?? this.sqlite.listProposalHunks(p.id);
      for (const h of hunks) {
        const start = h.start_line ?? 1;
        const end = h.end_line ?? start;
        const list = byFile.get(h.file_path) ?? [];
        list.push({
          proposalId: p.id,
          fileId: h.file_id,
          filePath: h.file_path,
          start,
          end,
        });
        byFile.set(h.file_path, list);
      }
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
   * Two-Stage Hybrid Merge Evaluation:
   * - Stage 1: `git merge-tree --write-tree --merge-base=<base> <liveHead> <proposalHead>`
   * - Stage 2: `@colatex/latex-merge` (`threeWayTextMerge` / `threeWayBibMerge`) on conflicted files
   */
  async evaluateProposal(
    projectId: string,
    proposalId: string,
    snapshotActor?: { id: string; handle: string; display_name: string },
  ): Promise<EvaluatedProposalResult> {
    const proposal = this.sqlite.getProposalById(projectId, proposalId);
    if (!proposal) {
      throw new AppError(404, 'proposal_not_found', `Proposal ${proposalId} not found`);
    }

    // Ensure latest live CRDT text is materialized in Git if there are unsaved changes
    const author =
      this.sqlite.getPrincipalById(snapshotActor?.id ?? proposal.owner_user_id) ??
      this.sqlite.getPrincipalById(proposal.author_principal_id);
    let liveHeadOid = await this.git.resolveRef(projectId, CANONICAL_MAIN_REF);
    if (author) {
      const snap = await this.crdt.snapshotToGit(projectId, {
        kind: 'auto',
        summary: 'Auto-snapshot before conflict evaluation',
        authorPrincipal: author,
      });
      liveHeadOid = snap.git_commit_oid;
    }
    if (!liveHeadOid) {
      throw new AppError(500, 'missing_main_ref', 'Project has no canonical main commit');
    }

    const liveHeadVector = this.crdt.getProjectStateVectors(projectId);
    const stage1 = await this.git.mergeTree(
      projectId,
      proposal.base_commit_oid,
      liveHeadOid,
      proposal.head_commit_oid,
    );

    const activeFiles = this.sqlite.listDocumentFiles(projectId, false);
    const fileIdByPath = new Map(activeFiles.map((f) => [f.path, f.id]));
    const binaryAssetPaths = new Set([
      ...activeFiles.filter((f) => f.kind === 'binary').map((f) => f.path),
      ...(proposal.proposed_assets ?? []).map((a) => a.path),
    ]);

    const resolvedFiles: Record<string, string> = {};
    const conflicts: ConflictHunk[] = [];

    if (stage1.clean) {
      // Read merged touched text files directly from Stage-1 tree (skipping binary assets)
      for (const filePath of proposal.files_touched) {
        if (binaryAssetPaths.has(filePath)) continue;
        const mergedContent = await this.git.readFileAtCommit(projectId, stage1.treeOid, filePath);
        if (mergedContent !== null) {
          resolvedFiles[filePath] = mergedContent;
        }
      }
    } else {
      // Stage 2: LaTeX-aware semantic 3-way merge on every conflicted text file
      const allPaths = new Set([...proposal.files_touched, ...stage1.conflictedPaths]);
      for (const filePath of allPaths) {
        if (binaryAssetPaths.has(filePath)) continue;
        const baseText =
          (await this.git.readFileAtCommit(projectId, proposal.base_commit_oid, filePath)) ?? '';
        const oursText =
          (await this.git.readFileAtCommit(projectId, liveHeadOid, filePath)) ?? '';
        const theirsText =
          (await this.git.readFileAtCommit(projectId, proposal.head_commit_oid, filePath)) ?? '';

        if (!stage1.conflictedPaths.includes(filePath)) {
          const cleanContent = await this.git.readFileAtCommit(projectId, stage1.treeOid, filePath);
          if (cleanContent !== null) {
            resolvedFiles[filePath] = cleanContent;
          } else {
            resolvedFiles[filePath] = theirsText;
          }
          continue;
        }

        const fileId = fileIdByPath.get(filePath) ?? null;
        const mergeRes = filePath.toLowerCase().endsWith('.bib')
          ? threeWayBibMerge(baseText, oursText, theirsText, { filePath, fileId })
          : threeWayTextMerge(baseText, oursText, theirsText, { filePath, fileId });

        resolvedFiles[filePath] = mergeRes.mergedText;
        if (!mergeRes.clean) {
          mergeRes.conflicts.forEach((c, idx) => {
            conflicts.push({
              ...c,
              id: deterministicConflictHunkId(proposalId, filePath, idx, c.base_text),
              file_id: fileId,
              file_path: filePath,
            });
          });
        }
      }
    }

    let mergeability: MergeabilityStatus;
    if (conflicts.length > 0) {
      mergeability = 'conflicted';
    } else if (proposal.base_commit_oid === liveHeadOid) {
      mergeability = 'clean';
    } else {
      mergeability = 'auto_rebased';
    }

    // Update proposal record with evaluated mergeability
    if (proposal.status === 'open' || proposal.status === 'draft') {
      this.sqlite.updateProposal(projectId, proposalId, {
        mergeability,
        evaluated_against_head_oid: liveHeadOid,
      });
    }

    const clashGroups = this.computeClashGroups(projectId);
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
      mergeability,
      liveHeadOid,
      liveHeadVector,
      conflicts,
      resolvedFiles,
      clashGroups,
      competingOpenProposals: Array.from(competingSet),
    };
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

        const evaluation = await this.evaluateProposal(projectId, proposalId, ctx.principal);
        const now = new Date().toISOString();
        const targetAgent = this.sqlite.getPrincipalById(targetAgentId);
        const mentionHandle = targetAgent?.handle ?? targetAgentId;
        const mentionNormalized = mentionHandle.toLowerCase();
        const competingProposalIds = Array.from(
          new Set([proposalId, ...evaluation.competingOpenProposals]),
        );
        const stagedVisibleTo =
          proposal.visibility === 'owner_staged'
            ? Array.from(new Set([proposal.owner_user_id, proposal.author_principal_id]))
            : undefined;

        // Reuse an existing open linked proposal discussion, or create a dedicated synthesis thread
        let thread: DiscussionThreadInternal | null = null;
        if (proposal.linked_discussion_id) {
          const linked = this.sqlite.getDiscussionThreadById(
            projectId,
            proposal.linked_discussion_id,
          );
          if (linked && linked.status === 'open' && linked.stage !== 'closed') {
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

      // Evaluate current Stage-1 + Stage-2 merge state
      const evaluation = await this.evaluateProposal(projectId, proposalId, ctx.principal);

      // Optimistic concurrency guard: if caller sent `expected_live_head_vector`, verify conflicted files didn't drift
      if (input.expected_live_head_vector && evaluation.conflicts.length > 0) {
        for (const conflict of evaluation.conflicts) {
          if (!conflict.file_id) continue;
          const expectedVec = input.expected_live_head_vector[conflict.file_id];
          const currentVec = evaluation.liveHeadVector[conflict.file_id];
          if (expectedVec && currentVec && expectedVec !== currentVec) {
            throw new AppError(
              409,
              'live_head_changed',
              `Live content of ${conflict.file_path} changed since conflict review started`,
              {
                file_id: conflict.file_id,
                file_path: conflict.file_path,
                conflicts: evaluation.conflicts,
                live_head_vector: evaluation.liveHeadVector,
              },
            );
          }
        }
      }

      // Build final resolved text per touched file
      const finalFiles: Record<string, string> = { ...evaluation.resolvedFiles };
      if (evaluation.conflicts.length > 0) {
        // Group conflicts by file_path
        const conflictsByPath = new Map<string, ConflictHunk[]>();
        for (const c of evaluation.conflicts) {
          const list = conflictsByPath.get(c.file_path) ?? [];
          list.push(c);
          conflictsByPath.set(c.file_path, list);
        }

        for (const [filePath, fileConflicts] of conflictsByPath.entries()) {
          const baseText =
            (await this.git.readFileAtCommit(projectId, proposal.base_commit_oid, filePath)) ?? '';
          const oursText =
            (await this.git.readFileAtCommit(projectId, evaluation.liveHeadOid, filePath)) ?? '';
          const theirsText =
            (await this.git.readFileAtCommit(projectId, proposal.head_commit_oid, filePath)) ?? '';

          finalFiles[filePath] = applyResolutionsToMergedText(
            baseText,
            oursText,
            theirsText,
            fileConflicts,
            resolutions,
          );
        }
      }

      // 1. Minimal-delta CRDT injection (preserving cursors & Y.RelativePosition anchors!)
      for (const [filePath, mergedText] of Object.entries(finalFiles)) {
        let docFile = this.sqlite.getActiveDocumentFileByPath(projectId, filePath);
        let createdNewFile = false;
        if (!docFile) {
          // Proposal created a new text file
          const now = new Date().toISOString();
          const newId = createPrefixedId('fil');
          docFile = {
            id: newId,
            project_id: projectId,
            path: filePath,
            kind: 'text',
            mime_type: filePath.endsWith('.bib') ? 'text/x-bibtex' : 'text/x-tex',
            yjs_doc_key: `${projectId}:file:${newId}`,
            blob_sha256: null,
            size_bytes: Buffer.byteLength(mergedText, 'utf8'),
            deleted_at: null,
            updated_at: now,
          };
          this.sqlite.insertDocumentFile(docFile);
          this.crdt.syncManifestDoc(projectId);
          createdNewFile = true;
        }

        this.crdt.applyMinimalDeltaMerge(projectId, docFile.id, mergedText, {
          kind: 'proposal_merge',
          proposalId: proposal.id,
          authorPrincipalId: proposal.author_principal_id,
          approvedByPrincipalId: ctx.principal.id,
        });

        if (createdNewFile) {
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
      }

      // 1b. Promote isolated proposed binary assets into canonical `document_files` on merge ONLY
      const proposedAssets = proposal.proposed_assets ?? [];
      if (proposedAssets.length > 0) {
        const now = new Date().toISOString();
        for (const asset of proposedAssets) {
          const existingBin = this.sqlite.getActiveDocumentFileByPath(projectId, asset.path);
          if (asset.action === 'delete') {
            if (existingBin) {
              this.sqlite.updateDocumentFile(projectId, existingBin.id, {
                deleted_at: now,
                updated_at: now,
              });
              this.crdt.syncManifestDoc(projectId);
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
              this.crdt.syncManifestDoc(projectId);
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
              this.crdt.syncManifestDoc(projectId);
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

      // Mark superseded proposals
      for (const supId of proposal.supersedes_proposal_ids) {
        const sup = this.sqlite.getProposalById(projectId, supId);
        if (sup && (sup.status === 'open' || sup.status === 'draft')) {
          this.sqlite.updateProposal(projectId, supId, {
            status: 'superseded',
            superseded_by_proposal_id: proposal.id,
            updated_at: now,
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

      // Re-evaluate remaining open proposals lazily/best-effort
      const remaining = this.sqlite.listProposals(projectId, { status: 'open' });
      for (const other of remaining) {
        if (other.id === proposalId) continue;
        try {
          await this.evaluateProposal(projectId, other.id, ctx.principal);
        } catch {
          // Best-effort re-evaluation
        }
      }

      return {
        proposal: updatedProposal,
        revision: mergeRevision,
      };
    });
  }
}
