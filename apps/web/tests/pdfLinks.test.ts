import { describe, expect, it } from 'vitest';
import {
  MAX_PDF_LINKS_PER_PAGE,
  extractDestinationYOffsetPt,
  extractPageLinkAnnotations,
  sanitizePdfExternalUrl,
  type PdfViewportPointConverter,
  type PdfViewportRectConverter,
} from '../src/pdf/pdfLinks';

/**
 * Standard Letter-size (612 x 792 pt) PDF.js scale-1 viewport helper:
 * PDF origin is bottom-left (y up); CSS viewport origin is top-left (y down).
 */
function makeLetterViewport(): PdfViewportRectConverter & PdfViewportPointConverter {
  const width = 612;
  const height = 792;
  return {
    width,
    height,
    convertToViewportRectangle(rect: number[]): number[] {
      const [x1, y1, x2, y2] = rect;
      return [x1, height - y1, x2, height - y2];
    },
    convertToViewportPoint(x: number, y: number): number[] {
      return [x, height - y];
    },
  };
}

describe('sanitizePdfExternalUrl', () => {
  it('accepts valid http and https URLs and returns normalized href', () => {
    expect(sanitizePdfExternalUrl('https://arxiv.org/abs/1706.03762')).toBe(
      'https://arxiv.org/abs/1706.03762',
    );
    expect(sanitizePdfExternalUrl('  http://example.org/paper?page=2#sec1  ')).toBe(
      'http://example.org/paper?page=2#sec1',
    );
  });

  it('rejects javascript:, data:, file:, vbscript:, userinfo spoofing, control chars, whitespace, and non-strings', () => {
    expect(sanitizePdfExternalUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizePdfExternalUrl('JAVASCRIPT:alert(1)')).toBeNull();
    expect(sanitizePdfExternalUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(sanitizePdfExternalUrl('file:///etc/passwd')).toBeNull();
    expect(sanitizePdfExternalUrl('vbscript:msgbox(1)')).toBeNull();
    expect(sanitizePdfExternalUrl('https://arxiv.org@evil.com/paper')).toBeNull();
    expect(sanitizePdfExternalUrl('https://user:secret@evil.com/paper')).toBeNull();
    expect(sanitizePdfExternalUrl('https://example.com/\u0007bad')).toBeNull();
    expect(sanitizePdfExternalUrl('https://example.com/foo bar')).toBeNull();
    expect(sanitizePdfExternalUrl('https://example.com/foo\\bar')).toBeNull();
    expect(sanitizePdfExternalUrl('')).toBeNull();
    expect(sanitizePdfExternalUrl(null)).toBeNull();
    expect(sanitizePdfExternalUrl(42)).toBeNull();
  });
});

describe('extractPageLinkAnnotations', () => {
  const viewport = makeLetterViewport();

  it('extracts internal named dest, explicit dest, named action, and sanitized external URL with normalized coordinates', () => {
    const annotations = [
      // Non-Link annotation ignored
      { id: 'tx1', subtype: 'Text', rect: [10, 10, 50, 50], url: 'https://ignored.example' },
      // Internal named destination (\cref / \cite / TOC hyperref)
      { id: 'a1', subtype: 'Link', rect: [72, 680, 140, 694], dest: 'cite.vaswani2017' },
      // Explicit destination array
      {
        id: 'a2',
        subtype: 'Link',
        rect: [200, 500, 260, 515],
        dest: [{ num: 12, gen: 0 }, { name: 'XYZ' }, 72, 700, null],
      },
      // Named action
      { id: 'a3', subtype: 'Link', rect: [10, 20, 40, 35], action: 'FirstPage' },
      // Safe external URL via unsafeUrl fallback (when PDF.js leaves url undefined/null)
      {
        id: 'a4',
        subtype: 'Link',
        rect: [100, 100, 300, 114],
        url: null,
        unsafeUrl: 'https://doi.org/10.48550/arXiv.1706.03762',
      },
      // Unsafe external URL rejected
      {
        id: 'a5',
        subtype: 'Link',
        rect: [100, 200, 200, 214],
        url: 'javascript:alert(1)',
      },
      // Degenerate < 1px box skipped
      { id: 'a6', subtype: 'Link', rect: [100, 300, 100.4, 310], dest: 'sec.1' },
      // Out-of-bounds rect clamped to page bounds
      { id: 'a7', subtype: 'Link', rect: [-20, 780, 40, 810], dest: 'top' },
    ];

    const links = extractPageLinkAnnotations(annotations, viewport);

    expect(links).toEqual([
      {
        id: 'a1-1',
        kind: 'internal',
        dest: 'cite.vaswani2017',
        left: 72,
        top: 792 - 694,
        width: 68,
        height: 14,
      },
      {
        id: 'a2-2',
        kind: 'internal',
        dest: [{ num: 12, gen: 0 }, { name: 'XYZ' }, 72, 700, null],
        left: 200,
        top: 792 - 515,
        width: 60,
        height: 15,
      },
      {
        id: 'a3-3',
        kind: 'action',
        action: 'FirstPage',
        left: 10,
        top: 792 - 35,
        width: 30,
        height: 15,
      },
      {
        id: 'a4-4',
        kind: 'external',
        url: 'https://doi.org/10.48550/arXiv.1706.03762',
        left: 100,
        top: 792 - 114,
        width: 200,
        height: 14,
      },
      {
        id: 'a7-7',
        kind: 'internal',
        dest: 'top',
        left: 0,
        top: 0,
        width: 40,
        height: 12,
      },
    ]);
  });

  it('caps extracted links at MAX_PDF_LINKS_PER_PAGE (500)', () => {
    const many = Array.from({ length: MAX_PDF_LINKS_PER_PAGE + 120 }, (_, i) => ({
      id: `lnk_${i}`,
      subtype: 'Link',
      rect: [10, 10, 50, 25],
      dest: `sec.${i}`,
    }));
    const links = extractPageLinkAnnotations(many, viewport);
    expect(links).toHaveLength(MAX_PDF_LINKS_PER_PAGE);
  });
});

describe('extractDestinationYOffsetPt', () => {
  const viewport = makeLetterViewport();

  it('converts XYZ, FitH, FitBH, and FitR vertical offsets to clamped top-down CSS points', () => {
    // XYZ: [ref, { name: 'XYZ' }, left, top, zoom] -> pdfY = 692 => cssY = 792 - 692 = 100
    expect(
      extractDestinationYOffsetPt([{ num: 1, gen: 0 }, { name: 'XYZ' }, 72, 692, null], viewport),
    ).toBe(100);

    // FitH: [ref, { name: 'FitH' }, top] -> pdfY = 500 => cssY = 292
    expect(
      extractDestinationYOffsetPt([{ num: 1, gen: 0 }, { name: 'FitH' }, 500], viewport),
    ).toBe(292);

    // FitBH: [ref, { name: 'FitBH' }, top] -> pdfY = 792 => cssY = 0
    expect(
      extractDestinationYOffsetPt([{ num: 1, gen: 0 }, { name: 'FitBH' }, 792], viewport),
    ).toBe(0);

    // FitR: [ref, { name: 'FitR' }, left, bottom, right, top] -> pdfY = 400 => cssY = 392
    expect(
      extractDestinationYOffsetPt(
        [{ num: 1, gen: 0 }, { name: 'FitR' }, 50, 100, 550, 400],
        viewport,
      ),
    ).toBe(392);

    // Clamps out-of-range pdfY safely to [0, height]
    expect(
      extractDestinationYOffsetPt([{ num: 1, gen: 0 }, { name: 'XYZ' }, 0, 9999, null], viewport),
    ).toBe(0);
    expect(
      extractDestinationYOffsetPt([{ num: 1, gen: 0 }, { name: 'XYZ' }, 0, -50, null], viewport),
    ).toBe(792);
  });

  it('returns null for Fit, FitB, null XYZ top, or malformed destinations', () => {
    expect(extractDestinationYOffsetPt([{ num: 1, gen: 0 }, { name: 'Fit' }], viewport)).toBeNull();
    expect(extractDestinationYOffsetPt([{ num: 1, gen: 0 }, { name: 'FitB' }], viewport)).toBeNull();
    expect(
      extractDestinationYOffsetPt([{ num: 1, gen: 0 }, { name: 'XYZ' }, 72, null, null], viewport),
    ).toBeNull();
    expect(extractDestinationYOffsetPt([], viewport)).toBeNull();
  });
});
