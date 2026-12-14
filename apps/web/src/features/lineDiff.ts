import type { Proposal, ProposalAsset } from '@colatex/shared';
import type { ProposalOverlayHunk } from '../editor/extensions';

export type ProposalFileChangeKind = 'added' | 'deleted' | 'modified';

export interface ProposalFileChangeSummary {
  path: string;
  kind: 'text' | 'asset';
  changeKind: ProposalFileChangeKind;
  addedLines: number;
  deletedLines: number;
  asset?: ProposalAsset;
}

export interface DiffLine {
  kind: 'context' | 'del' | 'add';
  oldLine?: number;
  newLine?: number;
  text: string;
}

export type DiffDisplayRow =
  | DiffLine
  | {
      kind: 'collapsed';
      hiddenCount: number;
    };

export type SideBySideRow =
  | {
      kind: 'collapsed';
      hiddenCount: number;
    }
  | {
      kind: 'context';
      oldLine?: number;
      newLine?: number;
      text: string;
    }
  | {
      kind: 'change';
      left?: { line?: number; text: string };
      right?: { line?: number; text: string };
    };

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function splitLines(text: string): string[] {
  const normalized = normalizeLineEndings(text);
  if (normalized.length === 0) return [];
  return normalized.split('\n');
}

/**
 * Computes a minimal line-level LCS diff between `baseText` and `proposedText`
 * after normalizing `\r\n` -> `\n`.
 */
