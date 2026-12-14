/**
 * Myers / LCS-based minimal text delta generator for `Git -> CRDT` Y.Text injection.
 * Never replaces the whole document — computes targeted retain / delete / insert ops
 * so remote human cursors, selections, and Y.RelativePosition anchors remain intact.
 */

export type TextOp =
  | { type: 'retain'; count: number }
  | { type: 'delete'; count: number }
  | { type: 'insert'; text: string };

interface DiffChunk<T> {
  type: 'equal' | 'delete' | 'insert';
  items: T[];
}

/**
 * Compute shortest edit script (Myers O(ND) algorithm) over two token sequences.
 * Falls back to prefix/suffix + middle replacement only for pathological huge diffs
 * where D exceeds `maxD` to guarantee bounded latency.
 */
function myersDiff<T>(a: readonly T[], b: readonly T[], maxD = 2000): DiffChunk<T>[] {
  const n = a.length;
  const m = b.length;

  // Trim common prefix and suffix first
  let prefixLen = 0;
  const minLen = Math.min(n, m);
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < n - prefixLen &&
    suffixLen < m - prefixLen &&
    a[n - 1 - suffixLen] === b[m - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const aMid = a.slice(prefixLen, n - suffixLen);
  const bMid = b.slice(prefixLen, m - suffixLen);

  const chunks: DiffChunk<T>[] = [];
  if (prefixLen > 0) {
    chunks.push({ type: 'equal', items: a.slice(0, prefixLen) });
  }

  if (aMid.length === 0 && bMid.length === 0) {
    // Nothing in middle
  } else if (aMid.length === 0) {
    chunks.push({ type: 'insert', items: [...bMid] });
  } else if (bMid.length === 0) {
    chunks.push({ type: 'delete', items: [...aMid] });
  } else {
    const midChunks = myersCore(aMid, bMid, maxD);
    chunks.push(...midChunks);
  }

  if (suffixLen > 0) {
    chunks.push({ type: 'equal', items: a.slice(n - suffixLen) });
  }

  return coalesceChunks(chunks);
}

function myersCore<T>(a: readonly T[], b: readonly T[], maxD: number): DiffChunk<T>[] {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, maxD);
  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      const kIdx = k + offset;
      let x: number;
      if (k === -d || (k !== d && v[kIdx - 1] < v[kIdx + 1])) {
        x = v[kIdx + 1];
      } else {
        x = v[kIdx - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v[kIdx] = x;

      if (x >= n && y >= m) {
        return backtrackMyers(a, b, trace, d, offset);
      }
    }
  }

  // Fallback if edit distance exceeds maxD
  return [
    { type: 'delete', items: [...a] },
    { type: 'insert', items: [...b] },
  ];
}

function backtrackMyers<T>(
  a: readonly T[],
  b: readonly T[],
  trace: Int32Array[],
  dFinal: number,
  offset: number,
): DiffChunk<T>[] {
  let x = a.length;
  let y = b.length;
  const rev: DiffChunk<T>[] = [];

  for (let d = dFinal; d > 0; d--) {
    const v = trace[d];
    const k = x - y;
    const kIdx = k + offset;

    let prevK: number;
    if (k === -d || (k !== d && v[kIdx - 1] < v[kIdx + 1])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }

    const prevX = v[prevK + offset];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      rev.push({ type: 'equal', items: [a[x - 1]] });
      x -= 1;
      y -= 1;
    }

    if (x === prevX) {
      rev.push({ type: 'insert', items: [b[y - 1]] });
      y -= 1;
    } else {
      rev.push({ type: 'delete', items: [a[x - 1]] });
      x -= 1;
    }
  }

  while (x > 0 && y > 0) {
    rev.push({ type: 'equal', items: [a[x - 1]] });
    x -= 1;
    y -= 1;
  }

  rev.reverse();
  return coalesceChunks(rev);
}

function coalesceChunks<T>(chunks: DiffChunk<T>[]): DiffChunk<T>[] {
  const out: DiffChunk<T>[] = [];
  for (const chunk of chunks) {
    if (chunk.items.length === 0) continue;
    const prev = out[out.length - 1];
    if (prev && prev.type === chunk.type) {
      prev.items.push(...chunk.items);
    } else {
      out.push({ type: chunk.type, items: [...chunk.items] });
    }
  }
  return out;
}

function splitLinesPreservingNewlines(text: string): string[] {
  if (!text) return [];
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      lines.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) {
    lines.push(text.slice(start));
  }
  return lines;
}

/**
 * Split a string into word/macro/whitespace/punctuation tokens so word-level refinement
 * preserves LaTeX commands (`\cite`, `\section`) and words as clean units.
 */
function splitWords(text: string): string[] {
  if (!text) return [];
  return text.match(/\\[A-Za-z@]+|\s+|[A-Za-z0-9_]+|./g) ?? [];
}

function pushOp(ops: TextOp[], op: TextOp): void {
  if (op.type === 'retain' && op.count <= 0) return;
  if (op.type === 'delete' && op.count <= 0) return;
  if (op.type === 'insert' && op.text.length === 0) return;

  const prev = ops[ops.length - 1];
  if (prev) {
    if (prev.type === 'retain' && op.type === 'retain') {
      prev.count += op.count;
      return;
    }
    if (prev.type === 'delete' && op.type === 'delete') {
      prev.count += op.count;
      return;
    }
    if (prev.type === 'insert' && op.type === 'insert') {
      prev.text += op.text;
      return;
    }
  }
  ops.push(op);
}

