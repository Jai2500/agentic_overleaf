import * as Y from 'yjs';
import { IndexeddbPersistence } from 'y-indexeddb';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import {
  YJS_WS_PATH,
  fileDocKey,
  manifestDocKey,
  type Principal,
  type TextQuoteSelector,
} from '@colatex/shared';
import { getAuthToken } from '../api/client';
import { createTrackChangesUndoManager } from '../editor/trackChanges';

export interface AwarenessPresenceUser {
  clientId: number;
  principalId: string;
  kind: 'human' | 'agent';
  handle: string;
  displayName: string;
  ownerDisplayName?: string | null;
  color: string;
  colorLight: string;
  activeFileId?: string | null;
  activeFilePath?: string | null;
  activeSection?: string | null;
  cursorLine?: number | null;
  cursorCol?: number | null;
  status?: 'online' | 'working' | 'preempted';
}

export interface LocalAwarenessPatch {
  activeFileId?: string | null;
  activeFilePath?: string | null;
  activeSection?: string | null;
  cursorLine?: number | null;
  cursorCol?: number | null;
}

export interface PresenceJumpTarget {
  fileId: string;
  filePath: string;
  line: number;
  col: number;
}

export function resolvePresenceJumpTarget(
  user: Pick<AwarenessPresenceUser, 'activeFileId' | 'activeFilePath' | 'cursorLine' | 'cursorCol'>,
  files: ReadonlyArray<{
    id: string;
    path: string;
    kind?: 'text' | 'binary';
    deleted_at?: string | null;
  }>,
): PresenceJumpTarget | null {
  const activeFiles = files.filter((f) => !f.deleted_at);
  const byId = user.activeFileId
    ? activeFiles.find((f) => f.id === user.activeFileId) ?? null
    : null;
  const byPath =
    !byId && user.activeFilePath
      ? activeFiles.find((f) => f.path === user.activeFilePath) ?? null
      : null;
  const target = byId ?? byPath;
  if (!target || target.kind === 'binary') return null;

  const line =
    typeof user.cursorLine === 'number' && Number.isFinite(user.cursorLine) && user.cursorLine >= 1
      ? Math.floor(user.cursorLine)
      : 1;
  const col =
    typeof user.cursorCol === 'number' && Number.isFinite(user.cursorCol) && user.cursorCol >= 1
      ? Math.floor(user.cursorCol)
      : 1;

  return {
    fileId: target.id,
    filePath: target.path,
    line,
    col,
  };
}

export function formatPresenceTooltip(
  user: Pick<AwarenessPresenceUser, 'displayName' | 'activeFilePath' | 'cursorLine'>,
): string {
  if (user.activeFilePath) {
    const loc =
      typeof user.cursorLine === 'number' && Number.isFinite(user.cursorLine) && user.cursorLine >= 1
        ? `${user.activeFilePath}:${Math.floor(user.cursorLine)}`
        : user.activeFilePath;
    return `${user.displayName} — ${loc} (click to jump)`;
  }
  return `${user.displayName} (online)`;
}

export interface ManagedFileDoc {
  docKey: string;
  fileId: string;
  ydoc: Y.Doc;
  ytext: Y.Text;
  undoManager: Y.UndoManager;
  trackChangesUndoManager: Y.UndoManager;
  provider: HocuspocusProvider;
  idb: IndexeddbPersistence | null;
}

export type SyncConnectionState = 'connecting' | 'connected' | 'offline';

const trackedIndexedDbNames = new Set<string>();
const activeYjsManagers = new Set<ProjectYjsManager>();

export function buildScopedIndexedDbName(principalId: string, docKey: string): string {
  return `colatex:${principalId}:${docKey}`;
}

export function getTrackedIndexedDbNames(): string[] {
  return Array.from(trackedIndexedDbNames);
}

export function clearTrackedIndexedDbNames(): void {
  trackedIndexedDbNames.clear();
}

export async function destroyAllActiveYjsManagers(
  options?: { keepPrincipalId?: string | null },
): Promise<void> {
  const keepPrincipalId = options?.keepPrincipalId ?? null;
  const targets = Array.from(activeYjsManagers).filter(
    (mgr) => !keepPrincipalId || mgr.principal.id !== keepPrincipalId,
  );
  await Promise.allSettled(targets.map((mgr) => mgr.destroyAndClose()));
}

