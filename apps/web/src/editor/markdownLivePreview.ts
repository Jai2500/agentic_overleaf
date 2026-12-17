import {
  StateEffect,
  StateField,
  type EditorState,
  type Extension,
  type Range,
  type Text,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';

export type FenceLineState = 'none' | 'fence_open' | 'fence_body' | 'fence_close';

export interface FenceLineInfo {
  state: FenceLineState;
  lang?: string;
}

export type MarkdownBlockToken =
  | { kind: 'code_fence_marker'; lang?: string }
  | { kind: 'code_fence_body' }
  | { kind: 'hr'; from: number; to: number }
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; markerFrom: number; markerTo: number }
  | { kind: 'blockquote'; markerFrom: number; markerTo: number }
  | {
      kind: 'task';
      markerFrom: number;
      markerTo: number;
      checkCharOffset: number;
      checked: boolean;
    }
  | { kind: 'bullet'; markerFrom: number; markerTo: number };

export type MarkdownInlineToken =
  | { kind: 'code'; from: number; to: number; contentFrom: number; contentTo: number }
  | {
      kind: 'math_inline';
      from: number;
      to: number;
      contentFrom: number;
      contentTo: number;
      expr: string;
    }
  | {
      kind: 'math_display';
      from: number;
      to: number;
      contentFrom: number;
      contentTo: number;
      expr: string;
    }
  | { kind: 'bold'; from: number; to: number; contentFrom: number; contentTo: number }
  | { kind: 'italic'; from: number; to: number; contentFrom: number; contentTo: number }
  | { kind: 'strike'; from: number; to: number; contentFrom: number; contentTo: number }
  | {
      kind: 'link';
      from: number;
      to: number;
      labelFrom: number;
      labelTo: number;
      url: string;
    };

export interface MultiLineMathBlock {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  expr: string;
}

export type TableColumnAlign = 'left' | 'center' | 'right' | null;

export interface MarkdownTableRow {
  lineNumber: number;
  lineFrom: number;
  cells: string[];
}

export interface MarkdownTableBlock {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  headerLineFrom: number;
  headers: string[];
  alignments: TableColumnAlign[];
  rows: MarkdownTableRow[];
  hasMath: boolean;
}

export interface ParsedMarkdownLine {
  block: MarkdownBlockToken | null;
  inline: MarkdownInlineToken[];
}

export interface MarkdownLivePreviewOptions {
  editable: boolean;
}

// ---- Lazy-loaded KaTeX module + bounded LRU HTML cache ----

export interface KatexRendererLike {
  renderToString: (
    tex: string,
    options?: {
      displayMode?: boolean;
      throwOnError?: boolean;
      strict?: 'ignore' | 'warn' | 'error' | boolean;
      trust?: boolean;
      maxExpand?: number;
      maxSize?: number;
    },
  ) => string;
}

export const MAX_INLINE_PARSE_LINE_LENGTH = 8_192;
export const MAX_LINK_URL_SCAN = 2_048;
export const MAX_KATEX_INLINE_EXPR_LENGTH = 4_096;
export const MAX_KATEX_DISPLAY_EXPR_LENGTH = 8_192;
export const KATEX_CACHE_MAX_BYTES = 4 * 1024 * 1024;
export const MAX_BLOCK_WIDGETS_PER_DOC = 200;
export const MAX_TABLE_WIDGET_ROWS = 100;
export const MAX_TABLE_WIDGET_CELLS = 1_000;
export const MAX_TABLE_KATEX_EXPRESSIONS = 100;

const MAX_LINK_PAREN_DEPTH = 8;

const KATEX_CACHE_MAX = 500;
const katexHtmlCache = new Map<string, string>();
let katexCacheBytes = 0;
let katexInstance: KatexRendererLike | null = null;
let katexLoadPromise: Promise<KatexRendererLike | null> | null = null;
const katexReadyListeners = new Set<() => void>();

function katexEntryBytes(key: string, value: string): number {
  return (key.length + value.length) * 2;
}

export const katexLoadedEffect = StateEffect.define<void>();

/**
 * Lazily imports `katex` and `katex/dist/katex.min.css` ONLY when a `.md`
 * document actually contains math tokens. Zero initial-bundle or `.tex` cost.
 */
export function ensureKatexLoaded(onReady?: () => void): Promise<KatexRendererLike | null> {
  if (katexInstance) {
    return Promise.resolve(katexInstance);
  }
  if (onReady) {
    katexReadyListeners.add(onReady);
  }
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([
      import('katex'),
      import('katex/dist/katex.min.css'),
    ])
      .then(([mod]) => {
        const resolved = (
          (mod as { default?: KatexRendererLike }).default ??
          (mod as unknown as KatexRendererLike)
        );
        katexInstance = resolved;
        const listeners = Array.from(katexReadyListeners);
        katexReadyListeners.clear();
        for (const fn of listeners) {
          try {
            fn();
          } catch {
            // ignore listener errors from unmounted views
          }
        }
        return resolved;
      })
      .catch(() => {
        katexLoadPromise = null;
        return null;
      });
  }
  return katexLoadPromise;
}

/**
 * Renders LaTeX math via KaTeX using strict safe options (`trust: false`,
 * `throwOnError: false`, `maxExpand: 200`, `maxSize: 100`) backed by a bounded
 * 500-entry / 4 MB LRU cache. Returns `null` while KaTeX is still lazy-loading
 * or when `expr` exceeds the per-mode length cap.
 */
export function renderKatexSafe(
  expr: string,
  displayMode: boolean,
  overrideRenderer?: KatexRendererLike | null,
): string | null {
  const maxExprLength = displayMode
    ? MAX_KATEX_DISPLAY_EXPR_LENGTH
    : MAX_KATEX_INLINE_EXPR_LENGTH;
  if (expr.length > maxExprLength) return null;

  const renderer = overrideRenderer !== undefined ? overrideRenderer : katexInstance;
  if (!renderer) return null;

  const cacheKey = `${displayMode ? 'D' : 'I'}:${expr}`;
  if (overrideRenderer === undefined) {
    const cached = katexHtmlCache.get(cacheKey);
    if (cached !== undefined) {
      // Refresh LRU recency
      katexHtmlCache.delete(cacheKey);
      katexHtmlCache.set(cacheKey, cached);
      return cached;
    }
  }

  try {
    const html = renderer.renderToString(expr, {
      displayMode,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      maxExpand: 200,
      maxSize: 100,
    });
    if (overrideRenderer === undefined) {
      const entryBytes = katexEntryBytes(cacheKey, html);
      if (entryBytes <= KATEX_CACHE_MAX_BYTES) {
        while (
          katexHtmlCache.size >= KATEX_CACHE_MAX ||
          (katexHtmlCache.size > 0 && katexCacheBytes + entryBytes > KATEX_CACHE_MAX_BYTES)
        ) {
          const oldestEntry = katexHtmlCache.entries().next().value as
            | [string, string]
            | undefined;
          if (!oldestEntry) break;
          katexHtmlCache.delete(oldestEntry[0]);
          katexCacheBytes = Math.max(
            0,
            katexCacheBytes - katexEntryBytes(oldestEntry[0], oldestEntry[1]),
          );
        }
        katexHtmlCache.set(cacheKey, html);
        katexCacheBytes += entryBytes;
      }
    }
    return html;
  } catch {
    return null;
  }
}

export function clearKatexRenderCache(): void {
  katexHtmlCache.clear();
  katexCacheBytes = 0;
}

export function getKatexRenderCacheStats(): { entries: number; bytes: number } {
  return { entries: katexHtmlCache.size, bytes: katexCacheBytes };
}

const OPEN_FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/;
const HR_RE = /^[ \t]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const HEADING_RE = /^([ \t]{0,3})(#{1,6})([ \t]+)(.*)$/;
const BLOCKQUOTE_RE = /^([ \t]{0,3})((?:>[ \t]?)+)(.*)$/;
const TASK_RE = /^([ \t]*)([-*+])[ \t]+\[([ xX])\]([ \t]+)(.*)$/;
const BULLET_RE = /^([ \t]*)([-*+])([ \t]+)(.*)$/;
const MULTILINE_MATH_OPEN_RE = /^[ \t]*\$\$(.*)$/;

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9]/.test(ch));
}

function isDigitChar(ch: string | undefined): boolean {
  return Boolean(ch && ch >= '0' && ch <= '9');
}

function findUnescapedDoubleDollar(text: string, fromIndex = 0, endOffset = text.length): number {
  for (let i = fromIndex; i < endOffset - 1; i += 1) {
    if (text[i] === '\\') {
      i += 1;
      continue;
    }
    if (text[i] === '$' && text[i + 1] === '$') {
      return i;
    }
  }
  return -1;
}

