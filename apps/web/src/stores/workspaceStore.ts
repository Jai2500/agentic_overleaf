import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import {
  DEFAULT_CALMNESS_MODE,
  DEFAULT_DAEMON_URL,
  type CalmnessMode,
  type CompileDiagnostic,
  type SyncTeXForwardResult,
} from '@colatex/shared';
import type { DigestItem } from './calmness';
import {
  DEFAULT_THEME_CONFIG,
  clampEditorFontSize,
  type ThemeConfig,
  type ThemeDefinition,
  type ThemePreferenceId,
} from './themes';

export type ActivityTab = 'proposals' | 'comments' | 'discussions' | 'history' | 'agents';
export type PdfViewMode = 'live' | 'proposal_preview' | 'visual_diff';
export type DaemonStatus = 'disconnected' | 'connected' | 'compiling' | 'pna_blocked';
export type AutocompleteAcceptKey = 'tab_and_enter' | 'tab' | 'enter';
export type WorkspaceViewMode = 'split' | 'editor_only' | 'pdf_only';

export const LEFT_PANE_MIN = 180;
export const LEFT_PANE_MAX = 420;
export const LEFT_PANE_DEFAULT = 240;

export const PDF_SPLIT_MIN = 22;
export const PDF_SPLIT_MAX = 78;
export const PDF_SPLIT_DEFAULT = 44;

export const RIGHT_DRAWER_MIN = 280;
export const RIGHT_DRAWER_MAX = 640;
export const RIGHT_DRAWER_DEFAULT = 360;

export const TERMINAL_HEIGHT_MIN = 160;
export const TERMINAL_HEIGHT_MAX = 560;
export const TERMINAL_HEIGHT_DEFAULT = 260;

export const TERMINAL_FONT_MIN = 9;
export const TERMINAL_FONT_MAX = 24;
export const TERMINAL_FONT_DEFAULT = 13;

export function clampLeftPaneWidth(px: number): number {
  if (!Number.isFinite(px)) return LEFT_PANE_DEFAULT;
  return Math.round(Math.max(LEFT_PANE_MIN, Math.min(LEFT_PANE_MAX, px)));
}

export function clampPdfSplitPercent(pct: number): number {
  if (!Number.isFinite(pct)) return PDF_SPLIT_DEFAULT;
  return Math.round(Math.max(PDF_SPLIT_MIN, Math.min(PDF_SPLIT_MAX, pct)) * 10) / 10;
}

export function clampRightDrawerWidth(px: number): number {
  if (!Number.isFinite(px)) return RIGHT_DRAWER_DEFAULT;
  return Math.round(Math.max(RIGHT_DRAWER_MIN, Math.min(RIGHT_DRAWER_MAX, px)));
}

export function clampTerminalDrawerHeight(px: number): number {
  if (!Number.isFinite(px)) return TERMINAL_HEIGHT_DEFAULT;
  return Math.round(Math.max(TERMINAL_HEIGHT_MIN, Math.min(TERMINAL_HEIGHT_MAX, px)));
}

export function clampTerminalFontSize(px: number): number {
  if (!Number.isFinite(px)) return TERMINAL_FONT_DEFAULT;
  return Math.round(Math.max(TERMINAL_FONT_MIN, Math.min(TERMINAL_FONT_MAX, px)));
}

export interface SyncTeXEditorTarget {
  filePath: string;
  line: number;
  column: number;
  nonce: number;
}

export interface LocalDaemonState {
  daemonUrl: string;
  pairingToken: string;
  status: DaemonStatus;
  engineName: string;
  activeBuildId: string | null;
  lastCompileStatus: 'idle' | 'compiling' | 'success' | 'warnings' | 'failed';
  lastCompileMs: number | null;
  pageCount: number | null;
  pageBudgetLimit: number | null;
  stageLabel: string | null;
  diagnostics: CompileDiagnostic[];
  autoCompile: boolean;
  localOnlyBuild: boolean;
  pdfViewMode: PdfViewMode;
  previewingProposalId: string | null;
  proposalPreviewBuildId: string | null;
  proposalPreviewPageDelta: number | null;
  terminalEnabled: boolean;
  terminalCwd: string | null;
  lastError: string | null;
}