export function computeLineDiff(
  baseText: string,
  proposedText: string,
  startLine = 1,
): DiffLine[] {
  const oldLines = splitLines(baseText);
  const newLines = splitLines(proposedText);

  if (oldLines.length === 0 && newLines.length === 0) {
    return [];
  }

  // Fast-path common prefix & suffix trimming
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const result: DiffLine[] = [];
  for (let i = 0; i < prefix; i += 1) {
    result.push({
      kind: 'context',
      oldLine: startLine + i,
      newLine: startLine + i,
      text: oldLines[i],
    });
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const n = midOld.length;
  const m = midNew.length;

  let curOldLine = startLine + prefix;
  let curNewLine = startLine + prefix;

  if (n === 0) {
    for (const line of midNew) {
      result.push({ kind: 'add', newLine: curNewLine++, text: line });
    }
  } else if (m === 0) {
    for (const line of midOld) {
      result.push({ kind: 'del', oldLine: curOldLine++, text: line });
    }
  } else if (n * m <= 2_000_000) {
    // Classic LCS DP table (flat Int32Array for speed & low GC)
    const width = m + 1;
    const dp = new Int32Array((n + 1) * width);

    for (let i = n - 1; i >= 0; i -= 1) {
      const rowOffset = i * width;
      const nextRowOffset = (i + 1) * width;
      const oldVal = midOld[i];
      for (let j = m - 1; j >= 0; j -= 1) {
        if (oldVal === midNew[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midOld[i] === midNew[j]) {
        result.push({
          kind: 'context',
          oldLine: curOldLine++,
          newLine: curNewLine++,
          text: midOld[i],
        });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
        result.push({ kind: 'del', oldLine: curOldLine++, text: midOld[i] });
        i += 1;
      } else {
        result.push({ kind: 'add', newLine: curNewLine++, text: midNew[j] });
        j += 1;
      }
    }
    while (i < n) {
      result.push({ kind: 'del', oldLine: curOldLine++, text: midOld[i++] });
    }
    while (j < m) {
      result.push({ kind: 'add', newLine: curNewLine++, text: midNew[j++] });
    }
  } else {
    // Fallback for extremely large inputs (>2M DP cells)
    for (const line of midOld) {
      result.push({ kind: 'del', oldLine: curOldLine++, text: line });
    }
    for (const line of midNew) {
      result.push({ kind: 'add', newLine: curNewLine++, text: line });
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const idx = oldLines.length - suffix + k;
    result.push({
      kind: 'context',
      oldLine: curOldLine++,
      newLine: curNewLine++,
      text: oldLines[idx],
    });
  }

  return result;
}

/**
 * Collapses long runs of unchanged context lines into compact `{ kind: 'collapsed', hiddenCount }`
 * separators, preserving `contextRadius` lines around every edit.
 */
export function collapseDiffContext(
  lines: readonly DiffLine[],
  contextRadius = 2,
): DiffDisplayRow[] {
  if (lines.length === 0) return [];
  const hasAnyChange = lines.some((l) => l.kind !== 'context');
  if (!hasAnyChange) {
    return lines.length <= contextRadius * 2 + 1
      ? [...lines]
      : [{ kind: 'collapsed', hiddenCount: lines.length }];
  }

  const keep = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].kind !== 'context') {
      const lo = Math.max(0, i - contextRadius);
      const hi = Math.min(lines.length - 1, i + contextRadius);
      for (let k = lo; k <= hi; k += 1) {
        keep[k] = 1;
      }
    }
  }

  const rows: DiffDisplayRow[] = [];
  let i = 0;
  while (i < lines.length) {
    if (keep[i]) {
      rows.push(lines[i]);
      i += 1;
    } else {
      let hidden = 0;
      while (i < lines.length && !keep[i]) {
        hidden += 1;
        i += 1;
      }
      // Don't collapse a single skipped line — just show it
      if (hidden === 1) {
        rows.push(lines[i - 1]);
      } else {
        rows.push({ kind: 'collapsed', hiddenCount: hidden });
      }
    }
  }

  return rows;
}

/**
 * Pairs unified diff display rows into aligned side-by-side rows where unchanged
 * context stays neutral and adjacent del/add runs line up horizontally.
 */
export function buildSideBySideRows(rows: readonly DiffDisplayRow[]): SideBySideRow[] {
  const out: SideBySideRow[] = [];
  let i = 0;

  while (i < rows.length) {
    const row = rows[i];
    if (row.kind === 'collapsed') {
      out.push(row);
      i += 1;
      continue;
    }
    if (row.kind === 'context') {
      out.push({
        kind: 'context',
        oldLine: row.oldLine,
        newLine: row.newLine,
        text: row.text,
      });
      i += 1;
      continue;
    }

    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (i < rows.length && (rows[i].kind === 'del' || rows[i].kind === 'add')) {
      const cur = rows[i] as DiffLine;
      if (cur.kind === 'del') dels.push(cur);
      else adds.push(cur);
      i += 1;
    }

    const pairCount = Math.max(dels.length, adds.length);
    for (let k = 0; k < pairCount; k += 1) {
      const d = dels[k];
      const a = adds[k];
      out.push({
        kind: 'change',
        left: d ? { line: d.oldLine, text: d.text } : undefined,
        right: a ? { line: a.newLine, text: a.text } : undefined,
      });
    }
  }

  return out;
}

/**
 * Splits a potentially coarse hunk (e.g. covering lines 4–28) into minimal
 * changed-only spans for non-destructive CodeMirror inline overlays so unchanged
 * middle lines are never struck through.
 */
export function extractMinimalOverlayHunks(
  baseText: string,
  proposedText: string,
  startLine = 1,
): ProposalOverlayHunk[] {
  const diff = computeLineDiff(baseText, proposedText, startLine);
  const overlays: ProposalOverlayHunk[] = [];

  let i = 0;
  let lastOldLine = Math.max(1, startLine);

  while (i < diff.length) {
    if (diff[i].kind === 'context') {
      if (diff[i].oldLine !== undefined) {
        lastOldLine = diff[i].oldLine!;
      }
      i += 1;
      continue;
    }

    const delLines: string[] = [];
    const addLines: string[] = [];
    let spanStart: number | null = null;
    let spanEnd: number | null = null;

    while (i < diff.length && diff[i].kind !== 'context') {
      const cur = diff[i];
      if (cur.kind === 'del') {
        delLines.push(cur.text);
        if (cur.oldLine !== undefined) {
          if (spanStart === null) spanStart = cur.oldLine;
          spanEnd = cur.oldLine;
          lastOldLine = cur.oldLine;
        }
      } else {
        addLines.push(cur.text);
      }
      i += 1;
    }

    const anchorStart = spanStart ?? lastOldLine;
    const anchorEnd = spanEnd ?? anchorStart;
    overlays.push({
      startLine: anchorStart,
      endLine: anchorEnd,
      baseText: delLines.join('\n'),
      proposedText: addLines.join('\n'),
    });
  }

  return overlays;
}

/**
 * Classifies each file and binary asset touched by a Proposal as `'added'` (`NEW` / `NEW FIG`),
 * `'deleted'` (`DEL` / `DEL FIG`), or `'modified'` (`MOD` / `UPD FIG`) along with exact line counts.
 */
export function classifyProposalFileChanges(
  proposal: Pick<Proposal, 'status' | 'files_touched' | 'hunks' | 'proposed_assets'>,
  existingFilePaths: ReadonlySet<string>,
): ProposalFileChangeSummary[] {
  const orderedPaths: string[] = [];
  const seen = new Set<string>();
  const addPath = (p: string) => {
    if (p && !seen.has(p)) {
      seen.add(p);
      orderedPaths.push(p);
    }
  };

  const assetsByPath = new Map<string, ProposalAsset>();
  for (const asset of proposal.proposed_assets ?? []) {
    assetsByPath.set(asset.path, asset);
  }

  for (const fp of proposal.files_touched) addPath(fp);
  for (const h of proposal.hunks ?? []) addPath(h.file_path);
  for (const asset of proposal.proposed_assets ?? []) addPath(asset.path);

  const isProposalOpen = proposal.status === 'open' || proposal.status === 'draft';

  return orderedPaths.map((path) => {
    const asset = assetsByPath.get(path);
    if (asset) {
      const changeKind: ProposalFileChangeKind =
        asset.action === 'delete'
          ? 'deleted'
          : isProposalOpen && !existingFilePaths.has(path)
            ? 'added'
            : !existingFilePaths.has(path)
              ? 'added'
              : 'modified';
      return {
        path,
        kind: 'asset',
        changeKind,
        addedLines: 0,
        deletedLines: 0,
        asset,
      };
    }

    const fileHunks = (proposal.hunks ?? []).filter((h) => h.file_path === path);
    let addedLines = 0;
    let deletedLines = 0;

    for (const h of fileHunks) {
      const diff = computeLineDiff(h.base_text, h.proposed_text, h.start_line ?? 1);
      for (const line of diff) {
        if (line.kind === 'add') addedLines += 1;
        else if (line.kind === 'del') deletedLines += 1;
      }
    }

    const allHunksNewFile =
      fileHunks.length > 0 &&
      fileHunks.every(
        (h) =>
          (h.start_line ?? 1) === 1 &&
          normalizeLineEndings(h.base_text).length === 0 &&
          normalizeLineEndings(h.proposed_text).length > 0,
      );

    const allHunksDeletedFile =
      fileHunks.length > 0 &&
      fileHunks.every(
        (h) =>
          normalizeLineEndings(h.base_text).length > 0 &&
          normalizeLineEndings(h.proposed_text).length === 0,
      );

    let changeKind: ProposalFileChangeKind = 'modified';
    if (allHunksNewFile || (isProposalOpen && !existingFilePaths.has(path))) {
      changeKind = 'added';
    } else if (allHunksDeletedFile) {
      changeKind = 'deleted';
    }

    return {
      path,
      kind: 'text',
      changeKind,
      addedLines,
      deletedLines,
    };
  });
}