interface LineScanMemo {
  noCodeCloser: Set<number>;
  noDisplayMath: boolean;
  noInlineMath: boolean;
  noCloseBracket: boolean;
  noCloseParen: boolean;
  noBoldStar: boolean;
  noBoldUnderscore: boolean;
  noStrike: boolean;
  noItalicStar: boolean;
  noItalicUnderscore: boolean;
}

function createLineScanMemo(): LineScanMemo {
  return {
    noCodeCloser: new Set<number>(),
    noDisplayMath: false,
    noInlineMath: false,
    noCloseBracket: false,
    noCloseParen: false,
    noBoldStar: false,
    noBoldUnderscore: false,
    noStrike: false,
    noItalicStar: false,
    noItalicUnderscore: false,
  };
}

function matchInlineCodeSpan(
  text: string,
  start: number,
  endOffset: number,
  memo?: LineScanMemo,
): { to: number; contentFrom: number; contentTo: number } | null {
  if (text[start] !== '`') return null;
  let tickEnd = start;
  while (tickEnd < endOffset && text[tickEnd] === '`') tickEnd += 1;
  const tickLen = tickEnd - start;
  if (memo?.noCodeCloser.has(tickLen)) return null;
  const delim = '`'.repeat(tickLen);

  let searchFrom = tickEnd;
  while (searchFrom < endOffset) {
    const candidate = text.indexOf(delim, searchFrom);
    if (candidate === -1 || candidate + tickLen > endOffset) break;
    const beforeOk = candidate === start || text[candidate - 1] !== '`';
    const afterOk =
      candidate + tickLen >= endOffset || text[candidate + tickLen] !== '`';
    if (beforeOk && afterOk) {
      if (candidate > tickEnd) {
        return { to: candidate + tickLen, contentFrom: tickEnd, contentTo: candidate };
      }
      return null;
    }
    searchFrom = candidate + 1;
  }
  memo?.noCodeCloser.add(tickLen);
  return null;
}

function matchDisplayMathSpan(
  text: string,
  start: number,
  endOffset: number,
  memo?: LineScanMemo,
): { to: number; contentFrom: number; contentTo: number; expr: string } | null {
  if (start + 1 >= endOffset || text[start] !== '$' || text[start + 1] !== '$') return null;
  if (memo?.noDisplayMath) return null;
  const closeIdx = findUnescapedDoubleDollar(text, start + 2, endOffset);
  if (closeIdx === -1) {
    if (memo) memo.noDisplayMath = true;
    return null;
  }
  if (closeIdx > start + 2) {
    const expr = text.slice(start + 2, closeIdx).trim();
    if (expr.length > 0) {
      return {
        to: closeIdx + 2,
        contentFrom: start + 2,
        contentTo: closeIdx,
        expr,
      };
    }
  }
  return null;
}

function matchInlineMathSpan(
  text: string,
  start: number,
  endOffset: number,
  memo?: LineScanMemo,
): { to: number; contentFrom: number; contentTo: number; expr: string } | null {
  if (text[start] !== '$' || (start + 1 < endOffset && text[start + 1] === '$')) return null;
  const nextCh = start + 1 < endOffset ? text[start + 1] : undefined;
  if (!nextCh || nextCh === ' ' || nextCh === '\t') return null;
  if (memo?.noInlineMath) return null;

  for (let j = start + 1; j < endOffset; j += 1) {
    if (text[j] === '\\') {
      j += 1;
      continue;
    }
    if (text[j] === '$') {
      if (j + 1 < endOffset && text[j + 1] === '$') {
        j += 1;
        continue;
      }
      const prevCh = text[j - 1];
      const afterCh = j + 1 < endOffset ? text[j + 1] : text[j + 1];
      if (prevCh !== ' ' && prevCh !== '\t' && !isDigitChar(afterCh)) {
        const expr = text.slice(start + 1, j);
        if (expr.trim().length > 0) {
          return {
            to: j + 1,
            contentFrom: start + 1,
            contentTo: j,
            expr,
          };
        }
        return null;
      }
    }
  }
  if (memo) memo.noInlineMath = true;
  return null;
}

function skipAtomicSpan(
  text: string,
  index: number,
  endOffset: number,
  memo?: LineScanMemo,
): number {
  const ch = text[index];
  if (ch === '`') {
    const code = matchInlineCodeSpan(text, index, endOffset, memo);
    if (code) return code.to;
    let tickEnd = index;
    while (tickEnd < endOffset && text[tickEnd] === '`') tickEnd += 1;
    return tickEnd;
  }
  if (ch === '$') {
    if (index + 1 < endOffset && text[index + 1] === '$') {
      const dm = matchDisplayMathSpan(text, index, endOffset, memo);
      if (dm) return dm.to;
    } else {
      const im = matchInlineMathSpan(text, index, endOffset, memo);
      if (im) return im.to;
    }
  }
  return -1;
}

export function isSafeMarkdownLinkUrl(url: string): boolean {
  return /^https?:\/\/[^\s]+$/i.test(url.trim());
}

/**
 * Computes CommonMark fenced code block states (` ``` ` / `~~~`) up to `maxLine`
 * so visible ranges always know whether they lie inside a fenced code block.
 */
export function computeFenceStates(
  lineCount: number,
  getLineText: (lineNumber: number) => string,
  maxLine = lineCount,
): Map<number, FenceLineInfo> {
  const states = new Map<number, FenceLineInfo>();
  const limit = Math.min(lineCount, maxLine);
  let activeFence: { char: '`' | '~'; length: number } | null = null;

  for (let ln = 1; ln <= limit; ln += 1) {
    const text = getLineText(ln);
    if (!activeFence) {
      const openMatch = OPEN_FENCE_RE.exec(text);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2] ?? '';
        const char = marker[0] as '`' | '~';
        // CommonMark: backtick fence info strings may not contain backticks
        if (char === '`' && info.includes('`')) {
          states.set(ln, { state: 'none' });
          continue;
        }
        activeFence = { char, length: marker.length };
        const lang = info.trim().split(/\s+/)[0] || undefined;
        states.set(ln, { state: 'fence_open', lang });
      } else {
        states.set(ln, { state: 'none' });
      }
    } else {
      const closeMatch = CLOSE_FENCE_RE.exec(text);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFence.char &&
        closeMatch[1].length >= activeFence.length
      ) {
        states.set(ln, { state: 'fence_close' });
        activeFence = null;
      } else {
        states.set(ln, { state: 'fence_body' });
      }
    }
  }

  return states;
}

/**
 * Scans multi-line `$$...\n...$$` display math blocks outside fenced code blocks.
 * Single-line `$$...$$` expressions are excluded here so they stay in the ViewPlugin.
 */
export function findMultiLineMathBlocks(
  lineCount: number,
  getLine: (lineNumber: number) => { from: number; to: number; text: string },
  fenceStates?: Map<number, FenceLineInfo>,
): MultiLineMathBlock[] {
  const resolvedFences =
    fenceStates ?? computeFenceStates(lineCount, (ln) => getLine(ln).text, lineCount);
  const blocks: MultiLineMathBlock[] = [];

  for (let ln = 1; ln <= lineCount; ln += 1) {
    if ((resolvedFences.get(ln)?.state ?? 'none') !== 'none') continue;
    const openLine = getLine(ln);
    const openMatch = MULTILINE_MATH_OPEN_RE.exec(openLine.text);
    if (!openMatch) continue;

    const afterOpen = openMatch[1] ?? '';
    // If another unescaped `$$` appears on the same line, it's single-line display math
    if (findUnescapedDoubleDollar(afterOpen, 0) !== -1) continue;

    const bodyParts: string[] = [];
    if (afterOpen.trim().length > 0) {
      bodyParts.push(afterOpen);
    }

    let closedAt = -1;
    let stoppedAtFenceLine = -1;
    for (let j = ln + 1; j <= lineCount; j += 1) {
      if ((resolvedFences.get(j)?.state ?? 'none') !== 'none') {
        stoppedAtFenceLine = j;
        break;
      }
      const curLine = getLine(j);
      const closeIdx = findUnescapedDoubleDollar(curLine.text, 0);
      if (closeIdx !== -1 && curLine.text.slice(closeIdx + 2).trim().length === 0) {
        const beforeClose = curLine.text.slice(0, closeIdx);
        if (beforeClose.trim().length > 0) {
          bodyParts.push(beforeClose);
        }
        closedAt = j;
        break;
      }
      bodyParts.push(curLine.text);
    }

    if (closedAt !== -1) {
      const expr = bodyParts.join('\n').trim();
      if (expr.length > 0) {
        const endLineObj = getLine(closedAt);
        blocks.push({
          from: openLine.from,
          to: endLineObj.to,
          startLine: ln,
          endLine: closedAt,
          expr,
        });
      }
      ln = closedAt;
    } else if (stoppedAtFenceLine !== -1) {
      // No closing `$$` existed before the fence; advance past scanned lines for O(Lines) bound
      ln = stoppedAtFenceLine;
    } else {
      // Reached EOF without finding any closing `$$`; no later opening can close either
      break;
    }
  }

  return blocks;
}