/**
 * Closes active Yjs IndexedDB handles and deletes cached `colatex:*` databases.
 * When `keepPrincipalId` is provided, purges other principals' DBs and legacy
 * unscoped `colatex:prj_*` DBs while leaving `colatex:<keepPrincipalId>:*` intact.
 */
export async function purgeColatexIndexedDbs(
  options?: { keepPrincipalId?: string | null },
): Promise<void> {
  const keepPrincipalId = options?.keepPrincipalId ?? null;
  await destroyAllActiveYjsManagers({ keepPrincipalId });

  if (typeof indexedDB === 'undefined') {
    if (!keepPrincipalId) clearTrackedIndexedDbNames();
    return;
  }

  const keepPrefix = keepPrincipalId ? `colatex:${keepPrincipalId}:` : null;
  const shouldDelete = (name: string): boolean => {
    if (!name.startsWith('colatex:')) return false;
    if (keepPrefix && name.startsWith(keepPrefix)) return false;
    return true;
  };

  const dbNames = new Set<string>();
  for (const name of trackedIndexedDbNames) {
    if (shouldDelete(name)) dbNames.add(name);
  }
  if (typeof indexedDB.databases === 'function') {
    try {
      const dbs = await indexedDB.databases();
      for (const db of dbs) {
        if (db.name && shouldDelete(db.name)) {
          dbNames.add(db.name);
        }
      }
    } catch {
      // Ignore browsers restricting indexedDB.databases()
    }
  }

  const deleteOne = (name: string): Promise<void> =>
    new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        trackedIndexedDbNames.delete(name);
        resolve();
      };
      const timer = setTimeout(done, 1500);
      try {
        const req = indexedDB.deleteDatabase(name);
        req.onsuccess = done;
        req.onerror = done;
        req.onblocked = done;
      } catch {
        done();
      }
    });

  await Promise.allSettled(Array.from(dbNames).map(deleteOne));
  if (!keepPrincipalId) {
    clearTrackedIndexedDbNames();
  }
}

function buildYjsWsUrl(): string {
  if (typeof window === 'undefined') {
    return `ws://127.0.0.1:8443${YJS_WS_PATH}`;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}${YJS_WS_PATH}`;
}

function lightenHex(hex: string): string {
  if (!hex.startsWith('#') || hex.length !== 7) return 'rgba(79, 70, 229, 0.2)';
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, 0.2)`;
}

/**
 * Domain 1 CRDT Manager:
 * Multiplexes `prj_<id>:manifest` and lazy per-file `prj_<id>:file:<file_id>` Y.Docs
 * over a single `HocuspocusProviderWebsocket` with `y-indexeddb` offline persistence.
 */
export class ProjectYjsManager {
  readonly projectId: string;
  readonly principal: Principal;
  private socket: HocuspocusProviderWebsocket;
  private manifestDoc: Y.Doc;
  private manifestProvider: HocuspocusProvider;
  private manifestIdb: IndexeddbPersistence | null = null;
  private fileDocs = new Map<string, ManagedFileDoc>();
  private trackChangesUndoDestroyers = new Map<string, () => void>();
  private connectionListeners = new Set<(state: SyncConnectionState) => void>();
  private presenceListeners = new Set<(users: AwarenessPresenceUser[]) => void>();
  private connectionState: SyncConnectionState = 'connecting';
  private lastLocalAwareness: Required<LocalAwarenessPatch> = {
    activeFileId: null,
    activeFilePath: null,
    activeSection: null,
    cursorLine: null,
    cursorCol: null,
  };
  private destroyed = false;
  private pendingSyncWaiters = new Set<() => void>();
  private handlePageUnload = (): void => {
    this.destroy();
  };

  constructor(projectId: string, principal: Principal) {
    this.projectId = projectId;
    this.principal = principal;

    const wsUrl = buildYjsWsUrl();
    this.socket = new HocuspocusProviderWebsocket({
      url: wsUrl,
      maxAttempts: 0,
      delay: 1000,
      maxDelay: 15_000,
    });

    const mKey = manifestDocKey(projectId);
    this.manifestDoc = new Y.Doc();
    if (typeof indexedDB !== 'undefined') {
      const dbName = buildScopedIndexedDbName(this.principal.id, mKey);
      trackedIndexedDbNames.add(dbName);
      this.manifestIdb = new IndexeddbPersistence(dbName, this.manifestDoc);
    }
    activeYjsManagers.add(this);

    this.manifestProvider = new HocuspocusProvider({
      websocketProvider: this.socket,
      name: mKey,
      document: this.manifestDoc,
      token: () => getAuthToken() ?? '',
      onStatus: ({ status }) => {
        const mapped: SyncConnectionState =
          status === 'connected' ? 'connected' : status === 'connecting' ? 'connecting' : 'offline';
        this.setConnectionState(mapped);
      },
      onAwarenessUpdate: () => {
        this.emitPresence();
      },
    });

    this.updateLocalAwareness({ activeFileId: null });

    if (typeof window !== 'undefined') {
      window.addEventListener('beforeunload', this.handlePageUnload);
      window.addEventListener('pagehide', this.handlePageUnload);
    }
  }

