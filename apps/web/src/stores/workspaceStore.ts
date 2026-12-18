import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';
import {
  DEFAULT_CALMNESS_MODE,
  DEFAULT_DAEMON_URL,
  type CalmnessMode,
  type CompileDiagnostic,
  type ProposalAsset,
  type SyncTeXForwardResult,
} from '@colatex/shared';
import type { DigestItem } from './calmness';
import type { ResolvedTrackedChange } from '../editor/trackChanges';
import {
  DEFAULT_THEME_CONFIG,
  clampEditorFontSize,
  sanitizeThemeConfig,
  type ThemeConfig,
  type ThemeDefinition,
  type ThemePreferenceId,
} from './themes';

export type ActivityTab = 'proposals' | 'comments' | 'discussions' | 'history' | 'agents';
export type PdfViewMode = 'live' | 'proposal_preview' | 'visual_diff';
export type DaemonStatus = 'disconnected' | 'connected' | 'compiling' | 'pna_blocked';
export type AutocompleteAcceptKey = 'tab_and_enter' | 'tab' | 'enter';
export type WorkspaceViewMode = 'split' | 'editor_only' | 'pdf_only';
export type TerminalDockMode = 'left' | 'bottom' | 'right' | 'float';
export type EditingMode = 'editing' | 'suggesting';
export type ReviewAlignmentMode = 'aligned' | 'list_all';
export type CompileBackend = 'none' | 'local_daemon' | 'hub_server';
export type OrchestrationNavTab = 'queue' | 'sections' | 'fleet';
export type OrchestrationCompanionTab = 'discussion' | 'pdf' | 'editor';
export type OrchestrationDiffLayout = 'side-by-side' | 'inline';

export interface TerminalFloatRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const LEFT_PANE_MIN = 180;
export const LEFT_PANE_MAX = 420;
export const LEFT_PANE_DEFAULT = 240;

export const PDF_SPLIT_MIN = 22;
export const PDF_SPLIT_MAX = 78;
export const PDF_SPLIT_DEFAULT = 44;

export const RIGHT_DRAWER_MIN = 280;
export const RIGHT_DRAWER_MAX = 640;
export const RIGHT_DRAWER_DEFAULT = 360;

export const ORCHESTRATION_COMPANION_MIN = 300;
export const ORCHESTRATION_COMPANION_MAX = 720;
export const ORCHESTRATION_COMPANION_DEFAULT = 420;

export const TERMINAL_HEIGHT_MIN = 160;
export const TERMINAL_HEIGHT_MAX = 560;
export const TERMINAL_HEIGHT_DEFAULT = 260;

export const TERMINAL_SIDE_WIDTH_MIN = 260;
export const TERMINAL_SIDE_WIDTH_MAX = 720;
export const TERMINAL_SIDE_WIDTH_DEFAULT = 380;

export const TERMINAL_FLOAT_WIDTH_MIN = 320;
export const TERMINAL_FLOAT_HEIGHT_MIN = 200;
export const TERMINAL_FLOAT_RECT_DEFAULT: TerminalFloatRect = {
  x: 80,
  y: 80,
  width: 640,
  height: 380,
};

export const TERMINAL_FONT_MIN = 9;
export const TERMINAL_FONT_MAX = 24;
export const TERMINAL_FONT_DEFAULT = 13;

export const DEFAULT_SYNC_POLL_INTERVAL_MS = 10_000;
export const SYNC_POLL_INTERVAL_OPTIONS = [
  { ms: 5_000, label: '5s' },
  { ms: 10_000, label: '10s' },
  { ms: 15_000, label: '15s' },
  { ms: 30_000, label: '30s' },
  { ms: 0, label: 'SSE' },
] as const;

const VALID_SYNC_POLL_INTERVALS: ReadonlySet<number> = new Set(
  SYNC_POLL_INTERVAL_OPTIONS.map((opt) => opt.ms),
);

export function sanitizeSyncPollIntervalMs(value: unknown): number {
  if (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    VALID_SYNC_POLL_INTERVALS.has(value)
  ) {
    return value;
  }
  return DEFAULT_SYNC_POLL_INTERVAL_MS;
}