export interface WorkspaceStoreState {
  // Active project & files
  activeProjectId: string | null;
  activeFileId: string | null;
  openFileIds: string[];

  // Layout panes
  viewMode: WorkspaceViewMode;
  leftPaneOpen: boolean;
  leftPaneWidth: number;
  pdfPaneOpen: boolean;
  pdfSplitPercent: number;
  rightDrawerWidth: number;
  drawerOpen: boolean;
  activeDrawerTab: ActivityTab;
  diagnosticsDrawerOpen: boolean;
  terminalDrawerOpen: boolean;
  terminalDrawerHeight: number;
  terminalFontSize: number;

  // Calmness Mode + 15s Active Typing Shield + Digest queue
  calmnessMode: CalmnessMode;
  lastKeystrokeAt: number | null;
  digestItems: DigestItem[];
  digestPopoverOpen: boolean;

  // Zero-Agent Parity preference
  collapseAgentChatter: boolean;

  // Inspection & modal states
  inspectedProposalId: string | null;
  clashResolverProposalId: string | null;
  activeCommentThreadId: string | null;
  connectAgentModalOpen: boolean;
  provenanceModalOpen: boolean;

  // Editor cursor / navigation telemetry
  cursorLine: number;
  cursorCol: number;
  pendingEditorJump: SyncTeXEditorTarget | null;
  synctexPdfHighlight: SyncTeXForwardResult | null;

  // Local Daemon state
  daemon: LocalDaemonState;

  // Configurable Frontend Theme state
  theme: ThemeConfig;

  // Editor preferences
  autocompleteAcceptKey: AutocompleteAcceptKey;

  // Actions
  setActiveProjectId: (projectId: string | null) => void;
  openFile: (fileId: string) => void;
  closeFileTab: (fileId: string) => void;
  setViewMode: (mode: WorkspaceViewMode) => void;
  setLeftPaneOpen: (open: boolean) => void;
  setLeftPaneWidth: (width: number) => void;
  setPdfPaneOpen: (open: boolean) => void;
  setPdfSplitPercent: (percent: number) => void;
  setRightDrawerWidth: (width: number) => void;
  resetPaneSizes: () => void;
  openDrawerTab: (tab: ActivityTab) => void;
  closeDrawer: () => void;
  setDiagnosticsDrawerOpen: (open: boolean) => void;
  setTerminalDrawerOpen: (open: boolean) => void;
  setTerminalDrawerHeight: (height: number) => void;
  setTerminalFontSize: (size: number) => void;
  resetTerminalFontSize: () => void;

  setCalmnessMode: (mode: CalmnessMode) => void;
  recordKeystroke: (timestamp?: number) => void;
  enqueueDigestItem: (item: DigestItem) => void;
  setDigestPopoverOpen: (open: boolean) => void;
  clearDigest: () => void;

  setCollapseAgentChatter: (collapse: boolean) => void;
  setInspectedProposalId: (proposalId: string | null) => void;
  setClashResolverProposalId: (proposalId: string | null) => void;
  setActiveCommentThreadId: (threadId: string | null) => void;
  setConnectAgentModalOpen: (open: boolean) => void;
  setProvenanceModalOpen: (open: boolean) => void;

  setCursorPosition: (line: number, col: number) => void;
  jumpToEditorLine: (filePath: string, line: number, column?: number) => void;
  clearEditorJump: () => void;
  setSyncTeXPdfHighlight: (result: SyncTeXForwardResult | null) => void;

  updateDaemon: (patch: Partial<LocalDaemonState>) => void;
  setPdfViewMode: (mode: PdfViewMode) => void;
  setProposalPreview: (
    proposalId: string | null,
    pageDelta?: number | null,
    buildId?: string | null,
    mode?: 'proposal_preview' | 'visual_diff',
  ) => void;

