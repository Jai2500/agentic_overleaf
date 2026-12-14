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
  clampLeftPaneWidth,
  clampPdfSplitPercent,
  clampRightDrawerWidth,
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
});