export const MAX_COLLAPSED_COMMENT_THREADS = 500;

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function sanitizeCollapsedCommentThreadIds(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return {};
  }
  const entries: string[] = [];
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (
      typeof k === 'string' &&
      k.length > 0 &&
      !FORBIDDEN_RECORD_KEYS.has(k) &&
      v === true
    ) {
      entries.push(k);
    }
  }
  const capped =
    entries.length > MAX_COLLAPSED_COMMENT_THREADS
      ? entries.slice(entries.length - MAX_COLLAPSED_COMMENT_THREADS)
      : entries;
  const out: Record<string, boolean> = {};
  for (const key of capped) {
    out[key] = true;
  }
  return out;
}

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

export function clampOrchestrationCompanionWidth(px: number): number {
  if (!Number.isFinite(px)) return ORCHESTRATION_COMPANION_DEFAULT;
  return Math.round(
    Math.max(ORCHESTRATION_COMPANION_MIN, Math.min(ORCHESTRATION_COMPANION_MAX, px)),
  );
}

export function clampTerminalDrawerHeight(px: number): number {
  if (!Number.isFinite(px)) return TERMINAL_HEIGHT_DEFAULT;
  return Math.round(Math.max(TERMINAL_HEIGHT_MIN, Math.min(TERMINAL_HEIGHT_MAX, px)));
}

export function clampTerminalSideWidth(px: number): number {
  if (!Number.isFinite(px)) return TERMINAL_SIDE_WIDTH_DEFAULT;
  return Math.round(Math.max(TERMINAL_SIDE_WIDTH_MIN, Math.min(TERMINAL_SIDE_WIDTH_MAX, px)));
}

export function clampTerminalFloatRect(
  rect: Partial<TerminalFloatRect> | null | undefined,
  viewport?: { width: number; height: number },
): TerminalFloatRect {
  const vw =
    viewport?.width ??
    (typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1440);
  const vh =
    viewport?.height ??
    (typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 900);
  const margin = 8;
  const maxWidth = Math.max(TERMINAL_FLOAT_WIDTH_MIN, vw - margin * 2);
  const maxHeight = Math.max(TERMINAL_FLOAT_HEIGHT_MIN, vh - margin * 2);

  const rawWidth = Number.isFinite(rect?.width)
    ? (rect!.width as number)
    : TERMINAL_FLOAT_RECT_DEFAULT.width;
  const rawHeight = Number.isFinite(rect?.height)
    ? (rect!.height as number)
    : TERMINAL_FLOAT_RECT_DEFAULT.height;

  const width = Math.round(Math.max(TERMINAL_FLOAT_WIDTH_MIN, Math.min(maxWidth, rawWidth)));
  const height = Math.round(Math.max(TERMINAL_FLOAT_HEIGHT_MIN, Math.min(maxHeight, rawHeight)));

  const maxX = Math.max(margin, vw - width - margin);
  const maxY = Math.max(margin, vh - height - margin);

  const rawX = Number.isFinite(rect?.x) ? (rect!.x as number) : TERMINAL_FLOAT_RECT_DEFAULT.x;
  const rawY = Number.isFinite(rect?.y) ? (rect!.y as number) : TERMINAL_FLOAT_RECT_DEFAULT.y;

  const x = Math.round(Math.max(margin, Math.min(maxX, rawX)));
  const y = Math.round(Math.max(margin, Math.min(maxY, rawY)));

  return { x, y, width, height };
}

export function clampTerminalFontSize(px: number): number {
  if (!Number.isFinite(px)) return TERMINAL_FONT_DEFAULT;
  return Math.round(Math.max(TERMINAL_FONT_MIN, Math.min(TERMINAL_FONT_MAX, px)));
}

/**
 * Validates that a daemon URL points strictly to a loopback origin
 * (`127.0.0.1`, `localhost`, or `[::1]` over `http:`/`https:`), falling back
 * to `DEFAULT_DAEMON_URL` if non-loopback or malformed.
 */
export function sanitizeLoopbackDaemonUrl(url: unknown): string {
  if (typeof url !== 'string') return DEFAULT_DAEMON_URL;
  const trimmed = url.trim();
  if (!trimmed) return DEFAULT_DAEMON_URL;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return DEFAULT_DAEMON_URL;
    }
    if (parsed.username || parsed.password) {
      return DEFAULT_DAEMON_URL;
    }
    const host = parsed.hostname.toLowerCase();
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
      return DEFAULT_DAEMON_URL;
    }
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return DEFAULT_DAEMON_URL;
  }
}