  setThemePreset: (preset: ThemePreferenceId) => void;
  setCustomAccent: (accent: string | null) => void;
  setEditorFontSize: (size: number) => void;
  setInvertPdfInDark: (invert: boolean) => void;
  setCustomTheme: (theme: ThemeDefinition) => void;
  resetTheme: () => void;
  setAutocompleteAcceptKey: (key: AutocompleteAcceptKey) => void;
}

const initialDaemonState: LocalDaemonState = {
  daemonUrl: DEFAULT_DAEMON_URL,
  pairingToken: '',
  status: 'disconnected',
  engineName: 'latexmk',
  activeBuildId: null,
  lastCompileStatus: 'idle',
  lastCompileMs: null,
  pageCount: null,
  pageBudgetLimit: null,
  stageLabel: null,
  diagnostics: [],
  autoCompile: false,
  localOnlyBuild: false,
  pdfViewMode: 'live',
  previewingProposalId: null,
  proposalPreviewBuildId: null,
  proposalPreviewPageDelta: null,
  terminalEnabled: false,
  terminalCwd: null,
  lastError: null,
};

const dynamicBrowserStorage: StateStorage = {
  getItem: (name) =>
    typeof globalThis.localStorage !== 'undefined' ? globalThis.localStorage.getItem(name) : null,
  setItem: (name, value) => {
    if (typeof globalThis.localStorage !== 'undefined') {
      globalThis.localStorage.setItem(name, value);
    }
  },
  removeItem: (name) => {
    if (typeof globalThis.localStorage !== 'undefined') {
      globalThis.localStorage.removeItem(name);
    }
  },
};