function emitCharTrimmedReplacement(ops: TextOp[], delStr: string, insStr: string): void {
  let prefix = 0;
  const minLen = Math.min(delStr.length, insStr.length);
  while (prefix < minLen && delStr.charCodeAt(prefix) === insStr.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < delStr.length - prefix &&
    suffix < insStr.length - prefix &&
    delStr.charCodeAt(delStr.length - 1 - suffix) === insStr.charCodeAt(insStr.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  if (prefix > 0) pushOp(ops, { type: 'retain', count: prefix });
  const delMid = delStr.length - prefix - suffix;
  const insMid = insStr.slice(prefix, insStr.length - suffix);
  if (delMid > 0) pushOp(ops, { type: 'delete', count: delMid });
  if (insMid.length > 0) pushOp(ops, { type: 'insert', text: insMid });
  if (suffix > 0) pushOp(ops, { type: 'retain', count: suffix });
}

function emitWordRefinedOps(ops: TextOp[], delText: string, insText: string): void {
  const delWords = splitWords(delText);
  const insWords = splitWords(insText);
  const wordChunks = myersDiff(delWords, insWords, 1500);

  let i = 0;
  while (i < wordChunks.length) {
    const chunk = wordChunks[i];
    if (chunk.type === 'equal') {
      pushOp(ops, { type: 'retain', count: chunk.items.join('').length });
      i += 1;
    } else if (
      chunk.type === 'delete' &&
      i + 1 < wordChunks.length &&
      wordChunks[i + 1].type === 'insert'
    ) {
      emitCharTrimmedReplacement(
        ops,
        chunk.items.join(''),
        wordChunks[i + 1].items.join(''),
      );
      i += 2;
    } else if (chunk.type === 'delete') {
      pushOp(ops, { type: 'delete', count: chunk.items.join('').length });
      i += 1;
    } else {
      pushOp(ops, { type: 'insert', text: chunk.items.join('') });
      i += 1;
    }
  }
}

/**
 * Compute minimal retain/delete/insert operations to transform `oldText` into `newText`.
 * Uses line-level Myers diff refined with word-level Myers diff and char prefix/suffix trimming.
 */
export function computeMinimalTextOps(oldText: string, newText: string): TextOp[] {
  if (oldText === newText) {
    return [];
  }
  if (oldText.length === 0) {
    return [{ type: 'insert', text: newText }];
  }
  if (newText.length === 0) {
    return [{ type: 'delete', count: oldText.length }];
  }

  // Fast outer character prefix/suffix trim
  let prefix = 0;
  const minLen = Math.min(oldText.length, newText.length);
  while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldText.length - prefix &&
    suffix < newText.length - prefix &&
    oldText.charCodeAt(oldText.length - 1 - suffix) ===
      newText.charCodeAt(newText.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  const oldMid = oldText.slice(prefix, oldText.length - suffix);
  const newMid = newText.slice(prefix, newText.length - suffix);

  const ops: TextOp[] = [];
  if (prefix > 0) {
    pushOp(ops, { type: 'retain', count: prefix });
  }

  if (oldMid.length === 0) {
    pushOp(ops, { type: 'insert', text: newMid });
  } else if (newMid.length === 0) {
    pushOp(ops, { type: 'delete', count: oldMid.length });
  } else {
    const oldLines = splitLinesPreservingNewlines(oldMid);
    const newLines = splitLinesPreservingNewlines(newMid);

    if (oldLines.length <= 1 && newLines.length <= 1) {
      emitWordRefinedOps(ops, oldMid, newMid);
    } else {
      const lineChunks = myersDiff(oldLines, newLines, 2000);
      let i = 0;
      while (i < lineChunks.length) {
        const chunk = lineChunks[i];
        if (chunk.type === 'equal') {
          pushOp(ops, { type: 'retain', count: chunk.items.join('').length });
          i += 1;
        } else if (
          chunk.type === 'delete' &&
          i + 1 < lineChunks.length &&
          lineChunks[i + 1].type === 'insert'
        ) {
          emitWordRefinedOps(
            ops,
            chunk.items.join(''),
            lineChunks[i + 1].items.join(''),
          );
          i += 2;
        } else if (chunk.type === 'delete') {
          pushOp(ops, { type: 'delete', count: chunk.items.join('').length });
          i += 1;
        } else {
          pushOp(ops, { type: 'insert', text: chunk.items.join('') });
          i += 1;
        }
      }
    }
  }

  // Trim trailing retain ops (not needed when applying to Y.Text)
  while (ops.length > 0 && ops[ops.length - 1].type === 'retain') {
    ops.pop();
  }

  return ops;
}

/**
 * Apply a `TextOp[]` delta to a plain JS string (useful for verification and testing).
 */
export function applyTextOps(oldText: string, ops: readonly TextOp[]): string {
  let cursor = 0;
  let result = '';

  for (const op of ops) {
    if (op.type === 'retain') {
      result += oldText.slice(cursor, cursor + op.count);
      cursor += op.count;
    } else if (op.type === 'delete') {
      cursor += op.count;
    } else {
      result += op.text;
    }
  }

  if (cursor < oldText.length) {
    result += oldText.slice(cursor);
  }

  return result;
}