export interface SyncTeXEditorTarget {
  filePath: string;
  line: number;
  column: number;
  nonce: number;
}

let nextEditorJumpNonce = 1;
function allocateEditorJumpNonce(): number {
  const nonce = nextEditorJumpNonce;
  nextEditorJumpNonce += 1;
  return nonce;
}

export interface ProposalPreviewTab {
  id: string;
  proposalId: string;
  proposalTitle: string;
  filePath: string;
  kind: 'text' | 'asset';
  changeKind: 'added' | 'modified' | 'deleted';
  asset?: ProposalAsset;
}

export interface LocalDaemonState {
  daemonUrl: string;
  pairingToken: string;
  status: DaemonStatus;
  compileBackend: CompileBackend;
  hubCompileAvailable: boolean;
  hubCompileEngine: string | null;
  engineName: string;
  activeBuildId: string | null;
  pdfReloadNonce: number;
  lastCompileStatus: 'idle' | 'compiling' | 'success' | 'warnings' | 'failed';
  lastCompileMs: number | null;
  lastCompileCached: boolean;
  pageCount: number | null;
  pageBudgetLimit: number | null;
  stageLabel: string | null;
  diagnostics: CompileDiagnostic[];
  autoCompile: boolean;
  fastDraft: boolean;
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
  openProposalTabs: ProposalPreviewTab[];
  activeProposalTabId: string | null;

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
  terminalDock: TerminalDockMode;
  terminalSideWidth: number;
  terminalFloatRect: TerminalFloatRect;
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
  proposalJumpNonce: number;
  clashResolverProposalId: string | null;
  activeCommentThreadId: string | null;
  commentJumpNonce: number;
  lastHandledCommentJumpNonce: number;
  collapsedCommentThreadIds: Record<string, boolean>;
  selectedDiscussionId: string | null;
  connectAgentModalOpen: boolean;
  provenanceModalOpen: boolean;

  // Orchestration Workbench (Editorial Control Room) state
  selectedOrchestrationItemId: string | null;
  orchestrationNavTab: OrchestrationNavTab;
  orchestrationCompanionTab: OrchestrationCompanionTab;
  orchestrationCompanionTabPinned: boolean;
  orchestrationCompanionOpen: boolean;
  orchestrationCompanionWidth: number;
  orchestrationSectionFilter: string | null;
  orchestrationAgentFilter: string | null;
  orchestrationDiffLayout: OrchestrationDiffLayout;
  reviewedProposalFiles: Record<string, boolean>;
  orchestrationLiveEventCount: number;

  // Editor cursor / navigation telemetry & Track Changes + Aligned Margin state
  editingMode: EditingMode;
  reviewAlignmentMode: ReviewAlignmentMode;
  activeTrackedChangeId: string | null;
  activeFileTrackedChanges: ResolvedTrackedChange[];
  editorLineOffsets: Record<number, number>;
  editorViewportHeight: number;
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
  syncPollIntervalMs: number;
  pdfAutoFit: boolean;

  // Actions
  setActiveProjectId: (projectId: string | null) => void;
  openFile: (fileId: string) => void;
  closeFileTab: (fileId: string) => void;
  openProposalFileTab: (tab: ProposalPreviewTab) => void;
  closeProposalFileTab: (tabId: string) => void;
  closeProposalTabsForProposal: (proposalId: string) => void;
  setViewMode: (mode: WorkspaceViewMode) => void;
  setLeftPaneOpen: (open: boolean) => void;
  setLeftPaneWidth: (width: number) => void;
  setPdfPaneOpen: (open: boolean) => void;
  setPdfSplitPercent: (percent: number) => void;
  setRightDrawerWidth: (width: number) => void;
  resetPaneSizes: () => void;
  openDrawerTab: (tab: ActivityTab) => void;
  toggleDrawerTab: (tab: ActivityTab) => void;
  closeDrawer: () => void;
  setDiagnosticsDrawerOpen: (open: boolean) => void;
  setTerminalDrawerOpen: (open: boolean) => void;
  setTerminalDrawerHeight: (height: number) => void;
  setTerminalDock: (dock: TerminalDockMode) => void;
  setTerminalSideWidth: (width: number) => void;
  setTerminalFloatRect: (rect: Partial<TerminalFloatRect>) => void;
  resetTerminalFloatRect: () => void;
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
  toggleCommentThreadCollapsed: (threadId: string) => void;
  setCommentThreadCollapsed: (threadId: string, collapsed: boolean) => void;
  markCommentJumpHandled: (nonce: number) => void;
  setSelectedDiscussionId: (threadId: string | null) => void;
  openDiscussionThread: (threadId: string) => void;
  openProposalInDrawer: (proposalId: string) => void;
  openCommentThreadInDrawer: (threadId: string, filePath?: string, line?: number) => void;
  setConnectAgentModalOpen: (open: boolean) => void;
  setProvenanceModalOpen: (open: boolean) => void;

