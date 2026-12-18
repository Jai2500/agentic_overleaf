import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import {
  RefreshCw,
  ZoomIn,
  ZoomOut,
  ChevronLeft,
  ChevronRight,
  AlertCircle,
  AlertTriangle,
  Terminal,
  Copy,
  Check,
  Sparkles,
  FileWarning,
  Layers,
  ScanEye,
  Columns2,
  SlidersHorizontal,
  ChevronUp,
  ChevronDown,
  Lock,
  Zap,
} from 'lucide-react';
import type { CompileDiagnostic, Principal, ProjectMemberRole, SyncTeXRect } from '@colatex/shared';
import { getRoleCapabilities } from '../stores/permissions';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useResolvedTheme } from '../stores/useResolvedTheme';
import {
  buildDaemonLaunchCommand,
  healthResponseToDaemonPatch,
  hubStatusToDaemonPatch,
  probeDaemonHealth,
  resolveActivePdfRequest,
  resolveCompileBackend,
  setDaemonAutoCompile,
  synctexInverse,
  triggerLocalCompileFromStore,
} from '../api/daemon';
import { apiClient } from '../api/client';
import {
  computePdfBandDiff,
  extractNormalizedCanvasRgba,
  type PdfContentBand,
} from './visualPdfDiff';
import {
  MAX_JUMP_BACK_STACK,
  extractDestinationYOffsetPt,
  extractPageLinkAnnotations,
  type PdfPageLink,
} from './pdfLinks';

// Configure PDF.js worker using Vite-resolvable ESM worker URL
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url,
).toString();

export const PDF_MIN_SCALE = 0.5;
export const PDF_MAX_SCALE = 2.5;
export const PDF_DEFAULT_SCALE = 1.15;
export const PDF_DEFAULT_PAGE_WIDTH = 612;
export const PDF_DEFAULT_PAGE_HEIGHT = 792;
export const PDF_ZOOM_DEBOUNCE_MS = 140;
export const PDF_MAX_DPR = 2;
export const MAX_PDF_FETCH_BYTES = 50 * 1024 * 1024;