export const useWorkspaceStore = create<WorkspaceStoreState>()(
  persist(
    (set) => ({
      activeProjectId: null,
      activeFileId: null,
      openFileIds: [],

      viewMode: 'split',
      leftPaneOpen: true,
      leftPaneWidth: LEFT_PANE_DEFAULT,
      pdfPaneOpen: true,
      pdfSplitPercent: PDF_SPLIT_DEFAULT,
      rightDrawerWidth: RIGHT_DRAWER_DEFAULT,
      drawerOpen: false,
      activeDrawerTab: 'proposals',
      diagnosticsDrawerOpen: false,
      terminalDrawerOpen: false,
      terminalDrawerHeight: TERMINAL_HEIGHT_DEFAULT,
      terminalFontSize: TERMINAL_FONT_DEFAULT,

      calmnessMode: DEFAULT_CALMNESS_MODE,
      lastKeystrokeAt: null,
      digestItems: [],
      digestPopoverOpen: false,

      collapseAgentChatter: false,

      inspectedProposalId: null,
      clashResolverProposalId: null,
      activeCommentThreadId: null,
      connectAgentModalOpen: false,
      provenanceModalOpen: false,

      cursorLine: 1,
      cursorCol: 1,
      pendingEditorJump: null,
      synctexPdfHighlight: null,

      daemon: initialDaemonState,
      theme: DEFAULT_THEME_CONFIG,
      autocompleteAcceptKey: 'tab_and_enter',

      setActiveProjectId: (projectId) =>
        set({
          activeProjectId: projectId,
          activeFileId: null,
          openFileIds: [],
          inspectedProposalId: null,
          clashResolverProposalId: null,
          activeCommentThreadId: null,
          digestItems: [],
        }),

      openFile: (fileId) =>
        set((state) => ({
          activeFileId: fileId,
          openFileIds: state.openFileIds.includes(fileId)
            ? state.openFileIds
            : [...state.openFileIds, fileId],
        })),

      closeFileTab: (fileId) =>
        set((state) => {
          const nextTabs = state.openFileIds.filter((id) => id !== fileId);
          const nextActive =
            state.activeFileId === fileId ? (nextTabs[nextTabs.length - 1] ?? null) : state.activeFileId;
          return {
            openFileIds: nextTabs,
            activeFileId: nextActive,
          };
        }),

      setViewMode: (mode) =>
        set({
          viewMode: mode,
          pdfPaneOpen: mode !== 'editor_only',
        }),

      setLeftPaneOpen: (open) => set({ leftPaneOpen: open }),
      setLeftPaneWidth: (width) => set({ leftPaneWidth: clampLeftPaneWidth(width) }),

      setPdfPaneOpen: (open) =>
        set((state) => ({
          pdfPaneOpen: open,
          viewMode: open
            ? state.viewMode === 'editor_only'
              ? 'split'
              : state.viewMode
            : 'editor_only',
        })),

      setPdfSplitPercent: (percent) => set({ pdfSplitPercent: clampPdfSplitPercent(percent) }),
      setRightDrawerWidth: (width) => set({ rightDrawerWidth: clampRightDrawerWidth(width) }),
      resetPaneSizes: () =>
        set({
          leftPaneWidth: LEFT_PANE_DEFAULT,
          pdfSplitPercent: PDF_SPLIT_DEFAULT,
          rightDrawerWidth: RIGHT_DRAWER_DEFAULT,
        }),

      openDrawerTab: (tab) =>
        set((state) => ({
          drawerOpen: state.drawerOpen && state.activeDrawerTab === tab ? false : true,
          activeDrawerTab: tab,
        })),

      closeDrawer: () => set({ drawerOpen: false }),
      setDiagnosticsDrawerOpen: (open) => set({ diagnosticsDrawerOpen: open }),
      setTerminalDrawerOpen: (open) => set({ terminalDrawerOpen: open }),
      setTerminalDrawerHeight: (height) =>
        set({ terminalDrawerHeight: clampTerminalDrawerHeight(height) }),
      setTerminalFontSize: (size) =>
        set({ terminalFontSize: clampTerminalFontSize(size) }),
      resetTerminalFontSize: () =>
        set({ terminalFontSize: TERMINAL_FONT_DEFAULT }),

      setCalmnessMode: (mode) =>
        set((state) => ({
          calmnessMode: mode,
          drawerOpen:
            mode === 'focus'
              ? false
              : mode === 'review_orchestration'
                ? true
                : state.drawerOpen,
          inspectedProposalId: mode === 'focus' ? null : state.inspectedProposalId,
        })),

      recordKeystroke: (timestamp) =>
        set({ lastKeystrokeAt: timestamp ?? Date.now() }),

      enqueueDigestItem: (item) =>
        set((state) => {
          if (state.digestItems.some((existing) => existing.id === item.id)) {
            return state;
          }
          return {
            digestItems: [item, ...state.digestItems].slice(0, 50),
          };
        }),

      setDigestPopoverOpen: (open) => set({ digestPopoverOpen: open }),
      clearDigest: () => set({ digestItems: [], digestPopoverOpen: false }),

      setCollapseAgentChatter: (collapse) => set({ collapseAgentChatter: collapse }),
      setInspectedProposalId: (proposalId) => set({ inspectedProposalId: proposalId }),
      setClashResolverProposalId: (proposalId) => set({ clashResolverProposalId: proposalId }),
      setActiveCommentThreadId: (threadId) => set({ activeCommentThreadId: threadId }),
      setConnectAgentModalOpen: (open) => set({ connectAgentModalOpen: open }),
      setProvenanceModalOpen: (open) => set({ provenanceModalOpen: open }),

      setCursorPosition: (line, col) => set({ cursorLine: line, cursorCol: col }),
      jumpToEditorLine: (filePath, line, column = 1) =>
        set((state) => ({
          pendingEditorJump: { filePath, line, column, nonce: Date.now() + Math.random() },
          ...(state.viewMode === 'pdf_only'
            ? { viewMode: 'split' as const, pdfPaneOpen: true }
            : {}),
        })),
      clearEditorJump: () => set({ pendingEditorJump: null }),
      setSyncTeXPdfHighlight: (result) => set({ synctexPdfHighlight: result }),

      updateDaemon: (patch) =>
        set((state) => ({
          daemon: { ...state.daemon, ...patch },
        })),

      setPdfViewMode: (mode) =>
        set((state) => ({
          daemon: {
            ...state.daemon,
            pdfViewMode:
              mode !== 'live' && !state.daemon.previewingProposalId ? 'live' : mode,
          },
        })),

      setProposalPreview: (
        proposalId,
        pageDelta = null,
        buildId = null,
        mode = 'proposal_preview',
      ) =>
        set((state) => ({
          daemon: {
            ...state.daemon,
            pdfViewMode: proposalId ? mode : 'live',
            previewingProposalId: proposalId,
            proposalPreviewBuildId: proposalId ? (buildId ?? String(Date.now())) : null,
            proposalPreviewPageDelta: pageDelta,
          },
        })),

      setThemePreset: (preset) =>
        set((state) => ({
          theme: { ...state.theme, preset },
        })),

      setCustomAccent: (customAccent) =>
        set((state) => ({
          theme: { ...state.theme, customAccent },
        })),

      setEditorFontSize: (size) =>
        set((state) => ({
          theme: { ...state.theme, editorFontSize: clampEditorFontSize(size) },
        })),

      setInvertPdfInDark: (invertPdfInDark) =>
        set((state) => ({
          theme: { ...state.theme, invertPdfInDark },
        })),

      setCustomTheme: (customTheme) =>
        set((state) => ({
          theme: { ...state.theme, customTheme, preset: 'custom' },
        })),

      resetTheme: () =>
        set({
          theme: DEFAULT_THEME_CONFIG,
        }),

      setAutocompleteAcceptKey: (autocompleteAcceptKey) => set({ autocompleteAcceptKey }),
    }),
    {
      name: 'colatex-workspace-v1',
      storage: createJSONStorage(() => dynamicBrowserStorage),
      partialize: (state) => ({
        viewMode: state.viewMode,
        leftPaneOpen: state.leftPaneOpen,
        leftPaneWidth: state.leftPaneWidth,
        pdfPaneOpen: state.pdfPaneOpen,
        pdfSplitPercent: state.pdfSplitPercent,
        rightDrawerWidth: state.rightDrawerWidth,
        terminalDrawerOpen: state.terminalDrawerOpen,
        terminalDrawerHeight: state.terminalDrawerHeight,
        terminalFontSize: state.terminalFontSize,
        calmnessMode: state.calmnessMode,
        collapseAgentChatter: state.collapseAgentChatter,
        theme: state.theme,
        autocompleteAcceptKey: state.autocompleteAcceptKey,
        daemon: {
          daemonUrl: state.daemon.daemonUrl,
          pairingToken: state.daemon.pairingToken,
          autoCompile: state.daemon.autoCompile,
          localOnlyBuild: state.daemon.localOnlyBuild,
          pageBudgetLimit: state.daemon.pageBudgetLimit,
        },
      }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<WorkspaceStoreState>;
        const viewMode: WorkspaceViewMode =
          p.viewMode === 'editor_only' || p.viewMode === 'pdf_only' || p.viewMode === 'split'
            ? p.viewMode
            : p.pdfPaneOpen === false
              ? 'editor_only'
              : current.viewMode;
        return {
          ...current,
          ...p,
          viewMode,
          pdfPaneOpen: viewMode !== 'editor_only',
          leftPaneWidth: clampLeftPaneWidth(p.leftPaneWidth ?? current.leftPaneWidth),
          pdfSplitPercent: clampPdfSplitPercent(p.pdfSplitPercent ?? current.pdfSplitPercent),
          rightDrawerWidth: clampRightDrawerWidth(p.rightDrawerWidth ?? current.rightDrawerWidth),
          terminalDrawerHeight: clampTerminalDrawerHeight(
            p.terminalDrawerHeight ?? current.terminalDrawerHeight,
          ),
          terminalFontSize: clampTerminalFontSize(
            p.terminalFontSize ?? current.terminalFontSize,
          ),
          theme: {
            ...current.theme,
            ...(p.theme ?? {}),
          },
          daemon: {
            ...current.daemon,
            ...(p.daemon ?? {}),
          },
        };
      },
    },
  ),
);