  setSelectedOrchestrationItemId: (itemId: string | null) => void;
  setOrchestrationNavTab: (tab: OrchestrationNavTab) => void;
  setOrchestrationCompanionTab: (tab: OrchestrationCompanionTab, pin?: boolean) => void;
  resetOrchestrationCompanionTabPin: () => void;
  setOrchestrationCompanionOpen: (open: boolean) => void;
  setOrchestrationCompanionWidth: (width: number) => void;
  setOrchestrationSectionFilter: (sectionId: string | null) => void;
  setOrchestrationAgentFilter: (agentId: string | null) => void;
  setOrchestrationDiffLayout: (layout: OrchestrationDiffLayout) => void;
  toggleReviewedProposalFile: (key: string) => void;
  bumpOrchestrationLiveEventCount: () => void;
  resetOrchestrationLiveEventCount: () => void;

  setCursorPosition: (line: number, col: number) => void;
  setEditingMode: (mode: EditingMode) => void;
  setReviewAlignmentMode: (mode: ReviewAlignmentMode) => void;
  setActiveTrackedChangeId: (id: string | null) => void;
  setActiveFileTrackedChanges: (items: ResolvedTrackedChange[]) => void;
  setEditorLineMetrics: (offsets: Record<number, number>, viewportHeight: number) => void;
  jumpToEditorLine: (filePath: string, line: number, column?: number) => void;
  clearEditorJump: (nonce?: number) => void;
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
  setSyncPollIntervalMs: (ms: number) => void;
  setPdfAutoFit: (enabled: boolean) => void;
}