/**
 * Splits a GFM Markdown table row into trimmed cells, respecting optional outer
 * pipes, escaped `\|`, and pipes inside inline code spans (`` `a|b` ``) or
 * math expressions (`$|x|$`). Returns `[]` if the line has no unescaped `|`
 * outside atomic spans.
 */
export function splitTableRowCells(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > MAX_INLINE_PARSE_LINE_LENGTH) return [];

  const memo = createLineScanMemo();
  const pipePositions: number[] = [];
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '\\' && i + 1 < trimmed.length) {
      i += 1;
      continue;
    }
    if (ch === '`' || ch === '$') {
      const skipTo = skipAtomicSpan(trimmed, i, trimmed.length, memo);
      if (skipTo !== -1) {
        i = skipTo - 1;
        continue;
      }
    }
    if (ch === '|') {
      pipePositions.push(i);
    }
  }

  if (pipePositions.length === 0) return [];

  const hasLeadingPipe = pipePositions[0] === 0;
  const hasTrailingPipe =
    pipePositions.length > 0 && pipePositions[pipePositions.length - 1] === trimmed.length - 1;

  const start = hasLeadingPipe ? 1 : 0;
  const end = hasTrailingPipe && trimmed.length > 1 ? trimmed.length - 1 : trimmed.length;
  const innerPipes = pipePositions.filter((pos) => pos >= start && pos < end);

  const cells: string[] = [];
  let segStart = start;
  for (const p of innerPipes) {
    cells.push(trimmed.slice(segStart, p).trim().replace(/\\\|/g, '|'));
    segStart = p + 1;
  }
  cells.push(trimmed.slice(segStart, end).trim().replace(/\\\|/g, '|'));
  return cells;
}

const TABLE_DELIMITER_CELL_RE = /^(:?)-+(:?)$/;

function parseTableDelimiterRow(line: string): TableColumnAlign[] | null {
  const cells = splitTableRowCells(line);
  if (cells.length === 0) return null;
  const alignments: TableColumnAlign[] = [];
  for (const cell of cells) {
    const m = TABLE_DELIMITER_CELL_RE.exec(cell);
    if (!m) return null;
    const leftColon = m[1] === ':';
    const rightColon = m[2] === ':';
    if (leftColon && rightColon) {
      alignments.push('center');
    } else if (rightColon) {
      alignments.push('right');
    } else if (leftColon) {
      alignments.push('left');
    } else {
      alignments.push(null);
    }
  }
  return alignments;
}

function cellContainsMath(cell: string): boolean {
  const first = cell.indexOf('$');
  if (first === -1) return false;
  return cell.indexOf('$', first + 1) !== -1;
}

/**
 * Scans GFM pipe tables outside fenced code blocks and multi-line display-math blocks.
 */
export function findMarkdownTables(
  lineCount: number,
  getLine: (lineNumber: number) => { from: number; to: number; text: string },
  fenceStates?: Map<number, FenceLineInfo>,
  mathBlocks?: MultiLineMathBlock[],
): MarkdownTableBlock[] {
  const resolvedFences =
    fenceStates ?? computeFenceStates(lineCount, (ln) => getLine(ln).text, lineCount);
  const resolvedMath =
    mathBlocks ?? findMultiLineMathBlocks(lineCount, getLine, resolvedFences);

  // Pre-build O(Lines) exclusion mask so checking fence/math membership is O(1) per line
  const excludedMask = new Uint8Array(lineCount + 1);
  for (let ln = 1; ln <= lineCount; ln += 1) {
    if ((resolvedFences.get(ln)?.state ?? 'none') !== 'none') {
      excludedMask[ln] = 1;
    }
  }
  for (const m of resolvedMath) {
    const start = Math.max(1, m.startLine);
    const end = Math.min(lineCount, m.endLine);
    for (let ln = start; ln <= end; ln += 1) {
      excludedMask[ln] = 1;
    }
  }
  const isExcludedLine = (ln: number): boolean => excludedMask[ln] === 1;

  const tables: MarkdownTableBlock[] = [];

  for (let ln = 1; ln < lineCount; ln += 1) {
    if (isExcludedLine(ln) || isExcludedLine(ln + 1)) continue;

    const headerLine = getLine(ln);
    const delimLine = getLine(ln + 1);
    if (
      !headerLine.text.trim() ||
      HEADING_RE.test(headerLine.text) ||
      BLOCKQUOTE_RE.test(headerLine.text)
    ) {
      continue;
    }

    const alignments = parseTableDelimiterRow(delimLine.text);
    if (!alignments) continue;

    const headers = splitTableRowCells(headerLine.text);
    if (headers.length === 0 || headers.length !== alignments.length) continue;

    const rows: MarkdownTableRow[] = [];
    let endLine = ln + 1;
    let hasMath = headers.some(cellContainsMath);

    for (let j = ln + 2; j <= lineCount; j += 1) {
      if (isExcludedLine(j)) break;
      const rowLine = getLine(j);
      const trimmed = rowLine.text.trim();
      if (
        !trimmed ||
        HEADING_RE.test(rowLine.text) ||
        BLOCKQUOTE_RE.test(rowLine.text) ||
        HR_RE.test(rowLine.text)
      ) {
        break;
      }
      const rawCells = splitTableRowCells(rowLine.text);
      if (rawCells.length === 0) break;

      const normalizedCells: string[] = [];
      for (let c = 0; c < alignments.length; c += 1) {
        const val = rawCells[c] ?? '';
        if (!hasMath && cellContainsMath(val)) hasMath = true;
        normalizedCells.push(val);
      }
      rows.push({
        lineNumber: j,
        lineFrom: rowLine.from,
        cells: normalizedCells,
      });
      endLine = j;
    }

    const endLineObj = getLine(endLine);
    tables.push({
      from: headerLine.from,
      to: endLineObj.to,
      startLine: ln,
      endLine,
      headerLineFrom: headerLine.from,
      headers,
      alignments,
      rows,
      hasMath,
    });
    ln = endLine;
  }

  return tables;
}

const MAX_INLINE_NESTING_DEPTH = 4;

/**
 * Scans inline Markdown formatting & single-line math tokens on `[startOffset, endOffset)`.
 * Recursively parses inside container spans (`bold`, `italic`, `strike`, `link`, capped at
 * `depth < 4`) so math (`$...$`), inline code, and nested emphasis render inside formatted text,
 * while keeping leaf spans (`code`, `math_inline`, `math_display`) strictly atomic and skipping
 * over atomic spans when locating closing container delimiters.
 */