  getConnectionState(): SyncConnectionState {
    return this.connectionState;
  }

  subscribeConnection(listener: (state: SyncConnectionState) => void): () => void {
    this.connectionListeners.add(listener);
    listener(this.connectionState);
    return () => {
      this.connectionListeners.delete(listener);
    };
  }

  subscribePresence(listener: (users: AwarenessPresenceUser[]) => void): () => void {
    this.presenceListeners.add(listener);
    listener(this.getPresenceUsers());
    return () => {
      this.presenceListeners.delete(listener);
    };
  }

  private setConnectionState(state: SyncConnectionState): void {
    if (this.connectionState === state) return;
    this.connectionState = state;
    for (const listener of this.connectionListeners) {
      listener(state);
    }
  }

  private emitPresence(): void {
    const users = this.getPresenceUsers();
    for (const listener of this.presenceListeners) {
      listener(users);
    }
  }

  updateLocalAwareness(patch: LocalAwarenessPatch): void {
    this.lastLocalAwareness = {
      activeFileId:
        patch.activeFileId !== undefined ? patch.activeFileId : this.lastLocalAwareness.activeFileId,
      activeFilePath:
        patch.activeFilePath !== undefined
          ? patch.activeFilePath
          : this.lastLocalAwareness.activeFilePath,
      activeSection:
        patch.activeSection !== undefined
          ? patch.activeSection
          : this.lastLocalAwareness.activeSection,
      cursorLine:
        patch.cursorLine !== undefined ? patch.cursorLine : this.lastLocalAwareness.cursorLine,
      cursorCol:
        patch.cursorCol !== undefined ? patch.cursorCol : this.lastLocalAwareness.cursorCol,
    };

    const color = this.principal.avatar_color || '#4F46E5';
    const userState = {
      name: this.principal.display_name,
      principalId: this.principal.id,
      kind: this.principal.kind,
      handle: this.principal.handle,
      displayName: this.principal.display_name,
      ownerDisplayName: null,
      color,
      colorLight: lightenHex(color),
      activeFileId: this.lastLocalAwareness.activeFileId,
      activeFilePath: this.lastLocalAwareness.activeFilePath,
      activeSection: this.lastLocalAwareness.activeSection,
      cursorLine: this.lastLocalAwareness.cursorLine,
      cursorCol: this.lastLocalAwareness.cursorCol,
      status: 'online' as const,
    };

    this.manifestProvider.setAwarenessField('user', userState);
    for (const managed of this.fileDocs.values()) {
      managed.provider.setAwarenessField('user', userState);
    }
  }

  getPresenceUsers(): AwarenessPresenceUser[] {
    const awareness = this.manifestProvider.awareness;
    if (!awareness) return [];
    const seen = new Map<string, AwarenessPresenceUser>();

    awareness.getStates().forEach((state, clientId) => {
      const user = (state as { user?: Record<string, unknown> })?.user;
      if (!user || typeof user.displayName !== 'string') return;
      const principalId = String(user.principalId ?? clientId);
      seen.set(principalId, {
        clientId,
        principalId,
        kind: user.kind === 'agent' ? 'agent' : 'human',
        handle: String(user.handle ?? user.displayName),
        displayName: String(user.displayName),
        ownerDisplayName:
          typeof user.ownerDisplayName === 'string' ? user.ownerDisplayName : null,
        color: typeof user.color === 'string' ? user.color : '#4F46E5',
        colorLight:
          typeof user.colorLight === 'string'
            ? user.colorLight
            : lightenHex(typeof user.color === 'string' ? user.color : '#4F46E5'),
        activeFileId: typeof user.activeFileId === 'string' ? user.activeFileId : null,
        activeFilePath: typeof user.activeFilePath === 'string' ? user.activeFilePath : null,
        activeSection: typeof user.activeSection === 'string' ? user.activeSection : null,
        cursorLine:
          typeof user.cursorLine === 'number' && Number.isFinite(user.cursorLine)
            ? user.cursorLine
            : null,
        cursorCol:
          typeof user.cursorCol === 'number' && Number.isFinite(user.cursorCol)
            ? user.cursorCol
            : null,
        status:
          user.status === 'working' || user.status === 'preempted' ? user.status : 'online',
      });
    });

    return Array.from(seen.values());
  }

