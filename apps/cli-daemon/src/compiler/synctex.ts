import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import type {
  SyncTeXForwardResult,
  SyncTeXInverseResult,
  SyncTeXRect,
} from '@colatex/shared';

export const MAX_SYNCTEX_DECOMPRESSED_BYTES = 32 * 1024 * 1024;

export type SyncTeXRecordKind = 'vbox' | 'hbox' | 'void_vbox' | 'void_hbox' | 'current' | 'kern' | 'glue' | 'math';

export interface SyncTeXParentBox {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SyncTeXRecord {
  kind: SyncTeXRecordKind;
  page: number;
  tag: number;
  line: number;
  column: number;
  /** Left coordinate in PDF points (1/72 in). */
  x: number;
  /** Top coordinate in PDF points (1/72 in, top-down). */
  y: number;
  /** Width in PDF points. */
  width: number;
  /** Height in PDF points. */
  height: number;
  /** True for leaf/inline elements (prefer over large enclosing boxes in inverse lookup). */
  isLeaf: boolean;
  /** Enclosing `(` hbox bounds at parse time, if any. */
  parentBox?: SyncTeXParentBox;
}

export interface SyncTeXParseOptions {
  /** Workspace root directory to strip from absolute paths recorded in Input: lines. */
  rootDir?: string;
  /** Optional map from normalized relative POSIX path to immutable `file_id`. */
  fileIdByPath?: Record<string, string>;
}

/**
 * Normalize a SyncTeX Input path to a clean POSIX relative path when inside `rootDir`.
 */
export function normalizeSyncTeXPath(rawPath: string, rootDir?: string): string {
  let cleaned = rawPath.trim().replace(/\\/g, '/');
  // Strip repeated /./ segments
  cleaned = cleaned.replace(/\/\.\//g, '/');

  if (rootDir) {
    const normRoot = path.resolve(rootDir).replace(/\\/g, '/').replace(/\/+$/, '');
    if (cleaned.startsWith(`${normRoot}/`)) {
      cleaned = cleaned.slice(normRoot.length + 1);
    } else if (cleaned === normRoot) {
      cleaned = '';
    }
  }

  cleaned = cleaned.replace(/^\.\//, '');
  return cleaned;
}

function parseTagLineCol(segment: string): { tag: number; line: number; column: number } | null {
  const parts = segment.split(',');
  if (parts.length < 2) return null;
  const tag = Number.parseInt(parts[0], 10);
  const line = Number.parseInt(parts[1], 10);
  const column = parts.length >= 3 && parts[2].length > 0 ? Number.parseInt(parts[2], 10) : 1;
  if (!Number.isFinite(tag) || !Number.isFinite(line) || line < 1) return null;
  return { tag, line, column: Number.isFinite(column) && column >= 0 ? column : 1 };
}

function parseCoord(token: string | undefined, prev: number): number {
  if (!token || token === '=') return prev;
  const n = Number.parseFloat(token);
  return Number.isFinite(n) ? n : prev;
}

/**
 * Pure TypeScript SyncTeX index supporting `.synctex.gz` decompression (via pako)
 * and bidirectional forward/inverse coordinate queries.
 */
export class SyncTeXIndex {
  readonly version: number;
  readonly magnification: number;
  readonly unit: number;
  readonly xOffset: number;
  readonly yOffset: number;
  readonly scale: number;
  readonly inputsByTag: ReadonlyMap<number, string>;
  readonly fileIdByPath: Readonly<Record<string, string>>;
  readonly records: readonly SyncTeXRecord[];

  private readonly recordsByPage: Map<number, SyncTeXRecord[]>;
  private readonly recordsByTag: Map<number, SyncTeXRecord[]>;

  constructor(params: {
    version: number;
    magnification: number;
    unit: number;
    xOffset: number;
    yOffset: number;
    inputsByTag: Map<number, string>;
    fileIdByPath: Record<string, string>;
    records: SyncTeXRecord[];
  }) {
    this.version = params.version;
    this.magnification = params.magnification;
    this.unit = params.unit;
    this.xOffset = params.xOffset;
    this.yOffset = params.yOffset;
    // Exact TeX-to-PDF unit conversion: 1 pt_TeX = 65536 sp; 72.27 pt_TeX = 72 pt_PDF
    this.scale = (this.unit * (this.magnification / 1000) * 72) / (72.27 * 65536);
    this.inputsByTag = params.inputsByTag;
    this.fileIdByPath = params.fileIdByPath;
    this.records = params.records;

    this.recordsByPage = new Map();
    this.recordsByTag = new Map();
    for (const rec of params.records) {
      let pageList = this.recordsByPage.get(rec.page);
      if (!pageList) {
        pageList = [];
        this.recordsByPage.set(rec.page, pageList);
      }
      pageList.push(rec);

      let tagList = this.recordsByTag.get(rec.tag);
      if (!tagList) {
        tagList = [];
        this.recordsByTag.set(rec.tag, tagList);
      }
      tagList.push(rec);
    }
  }

  /**
   * Resolve input tags matching a requested file path (exact, normalized, or suffix match).
   */
  private resolveMatchingTags(requestedFile: string): number[] {
    const normalizedReq = normalizeSyncTeXPath(requestedFile);
    const exactMatches: number[] = [];
    const suffixMatches: number[] = [];

    for (const [tag, inputPath] of this.inputsByTag.entries()) {
      if (inputPath === normalizedReq) {
        exactMatches.push(tag);
      } else if (
        inputPath.endsWith(`/${normalizedReq}`) ||
        normalizedReq.endsWith(`/${inputPath}`)
      ) {
        suffixMatches.push(tag);
      }
    }

    if (exactMatches.length > 0) return exactMatches;
    if (suffixMatches.length > 0) return suffixMatches;

    // Last-resort basename match (if unique or unambiguous)
    const reqBase = path.posix.basename(normalizedReq);
    const baseMatches: number[] = [];
    for (const [tag, inputPath] of this.inputsByTag.entries()) {
      if (path.posix.basename(inputPath) === reqBase) {
        baseMatches.push(tag);
      }
    }
    return baseMatches;
  }

  /**
   * Forward search: map source `(file, line, col?)` to PDF `{ page, rects[] }` in PDF points.
   * Prefers inline leaf records (`x`, `g`, `k`, `$`, `h`) merged per rendered line, falls back
   * to `hbox` (`(`) records, and strictly excludes `vbox` (`[`, `v`) containers unless zero
   * leaf/hbox records exist for that line.
   */
  forward(file: string, line: number, col?: number): SyncTeXForwardResult | null {
    if (!Number.isFinite(line) || line < 1) return null;
    const tags = this.resolveMatchingTags(file);
    if (tags.length === 0) return null;

    const candidates: SyncTeXRecord[] = [];
    for (const tag of tags) {
      const list = this.recordsByTag.get(tag);
      if (list) candidates.push(...list);
    }
    if (candidates.length === 0) return null;

    const isVbox = (r: SyncTeXRecord): boolean => r.kind === 'vbox' || r.kind === 'void_vbox';
    const isInlineLeaf = (r: SyncTeXRecord): boolean =>
      r.kind === 'current' ||
      r.kind === 'glue' ||
      r.kind === 'kern' ||
      r.kind === 'math' ||
      r.kind === 'void_hbox';

    const nonVboxCandidates = candidates.filter((r) => !isVbox(r));

    // Prefer exact line match (searching non-vbox records first, then all records)
    let matched = candidates.filter((r) => r.line === line);
    if (matched.length === 0) {
      const searchPool = nonVboxCandidates.length > 0 ? nonVboxCandidates : candidates;
      let bestDist = Number.POSITIVE_INFINITY;
      let nearestLine = -1;
      for (const r of searchPool) {
        const dist = Math.abs(r.line - line);
        if (dist < bestDist) {
          bestDist = dist;
          nearestLine = r.line;
        }
      }
      if (nearestLine < 0) return null;
      matched = searchPool.filter((r) => r.line === nearestLine);
    }

    // Tiered selection:
    // 1) Inline leaf records (x, g, k, $, h)
    // 2) Container hbox (`(`) records
    // 3) Vbox (`[`, `v`) containers ONLY as absolute last resort when zero leaf/hbox exist
    const leaves = matched.filter(isInlineLeaf);
    const hboxes = matched.filter((r) => r.kind === 'hbox');
    let tier: 'leaf' | 'hbox' | 'vbox';
    let working: SyncTeXRecord[];
    if (leaves.length > 0) {
      tier = 'leaf';
      working = leaves;
    } else if (hboxes.length > 0) {
      tier = 'hbox';
      working = hboxes;
    } else {
      tier = 'vbox';
      working = matched;
    }

    // If a column was specified and multiple records have column metadata, bias toward exact column
    if (col !== undefined && Number.isFinite(col) && col > 0) {
      const withExactCol = working.filter((r) => r.column === col);
      if (withExactCol.length > 0) {
        working = withExactCol;
      }
    }

    // Choose the page with the most matched records (break ties by lowest page number)
    const countByPage = new Map<number, number>();
    for (const r of working) {
      countByPage.set(r.page, (countByPage.get(r.page) ?? 0) + 1);
    }
    let bestPage = working[0].page;
    let bestCount = -1;
    for (const [page, count] of countByPage.entries()) {
      if (count > bestCount || (count === bestCount && page < bestPage)) {
        bestPage = page;
        bestCount = count;
      }
    }

    const pageRecords = working.filter((r) => r.page === bestPage);
    const rects =
      tier === 'leaf'
        ? mergeLeafLineRects(pageRecords)
        : tier === 'hbox'
          ? mergeBoxLineRects(pageRecords)
          : deduplicateRects(
              pageRecords.map((r) => ({
                x: roundPt(r.x),
                y: roundPt(r.y),
                width: roundPt(Math.max(r.width, 6)),
                height: roundPt(Math.max(r.height, 10)),
              })),
            );

    return {
      page: bestPage,
      rects,
    };
  }

  /**
   * Inverse search: map PDF `(page, x, y)` in PDF points back to source `{ file_id, path, line, column }`.
   */
  inverse(page: number, x: number, y: number): SyncTeXInverseResult | null {
    if (!Number.isFinite(page) || page < 1) return null;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

    const pageRecords = this.recordsByPage.get(page);
    if (!pageRecords || pageRecords.length === 0) return null;

    let best: SyncTeXRecord | null = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (const rec of pageRecords) {
      const filePath = this.inputsByTag.get(rec.tag);
      if (!filePath) continue;

      const w = Math.max(rec.width, 2);
      const h = Math.max(rec.height, 8);
      const dx = x < rec.x ? rec.x - x : x > rec.x + w ? x - (rec.x + w) : 0;
      const dy = y < rec.y ? rec.y - y : y > rec.y + h ? y - (rec.y + h) : 0;
      const dist = Math.hypot(dx, dy);

      // Prefer exact hit (dist === 0), then smallest area + leaf records.
      const area = w * h;
      const containerPenalty = rec.isLeaf ? 0 : 100;
      // Combine distance (dominant), container preference, and small tie-break on box area
      const score = dist * 10_000 + containerPenalty + Math.log10(area + 1);

      if (score < bestScore) {
        bestScore = score;
        best = rec;
      }
    }

    if (!best) return null;
    const resolvedPath = this.inputsByTag.get(best.tag);
    if (!resolvedPath) return null;

    return {
      file_id: this.fileIdByPath[resolvedPath] ?? null,
      path: resolvedPath,
      line: best.line,
      column: best.column,
    };
  }
}

function roundPt(val: number): number {
  return Math.round(val * 100) / 100;
}

function deduplicateRects(rects: SyncTeXRect[]): SyncTeXRect[] {
  const seen = new Set<string>();
  const result: SyncTeXRect[] = [];
  for (const r of rects) {
    const key = `${r.x}:${r.y}:${r.width}:${r.height}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(r);
    }
  }
  result.sort((a, b) => a.y - b.y || a.x - b.x);
  return result;
}

/**
 * Group inline leaf records by rendered line (same parent `hbox` or baseline `y` within 4pt)
 * and merge each rendered line into one tight horizontal bounding rect.
 */
function mergeLeafLineRects(leaves: SyncTeXRecord[]): SyncTeXRect[] {
  const byParent = new Map<number, { parent: SyncTeXParentBox; records: SyncTeXRecord[] }>();
  const unparentedGroups: Array<{ refY: number; records: SyncTeXRecord[] }> = [];

  for (const leaf of leaves) {
    if (leaf.parentBox) {
      let group = byParent.get(leaf.parentBox.id);
      if (!group) {
        group = { parent: leaf.parentBox, records: [] };
        byParent.set(leaf.parentBox.id, group);
      }
      group.records.push(leaf);
    } else {
      const leafBaselineY = leaf.y + leaf.height;
      let matchedGroup = unparentedGroups.find((g) => Math.abs(g.refY - leafBaselineY) <= 4);
      if (!matchedGroup) {
        matchedGroup = { refY: leafBaselineY, records: [] };
        unparentedGroups.push(matchedGroup);
      }
      matchedGroup.records.push(leaf);
    }
  }

  const merged: SyncTeXRect[] = [];

  for (const { parent, records } of byParent.values()) {
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    for (const r of records) {
      const rw = Math.max(r.width, 6);
      if (r.x < minX) minX = r.x;
      if (r.x + rw > maxX) maxX = r.x + rw;
    }

    const parentRight = parent.x + parent.width;
    const useParentBounds = parent.width > 0.5 && parent.height > 0.5;

    if (useParentBounds) {
      const clampedMinX = Math.max(parent.x, Math.min(minX, parentRight));
      const clampedMaxX = Math.min(parentRight, Math.max(maxX, clampedMinX));
      const width = Math.max(clampedMaxX - clampedMinX, Math.min(parent.width, 6));
      merged.push({
        x: roundPt(clampedMinX),
        y: roundPt(parent.y),
        width: roundPt(width),
        height: roundPt(Math.max(parent.height, 10)),
      });
    } else {
      let minY = Number.POSITIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      for (const r of records) {
        if (r.y < minY) minY = r.y;
        if (r.y + Math.max(r.height, 10) > maxY) maxY = r.y + Math.max(r.height, 10);
      }
      merged.push({
        x: roundPt(minX),
        y: roundPt(minY),
        width: roundPt(Math.max(maxX - minX, 6)),
        height: roundPt(Math.max(maxY - minY, 10)),
      });
    }
  }

  for (const group of unparentedGroups) {
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const r of group.records) {
      const rw = Math.max(r.width, 6);
      const rh = Math.max(r.height, 10);
      if (r.x < minX) minX = r.x;
      if (r.x + rw > maxX) maxX = r.x + rw;
      if (r.y < minY) minY = r.y;
      if (r.y + rh > maxY) maxY = r.y + rh;
    }
    merged.push({
      x: roundPt(minX),
      y: roundPt(minY),
      width: roundPt(Math.max(maxX - minX, 6)),
      height: roundPt(Math.max(maxY - minY, 10)),
    });
  }

  return deduplicateRects(merged);
}

/**
 * Group `hbox` container records by vertical position (within 4pt) and merge per rendered line.
 */
function mergeBoxLineRects(boxes: SyncTeXRecord[]): SyncTeXRect[] {
  const groups: Array<{ refY: number; records: SyncTeXRecord[] }> = [];
  for (const box of boxes) {
    const refY = box.y + box.height;
    let group = groups.find((g) => Math.abs(g.refY - refY) <= 4);
    if (!group) {
      group = { refY, records: [] };
      groups.push(group);
    }
    group.records.push(box);
  }

  const merged: SyncTeXRect[] = [];
  for (const group of groups) {
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const r of group.records) {
      const rw = Math.max(r.width, 6);
      const rh = Math.max(r.height, 10);
      if (r.x < minX) minX = r.x;
      if (r.x + rw > maxX) maxX = r.x + rw;
      if (r.y < minY) minY = r.y;
      if (r.y + rh > maxY) maxY = r.y + rh;
    }
    merged.push({
      x: roundPt(minX),
      y: roundPt(minY),
      width: roundPt(Math.max(maxX - minX, 6)),
      height: roundPt(Math.max(maxY - minY, 10)),
    });
  }

  return deduplicateRects(merged);
}

/**
 * Parse raw uncompressed SyncTeX text into a queryable `SyncTeXIndex`.
 */
export function parseSyncTeX(rawText: string, options: SyncTeXParseOptions = {}): SyncTeXIndex {
  const { rootDir, fileIdByPath = {} } = options;

  let version = 1;
  let magnification = 1000;
  let unit = 1;
  let xOffset = 0;
  let yOffset = 0;

  const inputsByTag = new Map<number, string>();
  const records: SyncTeXRecord[] = [];

  let currentPage = 0;
  let inContent = false;
  let prevH = 0;
  let prevV = 0;
  let prevW = 0;
  let prevHeight = 0;
  let prevDepth = 0;
  const hboxStack: SyncTeXParentBox[] = [];
  let nextHboxId = 1;

  // Compute scale lazily once Content: starts
  let scale = (unit * (magnification / 1000) * 72) / (72.27 * 65536);

  const lines = rawText.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (!inContent) {
      if (line.startsWith('SyncTeX Version:')) {
        const v = Number.parseInt(line.slice('SyncTeX Version:'.length).trim(), 10);
        if (Number.isFinite(v)) version = v;
        continue;
      }
      if (line.startsWith('Input:')) {
        const rest = line.slice('Input:'.length);
        const colonIdx = rest.indexOf(':');
        if (colonIdx > 0) {
          const tag = Number.parseInt(rest.slice(0, colonIdx), 10);
          const rawFilePath = rest.slice(colonIdx + 1);
          if (Number.isFinite(tag) && rawFilePath) {
            inputsByTag.set(tag, normalizeSyncTeXPath(rawFilePath, rootDir));
          }
        }
        continue;
      }
      if (line.startsWith('Magnification:')) {
        const m = Number.parseFloat(line.slice('Magnification:'.length).trim());
        if (Number.isFinite(m) && m > 0) magnification = m;
        continue;
      }
      if (line.startsWith('Unit:')) {
        const u = Number.parseFloat(line.slice('Unit:'.length).trim());
        if (Number.isFinite(u) && u > 0) unit = u;
        continue;
      }
      if (line.startsWith('X Offset:')) {
        const xo = Number.parseFloat(line.slice('X Offset:'.length).trim());
        if (Number.isFinite(xo)) xOffset = xo;
        continue;
      }
      if (line.startsWith('Y Offset:')) {
        const yo = Number.parseFloat(line.slice('Y Offset:'.length).trim());
        if (Number.isFinite(yo)) yOffset = yo;
        continue;
      }
      if (line === 'Content:') {
        inContent = true;
        scale = (unit * (magnification / 1000) * 72) / (72.27 * 65536);
        continue;
      }
      continue;
    }

    if (line === 'Postamble:') {
      break;
    }

    const ch = line[0];

    // Page start: {<pageNumber>
    if (ch === '{') {
      const p = Number.parseInt(line.slice(1), 10);
      if (Number.isFinite(p) && p >= 1) {
        currentPage = p;
      }
      hboxStack.length = 0;
      continue;
    }

    // Page end: }<pageNumber>
    if (ch === '}') {
      currentPage = 0;
      hboxStack.length = 0;
      continue;
    }

    // Late Input: declarations can occasionally appear inside Content:
    if (line.startsWith('Input:')) {
      const rest = line.slice('Input:'.length);
      const colonIdx = rest.indexOf(':');
      if (colonIdx > 0) {
        const tag = Number.parseInt(rest.slice(0, colonIdx), 10);
        const rawFilePath = rest.slice(colonIdx + 1);
        if (Number.isFinite(tag) && rawFilePath) {
          inputsByTag.set(tag, normalizeSyncTeXPath(rawFilePath, rootDir));
        }
      }
      continue;
    }

    if (currentPage < 1) continue;

    // Closing hbox delimiter pops the active hbox stack
    if (ch === ')') {
      if (hboxStack.length > 0) {
        hboxStack.pop();
      }
      continue;
    }

    // Closing vbox delimiter or comments/anchors we skip
    if (ch === ']' || ch === '!' || ch === 'f') {
      continue;
    }

    // Box records with width, height, depth: [, (, h, v
    // Format: <ch><tag>,<line>[,<col>]:<h>,<v>:<W>,<H>,<D>
    if (ch === '[' || ch === '(' || ch === 'h' || ch === 'v') {
      const segments = line.slice(1).split(':');
      if (segments.length < 3) continue;
      const tlc = parseTagLineCol(segments[0]);
      if (!tlc) continue;

      const hv = segments[1].split(',');
      const whd = segments[2].split(',');
      if (hv.length < 2 || whd.length < 3) continue;

      const h = parseCoord(hv[0], prevH);
      const v = parseCoord(hv[1], prevV);
      const W = parseCoord(whd[0], prevW);
      const H = parseCoord(whd[1], prevHeight);
      const D = parseCoord(whd[2], prevDepth);

      prevH = h;
      prevV = v;
      prevW = W;
      prevHeight = H;
      prevDepth = D;

      const kind: SyncTeXRecordKind =
        ch === '[' ? 'vbox' : ch === '(' ? 'hbox' : ch === 'h' ? 'void_hbox' : 'void_vbox';

      const x = (h + xOffset) * scale;
      const baselineY = (v + yOffset) * scale;
      const width = Math.max(0, W * scale);
      const height = Math.max(0, (H + D) * scale);
      const topY = baselineY - H * scale;

      const currentParentBox = hboxStack.length > 0 ? hboxStack[hboxStack.length - 1] : undefined;

      if (ch === '(') {
        hboxStack.push({
          id: nextHboxId++,
          x,
          y: topY,
          width,
          height,
        });
      }

      records.push({
        kind,
        page: currentPage,
        tag: tlc.tag,
        line: tlc.line,
        column: tlc.column,
        x,
        y: topY,
        width,
        height,
        isLeaf: ch === 'h' || ch === 'v',
        ...(ch === 'h' && currentParentBox ? { parentBox: currentParentBox } : {}),
      });
      continue;
    }

    // Kern record: k<tag>,<line>[,<col>]:<h>,<v>:<W>
    if (ch === 'k') {
      const segments = line.slice(1).split(':');
      if (segments.length < 3) continue;
      const tlc = parseTagLineCol(segments[0]);
      if (!tlc) continue;
      const hv = segments[1].split(',');
      if (hv.length < 2) continue;

      const h = parseCoord(hv[0], prevH);
      const v = parseCoord(hv[1], prevV);
      const W = parseCoord(segments[2], prevW);
      prevH = h;
      prevV = v;
      prevW = W;

      const x = (h + xOffset) * scale;
      const baselineY = (v + yOffset) * scale;
      const width = Math.abs(W * scale);
      const height = 10;
      const currentParentBox = hboxStack.length > 0 ? hboxStack[hboxStack.length - 1] : undefined;

      records.push({
        kind: 'kern',
        page: currentPage,
        tag: tlc.tag,
        line: tlc.line,
        column: tlc.column,
        x: W < 0 ? x - width : x,
        y: baselineY - height,
        width,
        height,
        isLeaf: true,
        ...(currentParentBox ? { parentBox: currentParentBox } : {}),
      });
      continue;
    }

    // Current position / glue / math records: x, g, $
    // Format: <ch><tag>,<line>[,<col>]:<h>,<v>
    if (ch === 'x' || ch === 'g' || ch === '$') {
      const segments = line.slice(1).split(':');
      if (segments.length < 2) continue;
      const tlc = parseTagLineCol(segments[0]);
      if (!tlc) continue;
      const hv = segments[1].split(',');
      if (hv.length < 2) continue;

      const h = parseCoord(hv[0], prevH);
      const v = parseCoord(hv[1], prevV);
      prevH = h;
      prevV = v;

      const x = (h + xOffset) * scale;
      const baselineY = (v + yOffset) * scale;
      const kind: SyncTeXRecordKind = ch === 'x' ? 'current' : ch === 'g' ? 'glue' : 'math';
      const currentParentBox = hboxStack.length > 0 ? hboxStack[hboxStack.length - 1] : undefined;

      records.push({
        kind,
        page: currentPage,
        tag: tlc.tag,
        line: tlc.line,
        column: tlc.column,
        x,
        y: baselineY - 10,
        width: 6,
        height: 12,
        isLeaf: true,
        ...(currentParentBox ? { parentBox: currentParentBox } : {}),
      });
    }
  }

  return new SyncTeXIndex({
    version,
    magnification,
    unit,
    xOffset,
    yOffset,
    inputsByTag,
    fileIdByPath,
    records,
  });
}

/**
 * Decompress a `.synctex.gz` buffer (or decode raw UTF-8 `.synctex` bytes) and parse it,
 * enforcing a strict 32 MiB ceiling to prevent gzip-bomb OOM attacks.
 */
export function parseSyncTeXBuffer(
  data: Uint8Array | Buffer,
  options: SyncTeXParseOptions = {},
): SyncTeXIndex {
  if (data.byteLength > MAX_SYNCTEX_DECOMPRESSED_BYTES) {
    throw new Error(
      `SyncTeX input exceeds maximum allowed size (${MAX_SYNCTEX_DECOMPRESSED_BYTES} bytes).`,
    );
  }
  const isGzip = data.length >= 2 && data[0] === 0x1f && data[1] === 0x8b;
  const text = isGzip
    ? zlib.gunzipSync(data, { maxOutputLength: MAX_SYNCTEX_DECOMPRESSED_BYTES }).toString('utf8')
    : Buffer.from(data).toString('utf8');
  return parseSyncTeX(text, options);
}

/**
 * Load and parse a `.synctex.gz` or `.synctex` file from disk, rejecting files > 32 MiB.
 */
export async function loadSyncTeXFile(
  filePath: string,
  options: SyncTeXParseOptions = {},
): Promise<SyncTeXIndex> {
  const st = await fs.stat(filePath);
  if (st.size > MAX_SYNCTEX_DECOMPRESSED_BYTES) {
    throw new Error(
      `SyncTeX file "${filePath}" exceeds maximum allowed size (${MAX_SYNCTEX_DECOMPRESSED_BYTES} bytes).`,
    );
  }
  const buf = await fs.readFile(filePath);
  return parseSyncTeXBuffer(buf, options);
}
