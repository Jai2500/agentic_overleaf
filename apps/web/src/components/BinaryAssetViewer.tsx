import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import {
  Image as ImageIcon,
  FileText,
  Download,
  Copy,
  Check,
  ZoomIn,
  ZoomOut,
  Maximize2,
  AlertCircle,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import type { DocumentFile } from '@colatex/shared';
import { buildBlobUrl, getAuthToken } from '../api/client';

export const MAX_ASSET_FETCH_BYTES = 50 * 1024 * 1024;
export const MAX_ASSET_CANVAS_DIM = 4_096;
export const MAX_ASSET_CANVAS_PIXELS = 16_777_216;
const MAX_ASSET_DPR = 2;

export function clampPdfCanvasRenderScale(
  pageWidthPt: number,
  pageHeightPt: number,
  desiredCssScale: number,
  dpr: number,
): {
  renderScale: number;
  cssWidth: number;
  cssHeight: number;
  pixelWidth: number;
  pixelHeight: number;
} {
  const safeW = Math.max(1, Number.isFinite(pageWidthPt) ? pageWidthPt : 1);
  const safeH = Math.max(1, Number.isFinite(pageHeightPt) ? pageHeightPt : 1);
  const safeDpr = Math.max(1, Math.min(Number.isFinite(dpr) ? dpr : 1, MAX_ASSET_DPR));
  const targetScale = Math.max(0.1, desiredCssScale) * safeDpr;

  const maxByWidth = MAX_ASSET_CANVAS_DIM / safeW;
  const maxByHeight = MAX_ASSET_CANVAS_DIM / safeH;
  const maxByPixels = Math.sqrt(MAX_ASSET_CANVAS_PIXELS / (safeW * safeH));
  const renderScale = Math.min(targetScale, maxByWidth, maxByHeight, maxByPixels);

  const pixelWidth = Math.max(1, Math.min(MAX_ASSET_CANVAS_DIM, Math.floor(safeW * renderScale)));
  const pixelHeight = Math.max(1, Math.min(MAX_ASSET_CANVAS_DIM, Math.floor(safeH * renderScale)));
  const cssWidth = Math.max(1, Math.floor(pixelWidth / safeDpr));
  const cssHeight = Math.max(1, Math.floor(pixelHeight / safeDpr));

  return { renderScale, cssWidth, cssHeight, pixelWidth, pixelHeight };
}

export type BinaryAssetKind = 'image' | 'pdf' | 'other';

const SAFE_RASTER_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

const SAFE_RASTER_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function classifyBinaryAsset(path: string, mimeType?: string): BinaryAssetKind {
  const mime = (mimeType ?? '').toLowerCase().split(';')[0]?.trim() ?? '';
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  // Never render SVG/SVGZ as an inline same-origin blob: URL (prevents stored SVG script execution)
  if (mime.includes('svg') || ext === 'svg' || ext === 'svgz') {
    return 'other';
  }
  // Reject non-whitelisted declared MIME types (e.g. text/html spoofed as .png)
  if (
    mime &&
    mime !== 'application/octet-stream' &&
    !SAFE_RASTER_MIMES.has(mime) &&
    mime !== 'application/pdf'
  ) {
    return 'other';
  }
  if (
    SAFE_RASTER_MIMES.has(mime) ||
    ((!mime || mime === 'application/octet-stream') && ext in SAFE_RASTER_MIME_BY_EXT)
  ) {
    return 'image';
  }
  if (mime === 'application/pdf' || ((!mime || mime === 'application/octet-stream') && ext === 'pdf')) {
    return 'pdf';
  }
  return 'other';
}

/**
 * Returns a strictly whitelisted MIME type safe for constructing a same-origin `Blob` URL.
 * Never passes untrusted server/metadata MIME types (such as `text/html` or `image/svg+xml`).
 */
export function resolveSafeBlobMimeType(
  kind: BinaryAssetKind,
  filePath: string,
  mimeType?: string,
): string {
  if (kind === 'pdf') {
    return 'application/pdf';
  }
  if (kind === 'image') {
    const mime = (mimeType ?? '').toLowerCase().split(';')[0]?.trim() ?? '';
    if (SAFE_RASTER_MIMES.has(mime)) {
      return mime;
    }
    const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
    if (ext in SAFE_RASTER_MIME_BY_EXT) {
      return SAFE_RASTER_MIME_BY_EXT[ext];
    }
  }
  return 'application/octet-stream';
}

export function buildIncludeGraphicsSnippet(filePath: string): string {
  return `\\includegraphics[width=0.8\\linewidth]{${filePath}}`;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const InlinePdfCanvasPage: React.FC<{
  doc: pdfjsLib.PDFDocumentProxy;
  pageNumber: number;
  scale: number;
}> = ({ doc, pageNumber, scale }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    let renderTask: pdfjsLib.RenderTask | null = null;

    (async () => {
      const page = await doc.getPage(pageNumber);
      if (cancelled || !canvasRef.current) return;
      const dpr =
        typeof window !== 'undefined' ? Math.min(window.devicePixelRatio || 1, MAX_ASSET_DPR) : 1;
      const baseVp = page.getViewport({ scale: 1 });
      const clamped = clampPdfCanvasRenderScale(baseVp.width, baseVp.height, scale, dpr);
      const viewport = page.getViewport({ scale: clamped.renderScale });
      const canvas = canvasRef.current;
      canvas.width = clamped.pixelWidth;
      canvas.height = clamped.pixelHeight;
      canvas.style.width = `${clamped.cssWidth}px`;
      canvas.style.height = `${clamped.cssHeight}px`;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      renderTask = page.render({ canvasContext: ctx, viewport });
      await renderTask.promise;
    })().catch(() => {
      // Ignore cancelled page render
    });

    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        // ignore
      }
      if (canvasRef.current) {
        canvasRef.current.width = 0;
        canvasRef.current.height = 0;
      }
    };
  }, [doc, pageNumber, scale]);

  return (
    <div className="inline-block shadow-sm border border-gray-200 bg-white rounded-xs overflow-hidden">
      <canvas ref={canvasRef} className="block" />
    </div>
  );
};

