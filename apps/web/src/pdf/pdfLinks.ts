export const MAX_PDF_LINKS_PER_PAGE = 500;
export const MAX_JUMP_BACK_STACK = 10;

export type PdfNamedAction = 'FirstPage' | 'LastPage' | 'NextPage' | 'PrevPage' | 'GoBack';

const VALID_NAMED_ACTIONS: ReadonlySet<string> = new Set<PdfNamedAction>([
  'FirstPage',
  'LastPage',
  'NextPage',
  'PrevPage',
  'GoBack',
]);

// eslint-disable-next-line no-control-regex
const UNSAFE_URL_CHARS_RE = /[\u0000-\u001f\u007f\s\\]/;

interface PdfPageLinkBase {
  id: string;
  /** Scale-1 CSS coordinates (in PDF points / CSS px at scale = 1) */
  left: number;
  top: number;
  width: number;
  height: number;
}

export type PdfPageLink =
  | (PdfPageLinkBase & { kind: 'internal'; dest: string | unknown[] })
  | (PdfPageLinkBase & { kind: 'action'; action: PdfNamedAction })
  | (PdfPageLinkBase & { kind: 'external'; url: string });

export interface PdfViewportRectConverter {
  convertToViewportRectangle(rect: number[]): number[];
  width: number;
  height: number;
}

export interface PdfViewportPointConverter {
  convertToViewportPoint(x: number, y: number): number[];
  height: number;
}

/**
 * Strictly validates an external PDF link URL:
 * - Only `http:` and `https:` protocols parsed via `new URL`
 * - Rejects control chars (`\u0000-\u001f\u007f`), whitespace, backslashes
 * - Rejects embedded userinfo (`username`/`password`) to block authority spoofing
 */
