import * as Y from 'yjs';

export const TRACK_CHANGES_MAP_NAME = 'trackChanges';
export const LOCAL_TRACK_CHANGE_ORIGIN = 'colatex:local-track-change';

export interface StaleAfterMergeInfo {
  proposalId: string;
  mergedAt: string;
  priorCanonicalText?: string;
}

export interface TrackedChangeRecord {
  id: string;
  kind: 'insert' | 'delete' | 'replace';
  fileId: string;
  filePath: string;
  fromRelPosJson: string;
  toRelPosJson: string;
  deletedText: string;
  insertedText: string;
  authorPrincipalId: string;
  authorName: string;
  authorColor: string;
  createdAt: string;
  updatedAt: string;
  staleAfterMerge?: StaleAfterMergeInfo;
}

export interface TrackedChangeAuthor {
  principalId: string;
  name: string;
  color: string;
}

export interface TrackedChangeFileMeta {
  fileId: string;
  filePath: string;
}

export interface ResolvedTrackedChangePosition {
  from: number;
  to: number;
  line: number;
}

export interface ResolvedTrackedChange extends TrackedChangeRecord {
  from: number;
  to: number;
  line: number;
  targetTextMismatched?: boolean;
}

export type AcceptTrackedChangeResult =
  | { ok: true }
  | { ok: false; reason: 'not_found' | 'stale_target_text' | 'unresolvable_anchor' };

function generateChangeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `tc_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `tc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function clampOffset(offset: number, length: number): number {
  if (!Number.isFinite(offset)) return 0;
  return Math.max(0, Math.min(length, Math.floor(offset)));
}

function encodeRelPos(ytext: Y.Text, offset: number): string {
  const clamped = clampOffset(offset, ytext.length);
  const rel = Y.createRelativePositionFromTypeIndex(ytext, clamped);
  return JSON.stringify(Y.relativePositionToJSON(rel));
}

function decodeRelPos(ydoc: Y.Doc, relPosJson: string): number | null {
  if (!relPosJson) return null;
  try {
    const parsed = JSON.parse(relPosJson);
    const rel = Y.createRelativePositionFromJSON(parsed);
    const abs = Y.createAbsolutePositionFromRelativePosition(rel, ydoc);
    return abs ? abs.index : null;
  } catch {
    return null;
  }
}

