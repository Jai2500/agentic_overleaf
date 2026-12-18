import { Text } from '@codemirror/state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  docHasJumpTarget,
  normalizeJumpTarget,
  resolveClampedJumpPosition,
  scheduleHydrationAwareEditorJump,
  type EditorJumpProviderLike,
  type EditorJumpTargetPos,
  type EditorJumpYTextLike,
} from '../src/editor/editorJump';
import { useWorkspaceStore } from '../src/stores/workspaceStore';

function createFakeProvider(initialSynced = false) {
  const listeners = new Set<(payload?: { state?: boolean }) => void>();
  const provider: EditorJumpProviderLike & {
    listenerCount: () => number;
    emitSynced: (payload?: { state?: boolean }) => void;
  } = {
    isSynced: initialSynced,
    on: (_event, handler) => {
      listeners.add(handler);
    },
    off: (_event, handler) => {
      listeners.delete(handler);
    },
    listenerCount: () => listeners.size,
    emitSynced: (payload) => {
      if (!payload || payload.state !== false) {
        provider.isSynced = true;
      }
      for (const fn of Array.from(listeners)) {
        fn(payload);
      }
    },
  };
  return provider;
}

function createFakeYText() {
  const listeners = new Set<() => void>();
  const ytext: EditorJumpYTextLike & {
    listenerCount: () => number;
    emitChange: () => void;
  } = {
    observe: (handler) => {
      listeners.add(handler);
    },
    unobserve: (handler) => {
      listeners.delete(handler);
    },
    listenerCount: () => listeners.size,
    emitChange: () => {
      for (const fn of Array.from(listeners)) {
        fn();
      }
    },
  };
  return ytext;
}

function createManualFrameQueue() {
  let nextId = 1;
  const queue = new Map<number, () => void>();
  return {
    scheduleFrame: (cb: () => void) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    },
    cancelFrame: (id: number) => {
      queue.delete(id);
    },
    flushAll: () => {
      const entries = Array.from(queue.entries());
      queue.clear();
      for (const [, cb] of entries) {
        cb();
      }
    },
    pendingCount: () => queue.size,
  };
}

