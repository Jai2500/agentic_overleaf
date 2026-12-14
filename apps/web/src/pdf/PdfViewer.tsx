import React, { useCallback, useEffect, useRef, useState } from 'react';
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
  ChevronUp,
  ChevronDown,
  Lock,
} from 'lucide-react';
import type { CompileDiagnostic, Principal } from '@colatex/shared';
import { useWorkspaceStore } from '../stores/workspaceStore';
import { useResolvedTheme } from '../stores/useResolvedTheme';
import {
  buildDaemonLaunchCommand,
  daemonPdfUrl,
  daemonProposalPdfUrl,
  healthResponseToDaemonPatch,
  probeDaemonHealth,
  setDaemonAutoCompile,
  synctexInverse,
  triggerLocalCompileFromStore,
} from '../api/daemon';
import { apiClient } from '../api/client';

// Configure PDF.js worker using Vite-resolvable ESM worker URL
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url,
).toString();

interface PdfViewerProps {
  projectId: string;
  agents: Principal[];
  serverDiagnostics: CompileDiagnostic[];
}

export const PdfViewer: React.FC<PdfViewerProps> = ({
  projectId,
  agents,
  serverDiagnostics,
}) => {
  const daemon = useWorkspaceStore((s) => s.daemon);
  const updateDaemon = useWorkspaceStore((s) => s.updateDaemon);
  const setProposalPreview = useWorkspaceStore((s) => s.setProposalPreview);
  const diagnosticsDrawerOpen = useWorkspaceStore((s) => s.diagnosticsDrawerOpen);
  const setDiagnosticsDrawerOpen = useWorkspaceStore((s) => s.setDiagnosticsDrawerOpen);
  const jumpToEditorLine = useWorkspaceStore((s) => s.jumpToEditorLine);
  const synctexPdfHighlight = useWorkspaceStore((s) => s.synctexPdfHighlight);
  const setSyncTeXPdfHighlight = useWorkspaceStore((s) => s.setSyncTeXPdfHighlight);
  const { activeTheme, config: themeConfig } = useResolvedTheme();
  const shouldInvertPdf = activeTheme.appearance === 'dark' && themeConfig.invertPdfInDark;

  const visibleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement | null>(null);
  const firstHighlightRef = useRef<HTMLDivElement | null>(null);
  const pdfDocRef = useRef<pdfjsLib.PDFDocumentProxy | null>(null);
  const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);
  const textLayerTaskRef = useRef<pdfjsLib.TextLayer | null>(null);

  const [currentPage, setCurrentPage] = useState(1);
  const [numPages, setNumPages] = useState(0);
  const [pdfVersion, setPdfVersion] = useState(0);
  const [scale, setScale] = useState(1.15);
  const [loadingPdf, setLoadingPdf] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [askingAgentId, setAskingAgentId] = useState<string | null>(null);
  const [modKeyHeld, setModKeyHeld] = useState(false);

  const daemonOffline = daemon.status === 'disconnected' || daemon.status === 'pna_blocked';

  const diagnostics = daemon.diagnostics.length > 0 ? daemon.diagnostics : serverDiagnostics;
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warning').length;
  const proposerAgents = agents.filter(
    (a) => a.status === 'active' && (a.capability === 'proposer' || a.capability === 'co-editor'),
  );

  const activePdfUrl =
    daemon.pdfViewMode === 'proposal_preview' && daemon.previewingProposalId
      ? daemonProposalPdfUrl(daemon.daemonUrl, daemon.previewingProposalId)
      : daemon.activeBuildId
        ? daemonPdfUrl(daemon.daemonUrl, daemon.activeBuildId)
        : null;

  /**
   * Double-buffered zero-white-flash page renderer:
   * Renders into an offscreen canvas first, then atomically copies pixels onto the visible canvas.
   */
  const renderPageDoubleBuffered = useCallback(
    async (doc: pdfjsLib.PDFDocumentProxy, pageNum: number, zoom: number) => {
      const visibleCanvas = visibleCanvasRef.current;
      if (!visibleCanvas) return;

      const safePage = Math.max(1, Math.min(pageNum, doc.numPages));
      const page = await doc.getPage(safePage);
      const dpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;
      const viewport = page.getViewport({ scale: zoom * dpr });

      if (!offscreenCanvasRef.current) {
        offscreenCanvasRef.current = document.createElement('canvas');
      }
      const buffer = offscreenCanvasRef.current;
      buffer.width = Math.floor(viewport.width);
      buffer.height = Math.floor(viewport.height);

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
        if (err instanceof Error && err.name === 'RenderingCancelledException') {
          return;
        }
        throw err;
      } finally {
        if (renderTaskRef.current === task) {
          renderTaskRef.current = null;
        }
      }

      // Atomic swap to visible canvas (zero blank flash)
      visibleCanvas.width = buffer.width;
      visibleCanvas.height = buffer.height;
      visibleCanvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
      visibleCanvas.style.height = `${Math.floor(viewport.height / dpr)}px`;

      const visCtx = visibleCanvas.getContext('2d');
      if (visCtx) {
        visCtx.drawImage(buffer, 0, 0);
      }

      // Render selectable PDF.js TextLayer aligned to CSS viewport (real I-beam cursor & copy/paste)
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
        const cssViewport = page.getViewport({ scale: zoom });
        textLayerEl.style.width = `${Math.floor(cssViewport.width)}px`;
        textLayerEl.style.height = `${Math.floor(cssViewport.height)}px`;
        textLayerEl.style.setProperty('--scale-factor', String(zoom));

        const textLayer = new pdfjsLib.TextLayer({
          textContentSource: page.streamTextContent(),
          container: textLayerEl,
          viewport: cssViewport,
        });
        textLayerTaskRef.current = textLayer;
        try {
          await textLayer.render();
        } catch (err) {
          if (!(err instanceof Error && /cancel|abort/i.test(err.name + err.message))) {
            // Non-fatal: canvas remains visible even if text layer fails
          }
        } finally {
          if (textLayerTaskRef.current === textLayer) {
            textLayerTaskRef.current = null;
          }
        }
      }
    },
    [],
  );

  // Load PDF bytes via fetch() -> Uint8Array whenever activePdfUrl changes (avoids XHR/Range CORS issues
  // and keeps the previous PDF smoothly visible while daemon.status is 'compiling')
  useEffect(() => {
    if (!activePdfUrl || daemonOffline) return;
    let cancelled = false;
    const controller = new AbortController();
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;

    setLoadingPdf(true);
    setPdfError(null);

    const headers: Record<string, string> = {};
    if (daemon.pairingToken) {
      headers['X-Colatex-Pairing'] = daemon.pairingToken;
    }

    (async () => {
      try {
        const res = await fetch(activePdfUrl, {
          headers,
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`Failed to fetch compiled PDF (HTTP ${res.status})`);
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (cancelled) return;

        loadingTask = pdfjsLib.getDocument({ data: bytes });
        const doc = await loadingTask.promise;
        if (cancelled) {
          void doc.destroy();
          return;
        }
        const prev = pdfDocRef.current;
        pdfDocRef.current = doc;
        setNumPages(doc.numPages);
        if (useWorkspaceStore.getState().daemon.pageCount === null && doc.numPages > 0) {
          updateDaemon({ pageCount: doc.numPages });
        }
        setCurrentPage((prevPage) => Math.max(1, Math.min(prevPage, doc.numPages)));
        setPdfVersion((v) => v + 1);
        if (prev && prev !== doc) {
          void prev.destroy();
        }
        setLoadingPdf(false);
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
      if (loadingTask) {
        void loadingTask.destroy();
      }
    };
  }, [activePdfUrl, daemonOffline, daemon.pairingToken, updateDaemon]);

  // Re-render current page on document load, canvas mount, or page/zoom change
  useEffect(() => {
    const doc = pdfDocRef.current;
    if (!doc || daemonOffline || !activePdfUrl) return;
    void renderPageDoubleBuffered(doc, currentPage, scale).catch((err) => {
      setPdfError(err instanceof Error ? err.message : 'Unable to render PDF page');
    });
  }, [pdfVersion, currentPage, scale, daemonOffline, activePdfUrl, renderPageDoubleBuffered]);

  // Track Ctrl/Meta key state so the PDF shows pointer cursor only when Ctrl/Cmd+Click jump is armed
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey) setModKeyHeld(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (!e.ctrlKey && !e.metaKey) setModKeyHeld(false);
    };
    const onBlur = () => setModKeyHeld(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  // Jump page & smoothly scroll first SyncTeX highlight rect into view
  useEffect(() => {
    if (!synctexPdfHighlight) return;
    if (synctexPdfHighlight.page !== currentPage && synctexPdfHighlight.page <= numPages) {
      setCurrentPage(synctexPdfHighlight.page);
    }
    const scrollFrame = requestAnimationFrame(() => {
      firstHighlightRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    const timer = setTimeout(() => setSyncTeXPdfHighlight(null), 2400);
    return () => {
      cancelAnimationFrame(scrollFrame);
      clearTimeout(timer);
    };
  }, [synctexPdfHighlight, currentPage, numPages, setSyncTeXPdfHighlight]);

  const performInverseSyncAtEvent = async (e: React.MouseEvent<HTMLDivElement>) => {
    if (!daemon.activeBuildId || !visibleCanvasRef.current) return;
    const rect = visibleCanvasRef.current.getBoundingClientRect();
    const xPt = (e.clientX - rect.left) / scale;
    const yPt = (e.clientY - rect.top) / scale;

    const result = await synctexInverse(
      daemon.daemonUrl,
      daemon.activeBuildId,
      currentPage,
      xPt,
      yPt,
      daemon.pairingToken,
    );
    if (result) {
      jumpToEditorLine(result.path, result.line, result.column || 1);
    }
  };

  const handlePageClick = async (e: React.MouseEvent<HTMLDivElement>) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    await performInverseSyncAtEvent(e);
  };

  const handlePageDoubleClick = async (e: React.MouseEvent<HTMLDivElement>) => {
    await performInverseSyncAtEvent(e);
  };

  const handleRecompile = async () => {
    await triggerLocalCompileFromStore();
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
    const probe = await probeDaemonHealth(daemon.daemonUrl, daemon.pairingToken);
    if (probe.reachable) {
      updateDaemon(healthResponseToDaemonPatch(probe.health, useWorkspaceStore.getState().daemon));
    } else {
      updateDaemon({ status: probe.pnaBlocked ? 'pna_blocked' : 'disconnected' });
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
    const agent = proposerAgents[0];
    if (!agent) return;
    setAskingAgentId(diag.id);
    try {
      await apiClient.askAgentToFixDiagnostic(projectId, diag, agent.handle);
    } finally {
      setAskingAgentId(null);
    }
  };

  const launchCmd = buildDaemonLaunchCommand(projectId, undefined, daemon.pairingToken);

  return (
    <div className="flex flex-col h-full bg-[#F1F3F5] border-l border-gray-200 min-w-0">
      {/* PDF Toolbar */}
      <div className="flex items-center justify-between px-2.5 h-9 bg-white border-b border-gray-200 text-xs shrink-0 gap-2">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleRecompile()}
            disabled={daemonOffline || daemon.status === 'compiling'}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-40 font-medium transition-colors"
            title="Recompile local TeX PDF (Ctrl+S / Cmd+S)"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${daemon.status === 'compiling' ? 'animate-spin' : ''}`} />
            Recompile
          </button>

          <label
            className="hidden lg:inline-flex items-center gap-1 text-[11px] text-gray-600 cursor-pointer px-1.5"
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

          {/* Live vs Proposal Preview Toggle */}
          {daemon.previewingProposalId && (
            <div className="inline-flex items-center rounded-md border border-gray-200 bg-gray-50 p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setProposalPreview(null)}
                className={`px-2 py-0.5 rounded ${
                  daemon.pdfViewMode === 'live'
                    ? 'bg-white shadow-xs text-gray-900 font-medium'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
              >
                Live
              </button>
              <button
                type="button"
                onClick={() =>
                  setProposalPreview(daemon.previewingProposalId, daemon.proposalPreviewPageDelta)
                }
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded ${
                  daemon.pdfViewMode === 'proposal_preview'
                    ? 'bg-indigo-600 text-white font-medium'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                <Layers className="w-3 h-3" />
                Proposal
                {daemon.proposalPreviewPageDelta !== null && (
                  <span>
                    ({daemon.proposalPreviewPageDelta >= 0 ? '+' : ''}
                    {daemon.proposalPreviewPageDelta.toFixed(1)}p)
                  </span>
                )}
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1">
          {/* Zoom Controls */}
          <button
            type="button"
            onClick={() => setScale((s) => Math.max(0.5, Math.round((s - 0.15) * 100) / 100))}
            className="p-1 rounded hover:bg-gray-100 text-gray-600"
            aria-label="Zoom out"
          >
            <ZoomOut className="w-3.5 h-3.5" />
          </button>
          <span className="text-[11px] font-mono text-gray-600 w-10 text-center">
            {Math.round(scale * 100)}%
          </span>
          <button
            type="button"
            onClick={() => setScale((s) => Math.min(2.5, Math.round((s + 0.15) * 100) / 100))}
            className="p-1 rounded hover:bg-gray-100 text-gray-600"
            aria-label="Zoom in"
          >
            <ZoomIn className="w-3.5 h-3.5" />
          </button>

          {/* Page Navigation */}
          <div className="flex items-center gap-0.5 ml-1 pl-1.5 border-l border-gray-200">
            <button
              type="button"
              disabled={currentPage <= 1}
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              className="p-1 rounded hover:bg-gray-100 disabled:opacity-30 text-gray-600"
              aria-label="Previous page"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <span className="text-[11px] font-mono text-gray-700 px-1">
              {numPages > 0 ? `${currentPage}/${numPages}` : '—'}
              {daemon.pageBudgetLimit ? ` (lim ${daemon.pageBudgetLimit})` : ''}
            </span>
            <button
              type="button"
              disabled={currentPage >= numPages}
              onClick={() => setCurrentPage((p) => Math.min(numPages, p + 1))}
              className="p-1 rounded hover:bg-gray-100 disabled:opacity-30 text-gray-600"
              aria-label="Next page"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Diagnostics Toggle */}
          <button
            type="button"
            onClick={() => setDiagnosticsDrawerOpen(!diagnosticsDrawerOpen)}
            className={`inline-flex items-center gap-1 ml-1 px-2 py-1 rounded-md border text-[11px] font-medium transition-colors ${
              errorCount > 0
                ? 'bg-red-50 border-red-200 text-red-700'
                : warningCount > 0
                  ? 'bg-amber-50 border-amber-200 text-amber-800'
                  : 'bg-gray-50 border-gray-200 text-gray-600 hover:bg-gray-100'
            }`}
          >
            {errorCount > 0 ? (
              <AlertCircle className="w-3 h-3" />
            ) : (
              <AlertTriangle className="w-3 h-3" />
            )}
            <span>Log</span>
            {(errorCount > 0 || warningCount > 0) && (
              <span>({errorCount + warningCount})</span>
            )}
          </button>
        </div>
      </div>

      {/* Main PDF Viewport */}
      <div className="flex-1 overflow-auto p-4 flex flex-col items-center relative">
        {daemonOffline ? (
          <div className="max-w-md w-full mt-8 bg-white rounded-xl border border-gray-200 shadow-xs p-5 space-y-3.5">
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
          <div className="max-w-sm mt-12 text-center space-y-2">
            <FileWarning className="w-8 h-8 text-gray-400 mx-auto" />
            <p className="text-sm font-medium text-gray-800">Local daemon connected ({daemon.engineName})</p>
            <p className="text-xs text-gray-500">
              Click <strong>Recompile</strong> to generate the initial PDF preview with SyncTeX.
            </p>
          </div>
        ) : (
          <div
            onClick={(e) => void handlePageClick(e)}
            onDoubleClick={(e) => void handlePageDoubleClick(e)}
            className={`relative inline-block shadow-md bg-white border border-gray-200 rounded-xs ${
              modKeyHeld ? 'cursor-pointer' : 'cursor-default'
            }`}
          >
            <canvas
              ref={visibleCanvasRef}
              className={`block ${shouldInvertPdf ? 'colatex-pdf-invert' : ''}`}
            />
            <div
              ref={textLayerRef}
              className={`colatex-pdf-text-layer ${modKeyHeld ? 'synctex-mod-held' : ''}`}
            />
            {synctexPdfHighlight &&
              synctexPdfHighlight.page === currentPage &&
              synctexPdfHighlight.rects.map((rect, idx) => (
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
            {loadingPdf && (
              <div className="absolute top-2 right-2 z-20 px-2 py-0.5 rounded bg-gray-900/75 text-white text-[10px]">
                Updating...
              </div>
            )}
            {pdfError && (
              <div className="p-4 text-xs text-red-700 bg-red-50 border-t border-red-200">
                {pdfError}
              </div>
            )}
          </div>
        )}

        {activePdfUrl && !daemonOffline && (
          <div className="mt-3 text-[11px] text-gray-500 text-center">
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
                    {proposerAgents.length > 0 && diag.severity === 'error' && (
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
};