export function parseMarkdownInline(
  text: string,
  startOffset = 0,
  endOffset = text.length,
  depth = 0,
): MarkdownInlineToken[] {
  const tokens: MarkdownInlineToken[] = [];
  const len = Math.min(text.length, endOffset);
  if (depth === 0 && len - startOffset > MAX_INLINE_PARSE_LINE_LENGTH) {
    return tokens;
  }

  const memo = createLineScanMemo();
  let i = startOffset;

  while (i < len) {
    const ch = text[i];

    // Escaped character: skip next character (respects `\$`, `\*`, `` \` ``, etc.)
    if (ch === '\\' && i + 1 < len) {
      i += 2;
      continue;
    }

    // Inline code span: `...` (atomic leaf)
    if (ch === '`') {
      const code = matchInlineCodeSpan(text, i, len, memo);
      if (code) {
        tokens.push({
          kind: 'code',
          from: i,
          to: code.to,
          contentFrom: code.contentFrom,
          contentTo: code.contentTo,
        });
        i = code.to;
        continue;
      }
      while (i < len && text[i] === '`') i += 1;
      continue;
    }

    // Single-line display math: $$...$$ (atomic leaf)
    if (ch === '$' && i + 1 < len && text[i + 1] === '$') {
      const dm = matchDisplayMathSpan(text, i, len, memo);
      if (dm) {
        tokens.push({
          kind: 'math_display',
          from: i,
          to: dm.to,
          contentFrom: dm.contentFrom,
          contentTo: dm.contentTo,
          expr: dm.expr,
        });
        i = dm.to;
        continue;
      }
      i += 2;
      continue;
    }

    // Inline math: $...$ (atomic leaf; Pandoc/Obsidian rules avoid currency false positives)
    if (ch === '$' && (i + 1 >= len || text[i + 1] !== '$')) {
      const im = matchInlineMathSpan(text, i, len, memo);
      if (im) {
        tokens.push({
          kind: 'math_inline',
          from: i,
          to: im.to,
          contentFrom: im.contentFrom,
          contentTo: im.contentTo,
          expr: im.expr,
        });
        i = im.to;
        continue;
      }
    }

    // Inline link: [label](url) (skip image syntax `![alt](src)`)
    if (ch === '[' && !memo.noCloseBracket && (i === 0 || text[i - 1] !== '!')) {
      let closeBracket = -1;
      let hitNestedOpen = false;
      for (let j = i + 1; j < len; j += 1) {
        if (text[j] === '\\') {
          j += 1;
          continue;
        }
        if (text[j] === '`' || text[j] === '$') {
          const skipTo = skipAtomicSpan(text, j, len, memo);
          if (skipTo !== -1) {
            j = skipTo - 1;
            continue;
          }
        }
        if (text[j] === '[') {
          hitNestedOpen = true;
          break;
        }
        if (text[j] === ']') {
          closeBracket = j;
          break;
        }
      }
      if (closeBracket === -1 && !hitNestedOpen) {
        memo.noCloseBracket = true;
      }
      if (
        !memo.noCloseParen &&
        closeBracket > i + 1 &&
        closeBracket + 1 < len &&
        text[closeBracket + 1] === '('
      ) {
        let closeParen = -1;
        let parenDepth = 0;
        let hitWhitespace = false;
        let hitDepthCap = false;
        let sawCloseParen = false;
        const urlScanLimit = Math.min(len, closeBracket + 2 + MAX_LINK_URL_SCAN);
        for (let j = closeBracket + 2; j < urlScanLimit; j += 1) {
          const c = text[j];
          if (c === '\\') {
            j += 1;
            continue;
          }
          if (c === ' ' || c === '\t') {
            hitWhitespace = true;
            break;
          }
          if (c === '(') {
            parenDepth += 1;
            if (parenDepth > MAX_LINK_PAREN_DEPTH) {
              hitDepthCap = true;
              break;
            }
          } else if (c === ')') {
            sawCloseParen = true;
            if (parenDepth === 0) {
              closeParen = j;
              break;
            }
            parenDepth -= 1;
          }
        }
        if (
          closeParen === -1 &&
          !hitWhitespace &&
          !hitDepthCap &&
          !sawCloseParen &&
          urlScanLimit === len
        ) {
          memo.noCloseParen = true;
        }
        if (closeParen > closeBracket + 2) {
          const url = text.slice(closeBracket + 2, closeParen).trim();
          if (url.length > 0) {
            tokens.push({
              kind: 'link',
              from: i,
              to: closeParen + 1,
              labelFrom: i + 1,
              labelTo: closeBracket,
              url,
            });
            if (depth < MAX_INLINE_NESTING_DEPTH) {
              tokens.push(...parseMarkdownInline(text, i + 1, closeBracket, depth + 1));
            }
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // Bold: **text** or __text__
    if (
      i + 1 < len &&
      ((ch === '*' && text[i + 1] === '*' && !memo.noBoldStar) ||
        (ch === '_' && text[i + 1] === '_' && !memo.noBoldUnderscore))
    ) {
      const wordBoundOk = ch === '*' || !isWordChar(text[i - 1]);
      if (wordBoundOk && i + 2 < len && text[i + 2] !== ' ' && text[i + 2] !== '\t') {
        let closeIdx = -1;
        for (let j = i + 2; j < len - 1; j += 1) {
          if (text[j] === '\\') {
            j += 1;
            continue;
          }
          if (text[j] === '`' || text[j] === '$') {
            const skipTo = skipAtomicSpan(text, j, len, memo);
            if (skipTo !== -1) {
              j = skipTo - 1;
              continue;
            }
          }
          if (text[j] === ch && text[j + 1] === ch) {
            const prevChar = text[j - 1];
            const afterChar = j + 2 < len ? text[j + 2] : text[j + 2];
            const trailingBoundOk = ch === '*' || !isWordChar(afterChar);
            if (j > i + 2 && prevChar !== ' ' && prevChar !== '\t' && trailingBoundOk) {
              closeIdx = j;
              break;
            }
          }
        }
        if (closeIdx !== -1) {
          tokens.push({
            kind: 'bold',
            from: i,
            to: closeIdx + 2,
            contentFrom: i + 2,
            contentTo: closeIdx,
          });
          if (depth < MAX_INLINE_NESTING_DEPTH) {
            tokens.push(...parseMarkdownInline(text, i + 2, closeIdx, depth + 1));
          }
          i = closeIdx + 2;
          continue;
        }
        if (ch === '*') memo.noBoldStar = true;
        else memo.noBoldUnderscore = true;
      }
    }

    // Strikethrough: ~~text~~
    if (i + 1 < len && ch === '~' && text[i + 1] === '~' && !memo.noStrike) {
      if (i + 2 < len && text[i + 2] !== ' ' && text[i + 2] !== '\t') {
        let closeIdx = -1;
        for (let j = i + 2; j < len - 1; j += 1) {
          if (text[j] === '\\') {
            j += 1;
            continue;
          }
          if (text[j] === '`' || text[j] === '$') {
            const skipTo = skipAtomicSpan(text, j, len, memo);
            if (skipTo !== -1) {
              j = skipTo - 1;
              continue;
            }
          }
          if (text[j] === '~' && text[j + 1] === '~') {
            const prevChar = text[j - 1];
            if (j > i + 2 && prevChar !== ' ' && prevChar !== '\t') {
              closeIdx = j;
              break;
            }
          }
        }
        if (closeIdx !== -1) {
          tokens.push({
            kind: 'strike',
            from: i,
            to: closeIdx + 2,
            contentFrom: i + 2,
            contentTo: closeIdx,
          });
          if (depth < MAX_INLINE_NESTING_DEPTH) {
            tokens.push(...parseMarkdownInline(text, i + 2, closeIdx, depth + 1));
          }
          i = closeIdx + 2;
          continue;
        }
        memo.noStrike = true;
      }
    }

    // Italic: *text* or _text_
    if (
      (ch === '*' && !memo.noItalicStar && (i + 1 >= len || text[i + 1] !== '*')) ||
      (ch === '_' && !memo.noItalicUnderscore && (i + 1 >= len || text[i + 1] !== '_'))
    ) {
      const wordBoundOk = ch === '*' || !isWordChar(text[i - 1]);
      if (wordBoundOk && i + 1 < len && text[i + 1] !== ' ' && text[i + 1] !== '\t') {
        let closeIdx = -1;
        for (let j = i + 1; j < len; j += 1) {
          if (text[j] === '\\') {
            j += 1;
            continue;
          }
          if (text[j] === '`' || text[j] === '$') {
            const skipTo = skipAtomicSpan(text, j, len, memo);
            if (skipTo !== -1) {
              j = skipTo - 1;
              continue;
            }
          }
          if (text[j] === ch && (j + 1 >= len || text[j + 1] !== ch) && text[j - 1] !== ch) {
            const prevChar = text[j - 1];
            const afterChar = j + 1 < len ? text[j + 1] : text[j + 1];
            const trailingBoundOk = ch === '*' || !isWordChar(afterChar);
            if (j > i + 1 && prevChar !== ' ' && prevChar !== '\t' && trailingBoundOk) {
              closeIdx = j;
              break;
            }
          }
        }
        if (closeIdx !== -1) {
          tokens.push({
            kind: 'italic',
            from: i,
            to: closeIdx + 1,
            contentFrom: i + 1,
            contentTo: closeIdx,
          });
          if (depth < MAX_INLINE_NESTING_DEPTH) {
            tokens.push(...parseMarkdownInline(text, i + 1, closeIdx, depth + 1));
          }
          i = closeIdx + 1;
          continue;
        }
        if (ch === '*') memo.noItalicStar = true;
        else memo.noItalicUnderscore = true;
      }
    }

    i += 1;
  }

  return tokens;
}

/**
 * Parses a single Markdown line given its precomputed fence state.
 */
export function parseMarkdownLine(
  text: string,
  fenceInfo: FenceLineInfo = { state: 'none' },
): ParsedMarkdownLine {
  if (fenceInfo.state === 'fence_open' || fenceInfo.state === 'fence_close') {
    return {
      block: { kind: 'code_fence_marker', lang: fenceInfo.lang },
      inline: [],
    };
  }
  if (fenceInfo.state === 'fence_body') {
    return {
      block: { kind: 'code_fence_body' },
      inline: [],
    };
  }

  // Horizontal rule (must check before bullets since `---` and `***` start with `-`/`*`)
  if (HR_RE.test(text)) {
    return {
      block: { kind: 'hr', from: 0, to: text.length },
      inline: [],
    };
  }

  // ATX Headings (# .. ######)
  const headingMatch = HEADING_RE.exec(text);
  if (headingMatch) {
    const indentLen = headingMatch[1].length;
    const hashesLen = headingMatch[2].length as 1 | 2 | 3 | 4 | 5 | 6;
    const spaceLen = headingMatch[3].length;
    const markerTo = indentLen + hashesLen + spaceLen;
    return {
      block: {
        kind: 'heading',
        level: hashesLen,
        markerFrom: indentLen,
        markerTo,
      },
      inline: parseMarkdownInline(text, markerTo),
    };
  }

  // Blockquotes (> )
  const quoteMatch = BLOCKQUOTE_RE.exec(text);
  if (quoteMatch) {
    const indentLen = quoteMatch[1].length;
    const markerTo = indentLen + quoteMatch[2].length;
    return {
      block: {
        kind: 'blockquote',
        markerFrom: indentLen,
        markerTo,
      },
      inline: parseMarkdownInline(text, markerTo),
    };
  }

  // Task list checkboxes (- [ ] / - [x])
  const taskMatch = TASK_RE.exec(text);
  if (taskMatch) {
    const indentLen = taskMatch[1].length;
    const bracketOpen = text.indexOf('[', indentLen + 1);
    const checked = taskMatch[3] === 'x' || taskMatch[3] === 'X';
    const markerTo = bracketOpen + 3; // includes `]`
    return {
      block: {
        kind: 'task',
        markerFrom: indentLen,
        markerTo,
        checkCharOffset: bracketOpen + 1,
        checked,
      },
      inline: parseMarkdownInline(text, markerTo + taskMatch[4].length),
    };
  }

  // Unordered bullet (- / * / +)
  const bulletMatch = BULLET_RE.exec(text);
  if (bulletMatch) {
    const indentLen = bulletMatch[1].length;
    const markerTo = indentLen + 1;
    return {
      block: {
        kind: 'bullet',
        markerFrom: indentLen,
        markerTo,
      },
      inline: parseMarkdownInline(text, markerTo + bulletMatch[3].length),
    };
  }

  return {
    block: null,
    inline: parseMarkdownInline(text, 0),
  };
}

/**
 * Returns true if any active selection range overlaps `[rangeFrom, rangeTo]`.
 */
export function isLineTouchedBySelection(
  rangeFrom: number,
  rangeTo: number,
  selectionRanges: ReadonlyArray<{ from: number; to: number }>,
): boolean {
  for (const r of selectionRanges) {
    if (r.from <= rangeTo && r.to >= rangeFrom) {
      return true;
    }
  }
  return false;
}

class HrWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }

  override toDOM(): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'cx-md-hr-wrap';
    const hr = document.createElement('hr');
    hr.className = 'cx-md-hr';
    wrap.appendChild(hr);
    return wrap;
  }
}

class BulletWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }

  override toDOM(): HTMLElement {
    const dot = document.createElement('span');
    dot.className = 'cx-md-bullet';
    dot.setAttribute('aria-hidden', 'true');
    dot.textContent = '•';
    return dot;
  }
}

