import { create } from 'zustand';
import { persist } from 'zustand/middleware';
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
export type PdfViewMode = 'live' | 'proposal_preview';
export type DaemonStatus = 'disconnected' | 'connected' | 'compiling' | 'pna_blocked';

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
  proposalPreviewPageDelta: number | null;
  lastError: string | null;
}

export interface WorkspaceStoreState {
  // Active project & files
  activeProjectId: string | null;
  activeFileId: string | null;
  openFileIds: string[];

  // Layout panes
  leftPaneOpen: boolean;
  leftPaneWidth: number;
  pdfPaneOpen: boolean;
  pdfPaneWidthPercent: number;
  drawerOpen: boolean;
  activeDrawerTab: ActivityTab;
  diagnosticsDrawerOpen: boolean;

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

  // Actions
  setActiveProjectId: (projectId: string | null) => void;
  openFile: (fileId: string) => void;
  closeFileTab: (fileId: string) => void;
  setLeftPaneOpen: (open: boolean) => void;
  setPdfPaneOpen: (open: boolean) => void;
  openDrawerTab: (tab: ActivityTab) => void;
  closeDrawer: () => void;
  setDiagnosticsDrawerOpen: (open: boolean) => void;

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
  setProposalPreview: (proposalId: string | null, pageDelta?: number | null) => void;

  setThemePreset: (preset: ThemePreferenceId) => void;
  setCustomAccent: (accent: string | null) => void;
  setEditorFontSize: (size: number) => void;
  setInvertPdfInDark: (invert: boolean) => void;
  setCustomTheme: (theme: ThemeDefinition) => void;
  resetTheme: () => void;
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
  proposalPreviewPageDelta: null,
  lastError: null,
};

export const useWorkspaceStore = create<WorkspaceStoreState>()(
  persist(
    (set) => ({
      activeProjectId: null,
      activeFileId: null,
      openFileIds: [],

      leftPaneOpen: true,
      leftPaneWidth: 248,
      pdfPaneOpen: true,
      pdfPaneWidthPercent: 42,
      drawerOpen: false,
      activeDrawerTab: 'proposals',
      diagnosticsDrawerOpen: false,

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

      setLeftPaneOpen: (open) => set({ leftPaneOpen: open }),
      setPdfPaneOpen: (open) => set({ pdfPaneOpen: open }),

      openDrawerTab: (tab) =>
        set((state) => ({
          drawerOpen: state.drawerOpen && state.activeDrawerTab === tab ? false : true,
          activeDrawerTab: tab,
        })),

      closeDrawer: () => set({ drawerOpen: false }),
      setDiagnosticsDrawerOpen: (open) => set({ diagnosticsDrawerOpen: open }),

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
        set({
          pendingEditorJump: { filePath, line, column, nonce: Date.now() + Math.random() },
        }),
      clearEditorJump: () => set({ pendingEditorJump: null }),
      setSyncTeXPdfHighlight: (result) => set({ synctexPdfHighlight: result }),

      updateDaemon: (patch) =>
        set((state) => ({
          daemon: { ...state.daemon, ...patch },
        })),

      setProposalPreview: (proposalId, pageDelta = null) =>
        set((state) => ({
          daemon: {
            ...state.daemon,
            pdfViewMode: proposalId ? 'proposal_preview' : 'live',
            previewingProposalId: proposalId,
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
    }),
    {
      name: 'colatex-workspace-v1',
      partialize: (state) => ({
        leftPaneOpen: state.leftPaneOpen,
        leftPaneWidth: state.leftPaneWidth,
        pdfPaneOpen: state.pdfPaneOpen,
        pdfPaneWidthPercent: state.pdfPaneWidthPercent,
        calmnessMode: state.calmnessMode,
        collapseAgentChatter: state.collapseAgentChatter,
        theme: state.theme,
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
        return {
          ...current,
          ...p,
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
