import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_COLLAPSED_COMMENT_THREADS,
  sanitizeCollapsedCommentThreadIds,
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

describe('workspaceStore comment collapse, jump nonce, and drawer actions', () => {
  beforeEach(() => {
    (globalThis as { localStorage?: Storage }).localStorage = createMemoryStorage();
    useWorkspaceStore.setState({
      drawerOpen: false,
      activeDrawerTab: 'proposals',
      activeCommentThreadId: null,
      commentJumpNonce: 0,
      lastHandledCommentJumpNonce: 0,
      collapsedCommentThreadIds: {},
    });
  });

  afterEach(() => {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  });

  it('sanitizes collapsedCommentThreadIds against prototype pollution, non-boolean values, and caps to 500 entries', () => {
    expect(sanitizeCollapsedCommentThreadIds(null)).toEqual({});
    expect(sanitizeCollapsedCommentThreadIds(['thr_1'])).toEqual({});
    expect(sanitizeCollapsedCommentThreadIds('thr_1')).toEqual({});

    const raw = JSON.parse(
      '{"__proto__":true,"constructor":true,"prototype":true,"":true,"thr_valid":true,"thr_false":false,"thr_num":1}',
    ) as unknown;
    const sanitized = sanitizeCollapsedCommentThreadIds(raw);
    expect(Object.keys(sanitized)).toEqual(['thr_valid']);
    expect(sanitized.thr_valid).toBe(true);

    // Cap to MAX_COLLAPSED_COMMENT_THREADS (500) most recent entries
    const oversized: Record<string, boolean> = {};
    for (let i = 0; i < MAX_COLLAPSED_COMMENT_THREADS + 25; i += 1) {
      oversized[`thr_${i}`] = true;
    }
    const capped = sanitizeCollapsedCommentThreadIds(oversized);
    const cappedKeys = Object.keys(capped);
    expect(cappedKeys).toHaveLength(MAX_COLLAPSED_COMMENT_THREADS);
    expect(cappedKeys[0]).toBe('thr_25');
    expect(cappedKeys[cappedKeys.length - 1]).toBe(`thr_${MAX_COLLAPSED_COMMENT_THREADS + 24}`);
  });

  it('toggles, sets, caps on write, and persists collapsedCommentThreadIds across rehydration', async () => {
    const store = useWorkspaceStore.getState();

    store.toggleCommentThreadCollapsed('thr_a');
    expect(useWorkspaceStore.getState().collapsedCommentThreadIds).toEqual({ thr_a: true });

    // Reject forbidden keys
    store.toggleCommentThreadCollapsed('__proto__');
    store.setCommentThreadCollapsed('constructor', true);
    expect(Object.keys(useWorkspaceStore.getState().collapsedCommentThreadIds)).toEqual(['thr_a']);

    // Toggle off removes the key cleanly
    store.toggleCommentThreadCollapsed('thr_a');
    expect(useWorkspaceStore.getState().collapsedCommentThreadIds).toEqual({});

    // Set true -> persists -> rehydrates cleanly
    store.setCommentThreadCollapsed('thr_persisted', true);
    expect(useWorkspaceStore.getState().collapsedCommentThreadIds).toEqual({
      thr_persisted: true,
    });

    const rawPersisted = globalThis.localStorage?.getItem('colatex-workspace-v1');
    expect(rawPersisted).toBeTruthy();
    const parsed = JSON.parse(rawPersisted!) as {
      state: { collapsedCommentThreadIds?: Record<string, boolean>; lastHandledCommentJumpNonce?: number };
    };
    expect(parsed.state.collapsedCommentThreadIds).toEqual({ thr_persisted: true });
    // lastHandledCommentJumpNonce must NOT be persisted
    expect(parsed.state.lastHandledCommentJumpNonce).toBeUndefined();

    // Reset in-memory state, restore persisted snapshot, and rehydrate from localStorage
    useWorkspaceStore.setState({ collapsedCommentThreadIds: {} });
    globalThis.localStorage?.setItem('colatex-workspace-v1', rawPersisted!);
    await useWorkspaceStore.persist.rehydrate();
    expect(useWorkspaceStore.getState().collapsedCommentThreadIds).toEqual({
      thr_persisted: true,
    });

    // Rehydrating tampered localStorage sanitizes collapsedCommentThreadIds & ignores lastHandledCommentJumpNonce
    globalThis.localStorage?.setItem(
      'colatex-workspace-v1',
      JSON.stringify({
        version: 2,
        state: {
          collapsedCommentThreadIds: JSON.parse(
            '{"__proto__":true,"constructor":true,"thr_clean":true,"thr_bad":false}',
          ),
          lastHandledCommentJumpNonce: 999,
        },
      }),
    );
    await useWorkspaceStore.persist.rehydrate();
    expect(useWorkspaceStore.getState().collapsedCommentThreadIds).toEqual({
      thr_clean: true,
    });
    expect(useWorkspaceStore.getState().lastHandledCommentJumpNonce).toBe(0);

    // Write cap enforces MAX_COLLAPSED_COMMENT_THREADS
    for (let i = 0; i < MAX_COLLAPSED_COMMENT_THREADS + 10; i += 1) {
      useWorkspaceStore.getState().setCommentThreadCollapsed(`thr_cap_${i}`, true);
    }
    const afterCapKeys = Object.keys(useWorkspaceStore.getState().collapsedCommentThreadIds);
    expect(afterCapKeys).toHaveLength(MAX_COLLAPSED_COMMENT_THREADS);
    expect(afterCapKeys).not.toContain('thr_persisted');
    expect(afterCapKeys[afterCapKeys.length - 1]).toBe(
      `thr_cap_${MAX_COLLAPSED_COMMENT_THREADS + 9}`,
    );
  });

  it('tracks lastHandledCommentJumpNonce monotonically across drawer close/reopen and resets on project switch', () => {
    const store = useWorkspaceStore.getState();

    // Jump to thr_1 -> increments commentJumpNonce to 1
    store.openCommentThreadInDrawer('thr_1');
    expect(useWorkspaceStore.getState().commentJumpNonce).toBe(1);
    expect(useWorkspaceStore.getState().lastHandledCommentJumpNonce).toBe(0);

    // Panel handles jump #1
    store.markCommentJumpHandled(1);
    expect(useWorkspaceStore.getState().lastHandledCommentJumpNonce).toBe(1);

    // Monotonic guard: older nonce cannot decrease lastHandledCommentJumpNonce
    store.markCommentJumpHandled(0);
    expect(useWorkspaceStore.getState().lastHandledCommentJumpNonce).toBe(1);

    // User collapses thr_1, closes drawer, reopens drawer -> commentJumpNonce <= lastHandledCommentJumpNonce
    store.setCommentThreadCollapsed('thr_1', true);
    store.closeDrawer();
    store.openDrawerTab('comments');
    expect(useWorkspaceStore.getState().commentJumpNonce).toBe(1);
    expect(useWorkspaceStore.getState().lastHandledCommentJumpNonce).toBe(1);
    expect(useWorkspaceStore.getState().collapsedCommentThreadIds.thr_1).toBe(true);

    // Switching projects resets both commentJumpNonce and lastHandledCommentJumpNonce cleanly
    store.setActiveProjectId('prj_next');
    expect(useWorkspaceStore.getState().commentJumpNonce).toBe(0);
    expect(useWorkspaceStore.getState().lastHandledCommentJumpNonce).toBe(0);
  });

  it('openDrawerTab is idempotent-open while toggleDrawerTab toggles closed on active tab', () => {
    const store = useWorkspaceStore.getState();

    // Closed -> openDrawerTab opens on comments
    store.openDrawerTab('comments');
    expect(useWorkspaceStore.getState().drawerOpen).toBe(true);
    expect(useWorkspaceStore.getState().activeDrawerTab).toBe('comments');

    // Calling openDrawerTab('comments') again MUST keep the drawer open (never close it!)
    store.openDrawerTab('comments');
    expect(useWorkspaceStore.getState().drawerOpen).toBe(true);
    expect(useWorkspaceStore.getState().activeDrawerTab).toBe('comments');

    // Switching tabs with openDrawerTab keeps drawer open
    store.openDrawerTab('proposals');
    expect(useWorkspaceStore.getState().drawerOpen).toBe(true);
    expect(useWorkspaceStore.getState().activeDrawerTab).toBe('proposals');

    // toggleDrawerTab on the active tab closes the drawer
    store.toggleDrawerTab('proposals');
    expect(useWorkspaceStore.getState().drawerOpen).toBe(false);
    expect(useWorkspaceStore.getState().activeDrawerTab).toBe('proposals');

    // toggleDrawerTab while closed reopens it
    store.toggleDrawerTab('proposals');
    expect(useWorkspaceStore.getState().drawerOpen).toBe(true);
    expect(useWorkspaceStore.getState().activeDrawerTab).toBe('proposals');

    // toggleDrawerTab on a different tab switches tabs and stays open
    store.toggleDrawerTab('comments');
    expect(useWorkspaceStore.getState().drawerOpen).toBe(true);
    expect(useWorkspaceStore.getState().activeDrawerTab).toBe('comments');
  });
});