class CodeFenceLangWidget extends WidgetType {
  constructor(private readonly lang: string) {
    super();
  }

  override eq(other: CodeFenceLangWidget): boolean {
    return this.lang === other.lang;
  }

  override toDOM(): HTMLElement {
    const badge = document.createElement('span');
    badge.className = 'cx-md-code-lang';
    badge.textContent = this.lang;
    return badge;
  }
}

export class KatexMathWidget extends WidgetType {
  constructor(
    private readonly expr: string,
    private readonly displayMode: boolean,
    private readonly html: string,
    private readonly isMultiLineBlock = false,
  ) {
    super();
  }

  override eq(other: KatexMathWidget): boolean {
    return (
      this.expr === other.expr &&
      this.displayMode === other.displayMode &&
      this.html === other.html &&
      this.isMultiLineBlock === other.isMultiLineBlock
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const isMultiLine = this.displayMode && this.isMultiLineBlock;
    const el = document.createElement(isMultiLine ? 'div' : 'span');
    el.className = this.displayMode ? 'cx-md-math-block' : 'cx-md-math-inline';
    el.setAttribute('data-md-math', this.displayMode ? 'display' : 'inline');
    el.title = 'Click to edit LaTeX math';
    el.innerHTML = this.html;

    if (isMultiLine) {
      el.addEventListener('mousedown', (ev) => {
        ev.preventDefault();
        let domPos = -1;
        try {
          domPos = view.posAtDOM(el);
        } catch {
          domPos = -1;
        }
        const anchor = resolveDynamicBlockClickAnchor(view.state, 'math', domPos);
        if (anchor === null) return;
        view.dispatch({
          selection: { anchor },
          scrollIntoView: true,
        });
        view.focus();
      });
    }
    return el;
  }

  override ignoreEvent(): boolean {
    return this.displayMode && this.isMultiLineBlock;
  }
}

class TaskCheckboxWidget extends WidgetType {
  constructor(
    private readonly checked: boolean,
    private readonly checkCharPos: number,
    private readonly editable: boolean,
  ) {
    super();
  }