interface BinaryAssetViewerProps {
  projectId: string;
  file: DocumentFile;
}

export const BinaryAssetViewer: React.FC<BinaryAssetViewerProps> = ({ projectId, file }) => {
  const assetKind = classifyBinaryAsset(file.path, file.mime_type);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [pdfPage, setPdfPage] = useState(1);
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [zoomMode, setZoomMode] = useState<'fit' | 'scale'>('fit');
  const [scale, setScale] = useState(1);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  useEffect(() => {
    if (!file.blob_sha256) {
      setLoading(false);
      setError('Binary file has no content blob attached.');
      return;
    }

    let cancelled = false;
    const controller = new AbortController();
    let createdUrl: string | null = null;
    let loadedPdf: pdfjsLib.PDFDocumentProxy | null = null;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;

    setLoading(true);
    setError(null);
    setNaturalSize(null);
    setObjectUrl(null);
    setPdfDoc(null);
    setPdfPage(1);

    const url = buildBlobUrl(projectId, file.blob_sha256);
    const headers: Record<string, string> = {};
    const token = getAuthToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    (async () => {
      try {
        const res = await fetch(url, {
          headers,
          credentials: 'include',
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`Failed to fetch asset (HTTP ${res.status})`);
        }
        const contentLengthRaw = res.headers.get('content-length');
        if (contentLengthRaw !== null) {
          const contentLength = Number(contentLengthRaw);
          if (Number.isFinite(contentLength) && contentLength > MAX_ASSET_FETCH_BYTES) {
            throw new Error('Asset exceeds the 50 MB inline preview limit.');
          }
        }
        const buffer = await res.arrayBuffer();
        if (buffer.byteLength > MAX_ASSET_FETCH_BYTES) {
          throw new Error('Asset exceeds the 50 MB inline preview limit.');
        }
        if (cancelled) return;

        const blobType = resolveSafeBlobMimeType(assetKind, file.path, file.mime_type);
        const blob = new Blob([buffer], { type: blobType });
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);

        if (assetKind === 'pdf') {
          const bytes = new Uint8Array(buffer);
          const task = pdfjsLib.getDocument({ data: bytes, isEvalSupported: false });
          loadingTask = task;
          loadedPdf = await task.promise;
          loadingTask = null;
          if (cancelled) {
            void loadedPdf.destroy();
            loadedPdf = null;
            return;
          }
          setPdfDoc(loadedPdf);
        }
        setLoading(false);
      } catch (err) {
        if (cancelled || (err instanceof DOMException && err.name === 'AbortError')) return;
        setError(err instanceof Error ? err.message : 'Unable to preview binary asset');
        setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
      if (loadingTask) {
        void loadingTask.destroy();
        loadingTask = null;
      }
      if (createdUrl) URL.revokeObjectURL(createdUrl);
      if (loadedPdf) {
        void loadedPdf.destroy();
        loadedPdf = null;
      }
    };
  }, [projectId, file.blob_sha256, file.mime_type, assetKind]);

  const handleCopyIncludeGraphics = async () => {
    try {
      await navigator.clipboard.writeText(buildIncludeGraphicsSnippet(file.path));
      setCopiedSnippet(true);
      setTimeout(() => setCopiedSnippet(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleDownload = () => {
    if (!objectUrl) return;
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = file.path.split('/').pop() || 'asset';
    a.click();
  };

  const canIncludeGraphics = assetKind === 'image' || assetKind === 'pdf';

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[#F8F9FA]">
      {/* Asset Toolbar */}
      <div className="px-3 py-2 bg-white border-b border-gray-200 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          {assetKind === 'image' ? (
            <ImageIcon className="w-4 h-4 text-emerald-600 shrink-0" />
          ) : (
            <FileText className="w-4 h-4 text-indigo-600 shrink-0" />
          )}
          <span className="font-mono font-medium text-gray-900 truncate">{file.path}</span>
          <span className="text-[11px] text-gray-500 shrink-0">
            {formatFileSize(file.size_bytes)}
          </span>
          {naturalSize && (
            <span className="text-[11px] font-mono text-gray-500 shrink-0">
              · {naturalSize.w} × {naturalSize.h} px
            </span>
          )}
          {pdfDoc && (
            <span className="text-[11px] font-mono text-gray-500 shrink-0">
              · {pdfDoc.numPages} page{pdfDoc.numPages === 1 ? '' : 's'}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {assetKind === 'pdf' && pdfDoc && pdfDoc.numPages > 1 && (
            <div className="inline-flex items-center gap-0.5 pr-2 mr-1 border-r border-gray-200">
              <button
                type="button"
                disabled={pdfPage <= 1}
                onClick={() => setPdfPage((p) => Math.max(1, p - 1))}
                className="p-1 rounded hover:bg-gray-100 text-gray-600 disabled:opacity-40"
                aria-label="Previous PDF asset page"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <span className="px-1.5 font-mono text-[11px] text-gray-700 tabular-nums">
                {pdfPage} / {pdfDoc.numPages}
              </span>
              <button
                type="button"
                disabled={pdfPage >= pdfDoc.numPages}
                onClick={() => setPdfPage((p) => Math.min(pdfDoc.numPages, p + 1))}
                className="p-1 rounded hover:bg-gray-100 text-gray-600 disabled:opacity-40"
                aria-label="Next PDF asset page"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          )}
          {(assetKind === 'image' || assetKind === 'pdf') && (
            <div className="inline-flex items-center gap-0.5 pr-2 mr-1 border-r border-gray-200">
              {assetKind === 'image' && (
                <button
                  type="button"
                  onClick={() => setZoomMode('fit')}
                  className={`px-2 py-1 rounded text-[11px] font-medium ${
                    zoomMode === 'fit'
                      ? 'bg-indigo-50 text-indigo-700'
                      : 'text-gray-600 hover:bg-gray-100'
                  }`}
                  title="Fit image to viewport"
                >
                  <Maximize2 className="w-3 h-3 inline mr-1" />
                  Fit
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setZoomMode('scale');
                  setScale((s) => Math.max(0.25, Math.round((s - 0.2) * 100) / 100));
                }}
                className="p-1 rounded hover:bg-gray-100 text-gray-600"
                aria-label="Zoom out asset"
              >
                <ZoomOut className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setZoomMode('scale');
                  setScale(1);
                }}
                className="px-1.5 py-0.5 rounded hover:bg-gray-100 font-mono text-[11px] text-gray-700"
                title="Reset to 100%"
              >
                {zoomMode === 'fit' && assetKind === 'image' ? 'Fit' : `${Math.round(scale * 100)}%`}
              </button>
              <button
                type="button"
                onClick={() => {
                  setZoomMode('scale');
                  setScale((s) => Math.min(4, Math.round((s + 0.2) * 100) / 100));
                }}
                className="p-1 rounded hover:bg-gray-100 text-gray-600"
                aria-label="Zoom in asset"
              >
                <ZoomIn className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          {canIncludeGraphics && (
            <button
              type="button"
              onClick={() => void handleCopyIncludeGraphics()}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-indigo-200 bg-indigo-50 text-indigo-800 hover:bg-indigo-100 text-[11px] font-medium transition-colors"
              title={buildIncludeGraphicsSnippet(file.path)}
            >
              {copiedSnippet ? (
                <Check className="w-3.5 h-3.5 text-emerald-600" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              {copiedSnippet ? 'Copied!' : 'Copy \\includegraphics'}
            </button>
          )}

          <button
            type="button"
            disabled={!objectUrl}
            onClick={handleDownload}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-gray-200 bg-white text-gray-700 hover:bg-gray-50 disabled:opacity-40 text-[11px] font-medium"
          >
            <Download className="w-3.5 h-3.5" />
            Download
          </button>
        </div>
      </div>

      {/* Asset Preview Canvas */}
      <div className="flex-1 overflow-auto p-6 flex flex-col items-center justify-start">
        {loading ? (
          <div className="mt-16 text-xs text-gray-500">Loading asset preview...</div>
        ) : error ? (
          <div className="mt-12 max-w-md rounded-xl bg-red-50 border border-red-200 p-4 text-xs text-red-700 flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        ) : assetKind === 'image' && objectUrl ? (
          <div
            className="rounded-xl border border-gray-200 p-3 shadow-xs inline-flex items-center justify-center"
            style={{
              backgroundImage:
                'linear-gradient(45deg, rgba(148,163,184,0.12) 25%, transparent 25%), linear-gradient(-45deg, rgba(148,163,184,0.12) 25%, transparent 25%), linear-gradient(45deg, transparent 75%, rgba(148,163,184,0.12) 75%), linear-gradient(-45deg, transparent 75%, rgba(148,163,184,0.12) 75%)',
              backgroundSize: '16px 16px',
              backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0px',
            }}
          >
            <img
              src={objectUrl}
              alt={file.path}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setNaturalSize({ w: img.naturalWidth, h: img.naturalHeight });
                }
              }}
              style={
                zoomMode === 'scale' && naturalSize
                  ? { width: `${Math.round(naturalSize.w * scale)}px`, maxWidth: 'none' }
                  : undefined
              }
              className={
                zoomMode === 'fit'
                  ? 'max-w-full max-h-[70vh] object-contain rounded-xs'
                  : 'block rounded-xs'
              }
            />
          </div>
        ) : assetKind === 'pdf' && pdfDoc ? (
          <div className="flex flex-col items-center gap-4">
            <InlinePdfCanvasPage
              key={pdfPage}
              doc={pdfDoc}
              pageNumber={Math.min(Math.max(1, pdfPage), pdfDoc.numPages)}
              scale={scale}
            />
          </div>
        ) : (
          <div className="mt-16 text-center space-y-2 text-gray-600">
            <FileText className="w-10 h-10 text-gray-300 mx-auto" />
            <p className="text-sm font-medium text-gray-800">{file.path}</p>
            <p className="text-xs text-gray-500">
              Binary asset ({file.mime_type}, {formatFileSize(file.size_bytes)}) — use Download above to inspect locally.
            </p>
          </div>
        )}
      </div>
    </div>
  );
};
