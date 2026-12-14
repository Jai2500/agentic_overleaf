import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LEFT_PANE_DEFAULT,
  LEFT_PANE_MAX,
  LEFT_PANE_MIN,
  PDF_SPLIT_DEFAULT,
  PDF_SPLIT_MAX,
  PDF_SPLIT_MIN,
  RIGHT_DRAWER_DEFAULT,
  RIGHT_DRAWER_MAX,
  RIGHT_DRAWER_MIN,
  TERMINAL_FLOAT_HEIGHT_MIN,
  TERMINAL_FLOAT_WIDTH_MIN,
  TERMINAL_SIDE_WIDTH_DEFAULT,
  TERMINAL_SIDE_WIDTH_MAX,
  TERMINAL_SIDE_WIDTH_MIN,
  clampLeftPaneWidth,
  clampPdfSplitPercent,
  clampRightDrawerWidth,
  clampTerminalFloatRect,
  clampTerminalSideWidth,
  useWorkspaceStore,
} from '../src/stores/workspaceStore';

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe('Resizable Workspace Panes & View Modes Store', () => {
  beforeEach(() => {
    const store = useWorkspaceStore.getState();
    store.setViewMode('split');
    store.resetPaneSizes();
    store.clearEditorJump();
  });

  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it('clamps leftPaneWidth, pdfSplitPercent, and rightDrawerWidth to safe bounds', () => {
    expect(clampLeftPaneWidth(50)).toBe(LEFT_PANE_MIN);
    expect(clampLeftPaneWidth(900)).toBe(LEFT_PANE_MAX);
    expect(clampLeftPaneWidth(Number.NaN)).toBe(LEFT_PANE_DEFAULT);

    expect(clampPdfSplitPercent(5)).toBe(PDF_SPLIT_MIN);
    expect(clampPdfSplitPercent(95)).toBe(PDF_SPLIT_MAX);
    expect(clampPdfSplitPercent(Number.NaN)).toBe(PDF_SPLIT_DEFAULT);

    expect(clampRightDrawerWidth(100)).toBe(RIGHT_DRAWER_MIN);
    expect(clampRightDrawerWidth(1200)).toBe(RIGHT_DRAWER_MAX);
    expect(clampRightDrawerWidth(Number.NaN)).toBe(RIGHT_DRAWER_DEFAULT);

    const store = useWorkspaceStore.getState();
    store.setLeftPaneWidth(100);
    store.setPdfSplitPercent(99);
    store.setRightDrawerWidth(1000);

    expect(useWorkspaceStore.getState().leftPaneWidth).toBe(LEFT_PANE_MIN);
    expect(useWorkspaceStore.getState().pdfSplitPercent).toBe(PDF_SPLIT_MAX);
    expect(useWorkspaceStore.getState().rightDrawerWidth).toBe(RIGHT_DRAWER_MAX);

    store.resetPaneSizes();
    expect(useWorkspaceStore.getState().leftPaneWidth).toBe(LEFT_PANE_DEFAULT);
    expect(useWorkspaceStore.getState().pdfSplitPercent).toBe(PDF_SPLIT_DEFAULT);
    expect(useWorkspaceStore.getState().rightDrawerWidth).toBe(RIGHT_DRAWER_DEFAULT);
  });

  it('transitions cleanly across editor_only, split, and pdf_only while syncing pdfPaneOpen', () => {
    const store = useWorkspaceStore.getState();
    expect(store.viewMode).toBe('split');
    expect(store.pdfPaneOpen).toBe(true);

    store.setViewMode('editor_only');
    expect(useWorkspaceStore.getState().viewMode).toBe('editor_only');
    expect(useWorkspaceStore.getState().pdfPaneOpen).toBe(false);

    store.setViewMode('pdf_only');
    expect(useWorkspaceStore.getState().viewMode).toBe('pdf_only');
    expect(useWorkspaceStore.getState().pdfPaneOpen).toBe(true);

    store.setPdfPaneOpen(false);
    expect(useWorkspaceStore.getState().viewMode).toBe('editor_only');
    expect(useWorkspaceStore.getState().pdfPaneOpen).toBe(false);

    store.setPdfPaneOpen(true);
    expect(useWorkspaceStore.getState().viewMode).toBe('split');
    expect(useWorkspaceStore.getState().pdfPaneOpen).toBe(true);
  });

  it('auto-switches from pdf_only to split on inverse SyncTeX jumpToEditorLine', () => {
    const store = useWorkspaceStore.getState();
    store.setViewMode('pdf_only');
    expect(useWorkspaceStore.getState().viewMode).toBe('pdf_only');

    store.jumpToEditorLine('main.tex', 42, 3);
    const next = useWorkspaceStore.getState();
    expect(next.viewMode).toBe('split');
    expect(next.pdfPaneOpen).toBe(true);
    expect(next.pendingEditorJump?.filePath).toBe('main.tex');
    expect(next.pendingEditorJump?.line).toBe(42);

    // Jumping while already in editor_only keeps editor_only intact
    store.setViewMode('editor_only');
    store.jumpToEditorLine('main.tex', 10, 1);
    expect(useWorkspaceStore.getState().viewMode).toBe('editor_only');
  });

  it('persists and rehydrates layout sizes and viewMode via localStorage', async () => {
    const memoryStorage = createMemoryStorage();
    (globalThis as { localStorage?: Storage }).localStorage = memoryStorage;

    const store = useWorkspaceStore.getState();
    store.setViewMode('pdf_only');
    store.setLeftPaneWidth(310);
    store.setPdfSplitPercent(62.5);
    store.setRightDrawerWidth(480);

    const raw = memoryStorage.getItem('colatex-workspace-v1');
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as {
      state: {
        viewMode: string;
        leftPaneWidth: number;
        pdfSplitPercent: number;
        rightDrawerWidth: number;
      };
    };
    expect(parsed.state.viewMode).toBe('pdf_only');
    expect(parsed.state.leftPaneWidth).toBe(310);
    expect(parsed.state.pdfSplitPercent).toBe(62.5);
    expect(parsed.state.rightDrawerWidth).toBe(480);

    // Reset in-memory state, write clamped-out-of-range values into storage, and rehydrate
    memoryStorage.setItem(
      'colatex-workspace-v1',
      JSON.stringify({
        state: {
          viewMode: 'editor_only',
          leftPaneWidth: 999,
          pdfSplitPercent: 10,
          rightDrawerWidth: 50,
        },
        version: 0,
      }),
    );

    await useWorkspaceStore.persist.rehydrate();
    const rehydrated = useWorkspaceStore.getState();
    expect(rehydrated.viewMode).toBe('editor_only');
    expect(rehydrated.pdfPaneOpen).toBe(false);
    expect(rehydrated.leftPaneWidth).toBe(LEFT_PANE_MAX);
    expect(rehydrated.pdfSplitPercent).toBe(PDF_SPLIT_MIN);
    expect(rehydrated.rightDrawerWidth).toBe(RIGHT_DRAWER_MIN);
  });

  it('manages virtual proposal preview tabs (dedupe, pdf_only -> split, openFile handoff, close by tab or proposal)', () => {
    const store = useWorkspaceStore.getState();
    // Clean slate
    store.closeProposalTabsForProposal('prp_1');
    store.closeProposalTabsForProposal('prp_2');
    store.setViewMode('pdf_only');
    store.openFile('file_main');

    store.openProposalFileTab({
      id: 'proposal:prp_1:results.tex',
      proposalId: 'prp_1',
      proposalTitle: 'Add results section',
      filePath: 'results.tex',
      kind: 'text',
      changeKind: 'added',
    });

    let state = useWorkspaceStore.getState();
    expect(state.viewMode).toBe('split');
    expect(state.pdfPaneOpen).toBe(true);
    expect(state.activeProposalTabId).toBe('proposal:prp_1:results.tex');
    expect(state.openProposalTabs).toHaveLength(1);

    // Opening the same tab id dedupes and updates metadata
    store.openProposalFileTab({
      id: 'proposal:prp_1:results.tex',
      proposalId: 'prp_1',
      proposalTitle: 'Add results section (v2)',
      filePath: 'results.tex',
      kind: 'text',
      changeKind: 'added',
    });
    state = useWorkspaceStore.getState();
    expect(state.openProposalTabs).toHaveLength(1);
    expect(state.openProposalTabs[0].proposalTitle).toBe('Add results section (v2)');

    // Opening a proposed figure tab alongside it
    store.openProposalFileTab({
      id: 'proposal:prp_1:figures/plot.png',
      proposalId: 'prp_1',
      proposalTitle: 'Add results section (v2)',
      filePath: 'figures/plot.png',
      kind: 'asset',
      changeKind: 'added',
      asset: {
        path: 'figures/plot.png',
        blob_sha256: 'd'.repeat(64),
        mime_type: 'image/png',
        size_bytes: 9001,
        action: 'upsert',
      },
    });
    store.openProposalFileTab({
      id: 'proposal:prp_2:intro.tex',
      proposalId: 'prp_2',
      proposalTitle: 'Tighten intro',
      filePath: 'intro.tex',
      kind: 'text',
      changeKind: 'modified',
    });

    state = useWorkspaceStore.getState();
    expect(state.openProposalTabs).toHaveLength(3);
    expect(state.activeProposalTabId).toBe('proposal:prp_2:intro.tex');

    // Selecting a canonical file clears activeProposalTabId without closing virtual tabs
    store.openFile('file_main');
    state = useWorkspaceStore.getState();
    expect(state.activeFileId).toBe('file_main');
    expect(state.activeProposalTabId).toBeNull();
    expect(state.openProposalTabs).toHaveLength(3);

    // Closing a single virtual tab removes only that tab
    store.closeProposalFileTab('proposal:prp_1:results.tex');
    state = useWorkspaceStore.getState();
    expect(state.openProposalTabs.map((t) => t.id)).toEqual([
      'proposal:prp_1:figures/plot.png',
      'proposal:prp_2:intro.tex',
    ]);

    // Closing all tabs for prp_1 removes remaining prp_1 tab and preserves prp_2
    store.openProposalFileTab({
      id: 'proposal:prp_1:figures/plot.png',
      proposalId: 'prp_1',
      proposalTitle: 'Add results section (v2)',
      filePath: 'figures/plot.png',
      kind: 'asset',
      changeKind: 'added',
    });
    expect(useWorkspaceStore.getState().activeProposalTabId).toBe('proposal:prp_1:figures/plot.png');

    store.closeProposalTabsForProposal('prp_1');
    state = useWorkspaceStore.getState();
    expect(state.openProposalTabs.map((t) => t.id)).toEqual(['proposal:prp_2:intro.tex']);
    expect(state.activeProposalTabId).toBe('proposal:prp_2:intro.tex');

    // Clean up remaining test tab -> activeProposalTabId clears to null
    store.closeProposalTabsForProposal('prp_2');
    state = useWorkspaceStore.getState();
    expect(state.openProposalTabs).toHaveLength(0);
    expect(state.activeProposalTabId).toBeNull();
  });

  it('clamps, persists, and rehydrates terminalDock (left/bottom/right/float), terminalSideWidth, and terminalFloatRect', async () => {
    const memoryStorage = createMemoryStorage();
    (globalThis as { localStorage?: Storage }).localStorage = memoryStorage;

    expect(clampTerminalSideWidth(120)).toBe(TERMINAL_SIDE_WIDTH_MIN);
    expect(clampTerminalSideWidth(1200)).toBe(TERMINAL_SIDE_WIDTH_MAX);
    expect(clampTerminalSideWidth(Number.NaN)).toBe(TERMINAL_SIDE_WIDTH_DEFAULT);

    const clampedRect = clampTerminalFloatRect(
      { x: -50, y: 2000, width: 100, height: 90 },
      { width: 1000, height: 700 },
    );
    expect(clampedRect.width).toBe(TERMINAL_FLOAT_WIDTH_MIN);
    expect(clampedRect.height).toBe(TERMINAL_FLOAT_HEIGHT_MIN);
    expect(clampedRect.x).toBe(8);
    expect(clampedRect.y).toBe(700 - TERMINAL_FLOAT_HEIGHT_MIN - 8);

    const store = useWorkspaceStore.getState();
    store.setTerminalDock('right');
    store.setTerminalSideWidth(460);
    store.setTerminalDock('float');
    store.setTerminalFloatRect({ x: 140, y: 120, width: 680, height: 420 });

    const raw = memoryStorage.getItem('colatex-workspace-v1');
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!) as {
      state: {
        terminalDock: string;
        terminalSideWidth: number;
        terminalFloatRect: { x: number; y: number; width: number; height: number };
      };
    };
    expect(parsed.state.terminalDock).toBe('float');
    expect(parsed.state.terminalSideWidth).toBe(460);
    expect(parsed.state.terminalFloatRect).toEqual({ x: 140, y: 120, width: 680, height: 420 });

    // Rehydrate out-of-range + valid dock values from localStorage
    memoryStorage.setItem(
      'colatex-workspace-v1',
      JSON.stringify({
        state: {
          terminalDock: 'left',
          terminalSideWidth: 9999,
          terminalFloatRect: { x: -20, y: -10, width: 100, height: 50 },
        },
        version: 0,
      }),
    );

    await useWorkspaceStore.persist.rehydrate();
    const rehydrated = useWorkspaceStore.getState();
    expect(rehydrated.terminalDock).toBe('left');
    expect(rehydrated.terminalSideWidth).toBe(TERMINAL_SIDE_WIDTH_MAX);
    expect(rehydrated.terminalFloatRect.width).toBe(TERMINAL_FLOAT_WIDTH_MIN);
    expect(rehydrated.terminalFloatRect.height).toBe(TERMINAL_FLOAT_HEIGHT_MIN);
    expect(rehydrated.terminalFloatRect.x).toBe(8);
    expect(rehydrated.terminalFloatRect.y).toBe(8);

    // Reset back to default bottom dock for clean test isolation
    store.setTerminalDock('bottom');
    store.setTerminalSideWidth(TERMINAL_SIDE_WIDTH_DEFAULT);
    store.resetTerminalFloatRect();
  });
});