  override eq(other: TaskCheckboxWidget): boolean {
    return (
      this.checked === other.checked &&
      this.checkCharPos === other.checkCharPos &&
      this.editable === other.editable
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = this.checked;
    input.disabled = !this.editable || view.state.readOnly;
    input.className = 'cx-md-checkbox';
    input.setAttribute(
      'aria-label',
      this.checked ? 'Mark task incomplete' : 'Mark task complete',
    );
    input.addEventListener('mousedown', (ev) => {
      // Prevent CM6 from placing the cursor on the checkbox line before toggle completes
      ev.preventDefault();
      ev.stopPropagation();
      if (!this.editable || view.state.readOnly) return;
      const pos = this.checkCharPos;
      if (pos < 0 || pos + 1 > view.state.doc.length) return;
      const current = view.state.doc.sliceString(pos, pos + 1);
      if (current !== ' ' && current !== 'x' && current !== 'X') return;
      const next = current === ' ' ? 'x' : ' ';
      view.dispatch({
        changes: { from: pos, to: pos + 1, insert: next },
      });
    });
    return input;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

export function isTableEligibleForWidget(table: MarkdownTableBlock): boolean {
  if (table.rows.length > MAX_TABLE_WIDGET_ROWS) return false;
  const totalCells = table.headers.length + table.rows.length * table.alignments.length;
  return totalCells <= MAX_TABLE_WIDGET_CELLS;
}

function renderInlineRangeToFragment(
  text: string,
  start: number,
  end: number,
  depth = 0,
  katexBudget?: { remaining: number },
): DocumentFragment {
  const frag = document.createDocumentFragment();
  if (start >= end) return frag;

  // Passing MAX_INLINE_NESTING_DEPTH yields only direct top-level tokens on [start, end)
  const topTokens = parseMarkdownInline(text, start, end, MAX_INLINE_NESTING_DEPTH);
  let cursor = start;

  for (const tok of topTokens) {
    if (tok.from > cursor) {
      frag.appendChild(document.createTextNode(text.slice(cursor, tok.from)));
    }

    if (tok.kind === 'code') {
      const codeEl = document.createElement('code');
      codeEl.className = 'cx-md-inline-code';
      codeEl.textContent = text.slice(tok.contentFrom, tok.contentTo);
      frag.appendChild(codeEl);
    } else if (tok.kind === 'math_inline' || tok.kind === 'math_display') {
      const displayMode = tok.kind === 'math_display';
      let html: string | null = null;
      if (!katexBudget || katexBudget.remaining > 0) {
        if (katexBudget) katexBudget.remaining -= 1;
        html = renderKatexSafe(tok.expr, displayMode);
      }
      if (html) {
        const span = document.createElement('span');
        span.className = displayMode ? 'cx-md-math-block' : 'cx-md-math-inline';
        span.innerHTML = html;
        frag.appendChild(span);
      } else {
        frag.appendChild(document.createTextNode(text.slice(tok.from, tok.to)));
      }
    } else if (tok.kind === 'bold' || tok.kind === 'italic' || tok.kind === 'strike') {
      const tag = tok.kind === 'bold' ? 'strong' : tok.kind === 'italic' ? 'em' : 'del';
      const el = document.createElement(tag);
      if (depth < MAX_INLINE_NESTING_DEPTH) {
        el.appendChild(
          renderInlineRangeToFragment(text, tok.contentFrom, tok.contentTo, depth + 1, katexBudget),
        );
      } else {
        el.textContent = text.slice(tok.contentFrom, tok.contentTo);
      }
      frag.appendChild(el);
    } else if (tok.kind === 'link') {
      const safe = isSafeMarkdownLinkUrl(tok.url);
      const el = document.createElement(safe ? 'a' : 'span');
      el.className = 'cx-md-link';
      if (safe) {
        el.setAttribute('href', tok.url);
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
        el.setAttribute('title', `${tok.url} (Ctrl/Cmd+Click to open)`);
      }
      if (depth < MAX_INLINE_NESTING_DEPTH) {
        el.appendChild(
          renderInlineRangeToFragment(text, tok.labelFrom, tok.labelTo, depth + 1, katexBudget),
        );
      } else {
        el.textContent = text.slice(tok.labelFrom, tok.labelTo);
      }
      frag.appendChild(el);
    }

    cursor = tok.to;
  }

  if (cursor < end) {
    frag.appendChild(document.createTextNode(text.slice(cursor, end)));
  }
  return frag;
}

export class MarkdownTableWidget extends WidgetType {
  private readonly signature: string;

  constructor(
    private readonly table: MarkdownTableBlock,
    private readonly katexReady: boolean,
  ) {
    super();
    this.signature = JSON.stringify({
      headers: table.headers,
      alignments: table.alignments,
      rows: table.rows.map((r) => r.cells),
      katexReady,
    });
  }

  override eq(other: MarkdownTableWidget): boolean {
    return this.signature === other.signature;
  }

  override toDOM(view: EditorView): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'cx-md-table-wrap';
    wrap.setAttribute('data-md-table', 'true');
    wrap.title = 'Click any row to edit Markdown table';

    const tableEl = document.createElement('table');
    tableEl.className = 'cx-md-table';
    const katexBudget = { remaining: MAX_TABLE_KATEX_EXPRESSIONS };

    const thead = document.createElement('thead');
    const headTr = document.createElement('tr');
    headTr.setAttribute('data-row-index', '-1');
    this.table.headers.forEach((cellText, colIdx) => {
      const th = document.createElement('th');
      const align = this.table.alignments[colIdx];
      if (align) th.style.textAlign = align;
      th.appendChild(renderInlineRangeToFragment(cellText, 0, cellText.length, 0, katexBudget));
      headTr.appendChild(th);
    });
    thead.appendChild(headTr);
    tableEl.appendChild(thead);

    if (this.table.rows.length > 0) {
      const tbody = document.createElement('tbody');
      this.table.rows.forEach((row, rowIdx) => {
        const tr = document.createElement('tr');
        tr.setAttribute('data-row-index', String(rowIdx));
        row.cells.forEach((cellText, colIdx) => {
          const td = document.createElement('td');
          const align = this.table.alignments[colIdx];
          if (align) td.style.textAlign = align;
          td.appendChild(renderInlineRangeToFragment(cellText, 0, cellText.length, 0, katexBudget));
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      tableEl.appendChild(tbody);
    }

    wrap.appendChild(tableEl);

    wrap.addEventListener('mousedown', (ev) => {
      const target = ev.target as HTMLElement | null;
      const anchorEl = target?.closest('a[href]') as HTMLAnchorElement | null;
      if (anchorEl && (ev.ctrlKey || ev.metaKey)) {
        const href = anchorEl.getAttribute('href');
        if (href && isSafeMarkdownLinkUrl(href)) {
          ev.preventDefault();
          ev.stopPropagation();
          window.open(href, '_blank', 'noopener,noreferrer');
          return;
        }
      }
      ev.preventDefault();
      let domPos = -1;
      try {
        domPos = view.posAtDOM(wrap);
      } catch {
        domPos = -1;
      }
      const trEl = target?.closest('tr[data-row-index]') as HTMLElement | null;
      const rawRowIdx = trEl ? Number(trEl.getAttribute('data-row-index')) : -1;
      const targetPos = resolveDynamicBlockClickAnchor(
        view.state,
        'table',
        domPos,
        Number.isInteger(rawRowIdx) ? rawRowIdx : -1,
      );
      if (targetPos === null) return;
      view.dispatch({
        selection: { anchor: targetPos },
        scrollIntoView: true,
      });
      view.focus();
    });

    return wrap;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

// ---- Multi-line Block StateField (display math $$...$$ + GFM tables) ----

interface MarkdownBlocksFieldValue {
  mathBlocks: MultiLineMathBlock[];
  tables: MarkdownTableBlock[];
  hasMath: boolean;
  activeBlockKey: string;
  decorations: DecorationSet;
}

function collectOverlappingSortedBlockIndices(
  blocks: ReadonlyArray<{ from: number; to: number }>,
  selectionRanges: ReadonlyArray<{ from: number; to: number }>,
  prefix: 'm' | 't',
  out: string[],
): void {
  if (blocks.length === 0 || selectionRanges.length === 0) return;
  const seen = new Set<number>();
  for (const sel of selectionRanges) {
    // Binary search first block with block.to >= sel.from
    let lo = 0;
    let hi = blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (blocks[mid].to < sel.from) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    for (let i = lo; i < blocks.length && blocks[i].from <= sel.to; i += 1) {
      if (!seen.has(i)) {
        seen.add(i);
        out.push(`${prefix}${i}`);
      }
    }
  }
}

function findSortedBlockContainingLine(
  blocks: ReadonlyArray<{ startLine: number; endLine: number }>,
  lineNumber: number,
): number {
  let lo = 0;
  let hi = blocks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const b = blocks[mid];
    if (lineNumber < b.startLine) {
      hi = mid - 1;
    } else if (lineNumber > b.endLine) {
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return -1;
}

function computeActiveBlockKey(
  mathBlocks: MultiLineMathBlock[],
  tables: MarkdownTableBlock[],
  selectionRanges: ReadonlyArray<{ from: number; to: number }>,
): string {
  const activeParts: string[] = [];
  collectOverlappingSortedBlockIndices(mathBlocks, selectionRanges, 'm', activeParts);
  collectOverlappingSortedBlockIndices(tables, selectionRanges, 't', activeParts);
  return activeParts.join(',');
}

export function buildMarkdownBlockDecorations(
  mathBlocks: MultiLineMathBlock[],
  tables: MarkdownTableBlock[],
  selectionRanges: ReadonlyArray<{ from: number; to: number }>,
): DecorationSet {
  const decos: Range<Decoration>[] = [];
  const katexReady = Boolean(katexInstance);
  let renderedWidgets = 0;

  if (katexReady) {
    for (const block of mathBlocks) {
      if (renderedWidgets >= MAX_BLOCK_WIDGETS_PER_DOC) break;
      if (isLineTouchedBySelection(block.from, block.to, selectionRanges)) {
        continue;
      }
      const html = renderKatexSafe(block.expr, true);
      if (!html) continue;
      decos.push(
        Decoration.replace({
          widget: new KatexMathWidget(block.expr, true, html, true),
          block: true,
        }).range(block.from, block.to),
      );
      renderedWidgets += 1;
    }
  }

  for (const table of tables) {
    if (renderedWidgets >= MAX_BLOCK_WIDGETS_PER_DOC) break;
    if (!isTableEligibleForWidget(table)) {
      continue;
    }
    if (isLineTouchedBySelection(table.from, table.to, selectionRanges)) {
      continue;
    }
    decos.push(
      Decoration.replace({
        widget: new MarkdownTableWidget(table, katexReady),
        block: true,
      }).range(table.from, table.to),
    );
    renderedWidgets += 1;
  }

  return Decoration.set(decos, true);
}

function scanMarkdownBlocksForDoc(doc: Text): {
  mathBlocks: MultiLineMathBlock[];
  tables: MarkdownTableBlock[];
  hasMath: boolean;
} {
  const getLine = (ln: number) => {
    const line = doc.line(ln);
    return { from: line.from, to: line.to, text: line.text };
  };
  const fenceStates = computeFenceStates(doc.lines, (ln) => doc.line(ln).text, doc.lines);
  const mathBlocks = findMultiLineMathBlocks(doc.lines, getLine, fenceStates);
  const tables = findMarkdownTables(doc.lines, getLine, fenceStates, mathBlocks);
  const hasMath = mathBlocks.length > 0 || tables.some((t) => t.hasMath);
  return { mathBlocks, tables, hasMath };
}

export function hasBlockStructuralMarker(lineText: string): boolean {
  return (
    lineText.includes('```') ||
    lineText.includes('~~~') ||
    lineText.includes('$$') ||
    lineText.includes('|')
  );
}

interface FastMapEligibility {
  eligible: boolean;
  minChangedPos: number;
}

function checkFastMapEligibility(
  value: MarkdownBlocksFieldValue,
  tr: {
    startState: EditorState;
    state: EditorState;
    changes: {
      iterChanges: (
        fn: (fromA: number, toA: number, fromB: number, toB: number) => void,
      ) => void;
    };
  },
): FastMapEligibility {
  const oldDoc = tr.startState.doc;
  const newDoc = tr.state.doc;
  // Any newline insertion/deletion shifts line numbers -> full rescan
  if (oldDoc.lines !== newDoc.lines) {
    return { eligible: false, minChangedPos: 0 };
  }

  let eligible = true;
  let minChangedPos = Number.POSITIVE_INFINITY;

  tr.changes.iterChanges((fromA, toA, fromB, toB) => {
    if (!eligible) return;
    if (fromA < minChangedPos) minChangedPos = fromA;
    const oldStartLine = oldDoc.lineAt(fromA).number;
    const oldEndLine = oldDoc.lineAt(toA).number;
    const newStartLine = newDoc.lineAt(fromB).number;
    const newEndLine = newDoc.lineAt(toB).number;
    if (oldStartLine !== oldEndLine || newStartLine !== newEndLine || oldStartLine !== newStartLine) {
      eligible = false;
      return;
    }

    const ln = oldStartLine;
    // Editing inside or immediately adjacent to an existing multi-line block requires rescan
    if (
      findSortedBlockContainingLine(value.mathBlocks, ln) !== -1 ||
      findSortedBlockContainingLine(value.mathBlocks, ln - 1) !== -1 ||
      findSortedBlockContainingLine(value.mathBlocks, ln + 1) !== -1 ||
      findSortedBlockContainingLine(value.tables, ln) !== -1 ||
      findSortedBlockContainingLine(value.tables, ln - 1) !== -1 ||
      findSortedBlockContainingLine(value.tables, ln + 1) !== -1
    ) {
      eligible = false;
      return;
    }

    const oldText = oldDoc.line(ln).text;
    const newText = newDoc.line(ln).text;
    if (hasBlockStructuralMarker(oldText) || hasBlockStructuralMarker(newText)) {
      eligible = false;
    }
  });

  if (!eligible || minChangedPos === Number.POSITIVE_INFINITY) {
    return { eligible: false, minChangedPos: 0 };
  }
  return { eligible: true, minChangedPos };
}

function mapMathBlocksAfterEdit(
  blocks: MultiLineMathBlock[],
  minChangedPos: number,
  mapPos: (pos: number) => number,
): { blocks: MultiLineMathBlock[]; shiftedAny: boolean } {
  if (blocks.length === 0 || blocks[blocks.length - 1].to < minChangedPos) {
    return { blocks, shiftedAny: false };
  }
  let shiftedAny = false;
  const mapped = blocks.map((b) => {
    if (b.to < minChangedPos) return b;
    const from = mapPos(b.from);
    const to = mapPos(b.to);
    if (from === b.from && to === b.to) return b;
    shiftedAny = true;
    return { ...b, from, to };
  });
  return { blocks: shiftedAny ? mapped : blocks, shiftedAny };
}

function mapTablesAfterEdit(
  tables: MarkdownTableBlock[],
  minChangedPos: number,
  mapPos: (pos: number) => number,
): { tables: MarkdownTableBlock[]; shiftedAny: boolean } {
  if (tables.length === 0 || tables[tables.length - 1].to < minChangedPos) {
    return { tables, shiftedAny: false };
  }
  let shiftedAny = false;
  const mapped = tables.map((t) => {
    if (t.to < minChangedPos) return t;
    const from = mapPos(t.from);
    const to = mapPos(t.to);
    const headerLineFrom = mapPos(t.headerLineFrom);
    if (from === t.from && to === t.to && headerLineFrom === t.headerLineFrom) {
      return t;
    }
    shiftedAny = true;
    return {
      ...t,
      from,
      to,
      headerLineFrom,
      rows: t.rows.map((r) => ({ ...r, lineFrom: mapPos(r.lineFrom) })),
    };
  });
  return { tables: shiftedAny ? mapped : tables, shiftedAny };
}

function findSortedBlockContainingPos<T extends { from: number; to: number }>(
  blocks: readonly T[],
  pos: number,
): T | null {
  let lo = 0;
  let hi = blocks.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const b = blocks[mid];
    if (pos < b.from) {
      hi = mid - 1;
    } else if (pos > b.to) {
      lo = mid + 1;
    } else {
      return b;
    }
  }
  return null;
}

/**
 * Resolves the live document cursor target when clicking a reused block widget
 * (`KatexMathWidget` or `MarkdownTableWidget`), avoiding stale closure offsets.
 */
export function resolveDynamicBlockClickAnchor(
  state: EditorState,
  kind: 'math' | 'table',
  domPos: number,
  rowIndex = -1,
): number | null {
  if (domPos < 0 || domPos > state.doc.length) return null;
  const field = state.field(markdownBlocksStateField, false);
  if (kind === 'math') {
    const block = field ? findSortedBlockContainingPos(field.mathBlocks, domPos) : null;
    if (block) {
      return Math.max(0, Math.min(block.from + 2, block.to, state.doc.length));
    }
    return Math.max(0, Math.min(domPos + 2, state.doc.length));
  }
  const table = field ? findSortedBlockContainingPos(field.tables, domPos) : null;
  if (table) {
    const rawPos =
      rowIndex >= 0 && rowIndex < table.rows.length
        ? table.rows[rowIndex].lineFrom
        : table.headerLineFrom;
    return Math.max(table.from, Math.min(rawPos, table.to, state.doc.length));
  }
  return Math.max(0, Math.min(domPos, state.doc.length));
}

export const markdownBlocksStateField = StateField.define<MarkdownBlocksFieldValue>({
  create(state) {
    const { mathBlocks, tables, hasMath } = scanMarkdownBlocksForDoc(state.doc);
    const activeBlockKey = computeActiveBlockKey(mathBlocks, tables, state.selection.ranges);
    return {
      mathBlocks,
      tables,
      hasMath,
      activeBlockKey,
      decorations: buildMarkdownBlockDecorations(mathBlocks, tables, state.selection.ranges),
    };
  },
  update(value, tr) {
    const katexJustLoaded = tr.effects.some((e) => e.is(katexLoadedEffect));
    if (!tr.docChanged && !tr.selection && !katexJustLoaded) {
      return value;
    }
    if (!tr.docChanged && !katexJustLoaded) {
      const nextActiveKey = computeActiveBlockKey(
        value.mathBlocks,
        value.tables,
        tr.state.selection.ranges,
      );
      if (nextActiveKey === value.activeBlockKey) {
        return value;
      }
      return {
        ...value,
        activeBlockKey: nextActiveKey,
        decorations: buildMarkdownBlockDecorations(
          value.mathBlocks,
          value.tables,
          tr.state.selection.ranges,
        ),
      };
    }

    // Incremental fast-path: single-line plain-prose edits outside structural blocks
    // skip the O(Lines) full-document fence/math/table scan.
    if (tr.docChanged && !katexJustLoaded) {
      const fastCheck = checkFastMapEligibility(value, tr);
      if (fastCheck.eligible) {
        const mapPos = (p: number) => tr.changes.mapPos(p);
        const mappedMath = mapMathBlocksAfterEdit(
          value.mathBlocks,
          fastCheck.minChangedPos,
          mapPos,
        );
        const mappedTables = mapTablesAfterEdit(
          value.tables,
          fastCheck.minChangedPos,
          mapPos,
        );
        const nextActiveKey = computeActiveBlockKey(
          mappedMath.blocks,
          mappedTables.tables,
          tr.state.selection.ranges,
        );
        const canReuseMappedDecos = nextActiveKey === value.activeBlockKey;

        return {
          mathBlocks: mappedMath.blocks,
          tables: mappedTables.tables,
          hasMath: value.hasMath,
          activeBlockKey: nextActiveKey,
          decorations: canReuseMappedDecos
            ? value.decorations.map(tr.changes)
            : buildMarkdownBlockDecorations(
                mappedMath.blocks,
                mappedTables.tables,
                tr.state.selection.ranges,
              ),
        };
      }
    }

    const scanned = tr.docChanged
      ? scanMarkdownBlocksForDoc(tr.state.doc)
      : { mathBlocks: value.mathBlocks, tables: value.tables, hasMath: value.hasMath };
    const nextActiveKey = computeActiveBlockKey(
      scanned.mathBlocks,
      scanned.tables,
      tr.state.selection.ranges,
    );
    return {
      mathBlocks: scanned.mathBlocks,
      tables: scanned.tables,
      hasMath: scanned.hasMath,
      activeBlockKey: nextActiveKey,
      decorations: buildMarkdownBlockDecorations(
        scanned.mathBlocks,
        scanned.tables,
        tr.state.selection.ranges,
      ),
    };
  },
  provide: (field) => EditorView.decorations.from(field, (val) => val.decorations),
});

function buildDecorationsForVisibleRanges(
  state: EditorState,
  visibleRanges: ReadonlyArray<{ from: number; to: number }>,
  editable: boolean,
  multiLineBlocks: MultiLineMathBlock[],
  tables: MarkdownTableBlock[],
  blocksHaveMath: boolean,
): { decorations: DecorationSet; sawMath: boolean } {
  const doc: Text = state.doc;
  let sawMath = blocksHaveMath;
  if (visibleRanges.length === 0) return { decorations: Decoration.none, sawMath };

  let maxVisibleLine = 1;
  for (const r of visibleRanges) {
    const endLn = doc.lineAt(Math.min(r.to, doc.length)).number;
    if (endLn > maxVisibleLine) maxVisibleLine = endLn;
  }

  const fenceStates = computeFenceStates(
    doc.lines,
    (ln) => doc.line(ln).text,
    maxVisibleLine,
  );
  const selectionRanges = state.selection.ranges;
  const decos: Range<Decoration>[] = [];
  const visitedLines = new Set<number>();

  const isLineOwnedByBlockField = (ln: number): boolean => {
    if (findSortedBlockContainingLine(multiLineBlocks, ln) !== -1) return true;
    const tableIdx = findSortedBlockContainingLine(tables, ln);
    if (tableIdx !== -1 && isTableEligibleForWidget(tables[tableIdx])) return true;
    return false;
  };

  for (const range of visibleRanges) {
    let ln = doc.lineAt(Math.max(0, range.from)).number;
    const endLn = doc.lineAt(Math.min(range.to, doc.length)).number;

    while (ln <= endLn) {
      if (visitedLines.has(ln)) {
        ln += 1;
        continue;
      }
      visitedLines.add(ln);

      // Multi-line $$...$$ blocks and GFM tables are owned by markdownBlocksStateField;
      // skip them here so raw LaTeX/table rows are not double-decorated.
      if (isLineOwnedByBlockField(ln)) {
        ln += 1;
        continue;
      }

      const line = doc.line(ln);
      const active = isLineTouchedBySelection(line.from, line.to, selectionRanges);
      const fenceInfo = fenceStates.get(ln) ?? { state: 'none' };
      const parsed = parseMarkdownLine(line.text, fenceInfo);

      if (parsed.block) {
        switch (parsed.block.kind) {
          case 'code_fence_marker': {
            decos.push(
              Decoration.line({
                class: active
                  ? 'cx-md-code-block cx-md-code-fence-active'
                  : 'cx-md-code-block cx-md-code-fence-hidden',
              }).range(line.from),
            );
            if (!active && line.to > line.from) {
              decos.push(
                Decoration.replace(
                  parsed.block.lang
                    ? { widget: new CodeFenceLangWidget(parsed.block.lang) }
                    : {},
                ).range(line.from, line.to),
              );
            }
            break;
          }
          case 'code_fence_body': {
            decos.push(Decoration.line({ class: 'cx-md-code-block' }).range(line.from));
            break;
          }
          case 'hr': {
            if (!active && line.to > line.from) {
              decos.push(
                Decoration.replace({ widget: new HrWidget() }).range(line.from, line.to),
              );
            }
            break;
          }
          case 'heading': {
            decos.push(
              Decoration.line({ class: `cx-md-heading cx-md-h${parsed.block.level}` }).range(
                line.from,
              ),
            );
            if (!active && parsed.block.markerTo > parsed.block.markerFrom) {
              decos.push(
                Decoration.replace({}).range(
                  line.from + parsed.block.markerFrom,
                  line.from + parsed.block.markerTo,
                ),
              );
            }
            break;
          }
          case 'blockquote': {
            decos.push(Decoration.line({ class: 'cx-md-blockquote' }).range(line.from));
            if (!active && parsed.block.markerTo > parsed.block.markerFrom) {
              decos.push(
                Decoration.replace({}).range(
                  line.from + parsed.block.markerFrom,
                  line.from + parsed.block.markerTo,
                ),
              );
            }
            break;
          }
          case 'task': {
            if (parsed.block.checked) {
              decos.push(Decoration.line({ class: 'cx-md-task-done' }).range(line.from));
            }
            if (!active && parsed.block.markerTo > parsed.block.markerFrom) {
              decos.push(
                Decoration.replace({
                  widget: new TaskCheckboxWidget(
                    parsed.block.checked,
                    line.from + parsed.block.checkCharOffset,
                    editable,
                  ),
                }).range(
                  line.from + parsed.block.markerFrom,
                  line.from + parsed.block.markerTo,
                ),
              );
            }
            break;
          }
          case 'bullet': {
            if (!active && parsed.block.markerTo > parsed.block.markerFrom) {
              decos.push(
                Decoration.replace({ widget: new BulletWidget() }).range(
                  line.from + parsed.block.markerFrom,
                  line.from + parsed.block.markerTo,
                ),
              );
            }
            break;
          }
        }
      }

      if (parsed.inline.length > 0) {
        for (const tok of parsed.inline) {
          if (tok.kind === 'math_inline' || tok.kind === 'math_display') {
            sawMath = true;
          }
          if (active) continue;

          const absFrom = line.from + tok.from;
          const absTo = line.from + tok.to;

          if (tok.kind === 'math_inline' || tok.kind === 'math_display') {
            const displayMode = tok.kind === 'math_display';
            const html = renderKatexSafe(tok.expr, displayMode);
            if (html) {
              decos.push(
                Decoration.replace({
                  widget: new KatexMathWidget(tok.expr, displayMode, html),
                }).range(absFrom, absTo),
              );
            }
            continue;
          }

          if (tok.kind === 'link') {
            const absLabelFrom = line.from + tok.labelFrom;
            const absLabelTo = line.from + tok.labelTo;
            decos.push(Decoration.replace({}).range(absFrom, absLabelFrom));
            decos.push(
              Decoration.mark({
                class: 'cx-md-link',
                attributes: {
                  'data-md-href': tok.url,
                  title: isSafeMarkdownLinkUrl(tok.url)
                    ? `${tok.url} (Ctrl/Cmd+Click to open)`
                    : tok.url,
                },
              }).range(absLabelFrom, absLabelTo),
            );
            decos.push(Decoration.replace({}).range(absLabelTo, absTo));
          } else {
            const absContentFrom = line.from + tok.contentFrom;
            const absContentTo = line.from + tok.contentTo;
            const cls =
              tok.kind === 'code'
                ? 'cx-md-inline-code'
                : tok.kind === 'bold'
                  ? 'cx-md-bold'
                  : tok.kind === 'italic'
                    ? 'cx-md-italic'
                    : 'cx-md-strike';
            decos.push(Decoration.replace({}).range(absFrom, absContentFrom));
            decos.push(Decoration.mark({ class: cls }).range(absContentFrom, absContentTo));
            decos.push(Decoration.replace({}).range(absContentTo, absTo));
          }
        }
      }

      ln += 1;
    }
  }

  return { decorations: Decoration.set(decos, true), sawMath };
}

/**
 * Obsidian-style Markdown Live Preview extension for CodeMirror 6 with
 * lazy-loaded KaTeX math rendering (`$...$` inline + `$$...$$` display).
 * Operates strictly on `view.visibleRanges` (with multi-line `$$...$$` blocks
 * managed in a dedicated StateField) and reveals raw Markdown/LaTeX on any
 * line or block touched by the active selection.
 */
export function buildMarkdownLivePreviewExtension(
  options: MarkdownLivePreviewOptions,
): Extension {
  const { editable } = options;

  const livePreviewPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      private mounted = true;
      private pendingKatexNotify = false;

      constructor(private readonly view: EditorView) {
        const result = this.compute(view.state, view.visibleRanges);
        this.decorations = result.decorations;
        if (result.sawMath) {
          this.requestKatex();
        }
      }

      private compute(
        state: EditorState,
        visibleRanges: ReadonlyArray<{ from: number; to: number }>,
      ) {
        const blockState = state.field(markdownBlocksStateField, false);
        return buildDecorationsForVisibleRanges(
          state,
          visibleRanges,
          editable,
          blockState?.mathBlocks ?? [],
          blockState?.tables ?? [],
          blockState?.hasMath ?? false,
        );
      }

      private requestKatex(): void {
        if (katexInstance || this.pendingKatexNotify) return;
        this.pendingKatexNotify = true;
        void ensureKatexLoaded(() => {
          this.pendingKatexNotify = false;
          if (!this.mounted) return;
          this.view.dispatch({ effects: katexLoadedEffect.of(undefined) });
        });
      }

      update(update: ViewUpdate): void {
        const katexJustLoaded = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(katexLoadedEffect)),
        );
        if (
          update.docChanged ||
          update.selectionSet ||
          update.viewportChanged ||
          katexJustLoaded
        ) {
          const result = this.compute(update.state, update.view.visibleRanges);
          this.decorations = result.decorations;
          if (result.sawMath) {
            this.requestKatex();
          }
        }
      }

      destroy(): void {
        this.mounted = false;
      }
    },
    {
      decorations: (plugin) => plugin.decorations,
    },
  );

  const linkClickHandler = EditorView.domEventHandlers({
    click: (event) => {
      if (!event.ctrlKey && !event.metaKey) return false;
      const target = event.target as HTMLElement | null;
      const linkEl = target?.closest('[data-md-href]') as HTMLElement | null;
      const href = linkEl?.getAttribute('data-md-href');
      if (href && isSafeMarkdownLinkUrl(href)) {
        event.preventDefault();
        window.open(href, '_blank', 'noopener,noreferrer');
        return true;
      }
      return false;
    },
  });

  return [
    EditorView.editorAttributes.of({ class: 'cx-md-live-editor' }),
    markdownBlocksStateField,
    livePreviewPlugin,
    linkClickHandler,
  ];
}