describe('editorJump (hydration-aware SyncTeX / presence / link jumping)', () => {
  afterEach(() => {
    vi.useRealTimers();
    useWorkspaceStore.getState().clearEditorJump();
  });

  it('normalizes targets, checks readiness, and computes exact clamped positions', () => {
    expect(normalizeJumpTarget(Number.NaN, -3)).toEqual({ rawLine: 1, rawColumn: 1 });
    expect(normalizeJumpTarget(12.8, 5.4)).toEqual({ rawLine: 12, rawColumn: 5 });

    const empty = Text.of(['']);
    expect(docHasJumpTarget(empty, 1, 1)).toBe(false);

    const doc = Text.of(['first', 'second line', 'third']);
    expect(docHasJumpTarget(doc, 2, 7)).toBe(true);
    expect(docHasJumpTarget(doc, 2, 50)).toBe(false);
    expect(docHasJumpTarget(doc, 4, 1)).toBe(false);

    // Line 2 starts at offset 6 ("first\n" = 6 chars); column 7 -> 6 + 6 = 12
    expect(resolveClampedJumpPosition(doc, 2, 7)).toEqual({ lineNum: 2, pos: 12 });
    // Clamps line beyond doc.lines to last line and col beyond line length to line.to
    expect(resolveClampedJumpPosition(doc, 99, 99)).toEqual({
      lineNum: 3,
      pos: doc.line(3).to,
    });
  });

  it('executes immediately when provider is already synced (even if shorter than target)', () => {
    const doc = Text.of(['Line 1', 'Line 2']);
    const provider = createFakeProvider(true);
    const ytext = createFakeYText();
    const frames = createManualFrameQueue();
    const executed: EditorJumpTargetPos[] = [];

    const cleanup = scheduleHydrationAwareEditorJump({
      line: 10,
      column: 4,
      getDoc: () => doc,
      isStillValid: () => true,
      provider,
      ytext,
      onExecute: (t) => executed.push(t),
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
    });

    expect(executed).toEqual([{ lineNum: 2, pos: doc.line(2).from + 3 }]);
    expect(provider.listenerCount()).toBe(0);
    expect(ytext.listenerCount()).toBe(0);
    cleanup();
  });

  it('waits on empty newly opened file until Yjs hydrates target line/col, then jumps cleanly', () => {
    let currentDoc = Text.of(['']);
    const provider = createFakeProvider(false);
    const ytext = createFakeYText();
    const frames = createManualFrameQueue();
    const executed: EditorJumpTargetPos[] = [];

    const cleanup = scheduleHydrationAwareEditorJump({
      line: 4,
      column: 6,
      getDoc: () => currentDoc,
      isStillValid: () => true,
      provider,
      ytext,
      onExecute: (t) => executed.push(t),
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
    });

    // Must NOT clamp to line 1 while empty and unsynced
    expect(executed).toEqual([]);
    expect(provider.listenerCount()).toBe(1);
    expect(ytext.listenerCount()).toBe(1);

    // Simulate Hocuspocus/yCollab delivering the full file into Y.Text -> EditorView
    currentDoc = Text.of(['\\section{Intro}', 'Line two', 'Line three', '\\label{thm:main}', 'End']);
    ytext.emitChange();
    // Waiting for rAF so yCollab finishes updating EditorView.state.doc
    expect(executed).toEqual([]);
    frames.flushAll();

    expect(executed).toEqual([{ lineNum: 4, pos: currentDoc.line(4).from + 5 }]);
    // All listeners cleaned up after idempotent execution
    expect(provider.listenerCount()).toBe(0);
    expect(ytext.listenerCount()).toBe(0);

    // Subsequent synced event never re-executes
    provider.emitSynced({ state: true });
    frames.flushAll();
    expect(executed).toHaveLength(1);
    cleanup();
  });

  it('waits for synced when hydrated file is shorter than target line, then clamps cleanly', () => {
    let currentDoc = Text.of(['']);
    const provider = createFakeProvider(false);
    const ytext = createFakeYText();
    const frames = createManualFrameQueue();
    const executed: EditorJumpTargetPos[] = [];

    scheduleHydrationAwareEditorJump({
      line: 50,
      column: 1,
      getDoc: () => currentDoc,
      isStillValid: () => true,
      provider,
      ytext,
      onExecute: (t) => executed.push(t),
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
    });

    // Partial/short content arrives before provider marks synced -> still waits
    currentDoc = Text.of(['One', 'Two', 'Three']);
    ytext.emitChange();
    frames.flushAll();
    expect(executed).toEqual([]);

    // Non-synced status event (`state: false`) does not trigger premature clamp
    provider.emitSynced({ state: false });
    frames.flushAll();
    expect(executed).toEqual([]);

    // Provider finishes syncing -> clamps to line 3
    provider.emitSynced({ state: true });
    frames.flushAll();
    expect(executed).toEqual([{ lineNum: 3, pos: currentDoc.line(3).from }]);
    expect(provider.listenerCount()).toBe(0);
    expect(ytext.listenerCount()).toBe(0);
  });

  it('supports offline IndexedDB hydration via idb.whenSynced without waiting for server sync', async () => {
    let currentDoc = Text.of(['']);
    const provider = createFakeProvider(false);
    const ytext = createFakeYText();
    const frames = createManualFrameQueue();
    const executed: EditorJumpTargetPos[] = [];

    let resolveIdb!: () => void;
    const whenSynced = new Promise<void>((resolve) => {
      resolveIdb = resolve;
    });

    scheduleHydrationAwareEditorJump({
      line: 3,
      column: 2,
      getDoc: () => currentDoc,
      isStillValid: () => true,
      provider,
      ytext,
      idb: { synced: false, whenSynced },
      onExecute: (t) => executed.push(t),
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
    });

    expect(executed).toEqual([]);

    // IDB finishes hydrating doc offline while Hocuspocus stays unsynced
    currentDoc = Text.of(['Alpha', 'Beta', 'Gamma']);
    resolveIdb();
    await whenSynced;
    // Allow .then() microtask to schedule the rAF
    await Promise.resolve();
    frames.flushAll();

    expect(executed).toEqual([{ lineNum: 3, pos: currentDoc.line(3).from + 1 }]);
    expect(provider.listenerCount()).toBe(0);
    expect(ytext.listenerCount()).toBe(0);
  });

  it('falls back safely after timeout when server is unreachable and stays strictly idempotent', () => {
    vi.useFakeTimers();
    const currentDoc = Text.of(['']);
    const provider = createFakeProvider(false);
    const ytext = createFakeYText();
    const frames = createManualFrameQueue();
    const executed: EditorJumpTargetPos[] = [];

    scheduleHydrationAwareEditorJump({
      line: 25,
      column: 4,
      getDoc: () => currentDoc,
      isStillValid: () => true,
      provider,
      ytext,
      onExecute: (t) => executed.push(t),
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
      timeoutMs: 4000,
    });

    vi.advanceTimersByTime(3999);
    expect(executed).toEqual([]);

    vi.advanceTimersByTime(1);
    expect(executed).toEqual([{ lineNum: 1, pos: 0 }]);
    expect(provider.listenerCount()).toBe(0);
    expect(ytext.listenerCount()).toBe(0);

    // Late sync never re-fires
    provider.emitSynced({ state: true });
    frames.flushAll();
    expect(executed).toHaveLength(1);
  });

  it('cancels cleanly when superseded by a newer jump nonce or effect cleanup', () => {
    let currentDoc = Text.of(['']);
    let valid = true;
    const provider = createFakeProvider(false);
    const ytext = createFakeYText();
    const frames = createManualFrameQueue();
    const executed: EditorJumpTargetPos[] = [];

    const cleanup = scheduleHydrationAwareEditorJump({
      line: 3,
      column: 1,
      getDoc: () => currentDoc,
      isStillValid: () => valid,
      provider,
      ytext,
      onExecute: (t) => executed.push(t),
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
    });

    // Hydration arrives, rAF queued, then a newer jump supersedes this nonce before rAF fires
    currentDoc = Text.of(['L1', 'L2', 'L3']);
    ytext.emitChange();
    expect(frames.pendingCount()).toBe(1);

    valid = false;
    frames.flushAll();
    expect(executed).toEqual([]);
    expect(provider.listenerCount()).toBe(0);
    expect(ytext.listenerCount()).toBe(0);

    // Also verify explicit cleanup cancels pending rAF and detaches listeners
    const provider2 = createFakeProvider(false);
    const ytext2 = createFakeYText();
    const cleanup2 = scheduleHydrationAwareEditorJump({
      line: 10,
      column: 1,
      getDoc: () => Text.of(['']),
      isStillValid: () => true,
      provider: provider2,
      ytext: ytext2,
      onExecute: (t) => executed.push(t),
      scheduleFrame: frames.scheduleFrame,
      cancelFrame: frames.cancelFrame,
    });
    ytext2.emitChange();
    expect(frames.pendingCount()).toBe(1);
    cleanup2();
    expect(frames.pendingCount()).toBe(0);
    expect(provider2.listenerCount()).toBe(0);
    expect(ytext2.listenerCount()).toBe(0);
    cleanup();
  });

  it('workspaceStore.clearEditorJump(nonce) clears only when nonce matches', () => {
    const store = useWorkspaceStore.getState();
    store.jumpToEditorLine('a.tex', 10, 1);
    const firstNonce = useWorkspaceStore.getState().pendingEditorJump!.nonce;

    store.jumpToEditorLine('b.tex', 25, 3);
    const secondNonce = useWorkspaceStore.getState().pendingEditorJump!.nonce;
    expect(secondNonce).not.toBe(firstNonce);

    // Stale nonce must NOT clear the newer jump
    store.clearEditorJump(firstNonce);
    expect(useWorkspaceStore.getState().pendingEditorJump?.filePath).toBe('b.tex');
    expect(useWorkspaceStore.getState().pendingEditorJump?.nonce).toBe(secondNonce);

    // Matching nonce clears it cleanly
    store.clearEditorJump(secondNonce);
    expect(useWorkspaceStore.getState().pendingEditorJump).toBeNull();
  });
});