function releaseCanvasBuffer(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

const EMPTY_HIGHLIGHT_RECTS: SyncTeXRect[] = [];

export function clampPdfScale(scale: number): number {
  if (!Number.isFinite(scale)) return PDF_DEFAULT_SCALE;
  const clamped = Math.max(PDF_MIN_SCALE, Math.min(PDF_MAX_SCALE, scale));
  return Math.round(clamped * 100) / 100;
}

/**
 * Computes the PDF zoom scale that fits `columns` pages of width `pageWidth`
 * inside `viewportWidth` (minus horizontal padding and inter-column gap),
 * clamped cleanly to `[PDF_MIN_SCALE, PDF_MAX_SCALE]`.
 */
export function computeFitWidthScale(params: {
  viewportWidth: number;
  pageWidth: number;
  horizontalPadding?: number;
  columns?: number;
}): number {
  const { viewportWidth, pageWidth, horizontalPadding = 36, columns = 1 } = params;
  if (
    !Number.isFinite(viewportWidth) ||
    !Number.isFinite(pageWidth) ||
    !Number.isFinite(horizontalPadding) ||
    !Number.isFinite(columns) ||
    viewportWidth <= 0 ||
    pageWidth <= 0 ||
    horizontalPadding < 0 ||
    columns <= 0
  ) {
    return PDF_DEFAULT_SCALE;
  }
  const safeColumns = Math.max(1, Math.floor(columns));
  const available = Math.max(
    120,
    (viewportWidth - horizontalPadding - (safeColumns - 1) * 12) / safeColumns,
  );
  return clampPdfScale(available / pageWidth);
}

/**
 * Preserves the reading midpoint in the PDF scroll container when zooming from
 * `prevScale` to `nextScale`.
 */
export function computeZoomScrollTop(params: {
  scrollTop: number;
  clientHeight: number;
  prevScale: number;
  nextScale: number;
}): number {
  const { scrollTop, clientHeight, prevScale, nextScale } = params;
  if (
    !Number.isFinite(scrollTop) ||
    !Number.isFinite(clientHeight) ||
    !Number.isFinite(prevScale) ||
    !Number.isFinite(nextScale) ||
    prevScale <= 0 ||
    nextScale <= 0
  ) {
    return Math.max(0, Number.isFinite(scrollTop) ? Math.round(scrollTop) : 0);
  }
  const midpoint = scrollTop + clientHeight / 2;
  const nextTop = midpoint * (nextScale / prevScale) - clientHeight / 2;
  return Math.max(0, Math.round(nextTop));
}

/**
 * Preserves the horizontal reading midpoint when zooming, clamped to
 * `[0, Math.max(0, scrollWidth - clientWidth)]` so zoomed pages stay centered
 * horizontally and remain scrollable all the way to both left and right edges.
 */
export function computeZoomScrollLeft(params: {
  scrollLeft: number;
  clientWidth: number;
  scrollWidth: number;
  prevScale: number;
  nextScale: number;
}): number {
  const { scrollLeft, clientWidth, scrollWidth, prevScale, nextScale } = params;
  const maxScrollLeft =
    Number.isFinite(scrollWidth) && Number.isFinite(clientWidth)
      ? Math.max(0, Math.round(scrollWidth - clientWidth))
      : 0;
  if (maxScrollLeft === 0) return 0;
  const raw = computeZoomScrollTop({
    scrollTop: scrollLeft,
    clientHeight: clientWidth,
    prevScale,
    nextScale,
  });
  return Math.max(0, Math.min(maxScrollLeft, raw));
}

/**
 * Computes a fallback/initial visible page window around `centerPage` clamped to `[1, numPages]`.
 * On initial document load (`centerPage = 1, radius = 2`), yields pages `{1, 2, 3}`.
 */
export function computeVisiblePageWindow(
  centerPage: number,
  numPages: number,
  radius = 2,
): Set<number> {
  const result = new Set<number>();
  if (!Number.isFinite(numPages) || numPages <= 0) return result;
  const total = Math.floor(numPages);
  const safeCenter = Math.max(1, Math.min(total, Math.floor(centerPage || 1)));
  const safeRadius = Math.max(0, Math.floor(radius));
  const start = Math.max(1, safeCenter - safeRadius);
  const end = Math.min(total, safeCenter + safeRadius);
  for (let p = start; p <= end; p += 1) {
    result.add(p);
  }
  return result;
}

interface PdfPageCardProps {
  doc: pdfjsLib.PDFDocumentProxy;
  docVersion: number;
  pageNumber: number;
  scale: number;
  renderScale: number;
  defaultWidth: number;
  defaultHeight: number;
  isVisible: boolean;
  shouldInvertPdf: boolean;
  highlightRects: SyncTeXRect[];
  registerPageEl: (pageNumber: number, el: HTMLDivElement | null) => void;
  onInverseSync: (pageNumber: number, xPt: number, yPt: number) => void | Promise<void>;
  onNavigateLink: (
    link: Extract<PdfPageLink, { kind: 'internal' | 'action' }>,
  ) => void | Promise<void>;
}

/**
 * Single rendered PDF page with instant CSS zoom, debounced double-buffered
 * zero-white-flash canvas rasterization, viewport-virtualized rendering,
 * selectable PDF.js TextLayer, per-page inverse SyncTeX, and forward SyncTeX highlights.
 */
const PdfPageCard: React.FC<PdfPageCardProps> = React.memo(
  ({
    doc,
    docVersion,
    pageNumber,
    scale,
    renderScale,
    defaultWidth,
    defaultHeight,
    isVisible,
    shouldInvertPdf,
    highlightRects,
    registerPageEl,
    onInverseSync,
    onNavigateLink,
  }) => {
    const visibleCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const offscreenCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const textLayerRef = useRef<HTMLDivElement | null>(null);
    const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);
    const textLayerTaskRef = useRef<pdfjsLib.TextLayer | null>(null);
    const firstHighlightRef = useRef<HTMLDivElement | null>(null);
    const lastRenderedRef = useRef<{
      doc: pdfjsLib.PDFDocumentProxy;
      docVersion: number;
      renderScale: number;
    } | null>(null);
    const linksLoadedForRef = useRef<{
      doc: pdfjsLib.PDFDocumentProxy;
      docVersion: number;
    } | null>(null);

    const [intrinsicSize, setIntrinsicSize] = useState<{ width: number; height: number } | null>(
      null,
    );
    const [textLayerMetrics, setTextLayerMetrics] = useState<{
      width: number;
      height: number;
      scale: number;
    } | null>(null);
    const [pageLinks, setPageLinks] = useState<PdfPageLink[]>([]);

    const baseWidth = intrinsicSize?.width ?? defaultWidth;
    const baseHeight = intrinsicSize?.height ?? defaultHeight;
    const cssWidth = Math.max(1, Math.floor(baseWidth * scale));
    const cssHeight = Math.max(1, Math.floor(baseHeight * scale));

    const pageElRef = useCallback(
      (el: HTMLDivElement | null) => {
        registerPageEl(pageNumber, el);
      },
      [pageNumber, registerPageEl],
    );

    useEffect(() => {
      if (!isVisible) return;
      if (
        lastRenderedRef.current &&
        lastRenderedRef.current.doc === doc &&
        lastRenderedRef.current.docVersion === docVersion &&
        lastRenderedRef.current.renderScale === renderScale
      ) {
        return;
      }

      let cancelled = false;

      (async () => {
        const visibleCanvas = visibleCanvasRef.current;
        if (!visibleCanvas) return;

        const page = await doc.getPage(pageNumber);
        if (cancelled) return;

        const baseViewport = page.getViewport({ scale: 1 });
        setIntrinsicSize((prev) =>
          prev &&
          Math.abs(prev.width - baseViewport.width) < 0.5 &&
          Math.abs(prev.height - baseViewport.height) < 0.5
            ? prev
            : { width: baseViewport.width, height: baseViewport.height },
        );

        const dpr =
          typeof window !== 'undefined'
            ? Math.min(window.devicePixelRatio || 1, PDF_MAX_DPR)
            : 1;
        const viewport = page.getViewport({ scale: renderScale * dpr });

        if (!offscreenCanvasRef.current) {
          offscreenCanvasRef.current = document.createElement('canvas');
        }
        const buffer = offscreenCanvasRef.current;
        buffer.width = Math.max(1, Math.floor(viewport.width));
        buffer.height = Math.max(1, Math.floor(viewport.height));

        const bufCtx = buffer.getContext('2d');
        if (!bufCtx) return;

        if (renderTaskRef.current) {
          try {
            renderTaskRef.current.cancel();
          } catch {
            // ignore cancelled render task
          }
          renderTaskRef.current = null;
        }

        const task = page.render({ canvasContext: bufCtx, viewport });
        renderTaskRef.current = task;
        try {
          await task.promise;
        } catch (err) {
          if (err instanceof Error && err.name === 'RenderingCancelledException') return;
          throw err;
        } finally {
          if (renderTaskRef.current === task) {
            renderTaskRef.current = null;
          }
        }

        if (cancelled || !visibleCanvasRef.current) return;

        // Atomic swap to visible canvas (zero blank flash)
        visibleCanvas.width = buffer.width;
        visibleCanvas.height = buffer.height;

        const visCtx = visibleCanvas.getContext('2d');
        if (visCtx) {
          visCtx.drawImage(buffer, 0, 0);
        }
        // Release temporary offscreen GPU backing buffer immediately after atomic swap
        releaseCanvasBuffer(buffer);

        lastRenderedRef.current = { doc, docVersion, renderScale };

        // Render selectable PDF.js TextLayer aligned to CSS viewport
        const textLayerEl = textLayerRef.current;
        if (textLayerEl) {
          if (textLayerTaskRef.current) {
            try {
              textLayerTaskRef.current.cancel();
            } catch {
              // ignore cancelled text layer
            }
            textLayerTaskRef.current = null;
          }
          textLayerEl.innerHTML = '';
          const cssViewport = page.getViewport({ scale: renderScale });
          const tlWidth = Math.max(1, Math.floor(cssViewport.width));
          const tlHeight = Math.max(1, Math.floor(cssViewport.height));
          textLayerEl.style.setProperty('--scale-factor', String(renderScale));
          setTextLayerMetrics({ width: tlWidth, height: tlHeight, scale: renderScale });

          const textLayer = new pdfjsLib.TextLayer({
            textContentSource: page.streamTextContent(),
            container: textLayerEl,
            viewport: cssViewport,
          });
          textLayerTaskRef.current = textLayer;
          try {
            await textLayer.render();
          } catch {
            // Non-fatal: canvas remains visible even if text layer is cancelled
          } finally {
            if (textLayerTaskRef.current === textLayer) {
              textLayerTaskRef.current = null;
            }
          }
        }
      })().catch(() => {
        // Ignore cancelled page render during rapid recompile/zoom
      });

      return () => {
        cancelled = true;
        try {
          renderTaskRef.current?.cancel();
        } catch {
          // ignore
        }
        try {
          textLayerTaskRef.current?.cancel();
        } catch {
          // ignore
        }
        if (!isVisible) {
          releaseCanvasBuffer(offscreenCanvasRef.current);
        }
      };
    }, [doc, docVersion, pageNumber, renderScale, isVisible]);

    // Lazily fetch & cache clickable PDF link annotations per (doc, docVersion); never re-fetches on zoom
    useEffect(() => {
      const loaded = linksLoadedForRef.current;
      const matchesCurrentDoc =
        loaded !== null && loaded.doc === doc && loaded.docVersion === docVersion;

      if (!matchesCurrentDoc && loaded !== null) {
        linksLoadedForRef.current = null;
        setPageLinks([]);
      }
      if (!isVisible || matchesCurrentDoc) return;

      let cancelled = false;
      (async () => {
        const page = await doc.getPage(pageNumber);
        if (cancelled) return;
        const baseViewport = page.getViewport({ scale: 1 });
        const annotations = await page.getAnnotations({ intent: 'display' });
        if (cancelled) return;
        const extracted = extractPageLinkAnnotations(annotations, baseViewport);
        linksLoadedForRef.current = { doc, docVersion };
        setPageLinks(extracted);
      })().catch(() => {
        // Non-fatal: PDF page remains readable and SyncTeX-clickable without link overlay
      });

      return () => {
        cancelled = true;
      };
    }, [doc, docVersion, pageNumber, isVisible]);

    useEffect(() => {
      return () => {
        releaseCanvasBuffer(offscreenCanvasRef.current);
        offscreenCanvasRef.current = null;
      };
    }, []);

    // Smoothly scroll first forward-SyncTeX highlight rect into view when active on this page
    useEffect(() => {
      if (highlightRects.length === 0) return;
      const frame = requestAnimationFrame(() => {
        firstHighlightRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      });
      return () => cancelAnimationFrame(frame);
    }, [highlightRects]);

    const dispatchInverse = (e: React.MouseEvent<HTMLDivElement>) => {
      const canvas = visibleCanvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const xPt = (e.clientX - rect.left) / scale;
      const yPt = (e.clientY - rect.top) / scale;
      void onInverseSync(pageNumber, xPt, yPt);
    };

    const textLayerStyle = useMemo<React.CSSProperties | undefined>(() => {
      if (!textLayerMetrics) return undefined;
      const ratio = textLayerMetrics.scale > 0 ? scale / textLayerMetrics.scale : 1;
      const needsTransform = Math.abs(ratio - 1) > 0.001;
      return {
        width: `${textLayerMetrics.width}px`,
        height: `${textLayerMetrics.height}px`,
        transformOrigin: '0 0',
        ...(needsTransform ? { transform: `scale(${ratio})` } : {}),
      };
    }, [textLayerMetrics, scale]);

    return (
      <div
        ref={pageElRef}
        data-pdf-page={pageNumber}
        onClick={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            dispatchInverse(e);
          }
        }}
        onDoubleClick={(e) => dispatchInverse(e)}
        style={{ width: `${cssWidth}px`, height: `${cssHeight}px` }}
        className="group/page relative inline-block shadow-md bg-white border border-gray-200 rounded-xs shrink-0 mx-auto cursor-default"
      >
        <canvas
          ref={visibleCanvasRef}
          style={{ width: `${cssWidth}px`, height: `${cssHeight}px` }}
          className={`block ${shouldInvertPdf ? 'colatex-pdf-invert' : ''}`}
        />
        <div
          ref={textLayerRef}
          style={textLayerStyle}
          className="colatex-pdf-text-layer"
        />
        {pageLinks.length > 0 && (
          <div className="colatex-pdf-link-layer pointer-events-none absolute inset-0 z-10">
            {pageLinks.map((link) => {
              const boxStyle: React.CSSProperties = {
                left: `${link.left * scale}px`,
                top: `${link.top * scale}px`,
                width: `${link.width * scale}px`,
                height: `${link.height * scale}px`,
              };
              const linkClasses =
                'colatex-pdf-link pointer-events-auto absolute block cursor-pointer rounded-[2px] hover:bg-indigo-500/15 hover:ring-1 hover:ring-indigo-400/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 transition-colors';

              if (link.kind === 'external') {
                return (
                  <a
                    key={link.id}
                    href={link.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={link.url}
                    aria-label={`Open external link ${link.url}`}
                    onClick={(e) => {
                      if (e.ctrlKey || e.metaKey) {
                        // Let Ctrl/Cmd+Click bubble to SyncTeX inverse-sync instead of opening a background tab
                        e.preventDefault();
                        return;
                      }
                      e.stopPropagation();
                    }}
                    onDoubleClick={(e) => e.stopPropagation()}
                    style={boxStyle}
                    className={linkClasses}
                  />
                );
              }

              const destLabel =
                link.kind === 'internal'
                  ? typeof link.dest === 'string'
                    ? `Jump to ${link.dest.slice(0, 120)}`
                    : 'Jump to destination'
                  : `Go to ${link.action}`;
              return (
                <button
                  key={link.id}
                  type="button"
                  title={destLabel}
                  aria-label={destLabel}
                  onClick={(e) => {
                    if (e.ctrlKey || e.metaKey) {
                      // Let Ctrl/Cmd+Click bubble to SyncTeX inverse-sync
                      return;
                    }
                    e.preventDefault();
                    e.stopPropagation();
                    void onNavigateLink(link);
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                  style={boxStyle}
                  className={linkClasses}
                />
              );
            })}
          </div>
        )}
        {highlightRects.map((rect, idx) => (
          <div
            key={idx}
            ref={idx === 0 ? firstHighlightRef : undefined}
            className="pointer-events-none absolute z-10 bg-amber-300/35 border border-amber-500/70 rounded-xs transition-opacity"
            style={{
              left: `${rect.x * scale}px`,
              top: `${rect.y * scale}px`,
              width: `${Math.max(18, rect.width * scale)}px`,
              height: `${Math.max(12, rect.height * scale)}px`,
            }}
          />
        ))}
        <span className="pointer-events-none absolute bottom-1.5 right-2 z-10 px-1.5 py-0.5 rounded bg-gray-900/60 text-white text-[10px] font-mono opacity-0 group-hover/page:opacity-100 transition-opacity">
          p.{pageNumber}
        </span>
      </div>
    );
  },
);
PdfPageCard.displayName = 'PdfPageCard';

interface VisualDiffPageMetrics {
  hasVisualChange: boolean;
  changedBandCount: number;
  isNewPage: boolean;
  isDeletedPage: boolean;
}

type VisualDiffLayout = 'side_by_side' | 'swipe';

interface VisualDiffPageCardProps {
  baseDoc: pdfjsLib.PDFDocumentProxy | null;
  propDoc: pdfjsLib.PDFDocumentProxy;
  docVersion: number;
  pageNumber: number;
  scale: number;
  renderScale: number;
  defaultWidth: number;
  defaultHeight: number;
  isVisible: boolean;
  layout: VisualDiffLayout;
  shouldInvertPdf: boolean;
  registerPageEl: (pageNumber: number, el: HTMLDivElement | null) => void;
  onMetrics: (pageNumber: number, metrics: VisualDiffPageMetrics) => void;
}

async function renderPdfPageToOffscreen(
  doc: pdfjsLib.PDFDocumentProxy,
  pageNumber: number,
  renderScale: number,
  activeTasks?: Set<pdfjsLib.RenderTask>,
): Promise<HTMLCanvasElement> {
  const page = await doc.getPage(pageNumber);
  const viewport = page.getViewport({ scale: renderScale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(viewport.width));
  canvas.height = Math.max(1, Math.floor(viewport.height));
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const task = page.render({ canvasContext: ctx, viewport });
    activeTasks?.add(task);
    try {
      await task.promise;
    } catch (err) {
      releaseCanvasBuffer(canvas);
      throw err;
    } finally {
      activeTasks?.delete(task);
    }
  }
  return canvas;
}

const BandHighlightOverlay: React.FC<{
  bands: PdfContentBand[];
  variant: 'removed' | 'added';
}> = ({ bands, variant }) => {
  if (bands.length === 0) return null;
  const isRemoved = variant === 'removed';
  return (
    <div className="pointer-events-none absolute inset-0 z-10 overflow-hidden">
      {bands.map((b, idx) => (
        <div
          key={`${variant}-${idx}`}
          style={{
            top: `${Math.max(0, b.yStart - 1)}px`,
            height: `${Math.max(4, b.yEnd - b.yStart + 3)}px`,
            backgroundColor: isRemoved
              ? 'rgba(239, 68, 68, 0.14)'
              : 'rgba(16, 185, 129, 0.14)',
            borderLeft: isRemoved ? '3px solid #ef4444' : '3px solid #10b981',
          }}
          className="absolute left-0 right-0"
        />
      ))}
    </div>
  );
};

const VisualDiffPageCard: React.FC<VisualDiffPageCardProps> = React.memo(
  ({
    baseDoc,
    propDoc,
    docVersion,
    pageNumber,
    scale,
    renderScale,
    defaultWidth,
    defaultHeight,
    isVisible,
    layout,
    shouldInvertPdf,
    registerPageEl,
    onMetrics,
  }) => {
    const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const propCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const swipeContainerRef = useRef<HTMLDivElement | null>(null);
    const swipeDraggingRef = useRef(false);
    const lastRenderedRef = useRef<{
      baseDoc: pdfjsLib.PDFDocumentProxy | null;
      propDoc: pdfjsLib.PDFDocumentProxy;
      docVersion: number;
      renderScale: number;
      layout: VisualDiffLayout;
    } | null>(null);

    const [intrinsicSize, setIntrinsicSize] = useState<{ width: number; height: number } | null>(
      null,
    );
    const [removedBands, setRemovedBands] = useState<PdfContentBand[]>([]);
    const [addedBands, setAddedBands] = useState<PdfContentBand[]>([]);
    const [pageStatus, setPageStatus] = useState<VisualDiffPageMetrics | null>(null);
    const [swipePct, setSwipePct] = useState(50);

    const hasBase = Boolean(baseDoc && pageNumber <= baseDoc.numPages);
    const hasProp = pageNumber <= propDoc.numPages;

    const effectiveCssScale = layout === 'side_by_side' ? Math.max(0.45, scale * 0.68) : scale;
    const baseW = intrinsicSize?.width ?? defaultWidth;
    const baseH = intrinsicSize?.height ?? defaultHeight;
    const displayWidth = Math.max(1, Math.floor(baseW * effectiveCssScale));
    const displayHeight = Math.max(1, Math.floor(baseH * effectiveCssScale));

    const pageElRef = useCallback(
      (el: HTMLDivElement | null) => {
        registerPageEl(pageNumber, el);
      },
      [pageNumber, registerPageEl],
    );

    useEffect(() => {
      if (!isVisible) return;
      if (
        lastRenderedRef.current &&
        lastRenderedRef.current.baseDoc === baseDoc &&
        lastRenderedRef.current.propDoc === propDoc &&
        lastRenderedRef.current.docVersion === docVersion &&
        lastRenderedRef.current.renderScale === renderScale &&
        lastRenderedRef.current.layout === layout
      ) {
        return;
      }

      let cancelled = false;
      const activeTasks = new Set<pdfjsLib.RenderTask>();
      const dpr =
        typeof window !== 'undefined'
          ? Math.min(window.devicePixelRatio || 1, PDF_MAX_DPR)
          : 1;
      const cssScale = layout === 'side_by_side' ? Math.max(0.45, renderScale * 0.68) : renderScale;
      const hiResScale = cssScale * dpr;

      (async () => {
        const [baseOff, propOff] = await Promise.all([
          hasBase && baseDoc
            ? renderPdfPageToOffscreen(baseDoc, pageNumber, hiResScale, activeTasks)
            : Promise.resolve(null),
          hasProp
            ? renderPdfPageToOffscreen(propDoc, pageNumber, hiResScale, activeTasks)
            : Promise.resolve(null),
        ]);
        if (cancelled) {
          releaseCanvasBuffer(baseOff);
          releaseCanvasBuffer(propOff);
          return;
        }

        const hiWidth = Math.max(baseOff?.width ?? 0, propOff?.width ?? 0, 1);
        const hiHeight = Math.max(baseOff?.height ?? 0, propOff?.height ?? 0, 1);
        const cssWidth = Math.max(1, Math.round(hiWidth / dpr));
        const cssHeight = Math.max(1, Math.round(hiHeight / dpr));

        // Compute shift-tolerant LCS content-band diff at crisp 1x CSS resolution
        const baseRgba = extractNormalizedCanvasRgba(baseOff, cssWidth, cssHeight);
        const propRgba = extractNormalizedCanvasRgba(propOff, cssWidth, cssHeight);
        const bandDiff =
          hasBase && hasProp
            ? computePdfBandDiff(baseRgba, propRgba, cssWidth, cssHeight)
            : {
                removedBands: [],
                addedBands: [],
                hasVisualChange: true,
                changedBandCount: 1,
              };

        if (cancelled) {
          releaseCanvasBuffer(baseOff);
          releaseCanvasBuffer(propOff);
          return;
        }

        const drawCrispCanvas = (
          target: HTMLCanvasElement | null,
          source: HTMLCanvasElement | null,
        ) => {
          if (!target) return;
          target.width = hiWidth;
          target.height = hiHeight;
          const ctx = target.getContext('2d');
          if (!ctx) return;
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, hiWidth, hiHeight);
          if (source) {
            ctx.drawImage(source, 0, 0);
          }
        };

        drawCrispCanvas(baseCanvasRef.current, baseOff);
        drawCrispCanvas(propCanvasRef.current, propOff);
        releaseCanvasBuffer(baseOff);
        releaseCanvasBuffer(propOff);

        lastRenderedRef.current = { baseDoc, propDoc, docVersion, renderScale, layout };

        if (cssScale > 0) {
          setIntrinsicSize({ width: cssWidth / cssScale, height: cssHeight / cssScale });
        }
        setRemovedBands(bandDiff.removedBands);
        setAddedBands(bandDiff.addedBands);

        const metrics: VisualDiffPageMetrics = {
          hasVisualChange: bandDiff.hasVisualChange || !hasBase || !hasProp,
          changedBandCount: bandDiff.changedBandCount,
          isNewPage: !hasBase && hasProp,
          isDeletedPage: hasBase && !hasProp,
        };
        setPageStatus(metrics);
        onMetrics(pageNumber, metrics);
      })().catch(() => {
        // Ignore cancelled visual diff render
      });

      return () => {
        cancelled = true;
        for (const task of activeTasks) {
          try {
            task.cancel();
          } catch {
            // ignore
          }
        }
        activeTasks.clear();
      };
    }, [
      baseDoc,
      propDoc,
      docVersion,
      pageNumber,
      renderScale,
      layout,
      hasBase,
      hasProp,
      isVisible,
      onMetrics,
    ]);

  const updateSwipeFromClientX = useCallback((clientX: number) => {
    const el = swipeContainerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSwipePct(Math.max(2, Math.min(98, Math.round(pct * 10) / 10)));
  }, []);

  const badge = pageStatus?.isNewPage
    ? { label: '+ New Page', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' }
    : pageStatus?.isDeletedPage
      ? { label: '- Removed Page', cls: 'bg-red-100 text-red-800 border-red-200' }
      : pageStatus?.hasVisualChange
        ? {
            label: `${pageStatus.changedBandCount} changed region${pageStatus.changedBandCount === 1 ? '' : 's'}`,
            cls: 'bg-amber-100 text-amber-900 border-amber-200',
          }
        : { label: 'Unchanged', cls: 'bg-gray-100 text-gray-500 border-gray-200' };

    return (
      <div
        ref={pageElRef}
        data-pdf-page={pageNumber}
        className="flex flex-col items-center gap-1.5 shrink-0 mx-auto"
      >
        <div className="flex items-center gap-2 text-[11px] font-mono text-gray-600">
          <span className="font-semibold">Page {pageNumber}</span>
          <span
            className={`font-sans text-[10px] font-semibold px-1.5 py-0.5 rounded border ${badge.cls}`}
          >
            {badge.label}
          </span>
        </div>

        {layout === 'side_by_side' ? (
          <div className="flex flex-wrap items-start justify-center gap-3">
            {/* Crisp Base (Live) Page */}
            <div className="flex flex-col items-center gap-1">
              <span className="text-[10px] font-medium text-gray-500">
                Base (Live)
                {removedBands.length > 0 ? ` · ${removedBands.length} removed/edited` : ''}
              </span>
              <div
                style={{ width: `${displayWidth}px`, height: `${displayHeight}px` }}
                className={`relative shadow-md bg-white rounded-xs overflow-hidden ${
                  pageStatus?.isDeletedPage
                    ? 'border-2 border-red-400 ring-1 ring-red-200'
                    : 'border border-gray-200'
                }`}
              >
                <canvas
                  ref={baseCanvasRef}
                  style={{ width: `${displayWidth}px`, height: `${displayHeight}px` }}
                  className={`block ${shouldInvertPdf ? 'colatex-pdf-invert' : ''} ${
                    !hasBase ? 'opacity-20' : ''
                  }`}
                />
                {hasBase && <BandHighlightOverlay bands={removedBands} variant="removed" />}
                {!hasBase && (
                  <div className="absolute inset-0 flex items-center justify-center bg-gray-50/80 border-2 border-dashed border-gray-300 text-xs text-gray-500 font-medium">
                    Not in Base
                  </div>
                )}
              </div>
            </div>

            {/* Crisp Proposal Page */}
            <div className="flex flex-col items-center gap-1">
              <span className="text-[10px] font-semibold text-emerald-700">
                Proposal
                {addedBands.length > 0 ? ` · ${addedBands.length} added/edited` : ''}
              </span>
              <div
                style={{ width: `${displayWidth}px`, height: `${displayHeight}px` }}
                className={`relative shadow-md bg-white rounded-xs overflow-hidden ${
                  pageStatus?.isNewPage
                    ? 'border-2 border-emerald-400 ring-1 ring-emerald-200'
                    : 'border border-emerald-200'
                }`}
              >
                <canvas
                  ref={propCanvasRef}
                  style={{ width: `${displayWidth}px`, height: `${displayHeight}px` }}
                  className={`block ${shouldInvertPdf ? 'colatex-pdf-invert' : ''} ${
                    !hasProp ? 'opacity-20' : ''
                  }`}
                />
                {hasProp && <BandHighlightOverlay bands={addedBands} variant="added" />}
                {!hasProp && (
                  <div className="absolute inset-0 flex items-center justify-center bg-red-50/60 border-2 border-dashed border-red-300 text-xs text-red-700 font-medium">
                    Removed in Proposal
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          /* Swipe Curtain (Before / After) — Two Crisp Canvases, Zero Ghosting */
          <div
            ref={swipeContainerRef}
            onPointerDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              e.currentTarget.setPointerCapture(e.pointerId);
              swipeDraggingRef.current = true;
              updateSwipeFromClientX(e.clientX);
            }}
            onPointerMove={(e) => {
              if (!swipeDraggingRef.current) return;
              updateSwipeFromClientX(e.clientX);
            }}
            onPointerUp={(e) => {
              if (!swipeDraggingRef.current) return;
              swipeDraggingRef.current = false;
              if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                e.currentTarget.releasePointerCapture(e.pointerId);
              }
            }}
            style={{ width: `${displayWidth}px`, height: `${displayHeight}px` }}
            className="relative inline-block shadow-md bg-white border border-gray-300 rounded-xs overflow-hidden select-none cursor-ew-resize"
            title="Drag horizontally to compare Base (left) vs Proposal (right)"
          >
            {/* Right / Underneath Layer: Proposal */}
            <div className="relative">
              <canvas
                ref={propCanvasRef}
                style={{ width: `${displayWidth}px`, height: `${displayHeight}px` }}
                className={`block ${shouldInvertPdf ? 'colatex-pdf-invert' : ''}`}
              />
              {hasProp && <BandHighlightOverlay bands={addedBands} variant="added" />}
            </div>

            {/* Left / Clipped Top Layer: Base */}
            <div
              className="absolute inset-0 overflow-hidden"
              style={{ clipPath: `inset(0 ${100 - swipePct}% 0 0)` }}
            >
              <canvas
                ref={baseCanvasRef}
                style={{ width: `${displayWidth}px`, height: `${displayHeight}px` }}
                className={`block ${shouldInvertPdf ? 'colatex-pdf-invert' : ''}`}
              />
              {hasBase && <BandHighlightOverlay bands={removedBands} variant="removed" />}
            </div>

            {/* Corner Labels */}
            <span className="pointer-events-none absolute top-2 left-2 z-20 px-1.5 py-0.5 rounded bg-gray-900/75 text-white text-[10px] font-medium">
              Base
            </span>
            <span className="pointer-events-none absolute top-2 right-2 z-20 px-1.5 py-0.5 rounded bg-emerald-700/85 text-white text-[10px] font-medium">
              Proposal
            </span>

            {/* Vertical Swipe Divider Line & Handle */}
            <div
              style={{ left: `${swipePct}%` }}
              className="pointer-events-none absolute top-0 bottom-0 z-20 w-0.5 -ml-[1px] bg-indigo-500 shadow-sm"
            >
              <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-6 h-6 rounded-full bg-indigo-600 text-white border-2 border-white shadow-md flex items-center justify-center">
                <SlidersHorizontal className="w-3 h-3" />
              </div>
            </div>
          </div>
        )}
      </div>
    );
  },
);
VisualDiffPageCard.displayName = 'VisualDiffPageCard';

