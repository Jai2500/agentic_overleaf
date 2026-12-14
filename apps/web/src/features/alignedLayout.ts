export interface AlignedLayoutInputItem {
  id: string;
  line: number;
  estimatedHeight: number;
}

export interface AlignedLayoutPosition {
  id: string;
  line: number;
  idealTop: number;
  top: number;
  estimatedHeight: number;
  visibility: 'visible' | 'above' | 'below';
}

export interface AlignedLayoutResult {
  positions: AlignedLayoutPosition[];
  byId: Record<string, AlignedLayoutPosition>;
  totalHeight: number;
  aboveCount: number;
  belowCount: number;
}

const DEFAULT_LINE_HEIGHT_PX = 22;

function resolveRawLineOffset(
  line: number,
  lineOffsets: Record<number, number>,
  sortedKnownLines: number[],
): number {
  if (Object.prototype.hasOwnProperty.call(lineOffsets, line)) {
    return lineOffsets[line];
  }
  if (sortedKnownLines.length === 0) {
    return Math.max(0, (line - 1) * DEFAULT_LINE_HEIGHT_PX);
  }
  // Find nearest measured line to extrapolate cleanly for lines scrolled above/below viewport
  let nearest = sortedKnownLines[0];
  let bestDist = Math.abs(line - nearest);
  for (let i = 1; i < sortedKnownLines.length; i += 1) {
    const candidate = sortedKnownLines[i];
    const dist = Math.abs(line - candidate);
    if (dist < bestDist) {
      nearest = candidate;
      bestDist = dist;
    } else if (candidate > line) {
      break;
    }
  }
  return lineOffsets[nearest] + (line - nearest) * DEFAULT_LINE_HEIGHT_PX;
}

/**
 * Pure anti-overlap vertical layout solver for Editor-Aligned Review Margin cards.
 * - Aligns each card's ideal `top` to the editor viewport-relative Y coordinate of its anchor line.
 * - Sorts by `(line, idealTop)` and sweeps downward so adjacent cards never overlap (`gapPx` separation).
 * - Flags cards whose anchor line is currently scrolled above or below the visible editor viewport.
 */
export function computeAlignedCardPositions(
  items: AlignedLayoutInputItem[],
  lineOffsets: Record<number, number>,
  gapPx = 8,
  viewportHeight = 800,
): AlignedLayoutResult {
  if (items.length === 0) {
    return {
      positions: [],
      byId: {},
      totalHeight: Math.max(0, viewportHeight),
      aboveCount: 0,
      belowCount: 0,
    };
  }

  const sortedKnownLines = Object.keys(lineOffsets)
    .map((k) => Number(k))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);

  const enriched = items.map((item, index) => {
    const safeLine = Math.max(1, Math.floor(item.line || 1));
    const safeHeight = Math.max(24, Math.round(item.estimatedHeight || 96));
    const rawY = resolveRawLineOffset(safeLine, lineOffsets, sortedKnownLines);
    const visibility: 'visible' | 'above' | 'below' =
      rawY < -16 ? 'above' : rawY > viewportHeight + 16 ? 'below' : 'visible';
    const idealTop = Math.max(0, Math.round(rawY));
    return {
      id: item.id,
      line: safeLine,
      estimatedHeight: safeHeight,
      idealTop,
      visibility,
      index,
    };
  });

  enriched.sort((a, b) => {
    if (a.line !== b.line) return a.line - b.line;
    if (a.idealTop !== b.idealTop) return a.idealTop - b.idealTop;
    return a.index - b.index;
  });

  const positions: AlignedLayoutPosition[] = [];
  const byId: Record<string, AlignedLayoutPosition> = {};
  let prevBottom = -gapPx;
  let aboveCount = 0;
  let belowCount = 0;

  for (const item of enriched) {
    if (item.visibility === 'above') aboveCount += 1;
    if (item.visibility === 'below') belowCount += 1;

    const top = Math.max(item.idealTop, prevBottom + gapPx);
    const pos: AlignedLayoutPosition = {
      id: item.id,
      line: item.line,
      idealTop: item.idealTop,
      top,
      estimatedHeight: item.estimatedHeight,
      visibility: item.visibility,
    };
    positions.push(pos);
    byId[item.id] = pos;
    prevBottom = top + item.estimatedHeight;
  }

  return {
    positions,
    byId,
    totalHeight: Math.max(viewportHeight, prevBottom + 16),
    aboveCount,
    belowCount,
  };
}
