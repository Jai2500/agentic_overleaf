import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Compartment, EditorState, Prec, type Extension } from '@codemirror/state';
import {
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from '@codemirror/language';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { lintKeymap } from '@codemirror/lint';
import {
  acceptCompletion,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  closeCompletion,
  completionKeymap,
  moveCompletionSelection,
  nextSnippetField,
  prevSnippetField,
  startCompletion,
  type CompletionSource,
} from '@codemirror/autocomplete';
import { yCollab } from 'y-codemirror.next';
import {
  FileText,
  MessageSquarePlus,
  GitPullRequest,
  X,
  Eye,
  Crosshair,
  ShieldCheck,
  Pencil,
  FileDiff,
  Check,
} from 'lucide-react';
import {
  ACTIVE_TYPING_SHIELD_MS,
  type CommentThread,
  type CompileDiagnostic,
  type DocumentFile,
  type Principal,
  type ProjectMemberRole,
  type Proposal,
} from '@colatex/shared';
import {
  captureSelectionAnchor,
  type ManagedFileDoc,
  type ProjectYjsManager,
} from '../stores/yjsManager';
import { useWorkspaceStore, type AutocompleteAcceptKey } from '../stores/workspaceStore';
import { useOutlineTextStore } from '../stores/outlineTextStore';
import { useResolvedTheme } from '../stores/useResolvedTheme';
import { getCalmnessCapabilities } from '../stores/calmness';
import { getRoleCapabilities } from '../stores/permissions';
import { apiClient } from '../api/client';
import { useCreateComment, useCreateProposal, useProposalDetail } from '../api/queries';
import { synctexForward, triggerLocalCompileFromStore } from '../api/daemon';
import {
  computeFastTextVersion,
  createLatexCompletionSource,
  createLatexMathPairExtension,
  createLatexThemeExtensions,
  latexLanguageSupport,
  type VersionedSourceText,
} from './latexLanguage';
import { buildMarkdownLivePreviewExtension } from './markdownLivePreview';
import { createFormattingShortcutsExtension } from './formattingShortcuts';
import { scheduleHydrationAwareEditorJump } from './editorJump';
import {
  buildAnchoredOverlayHunks,
  classifyProposalFileChanges,
} from '../features/lineDiff';
import { MentionTextarea } from '../components/MentionTextarea';
import { ProposalFilePreview } from '../components/ProposalFilePreview';

const BinaryAssetViewer = React.lazy(() =>
  import('../components/BinaryAssetViewer').then((m) => ({ default: m.BinaryAssetViewer })),
);
import {
  buildCalmnessExtensions,
  calmnessCompartment,
  compileErrorMarkersField,
  computeCommentHighlightRanges,
  computeCompileErrorLineMarkers,
  computeProposalLineMarkers,
  createActiveTypingShieldExtension,
  createCompileDiagnosticsLinter,
  createCompileErrorGutter,
  flashSyncTeXLineEffect,
  proposalMarkersField,
  setCommentHighlightsEffect,
  setCompileErrorMarkersEffect,
  setProposalMarkersEffect,
  setProposalOverlayEffect,
  synctexFlashField,
  type ProposalOverlayHunk,
} from './extensions';
import {
  acceptAllTrackedChanges,
  buildProposedTextFromTrackedChanges,
  getTrackChangesMap,
  listResolvedTrackedChanges,
  rejectAllTrackedChanges,
  removeTrackedChangesByIds,
} from './trackChanges';
import {
  createSuggestingTransactionFilter,
  setActiveTrackedChangeEffect,
  setTrackedChangesEffect,
  trackedChangesField,
} from './trackChangesExtension';

interface LatexEditorProps {
  projectId: string;
  currentUserRole?: ProjectMemberRole;
  files: DocumentFile[];
  principalsById?: Map<string, Principal>;
  yjsManager: ProjectYjsManager | null;
  proposals: Proposal[];
  comments: CommentThread[];
  diagnostics: CompileDiagnostic[];
  onActiveTextChange?: (text: string) => void;
}

interface SelectionDraft {
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  exact: string;
}

const editorThemeCompartment = new Compartment();
const autocompleteCompartment = new Compartment();
const readOnlyCompartment = new Compartment();
const markdownPreviewCompartment = new Compartment();

/**
 * Matches CodeMirror's `basicSetup` EXCEPT strictly omitting `history()` and
 * `historyKeymap` so local CM6 history never records initial Hocuspocus Yjs
 * document hydration (which caused `Cmd+Z` to wipe the file in Yjs).
 * All undo/redo is delegated cleanly to Yjs `undoManager` / `trackChangesUndoManager`.
 */
const colatexBaseSetup: Extension = [
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  foldGutter(),
  drawSelection(),
  dropCursor(),
  EditorState.allowMultipleSelections.of(true),
  indentOnInput(),
  syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
  bracketMatching(),
  closeBrackets(),
  autocompletion(),
  rectangularSelection(),
  crosshairCursor(),
  highlightActiveLine(),
  highlightSelectionMatches(),
  keymap.of([
    ...closeBracketsKeymap,
    ...defaultKeymap,
    ...searchKeymap,
    ...foldKeymap,
    ...completionKeymap,
    ...lintKeymap,
  ]),
];

export type ProposalGutterClickAction =
  | { type: 'open_clash'; proposalId: string }
  | { type: 'close_clash' }
  | { type: 'open_proposal'; proposalId: string; openDrawer: boolean }
  | { type: 'close_proposal'; closeDrawer: boolean }
  | { type: 'open_drawer_only' };

export function resolveProposalGutterClickAction(
  data: { hasClash: boolean; proposalIds: string[] },
  state: {
    canEdit: boolean;
    clashResolverProposalId: string | null;
    inspectedProposalId: string | null;
    drawerOpen: boolean;
    activeDrawerTab: string;
  },
): ProposalGutterClickAction {
  const firstId = data.proposalIds[0];
  if (data.hasClash && firstId && state.canEdit) {
    if (
      state.clashResolverProposalId &&
      data.proposalIds.includes(state.clashResolverProposalId)
    ) {
      return { type: 'close_clash' };
    }
    return { type: 'open_clash', proposalId: firstId };
  }
  if (firstId) {
    if (state.inspectedProposalId && data.proposalIds.includes(state.inspectedProposalId)) {
      return {
        type: 'close_proposal',
        closeDrawer: state.drawerOpen && state.activeDrawerTab === 'proposals',
      };
    }
    return {
      type: 'open_proposal',
      proposalId: firstId,
      openDrawer: !state.drawerOpen || state.activeDrawerTab !== 'proposals',
    };
  }
  return { type: 'open_drawer_only' };
}

export function buildAutocompleteExtensions(
  completionSource: CompletionSource,
  acceptKey: AutocompleteAcceptKey,
): Extension {
  const acceptOrNextField = (view: EditorView) =>
    acceptCompletion(view) || nextSnippetField(view);

  if (acceptKey === 'tab') {
    return [
      autocompletion({ override: [completionSource], defaultKeymap: false }),
      Prec.high(
        keymap.of([
          { key: 'Tab', run: acceptOrNextField },
          { key: 'Shift-Tab', run: prevSnippetField },
          { key: 'ArrowDown', run: moveCompletionSelection(true) },
          { key: 'ArrowUp', run: moveCompletionSelection(false) },
          { key: 'PageDown', run: moveCompletionSelection(true, 'page') },
          { key: 'PageUp', run: moveCompletionSelection(false, 'page') },
          { key: 'Escape', run: closeCompletion },
          { key: 'Ctrl-Space', run: startCompletion },
        ]),
      ),
    ];
  }
  if (acceptKey === 'enter') {
    return [
      autocompletion({ override: [completionSource], defaultKeymap: true }),
      Prec.high(
        keymap.of([
          { key: 'Tab', run: nextSnippetField },
          { key: 'Shift-Tab', run: prevSnippetField },
        ]),
      ),
    ];
  }
  // Default: 'tab_and_enter'
  return [
    autocompletion({ override: [completionSource], defaultKeymap: true }),
    Prec.high(
      keymap.of([
        { key: 'Tab', run: acceptOrNextField },
        { key: 'Shift-Tab', run: prevSnippetField },
      ]),
    ),
  ];
}

export const LatexEditor: React.FC<LatexEditorProps> = React.memo(({
  projectId,
  currentUserRole,
  files,
  principalsById,
  yjsManager,
  proposals,
  comments,
  diagnostics,
  onActiveTextChange,
}) => {
  const { role, canEdit, canComment } = getRoleCapabilities(currentUserRole);
  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;
  const onActiveTextChangeRef = useRef(onActiveTextChange);
  onActiveTextChangeRef.current = onActiveTextChange;
  const emptyPrincipalsMap = useMemo(() => new Map<string, Principal>(), []);
  const effectivePrincipalsById = principalsById ?? emptyPrincipalsMap;
  const activeFileId = useWorkspaceStore((s) => s.activeFileId);
  const openFileIds = useWorkspaceStore((s) => s.openFileIds);
  const openFile = useWorkspaceStore((s) => s.openFile);
  const closeFileTab = useWorkspaceStore((s) => s.closeFileTab);
  const openProposalTabs = useWorkspaceStore((s) => s.openProposalTabs);
  const activeProposalTabId = useWorkspaceStore((s) => s.activeProposalTabId);
  const openProposalFileTab = useWorkspaceStore((s) => s.openProposalFileTab);
  const closeProposalFileTab = useWorkspaceStore((s) => s.closeProposalFileTab);
  const calmnessMode = useWorkspaceStore((s) => s.calmnessMode);
  const recordKeystroke = useWorkspaceStore((s) => s.recordKeystroke);
  const inspectedProposalId = useWorkspaceStore((s) => s.inspectedProposalId);
  const setInspectedProposalId = useWorkspaceStore((s) => s.setInspectedProposalId);
  const setClashResolverProposalId = useWorkspaceStore((s) => s.setClashResolverProposalId);
  const activeCommentThreadId = useWorkspaceStore((s) => s.activeCommentThreadId);
  const setActiveCommentThreadId = useWorkspaceStore((s) => s.setActiveCommentThreadId);
  const openDrawerTab = useWorkspaceStore((s) => s.openDrawerTab);
  const closeDrawer = useWorkspaceStore((s) => s.closeDrawer);
  const setDiagnosticsDrawerOpen = useWorkspaceStore((s) => s.setDiagnosticsDrawerOpen);
  const setCursorPosition = useWorkspaceStore((s) => s.setCursorPosition);
  const editingMode = useWorkspaceStore((s) => s.editingMode);
  const setEditingMode = useWorkspaceStore((s) => s.setEditingMode);
  const activeTrackedChangeId = useWorkspaceStore((s) => s.activeTrackedChangeId);
  const setActiveTrackedChangeId = useWorkspaceStore((s) => s.setActiveTrackedChangeId);
  const activeFileTrackedChanges = useWorkspaceStore((s) => s.activeFileTrackedChanges);
  const setActiveFileTrackedChanges = useWorkspaceStore((s) => s.setActiveFileTrackedChanges);
  const setEditorLineMetrics = useWorkspaceStore((s) => s.setEditorLineMetrics);
  const alignedMetricsNeeded = useWorkspaceStore(
    (s) => s.drawerOpen && s.reviewAlignmentMode === 'aligned',
  );
  const pendingEditorJump = useWorkspaceStore((s) => s.pendingEditorJump);
  const clearEditorJump = useWorkspaceStore((s) => s.clearEditorJump);
  const setSyncTeXPdfHighlight = useWorkspaceStore((s) => s.setSyncTeXPdfHighlight);
  const hasActiveBuild = useWorkspaceStore((s) => Boolean(s.daemon.activeBuildId));
  const autocompleteAcceptKey = useWorkspaceStore((s) => s.autocompleteAcceptKey);
  const { activeTheme, config: themeConfig } = useResolvedTheme();

  const createComment = useCreateComment(projectId);
  const createProposal = useCreateProposal(projectId);
  const inspectedProposalDetailQuery = useProposalDetail(projectId, inspectedProposalId);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const managedDocRef = useRef<ManagedFileDoc | null>(null);
  const completionSourceRef = useRef<CompletionSource | null>(null);
  const filesRef = useRef<DocumentFile[]>(files);
  filesRef.current = files;
  const projectFileTextCacheRef = useRef<Map<string, { updatedAt: string; content: string }>>(
    new Map(),
  );
  const cacheProjectIdRef = useRef<string>(projectId);
  const shieldTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recenterRafRef = useRef<number | null>(null);
  const hasSelectionDraftRef = useRef(false);
  const [shieldActive, setShieldActive] = useState(false);

  const handleTypingKeystroke = useCallback(() => {
    recordKeystroke();
    setShieldActive((prev) => (prev ? prev : true));
    if (shieldTimerRef.current !== null) {
      clearTimeout(shieldTimerRef.current);
    }
    shieldTimerRef.current = setTimeout(() => {
      shieldTimerRef.current = null;
      setShieldActive(false);
    }, ACTIVE_TYPING_SHIELD_MS);
  }, [recordKeystroke]);

  useEffect(() => {
    return () => {
      if (shieldTimerRef.current !== null) {
        clearTimeout(shieldTimerRef.current);
        shieldTimerRef.current = null;
      }
      if (flashTimerRef.current !== null) {
        clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
      if (recenterRafRef.current !== null) {
        cancelAnimationFrame(recenterRafRef.current);
        recenterRafRef.current = null;
      }
      projectFileTextCacheRef.current.clear();
    };
  }, []);

  const [selectionDraft, setSelectionDraft] = useState<SelectionDraft | null>(null);
  const [commentComposerOpen, setCommentComposerOpen] = useState(false);
  const [commentBody, setCommentBody] = useState('');
  const [suggestModalOpen, setSuggestModalOpen] = useState(false);
  const [suggestTitle, setSuggestTitle] = useState('');
  const [suggestRationale, setSuggestRationale] = useState('');
  const [suggestReplacement, setSuggestReplacement] = useState('');
  const [promoteTcOpen, setPromoteTcOpen] = useState(false);
  const [promoteTcTitle, setPromoteTcTitle] = useState('');
  const [promoteTcRationale, setPromoteTcRationale] = useState('');
  const [promoteTcError, setPromoteTcError] = useState<string | null>(null);
  const [markdownPreviewMode, setMarkdownPreviewMode] = useState<'live' | 'source'>('live');
  const markdownPreviewModeRef = useRef<'live' | 'source'>(markdownPreviewMode);
  markdownPreviewModeRef.current = markdownPreviewMode;

  const fileMap = useMemo(() => new Map(files.map((f) => [f.id, f])), [files]);
  const activeFile = activeFileId ? fileMap.get(activeFileId) ?? null : null;
  const isMarkdownFile = Boolean(
    activeFile && activeFile.kind === 'text' && activeFile.path.toLowerCase().endsWith('.md'),
  );

  const handleProposalGutterClick = useCallback(
    (data: { hasClash: boolean; proposalIds: string[] }) => {
      const store = useWorkspaceStore.getState();
      const action = resolveProposalGutterClickAction(data, {
        canEdit: canEditRef.current,
        clashResolverProposalId: store.clashResolverProposalId,
        inspectedProposalId: store.inspectedProposalId,
        drawerOpen: store.drawerOpen,
        activeDrawerTab: store.activeDrawerTab,
      });
      switch (action.type) {
        case 'close_clash':
          setClashResolverProposalId(null);
          break;
        case 'open_clash':
          setClashResolverProposalId(action.proposalId);
          break;
        case 'close_proposal':
          setInspectedProposalId(null);
          if (action.closeDrawer) {
            closeDrawer();
          }
          break;
        case 'open_proposal':
          setInspectedProposalId(action.proposalId);
          if (action.openDrawer) {
            openDrawerTab('proposals');
          }
          break;
        case 'open_drawer_only':
          openDrawerTab('proposals');
          break;
      }
    },
    [closeDrawer, openDrawerTab, setClashResolverProposalId, setInspectedProposalId],
  );
  const activeProposalTab = useMemo(
    () =>
      activeProposalTabId
        ? openProposalTabs.find((t) => t.id === activeProposalTabId) ?? null
        : null,
    [activeProposalTabId, openProposalTabs],
  );
  const caps = getCalmnessCapabilities(calmnessMode);

  const inspectedProposal = useMemo(
    () => (inspectedProposalId ? proposals.find((p) => p.id === inspectedProposalId) ?? null : null),
    [inspectedProposalId, proposals],
  );

  const existingFilePaths = useMemo(
    () => new Set(files.filter((f) => !f.deleted_at).map((f) => f.path)),
    [files],
  );

  const inspectedFileChanges = useMemo(
    () =>
      inspectedProposal
        ? classifyProposalFileChanges(inspectedProposal, existingFilePaths)
        : [],
    [inspectedProposal, existingFilePaths],
  );

  const indexableTextFiles = useMemo(
    () =>
      files.filter(
        (f) =>
          !f.deleted_at &&
          f.kind === 'text' &&
          (f.path.toLowerCase().endsWith('.bib') || f.path.toLowerCase().endsWith('.tex')),
      ),
    [files],
  );
  const textFileSignature = useMemo(
    () => indexableTextFiles.map((f) => `${f.id}:${f.path}:${f.updated_at}`).join('|'),
    [indexableTextFiles],
  );

  const indexableTextFilesRef = useRef<DocumentFile[]>(indexableTextFiles);
  indexableTextFilesRef.current = indexableTextFiles;

  // Background-cache unopened .bib & .tex files so \cite{}, \ref{}, and custom macros work immediately
  useEffect(() => {
    if (cacheProjectIdRef.current !== projectId) {
      projectFileTextCacheRef.current.clear();
      cacheProjectIdRef.current = projectId;
    }
    let cancelled = false;

    const currentIndexable = indexableTextFilesRef.current;
    const activeIds = new Set(currentIndexable.map((f) => f.id));
    for (const cachedId of Array.from(projectFileTextCacheRef.current.keys())) {
      if (!activeIds.has(cachedId)) {
        projectFileTextCacheRef.current.delete(cachedId);
      }
    }

    const bibFiles = currentIndexable.filter((f) => f.path.toLowerCase().endsWith('.bib'));
    const texFiles = currentIndexable
      .filter((f) => f.path.toLowerCase().endsWith('.tex'))
      .slice(0, 30);
    const ordered = [...bibFiles, ...texFiles];

    const loadMissing = async () => {
      const toFetch = ordered.filter((file) => {
        if (yjsManager?.getFileText(file.id)) return false;
        const cached = projectFileTextCacheRef.current.get(file.id);
        return !(cached && cached.updatedAt === file.updated_at);
      });
      if (toFetch.length === 0) return;

      const CONCURRENCY = 5;
      let cursor = 0;
      const runWorker = async () => {
        while (!cancelled) {
          const idx = cursor;
          cursor += 1;
          if (idx >= toFetch.length) return;
          const file = toFetch[idx];
          if (yjsManager?.getFileText(file.id)) continue;
          try {
            const res = await apiClient.readFile(projectId, file.path);
            if (!cancelled && typeof res.content === 'string') {
              projectFileTextCacheRef.current.set(file.id, {
                updatedAt: file.updated_at,
                content: res.content,
              });
            }
          } catch {
            // Ignore individual read failures; completion degrades gracefully
          }
        }
      };

      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, toFetch.length) }, () => runWorker()),
      );
    };

    void loadMissing();
    return () => {
      cancelled = true;
    };
  }, [projectId, textFileSignature, yjsManager]);

  // Keep latest diagnostics in ref for CM6 linter & sync compiler error gutter markers
  const activeFileDiagnosticsRef = useRef<CompileDiagnostic[]>([]);
  useEffect(() => {
    const view = viewRef.current;
    if (!activeFile) {
      activeFileDiagnosticsRef.current = [];
      if (view) {
        view.dispatch({ effects: setCompileErrorMarkersEffect.of([]) });
      }
      return;
    }
    const filtered = diagnostics.filter(
      (d) =>
        d.file_id === activeFile.id ||
        d.path === activeFile.path ||
        d.path.endsWith(`/${activeFile.path}`),
    );
    activeFileDiagnosticsRef.current = filtered;
    if (view) {
      const errorMarkers = computeCompileErrorLineMarkers(filtered, view.state.doc.lines);
      view.dispatch({ effects: setCompileErrorMarkersEffect.of(errorMarkers) });
    }
  }, [diagnostics, activeFile]);

  // Mount/re-mount CodeMirror 6 when switching active file
  useEffect(() => {
    const container = hostRef.current;
    if (!container || !yjsManager || !activeFile || activeFile.kind !== 'text') {
      viewRef.current?.destroy();
      viewRef.current = null;
      managedDocRef.current = null;
      setActiveFileTrackedChanges([]);
      setEditorLineMetrics({}, 600);
      useOutlineTextStore.getState().setOutlineText(null, '');
      return;
    }

    const managed = yjsManager.getOrOpenFileDoc(activeFile.id);
    managedDocRef.current = managed;
    yjsManager.updateLocalAwareness({ activeFileId: activeFile.id });

    const activeFilePath = activeFile.path;
    const activeFileIsTex = activeFilePath.toLowerCase().endsWith('.tex');
    let metricsRafId: number | null = null;
    let outlineTimerId: ReturnType<typeof setTimeout> | null = null;

    const emitOutlineText = (text: string) => {
      useOutlineTextStore.getState().setOutlineText(activeFile.id, text);
      onActiveTextChangeRef.current?.(text);
    };

    const scheduleOutlineText = (editorView: EditorView) => {
      if (!activeFileIsTex && !onActiveTextChangeRef.current) return;
      if (outlineTimerId !== null) {
        clearTimeout(outlineTimerId);
      }
      outlineTimerId = setTimeout(() => {
        outlineTimerId = null;
        if (viewRef.current !== editorView) return;
        emitOutlineText(editorView.state.doc.toString());
      }, 150);
    };

    const publishLineMetrics = (editorView: EditorView) => {
      const store = useWorkspaceStore.getState();
      if (!store.drawerOpen || store.reviewAlignmentMode !== 'aligned') return;
      if (metricsRafId !== null) return;
      metricsRafId = requestAnimationFrame(() => {
        metricsRafId = null;
        if (viewRef.current !== editorView) return;
        const latestStore = useWorkspaceStore.getState();
        if (!latestStore.drawerOpen || latestStore.reviewAlignmentMode !== 'aligned') return;
        const scrollTop = editorView.scrollDOM.scrollTop;
        const viewportHeight = editorView.scrollDOM.clientHeight || 600;
        const offsets: Record<number, number> = {};
        const doc = editorView.state.doc;

        for (const range of editorView.visibleRanges) {
          let lineNum = doc.lineAt(range.from).number;
          const endLine = doc.lineAt(range.to).number;
          while (lineNum <= endLine) {
            const lineObj = doc.line(lineNum);
            const block = editorView.lineBlockAt(lineObj.from);
            offsets[lineNum] = Math.round(block.top - scrollTop);
            lineNum += 1;
          }
        }
        if (doc.lines >= 1 && offsets[1] === undefined) {
          offsets[1] = Math.round(editorView.lineBlockAt(doc.line(1).from).top - scrollTop);
        }
        if (doc.lines >= 1 && offsets[doc.lines] === undefined) {
          offsets[doc.lines] = Math.round(
            editorView.lineBlockAt(doc.line(doc.lines).from).top - scrollTop,
          );
        }

        setEditorLineMetrics(offsets, viewportHeight);
      });
    };

    const activeFileIdLocal = activeFile.id;
    const activeFileIsBib = activeFilePath.toLowerCase().endsWith('.bib');
    const buildVersionedEntries = (
      ext: '.bib' | '.tex',
      excludeActive: boolean,
    ): VersionedSourceText[] => {
      const result: VersionedSourceText[] = [];
      for (const f of filesRef.current) {
        if (f.deleted_at || !f.path.toLowerCase().endsWith(ext)) continue;
        if (excludeActive && f.id === activeFileIdLocal) continue;
        const liveText = yjsManager.getFileText(f.id);
        if (liveText) {
          result.push({
            id: f.id,
            version: `yjs:${computeFastTextVersion(liveText)}`,
            text: liveText,
          });
          continue;
        }
        const cached = projectFileTextCacheRef.current.get(f.id);
        if (cached && cached.content) {
          result.push({
            id: f.id,
            version: `srv:${cached.updatedAt}:${cached.content.length}`,
            text: cached.content,
          });
        }
      }
      return result;
    };

    const completionSource = createLatexCompletionSource({
      getBibEntries: () => buildVersionedEntries('.bib', activeFileIsBib),
      getTexEntries: () => buildVersionedEntries('.tex', true),
      getProjectFiles: () => filesRef.current,
    });
    completionSourceRef.current = completionSource;

    const activeFileIsMarkdown = activeFile.path.toLowerCase().endsWith('.md');

    const editorKeymap = keymap.of([
      indentWithTab,
      {
        key: 'Mod-s',
        run: () => {
          void triggerLocalCompileFromStore();
          return true;
        },
      },
      {
        key: 'Mod-Shift-j',
        run: (view) => {
          const stateDaemon = useWorkspaceStore.getState().daemon;
          if (stateDaemon.activeBuildId && activeFile) {
            const head = view.state.selection.main.head;
            const line = view.state.doc.lineAt(head);
            void synctexForward(
              stateDaemon.daemonUrl,
              stateDaemon.activeBuildId,
              activeFile.path,
              line.number,
              head - line.from + 1,
              stateDaemon.pairingToken,
              projectId,
            ).then((res) => {
              if (res) setSyncTeXPdfHighlight(res);
            });
          }
          return true;
        },
      },
    ]);

    const runModeAwareUndo = (view: EditorView): boolean => {
      if (view.state.readOnly || !canEditRef.current) return true;
      if (useWorkspaceStore.getState().editingMode === 'suggesting') {
        managed.trackChangesUndoManager.undo();
        return true;
      }
      managed.undoManager.undo();
      return true;
    };

    const runModeAwareRedo = (view: EditorView): boolean => {
      if (view.state.readOnly || !canEditRef.current) return true;
      if (useWorkspaceStore.getState().editingMode === 'suggesting') {
        managed.trackChangesUndoManager.redo();
        return true;
      }
      managed.undoManager.redo();
      return true;
    };

    const undoRedoKeymap = Prec.high(
      keymap.of([
        { key: 'Mod-z', run: runModeAwareUndo, preventDefault: true },
        { key: 'Mod-Shift-z', run: runModeAwareRedo, preventDefault: true },
        { key: 'Mod-y', mac: 'Mod-Shift-z', run: runModeAwareRedo, preventDefault: true },
      ]),
    );

    const historyBeforeInputHandler = Prec.high(
      EditorView.domEventHandlers({
        beforeinput(event, view) {
          if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') {
            return false;
          }
          event.preventDefault();
          if (event.inputType === 'historyUndo') {
            return runModeAwareUndo(view);
          }
          return runModeAwareRedo(view);
        },
      }),
    );

    const state = EditorState.create({
      doc: managed.ytext.toString(),
      extensions: [
        colatexBaseSetup,
        activeFileIsMarkdown ? [] : latexLanguageSupport,
        activeFileIsMarkdown
          ? []
          : createLatexMathPairExtension(
              () =>
                !canEditRef.current || useWorkspaceStore.getState().editingMode === 'suggesting',
            ),
        markdownPreviewCompartment.of(
          activeFileIsMarkdown && markdownPreviewModeRef.current === 'live'
            ? buildMarkdownLivePreviewExtension({ editable: canEditRef.current })
            : [],
        ),
        editorThemeCompartment.of(
          createLatexThemeExtensions(activeTheme, themeConfig.editorFontSize),
        ),
        autocompleteCompartment.of(
          buildAutocompleteExtensions(
            completionSource,
            useWorkspaceStore.getState().autocompleteAcceptKey,
          ),
        ),
        readOnlyCompartment.of([
          EditorState.readOnly.of(!canEditRef.current),
          EditorView.editable.of(canEditRef.current),
        ]),
        undoRedoKeymap,
        historyBeforeInputHandler,
        yCollab(managed.ytext, managed.provider.awareness, {
          undoManager: managed.undoManager,
        }),
        proposalMarkersField,
        compileErrorMarkersField,
        createCompileErrorGutter(() => setDiagnosticsDrawerOpen(true)),
        synctexFlashField,
        trackedChangesField,
        createSuggestingTransactionFilter(() => ({
          enabled: canEditRef.current && useWorkspaceStore.getState().editingMode === 'suggesting',
          managed: managedDocRef.current,
          filePath: activeFilePath,
          author: {
            principalId: yjsManager.principal.id,
            name: yjsManager.principal.display_name,
            color: yjsManager.principal.avatar_color || '#4F46E5',
          },
          onRecorded: (changeId) => {
            if (changeId) {
              setActiveTrackedChangeId(changeId);
            }
          },
        })),
        calmnessCompartment.of(
          buildCalmnessExtensions(
            useWorkspaceStore.getState().calmnessMode,
            handleProposalGutterClick,
          ),
        ),
        createCompileDiagnosticsLinter(() => activeFileDiagnosticsRef.current),
        createActiveTypingShieldExtension(() => handleTypingKeystroke()),
        activeFileIsBib
          ? []
          : createFormattingShortcutsExtension(activeFileIsMarkdown ? 'markdown' : 'latex'),
        editorKeymap,
        EditorView.lineWrapping,
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            scheduleOutlineText(update.view);
          }
          if (update.docChanged || update.viewportChanged || update.geometryChanged) {
            publishLineMetrics(update.view);
          }
          if (update.selectionSet || update.docChanged) {
            const main = update.state.selection.main;
            const line = update.state.doc.lineAt(main.head);
            setCursorPosition(line.number, main.head - line.from + 1);

            if (!main.empty && main.to - main.from >= 2) {
              const startLine = update.state.doc.lineAt(main.from).number;
              const endLine = update.state.doc.lineAt(main.to).number;
              hasSelectionDraftRef.current = true;
              setSelectionDraft({
                from: main.from,
                to: main.to,
                startLine,
                endLine,
                exact: update.state.sliceDoc(main.from, main.to),
              });
            } else if (hasSelectionDraftRef.current) {
              hasSelectionDraftRef.current = false;
              setSelectionDraft(null);
            }
          }
        }),
        EditorView.domEventHandlers({
          scroll: (_event, view) => {
            publishLineMetrics(view);
            return false;
          },
          click: (event) => {
            const target = event.target as HTMLElement | null;
            const tcId = target?.closest('[data-tc-id]')?.getAttribute('data-tc-id');
            if (tcId) {
              setActiveTrackedChangeId(tcId);
              const store = useWorkspaceStore.getState();
              if (
                !store.drawerOpen ||
                (store.activeDrawerTab !== 'comments' && store.activeDrawerTab !== 'proposals')
              ) {
                openDrawerTab('comments');
              }
              return false;
            }
            const threadId = target?.closest('[data-comment-thread]')?.getAttribute('data-comment-thread');
            if (threadId) {
              useWorkspaceStore.getState().openCommentThreadInDrawer(threadId);
            }
            return false;
          },
        }),
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;
    view.dispatch({
      effects: setCompileErrorMarkersEffect.of(
        computeCompileErrorLineMarkers(activeFileDiagnosticsRef.current, view.state.doc.lines),
      ),
    });
    if (activeFileIsTex || onActiveTextChangeRef.current) {
      emitOutlineText(managed.ytext.toString());
    } else {
      useOutlineTextStore.getState().setOutlineText(activeFile.id, '');
    }
    publishLineMetrics(view);

    // Live CRDT Track Changes observer (`Y.Map('trackChanges')` + `Y.Text('content')`)
    const trackMap = getTrackChangesMap(managed.ydoc);
    let tcRafId: number | null = null;
    const syncTrackedChanges = () => {
      if (tcRafId !== null) return;
      tcRafId = requestAnimationFrame(() => {
        tcRafId = null;
        if (viewRef.current !== view) return;
        const resolved = listResolvedTrackedChanges(managed.ydoc, managed.ytext);
        setActiveFileTrackedChanges(resolved);
        view.dispatch({ effects: setTrackedChangesEffect.of(resolved) });
      });
    };
    trackMap.observe(syncTrackedChanges);
    managed.ytext.observe(syncTrackedChanges);

    const initialTracked = listResolvedTrackedChanges(managed.ydoc, managed.ytext);
    setActiveFileTrackedChanges(initialTracked);
    view.dispatch({
      effects: [
        setTrackedChangesEffect.of(initialTracked),
        setActiveTrackedChangeEffect.of(useWorkspaceStore.getState().activeTrackedChangeId),
      ],
    });

    return () => {
      trackMap.unobserve(syncTrackedChanges);
      managed.ytext.unobserve(syncTrackedChanges);
      if (tcRafId !== null) cancelAnimationFrame(tcRafId);
      if (metricsRafId !== null) cancelAnimationFrame(metricsRafId);
      if (outlineTimerId !== null) clearTimeout(outlineTimerId);
      if (flashTimerRef.current !== null) {
        clearTimeout(flashTimerRef.current);
        flashTimerRef.current = null;
      }
      if (recenterRafRef.current !== null) {
        cancelAnimationFrame(recenterRafRef.current);
        recenterRafRef.current = null;
      }
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFile?.id, yjsManager]);

  // Publish line metrics once when aligned review drawer opens
  useEffect(() => {
    const editorView = viewRef.current;
    if (!alignedMetricsNeeded || !editorView) return;
    const rafId = requestAnimationFrame(() => {
      if (viewRef.current !== editorView) return;
      const scrollTop = editorView.scrollDOM.scrollTop;
      const viewportHeight = editorView.scrollDOM.clientHeight || 600;
      const offsets: Record<number, number> = {};
      const doc = editorView.state.doc;
      for (const range of editorView.visibleRanges) {
        let lineNum = doc.lineAt(range.from).number;
        const endLine = doc.lineAt(range.to).number;
        while (lineNum <= endLine) {
          const lineObj = doc.line(lineNum);
          offsets[lineNum] = Math.round(editorView.lineBlockAt(lineObj.from).top - scrollTop);
          lineNum += 1;
        }
      }
      if (doc.lines >= 1 && offsets[1] === undefined) {
        offsets[1] = Math.round(editorView.lineBlockAt(doc.line(1).from).top - scrollTop);
      }
      if (doc.lines >= 1 && offsets[doc.lines] === undefined) {
        offsets[doc.lines] = Math.round(
          editorView.lineBlockAt(doc.line(doc.lines).from).top - scrollTop,
        );
      }
      setEditorLineMetrics(offsets, viewportHeight);
    });
    return () => cancelAnimationFrame(rafId);
  }, [alignedMetricsNeeded, setEditorLineMetrics]);

  // Keep active tracked change highlight in sync with Review Margin clicks
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({ effects: setActiveTrackedChangeEffect.of(activeTrackedChangeId) });
  }, [activeTrackedChangeId]);

  // Reconfigure CodeMirror 6 theme & font size reactively without remounting
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: editorThemeCompartment.reconfigure(
        createLatexThemeExtensions(activeTheme, themeConfig.editorFontSize),
      ),
    });
  }, [activeTheme, themeConfig.editorFontSize]);

  // Reconfigure CodeMirror 6 read-only state reactively when member role changes
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: readOnlyCompartment.reconfigure([
        EditorState.readOnly.of(!canEdit),
        EditorView.editable.of(canEdit),
      ]),
    });
  }, [canEdit]);

  // Reconfigure autocomplete accept-key binding reactively without remounting
  useEffect(() => {
    const view = viewRef.current;
    const source = completionSourceRef.current;
    if (!view || !source) return;
    view.dispatch({
      effects: autocompleteCompartment.reconfigure(
        buildAutocompleteExtensions(source, autocompleteAcceptKey),
      ),
    });
  }, [autocompleteAcceptKey]);

  // Reconfigure Obsidian-style Markdown Live Preview compartment reactively for .md files
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: markdownPreviewCompartment.reconfigure(
        isMarkdownFile && markdownPreviewMode === 'live'
          ? buildMarkdownLivePreviewExtension({ editable: canEdit })
          : [],
      ),
    });
  }, [isMarkdownFile, markdownPreviewMode, canEdit, activeFile?.id]);

  // Reconfigure calmness compartment without remounting CM6
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: calmnessCompartment.reconfigure(
        buildCalmnessExtensions(calmnessMode, handleProposalGutterClick),
      ),
    });
  }, [calmnessMode, handleProposalGutterClick]);

  // Sync proposal gutter markers
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !activeFile) return;
    const markers = computeProposalLineMarkers(proposals, activeFile.id, activeFile.path);
    view.dispatch({ effects: setProposalMarkersEffect.of(markers) });
  }, [proposals, activeFile, calmnessMode]);

  // Sync non-destructive proposal inline diff overlay anchored to live document via
  // live -> merged (when proposal detail is loaded) or Y.RelativePosition on Y.Doc
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !activeFile || !caps.showProposalGutter) return;
    const managed = managedDocRef.current;
    const hunks: ProposalOverlayHunk[] = buildAnchoredOverlayHunks({
      proposal: inspectedProposal,
      detail: inspectedProposalDetailQuery.data,
      activeFileId: activeFile.id,
      activeFilePath: activeFile.path,
      ydoc: managed?.ydoc ?? null,
      liveDocText: view.state.doc.toString(),
    });
    view.dispatch({ effects: setProposalOverlayEffect.of(hunks) });
  }, [inspectedProposal, inspectedProposalDetailQuery.data, activeFile, caps.showProposalGutter]);

  // Sync anchored inline comment highlights
  useEffect(() => {
    const view = viewRef.current;
    const managed = managedDocRef.current;
    if (!view || !activeFile || !caps.showCommentMarks) return;
    const ranges = computeCommentHighlightRanges(
      comments,
      activeFile.id,
      activeFile.path,
      managed?.ydoc ?? null,
      view.state.doc.toString(),
      activeCommentThreadId,
    );
    view.dispatch({ effects: setCommentHighlightsEffect.of(ranges) });
  }, [comments, activeFile, activeCommentThreadId, caps.showCommentMarks]);

  // Handle SyncTeX / Outline / Diagnostic / Presence / Comment jump requests
  useEffect(() => {
    if (!pendingEditorJump) return;

    const jumpNonce = pendingEditorJump.nonce;
    const targetFile = files.find(
      (f) =>
        !f.deleted_at &&
        (f.path === pendingEditorJump.filePath ||
          f.path.endsWith(`/${pendingEditorJump.filePath}`) ||
          pendingEditorJump.filePath.endsWith(`/${f.path}`)),
    );
    if (!targetFile || targetFile.kind !== 'text') {
      clearEditorJump(jumpNonce);
      return;
    }
    if (targetFile.id !== activeFileId || activeProposalTabId !== null) {
      openFile(targetFile.id);
      return;
    }

    const view = viewRef.current;
    const managed = managedDocRef.current;
    if (!view || !managed || managed.fileId !== targetFile.id) return;

    return scheduleHydrationAwareEditorJump({
      line: pendingEditorJump.line,
      column: pendingEditorJump.column,
      getDoc: () => (viewRef.current === view ? view.state.doc : null),
      isStillValid: () =>
        viewRef.current === view &&
        managedDocRef.current?.fileId === targetFile.id &&
        useWorkspaceStore.getState().pendingEditorJump?.nonce === jumpNonce,
      provider: managed.provider,
      ytext: managed.ytext,
      idb: managed.idb,
      onExecute: ({ lineNum, pos }) => {
        view.dispatch({
          selection: { anchor: pos },
          effects: [
            EditorView.scrollIntoView(pos, { y: 'center' }),
            flashSyncTeXLineEffect.of(lineNum),
          ],
        });
        view.focus();

        // Re-center once on the next animation frame after CM6 finishes measuring wrapped line heights
        if (recenterRafRef.current !== null) {
          cancelAnimationFrame(recenterRafRef.current);
          recenterRafRef.current = null;
        }
        recenterRafRef.current = requestAnimationFrame(() => {
          recenterRafRef.current = null;
          if (viewRef.current !== view) return;
          if (view.state.selection.main.head !== pos) return;
          view.dispatch({
            effects: EditorView.scrollIntoView(pos, { y: 'center' }),
          });
        });

        // Clear highlight after 1.5s via ref so clearEditorJump() never cancels it
        if (flashTimerRef.current !== null) {
          clearTimeout(flashTimerRef.current);
        }
        flashTimerRef.current = setTimeout(() => {
          flashTimerRef.current = null;
          if (viewRef.current === view) {
            view.dispatch({ effects: flashSyncTeXLineEffect.of(null) });
          }
        }, 1500);

        clearEditorJump(jumpNonce);
      },
    });
  }, [
    pendingEditorJump,
    activeFileId,
    activeProposalTabId,
    files,
    yjsManager,
    openFile,
    clearEditorJump,
  ]);

  const handleSubmitSelectionComment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectionDraft || !activeFile || !managedDocRef.current || !commentBody.trim()) return;
    const anchor = captureSelectionAnchor(
      managedDocRef.current.ytext,
      selectionDraft.from,
      selectionDraft.to,
    );
    const created = await createComment.mutateAsync({
      file_id: activeFile.id,
      anchor_start_relpos: anchor.anchor_start_relpos,
      anchor_end_relpos: anchor.anchor_end_relpos,
      quote_selector: anchor.quote_selector,
      fallback_start_line: selectionDraft.startLine,
      fallback_end_line: selectionDraft.endLine,
      category: 'comment',
      body_md: commentBody.trim(),
      mentions: Array.from(commentBody.matchAll(/@([a-z0-9._-]+)/gi)).map((m) => m[1]),
    });
    setCommentBody('');
    setCommentComposerOpen(false);
    if (created?.thread_id) {
      useWorkspaceStore.getState().openCommentThreadInDrawer(created.thread_id);
    } else {
      openDrawerTab('comments');
    }
  };

  const handleSubmitSuggestProposal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectionDraft || !activeFile || !suggestTitle.trim() || !suggestRationale.trim()) return;
    await createProposal.mutateAsync({
      title: suggestTitle.trim(),
      rationale: suggestRationale.trim(),
      description_md: '',
      supersedes_proposal_ids: [],
      edits: [
        {
          path: activeFile.path,
          hunks: [
            {
              start_line: selectionDraft.startLine,
              end_line: selectionDraft.endLine,
              expected_text: selectionDraft.exact,
              replacement_text: suggestReplacement,
            },
          ],
        },
      ],
    });
    setSuggestTitle('');
    setSuggestRationale('');
    setSuggestReplacement('');
    setSuggestModalOpen(false);
    openDrawerTab('proposals');
  };

  const openPromoteTrackedChanges = () => {
    if (!activeFile || activeFileTrackedChanges.length === 0) return;
    const count = activeFileTrackedChanges.length;
    setPromoteTcTitle(
      `Promote ${count} tracked change${count === 1 ? '' : 's'} in ${activeFile.path}`,
    );
    setPromoteTcRationale(
      `Promoted ${count} inline editorial suggestion${count === 1 ? '' : 's'} for PDF preview & review.`,
    );
    setPromoteTcError(null);
    setPromoteTcOpen(true);
  };

  const handleSubmitPromoteTrackedChanges = async (e: React.FormEvent) => {
    e.preventDefault();
    const managed = managedDocRef.current;
    if (!managed || !activeFile || !promoteTcTitle.trim() || !promoteTcRationale.trim()) return;
    setPromoteTcError(null);

    const canonicalText = managed.ytext.toString();
    const built = buildProposedTextFromTrackedChanges(
      canonicalText,
      managed.ydoc,
      managed.ytext,
    );
    if (built.count === 0) {
      setPromoteTcOpen(false);
      return;
    }

    try {
      const fileSnapshot = await apiClient.readFile(projectId, activeFile.path);
      const created = await createProposal.mutateAsync({
        title: promoteTcTitle.trim(),
        rationale: promoteTcRationale.trim(),
        description_md: '',
        ...(fileSnapshot.rev_id ? { base_revision_id: fileSnapshot.rev_id } : {}),
        conflict_policy: 'stage_with_conflicts',
        supersedes_proposal_ids: [],
        edits: [
          {
            path: activeFile.path,
            new_content: built.proposedText,
          },
        ],
      });
      removeTrackedChangesByIds(managed.ydoc, built.appliedIds);
      setActiveTrackedChangeId(null);
      setPromoteTcOpen(false);
      setInspectedProposalId(created.id);
      const store = useWorkspaceStore.getState();
      if (!store.drawerOpen || store.activeDrawerTab !== 'proposals') {
        store.openDrawerTab('proposals');
      }
    } catch (err) {
      setPromoteTcError(err instanceof Error ? err.message : 'Failed to promote tracked changes');
    }
  };

  const handleForwardSync = async () => {
    const stateDaemon = useWorkspaceStore.getState().daemon;
    if (!stateDaemon.activeBuildId || !activeFile || !viewRef.current) return;
    const head = viewRef.current.state.selection.main.head;
    const line = viewRef.current.state.doc.lineAt(head);
    const res = await synctexForward(
      stateDaemon.daemonUrl,
      stateDaemon.activeBuildId,
      activeFile.path,
      line.number,
      head - line.from + 1,
      stateDaemon.pairingToken,
      projectId,
    );
    if (res) {
      setSyncTeXPdfHighlight(res);
    }
  };

  return (
    <div className="flex flex-col h-full min-w-0 bg-white">
      {/* File Tab Bar */}
      <div className="flex items-center justify-between border-b border-gray-200 bg-[#FBFBFC] px-2 h-9 shrink-0">
        <div className="flex items-center gap-1 overflow-x-auto no-scrollbar">
          {openFileIds.map((fid) => {
            const f = fileMap.get(fid);
            if (!f) return null;
            const isActive = !activeProposalTab && fid === activeFileId;
            return (
              <div
                key={fid}
                onClick={() => openFile(fid)}
                className={`group flex items-center gap-1.5 px-2.5 py-1 rounded-t-md text-xs cursor-pointer transition-colors border-b-2 shrink-0 ${
                  isActive
                    ? 'bg-white text-gray-900 font-medium border-indigo-600'
                    : 'text-gray-500 hover:text-gray-800 border-transparent hover:bg-gray-100/70'
                }`}
              >
                <FileText className="w-3.5 h-3.5 text-gray-400 shrink-0" />
                <span className="truncate max-w-[160px]">{f.path}</span>
                {openFileIds.length > 1 && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeFileTab(fid);
                    }}
                    className="opacity-0 group-hover:opacity-100 p-0.5 rounded hover:bg-gray-200 text-gray-500"
                    aria-label={`Close ${f.path}`}
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>
            );
          })}

          {/* Virtual Read-Only Proposal Preview Tabs */}
          {openProposalTabs.map((ptab) => {
            const isActive = activeProposalTab?.id === ptab.id;
            const pillCls =
              ptab.changeKind === 'added'
                ? 'bg-emerald-100 text-emerald-800'
                : ptab.changeKind === 'deleted'
                  ? 'bg-red-100 text-red-700'
                  : 'bg-indigo-100 text-indigo-800';
            return (
              <div
                key={ptab.id}
                onClick={() => openProposalFileTab(ptab)}
                title={`Proposed preview: ${ptab.filePath} (${ptab.proposalTitle})`}
                className={`group flex items-center gap-1.5 px-2.5 py-1 rounded-t-md text-xs cursor-pointer transition-colors border-b-2 shrink-0 ${
                  isActive
                    ? 'bg-white text-gray-900 font-medium border-emerald-600'
                    : 'text-gray-600 hover:text-gray-900 border-transparent hover:bg-gray-100/70'
                }`}
              >
                <span className={`px-1 py-0.2 rounded text-[9px] font-bold tracking-wide ${pillCls}`}>
                  PROPOSED
                </span>
                <span className="truncate max-w-[160px] font-mono text-[11.5px]">
                  {ptab.filePath}
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeProposalFileTab(ptab.id);
                  }}
                  className="p-0.5 rounded hover:bg-gray-200 text-gray-500"
                  aria-label={`Close proposed ${ptab.filePath}`}
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}
        </div>

        <div className="flex items-center gap-1.5 pl-2 shrink-0">
          {/* Obsidian-style Live | Source Toggle Pill for Markdown (.md) files */}
          {isMarkdownFile && !activeProposalTab && (
            <div
              style={{
                backgroundColor: 'var(--cx-surface-subtle)',
                borderColor: 'var(--cx-border-strong)',
              }}
              className="inline-flex items-center rounded-md border p-0.5 text-[11px] shrink-0"
              role="group"
              aria-label="Markdown view mode"
            >
              <button
                type="button"
                aria-pressed={markdownPreviewMode === 'live'}
                onClick={() => setMarkdownPreviewMode('live')}
                className={`px-2 py-0.5 rounded font-medium whitespace-nowrap shrink-0 transition-colors ${
                  markdownPreviewMode === 'live'
                    ? 'bg-white text-gray-900 shadow-2xs'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
                title="Live Preview: renders formatted Markdown and reveals syntax on the active line"
              >
                Live
              </button>
              <button
                type="button"
                aria-pressed={markdownPreviewMode === 'source'}
                onClick={() => setMarkdownPreviewMode('source')}
                className={`px-2 py-0.5 rounded font-medium whitespace-nowrap shrink-0 transition-colors ${
                  markdownPreviewMode === 'source'
                    ? 'bg-white text-gray-900 shadow-2xs'
                    : 'text-gray-500 hover:text-gray-800'
                }`}
                title="Source: raw Markdown source view"
              >
                Source
              </button>
            </div>
          )}

          {/* Calm Read-Only / Reviewer Role Badge when user cannot edit */}
          {activeFile?.kind === 'text' && !activeProposalTab && !canEdit && (
            <span
              style={{
                backgroundColor: 'var(--cx-surface-subtle)',
                borderColor: 'var(--cx-border-strong)',
                color: 'var(--cx-text-muted)',
              }}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] font-medium whitespace-nowrap shrink-0"
              title={
                role === 'commenter'
                  ? 'Reviewer access — select text to add inline comments or post in Discussions'
                  : 'View-only access — manuscript is read-only'
              }
            >
              <Eye className="w-3 h-3 shrink-0" />
              {role === 'commenter' ? 'Reviewer' : 'View only'}
            </span>
          )}

          {/* Editing | Suggesting (Track Changes) Mode Switcher (editors & owners only) */}
          {activeFile?.kind === 'text' && !activeProposalTab && canEdit && (
            <div className="inline-flex items-center gap-1.5 shrink-0">
              <div
                style={{
                  backgroundColor: 'var(--cx-surface-subtle)',
                  borderColor: 'var(--cx-border-strong)',
                }}
                className="inline-flex items-center rounded-md border p-0.5 text-[11px] shrink-0"
                role="group"
                aria-label="Editor mode"
              >
                <button
                  type="button"
                  onClick={() => setEditingMode('editing')}
                  aria-label="Editing"
                  className={`group inline-flex items-center px-2 py-0.5 rounded font-medium whitespace-nowrap shrink-0 transition-colors ${
                    editingMode === 'editing'
                      ? 'bg-white text-gray-900 shadow-2xs'
                      : 'text-gray-500 hover:text-gray-800'
                  }`}
                  title="Direct collaborative editing"
                >
                  <Pencil className="w-3 h-3 shrink-0" />
                  <span className="cx-expand-label">
                    <span className="cx-expand-label-inner">Editing</span>
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setEditingMode('suggesting')}
                  aria-label="Suggesting"
                  className={`group inline-flex items-center px-2 py-0.5 rounded font-medium whitespace-nowrap shrink-0 transition-colors ${
                    editingMode === 'suggesting'
                      ? 'bg-emerald-600 text-white shadow-2xs'
                      : 'text-gray-500 hover:text-emerald-700'
                  }`}
                  title="Track Changes (Suggesting Mode): records live CRDT suggestions without modifying canonical LaTeX"
                >
                  <FileDiff className="w-3 h-3 shrink-0" />
                  <span className="cx-expand-label">
                    <span className="cx-expand-label-inner">Suggesting</span>
                  </span>
                </button>
              </div>

              {activeFileTrackedChanges.length > 0 && (
                <div className="inline-flex items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10.5px] whitespace-nowrap shrink-0">
                  <button
                    type="button"
                    onClick={() => openDrawerTab('comments')}
                    className="font-semibold text-emerald-800 hover:underline px-0.5 whitespace-nowrap shrink-0"
                    title="Review tracked changes in margin"
                  >
                    {activeFileTrackedChanges.length}
                    <span className="hidden xl:inline">
                      {' '}
                      change{activeFileTrackedChanges.length === 1 ? '' : 's'}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={openPromoteTrackedChanges}
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-indigo-600 text-white hover:bg-indigo-700 font-medium whitespace-nowrap shrink-0"
                    title="Promote tracked changes to a reviewable Proposal (for PDF Preview & Visual Diff)"
                  >
                    <GitPullRequest className="w-2.5 h-2.5 shrink-0" />
                    <span>→ Proposal</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const managed = managedDocRef.current;
                      if (managed) {
                        acceptAllTrackedChanges(managed.ydoc, managed.ytext);
                        setActiveTrackedChangeId(null);
                      }
                    }}
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-emerald-600 text-white hover:bg-emerald-700 font-medium whitespace-nowrap shrink-0"
                    title="Accept all tracked changes in this file"
                  >
                    <Check className="w-2.5 h-2.5 shrink-0" />
                    <span className="hidden lg:inline">Accept All</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const managed = managedDocRef.current;
                      if (managed) {
                        rejectAllTrackedChanges(managed.ydoc);
                        setActiveTrackedChangeId(null);
                      }
                    }}
                    className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded border border-red-200 bg-white text-red-700 hover:bg-red-50 font-medium whitespace-nowrap shrink-0"
                    title="Reject all tracked changes in this file"
                  >
                    <X className="w-2.5 h-2.5 shrink-0" />
                    <span className="hidden lg:inline">Reject All</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {shieldActive && (
            <span
              className="hidden sm:inline-flex items-center gap-1 text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full whitespace-nowrap shrink-0"
              title="15-second Active Typing Shield suppresses toasts and layout shifts while you type"
            >
              <ShieldCheck className="w-3 h-3 shrink-0" />
              Typing Shield
            </span>
          )}
          {hasActiveBuild && activeFile && (
            <button
              type="button"
              onClick={() => void handleForwardSync()}
              className="inline-flex items-center justify-center p-1.5 rounded text-gray-600 hover:text-indigo-700 hover:bg-indigo-50 transition-colors shrink-0"
              title="SyncTeX: Jump to PDF (Cmd/Ctrl+J)"
              aria-label="SyncTeX: Jump to PDF"
            >
              <Crosshair className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Promote Track Changes → Proposal Composer */}
      {promoteTcOpen && activeFile && activeFileTrackedChanges.length > 0 && (
        <form
          onSubmit={(e) => void handleSubmitPromoteTrackedChanges(e)}
          style={{
            backgroundColor: 'var(--cx-surface-subtle)',
            borderColor: 'var(--cx-border-strong)',
            color: 'var(--cx-text)',
          }}
          className="p-3 border-b border-l-2 border-l-indigo-500 space-y-2 shrink-0"
        >
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold flex items-center gap-1.5">
              <GitPullRequest className="w-3.5 h-3.5 text-indigo-600" />
              Promote {activeFileTrackedChanges.length} tracked change
              {activeFileTrackedChanges.length === 1 ? '' : 's'} in{' '}
              <code className="font-mono">{activeFile.path}</code> → Proposal
            </span>
            <button
              type="button"
              onClick={() => setPromoteTcOpen(false)}
              className="text-gray-500 hover:text-gray-900"
              aria-label="Close promote tracked changes form"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <input
              value={promoteTcTitle}
              onChange={(e) => setPromoteTcTitle(e.target.value)}
              placeholder="Proposal title"
              required
              style={{
                backgroundColor: 'var(--cx-surface)',
                borderColor: 'var(--cx-border-strong)',
                color: 'var(--cx-text)',
              }}
              className="rounded-md border px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500/60"
            />
            <input
              value={promoteTcRationale}
              onChange={(e) => setPromoteTcRationale(e.target.value)}
              placeholder="Rationale (required)"
              required
              style={{
                backgroundColor: 'var(--cx-surface)',
                borderColor: 'var(--cx-border-strong)',
                color: 'var(--cx-text)',
              }}
              className="rounded-md border px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500/60"
            />
          </div>
          {promoteTcError && (
            <div className="rounded-md bg-red-50 border border-red-200 px-2.5 py-1.5 text-[11px] text-red-700">
              {promoteTcError}
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setPromoteTcOpen(false)}
              className="px-2.5 py-1 text-xs text-gray-600 hover:text-gray-900"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={
                !promoteTcTitle.trim() || !promoteTcRationale.trim() || createProposal.isPending
              }
              className="inline-flex items-center gap-1 px-3 py-1 rounded-md bg-indigo-600 text-white text-xs font-medium hover:bg-indigo-700 disabled:opacity-50"
            >
              <GitPullRequest className="w-3 h-3" />
              {createProposal.isPending ? 'Promoting...' : 'Promote to Proposal'}
            </button>
          </div>
        </form>
      )}

      {/* Non-destructive Proposal Inline Preview Banner */}
      {inspectedProposal && caps.showProposalGutter && (() => {
        const showFileChips =
          inspectedFileChanges.length > 1 ||
          inspectedFileChanges.some(
            (fc) =>
              fc.kind === 'asset' ||
              fc.changeKind !== 'modified' ||
              fc.path !== activeFile?.path,
          );
        return (
          <div
            style={{
              backgroundColor: 'color-mix(in srgb, var(--cx-accent) 8%, var(--cx-surface))',
              borderBottomColor: 'var(--cx-border)',
              borderLeftColor: 'var(--cx-accent)',
              color: 'var(--cx-text)',
            }}
            className="border-b border-l-2 px-3 py-1.5 shrink-0"
          >
            <div className="flex items-center justify-between gap-2 min-w-0">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <span
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-semibold uppercase tracking-wide shrink-0 whitespace-nowrap"
                  style={{
                    backgroundColor: 'color-mix(in srgb, var(--cx-accent) 16%, transparent)',
                    color: 'var(--cx-accent)',
                  }}
                  title="Non-destructive inline preview — live text is untouched"
                >
                  <Eye className="w-3 h-3 shrink-0" />
                  Preview
                </span>
                <span
                  className="text-xs font-medium truncate min-w-0"
                  style={{ color: 'var(--cx-text)' }}
                  title={inspectedProposal.title}
                >
                  {inspectedProposal.title}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setInspectedProposalId(null)}
                aria-label="Exit proposal preview"
                style={{
                  backgroundColor: 'var(--cx-surface)',
                  borderColor: 'var(--cx-border-strong)',
                  color: 'var(--cx-text-secondary)',
                }}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-medium whitespace-nowrap shrink-0 transition-colors hover:opacity-90"
              >
                <X className="w-3 h-3 shrink-0" />
                Exit
              </button>
            </div>
            {showFileChips && (
              <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[10.5px] font-mono">
                {inspectedFileChanges.map((fc) => {
                  const existing = files.find((f) => !f.deleted_at && f.path === fc.path);
                  const isActivePath = activeFile?.path === fc.path;
                  const chipStyle =
                    fc.changeKind === 'added'
                      ? 'bg-emerald-50 text-emerald-800 border-emerald-200 hover:bg-emerald-100'
                      : fc.changeKind === 'deleted'
                        ? 'bg-red-50 text-red-700 border-red-200 hover:bg-red-100'
                        : isActivePath
                          ? 'bg-indigo-600 text-white border-indigo-600'
                          : 'border-gray-200 hover:border-indigo-300';
                  const chipInlineStyle =
                    fc.changeKind === 'modified' && !isActivePath
                      ? {
                          backgroundColor: 'var(--cx-surface)',
                          borderColor: 'var(--cx-border-strong)',
                          color: 'var(--cx-text)',
                        }
                      : undefined;
                  const label =
                    fc.kind === 'asset'
                      ? fc.changeKind === 'added'
                        ? `+ New fig: ${fc.path}`
                        : fc.changeKind === 'deleted'
                          ? `- Deleted fig: ${fc.path}`
                          : `~ Updated fig: ${fc.path}`
                      : fc.changeKind === 'added'
                        ? `+ New file: ${fc.path}`
                        : fc.changeKind === 'deleted'
                          ? `- Deleted: ${fc.path}`
                          : fc.path;
                  return (
                    <button
                      key={fc.path}
                      type="button"
                      onClick={() => {
                        if (fc.kind === 'asset' || fc.changeKind === 'added' || !existing) {
                          openProposalFileTab({
                            id: `prop:${inspectedProposal.id}:${fc.path}`,
                            proposalId: inspectedProposal.id,
                            proposalTitle: inspectedProposal.title,
                            filePath: fc.path,
                            kind: fc.kind,
                            changeKind: fc.changeKind,
                            asset: fc.asset,
                          });
                        } else {
                          openFile(existing.id);
                        }
                      }}
                      title={
                        fc.kind === 'asset' || fc.changeKind === 'added' || !existing
                          ? `Open full read-only preview tab for ${fc.path}`
                          : `Switch to ${fc.path}`
                      }
                      style={chipInlineStyle}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border transition-colors ${chipStyle}`}
                    >
                      <span>{label}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        );
      })()}

      {/* Selection Floating Action Bar (hidden for read-only viewers) */}
      {selectionDraft && canComment && !commentComposerOpen && !suggestModalOpen && (
        <div
          style={{
            backgroundColor: 'var(--cx-surface-subtle)',
            borderColor: 'var(--cx-border-strong)',
            color: 'var(--cx-text)',
          }}
          className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-l-2 border-l-amber-500 text-xs shrink-0"
        >
          <div className="flex items-center gap-1.5 min-w-0 max-w-[58%]">
            <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-300 text-[10px] font-semibold shrink-0">
              Ln {selectionDraft.startLine}
              {selectionDraft.endLine !== selectionDraft.startLine ? `–${selectionDraft.endLine}` : ''}
            </span>
            <code
              style={{
                backgroundColor: 'var(--cx-surface)',
                borderColor: 'var(--cx-border-strong)',
                color: 'var(--cx-text)',
              }}
              className="px-1.5 py-0.5 rounded border font-mono text-[11px] truncate"
            >
              {selectionDraft.exact.slice(0, 64)}
            </code>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setCommentComposerOpen(true)}
              style={{
                backgroundColor: 'var(--cx-surface)',
                borderColor: 'var(--cx-border-strong)',
                color: 'var(--cx-text)',
              }}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border hover:border-amber-500 font-medium transition-colors"
            >
              <MessageSquarePlus className="w-3.5 h-3.5 text-amber-500" />
              Comment on selection
            </button>
            {canEdit && (
              <button
                type="button"
                onClick={() => {
                  setSuggestReplacement(selectionDraft.exact);
                  setSuggestModalOpen(true);
                }}
                style={{
                  backgroundColor: 'var(--cx-surface)',
                  borderColor: 'var(--cx-border-strong)',
                  color: 'var(--cx-text)',
                }}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border hover:border-indigo-500 font-medium transition-colors"
              >
                <GitPullRequest className="w-3.5 h-3.5 text-indigo-600" />
                Suggest Edit
              </button>
            )}
          </div>
        </div>
      )}

      {/* Inline Comment Composer Drawer */}
      {commentComposerOpen && selectionDraft && (
        <form
          onSubmit={(e) => void handleSubmitSelectionComment(e)}
          style={{
            backgroundColor: 'var(--cx-surface-subtle)',
            borderColor: 'var(--cx-border-strong)',
            color: 'var(--cx-text)',
          }}
          className="p-3 border-b border-l-2 border-l-amber-500 space-y-2 shrink-0"
        >
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium flex items-center gap-1.5">
              <span className="inline-block w-2 h-2 rounded-full bg-amber-500" />
              New anchored comment on Ln {selectionDraft.startLine}–{selectionDraft.endLine}
            </span>
            <button
              type="button"
              onClick={() => setCommentComposerOpen(false)}
              className="text-gray-500 hover:text-gray-900"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <MentionTextarea
            value={commentBody}
            onChange={setCommentBody}
            principalsById={effectivePrincipalsById}
            popupPlacement="bottom"
            placeholder="Write a comment (use @handle to mention a co-author or agent)..."
            rows={1}
            autoGrowMaxRows={3}
            style={{
              backgroundColor: 'var(--cx-surface)',
              borderColor: 'var(--cx-border-strong)',
              color: 'var(--cx-text)',
            }}
            className="block w-full rounded-md border px-2.5 py-1.5 text-xs leading-4 focus:outline-none focus:ring-2 focus:ring-amber-500/60 resize-none"
            autoFocus
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setCommentComposerOpen(false)}
              className="px-2.5 py-1 text-xs text-gray-600 hover:text-gray-900"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!commentBody.trim() || createComment.isPending}
              className="px-3 py-1 text-xs font-medium rounded-md bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50"
            >
              {createComment.isPending ? 'Posting...' : 'Anchor Comment'}
            </button>
          </div>
        </form>
      )}

      {/* Quick Suggest Edit (Human Proposal) Composer */}
      {suggestModalOpen && selectionDraft && (
        <form
          onSubmit={(e) => void handleSubmitSuggestProposal(e)}
          className="p-3 bg-indigo-50/60 border-b border-indigo-200 space-y-2 shrink-0"
        >
          <div className="flex items-center justify-between text-xs text-indigo-900">
            <span className="font-medium">
              Suggest isolated edit on Ln {selectionDraft.startLine}–{selectionDraft.endLine}
            </span>
            <button
              type="button"
              onClick={() => setSuggestModalOpen(false)}
              className="text-indigo-700 hover:text-indigo-900"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <input
              value={suggestTitle}
              onChange={(e) => setSuggestTitle(e.target.value)}
              placeholder="Proposal title"
              className="rounded-md border border-indigo-200 bg-white px-2.5 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-400"
              required
            />
            <input
              value={suggestRationale}
              onChange={(e) => setSuggestRationale(e.target.value)}
              placeholder="Mandatory rationale (why this improves the paper)"
              className="rounded-md border border-indigo-200 bg-white px-2.5 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-400"
              required
            />
          </div>
          <textarea
            value={suggestReplacement}
            onChange={(e) => setSuggestReplacement(e.target.value)}
            rows={3}
            className="w-full font-mono rounded-md border border-indigo-200 bg-white px-2.5 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-400"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setSuggestModalOpen(false)}
              className="px-2.5 py-1 text-xs text-gray-600 hover:text-gray-900"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!suggestTitle.trim() || !suggestRationale.trim() || createProposal.isPending}
              className="px-3 py-1 text-xs font-medium rounded-md bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              {createProposal.isPending ? 'Creating...' : 'Create Proposal'}
            </button>
          </div>
        </form>
      )}

      {/* Virtual Proposal File Preview (full-height read-only text or proposed figure) */}
      {activeProposalTab && (
        <ProposalFilePreview
          key={activeProposalTab.id}
          projectId={projectId}
          currentUserRole={currentUserRole}
          tab={activeProposalTab}
          proposal={proposals.find((p) => p.id === activeProposalTab.proposalId) ?? null}
        />
      )}

      {/* CodeMirror 6 Mount Area (kept mounted via `hidden` while viewing a virtual proposal tab) or Binary Asset Previewer */}
      {activeFile && activeFile.kind === 'binary' ? (
        <div className={activeProposalTab ? 'hidden' : 'flex-1 flex flex-col min-h-0'}>
          <Suspense
            fallback={
              <div className="flex-1 flex items-center justify-center text-xs text-gray-500">
                Loading asset preview...
              </div>
            }
          >
            <BinaryAssetViewer projectId={projectId} file={activeFile} />
          </Suspense>
        </div>
      ) : activeFile ? (
        <div
          ref={hostRef}
          className={activeProposalTab ? 'hidden' : 'flex-1 min-h-0 overflow-hidden'}
        />
      ) : !activeProposalTab ? (
        <div className="flex-1 flex flex-col items-center justify-center p-8 text-center text-gray-500">
          <p className="text-sm font-medium text-gray-700">Select a `.tex` or `.bib` file to begin writing</p>
        </div>
      ) : null}
    </div>
  );
});
