import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type {
  SyncTeXForwardResult,
  SyncTeXInverseResult,
  SyncTeXRect,
} from '@colatex/shared';
import { AppError } from '../errors.js';

type SyncTeXRecordKind =
  | 'vbox'
  | 'hbox'
  | 'void_vbox'
  | 'void_hbox'
  | 'current'
  | 'kern'
  | 'glue'
  | 'math';

interface SyncTeXParentBox {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface SyncTeXRecord {
  kind: SyncTeXRecordKind;
  page: number;
  tag: number;
  line: number;
  column: number;
  x: number;
  y: number;
  width: number;
  height: number;
  isLeaf: boolean;
  parentBox?: SyncTeXParentBox;
}

export interface SyncTeXParseOptions {
  rootDir?: string;
  fileIdByPath?: Record<string, string>;
}

export function normalizeSyncTeXPath(rawPath: string, rootDir?: string): string {
  let cleaned = rawPath.trim().replace(/\\/g, '/').replace(/\/\.\//g, '/');

  if (rootDir) {
    const normRoot = path.resolve(rootDir).replace(/\\/g, '/').replace(/\/+$/, '');
    if (cleaned.startsWith(`${normRoot}/`)) {
      cleaned = cleaned.slice(normRoot.length + 1);
      // If rootDir is the project compile-cache dir, strip `canonical/` or `proposals/<id>/`
      cleaned = cleaned.replace(/^(?:canonical|proposals\/[^/]+)\//, '');
    } else if (cleaned === normRoot) {
      cleaned = '';
    }
  }

  return cleaned.replace(/^\.\//, '');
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
    if (parent.width > 0.5 && parent.height > 0.5) {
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

export class ServerSyncTeXIndex {
  readonly inputsByTag: ReadonlyMap<number, string>;
  readonly fileIdByPath: Readonly<Record<string, string>>;
  private readonly recordsByPage: Map<number, SyncTeXRecord[]>;
  private readonly recordsByTag: Map<number, SyncTeXRecord[]>;

  constructor(params: {
    inputsByTag: Map<number, string>;
    fileIdByPath: Record<string, string>;
    records: SyncTeXRecord[];
  }) {
    this.inputsByTag = params.inputsByTag;
    this.fileIdByPath = params.fileIdByPath;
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

    const reqBase = path.posix.basename(normalizedReq);
    const baseMatches: number[] = [];
    for (const [tag, inputPath] of this.inputsByTag.entries()) {
      if (path.posix.basename(inputPath) === reqBase) {
        baseMatches.push(tag);
      }
    }
    return baseMatches;
  }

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

    if (col !== undefined && Number.isFinite(col) && col > 0) {
      const withExactCol = working.filter((r) => r.column === col);
      if (withExactCol.length > 0) {
        working = withExactCol;
      }
    }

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

    return { page: bestPage, rects };
  }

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

      const area = w * h;
      const containerPenalty = rec.isLeaf ? 0 : 100;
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

export function parseSyncTeXText(
  rawText: string,
  options: SyncTeXParseOptions = {},
): ServerSyncTeXIndex {
  const { rootDir, fileIdByPath = {} } = options;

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

  let scale = (unit * (magnification / 1000) * 72) / (72.27 * 65536);

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (!inContent) {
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

    if (line === 'Postamble:') break;

    const ch = line[0];
    if (ch === '{') {
      const p = Number.parseInt(line.slice(1), 10);
      if (Number.isFinite(p) && p >= 1) currentPage = p;
      hboxStack.length = 0;
      continue;
    }
    if (ch === '}') {
      currentPage = 0;
      hboxStack.length = 0;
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

    if (currentPage < 1) continue;

    if (ch === ')') {
      if (hboxStack.length > 0) hboxStack.pop();
      continue;
    }
    if (ch === ']' || ch === '!' || ch === 'f') continue;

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
        hboxStack.push({ id: nextHboxId++, x, y: topY, width, height });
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

  return new ServerSyncTeXIndex({ inputsByTag, fileIdByPath, records });
}

const MAX_SYNCTEX_INFLATE_BYTES = 32 * 1024 * 1024;
const gunzipAsync = promisify(zlib.gunzip);

export function parseSyncTeXBuffer(
  data: Uint8Array | Buffer,
  options: SyncTeXParseOptions = {},
): ServerSyncTeXIndex {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  if (!isGzip && buf.byteLength > MAX_SYNCTEX_INFLATE_BYTES) {
    throw new AppError(
      413,
      'synctex_too_large',
      `SyncTeX payload exceeds maximum allowed size (${MAX_SYNCTEX_INFLATE_BYTES} bytes)`,
    );
  }
  const text = isGzip
    ? zlib.gunzipSync(buf, { maxOutputLength: MAX_SYNCTEX_INFLATE_BYTES }).toString('utf8')
    : buf.toString('utf8');
  return parseSyncTeXText(text, options);
}

export async function parseSyncTeXBufferAsync(
  data: Uint8Array | Buffer,
  options: SyncTeXParseOptions = {},
): Promise<ServerSyncTeXIndex> {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const isGzip = buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  if (!isGzip && buf.byteLength > MAX_SYNCTEX_INFLATE_BYTES) {
    throw new AppError(
      413,
      'synctex_too_large',
      `SyncTeX payload exceeds maximum allowed size (${MAX_SYNCTEX_INFLATE_BYTES} bytes)`,
    );
  }
  const text = isGzip
    ? ((await gunzipAsync(buf, { maxOutputLength: MAX_SYNCTEX_INFLATE_BYTES })) as Buffer).toString(
        'utf8',
      )
    : buf.toString('utf8');
  return parseSyncTeXText(text, options);
}

export async function loadSyncTeXFile(
  filePath: string,
  options: SyncTeXParseOptions = {},
): Promise<ServerSyncTeXIndex> {
  const st = await fs.stat(filePath);
  if (st.size > MAX_SYNCTEX_INFLATE_BYTES) {
    throw new AppError(
      413,
      'synctex_too_large',
      `SyncTeX file exceeds maximum allowed size (${MAX_SYNCTEX_INFLATE_BYTES} bytes)`,
    );
  }
  const buf = await fs.readFile(filePath);
  return parseSyncTeXBufferAsync(buf, options);
}