  /**
   * Lazily opens/returns the multiplexed per-file `Y.Doc` (`prj_<id>:file:<file_id>`).
   */
  getOrOpenFileDoc(fileId: string): ManagedFileDoc {
    const existing = this.fileDocs.get(fileId);
    if (existing) return existing;

    const docKey = fileDocKey(this.projectId, fileId);
    const ydoc = new Y.Doc();
    const ytext = ydoc.getText('content');
    const undoManager = new Y.UndoManager(ytext, { trackedOrigins: new Set() });
    const {
      undoManager: trackChangesUndoManager,
      destroy: destroyTrackChangesUndoManager,
    } = createTrackChangesUndoManager(ydoc);
    this.trackChangesUndoDestroyers.set(fileId, destroyTrackChangesUndoManager);

    let idb: IndexeddbPersistence | null = null;
    if (typeof indexedDB !== 'undefined') {
      const dbName = buildScopedIndexedDbName(this.principal.id, docKey);
      trackedIndexedDbNames.add(dbName);
      idb = new IndexeddbPersistence(dbName, ydoc);
    }

    const provider = new HocuspocusProvider({
      websocketProvider: this.socket,
      name: docKey,
      document: ydoc,
      token: () => getAuthToken() ?? '',
      onAwarenessUpdate: () => {
        this.emitPresence();
      },
    });

    const color = this.principal.avatar_color || '#4F46E5';
    provider.setAwarenessField('user', {
      name: this.principal.display_name,
      principalId: this.principal.id,
      kind: this.principal.kind,
      handle: this.principal.handle,
      displayName: this.principal.display_name,
      color,
      colorLight: lightenHex(color),
      activeFileId: fileId,
      activeFilePath: this.lastLocalAwareness.activeFilePath,
      activeSection: this.lastLocalAwareness.activeSection,
      cursorLine: this.lastLocalAwareness.cursorLine,
      cursorCol: this.lastLocalAwareness.cursorCol,
      status: 'online',
    });

    const managed: ManagedFileDoc = {
      docKey,
      fileId,
      ydoc,
      ytext,
      undoManager,
      trackChangesUndoManager,
      provider,
      idb,
    };
    this.fileDocs.set(fileId, managed);
    return managed;
  }

  getFileText(fileId: string): string | null {
    return this.fileDocs.get(fileId)?.ytext.toString() ?? null;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  /**
   * Ensures a file's Y.Doc has completed initial Hocuspocus server sync before
   * performing a full-document replacement, preventing CRDT concatenation races.
   */
  async waitForFileSync(fileId: string, timeoutMs = 4000): Promise<boolean> {
    if (this.destroyed) return false;
    const managed = this.getOrOpenFileDoc(fileId);
    if (managed.provider.isSynced) return !this.destroyed;
    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        managed.provider.off('synced', onSynced);
        this.pendingSyncWaiters.delete(onDestroy);
        resolve(ok && !this.destroyed);
      };
      const onSynced = (payload?: { state?: boolean }) => {
        if (!payload || payload.state !== false) {
          finish(true);
        }
      };
      const onDestroy = () => finish(false);
      this.pendingSyncWaiters.add(onDestroy);
      const timer = setTimeout(() => finish(managed.provider.isSynced), timeoutMs);
      managed.provider.on('synced', onSynced);
      if (managed.provider.isSynced) {
        finish(true);
      }
    });
  }

  private teardownSync(): Promise<unknown>[] {
    if (this.destroyed) return [];
    this.destroyed = true;
    activeYjsManagers.delete(this);
    for (const cancelWaiter of Array.from(this.pendingSyncWaiters)) {
      cancelWaiter();
    }
    this.pendingSyncWaiters.clear();
    if (typeof window !== 'undefined') {
      window.removeEventListener('beforeunload', this.handlePageUnload);
      window.removeEventListener('pagehide', this.handlePageUnload);
    }
    const idbClosures: Promise<unknown>[] = [];
    for (const managed of this.fileDocs.values()) {
      managed.undoManager.destroy();
      const destroyTcUndo = this.trackChangesUndoDestroyers.get(managed.fileId);
      if (destroyTcUndo) {
        destroyTcUndo();
      } else {
        managed.trackChangesUndoManager.destroy();
      }
      managed.provider.destroy();
      if (managed.idb) {
        idbClosures.push(Promise.resolve(managed.idb.destroy()).catch(() => {}));
      }
      managed.ydoc.destroy();
    }
    this.trackChangesUndoDestroyers.clear();
    this.fileDocs.clear();
    this.manifestProvider.destroy();
    if (this.manifestIdb) {
      idbClosures.push(Promise.resolve(this.manifestIdb.destroy()).catch(() => {}));
      this.manifestIdb = null;
    }
    this.manifestDoc.destroy();
    this.socket.destroy();
    this.connectionListeners.clear();
    this.presenceListeners.clear();
    return idbClosures;
  }

  destroy(): void {
    this.teardownSync();
  }

  async destroyAndClose(): Promise<void> {
    const closures = this.teardownSync();
    if (closures.length > 0) {
      await Promise.allSettled(closures);
    }
  }
}

