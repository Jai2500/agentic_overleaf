export interface VisualDiffResult {
  diffData: Uint8ClampedArray;
  changedPixels: number;
  totalPixels: number;
  changedRatio: number;
  hasVisualChange: boolean;
}

export interface PdfContentBand {
  yStart: number;
  yEnd: number;
}

export interface PdfBandDiffResult {
  removedBands: PdfContentBand[];
  addedBands: PdfContentBand[];
  hasVisualChange: boolean;
  changedBandCount: number;
}

export function createBlankWhiteRgba(width: number, height: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  out.fill(255);
  return out;
}

/**
 * Computes a BlattBot-style visual PDF pixel diff between two RGBA buffers:
 * - Unchanged pixels render softly dimmed/grayscale so edits pop crisply.
 * - Removed ink (darker in Base than Proposal) tints vivid red.
 * - Added ink (darker in Proposal than Base) tints vivid emerald green.
 */
export function computeCanvasPixelDiff(
  baseData: Uint8ClampedArray,
  propData: Uint8ClampedArray,
  width: number,
  height: number,
  threshold = 18,
): VisualDiffResult {
  const totalPixels = Math.max(0, width * height);
  const diffData = new Uint8ClampedArray(totalPixels * 4);
  let changedPixels = 0;

  for (let i = 0; i < totalPixels; i += 1) {
    const off = i * 4;
    const bA = (baseData[off + 3] ?? 255) / 255;
    const pA = (propData[off + 3] ?? 255) / 255;

    // Composite over white so transparent pixels behave like white paper
    const bR = Math.round((baseData[off] ?? 255) * bA + 255 * (1 - bA));
    const bG = Math.round((baseData[off + 1] ?? 255) * bA + 255 * (1 - bA));
    const bB = Math.round((baseData[off + 2] ?? 255) * bA + 255 * (1 - bA));

    const pR = Math.round((propData[off] ?? 255) * pA + 255 * (1 - pA));
    const pG = Math.round((propData[off + 1] ?? 255) * pA + 255 * (1 - pA));
    const pB = Math.round((propData[off + 2] ?? 255) * pA + 255 * (1 - pA));

    const maxChannelDelta = Math.max(Math.abs(bR - pR), Math.abs(bG - pG), Math.abs(bB - pB));

    if (maxChannelDelta <= threshold) {
      // Unchanged pixel: softly dimmed grayscale so colored diff ink pops
      const lum = 0.299 * pR + 0.587 * pG + 0.114 * pB;
      const dimmed = Math.round(255 - (255 - lum) * 0.42);
      diffData[off] = dimmed;
      diffData[off + 1] = dimmed;
      diffData[off + 2] = dimmed;
      diffData[off + 3] = 255;
    } else {
      changedPixels += 1;
      const baseLum = 0.299 * bR + 0.587 * bG + 0.114 * bB;
      const propLum = 0.299 * pR + 0.587 * pG + 0.114 * pB;

      if (baseLum < propLum) {
        // Removed ink (darker in base -> lighter/gone in proposal): vivid red tint
        diffData[off] = Math.round(239 * 0.85 + bR * 0.15);
        diffData[off + 1] = Math.round(68 * 0.85 + bG * 0.15);
        diffData[off + 2] = Math.round(68 * 0.85 + bB * 0.15);
        diffData[off + 3] = 255;
      } else {
        // Added ink or modified color in proposal: vivid emerald green tint
        diffData[off] = Math.round(16 * 0.85 + pR * 0.15);
        diffData[off + 1] = Math.round(185 * 0.85 + pG * 0.15);
        diffData[off + 2] = Math.round(129 * 0.85 + pB * 0.15);
        diffData[off + 3] = 255;
      }
    }
  }

  return {
    diffData,
    changedPixels,
    totalPixels,
    changedRatio: totalPixels > 0 ? changedPixels / totalPixels : 0,
    hasVisualChange: changedPixels > 0,
  };
}

/**
 * Draws an optional canvas onto a white `width × height` offscreen canvas
 * and extracts normalized RGBA bytes (handles missing or differently sized pages).
 */
export function extractNormalizedCanvasRgba(
  sourceCanvas: HTMLCanvasElement | null,
  width: number,
  height: number,
): Uint8ClampedArray {
  if (!sourceCanvas || width <= 0 || height <= 0) {
    return createBlankWhiteRgba(Math.max(1, width), Math.max(1, height));
  }
  const tmp = document.createElement('canvas');
  tmp.width = width;
  tmp.height = height;
  const ctx = tmp.getContext('2d');
  if (!ctx) {
    return createBlankWhiteRgba(width, height);
  }
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(sourceCanvas, 0, 0, width, height);
  return ctx.getImageData(0, 0, width, height).data;
}

interface BandDescriptor extends PdfContentBand {
  height: number;
  profile: Float32Array;
  profileSum: number;
}

function pixelInkDarkness(rgba: Uint8ClampedArray, off: number): number {
  const a = (rgba[off + 3] ?? 255) / 255;
  const r = (rgba[off] ?? 255) * a + 255 * (1 - a);
  const g = (rgba[off + 1] ?? 255) * a + 255 * (1 - a);
  const b = (rgba[off + 2] ?? 255) * a + 255 * (1 - a);
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  return Math.max(0, 255 - lum);
}