export function offsetToLineNumber(text: string, offset: number): number {
  const clamped = clampOffset(offset, text.length);
  let line = 1;
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

export function getTrackChangesMap(ydoc: Y.Doc): Y.Map<TrackedChangeRecord> {
  return ydoc.getMap<TrackedChangeRecord>(TRACK_CHANGES_MAP_NAME);
}

/**
 * Creates a `Y.UndoManager` scoped to local Suggesting Mode edits on
 * `Y.Map('trackChanges')` that automatically clears its undo/redo stacks whenever
 * an accept, reject, promote, or remote transaction deletes or marks a tracked
 * change stale — preventing `Cmd+Z` / `Cmd+Shift+Z` from resurrecting
 * already-accepted or rejected suggestions.
 */
export function createTrackChangesUndoManager(
  ydoc: Y.Doc,
  options?: { captureTimeout?: number },
): { undoManager: Y.UndoManager; destroy: () => void } {
  const trackChangesMap = getTrackChangesMap(ydoc);
  const undoManager = new Y.UndoManager(trackChangesMap, {
    trackedOrigins: new Set([LOCAL_TRACK_CHANGE_ORIGIN]),
    ...(options?.captureTimeout !== undefined ? { captureTimeout: options.captureTimeout } : {}),
  });

  const onAfterTransaction = (tr: Y.Transaction) => {
    if (tr.origin === LOCAL_TRACK_CHANGE_ORIGIN || tr.origin === undoManager) {
      return;
    }
    const changedKeys = (tr.changed as Map<unknown, Set<string | null>>).get(trackChangesMap);
    if (!changedKeys || changedKeys.size === 0) return;

    for (const key of changedKeys) {
      if (
        key !== null &&
        (!trackChangesMap.has(key) || Boolean(trackChangesMap.get(key)?.staleAfterMerge))
      ) {
        undoManager.clear();
        return;
      }
    }
  };

  ydoc.on('afterTransaction', onAfterTransaction);

  return {
    undoManager,
    destroy: () => {
      ydoc.off('afterTransaction', onAfterTransaction);
      undoManager.destroy();
    },
  };
}

export function resolveTrackedChangePositions(
  ydoc: Y.Doc,
  ytext: Y.Text,
  change: TrackedChangeRecord,
): ResolvedTrackedChangePosition | null {
  const rawFrom = decodeRelPos(ydoc, change.fromRelPosJson);
  const rawTo = decodeRelPos(ydoc, change.toRelPosJson);
  if (rawFrom === null || rawTo === null) return null;

  const docLen = ytext.length;
  const from = clampOffset(Math.min(rawFrom, rawTo), docLen);
  const to = clampOffset(Math.max(rawFrom, rawTo), docLen);
  const line = offsetToLineNumber(ytext.toString(), from);

  return { from, to, line };
}

export function listResolvedTrackedChanges(
  ydoc: Y.Doc,
  ytext: Y.Text,
): ResolvedTrackedChange[] {
  const map = getTrackChangesMap(ydoc);
  const text = ytext.toString();
  const docLen = text.length;
  const resolved: ResolvedTrackedChange[] = [];

  map.forEach((change) => {
    if (!change || typeof change.id !== 'string') return;
    const rawFrom = decodeRelPos(ydoc, change.fromRelPosJson);
    const rawTo = decodeRelPos(ydoc, change.toRelPosJson);
    if (rawFrom === null || rawTo === null) return;
    const from = clampOffset(Math.min(rawFrom, rawTo), docLen);
    const to = clampOffset(Math.max(rawFrom, rawTo), docLen);
    const line = offsetToLineNumber(text, from);
    const targetTextMismatched =
      (change.kind === 'delete' || change.kind === 'replace') &&
      text.slice(from, to) !== change.deletedText;
    resolved.push({
      ...change,
      from,
      to,
      line,
      ...(targetTextMismatched ? { targetTextMismatched: true } : {}),
    });
  });

  resolved.sort((a, b) => {
    if (a.from !== b.from) return a.from - b.from;
    if (a.to !== b.to) return a.to - b.to;
    return a.createdAt.localeCompare(b.createdAt);
  });

  return resolved;
}

/**
 * Records a tracked insertion at `pos` without mutating `ytext`.
 * Coalesces seamlessly into an existing open `'insert'` or `'replace'` by the same author
 * anchored at the exact same `to` offset so continuous typing produces 1 clean change.
 */
export function recordTrackedInsertion(
  ydoc: Y.Doc,
  ytext: Y.Text,
  pos: number,
  text: string,
  author: TrackedChangeAuthor,
  fileMeta: TrackedChangeFileMeta,
): TrackedChangeRecord | null {
  if (!text) return null;
  const targetPos = clampOffset(pos, ytext.length);
  const map = getTrackChangesMap(ydoc);
  const now = new Date().toISOString();
  let result: TrackedChangeRecord | null = null;

  ydoc.transact(() => {
    const existing = listResolvedTrackedChanges(ydoc, ytext).find(
      (item) =>
        !item.staleAfterMerge &&
        item.authorPrincipalId === author.principalId &&
        (item.kind === 'insert' || item.kind === 'replace') &&
        item.to === targetPos,
    );

    if (existing) {
      const updated: TrackedChangeRecord = {
        id: existing.id,
        kind: existing.kind,
        fileId: existing.fileId,
        filePath: existing.filePath,
        fromRelPosJson: existing.fromRelPosJson,
        toRelPosJson: existing.toRelPosJson,
        deletedText: existing.deletedText,
        insertedText: existing.insertedText + text,
        authorPrincipalId: existing.authorPrincipalId,
        authorName: author.name,
        authorColor: author.color,
        createdAt: existing.createdAt,
        updatedAt: now,
      };
      map.set(updated.id, updated);
      result = updated;
      return;
    }

    const relPosJson = encodeRelPos(ytext, targetPos);
    const created: TrackedChangeRecord = {
      id: generateChangeId(),
      kind: 'insert',
      fileId: fileMeta.fileId,
      filePath: fileMeta.filePath,
      fromRelPosJson: relPosJson,
      toRelPosJson: relPosJson,
      deletedText: '',
      insertedText: text,
      authorPrincipalId: author.principalId,
      authorName: author.name,
      authorColor: author.color,
      createdAt: now,
      updatedAt: now,
    };
    map.set(created.id, created);
    result = created;
  }, LOCAL_TRACK_CHANGE_ORIGIN);

  return result;
}

export type BackwardTrimUnit = 'char' | 'word' | 'line';

/**
 * Pure helper trimming a newly typed tracked insertion backward by `'char'`, `'word'`
 * (`Option+Backspace` / `Ctrl+Backspace`), or `'line'` (`Cmd+Backspace`).
 */
export function computeBackwardTrimmedText(text: string, unit: BackwardTrimUnit): string {
  if (!text) return '';

  if (unit === 'char') {
    const chars = Array.from(text);
    chars.pop();
    return chars.join('');
  }

  if (unit === 'line') {
    if (text.endsWith('\n')) {
      return text.slice(0, -1);
    }
    const lastNl = text.lastIndexOf('\n');
    return lastNl >= 0 ? text.slice(0, lastNl + 1) : '';
  }

  // unit === 'word'
  if (text.endsWith('\n')) {
    return text.slice(0, -1);
  }

  let i = text.length;
  // 1. Trim trailing horizontal whitespace
  while (i > 0 && (text[i - 1] === ' ' || text[i - 1] === '\t')) {
    i -= 1;
  }
  if (i === 0 || text[i - 1] === '\n') {
    return text.slice(0, i);
  }

  // 2. Trim either a contiguous word run [A-Za-z0-9_]+ or a non-word non-whitespace run
  if (/[A-Za-z0-9_]/.test(text[i - 1])) {
    while (i > 0 && /[A-Za-z0-9_]/.test(text[i - 1])) {
      i -= 1;
    }
  } else {
    while (i > 0 && !/[A-Za-z0-9_ \t\n]/.test(text[i - 1])) {
      i -= 1;
    }
  }

  return text.slice(0, i);
}

export interface TrackedDeletionOutcome {
  record: TrackedChangeRecord | null;
  trimmedOwnInsertion: boolean;
}

/**
 * Trims the same author's open `'insert'` or `'replace'` anchored at `pos` backward by
 * `'char'`, `'word'`, or `'line'`. Deletes the entry if both `deletedText` and `insertedText`
 * become empty, or downgrades `'replace'` back to `'delete'` when `insertedText` empties.
 */
export function trimTrackedInsertionBackward(
  ydoc: Y.Doc,
  ytext: Y.Text,
  pos: number,
  author: TrackedChangeAuthor,
  unit: BackwardTrimUnit = 'char',
): TrackedDeletionOutcome {
  const targetPos = clampOffset(pos, ytext.length);
  const map = getTrackChangesMap(ydoc);
  const now = new Date().toISOString();
  let outcome: TrackedDeletionOutcome = { record: null, trimmedOwnInsertion: false };

  ydoc.transact(() => {
    const ownInsert = listResolvedTrackedChanges(ydoc, ytext).find(
      (item) =>
        !item.staleAfterMerge &&
        item.authorPrincipalId === author.principalId &&
        (item.kind === 'insert' || item.kind === 'replace') &&
        item.insertedText.length > 0 &&
        item.to === targetPos,
    );

    if (!ownInsert) return;

    const nextInserted = computeBackwardTrimmedText(ownInsert.insertedText, unit);
    if (!nextInserted && !ownInsert.deletedText) {
      map.delete(ownInsert.id);
      outcome = { record: null, trimmedOwnInsertion: true };
      return;
    }

    const updated: TrackedChangeRecord = {
      id: ownInsert.id,
      kind: nextInserted
        ? ownInsert.deletedText
          ? 'replace'
          : 'insert'
        : 'delete',
      fileId: ownInsert.fileId,
      filePath: ownInsert.filePath,
      fromRelPosJson: ownInsert.fromRelPosJson,
      toRelPosJson: ownInsert.toRelPosJson,
      deletedText: ownInsert.deletedText,
      insertedText: nextInserted,
      authorPrincipalId: ownInsert.authorPrincipalId,
      authorName: author.name,
      authorColor: author.color,
      createdAt: ownInsert.createdAt,
      updatedAt: now,
    };
    map.set(updated.id, updated);
    outcome = { record: updated, trimmedOwnInsertion: true };
  }, LOCAL_TRACK_CHANGE_ORIGIN);

  return outcome;
}

/**
 * Records a tracked deletion over `[from, to]` without mutating `ytext`.
 * - If backspacing right at `to` of the same author's open `'insert'` / `'replace'` with non-empty
 *   `insertedText`, trims `insertedText` (deleting the record if both deletedText & insertedText become empty).
 * - Otherwise creates or coalesces adjacent/overlapping `'delete'` entries by the same author.
 */
export function recordTrackedDeletion(
  ydoc: Y.Doc,
  ytext: Y.Text,
  from: number,
  to: number,
  author: TrackedChangeAuthor,
  fileMeta: TrackedChangeFileMeta,
): TrackedDeletionOutcome {
  const docText = ytext.toString();
  const start = clampOffset(Math.min(from, to), docText.length);
  const end = clampOffset(Math.max(from, to), docText.length);
  const map = getTrackChangesMap(ydoc);
  const now = new Date().toISOString();

  let outcome: TrackedDeletionOutcome = { record: null, trimmedOwnInsertion: false };

  ydoc.transact(() => {
    const resolved = listResolvedTrackedChanges(ydoc, ytext);

    // 1. Check if user is backspacing inside their own open insertion/replacement at `end`
    if (end - start <= 1) {
      const ownInsert = resolved.find(
        (item) =>
          !item.staleAfterMerge &&
          item.authorPrincipalId === author.principalId &&
          (item.kind === 'insert' || item.kind === 'replace') &&
          item.insertedText.length > 0 &&
          item.to === end,
      );

      if (ownInsert) {
        const nextInserted = ownInsert.insertedText.slice(0, -1);
        if (!nextInserted && !ownInsert.deletedText) {
          map.delete(ownInsert.id);
          outcome = { record: null, trimmedOwnInsertion: true };
          return;
        }
        const updated: TrackedChangeRecord = {
          id: ownInsert.id,
          kind: nextInserted
            ? ownInsert.deletedText
              ? 'replace'
              : 'insert'
            : 'delete',
          fileId: ownInsert.fileId,
          filePath: ownInsert.filePath,
          fromRelPosJson: ownInsert.fromRelPosJson,
          toRelPosJson: ownInsert.toRelPosJson,
          deletedText: ownInsert.deletedText,
          insertedText: nextInserted,
          authorPrincipalId: ownInsert.authorPrincipalId,
          authorName: author.name,
          authorColor: author.color,
          createdAt: ownInsert.createdAt,
          updatedAt: now,
        };
        map.set(updated.id, updated);
        outcome = { record: updated, trimmedOwnInsertion: true };
        return;
      }
    }

    if (end <= start) return;

    // 2. Coalesce adjacent or overlapping delete by same author
    const adjacentDelete = resolved.find(
      (item) =>
        !item.staleAfterMerge &&
        item.authorPrincipalId === author.principalId &&
        item.kind === 'delete' &&
        start <= item.to &&
        end >= item.from,
    );

    if (adjacentDelete) {
      const mergedFrom = Math.min(start, adjacentDelete.from);
      const mergedTo = Math.max(end, adjacentDelete.to);
      const updated: TrackedChangeRecord = {
        id: adjacentDelete.id,
        kind: 'delete',
        fileId: adjacentDelete.fileId,
        filePath: adjacentDelete.filePath,
        fromRelPosJson: encodeRelPos(ytext, mergedFrom),
        toRelPosJson: encodeRelPos(ytext, mergedTo),
        deletedText: docText.slice(mergedFrom, mergedTo),
        insertedText: '',
        authorPrincipalId: adjacentDelete.authorPrincipalId,
        authorName: author.name,
        authorColor: author.color,
        createdAt: adjacentDelete.createdAt,
        updatedAt: now,
      };
      map.set(updated.id, updated);
      outcome = { record: updated, trimmedOwnInsertion: false };
      return;
    }

    // 3. Create new delete record
    const created: TrackedChangeRecord = {
      id: generateChangeId(),
      kind: 'delete',
      fileId: fileMeta.fileId,
      filePath: fileMeta.filePath,
      fromRelPosJson: encodeRelPos(ytext, start),
      toRelPosJson: encodeRelPos(ytext, end),
      deletedText: docText.slice(start, end),
      insertedText: '',
      authorPrincipalId: author.principalId,
      authorName: author.name,
      authorColor: author.color,
      createdAt: now,
      updatedAt: now,
    };
    map.set(created.id, created);
    outcome = { record: created, trimmedOwnInsertion: false };
  }, LOCAL_TRACK_CHANGE_ORIGIN);

  return outcome;
}

/**
 * Records or coalesces a tracked replacement (`deletedText` + `insertedText`) over `[from, to]`.
 */
export function recordTrackedReplacement(
  ydoc: Y.Doc,
  ytext: Y.Text,
  from: number,
  to: number,
  insertedText: string,
  author: TrackedChangeAuthor,
  fileMeta: TrackedChangeFileMeta,
): TrackedChangeRecord | null {
  const docText = ytext.toString();
  const start = clampOffset(Math.min(from, to), docText.length);
  const end = clampOffset(Math.max(from, to), docText.length);

  if (start === end) {
    return recordTrackedInsertion(ydoc, ytext, start, insertedText, author, fileMeta);
  }
  if (!insertedText) {
    return recordTrackedDeletion(ydoc, ytext, start, end, author, fileMeta).record;
  }

  const map = getTrackChangesMap(ydoc);
  const now = new Date().toISOString();
  let result: TrackedChangeRecord | null = null;

  ydoc.transact(() => {
    const existing = listResolvedTrackedChanges(ydoc, ytext).find(
      (item) =>
        !item.staleAfterMerge &&
        item.authorPrincipalId === author.principalId &&
        item.from === start &&
        item.to === end,
    );

    if (existing) {
      const updated: TrackedChangeRecord = {
        id: existing.id,
        kind: 'replace',
        fileId: existing.fileId,
        filePath: existing.filePath,
        fromRelPosJson: existing.fromRelPosJson,
        toRelPosJson: existing.toRelPosJson,
        deletedText: docText.slice(start, end),
        insertedText,
        authorPrincipalId: existing.authorPrincipalId,
        authorName: author.name,
        authorColor: author.color,
        createdAt: existing.createdAt,
        updatedAt: now,
      };
      map.set(updated.id, updated);
      result = updated;
      return;
    }

    const created: TrackedChangeRecord = {
      id: generateChangeId(),
      kind: 'replace',
      fileId: fileMeta.fileId,
      filePath: fileMeta.filePath,
      fromRelPosJson: encodeRelPos(ytext, start),
      toRelPosJson: encodeRelPos(ytext, end),
      deletedText: docText.slice(start, end),
      insertedText,
      authorPrincipalId: author.principalId,
      authorName: author.name,
      authorColor: author.color,
      createdAt: now,
      updatedAt: now,
    };
    map.set(created.id, created);
    result = created;
  }, LOCAL_TRACK_CHANGE_ORIGIN);

  return result;
}

/**
 * Atomically applies a single tracked change directly into `Y.Text('content')`
 * and removes it from `Y.Map('trackChanges')`.
 *
 * Defensive guard: refuses to silently delete text if `change.staleAfterMerge` is set
 * OR if the live span `[from, to]` no longer matches `change.deletedText`.
 */
export function acceptTrackedChange(
  ydoc: Y.Doc,
  ytext: Y.Text,
  changeId: string,
): AcceptTrackedChangeResult {
  const map = getTrackChangesMap(ydoc);
  const existing = map.get(changeId);
  if (!existing) {
    return { ok: false, reason: 'not_found' };
  }
  if (existing.staleAfterMerge) {
    return { ok: false, reason: 'stale_target_text' };
  }

  let result: AcceptTrackedChangeResult = { ok: false, reason: 'not_found' };
  ydoc.transact(() => {
    const change = map.get(changeId);
    if (!change) {
      result = { ok: false, reason: 'not_found' };
      return;
    }
    if (change.staleAfterMerge) {
      result = { ok: false, reason: 'stale_target_text' };
      return;
    }
    const pos = resolveTrackedChangePositions(ydoc, ytext, change);
    if (!pos) {
      result = { ok: false, reason: 'unresolvable_anchor' };
      return;
    }
    if (change.kind === 'delete' || change.kind === 'replace') {
      const liveSlice = ytext.toString().slice(pos.from, pos.to);
      if (liveSlice !== change.deletedText) {
        result = { ok: false, reason: 'stale_target_text' };
        return;
      }
    }
    const delLen = change.kind === 'insert' ? 0 : Math.max(0, pos.to - pos.from);
    if (delLen > 0) {
      ytext.delete(pos.from, delLen);
    }
    if (change.insertedText.length > 0) {
      ytext.insert(pos.from, change.insertedText);
    }
    map.delete(changeId);
    result = { ok: true };
  }, 'track-changes-accept');

  return result;
}

/**
 * Rejects a single tracked change by removing it from `Y.Map('trackChanges')`,
 * leaving `Y.Text('content')` untouched.
 */
export function rejectTrackedChange(ydoc: Y.Doc, changeId: string): boolean {
  const map = getTrackChangesMap(ydoc);
  if (!map.has(changeId)) return false;
  ydoc.transact(() => {
    map.delete(changeId);
  }, 'track-changes-reject');
  return true;
}

/**
 * Atomically accepts all tracked changes in descending document offset order
 * so earlier offsets never shift while later edits are applied.
 */
export function acceptAllTrackedChanges(ydoc: Y.Doc, ytext: Y.Text): number {
  const map = getTrackChangesMap(ydoc);
  let count = 0;

  ydoc.transact(() => {
    const resolved = listResolvedTrackedChanges(ydoc, ytext).sort((a, b) => {
      if (b.from !== a.from) return b.from - a.from;
      return b.to - a.to;
    });

    for (const item of resolved) {
      if (item.staleAfterMerge) continue;
      const currentPos = resolveTrackedChangePositions(ydoc, ytext, item);
      if (!currentPos) continue;
      if (item.kind === 'delete' || item.kind === 'replace') {
        const liveSlice = ytext.toString().slice(currentPos.from, currentPos.to);
        if (liveSlice !== item.deletedText) continue;
      }
      const delLen = item.kind === 'insert' ? 0 : Math.max(0, currentPos.to - currentPos.from);
      if (delLen > 0) {
        ytext.delete(currentPos.from, delLen);
      }
      if (item.insertedText.length > 0) {
        ytext.insert(currentPos.from, item.insertedText);
      }
      map.delete(item.id);
      count += 1;
    }

    // Clean any unresolvable orphaned records if present (never delete staleAfterMerge records)
    const remainingKeys = Array.from(map.keys());
    for (const key of remainingKeys) {
      const rec = map.get(key);
      if (rec && !rec.staleAfterMerge && resolveTrackedChangePositions(ydoc, ytext, rec) === null) {
        map.delete(key);
      }
    }
  }, 'track-changes-accept-all');

  return count;
}

/**
 * Rejects all tracked changes in `Y.Map('trackChanges')`, leaving `Y.Text('content')` untouched.
 */
export function rejectAllTrackedChanges(ydoc: Y.Doc): number {
  const map = getTrackChangesMap(ydoc);
  const keys = Array.from(map.keys());
  if (keys.length === 0) return 0;

  ydoc.transact(() => {
    for (const key of keys) {
      map.delete(key);
    }
  }, 'track-changes-reject-all');

  return keys.length;
}

export interface BuiltProposedTextResult {
  proposedText: string;
  appliedIds: string[];
  count: number;
}

/**
 * Applies all (or selected) tracked changes from `Y.Map('trackChanges')` onto a plain string copy
 * of `canonicalText` in descending offset order (`from` desc, then `to` desc), WITHOUT mutating
 * `Y.Text('content')`. Used for 1-click "Promote Track Changes → Proposal".
 */
export function buildProposedTextFromTrackedChanges(
  canonicalText: string,
  ydoc: Y.Doc,
  ytext: Y.Text,
  changeIds?: string[],
): BuiltProposedTextResult {
  const filterSet = changeIds ? new Set(changeIds) : null;
  const resolved = listResolvedTrackedChanges(ydoc, ytext).filter(
    (item) =>
      !item.staleAfterMerge &&
      !item.targetTextMismatched &&
      (filterSet ? filterSet.has(item.id) : true),
  );

  const sortedDesc = [...resolved].sort((a, b) => {
    if (b.from !== a.from) return b.from - a.from;
    if (b.to !== a.to) return b.to - a.to;
    return b.createdAt.localeCompare(a.createdAt);
  });

  let proposedText = canonicalText;
  const appliedIds: string[] = [];
  let lastAppliedStart = Number.POSITIVE_INFINITY;

  for (const item of sortedDesc) {
    const start = clampOffset(item.from, proposedText.length);
    const end =
      item.kind === 'insert'
        ? start
        : clampOffset(Math.max(item.from, item.to), proposedText.length);
    // Guard against overlapping multi-author ranges corrupting already-applied edits
    if (end > lastAppliedStart) {
      continue;
    }
    if (
      (item.kind === 'delete' || item.kind === 'replace') &&
      proposedText.slice(start, end) !== item.deletedText
    ) {
      continue;
    }
    proposedText =
      proposedText.slice(0, start) + item.insertedText + proposedText.slice(end);
    appliedIds.push(item.id);
    lastAppliedStart = start;
  }

  return {
    proposedText,
    appliedIds,
    count: appliedIds.length,
  };
}

/**
 * Atomically removes a specific set of promoted tracked change IDs from `Y.Map('trackChanges')`.
 */
export function removeTrackedChangesByIds(ydoc: Y.Doc, changeIds: string[]): number {
  if (changeIds.length === 0) return 0;
  const map = getTrackChangesMap(ydoc);
  let removed = 0;

  ydoc.transact(() => {
    for (const id of changeIds) {
      if (map.has(id)) {
        map.delete(id);
        removed += 1;
      }
    }
  }, 'track-changes-promote-clear');

  return removed;
}
