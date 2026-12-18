import type { Text } from '@codemirror/state';

export const DEFAULT_EDITOR_JUMP_TIMEOUT_MS = 4000;

export interface EditorJumpProviderLike {
  isSynced: boolean;
  on: (event: 'synced', handler: (payload?: { state?: boolean }) => void) => void;
  off: (event: 'synced', handler: (payload?: { state?: boolean }) => void) => void;
}

export interface EditorJumpIdbLike {
  synced?: boolean;
  whenSynced?: Promise<unknown>;
}

export interface EditorJumpYTextLike {
  observe: (handler: () => void) => void;
  unobserve: (handler: () => void) => void;
}

export interface EditorJumpTargetPos {
  lineNum: number;
  pos: number;
}

export interface ScheduleEditorJumpParams {
  line: number;
  column: number;
  getDoc: () => Text | null;
  isStillValid: () => boolean;
  provider: EditorJumpProviderLike;
  ytext: EditorJumpYTextLike;
  idb?: EditorJumpIdbLike | null;
  onExecute: (target: EditorJumpTargetPos) => void;
  scheduleFrame?: (cb: () => void) => number;
  cancelFrame?: (id: number) => void;
  timeoutMs?: number;
}

export function normalizeJumpTarget(
  line: number,
  column: number,
): { rawLine: number; rawColumn: number } {
  const rawLine =
    typeof line === 'number' && Number.isFinite(line) ? Math.max(1, Math.floor(line)) : 1;
  const rawColumn =
    typeof column === 'number' && Number.isFinite(column) ? Math.max(1, Math.floor(column)) : 1;
  return { rawLine, rawColumn };
}

/**
 * Returns `true` when `doc` is already non-empty and contains the requested
 * 1-based `rawLine` and `rawColumn` without needing to clamp prematurely.
 */
export function docHasJumpTarget(doc: Text, rawLine: number, rawColumn: number): boolean {
  if (doc.length === 0) return false;
  if (doc.lines < rawLine) return false;
  if (rawColumn <= 1) return true;
  return doc.line(rawLine).length >= rawColumn - 1;
}

/**
 * Resolves a 1-based `(rawLine, rawColumn)` into a clamped 1-based `lineNum`
 * and 0-based document character offset `pos`.
 */
export function resolveClampedJumpPosition(
  doc: Text,
  rawLine: number,
  rawColumn: number,
): EditorJumpTargetPos {
  const lineNum = Math.max(1, Math.min(rawLine, doc.lines));
  const line = doc.line(lineNum);
  const pos = Math.min(line.to, line.from + Math.max(0, rawColumn - 1));
  return { lineNum, pos };
}

/**
 * Hydration-aware editor jump coordinator for newly opened Yjs-backed files.
 *
 * - Executes immediately when `provider.isSynced` is already true, OR when the
 *   editor document is non-empty and already contains the target line & column.
 * - Otherwise waits cleanly for `ytext` updates, Hocuspocus `synced`, offline
 *   IndexedDB `whenSynced`, or a fallback timeout — coalescing updates onto
 *   `requestAnimationFrame` so `yCollab` finishes applying its transaction to
 *   `EditorView.state.doc` first.
 * - Strictly idempotent and returns a cleanup callback that detaches all
 *   listeners, timers, and pending animation frames.
 */
export function scheduleHydrationAwareEditorJump(
  params: ScheduleEditorJumpParams,
): () => void {
  const {
    line,
    column,
    getDoc,
    isStillValid,
    provider,
    ytext,
    idb,
    onExecute,
    timeoutMs = DEFAULT_EDITOR_JUMP_TIMEOUT_MS,
  } = params;

  const scheduleFrame: (cb: () => void) => number =
    params.scheduleFrame ??
    ((cb) =>
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(cb)
        : (setTimeout(cb, 0) as unknown as number));

  const cancelFrame: (id: number) => void =
    params.cancelFrame ??
    ((id) => {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(id);
      } else {
        clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
      }
    });

  const { rawLine, rawColumn } = normalizeJumpTarget(line, column);

  let cancelled = false;
  let executed = false;
  let subscribed = false;
  let pendingRafId: number | null = null;
  let pendingAllowClamp = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const onYTextChange = () => {
    scheduleCheck(false);
  };

  const onSynced = (payload?: { state?: boolean }) => {
    if (!payload || payload.state !== false) {
      scheduleCheck(true);
    }
  };

  const teardownListeners = () => {
    if (subscribed) {
      subscribed = false;
      ytext.unobserve(onYTextChange);
      provider.off('synced', onSynced);
    }
    if (pendingRafId !== null) {
      cancelFrame(pendingRafId);
      pendingRafId = null;
    }
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const tryExecute = (allowClamp: boolean): boolean => {
    if (cancelled || executed) return false;
    if (!isStillValid()) {
      cancelled = true;
      teardownListeners();
      return false;
    }
    const doc = getDoc();
    if (!doc) return false;

    const ready = allowClamp || provider.isSynced || docHasJumpTarget(doc, rawLine, rawColumn);
    if (!ready) return false;

    executed = true;
    teardownListeners();
    const target = resolveClampedJumpPosition(doc, rawLine, rawColumn);
    onExecute(target);
    return true;
  };

  const scheduleCheck = (allowClamp: boolean) => {
    if (cancelled || executed) return;
    if (allowClamp) {
      pendingAllowClamp = true;
    }
    if (pendingRafId !== null) return;
    pendingRafId = scheduleFrame(() => {
      pendingRafId = null;
      const clamp = pendingAllowClamp;
      pendingAllowClamp = false;
      tryExecute(clamp);
    });
  };

  // Fast path: already synced or document already contains target line/column
  if (tryExecute(false)) {
    return () => {
      cancelled = true;
    };
  }

  // Hydration wait path
  subscribed = true;
  ytext.observe(onYTextChange);
  provider.on('synced', onSynced);

  // Guard against sync completing right before listener registration
  if (provider.isSynced) {
    scheduleCheck(true);
  }

  if (idb?.whenSynced) {
    void Promise.resolve(idb.whenSynced)
      .then(() => {
        if (!cancelled && !executed) {
          scheduleCheck(false);
        }
      })
      .catch(() => {
        // Ignore IndexedDB hydration errors; Hocuspocus / fallback timeout will resolve
      });
  }

  fallbackTimer = setTimeout(() => {
    fallbackTimer = null;
    tryExecute(true);
  }, timeoutMs);

  return () => {
    cancelled = true;
    teardownListeners();
  };
}
