export interface VisualDiffResult {
  diffData: Uint8ClampedArray;
  changedPixels: number;
  totalPixels: number;
  changedRatio: number;
  hasVisualChange: boolean;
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
  ctx.drawImage(sourceCanvas, 0, 0);
  return ctx.getImageData(0, 0, width, height).data;
}