export function sanitizePdfExternalUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (UNSAFE_URL_CHARS_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

interface RawPdfAnnotation {
  id?: unknown;
  subtype?: unknown;
  rect?: unknown;
  dest?: unknown;
  action?: unknown;
  url?: unknown;
  unsafeUrl?: unknown;
}

/**
 * Extracts clickable link annotations from a PDF.js `page.getAnnotations()` result,
 * converting PDF rectangles to clamped scale-1 CSS boxes and capping at
 * `MAX_PDF_LINKS_PER_PAGE`.
 */
export function extractPageLinkAnnotations(
  annotations: unknown[],
  baseViewport: PdfViewportRectConverter,
): PdfPageLink[] {
  if (!Array.isArray(annotations)) return [];
  if (
    !Number.isFinite(baseViewport.width) ||
    !Number.isFinite(baseViewport.height) ||
    baseViewport.width <= 0 ||
    baseViewport.height <= 0
  ) {
    return [];
  }

  const links: PdfPageLink[] = [];

  for (let idx = 0; idx < annotations.length && links.length < MAX_PDF_LINKS_PER_PAGE; idx += 1) {
    const raw = annotations[idx];
    if (!raw || typeof raw !== 'object') continue;
    const annot = raw as RawPdfAnnotation;
    if (annot.subtype !== 'Link') continue;

    if (!Array.isArray(annot.rect) || annot.rect.length !== 4) continue;
    const rectNums = annot.rect as unknown[];
    if (
      typeof rectNums[0] !== 'number' ||
      typeof rectNums[1] !== 'number' ||
      typeof rectNums[2] !== 'number' ||
      typeof rectNums[3] !== 'number' ||
      !Number.isFinite(rectNums[0]) ||
      !Number.isFinite(rectNums[1]) ||
      !Number.isFinite(rectNums[2]) ||
      !Number.isFinite(rectNums[3])
    ) {
      continue;
    }

    let vpRect: number[];
    try {
      vpRect = baseViewport.convertToViewportRectangle([
        rectNums[0],
        rectNums[1],
        rectNums[2],
        rectNums[3],
      ]);
    } catch {
      continue;
    }
    if (
      !Array.isArray(vpRect) ||
      vpRect.length < 4 ||
      !Number.isFinite(vpRect[0]) ||
      !Number.isFinite(vpRect[1]) ||
      !Number.isFinite(vpRect[2]) ||
      !Number.isFinite(vpRect[3])
    ) {
      continue;
    }

    const left = Math.max(0, Math.min(baseViewport.width, Math.min(vpRect[0], vpRect[2])));
    const right = Math.max(0, Math.min(baseViewport.width, Math.max(vpRect[0], vpRect[2])));
    const top = Math.max(0, Math.min(baseViewport.height, Math.min(vpRect[1], vpRect[3])));
    const bottom = Math.max(0, Math.min(baseViewport.height, Math.max(vpRect[1], vpRect[3])));
    const width = right - left;
    const height = bottom - top;
    if (width < 1 || height < 1) continue;

    const baseId =
      typeof annot.id === 'string' && annot.id.trim().length > 0 ? annot.id.trim() : 'link';
    const id = `${baseId}-${idx}`;

    // 1. Internal destination (named string or explicit destination array)
    if (
      (typeof annot.dest === 'string' && annot.dest.length > 0) ||
      (Array.isArray(annot.dest) && annot.dest.length > 0)
    ) {
      links.push({
        id,
        kind: 'internal',
        dest: annot.dest,
        left,
        top,
        width,
        height,
      });
      continue;
    }

    // 2. Named navigation action
    if (typeof annot.action === 'string' && VALID_NAMED_ACTIONS.has(annot.action)) {
      links.push({
        id,
        kind: 'action',
        action: annot.action as PdfNamedAction,
        left,
        top,
        width,
        height,
      });
      continue;
    }

    // 3. External URL (strictly sanitized http/https)
    const safeUrl = sanitizePdfExternalUrl(annot.url ?? annot.unsafeUrl);
    if (safeUrl) {
      links.push({
        id,
        kind: 'external',
        url: safeUrl,
        left,
        top,
        width,
        height,
      });
    }
  }

  return links;
}

/**
 * Extracts a target CSS Y offset (in scale-1 points from the top of the target page)
 * from a resolved PDF explicit destination array (`XYZ`, `FitH`, `FitBH`, `FitR`).
 * Returns `null` for page-level fit modes (`Fit`, `FitB`, `FitV`, etc.) or null Y.
 */
export function extractDestinationYOffsetPt(
  destArray: unknown[],
  baseViewport: PdfViewportPointConverter,
): number | null {
  if (!Array.isArray(destArray) || destArray.length < 2) return null;
  if (!Number.isFinite(baseViewport.height) || baseViewport.height <= 0) return null;

  const fitEntry = destArray[1];
  const fitName =
    typeof fitEntry === 'string'
      ? fitEntry
      : fitEntry &&
          typeof fitEntry === 'object' &&
          'name' in fitEntry &&
          typeof (fitEntry as { name?: unknown }).name === 'string'
        ? (fitEntry as { name: string }).name
        : null;

  if (!fitName) return null;

  let pdfY: unknown;
  switch (fitName) {
    case 'XYZ':
      pdfY = destArray[3];
      break;
    case 'FitH':
    case 'FitBH':
      pdfY = destArray[2];
      break;
    case 'FitR':
      pdfY = destArray[5];
      break;
    default:
      return null;
  }

  if (typeof pdfY !== 'number' || !Number.isFinite(pdfY)) {
    return null;
  }

  let vpPoint: number[];
  try {
    vpPoint = baseViewport.convertToViewportPoint(0, pdfY);
  } catch {
    return null;
  }

  if (!Array.isArray(vpPoint) || typeof vpPoint[1] !== 'number' || !Number.isFinite(vpPoint[1])) {
    return null;
  }

  return Math.max(0, Math.min(baseViewport.height, vpPoint[1]));
}