interface PdfViewerProps {
  projectId: string;
  currentUserRole?: ProjectMemberRole;
  agents: Principal[];
  serverDiagnostics: CompileDiagnostic[];
}

export const PdfViewer: React.FC<PdfViewerProps> = React.memo(({
  projectId,
  currentUserRole,
  agents,
  serverDiagnostics,
}) => {
  const { canEdit } = getRoleCapabilities(currentUserRole);
  const daemon = useWorkspaceStore((s) => s.daemon);
  const updateDaemon = useWorkspaceStore((s) => s.updateDaemon);
  const setPdfViewMode = useWorkspaceStore((s) => s.setPdfViewMode);
  const diagnosticsDrawerOpen = useWorkspaceStore((s) => s.diagnosticsDrawerOpen);
  const setDiagnosticsDrawerOpen = useWorkspaceStore((s) => s.setDiagnosticsDrawerOpen);
  const jumpToEditorLine = useWorkspaceStore((s) => s.jumpToEditorLine);
  const synctexPdfHighlight = useWorkspaceStore((s) => s.synctexPdfHighlight);
  const setSyncTeXPdfHighlight = useWorkspaceStore((s) => s.setSyncTeXPdfHighlight);
  const pdfAutoFit = useWorkspaceStore((s) => s.pdfAutoFit);
  const setPdfAutoFit = useWorkspaceStore((s) => s.setPdfAutoFit);
  const { activeTheme, config: themeConfig } = useResolvedTheme();
  const shouldInvertPdf = activeTheme.appearance === 'dark' && themeConfig.invertPdfInDark;

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const pageElsRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const observerRef = useRef<IntersectionObserver | null>(null);
  const pdfDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const baseDiffDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const destroyTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const pendingScrollZoomRef = useRef<{ prevScale: number; nextScale: number } | null>(null);

  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [baseDiffDoc, setBaseDiffDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pdfVersion, setPdfVersion] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const currentPageRef = useRef(currentPage);
  const [numPages, setNumPages] = useState(0);
  const [jumpBackStack, setJumpBackStack] = useState<
    Array<{ scrollTop: number; page: number; scale: number }>
  >([]);
  const jumpBackStackRef = useRef(jumpBackStack);
  const linkNavNonceRef = useRef(0);
  const [scale, setScale] = useState(PDF_DEFAULT_SCALE);
  const [renderScale, setRenderScale] = useState(PDF_DEFAULT_SCALE);
  const scaleRef = useRef(scale);
  scaleRef.current = scale;
  const [defaultPageSize, setDefaultPageSize] = useState<{ width: number; height: number }>({
    width: PDF_DEFAULT_PAGE_WIDTH,
    height: PDF_DEFAULT_PAGE_HEIGHT,
  });
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set([1, 2, 3]));
  const visiblePagesRef = useRef<Set<number>>(visiblePages);
  visiblePagesRef.current = visiblePages;
  const scrollRafRef = useRef<number | null>(null);
  const [loadingPdf, setLoadingPdf] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [diffLayout, setDiffLayout] = useState<VisualDiffLayout>('side_by_side');
  const [diffMetricsByPage, setDiffMetricsByPage] = useState<
    Record<number, VisualDiffPageMetrics>
  >({});
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [askingAgentId, setAskingAgentId] = useState<string | null>(null);

  const daemonOffline = daemon.status === 'disconnected' || daemon.status === 'pna_blocked';
  const isVisualDiff = daemon.pdfViewMode === 'visual_diff' && Boolean(daemon.previewingProposalId);

  const diagnostics = daemon.diagnostics.length > 0 ? daemon.diagnostics : serverDiagnostics;
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;
  const proposerAgents = agents.filter(
    (a) => a.status === 'active' && (a.capability === 'proposer' || a.capability === 'co-editor'),
  );

  const activePdfReq = useMemo(
    () => resolveActivePdfRequest(projectId, daemon, 'active'),
    [
      projectId,
      daemon.compileBackend,
      daemon.daemonUrl,
      daemon.pairingToken,
      daemon.activeBuildId,
      daemon.pdfViewMode,
      daemon.previewingProposalId,
      daemon.proposalPreviewBuildId,
    ],
  );
  const livePdfReq = useMemo(
    () => resolveActivePdfRequest(projectId, daemon, 'live'),
    [
      projectId,
      daemon.compileBackend,
      daemon.daemonUrl,
      daemon.pairingToken,
      daemon.activeBuildId,
      daemon.pdfViewMode,
      daemon.previewingProposalId,
      daemon.proposalPreviewBuildId,
    ],
  );

  const activePdfUrl = activePdfReq.url;
  const livePdfUrl = livePdfReq.url;

  const applyZoom = useCallback((nextScaleInput: number) => {
    const prev = scaleRef.current;
    const next = clampPdfScale(nextScaleInput);
    if (next === prev) return;
    pendingScrollZoomRef.current = { prevScale: prev, nextScale: next };
    scaleRef.current = next;
    setScale(next);
  }, []);

  // Preserve vertical & horizontal viewport reading midpoints synchronously on CSS zoom
  useLayoutEffect(() => {
    const pending = pendingScrollZoomRef.current;
    const vp = viewportRef.current;
    if (!pending || !vp) return;
    pendingScrollZoomRef.current = null;
    vp.scrollTop = computeZoomScrollTop({
      scrollTop: vp.scrollTop,
      clientHeight: vp.clientHeight,
      prevScale: pending.prevScale,
      nextScale: pending.nextScale,
    });
    vp.scrollLeft = computeZoomScrollLeft({
      scrollLeft: vp.scrollLeft,
      clientWidth: vp.clientWidth,
      scrollWidth: vp.scrollWidth,
      prevScale: pending.prevScale,
      nextScale: pending.nextScale,
    });
  }, [scale]);

  // Debounce crisp PDF.js re-rasterization until zoom settles (140ms)
  useEffect(() => {
    if (renderScale === scale) return;
    const timer = setTimeout(() => {
      setRenderScale(scale);
    }, PDF_ZOOM_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [scale, renderScale]);

  // Smooth Ctrl/Cmd + Wheel (and trackpad pinch) zoom directly on the PDF viewport
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setPdfAutoFit(false);
      const rawFactor = Math.exp(-e.deltaY * 0.0022);
      const clampedFactor = Math.max(0.85, Math.min(1.18, rawFactor));
      applyZoom(scaleRef.current * clampedFactor);
    };
    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, [applyZoom, setPdfAutoFit]);

  // Auto-Fit Width: smoothly fit PDF pages to viewport clientWidth via rAF-coalesced ResizeObserver
  const fitColumns = isVisualDiff && diffLayout === 'side_by_side' ? 2 : 1;
  useEffect(() => {
    if (!pdfAutoFit) return;
    const el = viewportRef.current;
    if (!el) return;

    let rafId: number | null = null;
    const recompute = () => {
      const currentEl = viewportRef.current;
      if (!currentEl || currentEl.clientWidth <= 0) return;
      const targetScale = computeFitWidthScale({
        viewportWidth: currentEl.clientWidth,
        pageWidth: defaultPageSize.width,
        columns: fitColumns,
      });
      if (Math.abs(targetScale - scaleRef.current) >= 0.01) {
        applyZoom(targetScale);
      }
    };

    recompute();

    if (typeof ResizeObserver === 'undefined') {
      return;
    }
    const observer = new ResizeObserver(() => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        recompute();
      });
    });
    observer.observe(el);

    return () => {
      observer.disconnect();
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
    };
  }, [pdfAutoFit, defaultPageSize.width, fitColumns, applyZoom]);

  const registerPageEl = useCallback((pageNumber: number, el: HTMLDivElement | null) => {
    const prevEl = pageElsRef.current.get(pageNumber);
    if (prevEl && prevEl !== el && observerRef.current) {
      observerRef.current.unobserve(prevEl);
    }
    if (el) {
      pageElsRef.current.set(pageNumber, el);
      observerRef.current?.observe(el);
    } else {
      pageElsRef.current.delete(pageNumber);
    }
  }, []);

  // Shared IntersectionObserver for viewport-virtualized PDF page rendering
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp || daemonOffline || !activePdfUrl || typeof IntersectionObserver === 'undefined') {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        setVisiblePages((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const entry of entries) {
            const rawPage = (entry.target as HTMLElement).dataset.pdfPage;
            const pageNum = Number(rawPage);
            if (!Number.isFinite(pageNum) || pageNum < 1) continue;
            if (entry.isIntersecting) {
              if (!next.has(pageNum)) {
                next.add(pageNum);
                changed = true;
              }
            } else if (next.has(pageNum)) {
              next.delete(pageNum);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      },
      { root: vp, rootMargin: '600px 0px' },
    );

    observerRef.current = observer;
    for (const el of pageElsRef.current.values()) {
      observer.observe(el);
    }

    return () => {
      observer.disconnect();
      if (observerRef.current === observer) {
        observerRef.current = null;
      }
    };
  }, [pdfVersion, isVisualDiff, daemonOffline, activePdfUrl]);

  const handleDiffPageMetrics = useCallback(
    (pageNumber: number, metrics: VisualDiffPageMetrics) => {
      setDiffMetricsByPage((prev) => {
        const cur = prev[pageNumber];
        if (
          cur &&
          cur.hasVisualChange === metrics.hasVisualChange &&
          cur.isNewPage === metrics.isNewPage &&
          cur.isDeletedPage === metrics.isDeletedPage
        ) {
          return prev;
        }
        return { ...prev, [pageNumber]: metrics };
      });
    },
    [],
  );

  // Load primary PDF (and Base PDF in parallel when in Visual Diff mode) via fetch() -> Uint8Array
  useEffect(() => {
    if (!activePdfUrl || daemonOffline) return;
    let cancelled = false;
    const controller = new AbortController();

    setLoadingPdf(true);
    setPdfError(null);
    setDiffMetricsByPage({});

    const waitForRetryDelay = (ms: number): Promise<void> =>
      new Promise((resolve, reject) => {
        if (cancelled || controller.signal.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        const timer = setTimeout(() => {
          controller.signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        controller.signal.addEventListener('abort', onAbort, { once: true });
      });

    const inFlightTasks = new Set<pdfjsLib.PDFDocumentLoadingTask>();
    const scheduleDocDestroy = (doc: pdfjsLib.PDFDocumentProxy | null) => {
      if (!doc) return;
      const timer = setTimeout(() => {
        destroyTimersRef.current.delete(timer);
        void doc.destroy();
      }, 250);
      destroyTimersRef.current.add(timer);
    };

    const fetchPdfDoc = async (req: {
      url: string;
      headers: Record<string, string>;
      credentials?: RequestCredentials;
    }): Promise<pdfjsLib.PDFDocumentProxy> => {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const res = await fetch(req.url, {
            headers: req.headers,
            credentials: req.credentials,
            cache: 'no-store',
            signal: controller.signal,
          });
          if (!res.ok) {
            const httpErr = new Error(
              `Failed to fetch compiled PDF (HTTP ${res.status})`,
            ) as Error & { status?: number };
            httpErr.status = res.status;
            throw httpErr;
          }
          const contentLengthRaw = res.headers.get('content-length');
          if (contentLengthRaw !== null) {
            const contentLength = Number(contentLengthRaw);
            if (Number.isFinite(contentLength) && contentLength > MAX_PDF_FETCH_BYTES) {
              const sizeErr = new Error(
                'Compiled PDF exceeds the 50 MB viewer safety limit',
              ) as Error & { status?: number };
              sizeErr.status = 413;
              throw sizeErr;
            }
          }
          const arrayBuf = await res.arrayBuffer();
          if (arrayBuf.byteLength > MAX_PDF_FETCH_BYTES) {
            const sizeErr = new Error(
              'Compiled PDF exceeds the 50 MB viewer safety limit',
            ) as Error & { status?: number };
            sizeErr.status = 413;
            throw sizeErr;
          }
          const bytes = new Uint8Array(arrayBuf);
          const task = pdfjsLib.getDocument({ data: bytes, isEvalSupported: false });
          inFlightTasks.add(task);
          try {
            const doc = await task.promise;
            inFlightTasks.delete(task);
            return doc;
          } catch (err) {
            inFlightTasks.delete(task);
            throw err;
          }
        } catch (err) {
          if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) {
            throw err;
          }
          lastErr = err;
          const status = (err as { status?: number } | null)?.status;
          const isTransient = status === undefined || status >= 500;
          if (attempt === 0 && isTransient) {
            await waitForRetryDelay(500);
            continue;
          }
          throw err;
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error('Unable to load compiled PDF');
    };

    (async () => {
      try {
        const [primaryDoc, maybeBaseDoc] = await Promise.all([
          fetchPdfDoc({
            url: activePdfUrl,
            headers: activePdfReq.headers,
            credentials: activePdfReq.credentials,
          }),
          isVisualDiff && livePdfUrl
            ? fetchPdfDoc({
                url: livePdfUrl,
                headers: livePdfReq.headers,
                credentials: livePdfReq.credentials,
              }).catch(() => null)
            : Promise.resolve(null),
        ]);

        if (cancelled) {
          void primaryDoc.destroy();
          if (maybeBaseDoc) void maybeBaseDoc.destroy();
          return;
        }

        const prevPrimary = pdfDocRef.current;
        const prevBase = baseDiffDocRef.current;
        pdfDocRef.current = primaryDoc;
        baseDiffDocRef.current = maybeBaseDoc;

        const totalPages = isVisualDiff
          ? Math.max(primaryDoc.numPages, maybeBaseDoc?.numPages ?? 0)
          : primaryDoc.numPages;

        // Cache page 1's intrinsic 1x dimensions as placeholder default so unmeasured pages never jump
        if (primaryDoc.numPages > 0) {
          try {
            const firstPage = await primaryDoc.getPage(1);
            if (!cancelled) {
              const vp1 = firstPage.getViewport({ scale: 1 });
              if (vp1.width > 0 && vp1.height > 0) {
                setDefaultPageSize({ width: vp1.width, height: vp1.height });
              }
            }
          } catch {
            // Keep default Letter dimensions if page 1 probe fails
          }
        }
        if (cancelled) return;

        setPdfDoc(primaryDoc);
        setBaseDiffDoc(maybeBaseDoc);
        setNumPages(totalPages);
        setRenderScale(scaleRef.current);
        setVisiblePages((prev) => {
          const seeded = computeVisiblePageWindow(1, totalPages, 2);
          for (const p of prev) {
            if (p >= 1 && p <= totalPages) seeded.add(p);
          }
          return seeded;
        });
        if (
          !isVisualDiff &&
          daemon.pdfViewMode === 'live' &&
          useWorkspaceStore.getState().daemon.pageCount === null &&
          primaryDoc.numPages > 0
        ) {
          updateDaemon({ pageCount: primaryDoc.numPages });
        }
        setCurrentPage((prevPage) => Math.max(1, Math.min(prevPage, totalPages || 1)));
        linkNavNonceRef.current += 1;
        jumpBackStackRef.current = [];
        setJumpBackStack([]);
        setPdfVersion((v) => v + 1);
        setLoadingPdf(false);

        if (prevPrimary && prevPrimary !== primaryDoc) {
          scheduleDocDestroy(prevPrimary);
        }
        if (prevBase && prevBase !== maybeBaseDoc) {
          scheduleDocDestroy(prevBase);
        }
      } catch (err) {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        setPdfError(err instanceof Error ? err.message : 'Unable to load compiled PDF');
        setLoadingPdf(false);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      // Destroy only uncommitted in-flight loading tasks; active docs remain live until swapped or unmounted
      for (const t of inFlightTasks) {
        void t.destroy();
      }
      inFlightTasks.clear();
    };
  }, [
    activePdfUrl,
    livePdfUrl,
    isVisualDiff,
    daemon.pdfViewMode,
    daemon.pdfReloadNonce,
    daemonOffline,
    daemon.pairingToken,
    updateDaemon,
  ]);

  // Destroy active PDF.js documents and clear pending destroy timers on unmount
  useEffect(() => {
    return () => {
      for (const timer of destroyTimersRef.current) {
        clearTimeout(timer);
      }
      destroyTimersRef.current.clear();
      if (pdfDocRef.current) {
        void pdfDocRef.current.destroy();
        pdfDocRef.current = null;
      }
      if (baseDiffDocRef.current) {
        void baseDiffDocRef.current.destroy();
        baseDiffDocRef.current = null;
      }
    };
  }, []);

  const changedDiffPages = useMemo(() => {
    return Object.entries(diffMetricsByPage)
      .map(([p, m]) => ({ page: Number(p), ...m }))
      .filter((entry) => entry.hasVisualChange)
      .sort((a, b) => a.page - b.page);
  }, [diffMetricsByPage]);

  // Track visible currentPage smoothly via rAF while measuring only visible pages
  const handleViewportScroll = useCallback(() => {
    if (numPages <= 1 || scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const viewport = viewportRef.current;
      if (!viewport) return;
      const viewportRect = viewport.getBoundingClientRect();
      const targetY = viewportRect.top + viewportRect.height * 0.35;

      const candidates =
        visiblePagesRef.current.size > 0
          ? visiblePagesRef.current
          : pageElsRef.current.keys();

      let closestPage = -1;
      let closestDist = Number.POSITIVE_INFINITY;
      for (const pageNum of candidates) {
        const el = pageElsRef.current.get(pageNum);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        const center = (rect.top + rect.bottom) / 2;
        const dist = Math.abs(center - targetY);
        if (dist < closestDist) {
          closestDist = dist;
          closestPage = pageNum;
        }
      }
      if (closestPage >= 1) {
        setCurrentPage((prev) => (prev === closestPage ? prev : closestPage));
      }
    });
  }, [numPages]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    currentPageRef.current = currentPage;
  }, [currentPage]);

  useEffect(() => {
    linkNavNonceRef.current += 1;
    jumpBackStackRef.current = [];
    setJumpBackStack([]);
  }, [projectId]);

  const scrollToPage = useCallback(
    (targetPage: number) => {
      const clamped = Math.max(1, Math.min(targetPage, numPages || 1));
      setCurrentPage(clamped);
      setVisiblePages((prev) => {
        const next = new Set(prev);
        for (const p of computeVisiblePageWindow(clamped, numPages, 1)) {
          next.add(p);
        }
        return next;
      });
      const el = pageElsRef.current.get(clamped);
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    },
    [numPages],
  );

  const pushJumpBack = useCallback(() => {
    const vp = viewportRef.current;
    const entry = {
      scrollTop: vp ? vp.scrollTop : 0,
      page: currentPageRef.current,
      scale: scaleRef.current,
    };
    const nextRaw = [...jumpBackStackRef.current, entry];
    const next =
      nextRaw.length > MAX_JUMP_BACK_STACK
        ? nextRaw.slice(nextRaw.length - MAX_JUMP_BACK_STACK)
        : nextRaw;
    jumpBackStackRef.current = next;
    setJumpBackStack(next);
  }, []);

  const handleJumpBack = useCallback(() => {
    const stack = jumpBackStackRef.current;
    if (stack.length === 0) return;
    linkNavNonceRef.current += 1;
    const target = stack[stack.length - 1];
    const next = stack.slice(0, -1);
    jumpBackStackRef.current = next;
    setJumpBackStack(next);

    const clampedPage = Math.max(1, Math.min(target.page, numPages || 1));
    setCurrentPage(clampedPage);
    setVisiblePages((prev) => {
      const vis = new Set(prev);
      for (const p of computeVisiblePageWindow(clampedPage, numPages, 1)) {
        vis.add(p);
      }
      return vis;
    });
    const vp = viewportRef.current;
    if (vp) {
      const scaledTop =
        target.scale > 0 ? target.scrollTop * (scaleRef.current / target.scale) : target.scrollTop;
      vp.scrollTo({ top: Math.max(0, Math.round(scaledTop)), behavior: 'smooth' });
    } else {
      pageElsRef.current.get(clampedPage)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [numPages]);

  const handleNavigatePdfLink = useCallback(
    async (link: Extract<PdfPageLink, { kind: 'internal' | 'action' }>) => {
      if (link.kind === 'action') {
        switch (link.action) {
          case 'GoBack':
            handleJumpBack();
            return;
          case 'FirstPage':
            linkNavNonceRef.current += 1;
            pushJumpBack();
            scrollToPage(1);
            return;
          case 'LastPage':
            linkNavNonceRef.current += 1;
            pushJumpBack();
            scrollToPage(numPages || 1);
            return;
          case 'NextPage':
            linkNavNonceRef.current += 1;
            pushJumpBack();
            scrollToPage(currentPageRef.current + 1);
            return;
          case 'PrevPage':
            linkNavNonceRef.current += 1;
            pushJumpBack();
            scrollToPage(currentPageRef.current - 1);
            return;
        }
      }

      const doc = pdfDocRef.current;
      if (!doc) return;
      const navNonce = ++linkNavNonceRef.current;

      let destArray: unknown[] | null = null;
      try {
        if (typeof link.dest === 'string') {
          const resolved = await doc.getDestination(link.dest);
          destArray = Array.isArray(resolved) ? resolved : null;
        } else if (Array.isArray(link.dest)) {
          destArray = link.dest;
        }
      } catch {
        return;
      }
      if (
        !destArray ||
        destArray.length === 0 ||
        pdfDocRef.current !== doc ||
        linkNavNonceRef.current !== navNonce
      ) {
        return;
      }

      let pageIndex: number;
      const pageRef = destArray[0];
      try {
        if (typeof pageRef === 'number' && Number.isInteger(pageRef)) {
          pageIndex = pageRef;
        } else if (pageRef && typeof pageRef === 'object') {
          pageIndex = await doc.getPageIndex(
            pageRef as Parameters<pdfjsLib.PDFDocumentProxy['getPageIndex']>[0],
          );
        } else {
          return;
        }
      } catch {
        return;
      }
      if (pdfDocRef.current !== doc || linkNavNonceRef.current !== navNonce) return;

      const targetPage = pageIndex + 1;
      if (!Number.isInteger(targetPage) || targetPage < 1 || targetPage > doc.numPages) return;

      let yOffsetPt: number | null = null;
      try {
        const targetPdfPage = await doc.getPage(targetPage);
        if (pdfDocRef.current !== doc || linkNavNonceRef.current !== navNonce) return;
        const baseViewport = targetPdfPage.getViewport({ scale: 1 });
        yOffsetPt = extractDestinationYOffsetPt(destArray, baseViewport);
      } catch {
        yOffsetPt = null;
      }
      if (pdfDocRef.current !== doc || linkNavNonceRef.current !== navNonce) return;

      pushJumpBack();
      setCurrentPage(targetPage);
      setVisiblePages((prev) => {
        const next = new Set(prev);
        for (const p of computeVisiblePageWindow(targetPage, doc.numPages, 1)) {
          next.add(p);
        }
        return next;
      });

      const pageEl = pageElsRef.current.get(targetPage);
      const vp = viewportRef.current;
      if (pageEl && vp && yOffsetPt !== null) {
        const vpRect = vp.getBoundingClientRect();
        const pageRect = pageEl.getBoundingClientRect();
        const pageTopInViewport =
          pageRect.height > 0
            ? pageRect.top - vpRect.top + vp.scrollTop
            : pageEl.offsetTop;
        const targetTop = Math.max(0, pageTopInViewport + yOffsetPt * scaleRef.current - 48);
        vp.scrollTo({ top: targetTop, behavior: 'smooth' });
      } else if (pageEl) {
        pageEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    },
    [handleJumpBack, numPages, pushJumpBack, scrollToPage],
  );

  // Toggle DOM class directly on viewportRef when Ctrl/Meta is held (zero React re-renders!)
  useEffect(() => {
    let held = false;
    const applyHeld = (next: boolean) => {
      if (next === held) return;
      held = next;
      viewportRef.current?.classList.toggle('synctex-mod-held', held);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey) applyHeld(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (!e.ctrlKey && !e.metaKey) applyHeld(false);
    };
    const onBlur = () => applyHeld(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      viewportRef.current?.classList.remove('synctex-mod-held');
    };
  }, []);

  // Forward SyncTeX: scroll directly to target page & clear highlight after 2.4s
  useEffect(() => {
    if (!synctexPdfHighlight) return;
    if (synctexPdfHighlight.page >= 1 && synctexPdfHighlight.page <= numPages) {
      setCurrentPage(synctexPdfHighlight.page);
      setVisiblePages((prev) => {
        if (prev.has(synctexPdfHighlight.page)) return prev;
        const next = new Set(prev);
        next.add(synctexPdfHighlight.page);
        return next;
      });
      if (synctexPdfHighlight.rects.length === 0) {
        pageElsRef.current
          .get(synctexPdfHighlight.page)
          ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
    const timer = setTimeout(() => setSyncTeXPdfHighlight(null), 2400);
    return () => clearTimeout(timer);
  }, [synctexPdfHighlight, numPages, setSyncTeXPdfHighlight]);

  const handleInverseSync = useCallback(
    async (pageNumber: number, xPt: number, yPt: number) => {
      const stateDaemon = useWorkspaceStore.getState().daemon;
      if (!stateDaemon.activeBuildId) return;
      const result = await synctexInverse(
        stateDaemon.daemonUrl,
        stateDaemon.activeBuildId,
        pageNumber,
        xPt,
        yPt,
        stateDaemon.pairingToken,
        projectId,
      );
      if (result) {
        jumpToEditorLine(result.path, result.line, result.column || 1);
      }
    },
    [jumpToEditorLine, projectId],
  );

  const handleRecompile = async (e?: React.MouseEvent) => {
    await triggerLocalCompileFromStore({ force: canEdit && Boolean(e?.shiftKey) });
  };

  const handleToggleFastDraft = () => {
    const next = !daemon.fastDraft;
    updateDaemon({ fastDraft: next });
    if (!daemonOffline) {
      void triggerLocalCompileFromStore({ fastDraft: next });
    }
  };

  const handleToggleAutoCompile = async (next: boolean) => {
    updateDaemon({ autoCompile: next });
    if (daemonOffline) return;
    try {
      const updated = await setDaemonAutoCompile(daemon.daemonUrl, next, daemon.pairingToken);
      updateDaemon({ autoCompile: updated.auto_compile });
    } catch {
      updateDaemon({ autoCompile: !next });
    }
  };

  const handleReconnect = async () => {
    setReconnecting(true);
    const [probe, hubStatus] = await Promise.all([
      probeDaemonHealth(daemon.daemonUrl, daemon.pairingToken),
      apiClient.getHubCompileStatus(projectId).catch(() => null),
    ]);
    const hubAvailable = Boolean(hubStatus?.enabled && hubStatus?.available);
    const resolved = resolveCompileBackend({
      localReachable: probe.reachable,
      pnaBlocked: probe.pnaBlocked,
      hubAvailable,
    });
    if (resolved.compileBackend === 'local_daemon') {
      updateDaemon({
        compileBackend: 'local_daemon',
        hubCompileAvailable: hubAvailable,
        hubCompileEngine: hubStatus?.engine ?? null,
        ...(probe.resolvedUrl ? { daemonUrl: probe.resolvedUrl } : {}),
        ...healthResponseToDaemonPatch(probe.health, useWorkspaceStore.getState().daemon),
      });
    } else if (resolved.compileBackend === 'hub_server' && hubStatus) {
      updateDaemon(hubStatusToDaemonPatch(hubStatus, useWorkspaceStore.getState().daemon));
    } else {
      updateDaemon({
        compileBackend: 'none',
        hubCompileAvailable: false,
        hubCompileEngine: hubStatus?.engine ?? null,
        status: resolved.status,
        lastError: probe.error ?? null,
      });
    }
    setReconnecting(false);
  };

  const handleCopyDaemonCommand = async () => {
    const cmd = buildDaemonLaunchCommand(projectId, undefined, daemon.pairingToken);
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleAskAgentFix = async (diag: CompileDiagnostic) => {
    if (!canEdit) return;
    const agent = proposerAgents[0];
    if (!agent) return;
    setAskingAgentId(diag.id);
    try {
      await apiClient.askAgentToFixDiagnostic(projectId, diag, agent.handle);
    } catch {
      // Gracefully ignore 403/network errors without unhandled rejection
    } finally {
      setAskingAgentId(null);
    }
  };

  const launchCmd = buildDaemonLaunchCommand(projectId, undefined, daemon.pairingToken);

  return (
    <div className="flex flex-col h-full bg-[#F1F3F5] min-w-0">
      {/* PDF Toolbar */}
      <div className="flex items-center justify-between px-2 h-9 bg-white border-b border-gray-200 text-xs shrink-0 gap-1.5 min-w-0 overflow-x-auto no-scrollbar">
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={(e) => void handleRecompile(e)}
            disabled={daemonOffline || daemon.status === 'compiling'}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-40 font-medium whitespace-nowrap shrink-0 transition-colors"
            title="Recompile PDF (Cmd/Ctrl+S · Shift+Click to force fresh rebuild)"
          >
            <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${daemon.status === 'compiling' ? 'animate-spin' : ''}`} />
            Recompile
          </button>

          <button
            type="button"
            onClick={handleToggleFastDraft}
            disabled={daemonOffline}
            aria-pressed={daemon.fastDraft}
            className={`inline-flex items-center gap-1 px-1.5 py-1 rounded-md border text-[11px] whitespace-nowrap shrink-0 transition-colors disabled:opacity-40 ${
              daemon.fastDraft
                ? 'bg-amber-50 border-amber-300 text-amber-800 font-medium'
                : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50 hover:text-gray-900'
            }`}
            title="Fast Draft mode: single-pass compile with placeholder figure boxes (~2–3× faster while writing). Turn off for final full-quality PDF."
          >
            <Zap className="w-3 h-3 shrink-0" />
            Fast
          </button>

          {daemon.compileBackend === 'local_daemon' && (
            <label
              className="hidden xl:inline-flex items-center gap-1 text-[11px] text-gray-600 cursor-pointer px-1 whitespace-nowrap shrink-0"
              title="Auto-compile after typing pauses (off by default — press Ctrl+S / Cmd+S to recompile on save)"
            >
              <input
                type="checkbox"
                checked={daemon.autoCompile}
                onChange={(e) => void handleToggleAutoCompile(e.target.checked)}
                className="rounded border-gray-300 text-indigo-600"
              />
              Auto
            </label>
          )}

          {/* 3-Way PDF Preview Switcher: Live | Proposal | Visual Diff */}
          {daemon.previewingProposalId && (
            <div
              className="inline-flex items-center rounded-md border border-gray-200 bg-gray-50 p-0.5 text-[11px] shrink-0"
              role="group"
              aria-label="PDF comparison mode"
            >
              <button
                type="button"
                onClick={() => setPdfViewMode('live')}
                className={`px-1.5 py-0.5 rounded whitespace-nowrap shrink-0 ${
                  daemon.pdfViewMode === 'live'
                    ? 'bg-white shadow-xs text-gray-900 font-medium'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
              >
                Live
              </button>
              <button
                type="button"
                onClick={() => setPdfViewMode('proposal_preview')}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded whitespace-nowrap shrink-0 ${
                  daemon.pdfViewMode === 'proposal_preview'
                    ? 'bg-indigo-600 text-white font-medium'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                <Layers className="w-3 h-3 shrink-0" />
                Proposal
                {daemon.proposalPreviewPageDelta !== null && (
                  <span>
                    ({daemon.proposalPreviewPageDelta >= 0 ? '+' : ''}
                    {daemon.proposalPreviewPageDelta.toFixed(1)}p)
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setPdfViewMode('visual_diff')}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded whitespace-nowrap shrink-0 ${
                  daemon.pdfViewMode === 'visual_diff'
                    ? 'bg-emerald-600 text-white font-medium'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                <ScanEye className="w-3 h-3 shrink-0" />
                Visual Diff
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          {/* Zoom Controls */}
          <button
            type="button"
            onClick={() => {
              setPdfAutoFit(false);
              applyZoom(scaleRef.current - 0.15);
            }}
            className="p-1 rounded hover:bg-gray-100 text-gray-600 shrink-0"
            aria-label="Zoom out"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="text-[11px] font-mono text-gray-600 w-9 text-center whitespace-nowrap shrink-0">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => {
              setPdfAutoFit(false);
              applyZoom(scaleRef.current + 0.15);
            }}
            className="p-1 rounded hover:bg-gray-100 text-gray-600 shrink-0"
            aria-label="Zoom in"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setPdfAutoFit(!pdfAutoFit)}
            aria-pressed={pdfAutoFit}
            className={`ml-0.5 px-1.5 py-0.5 rounded border text-[11px] whitespace-nowrap shrink-0 transition-colors ${
              pdfAutoFit
                ? 'bg-indigo-50 border-indigo-200 text-indigo-800 font-medium'
                : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50'
            }`}
            title="Auto-fit PDF to viewer width"
          >
            Fit
          </button>

          {/* Page Navigation (smoothly scrolls multi-page stack) */}
          <div className="flex items-center gap-0.5 ml-0.5 pl-1 border-l border-gray-200 shrink-0">
            <button
              type="button"
              disabled={currentPage <= 1}
              onClick={() => scrollToPage(currentPage - 1)}
              className="p-1 rounded hover:bg-gray-100 disabled:opacity-30 text-gray-600 shrink-0"
              aria-label="Previous page"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <span className="text-[11px] font-mono text-gray-700 px-0.5 whitespace-nowrap shrink-0">
              {numPages > 0 ? `${currentPage}/${numPages}` : '—'}
              {daemon.pageBudgetLimit ? ` (lim ${daemon.pageBudgetLimit})` : ''}
            </span>
            <button
              type="button"
              disabled={currentPage >= numPages}
              onClick={() => scrollToPage(currentPage + 1)}
              className="p-1 rounded hover:bg-gray-100 disabled:opacity-30 text-gray-600 shrink-0"
              aria-label="Next page"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
            {jumpBackStack.length > 0 && (
              <button
                type="button"
                onClick={handleJumpBack}
                className="inline-flex items-center gap-0.5 ml-1 px-1.5 py-0.5 rounded-md border border-indigo-200 bg-indigo-50 text-indigo-800 hover:bg-indigo-100 text-[11px] font-mono font-medium whitespace-nowrap shrink-0 transition-colors"
                title={`Jump back to page ${jumpBackStack[jumpBackStack.length - 1].page}`}
              >
                ← p.{jumpBackStack[jumpBackStack.length - 1].page}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Visual Diff Summary Bar */}
      {isVisualDiff && !daemonOffline && (
        <div className="px-3 py-1.5 bg-white border-b border-gray-200 flex flex-wrap items-center justify-between gap-2 text-[11px] shrink-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-gray-800">
              {changedDiffPages.length > 0
                ? `${changedDiffPages.length} page${changedDiffPages.length === 1 ? '' : 's'} changed:`
                : 'Comparing Base vs Proposal:'}
            </span>
            {changedDiffPages.map((p) => (
              <button
                key={p.page}
                type="button"
                onClick={() => scrollToPage(p.page)}
                className={`px-1.5 py-0.5 rounded font-mono text-[10px] border transition-colors ${
                  p.isNewPage
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
                    : p.isDeletedPage
                      ? 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'
                      : 'bg-amber-50 text-amber-900 border-amber-200 hover:bg-amber-100'
                }`}
              >
                p.{p.page}
                {p.isNewPage ? ' (new)' : p.isDeletedPage ? ' (removed)' : ''}
              </button>
            ))}
            {daemon.proposalPreviewPageDelta !== null && (
              <span className="font-mono text-[10px] text-gray-500">
                · {daemon.proposalPreviewPageDelta >= 0 ? '+' : ''}
                {daemon.proposalPreviewPageDelta}p
              </span>
            )}
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <span className="inline-flex items-center gap-1 text-[10px] text-gray-600">
              <span className="w-2 h-2 rounded-full bg-red-500 inline-block" />
              Removed
            </span>
            <span className="inline-flex items-center gap-1 text-[10px] text-gray-600">
              <span className="w-2 h-2 rounded-full bg-emerald-500 inline-block" />
              Added
            </span>
            <div
              className="inline-flex items-center rounded border border-gray-200 bg-gray-50 p-0.5 text-[10px]"
              role="group"
              aria-label="Visual diff layout"
            >
              <button
                type="button"
                onClick={() => setDiffLayout('side_by_side')}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-medium transition-colors ${
                  diffLayout === 'side_by_side'
                    ? 'bg-white text-gray-900 shadow-2xs'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
                title="Side-by-side Base and Proposal pages with shift-tolerant change highlights"
              >
                <Columns2 className="w-3 h-3" />
                Side-by-Side
              </button>
              <button
                type="button"
                onClick={() => setDiffLayout('swipe')}
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded font-medium transition-colors ${
                  diffLayout === 'swipe'
                    ? 'bg-white text-gray-900 shadow-2xs'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
                title="Draggable Before / After swipe curtain"
              >
                <SlidersHorizontal className="w-3 h-3" />
                Swipe
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Continuous Multi-Page PDF Viewport */}
      <div
        ref={viewportRef}
        onScroll={handleViewportScroll}
        className="flex-1 overflow-auto p-4 relative"
      >
        {daemonOffline ? (
          <div className="max-w-md w-full mt-8 mx-auto bg-white rounded-xl border border-gray-200 shadow-xs p-5 space-y-3.5">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-slate-100 flex items-center justify-center shrink-0">
                <Terminal className="w-5 h-5 text-slate-700" />
              </div>
              <div>
                <h3 className="text-sm font-semibold text-gray-900">
                  {daemon.status === 'pna_blocked'
                    ? 'Browser Blocked Local Compiler (PNA)'
                    : 'Local TeX Compiler Offline'}
                </h3>
                <p className="text-xs text-gray-600 mt-1 leading-relaxed">
                  CoLaTeX compiles LaTeX locally on your machine via{' '}
                  <code className="font-mono text-gray-800">colatex daemon</code> (
                  <code className="font-mono">127.0.0.1:47821</code>) for full TeX Live /{' '}
                  <code className="font-mono">latexmk</code> & SyncTeX speed with zero server TeX overhead.
                </p>
              </div>
            </div>

            {daemon.status === 'pna_blocked' && (
              <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2.5 text-[11px] text-amber-900 space-y-1.5 leading-relaxed">
                <p className="font-semibold">HTTPS → Localhost Browser Checklist:</p>
                <ul className="list-disc pl-4 space-y-1">
                  <li>
                    <strong>Chrome / Brave:</strong> Click the site settings icon in the address bar
                    and allow <strong>Local Network Access</strong> (or disable Brave Shields for
                    this tunnel).
                  </li>
                  <li>
                    <strong>Safari:</strong> Open <code className="font-mono">http://localhost:8443</code>{' '}
                    over an SSH tunnel, or use Chrome / Firefox for <code className="font-mono">https://</code>{' '}
                    tunnels.
                  </li>
                </ul>
              </div>
            )}

            {daemon.lastError && (
              <div className="rounded-lg bg-red-50 border border-red-200 px-2.5 py-1.5 text-[11px] font-mono text-red-700 break-words">
                Probe error: {daemon.lastError}
              </div>
            )}

            <div className="rounded-lg bg-slate-900 text-slate-100 p-3 font-mono text-[11px] relative">
              <div className="pr-14 break-all leading-relaxed">{launchCmd}</div>
              <button
                type="button"
                onClick={() => void handleCopyDaemonCommand()}
                className="absolute top-2 right-2 inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-700 hover:bg-slate-600 text-white text-[10px] font-sans"
              >
                {copiedCmd ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                {copiedCmd ? 'Copied' : 'Copy'}
              </button>
            </div>

            <p className="text-[11px] text-slate-600 bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-2 leading-relaxed">
              Running <code className="font-mono text-slate-800">colatex daemon</code> on a remote
              server? Forward port 47821 via{' '}
              <code className="font-mono text-slate-900">
                ssh -L 47821:127.0.0.1:47821 user@host
              </code>
              .
            </p>

            <div className="flex items-center justify-between pt-1">
              <span className="text-[11px] text-gray-500">
                Editing & collaboration continue seamlessly while offline.
              </span>
              <button
                type="button"
                onClick={() => void handleReconnect()}
                disabled={reconnecting}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-gray-900 text-white text-xs font-medium hover:bg-gray-800 disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${reconnecting ? 'animate-spin' : ''}`} />
                Reconnect
              </button>
            </div>
          </div>
        ) : !activePdfUrl ? (
          <div className="max-w-sm mt-12 mx-auto text-center space-y-2">
            <FileWarning className="w-8 h-8 text-gray-400 mx-auto" />
            <p className="text-sm font-medium text-gray-800">
              {daemon.compileBackend === 'hub_server'
                ? `Hub compiler ready (${daemon.engineName})`
                : `Local daemon connected (${daemon.engineName})`}
            </p>
            <p className="text-xs text-gray-500">
              Click <strong>Recompile</strong> (or press Ctrl+S / Cmd+S) to generate the initial PDF preview with SyncTeX.
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-4 relative min-w-full w-max items-center">
            {loadingPdf && (
              <div className="sticky top-1 z-20 px-2.5 py-0.5 rounded-full bg-gray-900/80 text-white text-[10px] shadow-xs">
                {isVisualDiff ? 'Rendering visual diff...' : 'Updating PDF...'}
              </div>
            )}
            {pdfError && (
              <div className="max-w-md w-full p-3 rounded-lg text-xs text-red-700 bg-red-50 border border-red-200">
                {pdfError}
              </div>
            )}
            {pdfDoc &&
              Array.from({ length: numPages }, (_, i) => i + 1).map((pageNum) =>
                isVisualDiff ? (
                  <VisualDiffPageCard
                    key={`diff-${pageNum}`}
                    baseDoc={baseDiffDoc}
                    propDoc={pdfDoc}
                    docVersion={pdfVersion}
                    pageNumber={pageNum}
                    scale={scale}
                    renderScale={renderScale}
                    defaultWidth={defaultPageSize.width}
                    defaultHeight={defaultPageSize.height}
                    isVisible={visiblePages.has(pageNum)}
                    layout={diffLayout}
                    shouldInvertPdf={shouldInvertPdf}
                    registerPageEl={registerPageEl}
                    onMetrics={handleDiffPageMetrics}
                  />
                ) : (
                  <PdfPageCard
                    key={pageNum}
                    doc={pdfDoc}
                    docVersion={pdfVersion}
                    pageNumber={pageNum}
                    scale={scale}
                    renderScale={renderScale}
                    defaultWidth={defaultPageSize.width}
                    defaultHeight={defaultPageSize.height}
                    isVisible={visiblePages.has(pageNum)}
                    shouldInvertPdf={shouldInvertPdf}
                    highlightRects={
                      synctexPdfHighlight && synctexPdfHighlight.page === pageNum
                        ? synctexPdfHighlight.rects
                        : EMPTY_HIGHLIGHT_RECTS
                    }
                    registerPageEl={registerPageEl}
                    onInverseSync={handleInverseSync}
                    onNavigateLink={handleNavigatePdfLink}
                  />
                ),
              )}
          </div>
        )}

        {activePdfUrl && !daemonOffline && !isVisualDiff && (
          <div className="mt-4 pb-2 mx-auto text-[11px] text-gray-500 text-center">
            Double-click or{' '}
            <kbd className="px-1 py-0.5 bg-white border border-gray-300 rounded text-[10px]">Ctrl</kbd>/
            <kbd className="px-1 py-0.5 bg-white border border-gray-300 rounded text-[10px]">Cmd</kbd>+Click
            to jump to LaTeX source · Drag to select text ·{' '}
            <kbd className="px-1 py-0.5 bg-white border border-gray-300 rounded text-[10px]">Ctrl</kbd>/
            <kbd className="px-1 py-0.5 bg-white border border-gray-300 rounded text-[10px]">Cmd</kbd>+S
            to recompile
          </div>
        )}
      </div>

      {/* Collapsible Diagnostics Drawer */}
      <div className="border-t border-gray-200 bg-white shrink-0">
        <button
          type="button"
          onClick={() => setDiagnosticsDrawerOpen(!diagnosticsDrawerOpen)}
          className="w-full flex items-center justify-between px-3 py-1.5 text-xs hover:bg-gray-50 transition-colors"
        >
          <div className="flex items-center gap-2 font-medium text-gray-700">
            <span>Compiler Diagnostics</span>
            {errorCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-red-100 text-red-700 text-[10px]">
                {errorCount} error{errorCount === 1 ? '' : 's'}
              </span>
            )}
            {warningCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px]">
                {warningCount} warning{warningCount === 1 ? '' : 's'}
              </span>
            )}
            {errorCount === 0 && warningCount === 0 && (
              <span className="text-[11px] text-emerald-700 font-normal">Clean build</span>
            )}
          </div>
          <div className="flex items-center gap-3 text-gray-500">
            <label
              onClick={(e) => e.stopPropagation()}
              className="inline-flex items-center gap-1 text-[11px] text-gray-500 cursor-pointer"
              title="Keep broken-draft diagnostics local only without notifying hub agents"
            >
              <input
                type="checkbox"
                checked={daemon.localOnlyBuild}
                onChange={(e) => updateDaemon({ localOnlyBuild: e.target.checked })}
                className="rounded border-gray-300 text-indigo-600"
              />
              <Lock className="w-3 h-3" />
              Local-only
            </label>
            {diagnosticsDrawerOpen ? (
              <ChevronDown className="w-3.5 h-3.5" />
            ) : (
              <ChevronUp className="w-3.5 h-3.5" />
            )}
          </div>
        </button>

        {diagnosticsDrawerOpen && (
          <div className="max-h-52 overflow-y-auto divide-y divide-gray-100 border-t border-gray-100">
            {diagnostics.length === 0 ? (
              <div className="p-3 text-xs text-gray-500">No compiler errors or warnings.</div>
            ) : (
              diagnostics.map((diag) => (
                <div
                  key={diag.id}
                  className="px-3 py-2 text-xs flex items-start justify-between gap-2 hover:bg-gray-50"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      {diag.severity === 'error' ? (
                        <AlertCircle className="w-3.5 h-3.5 text-red-600 shrink-0" />
                      ) : (
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                      )}
                      <button
                        type="button"
                        onClick={() => jumpToEditorLine(diag.path, diag.line ?? 1, diag.column ?? 1)}
                        className="font-mono text-[11px] font-medium text-indigo-700 hover:underline"
                      >
                        {diag.path}
                        {diag.line ? `:${diag.line}` : ''}
                      </button>
                      <span className="text-[10px] uppercase tracking-wide text-gray-400">
                        {diag.source}
                      </span>
                    </div>
                    <p className="text-gray-800">{diag.message}</p>
                    {diag.hint && <p className="text-[11px] text-gray-500">Hint: {diag.hint}</p>}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => jumpToEditorLine(diag.path, diag.line ?? 1, diag.column ?? 1)}
                      className="px-2 py-1 rounded border border-gray-200 text-[11px] text-gray-700 hover:bg-gray-100"
                    >
                      Jump
                    </button>
                    {canEdit && proposerAgents.length > 0 && diag.severity === 'error' && (
                      <button
                        type="button"
                        disabled={askingAgentId === diag.id}
                        onClick={() => void handleAskAgentFix(diag)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-indigo-50 border border-indigo-200 text-[11px] text-indigo-700 hover:bg-indigo-100 font-medium disabled:opacity-50"
                      >
                        <Sparkles className="w-3 h-3" />
                        {askingAgentId === diag.id ? 'Sent...' : 'Ask Agent to Fix'}
                      </button>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
});
