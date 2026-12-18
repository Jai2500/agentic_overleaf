import { createPrefixedId, type ProjectEvent, type ProjectEventType } from '@colatex/shared';
import type { SqliteStore } from './sqlite.js';

export type ProjectEventListener = (event: ProjectEvent) => void;

export function sanitizeProjectEventForClient<T extends { payload?: Record<string, unknown> }>(
  ev: T,
): T {
  if (!ev.payload || !Object.prototype.hasOwnProperty.call(ev.payload, 'visible_to_principal_ids')) {
    return ev;
  }
  const { visible_to_principal_ids: _ignored, ...restPayload } = ev.payload;
  return { ...ev, payload: restPayload };
}

const formattedSseFrameCache = new WeakMap<ProjectEvent, string>();

/**
 * Format an SSE wire frame (`id: ...\ndata: ...\n\n`) once per published `ProjectEvent`
 * (with `visible_to_principal_ids` stripped) so fan-out across N subscribers avoids N × JSON.stringify.
 * Callers MUST still enforce per-subscriber `visible_to_principal_ids` checks before writing!
 */
export function formatProjectEventSseFrame(event: ProjectEvent): string {
  let cached = formattedSseFrameCache.get(event);
  if (cached === undefined) {
    cached = `id: ${event.seq}\ndata: ${JSON.stringify(sanitizeProjectEventForClient(event))}\n\n`;
    formattedSseFrameCache.set(event, cached);
  }
  return cached;
}

export interface PendingWakeup {
  id: string;
  threadId: string;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Persistent, monotonically sequenced per-project Realtime Event Bus.
 * Supports replay via `after_seq` / `Last-Event-ID`, live SSE/WS subscribers,
 * and Human Priority Interception cancellation of queued agent wakeups.
 */
export class RealtimeEventBus {
  private readonly sqlite: SqliteStore;
  private readonly listeners = new Map<string, Set<ProjectEventListener>>();
  private readonly pendingThreadWakeups = new Map<string, Set<PendingWakeup>>();
  private readonly pendingDiagnosticTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(sqlite: SqliteStore) {
    this.sqlite = sqlite;
  }

  publish(input: {
    projectId: string;
    type:
      | ProjectEventType
      | 'agent.updated'
      | 'member.updated'
      | 'project.updated'
      | 'comment.updated'
      | 'discussion.updated';
    actorPrincipalId: string;
    payload: Record<string, unknown>;
    mentions?: string[];
  }): ProjectEvent {
    const event = this.sqlite.insertProjectEvent({
      id: createPrefixedId('evt'),
      project_id: input.projectId,
      type: input.type as ProjectEventType,
      actor_principal_id: input.actorPrincipalId,
      payload: input.payload,
      mentions: input.mentions ?? [],
      created_at: new Date().toISOString(),
    });

    const projectListeners = this.listeners.get(input.projectId);
    if (projectListeners && projectListeners.size > 0) {
      // Pre-format SSE wire payload once per published event when live subscribers exist
      formatProjectEventSseFrame(event);
      for (const listener of projectListeners) {
        try {
          listener(event);
        } catch {
          // Never let one broken subscriber disrupt delivery to others
        }
      }
    }

    return event;
  }

  replay(projectId: string, afterSeq: number, limit = 200): ProjectEvent[] {
    return this.sqlite.listProjectEventsAfter(projectId, afterSeq, limit);
  }

  subscribe(projectId: string, listener: ProjectEventListener): () => void {
    let set = this.listeners.get(projectId);
    if (!set) {
      set = new Set();
      this.listeners.set(projectId, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(projectId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(projectId);
      }
    };
  }

  /**
   * Schedule a debounced/queued wakeup on a discussion thread that can be cancelled
   * immediately by Human Priority Interception.
   */
  scheduleThreadWakeup(threadId: string, delayMs: number, fn: () => void): string {
    const id = createPrefixedId('evt');
    const wakeup: PendingWakeup = {
      id,
      threadId,
      timer: setTimeout(() => {
        this.pendingThreadWakeups.get(threadId)?.delete(wakeup);
        fn();
      }, delayMs),
    };
    let set = this.pendingThreadWakeups.get(threadId);
    if (!set) {
      set = new Set();
      this.pendingThreadWakeups.set(threadId, set);
    }
    set.add(wakeup);
    return id;
  }

  /**
   * Human Priority Interception: immediately cancels any queued/pending agent wakeups
   * for `threadId` and returns the count of cancelled wakeups.
   */
  cancelThreadWakeups(threadId: string): number {
    const set = this.pendingThreadWakeups.get(threadId);
    if (!set || set.size === 0) return 0;
    let count = 0;
    for (const w of set) {
      clearTimeout(w.timer);
      count += 1;
    }
    set.clear();
    this.pendingThreadWakeups.delete(threadId);
    return count;
  }

  getPendingThreadWakeupCount(threadId: string): number {
    return this.pendingThreadWakeups.get(threadId)?.size ?? 0;
  }

  scheduleDiagnosticStormTimer(projectId: string, delayMs: number, fn: () => void): void {
    this.cancelDiagnosticStormTimer(projectId);
    const timer = setTimeout(() => {
      this.pendingDiagnosticTimers.delete(projectId);
      fn();
    }, delayMs);
    this.pendingDiagnosticTimers.set(projectId, timer);
  }

  cancelDiagnosticStormTimer(projectId: string): void {
    const existing = this.pendingDiagnosticTimers.get(projectId);
    if (existing) {
      clearTimeout(existing);
      this.pendingDiagnosticTimers.delete(projectId);
    }
  }

  close(): void {
    for (const set of this.pendingThreadWakeups.values()) {
      for (const w of set) clearTimeout(w.timer);
    }
    this.pendingThreadWakeups.clear();
    for (const timer of this.pendingDiagnosticTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingDiagnosticTimers.clear();
    this.listeners.clear();
  }
}