const initialDaemonState: LocalDaemonState = {
  daemonUrl: DEFAULT_DAEMON_URL,
  pairingToken: '',
  status: 'disconnected',
  compileBackend: 'none',
  hubCompileAvailable: false,
  hubCompileEngine: null,
  engineName: 'latexmk',
  activeBuildId: null,
  pdfReloadNonce: 0,
  lastCompileStatus: 'idle',
  lastCompileMs: null,
  lastCompileCached: false,
  pageCount: null,
  pageBudgetLimit: null,
  stageLabel: null,
  diagnostics: [],
  autoCompile: false,
  fastDraft: false,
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
      openProposalTabs: [],
      activeProposalTabId: null,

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
      terminalDock: 'bottom',
      terminalSideWidth: TERMINAL_SIDE_WIDTH_DEFAULT,
      terminalFloatRect: TERMINAL_FLOAT_RECT_DEFAULT,
      terminalFontSize: TERMINAL_FONT_DEFAULT,

      calmnessMode: DEFAULT_CALMNESS_MODE,
      lastKeystrokeAt: null,
      digestItems: [],
      digestPopoverOpen: false,

      collapseAgentChatter: false,

      inspectedProposalId: null,
      proposalJumpNonce: 0,
      clashResolverProposalId: null,
      activeCommentThreadId: null,
      commentJumpNonce: 0,
      lastHandledCommentJumpNonce: 0,
      collapsedCommentThreadIds: {},
      selectedDiscussionId: null,
      connectAgentModalOpen: false,
      provenanceModalOpen: false,

      selectedOrchestrationItemId: null,
      orchestrationNavTab: 'queue',
      orchestrationCompanionTab: 'discussion',
      orchestrationCompanionTabPinned: false,
      orchestrationCompanionOpen: true,
      orchestrationCompanionWidth: ORCHESTRATION_COMPANION_DEFAULT,
      orchestrationSectionFilter: null,
      orchestrationAgentFilter: null,
      orchestrationDiffLayout: 'side-by-side',
      reviewedProposalFiles: {},
      orchestrationLiveEventCount: 0,

      editingMode: 'editing',
      reviewAlignmentMode: 'list_all',
      activeTrackedChangeId: null,
      activeFileTrackedChanges: [],
      editorLineOffsets: {},
      editorViewportHeight: 600,
      cursorLine: 1,
      cursorCol: 1,
      pendingEditorJump: null,
      synctexPdfHighlight: null,

      daemon: initialDaemonState,
      theme: DEFAULT_THEME_CONFIG,
      autocompleteAcceptKey: 'tab_and_enter',
      syncPollIntervalMs: DEFAULT_SYNC_POLL_INTERVAL_MS,
      pdfAutoFit: false,

      setActiveProjectId: (projectId) =>
        set({
          activeProjectId: projectId,
          activeFileId: null,
          openFileIds: [],
          openProposalTabs: [],
          activeProposalTabId: null,
          inspectedProposalId: null,
      proposalJumpNonce: 0,
          clashResolverProposalId: null,
          activeCommentThreadId: null,
          commentJumpNonce: 0,
          lastHandledCommentJumpNonce: 0,
          selectedDiscussionId: null,
          digestItems: [],
          selectedOrchestrationItemId: null,
          orchestrationSectionFilter: null,
          orchestrationAgentFilter: null,
          orchestrationCompanionTabPinned: false,
          orchestrationLiveEventCount: 0,
          reviewedProposalFiles: {},
        }),

      openFile: (fileId) =>
        set((state) => ({
          activeFileId: fileId,
          activeProposalTabId: null,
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

      openProposalFileTab: (tab) =>
        set((state) => {
          const exists = state.openProposalTabs.some((t) => t.id === tab.id);
          const nextTabs = exists
            ? state.openProposalTabs.map((t) => (t.id === tab.id ? tab : t))
            : [...state.openProposalTabs, tab];
          return {
            openProposalTabs: nextTabs,
            activeProposalTabId: tab.id,
            ...(state.viewMode === 'pdf_only'
              ? { viewMode: 'split' as const, pdfPaneOpen: true }
              : {}),
          };
        }),

      closeProposalFileTab: (tabId) =>
        set((state) => {
          const nextTabs = state.openProposalTabs.filter((t) => t.id !== tabId);
          const nextActive =
            state.activeProposalTabId === tabId
              ? (nextTabs[nextTabs.length - 1]?.id ?? null)
              : state.activeProposalTabId;
          return {
            openProposalTabs: nextTabs,
            activeProposalTabId: nextActive,
          };
        }),

      closeProposalTabsForProposal: (proposalId) =>
        set((state) => {
          const nextTabs = state.openProposalTabs.filter((t) => t.proposalId !== proposalId);
          const activeRemoved =
            state.activeProposalTabId !== null &&
            !nextTabs.some((t) => t.id === state.activeProposalTabId);
          return {
            openProposalTabs: nextTabs,
            activeProposalTabId: activeRemoved
              ? (nextTabs[nextTabs.length - 1]?.id ?? null)
              : state.activeProposalTabId,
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
        set({
          drawerOpen: true,
          activeDrawerTab: tab,
        }),

      toggleDrawerTab: (tab) =>
        set((state) => ({
          drawerOpen: state.drawerOpen && state.activeDrawerTab === tab ? false : true,
          activeDrawerTab: tab,
        })),

      closeDrawer: () => set({ drawerOpen: false }),
      setDiagnosticsDrawerOpen: (open) => set({ diagnosticsDrawerOpen: open }),
      setTerminalDrawerOpen: (open) => set({ terminalDrawerOpen: open }),
      setTerminalDrawerHeight: (height) =>
        set({ terminalDrawerHeight: clampTerminalDrawerHeight(height) }),
      setTerminalDock: (terminalDock) =>
        set((state) => ({
          terminalDock,
          ...(terminalDock === 'float'
            ? { terminalFloatRect: clampTerminalFloatRect(state.terminalFloatRect) }
            : {}),
        })),
      setTerminalSideWidth: (width) =>
        set({ terminalSideWidth: clampTerminalSideWidth(width) }),
      setTerminalFloatRect: (rect) =>
        set((state) => ({
          terminalFloatRect: clampTerminalFloatRect({ ...state.terminalFloatRect, ...rect }),
        })),
      resetTerminalFloatRect: () =>
        set({ terminalFloatRect: clampTerminalFloatRect(TERMINAL_FLOAT_RECT_DEFAULT) }),
      setTerminalFontSize: (size) =>
        set({ terminalFontSize: clampTerminalFontSize(size) }),
      resetTerminalFontSize: () =>
        set({ terminalFontSize: TERMINAL_FONT_DEFAULT }),

      setCalmnessMode: (mode) =>
        set((state) => {
          const resetDrawerAndPreview =
            mode === 'focus' ||
            (state.calmnessMode === 'review_orchestration' && mode === 'co_writing');
          return {
            calmnessMode: mode,
            drawerOpen:
              resetDrawerAndPreview || mode === 'review_orchestration'
                ? false
                : state.drawerOpen,
            inspectedProposalId: resetDrawerAndPreview ? null : state.inspectedProposalId,
          };
        }),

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
      toggleCommentThreadCollapsed: (threadId) =>
        set((state) => {
          if (typeof threadId !== 'string' || threadId.length === 0 || FORBIDDEN_RECORD_KEYS.has(threadId)) {
            return state;
          }
          const isCurrentlyCollapsed = state.collapsedCommentThreadIds[threadId] === true;
          if (isCurrentlyCollapsed) {
            const next = { ...state.collapsedCommentThreadIds };
            delete next[threadId];
            return { collapsedCommentThreadIds: next };
          }
          const keys = Object.keys(state.collapsedCommentThreadIds).filter((k) => k !== threadId);
          keys.push(threadId);
          const capped =
            keys.length > MAX_COLLAPSED_COMMENT_THREADS
              ? keys.slice(keys.length - MAX_COLLAPSED_COMMENT_THREADS)
              : keys;
          const next: Record<string, boolean> = {};
          for (const k of capped) {
            next[k] = true;
          }
          return { collapsedCommentThreadIds: next };
        }),
      setCommentThreadCollapsed: (threadId, collapsed) =>
        set((state) => {
          if (typeof threadId !== 'string' || threadId.length === 0 || FORBIDDEN_RECORD_KEYS.has(threadId)) {
            return state;
          }
          const isCurrentlyCollapsed = state.collapsedCommentThreadIds[threadId] === true;
          if (!collapsed) {
            if (!isCurrentlyCollapsed) return state;
            const next = { ...state.collapsedCommentThreadIds };
            delete next[threadId];
            return { collapsedCommentThreadIds: next };
          }
          const keys = Object.keys(state.collapsedCommentThreadIds).filter((k) => k !== threadId);
          keys.push(threadId);
          const capped =
            keys.length > MAX_COLLAPSED_COMMENT_THREADS
              ? keys.slice(keys.length - MAX_COLLAPSED_COMMENT_THREADS)
              : keys;
          const next: Record<string, boolean> = {};
          for (const k of capped) {
            next[k] = true;
          }
          return { collapsedCommentThreadIds: next };
        }),
      markCommentJumpHandled: (nonce) =>
        set((state) =>
          Number.isFinite(nonce) && nonce > state.lastHandledCommentJumpNonce
            ? { lastHandledCommentJumpNonce: nonce }
            : state,
        ),
      setSelectedDiscussionId: (selectedDiscussionId) => set({ selectedDiscussionId }),
      openDiscussionThread: (threadId) =>
        set({
          selectedDiscussionId: threadId,
          activeDrawerTab: 'discussions',
          drawerOpen: true,
        }),
      openProposalInDrawer: (proposalId) =>
        set((state) => ({
          inspectedProposalId: proposalId,
          proposalJumpNonce: state.proposalJumpNonce + 1,
          activeDrawerTab: 'proposals',
          drawerOpen: true,
        })),
      openCommentThreadInDrawer: (threadId, filePath, line) =>
        set((state) => ({
          activeCommentThreadId: threadId,
          commentJumpNonce: state.commentJumpNonce + 1,
          activeDrawerTab: 'comments',
          drawerOpen: true,
          ...(filePath
            ? {
                pendingEditorJump: {
                  filePath,
                  line: line ?? 1,
                  column: 1,
                  nonce: allocateEditorJumpNonce(),
                },
                ...(state.viewMode === 'pdf_only'
                  ? { viewMode: 'split' as const, pdfPaneOpen: true }
                  : {}),
              }
            : {}),
        })),
      setConnectAgentModalOpen: (open) => set({ connectAgentModalOpen: open }),
      setProvenanceModalOpen: (open) => set({ provenanceModalOpen: open }),

      setSelectedOrchestrationItemId: (itemId) => set({ selectedOrchestrationItemId: itemId }),
      setOrchestrationNavTab: (tab) => set({ orchestrationNavTab: tab }),
      setOrchestrationCompanionTab: (tab, pin = true) =>
        set((state) => ({
          orchestrationCompanionTab: tab,
          orchestrationCompanionTabPinned: pin ? true : state.orchestrationCompanionTabPinned,
        })),
      resetOrchestrationCompanionTabPin: () => set({ orchestrationCompanionTabPinned: false }),
      setOrchestrationCompanionOpen: (open) => set({ orchestrationCompanionOpen: open }),
      setOrchestrationCompanionWidth: (width) =>
        set({ orchestrationCompanionWidth: clampOrchestrationCompanionWidth(width) }),
      setOrchestrationSectionFilter: (sectionId) => set({ orchestrationSectionFilter: sectionId }),
      setOrchestrationAgentFilter: (agentId) => set({ orchestrationAgentFilter: agentId }),
      setOrchestrationDiffLayout: (layout) => set({ orchestrationDiffLayout: layout }),
      toggleReviewedProposalFile: (key) =>
        set((state) => ({
          reviewedProposalFiles: {
            ...state.reviewedProposalFiles,
            [key]: !state.reviewedProposalFiles[key],
          },
        })),
      bumpOrchestrationLiveEventCount: () =>
        set((state) => ({
          orchestrationLiveEventCount: state.orchestrationLiveEventCount + 1,
        })),
      resetOrchestrationLiveEventCount: () => set({ orchestrationLiveEventCount: 0 }),

      setCursorPosition: (line, col) => set({ cursorLine: line, cursorCol: col }),
      setEditingMode: (editingMode) => set({ editingMode }),
      setReviewAlignmentMode: (reviewAlignmentMode) => set({ reviewAlignmentMode }),
      setActiveTrackedChangeId: (activeTrackedChangeId) => set({ activeTrackedChangeId }),
      setActiveFileTrackedChanges: (activeFileTrackedChanges) => set({ activeFileTrackedChanges }),
      setEditorLineMetrics: (editorLineOffsets, editorViewportHeight) =>
        set({ editorLineOffsets, editorViewportHeight }),
      jumpToEditorLine: (filePath, line, column = 1) =>
        set((state) => ({
          pendingEditorJump: { filePath, line, column, nonce: allocateEditorJumpNonce() },
          ...(state.viewMode === 'pdf_only'
            ? { viewMode: 'split' as const, pdfPaneOpen: true }
            : {}),
        })),
      clearEditorJump: (nonce) =>
        set((state) => {
          if (nonce !== undefined && state.pendingEditorJump?.nonce !== nonce) {
            return state;
          }
          return { pendingEditorJump: null };
        }),
      setSyncTeXPdfHighlight: (result) => set({ synctexPdfHighlight: result }),

      updateDaemon: (patch) =>
        set((state) => ({
          daemon: {
            ...state.daemon,
            ...patch,
            ...(patch.daemonUrl !== undefined
              ? { daemonUrl: sanitizeLoopbackDaemonUrl(patch.daemonUrl) }
              : {}),
          },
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
      setSyncPollIntervalMs: (ms) =>
        set({ syncPollIntervalMs: sanitizeSyncPollIntervalMs(ms) }),
      setPdfAutoFit: (pdfAutoFit) => set({ pdfAutoFit }),
    }),
    {
      name: 'colatex-workspace-v1',
      version: 2,
      storage: createJSONStorage(() => dynamicBrowserStorage),
      migrate: (persisted, version) => {
        const state = (persisted ?? {}) as Partial<WorkspaceStoreState>;
        if (version < 2) {
          return {
            ...state,
            reviewAlignmentMode: 'list_all' as ReviewAlignmentMode,
          };
        }
        return state;
      },
      partialize: (state) => ({
        viewMode: state.viewMode,
        leftPaneOpen: state.leftPaneOpen,
        leftPaneWidth: state.leftPaneWidth,
        pdfPaneOpen: state.pdfPaneOpen,
        pdfSplitPercent: state.pdfSplitPercent,
        rightDrawerWidth: state.rightDrawerWidth,
        terminalDrawerOpen: state.terminalDrawerOpen,
        terminalDrawerHeight: state.terminalDrawerHeight,
        terminalDock: state.terminalDock,
        terminalSideWidth: state.terminalSideWidth,
        terminalFloatRect: state.terminalFloatRect,
        terminalFontSize: state.terminalFontSize,
        calmnessMode: state.calmnessMode,
        editingMode: state.editingMode,
        reviewAlignmentMode: state.reviewAlignmentMode,
        collapseAgentChatter: state.collapseAgentChatter,
        theme: state.theme,
        autocompleteAcceptKey: state.autocompleteAcceptKey,
        syncPollIntervalMs: state.syncPollIntervalMs,
        pdfAutoFit: state.pdfAutoFit,
        collapsedCommentThreadIds: state.collapsedCommentThreadIds,
        orchestrationDiffLayout: state.orchestrationDiffLayout,
        orchestrationCompanionWidth: state.orchestrationCompanionWidth,
        daemon: {
          daemonUrl: state.daemon.daemonUrl,
          autoCompile: state.daemon.autoCompile,
          fastDraft: state.daemon.fastDraft,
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
        const terminalDock: TerminalDockMode =
          p.terminalDock === 'left' ||
          p.terminalDock === 'bottom' ||
          p.terminalDock === 'right' ||
          p.terminalDock === 'float'
            ? p.terminalDock
            : current.terminalDock;
        const editingMode: EditingMode =
          p.editingMode === 'editing' || p.editingMode === 'suggesting'
            ? p.editingMode
            : current.editingMode;
        const reviewAlignmentMode: ReviewAlignmentMode =
          p.reviewAlignmentMode === 'aligned' || p.reviewAlignmentMode === 'list_all'
            ? p.reviewAlignmentMode
            : current.reviewAlignmentMode;
        return {
          ...current,
          ...p,
          viewMode,
          editingMode,
          reviewAlignmentMode,
          pdfPaneOpen: viewMode !== 'editor_only',
          leftPaneWidth: clampLeftPaneWidth(p.leftPaneWidth ?? current.leftPaneWidth),
          pdfSplitPercent: clampPdfSplitPercent(p.pdfSplitPercent ?? current.pdfSplitPercent),
          rightDrawerWidth: clampRightDrawerWidth(p.rightDrawerWidth ?? current.rightDrawerWidth),
          orchestrationCompanionWidth: clampOrchestrationCompanionWidth(
            p.orchestrationCompanionWidth ?? current.orchestrationCompanionWidth,
          ),
          orchestrationDiffLayout:
            p.orchestrationDiffLayout === 'inline' || p.orchestrationDiffLayout === 'side-by-side'
              ? p.orchestrationDiffLayout
              : current.orchestrationDiffLayout,
          terminalDrawerHeight: clampTerminalDrawerHeight(
            p.terminalDrawerHeight ?? current.terminalDrawerHeight,
          ),
          terminalDock,
          terminalSideWidth: clampTerminalSideWidth(
            p.terminalSideWidth ?? current.terminalSideWidth,
          ),
          terminalFloatRect: clampTerminalFloatRect(
            p.terminalFloatRect ?? current.terminalFloatRect,
          ),
          terminalFontSize: clampTerminalFontSize(
            p.terminalFontSize ?? current.terminalFontSize,
          ),
          theme: sanitizeThemeConfig(p.theme, current.theme),
          syncPollIntervalMs: sanitizeSyncPollIntervalMs(
            p.syncPollIntervalMs ?? current.syncPollIntervalMs,
          ),
          pdfAutoFit:
            typeof p.pdfAutoFit === 'boolean' ? p.pdfAutoFit : current.pdfAutoFit,
          collapsedCommentThreadIds: sanitizeCollapsedCommentThreadIds(
            p.collapsedCommentThreadIds,
          ),
          lastHandledCommentJumpNonce: current.lastHandledCommentJumpNonce,
          daemon: {
            ...current.daemon,
            ...(p.daemon ?? {}),
            daemonUrl: sanitizeLoopbackDaemonUrl(p.daemon?.daemonUrl ?? current.daemon.daemonUrl),
            // Never hydrate daemon pairingToken from persistent localStorage
            pairingToken: current.daemon.pairingToken,
          },
        };
      },
    },
  ),
);
