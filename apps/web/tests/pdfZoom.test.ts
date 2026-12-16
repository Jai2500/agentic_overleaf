import { describe, expect, it } from 'vitest';
import {
  PDF_DEFAULT_SCALE,
  PDF_MAX_SCALE,
  PDF_MIN_SCALE,
  clampPdfScale,
  computeVisiblePageWindow,
  computeZoomScrollLeft,
  computeZoomScrollTop,
} from '../src/pdf/PdfViewer';

describe('PDF smooth zoom & viewport-virtualized page helpers', () => {
  it('clamps PDF zoom scale to [0.5, 2.5] and rounds cleanly to 2 decimals', () => {
    expect(clampPdfScale(0.1)).toBe(PDF_MIN_SCALE);
    expect(clampPdfScale(4.0)).toBe(PDF_MAX_SCALE);
    expect(clampPdfScale(1.1500001)).toBe(1.15);
    expect(clampPdfScale(1.326)).toBe(1.33);
    expect(clampPdfScale(Number.NaN)).toBe(PDF_DEFAULT_SCALE);
    expect(clampPdfScale(Number.POSITIVE_INFINITY)).toBe(PDF_DEFAULT_SCALE);
  });

  it('preserves viewport reading midpoint proportionally when zooming in or out', () => {
    // Viewport height 800, scrollTop 600 => midpoint = 1000 at 1.0x
    // Zooming to 2.0x => new midpoint = 2000 => new scrollTop = 2000 - 400 = 1600
    expect(
      computeZoomScrollTop({
        scrollTop: 600,
        clientHeight: 800,
        prevScale: 1.0,
        nextScale: 2.0,
      }),
    ).toBe(1600);

    // Zooming back to 1.0x restores exact scrollTop 600
    expect(
      computeZoomScrollTop({
        scrollTop: 1600,
        clientHeight: 800,
        prevScale: 2.0,
        nextScale: 1.0,
      }),
    ).toBe(600);

    // Never returns negative scrollTop when zooming out near the top of page 1
    expect(
      computeZoomScrollTop({
        scrollTop: 20,
        clientHeight: 800,
        prevScale: 2.0,
        nextScale: 0.5,
      }),
    ).toBe(0);
  });

  it('preserves horizontal scrollLeft midpoint on zoom and clamps cleanly to [0, scrollWidth - clientWidth]', () => {
    // Viewport width 600, zoomed page scrollWidth 1200 => maxScrollLeft = 600
    expect(
      computeZoomScrollLeft({
        scrollLeft: 0,
        clientWidth: 600,
        scrollWidth: 1200,
        prevScale: 1.0,
        nextScale: 2.0,
      }),
    ).toBe(300);

    // Clamps to maxScrollLeft when raw midpoint exceeds horizontal overflow
    expect(
      computeZoomScrollLeft({
        scrollLeft: 400,
        clientWidth: 600,
        scrollWidth: 1000,
        prevScale: 1.0,
        nextScale: 2.5,
      }),
    ).toBe(400);

    // Returns 0 when page fits inside viewport
    expect(
      computeZoomScrollLeft({
        scrollLeft: 0,
        clientWidth: 800,
        scrollWidth: 800,
        prevScale: 1.0,
        nextScale: 1.2,
      }),
    ).toBe(0);
  });

  it('computes initial and clamped visible page windows accurately', () => {
    // Initial window on a 20-page paper covers pages 1..3
    expect(Array.from(computeVisiblePageWindow(1, 20, 2))).toEqual([1, 2, 3]);

    // Middle window around page 10 with radius 1 covers 9..11
    expect(Array.from(computeVisiblePageWindow(10, 20, 1))).toEqual([9, 10, 11]);

    // End of document clamps cleanly to numPages
    expect(Array.from(computeVisiblePageWindow(5, 5, 2))).toEqual([3, 4, 5]);

    // Short 2-page PDF clamps cleanly
    expect(Array.from(computeVisiblePageWindow(1, 2, 2))).toEqual([1, 2]);

    // Empty / 0-page document yields empty set
    expect(Array.from(computeVisiblePageWindow(1, 0, 2))).toEqual([]);
  });
});