function extractContentBands(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  mergeGapPx = 2,
  inkThreshold = 12,
): BandDescriptor[] {
  if (width <= 0 || height <= 0) return [];

  // 1. Identify non-blank rows containing ink
  const rawBands: PdfContentBand[] = [];
  let inBand = false;
  let startY = 0;

  for (let y = 0; y < height; y += 1) {
    let rowHasInk = false;
    const rowOff = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      if (pixelInkDarkness(rgba, rowOff + x * 4) > inkThreshold) {
        rowHasInk = true;
        break;
      }
    }
    if (rowHasInk && !inBand) {
      inBand = true;
      startY = y;
    } else if (!rowHasInk && inBand) {
      inBand = false;
      rawBands.push({ yStart: startY, yEnd: y - 1 });
    }
  }
  if (inBand) {
    rawBands.push({ yStart: startY, yEnd: height - 1 });
  }

  // 2. Merge consecutive bands separated by <= mergeGapPx blank rows
  const merged: PdfContentBand[] = [];
  for (const band of rawBands) {
    const prev = merged[merged.length - 1];
    if (prev && band.yStart - prev.yEnd - 1 <= mergeGapPx) {
      prev.yEnd = band.yEnd;
    } else {
      merged.push({ yStart: band.yStart, yEnd: band.yEnd });
    }
  }

  // 3. Compute compact 2x64 normalized ink-profile signature for each band
  const hBins = Math.min(64, width);
  const vSplits = 2;
  const profileLen = hBins * vSplits;

  return merged.map((band) => {
    const bandHeight = band.yEnd - band.yStart + 1;
    const profile = new Float32Array(profileLen);
    const counts = new Uint32Array(profileLen);

    for (let y = band.yStart; y <= band.yEnd; y += 1) {
      const vIdx = bandHeight > 1 && y - band.yStart >= bandHeight / 2 ? 1 : 0;
      const rowOff = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        const hIdx = Math.min(hBins - 1, Math.floor((x * hBins) / width));
        const cell = vIdx * hBins + hIdx;
        profile[cell] += pixelInkDarkness(rgba, rowOff + x * 4);
        counts[cell] += 1;
      }
    }

    let profileSum = 0;
    for (let i = 0; i < profileLen; i += 1) {
      if (counts[i] > 0) {
        profile[i] /= counts[i];
      }
      profileSum += profile[i];
    }

    return {
      yStart: band.yStart,
      yEnd: band.yEnd,
      height: bandHeight,
      profile,
      profileSum,
    };
  });
}

function areBandsSimilar(a: BandDescriptor, b: BandDescriptor): boolean {
  const maxHeight = Math.max(a.height, b.height);
  const heightTol = Math.max(2, Math.round(maxHeight * 0.15));
  if (Math.abs(a.height - b.height) > heightTol) {
    return false;
  }

  const len = Math.min(a.profile.length, b.profile.length);
  if (len === 0) return true;

  let l1Diff = 0;
  let maxBinDiff = 0;
  for (let i = 0; i < len; i += 1) {
    const d = Math.abs(a.profile[i] - b.profile[i]);
    l1Diff += d;
    if (d > maxBinDiff) maxBinDiff = d;
  }

  const mad = l1Diff / len;
  const denom = Math.max(a.profileSum, b.profileSum, 1);
  const relDiff = l1Diff / denom;

  return mad <= 4.0 && relDiff <= 0.14 && maxBinDiff <= 32;
}

/**
 * Shift-tolerant Horizontal Content-Band LCS Diff:
 * Segments Base and Proposal pages into horizontal content bands, aligns identical
 * bands via exact LCS (even when shifted vertically by insertions/deletions), and
 * returns only genuinely removed Base bands and genuinely added/changed Proposal bands.
 */
export function computePdfBandDiff(
  baseRgba: Uint8ClampedArray,
  propRgba: Uint8ClampedArray,
  width: number,
  height: number,
): PdfBandDiffResult {
  if (width <= 0 || height <= 0) {
    return {
      removedBands: [],
      addedBands: [],
      hasVisualChange: false,
      changedBandCount: 0,
    };
  }

  const baseBands = extractContentBands(baseRgba, width, height);
  const propBands = extractContentBands(propRgba, width, height);

  const m = baseBands.length;
  const n = propBands.length;

  if (m === 0 && n === 0) {
    return {
      removedBands: [],
      addedBands: [],
      hasVisualChange: false,
      changedBandCount: 0,
    };
  }

  // Exact LCS DP table (flat Uint16Array for speed & minimal GC)
  const stride = n + 1;
  const dp = new Uint16Array((m + 1) * stride);

  for (let i = m - 1; i >= 0; i -= 1) {
    const rowOff = i * stride;
    const nextRowOff = (i + 1) * stride;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (areBandsSimilar(baseBands[i], propBands[j])) {
        dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
      } else {
        const down = dp[nextRowOff + j];
        const right = dp[rowOff + j + 1];
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const matchedBase = new Uint8Array(m);
  const matchedProp = new Uint8Array(n);
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (
      areBandsSimilar(baseBands[i], propBands[j]) &&
      dp[i * stride + j] === dp[(i + 1) * stride + j + 1] + 1
    ) {
      matchedBase[i] = 1;
      matchedProp[j] = 1;
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }

  const removedBands: PdfContentBand[] = [];
  for (let bi = 0; bi < m; bi += 1) {
    if (!matchedBase[bi]) {
      removedBands.push({ yStart: baseBands[bi].yStart, yEnd: baseBands[bi].yEnd });
    }
  }

  const addedBands: PdfContentBand[] = [];
  for (let pi = 0; pi < n; pi += 1) {
    if (!matchedProp[pi]) {
      addedBands.push({ yStart: propBands[pi].yStart, yEnd: propBands[pi].yEnd });
    }
  }

  const changedBandCount = removedBands.length + addedBands.length;
  return {
    removedBands,
    addedBands,
    hasVisualChange: changedBandCount > 0,
    changedBandCount,
  };
}