// ---- Dual-Layer Anchor Helpers (Y.RelativePosition + W3C TextQuoteSelector) ----

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return typeof btoa === 'function' ? btoa(binary) : Buffer.from(bytes).toString('base64');
}

function base64ToUint8(b64: string): Uint8Array | null {
  if (!b64) return null;
  try {
    if (typeof atob === 'function') {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        out[i] = bin.charCodeAt(i);
      }
      return out;
    }
    return new Uint8Array(Buffer.from(b64, 'base64'));
  } catch {
    return null;
  }
}

/**
 * Captures both a live CRDT `Y.RelativePosition` pair (base64) and a W3C `TextQuoteSelector`
 * fallback from a selected range `[from, to]` in a `Y.Text`.
 */
export function captureSelectionAnchor(
  ytext: Y.Text,
  from: number,
  to: number,
): {
  anchor_start_relpos: string;
  anchor_end_relpos: string;
  quote_selector: TextQuoteSelector;
} {
  const full = ytext.toString();
  const safeFrom = Math.max(0, Math.min(from, full.length));
  const safeTo = Math.max(safeFrom, Math.min(to, full.length));

  const startRel = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(ytext, safeFrom));
  const endRel = Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(ytext, safeTo));

  const exact = full.slice(safeFrom, safeTo);
  const prefix = full.slice(Math.max(0, safeFrom - 36), safeFrom);
  const suffix = full.slice(safeTo, Math.min(full.length, safeTo + 36));

  return {
    anchor_start_relpos: uint8ToBase64(startRel),
    anchor_end_relpos: uint8ToBase64(endRel),
    quote_selector: { exact, prefix, suffix },
  };
}

/**
 * Resolves a comment/proposal anchor to live offsets in `docText` via primary `Y.RelativePosition`
 * with automatic fallback to W3C `TextQuoteSelector`.
 */
export function resolveAnchorOffsets(
  ydoc: Y.Doc | null,
  docText: string,
  startRelB64: string,
  endRelB64: string,
  quote: TextQuoteSelector,
): { from: number; to: number } | null {
  if (ydoc && startRelB64 && endRelB64) {
    const startBytes = base64ToUint8(startRelB64);
    const endBytes = base64ToUint8(endRelB64);
    if (startBytes && endBytes) {
      try {
        const startAbs = Y.createAbsolutePositionFromRelativePosition(
          Y.decodeRelativePosition(startBytes),
          ydoc,
        );
        const endAbs = Y.createAbsolutePositionFromRelativePosition(
          Y.decodeRelativePosition(endBytes),
          ydoc,
        );
        if (startAbs && endAbs) {
          const from = Math.max(0, Math.min(startAbs.index, docText.length));
          const to = Math.max(from, Math.min(endAbs.index, docText.length));
          if (to > from) {
            return { from, to };
          }
        }
      } catch {
        // Fall through to TextQuoteSelector
      }
    }
  }

  if (quote.exact) {
    const contextual = `${quote.prefix}${quote.exact}${quote.suffix}`;
    const ctxIdx = contextual.length > quote.exact.length ? docText.indexOf(contextual) : -1;
    if (ctxIdx !== -1) {
      const from = ctxIdx + quote.prefix.length;
      return { from, to: from + quote.exact.length };
    }
    const idx = docText.indexOf(quote.exact);
    if (idx !== -1) {
      return { from: idx, to: idx + quote.exact.length };
    }
  }
  return null;
}
