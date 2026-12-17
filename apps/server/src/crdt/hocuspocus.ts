import type { IncomingMessage } from 'node:http';
import { Hocuspocus } from '@hocuspocus/server';
import * as Y from 'yjs';
import type WebSocket from 'ws';
import { computeMinimalTextOps } from '@colatex/latex-merge';
import {
  CANONICAL_MAIN_REF,
  CRDT_MATERIALIZE_QUIESCENCE_MS,
  WS_KEEPALIVE_INTERVAL_MS,
  createPrefixedId,
  fileDocKey,
  manifestDocKey,
  type Principal,
  type Revision,
  type RevisionKind,
} from '@colatex/shared';
import type { BlobStore } from '../adapters/blobs.js';
import type { BareGitStore, ResolvedTreeEntryInput } from '../adapters/git.js';
import type { SqliteStore } from '../adapters/sqlite.js';
import type { AuthService } from '../middleware/auth.js';
import { AppError } from '../errors.js';
import type { MiddlewarePipeline } from '../middleware/guardrails.js';

export const YJS_TEXT_FIELD = 'content';
export const YJS_MANIFEST_MAP_FIELD = 'files';
export const YJS_TRACK_CHANGES_FIELD = 'trackChanges';
export const MAX_YJS_DOC_STATE_BYTES = 10 * 1024 * 1024; // 10 MB per Y.Doc state cap
export const MAX_YJS_GLOBAL_CONNECTIONS = 256;
export const MAX_YJS_PER_PRINCIPAL_CONNECTIONS = 32;

export interface StaleAfterMergeInfo {
  proposalId: string;
  mergedAt: string;
  priorCanonicalText: string;
}

export interface TrackChangeSummary {
  id: string;
  kind: 'insert' | 'delete' | 'replace';
  file_id: string;
  file_path: string;
  line: number;
  from: number;
  to: number;
  deleted_text: string;
  inserted_text: string;
  author_principal_id: string;
  author_name: string;
  author_color: string;
  created_at: string;
  updated_at: string;
  context_excerpt: string;
  stale_after_merge?: StaleAfterMergeInfo;
}

export interface BatchFileMergeInput {
  fileId: string;
  mergedText: string;
  staleTrackChangeIds?: string[];
  priorCanonicalText?: string;
}

export interface BatchMinimalDeltaMergeResult {
  applied: boolean;
  driftedFileIds: string[];
  results: Array<{ fileId: string; changed: boolean; opsCount: number; finalText: string }>;
}

interface RawTrackedChangeRecord {
  id?: unknown;
  kind?: unknown;
  fileId?: unknown;
  filePath?: unknown;
  fromRelPosJson?: unknown;
  toRelPosJson?: unknown;
  deletedText?: unknown;
  insertedText?: unknown;
  authorPrincipalId?: unknown;
  authorName?: unknown;
  authorColor?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  staleAfterMerge?: unknown;
}

export interface MinimalDeltaOriginMeta {
  kind: 'proposal_merge' | 'revision_restore' | 'seed';
  proposalId?: string;
  revisionId?: string;
  authorPrincipalId?: string;
  approvedByPrincipalId?: string;
}

export interface SnapshotToGitOptions {
  kind: RevisionKind;
  label?: string | null;
  summary?: string | null;
  authorPrincipal: Principal;
  forceCommit?: boolean;
  extraParents?: string[];
  trailers?: Record<string, string | undefined>;
}

/**
 * Parse project ID from canonical doc keys (`prj_<id>:manifest` or `prj_<id>:file:<file_id>`).
 */
export function parseProjectIdFromDocKey(docKey: string): string | null {
  const firstColon = docKey.indexOf(':');
  if (firstColon <= 0) return null;
  const projectId = docKey.slice(0, firstColon);
  return projectId.startsWith('prj_') ? projectId : null;
}

function readLib0VarUint(buf: Uint8Array, startOffset: number): { value: number; nextOffset: number } | null {
  let num = 0;
  let mult = 1;
  let offset = startOffset;
  while (offset < buf.length) {
    const byte = buf[offset++];
    num += (byte & 0x7f) * mult;
    if ((byte & 0x80) === 0) {
      return { value: num, nextOffset: offset };
    }
    mult *= 128;
    if (offset - startOffset > 8) return null;
  }
  return null;
}

/**
 * Inspects a raw Hocuspocus WebSocket frame (`[varString(docName), varUint(msgType), varUint(syncType), ...]`)
 * and returns true ONLY for frames that can mutate Y.Doc state (`MessageType.Sync` (0) or
 * `MessageType.SyncReply` (4) with `SyncStep2` (1) or `Update` (2)), skipping Awareness, SyncStep1,
 * Auth, QueryAwareness, and Stateless frames.
 */
function isYjsDocumentMutationFrame(update: Uint8Array, expectedDocName: string): boolean {
  const docNameLen = readLib0VarUint(update, 0);
  if (!docNameLen || docNameLen.value === 0) return true;
  const afterDocName = docNameLen.nextOffset + docNameLen.value;
  if (afterDocName > update.length) return true;
  const decodedDocName = Buffer.from(
    update.subarray(docNameLen.nextOffset, afterDocName),
  ).toString('utf8');
  if (decodedDocName !== expectedDocName) {
    // Raw/unrecognized frame shape -> fail safe and run size check
    return true;
  }
  if (afterDocName >= update.length) return false;
  const msgType = readLib0VarUint(update, afterDocName);
  if (!msgType) return true;
  if (msgType.value !== 0 && msgType.value !== 4) {
    // Not MessageType.Sync (0) or MessageType.SyncReply (4) -> e.g., Awareness (1), Auth (2), QueryAwareness (3), Stateless (5)
    return false;
  }
  const syncType = readLib0VarUint(update, msgType.nextOffset);
  if (!syncType) return true;
  // SyncStep1 (0) only sends a state vector; SyncStep2 (1) and Update (2) apply CRDT updates
  return syncType.value === 1 || syncType.value === 2;
}

/**
 * Real-Time CRDT Gateway (`@hocuspocus/server` on `/ws/yjs`) + CRDT <-> Git Bridge.
 * Manages multiplexed per-file `Y.Doc`s with SQLite persistence, 25s keepalive,
 * auth verification, `snapshotToGit`, and minimal-delta CRDT merge injection.
 */
const MAX_COLD_TEXT_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_COLD_TEXT_CACHE_ENTRIES = 500;
const MAX_SINGLE_COLD_TEXT_ENTRY_BYTES = 8 * 1024 * 1024;
const EMPTY_YJS_STATE_VECTOR_B64 = (() => {
  const empty = new Y.Doc();
  try {
    return Buffer.from(Y.encodeStateVector(empty)).toString('base64');
  } finally {
    empty.destroy();
  }
})();

export class CrdtManager {
  readonly hocuspocus: Hocuspocus;
  private readonly sqlite: SqliteStore;
  private readonly git: BareGitStore;
  private readonly blobs: BlobStore;
  private readonly auth: AuthService;
  private readonly middleware: MiddlewarePipeline;
  /** Tracks last live human edit timestamp per project for the 15s compile-error storm gate. */
  private readonly lastHumanEditAt = new Map<string, number>();
  /** Tracks projects with un-snapshotted CRDT edits and their debounced idle auto-snapshot timer. */
  private readonly dirtyProjects = new Map<
    string,
    { lastPrincipalId: string | null; timer: NodeJS.Timeout | null }
  >();
  private readonly autoSnapshotIdleMs: number;
  private readonly onAutoSnapshot?: (projectId: string, revision: Revision) => void;
  private readonly maxDocStateBytes: number;
  private readonly maxGlobalConnections: number;
  private readonly maxPerPrincipalConnections: number;
  private activeGlobalConnections = 0;
  private readonly activeSocketsByPrincipal = new Map<string, Set<string>>();
  private readonly socketDocMembership = new Map<
    string,
    { principalId: string; docs: Set<string> }
  >();
  private readonly socketByRequest = new WeakMap<IncomingMessage, WebSocket>();
  private readonly activeWebSocketsByPrincipal = new Map<string, Set<WebSocket>>();
  private readonly activeWebSocketsByProjectPrincipal = new Map<string, Set<WebSocket>>();
  private readonly activeWebSocketsByTokenId = new Map<string, Set<WebSocket>>();
  private readonly trackedTokenIdsBySocket = new WeakMap<WebSocket, Set<string>>();
  private readonly approxDocStateBytes = new Map<string, number>();
  private readonly coldTextCache = new Map<
    string,
    { text: string; bytes: number; hasTrackChanges: boolean }
  >();
  private coldTextCacheBytes = 0;
  private readonly cleanHeadCommitByProject = new Map<
    string,
    { revisionId: string; commitOid: string }
  >();
  private readonly projectMutationEpoch = new Map<string, number>();
  private destroyed = false;

  constructor(deps: {
    sqlite: SqliteStore;
    git: BareGitStore;
    blobs: BlobStore;
    auth: AuthService;
    middleware: MiddlewarePipeline;
    autoSnapshotIdleMs?: number;
    maxDocStateBytes?: number;
    maxGlobalConnections?: number;
    maxPerPrincipalConnections?: number;
    onAutoSnapshot?: (projectId: string, revision: Revision) => void;
  }) {
    this.sqlite = deps.sqlite;
    this.git = deps.git;
    this.blobs = deps.blobs;
    this.auth = deps.auth;
    this.middleware = deps.middleware;
    this.autoSnapshotIdleMs = deps.autoSnapshotIdleMs ?? CRDT_MATERIALIZE_QUIESCENCE_MS;
    this.maxDocStateBytes = deps.maxDocStateBytes ?? MAX_YJS_DOC_STATE_BYTES;
    this.maxGlobalConnections = deps.maxGlobalConnections ?? MAX_YJS_GLOBAL_CONNECTIONS;
    this.maxPerPrincipalConnections =
      deps.maxPerPrincipalConnections ?? MAX_YJS_PER_PRINCIPAL_CONNECTIONS;
    this.onAutoSnapshot = deps.onAutoSnapshot;

    this.hocuspocus = new Hocuspocus({
      name: 'colatex-crdt',
      timeout: WS_KEEPALIVE_INTERVAL_MS,
      debounce: 500,
      maxDebounce: 2000,
      quiet: true,
      stopOnSignals: false,
      onAuthenticate: async ({ token, documentName, request, requestHeaders, connection, socketId }) => {
        const rawToken =
          (token && token.trim().length > 0 ? token.trim() : null) ??
          this.auth.extractTokenFromRequest({
            authorization:
              typeof requestHeaders.authorization === 'string'
                ? requestHeaders.authorization
                : undefined,
            cookie: typeof requestHeaders.cookie === 'string' ? requestHeaders.cookie : undefined,
          });

        const ctx = this.auth.authenticateToken(rawToken, 'web_ui');
        const projectId = parseProjectIdFromDocKey(documentName);
        if (!projectId) {
          throw new Error(`Invalid document key: ${documentName}`);
        }

        const access = this.middleware.authorize(ctx, projectId, {
          requiredCapability: 'observer',
          isWrite: false,
          action: 'yjs.connect',
          targetType: 'yjs_document',
          targetId: documentName,
        });

        // Strictly validate documentName is either the project's manifest doc (always read-only)
        // or an active text DocumentFile in SQLite (prevents arbitrary Y.Doc key creation DoS).
        const expectedManifestKey = manifestDocKey(projectId);
        if (documentName === expectedManifestKey) {
          connection.readOnly = true;
        } else {
          const filePrefix = `${projectId}:file:`;
          if (!documentName.startsWith(filePrefix)) {
            throw new Error(`Invalid document key: ${documentName}`);
          }
          const fileId = documentName.slice(filePrefix.length);
          const docFile = fileId ? this.sqlite.getDocumentFileById(projectId, fileId) : null;
          if (!docFile || docFile.deleted_at || docFile.kind !== 'text') {
            throw new Error(`Unknown or inactive text document: ${documentName}`);
          }
        }

        // Enforce per-principal concurrent WebSocket cap AFTER validation passes
        // (multiplexed docs on same socketId share 1 slot and are ref-counted across onDisconnect).
        this.acquirePrincipalSocketSlot(ctx.principal.id, socketId, documentName);
        const rawSocket = this.socketByRequest.get(request);
        if (rawSocket) {
          this.trackPrincipalWebSocket(ctx.principal.id, projectId, ctx.tokenId, rawSocket);
        }

        // Agents, Viewers, and Reviewers (commenters) are strictly read-only on canonical live Y.Doc
        if (
          ctx.principal.kind === 'agent' ||
          access.ownerRole === 'viewer' ||
          access.ownerRole === 'commenter' ||
          access.effectiveCapability !== 'co-editor'
        ) {
          connection.readOnly = true;
        }

        return {
          principal: ctx.principal,
          projectId,
          role: access.ownerRole,
          effectiveCapability: access.effectiveCapability,
          readOnly: connection.readOnly,
        };
      },
      beforeHandleMessage: async ({ documentName, document, update, connection }) => {
        if (connection?.readOnly) {
          return;
        }
        if (!isYjsDocumentMutationFrame(update, documentName)) {
          return;
        }
        // Enforce 10 MB Y.Doc state cap using cached approximate size (re-checking exact encoded
        // size only when approaching the threshold to avoid O(doc_size) encoding on every frame).
        let approxBytes = this.approxDocStateBytes.get(documentName);
        if (approxBytes === undefined) {
          approxBytes = Y.encodeStateAsUpdate(document).byteLength;
          this.approxDocStateBytes.set(documentName, approxBytes);
        }
        if (approxBytes + update.byteLength > this.maxDocStateBytes) {
          const exactBytes = Y.encodeStateAsUpdate(document).byteLength;
          this.approxDocStateBytes.set(documentName, exactBytes);
          if (exactBytes + update.byteLength > this.maxDocStateBytes) {
            const err = Object.assign(
              new Error(
                `Yjs document '${documentName}' exceeds maximum state size (${this.maxDocStateBytes} bytes)`,
              ),
              { code: 4009, reason: 'Document size limit exceeded' },
            );
            throw err;
          }
        }
      },
      onDisconnect: async ({ socketId, documentName }) => {
        this.releasePrincipalSocketSlot(socketId, documentName);
      },
      onLoadDocument: async ({ documentName, document }) => {
        const stored = this.sqlite.getYjsDocument(documentName);
        if (stored && stored.state_blob.byteLength > 0) {
          Y.applyUpdate(document, stored.state_blob);
          this.approxDocStateBytes.set(documentName, stored.state_blob.byteLength);
        } else {
          this.approxDocStateBytes.set(documentName, 0);
        }
        return document;
      },
      onStoreDocument: async ({ documentName, document }) => {
        this.persistDoc(documentName, document);
      },
      afterUnloadDocument: async ({ documentName }) => {
        this.approxDocStateBytes.delete(documentName);
      },
      onChange: async ({ documentName, context, update }) => {
        this.invalidateColdTextCache(documentName);
        if (update && update.byteLength > 0) {
          const prev = this.approxDocStateBytes.get(documentName) ?? 0;
          this.approxDocStateBytes.set(documentName, prev + update.byteLength);
        }
        const projectId = parseProjectIdFromDocKey(documentName);
        if (!projectId) return;
        this.markCanonicalStateDirty(projectId);
        const principal = context?.principal as Principal | undefined;
        if (principal?.kind === 'human') {
          this.lastHumanEditAt.set(projectId, Date.now());
        }
        if (documentName.includes(':file:')) {
          this.markProjectDirty(projectId, principal?.id ?? null);
        }
      },
    });
  }

  private acquirePrincipalSocketSlot(
    principalId: string,
    socketId: string,
    documentName: string,
  ): void {
    const existing = this.socketDocMembership.get(socketId);
    if (existing && existing.principalId === principalId) {
      existing.docs.add(documentName);
      return;
    }
    let sockets = this.activeSocketsByPrincipal.get(principalId);
    if (!sockets) {
      sockets = new Set<string>();
      this.activeSocketsByPrincipal.set(principalId, sockets);
    }
    if (sockets.size >= this.maxPerPrincipalConnections) {
      const err = Object.assign(
        new Error(
          `Principal '${principalId}' exceeded maximum concurrent Yjs connections (${this.maxPerPrincipalConnections})`,
        ),
        { code: 4029, reason: 'Too many concurrent Yjs connections' },
      );
      throw err;
    }
    sockets.add(socketId);
    this.socketDocMembership.set(socketId, {
      principalId,
      docs: new Set([documentName]),
    });
  }

  private releasePrincipalSocketSlot(socketId: string, documentName: string): void {
    const entry = this.socketDocMembership.get(socketId);
    if (!entry) return;
    entry.docs.delete(documentName);
    if (entry.docs.size > 0) return;
    this.socketDocMembership.delete(socketId);
    const sockets = this.activeSocketsByPrincipal.get(entry.principalId);
    if (sockets) {
      sockets.delete(socketId);
      if (sockets.size === 0) {
        this.activeSocketsByPrincipal.delete(entry.principalId);
      }
    }
  }

  hasGlobalConnectionCapacity(): boolean {
    return this.activeGlobalConnections < this.maxGlobalConnections;
  }

  getActiveConnectionCount(): number {
    return this.activeGlobalConnections;
  }

  private trackPrincipalWebSocket(
    principalId: string,
    projectId: string,
    tokenId: string,
    socket: WebSocket,
  ): void {
    const projectKey = `${projectId}:${principalId}`;
    let pSet = this.activeWebSocketsByPrincipal.get(principalId);
    if (!pSet) {
      pSet = new Set<WebSocket>();
      this.activeWebSocketsByPrincipal.set(principalId, pSet);
    }
    let ppSet = this.activeWebSocketsByProjectPrincipal.get(projectKey);
    if (!ppSet) {
      ppSet = new Set<WebSocket>();
      this.activeWebSocketsByProjectPrincipal.set(projectKey, ppSet);
    }
    let tSet = this.activeWebSocketsByTokenId.get(tokenId);
    if (!tSet) {
      tSet = new Set<WebSocket>();
      this.activeWebSocketsByTokenId.set(tokenId, tSet);
    }
    let sockTokens = this.trackedTokenIdsBySocket.get(socket);
    if (!sockTokens) {
      sockTokens = new Set<string>();
      this.trackedTokenIdsBySocket.set(socket, sockTokens);
    }
    const alreadyTrackedForProject = ppSet.has(socket);
    pSet.add(socket);
    ppSet.add(socket);
    tSet.add(socket);
    sockTokens.add(tokenId);
    if (alreadyTrackedForProject) return;

    const untrack = () => {
      const s = this.activeWebSocketsByPrincipal.get(principalId);
      if (s) {
        s.delete(socket);
        if (s.size === 0) {
          this.activeWebSocketsByPrincipal.delete(principalId);
        }
      }
      const ps = this.activeWebSocketsByProjectPrincipal.get(projectKey);
      if (ps) {
        ps.delete(socket);
        if (ps.size === 0) {
          this.activeWebSocketsByProjectPrincipal.delete(projectKey);
        }
      }
      const associatedTokenIds = this.trackedTokenIdsBySocket.get(socket);
      if (associatedTokenIds) {
        for (const tid of associatedTokenIds) {
          const ts = this.activeWebSocketsByTokenId.get(tid);
          if (ts) {
            ts.delete(socket);
            if (ts.size === 0) {
              this.activeWebSocketsByTokenId.delete(tid);
            }
          }
        }
        associatedTokenIds.clear();
      }
    };
    socket.once('close', untrack);
    socket.once('error', untrack);
  }

  markCanonicalStateDirty(projectId: string): void {
    this.cleanHeadCommitByProject.delete(projectId);
    this.projectMutationEpoch.set(projectId, (this.projectMutationEpoch.get(projectId) ?? 0) + 1);
  }

  isProjectCleanAtRevision(projectId: string, headRevisionId: string | null | undefined): boolean {
    if (!headRevisionId) return false;
    const clean = this.cleanHeadCommitByProject.get(projectId);
    return Boolean(clean && clean.revisionId === headRevisionId);
  }

  clearProjectCaches(projectId: string): void {
    this.clearProjectDirty(projectId);
    this.cleanHeadCommitByProject.delete(projectId);
    this.projectMutationEpoch.delete(projectId);
    this.lastHumanEditAt.delete(projectId);
    const prefix = `${projectId}:`;
    for (const key of Array.from(this.coldTextCache.keys())) {
      if (key.startsWith(prefix)) {
        this.invalidateColdTextCache(key);
      }
    }
    for (const key of Array.from(this.approxDocStateBytes.keys())) {
      if (key.startsWith(prefix)) {
        this.approxDocStateBytes.delete(key);
      }
    }
  }

  evictDocStateSizeCache(docKey: string): void {
    this.approxDocStateBytes.delete(docKey);
    this.invalidateColdTextCache(docKey);
    const projectId = parseProjectIdFromDocKey(docKey);
    if (projectId) {
      this.markCanonicalStateDirty(projectId);
    }
  }

  private invalidateColdTextCache(docKey: string): void {
    const existing = this.coldTextCache.get(docKey);
    if (!existing) return;
    this.coldTextCache.delete(docKey);
    this.coldTextCacheBytes = Math.max(0, this.coldTextCacheBytes - existing.bytes);
  }

  private getColdCachedEntry(
    docKey: string,
  ): { text: string; bytes: number; hasTrackChanges: boolean } | undefined {
    const entry = this.coldTextCache.get(docKey);
    if (!entry) return undefined;
    // Refresh LRU order
    this.coldTextCache.delete(docKey);
    this.coldTextCache.set(docKey, entry);
    return entry;
  }

  private setColdCachedEntry(docKey: string, text: string, hasTrackChanges: boolean): void {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > MAX_SINGLE_COLD_TEXT_ENTRY_BYTES) {
      this.invalidateColdTextCache(docKey);
      return;
    }
    this.invalidateColdTextCache(docKey);
    while (
      this.coldTextCache.size >= MAX_COLD_TEXT_CACHE_ENTRIES ||
      this.coldTextCacheBytes + bytes > MAX_COLD_TEXT_CACHE_BYTES
    ) {
      const oldestKey = this.coldTextCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.invalidateColdTextCache(oldestKey);
    }
    this.coldTextCache.set(docKey, { text, bytes, hasTrackChanges });
    this.coldTextCacheBytes += bytes;
  }

  disconnectSessionToken(tokenId: string, reason = 'Session logged out'): void {
    const sockets = this.activeWebSocketsByTokenId.get(tokenId);
    if (!sockets) return;
    this.activeWebSocketsByTokenId.delete(tokenId);
    for (const sock of Array.from(sockets)) {
      try {
        sock.close(4001, reason);
      } catch {
        // Ignore close errors on already-closed sockets
      }
    }
  }

  disconnectPrincipal(principalId: string): void {
    const sockets = this.activeWebSocketsByPrincipal.get(principalId);
    if (!sockets) return;
    this.activeWebSocketsByPrincipal.delete(principalId);
    for (const sock of Array.from(sockets)) {
      try {
        sock.close(4001, 'Principal revoked');
      } catch {
        // Ignore close errors on already-closed sockets
      }
    }
  }

  disconnectProjectPrincipal(projectId: string, principalId: string, reason = 'Permissions updated'): void {
    const projectKey = `${projectId}:${principalId}`;
    const sockets = this.activeWebSocketsByProjectPrincipal.get(projectKey);
    if (!sockets) return;
    this.activeWebSocketsByProjectPrincipal.delete(projectKey);
    for (const sock of Array.from(sockets)) {
      try {
        sock.close(4001, reason);
      } catch {
        // Ignore close errors on already-closed sockets
      }
    }
  }

  handleWebSocketConnection(socket: WebSocket, request: IncomingMessage): void {
    if (this.activeGlobalConnections >= this.maxGlobalConnections) {
      socket.close(4029, 'Too many concurrent Yjs connections');
      return;
    }
    this.socketByRequest.set(request, socket);
    this.activeGlobalConnections += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.activeGlobalConnections = Math.max(0, this.activeGlobalConnections - 1);
    };
    socket.once('close', release);
    socket.once('error', release);
    this.hocuspocus.handleConnection(socket, request);
  }

  getLastHumanEditMs(projectId: string): number {
    return this.lastHumanEditAt.get(projectId) ?? 0;
  }

  recordHumanEdit(projectId: string, principalId?: string | null): void {
    this.lastHumanEditAt.set(projectId, Date.now());
    this.markProjectDirty(projectId, principalId ?? null);
  }

  private clearProjectDirty(projectId: string): void {
    const existing = this.dirtyProjects.get(projectId);
    if (existing?.timer) {
      clearTimeout(existing.timer);
    }
    this.dirtyProjects.delete(projectId);
  }

  private markProjectDirty(projectId: string, principalId: string | null): void {
    if (this.destroyed) return;
    const prev = this.dirtyProjects.get(projectId);
    if (prev?.timer) {
      clearTimeout(prev.timer);
    }
    const lastPrincipalId = principalId ?? prev?.lastPrincipalId ?? null;
    let timer: NodeJS.Timeout | null = null;
    if (this.autoSnapshotIdleMs > 0) {
      timer = setTimeout(() => {
        void this.runAutoSnapshot(projectId).catch(() => undefined);
      }, this.autoSnapshotIdleMs);
      timer.unref();
    }
    this.dirtyProjects.set(projectId, { lastPrincipalId, timer });
  }

  private resolveAutoSnapshotAuthor(projectId: string, preferredPrincipalId: string | null): Principal | null {
    if (preferredPrincipalId) {
      const p = this.sqlite.getPrincipalById(preferredPrincipalId);
      if (p) {
        if (p.kind === 'human') return p;
        if (p.owner_user_id) {
          const sponsor = this.sqlite.getPrincipalById(p.owner_user_id);
          if (sponsor) return sponsor;
        }
        return p;
      }
    }
    const members = this.sqlite.listProjectMembers(projectId);
    const owner = members.find((m) => m.role === 'owner' && m.principal)?.principal;
    return owner ?? members[0]?.principal ?? null;
  }

  private async runAutoSnapshot(projectId: string): Promise<Revision | null> {
    const entry = this.dirtyProjects.get(projectId);
    if (!entry) return null;
    this.clearProjectDirty(projectId);

    const project = this.sqlite.getProjectById(projectId);
    if (!project) return null;

    const authorPrincipal = this.resolveAutoSnapshotAuthor(projectId, entry.lastPrincipalId);
    if (!authorPrincipal) return null;

    const priorHeadRevId = project.head_revision_id;
    const priorHeadOid = await this.git.resolveRef(projectId, CANONICAL_MAIN_REF);

    const revision = await this.snapshotToGit(projectId, {
      kind: 'auto',
      summary: 'Auto-snapshot after editing pause',
      authorPrincipal,
    });

    if (revision.id !== priorHeadRevId || revision.git_commit_oid !== priorHeadOid) {
      this.onAutoSnapshot?.(projectId, revision);
      return revision;
    }
    return null;
  }

  /**
   * Flush all dirty projects' live Yjs edits to Git cleanly (e.g. on graceful shutdown)
   * and clear all pending idle timers.
   */
  async flushAllDirtySnapshots(): Promise<void> {
    for (const [docKey, doc] of this.hocuspocus.documents.entries()) {
      try {
        this.persistDoc(docKey, doc);
      } catch {
        // Never allow one oversized/failing document to abort shutdown flush for other projects
      }
    }

    const projectIds = Array.from(this.dirtyProjects.keys());
    for (const projectId of projectIds) {
      try {
        await this.runAutoSnapshot(projectId);
      } catch {
        this.clearProjectDirty(projectId);
      }
    }
  }

  private persistDoc(docKey: string, doc: Y.Doc): void {
    this.invalidateColdTextCache(docKey);
    const projectId = parseProjectIdFromDocKey(docKey);
    if (projectId) {
      this.markCanonicalStateDirty(projectId);
    }
    const state = Y.encodeStateAsUpdate(doc);
    if (state.byteLength > this.maxDocStateBytes) {
      throw new Error(
        `Yjs document '${docKey}' exceeds maximum persisted state size (${this.maxDocStateBytes} bytes)`,
      );
    }
    this.approxDocStateBytes.set(docKey, state.byteLength);
    const vector = Y.encodeStateVector(doc);
    this.sqlite.saveYjsDocument(docKey, state, vector);
  }

  /**
   * Execute a read or write operation against a `Y.Doc`.
   * If Hocuspocus currently has the document loaded in memory, operates directly on the live
   * instance so all connected WebSocket clients immediately receive incremental updates.
   * Otherwise loads from SQLite, executes `fn`, and persists if `mutate` is true.
   */
  withDoc<T>(docKey: string, fn: (doc: Y.Doc) => T, mutate = false): T {
    if (mutate) {
      this.invalidateColdTextCache(docKey);
      const projectId = parseProjectIdFromDocKey(docKey);
      if (projectId) {
        this.markCanonicalStateDirty(projectId);
      }
    }
    const liveDoc = this.hocuspocus.documents.get(docKey);
    if (liveDoc) {
      const result = fn(liveDoc);
      if (mutate) {
        this.persistDoc(docKey, liveDoc);
      }
      return result;
    }

    const doc = new Y.Doc();
    try {
      const stored = this.sqlite.getYjsDocument(docKey);
      if (stored && stored.state_blob.byteLength > 0) {
        Y.applyUpdate(doc, stored.state_blob);
      }
      const result = fn(doc);
      if (mutate) {
        this.persistDoc(docKey, doc);
      }
      return result;
    } finally {
      doc.destroy();
    }
  }

  getFileText(projectId: string, fileId: string): string {
    const key = fileDocKey(projectId, fileId);
    const liveDoc = this.hocuspocus.documents.get(key);
    if (liveDoc) {
      return liveDoc.getText(YJS_TEXT_FIELD).toString();
    }
    const cached = this.getColdCachedEntry(key);
    if (cached !== undefined) {
      return cached.text;
    }
    const loaded = this.withDoc(
      key,
      (doc) => ({
        text: doc.getText(YJS_TEXT_FIELD).toString(),
        hasTrackChanges: doc.getMap(YJS_TRACK_CHANGES_FIELD).size > 0,
      }),
      false,
    );
    this.setColdCachedEntry(key, loaded.text, loaded.hasTrackChanges);
    return loaded.text;
  }

  setInitialFileText(projectId: string, fileId: string, content: string): void {
    const key = fileDocKey(projectId, fileId);
    this.withDoc(
      key,
      (doc) => {
        const ytext = doc.getText(YJS_TEXT_FIELD);
        doc.transact(() => {
          if (ytext.length > 0) {
            ytext.delete(0, ytext.length);
          }
          if (content.length > 0) {
            ytext.insert(0, content);
          }
        }, { kind: 'seed' });
      },
      true,
    );
  }

  /**
   * Keep the `prj_<id>:manifest` Y.Doc synchronized with active `document_files`.
   */
  syncManifestDoc(projectId: string): void {
    const key = manifestDocKey(projectId);
    const activeFiles = this.sqlite.listDocumentFiles(projectId, false);
    const activeIds = new Set(activeFiles.map((f) => f.id));

    this.withDoc(
      key,
      (doc) => {
        const filesMap = doc.getMap<Record<string, unknown>>(YJS_MANIFEST_MAP_FIELD);
        doc.transact(() => {
          for (const existingKey of Array.from(filesMap.keys())) {
            if (!activeIds.has(existingKey)) {
              filesMap.delete(existingKey);
            }
          }
          for (const f of activeFiles) {
            filesMap.set(f.id, {
              id: f.id,
              path: f.path,
              kind: f.kind,
              mime_type: f.mime_type,
              yjs_doc_key: f.yjs_doc_key,
              blob_sha256: f.blob_sha256,
              size_bytes: f.size_bytes,
              updated_at: f.updated_at,
            });
          }
        }, { kind: 'manifest_sync' });
      },
      true,
    );
  }

  /**
   * Return base64-encoded Yjs state vectors keyed by `file_id` for all active text files.
   * Uses live in-memory docs where open and batch-reads persisted `state_vector` blobs from
   * SQLite for cold docs without hydrating `Y.Doc`s.
   */
  getProjectStateVectors(projectId: string): Record<string, string> {
    const files = this.sqlite.listDocumentFiles(projectId, false);
    const vectors: Record<string, string> = {};
    const coldEntries: Array<{ fileId: string; docKey: string }> = [];

    for (const f of files) {
      if (f.kind !== 'text') continue;
      const key = fileDocKey(projectId, f.id);
      const liveDoc = this.hocuspocus.documents.get(key);
      if (liveDoc) {
        vectors[f.id] = Buffer.from(Y.encodeStateVector(liveDoc)).toString('base64');
      } else {
        coldEntries.push({ fileId: f.id, docKey: key });
      }
    }

    if (coldEntries.length > 0) {
      const persistedVectors = this.sqlite.getYjsStateVectorsBatch(
        coldEntries.map((e) => e.docKey),
      );
      for (const { fileId, docKey } of coldEntries) {
        const persisted = persistedVectors.get(docKey);
        vectors[fileId] = persisted
          ? Buffer.from(persisted).toString('base64')
          : EMPTY_YJS_STATE_VECTOR_B64;
      }
    }

    return vectors;
  }

  /**
   * Compute base64-encoded `Y.RelativePosition` start & end anchors for `[startIdx, endIdx]`
   * on the current live `Y.Text`.
   */
  computeRelativeAnchor(
    projectId: string,
    fileId: string,
    startIdx: number,
    endIdx: number,
  ): { startRelPos: string; endRelPos: string } {
    const key = fileDocKey(projectId, fileId);
    return this.withDoc(
      key,
      (doc) => {
        const ytext = doc.getText(YJS_TEXT_FIELD);
        const len = ytext.length;
        const clampedStart = Math.max(0, Math.min(len, startIdx));
        const clampedEnd = Math.max(clampedStart, Math.min(len, endIdx));
        const startRel = Y.createRelativePositionFromTypeIndex(ytext, clampedStart, 0);
        const endRel = Y.createRelativePositionFromTypeIndex(ytext, clampedEnd, -1);
        return {
          startRelPos: Buffer.from(Y.encodeRelativePosition(startRel)).toString('base64'),
          endRelPos: Buffer.from(Y.encodeRelativePosition(endRel)).toString('base64'),
        };
      },
      false,
    );
  }

  /**
   * Resolve base64-encoded `Y.RelativePosition` back to current absolute offsets in live `Y.Text`.
   */
  resolveRelativeAnchor(
    projectId: string,
    fileId: string,
    startRelPosB64: string,
    endRelPosB64: string,
  ): { startIndex: number; endIndex: number } | null {
    if (!startRelPosB64 || !endRelPosB64) return null;
    const key = fileDocKey(projectId, fileId);
    return this.withDoc(
      key,
      (doc) => {
        try {
          const startRel = Y.decodeRelativePosition(Buffer.from(startRelPosB64, 'base64'));
          const endRel = Y.decodeRelativePosition(Buffer.from(endRelPosB64, 'base64'));
          const startAbs = Y.createAbsolutePositionFromRelativePosition(startRel, doc);
          const endAbs = Y.createAbsolutePositionFromRelativePosition(endRel, doc);
          if (!startAbs || !endAbs) return null;
          return { startIndex: startAbs.index, endIndex: endAbs.index };
        } catch {
          return null;
        }
      },
      false,
    );
  }

  /**
   * Batch-resolve multiple base64-encoded `Y.RelativePosition` pairs against a single file's `Y.Doc`
   * in ONE hydration (also returning the file's live text) so clash-group calculations never
   * re-hydrate cold documents per hunk.
   */
  resolveRelativeAnchorsBatch(
    projectId: string,
    fileId: string,
    anchors: Array<{ startRelPos: string; endRelPos: string }>,
  ): { liveText: string; resolved: Array<{ startIndex: number; endIndex: number } | null> } {
    const key = fileDocKey(projectId, fileId);
    return this.withDoc(
      key,
      (doc) => {
        const liveText = doc.getText(YJS_TEXT_FIELD).toString();
        const resolved = anchors.map(({ startRelPos, endRelPos }) => {
          if (!startRelPos || !endRelPos) return null;
          try {
            const startRel = Y.decodeRelativePosition(Buffer.from(startRelPos, 'base64'));
            const endRel = Y.decodeRelativePosition(Buffer.from(endRelPos, 'base64'));
            const startAbs = Y.createAbsolutePositionFromRelativePosition(startRel, doc);
            const endAbs = Y.createAbsolutePositionFromRelativePosition(endRel, doc);
            if (!startAbs || !endAbs) return null;
            return { startIndex: startAbs.index, endIndex: endAbs.index };
          } catch {
            return null;
          }
        });
        return { liveText, resolved };
      },
      false,
    );
  }

  /**
   * Minimal-Delta CRDT Merge Injection (`Git -> CRDT`).
   * Computes minimal Myers/word `TextOp[]` via `@colatex/latex-merge` and applies targeted
   * edits inside a single `ydoc.transact(..., originMeta)` — preserving live cursors & `Y.RelativePosition` anchors!
   */
  applyMinimalDeltaMerge(
    projectId: string,
    fileId: string,
    mergedText: string,
    originMeta: MinimalDeltaOriginMeta,
  ): { changed: boolean; opsCount: number; finalText: string } {
    const key = fileDocKey(projectId, fileId);
    return this.withDoc(
      key,
      (doc) => {
        const ytext = doc.getText(YJS_TEXT_FIELD);
        const currentText = ytext.toString();
        const ops = computeMinimalTextOps(currentText, mergedText);
        if (ops.length === 0) {
          return { changed: false, opsCount: 0, finalText: currentText };
        }

        doc.transact(() => {
          let cursor = 0;
          for (const op of ops) {
            if (op.type === 'retain') {
              cursor += op.count;
            } else if (op.type === 'delete') {
              ytext.delete(cursor, op.count);
            } else if (op.type === 'insert') {
              ytext.insert(cursor, op.text);
              cursor += op.text.length;
            }
          }
        }, originMeta);

        const finalText = ytext.toString();
        // Update stored size_bytes
        this.sqlite.updateDocumentFile(projectId, fileId, {
          size_bytes: Buffer.byteLength(finalText, 'utf8'),
        });

        return { changed: true, opsCount: ops.length, finalText };
      },
      true,
    );
  }

  private extractBoundedPriorExcerpt(
    doc: Y.Doc,
    currentText: string,
    existing: RawTrackedChangeRecord,
  ): string {
    const decode = (relJson: unknown): number | null => {
      if (typeof relJson !== 'string' || !relJson) return null;
      try {
        const rel = Y.createRelativePositionFromJSON(JSON.parse(relJson));
        const abs = Y.createAbsolutePositionFromRelativePosition(rel, doc);
        return abs ? abs.index : null;
      } catch {
        return null;
      }
    };
    const docLen = currentText.length;
    const rawFrom = decode(existing.fromRelPosJson);
    const rawTo = decode(existing.toRelPosJson);
    if (rawFrom !== null && rawTo !== null) {
      const from = Math.max(0, Math.min(docLen, Math.min(rawFrom, rawTo)));
      const to = Math.max(0, Math.min(docLen, Math.max(rawFrom, rawTo)));
      const start = Math.max(0, from - 200);
      const end = Math.min(docLen, to + 200);
      const slice = currentText.slice(start, end);
      return slice.length > 600 ? `${slice.slice(0, 600)}…` : slice;
    }
    return currentText.length > 400 ? `${currentText.slice(0, 400)}…` : currentText;
  }

  /**
   * Synchronous multi-file CRDT Compare-And-Swap (`Y.encodeStateVector` check + atomic minimal-delta injection).
   * Verifies every touched file's live Yjs state vector matches `expectedVectors[fileId]` synchronously
   * AND pre-checks post-apply Yjs doc byte size against `maxDocStateBytes` BEFORE mutating ANY file,
   * eliminating TOCTOU live-keystroke erasure and partial multi-file failures.
   * When `staleTrackChangeIds` are supplied, marks overlapping `Y.Map('trackChanges')` entries with
   * a bounded `±200`-char `staleAfterMerge` excerpt inside the exact same `ydoc.transact` transaction.
   */
  applyMinimalDeltaMergeBatchIfUnchanged(
    projectId: string,
    fileUpdates: BatchFileMergeInput[],
    expectedVectors: Record<string, string>,
    originMeta: MinimalDeltaOriginMeta,
  ): BatchMinimalDeltaMergeResult {
    const mergedAt = new Date().toISOString();

    // Phase 1: Synchronously verify ALL expected state vectors AND pre-check post-apply doc size
    // before mutating ANY live Y.Doc or SQLite row.
    const driftedFileIds: string[] = [];
    const preparedOps = new Map<
      string,
      { ops: ReturnType<typeof computeMinimalTextOps>; staleIds: string[] }
    >();

    for (const update of fileUpdates) {
      const expected = expectedVectors[update.fileId];
      if (expected === undefined) {
        driftedFileIds.push(update.fileId);
        continue;
      }
      const key = fileDocKey(projectId, update.fileId);
      const check = this.withDoc(
        key,
        (doc) => {
          const currentVec = Buffer.from(Y.encodeStateVector(doc)).toString('base64');
          if (currentVec !== expected) {
            return { drifted: true as const };
          }
          const ytext = doc.getText(YJS_TEXT_FIELD);
          const currentText = ytext.toString();
          const ops = computeMinimalTextOps(currentText, update.mergedText);
          const staleIds = update.staleTrackChangeIds ?? [];

          if (ops.length > 0 || staleIds.length > 0) {
            // Precompute bounded pre-merge excerpts BEFORE applying ops so Y.RelativePosition
            // resolves against pre-merge offsets in `currentText` accurately!
            const priorExcerptByTcId = new Map<string, string>();
            if (staleIds.length > 0) {
              const liveTcMap = doc.getMap<RawTrackedChangeRecord>(YJS_TRACK_CHANGES_FIELD);
              for (const tcId of staleIds) {
                const existing = liveTcMap.get(tcId);
                if (existing && typeof existing === 'object') {
                  const boundedPrior =
                    update.priorCanonicalText !== undefined
                      ? update.priorCanonicalText.slice(0, 600)
                      : this.extractBoundedPriorExcerpt(doc, currentText, existing);
                  priorExcerptByTcId.set(tcId, boundedPrior);
                }
              }
            }

            // Dry-run onto an ephemeral clone to guarantee post-apply state fits within maxDocStateBytes
            const dryDoc = new Y.Doc();
            try {
              Y.applyUpdate(dryDoc, Y.encodeStateAsUpdate(doc));
              const dryText = dryDoc.getText(YJS_TEXT_FIELD);
              dryDoc.transact(() => {
                if (ops.length > 0) {
                  let cursor = 0;
                  for (const op of ops) {
                    if (op.type === 'retain') {
                      cursor += op.count;
                    } else if (op.type === 'delete') {
                      dryText.delete(cursor, op.count);
                    } else if (op.type === 'insert') {
                      dryText.insert(cursor, op.text);
                      cursor += op.text.length;
                    }
                  }
                }
                if (staleIds.length > 0) {
                  const dryTcMap = dryDoc.getMap<RawTrackedChangeRecord>(YJS_TRACK_CHANGES_FIELD);
                  for (const tcId of staleIds) {
                    const existing = dryTcMap.get(tcId);
                    if (existing && typeof existing === 'object') {
                      dryTcMap.set(tcId, {
                        ...existing,
                        staleAfterMerge: {
                          proposalId: originMeta.proposalId ?? '',
                          mergedAt,
                          priorCanonicalText: priorExcerptByTcId.get(tcId) ?? '',
                        },
                      });
                    }
                  }
                }
              });
              const projectedBytes = Y.encodeStateAsUpdate(dryDoc).byteLength;
              if (projectedBytes > this.maxDocStateBytes) {
                throw new AppError(
                  413,
                  'document_too_large',
                  `Yjs document '${key}' exceeds maximum persisted state size (${this.maxDocStateBytes} bytes)`,
                );
              }
            } finally {
              dryDoc.destroy();
            }
          }

          return { drifted: false as const, ops, staleIds };
        },
        false,
      );

      if (check.drifted) {
        driftedFileIds.push(update.fileId);
      } else {
        preparedOps.set(update.fileId, { ops: check.ops, staleIds: check.staleIds });
      }
    }

    if (driftedFileIds.length > 0) {
      return { applied: false, driftedFileIds, results: [] };
    }

    // Phase 2: All vectors matched and all post-apply sizes validated -> apply atomically
    const results: BatchMinimalDeltaMergeResult['results'] = [];

    for (const update of fileUpdates) {
      const key = fileDocKey(projectId, update.fileId);
      const prepared = preparedOps.get(update.fileId);
      const res = this.withDoc(
        key,
        (doc) => {
          const ytext = doc.getText(YJS_TEXT_FIELD);
          const currentText = ytext.toString();
          const ops = prepared?.ops ?? computeMinimalTextOps(currentText, update.mergedText);
          const staleIds = prepared?.staleIds ?? update.staleTrackChangeIds ?? [];

          if (ops.length === 0 && staleIds.length === 0) {
            return { fileId: update.fileId, changed: false, opsCount: 0, finalText: currentText };
          }

          // Precompute bounded pre-merge excerpts BEFORE mutating `ytext` so relative anchors
          // resolve accurately against pre-merge `currentText`!
          const priorExcerptByTcId = new Map<string, string>();
          if (staleIds.length > 0) {
            const tcMap = doc.getMap<RawTrackedChangeRecord>(YJS_TRACK_CHANGES_FIELD);
            for (const tcId of staleIds) {
              const existing = tcMap.get(tcId);
              if (existing && typeof existing === 'object') {
                const boundedPrior =
                  update.priorCanonicalText !== undefined
                    ? update.priorCanonicalText.slice(0, 600)
                    : this.extractBoundedPriorExcerpt(doc, currentText, existing);
                priorExcerptByTcId.set(tcId, boundedPrior);
              }
            }
          }

          doc.transact(() => {
            if (ops.length > 0) {
              let cursor = 0;
              for (const op of ops) {
                if (op.type === 'retain') {
                  cursor += op.count;
                } else if (op.type === 'delete') {
                  ytext.delete(cursor, op.count);
                } else if (op.type === 'insert') {
                  ytext.insert(cursor, op.text);
                  cursor += op.text.length;
                }
              }
            }
            if (staleIds.length > 0) {
              const tcMap = doc.getMap<RawTrackedChangeRecord>(YJS_TRACK_CHANGES_FIELD);
              for (const tcId of staleIds) {
                const existing = tcMap.get(tcId);
                if (existing && typeof existing === 'object') {
                  tcMap.set(tcId, {
                    ...existing,
                    staleAfterMerge: {
                      proposalId: originMeta.proposalId ?? '',
                      mergedAt,
                      priorCanonicalText: priorExcerptByTcId.get(tcId) ?? '',
                    },
                  });
                }
              }
            }
          }, originMeta);

          const finalText = ytext.toString();
          if (ops.length > 0) {
            this.sqlite.updateDocumentFile(projectId, update.fileId, {
              size_bytes: Buffer.byteLength(finalText, 'utf8'),
            });
          }

          return {
            fileId: update.fileId,
            changed: ops.length > 0,
            opsCount: ops.length,
            finalText,
          };
        },
        true,
      );
      results.push(res);
    }

    return { applied: true, driftedFileIds: [], results };
  }

  /**
   * Read pending human CRDT Track Changes (`Y.Map('trackChanges')`) across active text files
   * for `projectId` (optionally filtered by normalized `filterFilePath`).
   */
  listTrackChanges(projectId: string, filterFilePath?: string): TrackChangeSummary[] {
    const normalizedFilter = filterFilePath
      ? filterFilePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
      : null;

    const activeTextFiles = this.sqlite
      .listDocumentFiles(projectId, false)
      .filter((f) => f.kind === 'text')
      .filter((f) =>
        normalizedFilter ? f.path === normalizedFilter || f.id === filterFilePath : true,
      );

    const results: TrackChangeSummary[] = [];

    for (const file of activeTextFiles) {
      const key = fileDocKey(projectId, file.id);
      if (!this.hocuspocus.documents.has(key)) {
        const cached = this.getColdCachedEntry(key);
        if (cached && !cached.hasTrackChanges) {
          continue;
        }
      }
      const fileChanges = this.withDoc(
        key,
        (doc) => {
          const map = doc.getMap<RawTrackedChangeRecord>(YJS_TRACK_CHANGES_FIELD);
          const text = doc.getText(YJS_TEXT_FIELD).toString();
          if (!this.hocuspocus.documents.has(key)) {
            this.setColdCachedEntry(key, text, map.size > 0);
          }
          if (map.size === 0) return [];
          const docLen = text.length;
          const entries: TrackChangeSummary[] = [];

          const decodeRelOffset = (relJson: unknown): number | null => {
            if (typeof relJson !== 'string' || !relJson) return null;
            try {
              const parsed = JSON.parse(relJson);
              const rel = Y.createRelativePositionFromJSON(parsed);
              const abs = Y.createAbsolutePositionFromRelativePosition(rel, doc);
              return abs ? abs.index : null;
            } catch {
              return null;
            }
          };

          map.forEach((raw) => {
            if (!raw || typeof raw.id !== 'string') return;
            const kind =
              raw.kind === 'insert' || raw.kind === 'delete' || raw.kind === 'replace'
                ? raw.kind
                : null;
            if (!kind) return;

            const rawFrom = decodeRelOffset(raw.fromRelPosJson);
            const rawTo = decodeRelOffset(raw.toRelPosJson);
            if (rawFrom === null || rawTo === null) return;

            const from = Math.max(0, Math.min(docLen, Math.min(rawFrom, rawTo)));
            const to = Math.max(0, Math.min(docLen, Math.max(rawFrom, rawTo)));

            let line = 1;
            for (let i = 0; i < from; i += 1) {
              if (text.charCodeAt(i) === 10) line += 1;
            }

            const excerptStart = Math.max(0, from - 40);
            const excerptEnd = Math.min(docLen, to + 40);
            const contextExcerpt = text.slice(excerptStart, excerptEnd);

            const rawStale = raw.staleAfterMerge;
            let staleAfterMerge: StaleAfterMergeInfo | undefined;
            if (
              rawStale &&
              typeof rawStale === 'object' &&
              typeof (rawStale as { proposalId?: unknown }).proposalId === 'string' &&
              typeof (rawStale as { mergedAt?: unknown }).mergedAt === 'string'
            ) {
              staleAfterMerge = {
                proposalId: (rawStale as { proposalId: string }).proposalId,
                mergedAt: (rawStale as { mergedAt: string }).mergedAt,
                priorCanonicalText:
                  typeof (rawStale as { priorCanonicalText?: unknown }).priorCanonicalText === 'string'
                    ? (rawStale as { priorCanonicalText: string }).priorCanonicalText
                    : '',
              };
            }

            entries.push({
              id: raw.id,
              kind,
              file_id: file.id,
              file_path: file.path,
              line,
              from,
              to,
              deleted_text: typeof raw.deletedText === 'string' ? raw.deletedText : '',
              inserted_text: typeof raw.insertedText === 'string' ? raw.insertedText : '',
              author_principal_id:
                typeof raw.authorPrincipalId === 'string' ? raw.authorPrincipalId : '',
              author_name: typeof raw.authorName === 'string' ? raw.authorName : '',
              author_color: typeof raw.authorColor === 'string' ? raw.authorColor : '',
              created_at: typeof raw.createdAt === 'string' ? raw.createdAt : '',
              updated_at: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
              context_excerpt: contextExcerpt,
              ...(staleAfterMerge ? { stale_after_merge: staleAfterMerge } : {}),
            });
          });

          return entries;
        },
        false,
      );

      results.push(...fileChanges);
    }

    results.sort(
      (a, b) => a.file_path.localeCompare(b.file_path) || a.line - b.line || a.from - b.from,
    );
    return results;
  }

  /**
   * Read all current project text files from CRDT keyed by POSIX path.
   */
  readAllCanonicalTextFiles(projectId: string): Record<string, string> {
    const files = this.sqlite.listDocumentFiles(projectId, false);
    const out: Record<string, string> = {};
    for (const f of files) {
      if (f.kind === 'text') {
        out[f.path] = this.getFileText(projectId, f.id);
      }
    }
    return out;
  }

  /**
   * Materialize current CRDT + Blob state to `refs/heads/main` via pure bare Git plumbing
   * and record a `Revision` snapshot in SQLite.
   */
  async snapshotToGit(projectId: string, opts: SnapshotToGitOptions): Promise<Revision> {
    const project = this.sqlite.getProjectById(projectId);
    if (!project) {
      throw new Error(`Project ${projectId} not found`);
    }

    const canUseCleanFastPath =
      !opts.forceCommit && (!opts.extraParents || opts.extraParents.length === 0);
    if (canUseCleanFastPath && project.head_revision_id) {
      const clean = this.cleanHeadCommitByProject.get(projectId);
      if (clean && clean.revisionId === project.head_revision_id) {
        const existingRev = this.sqlite.getRevisionById(projectId, clean.revisionId);
        if (existingRev && existingRev.git_commit_oid === clean.commitOid) {
          return existingRev;
        }
      }
    }

    const epochBefore = this.projectMutationEpoch.get(projectId) ?? 0;
    const activeFiles = this.sqlite.listDocumentFiles(projectId, false);
    const treeEntries: Record<string, ResolvedTreeEntryInput> = {};
    for (const f of activeFiles) {
      if (f.kind === 'text') {
        const text = this.getFileText(projectId, f.id);
        treeEntries[f.path] = { kind: 'content', content: text };
        const sizeBytes = Buffer.byteLength(text, 'utf8');
        if (sizeBytes !== f.size_bytes) {
          this.sqlite.updateDocumentFile(projectId, f.id, { size_bytes: sizeBytes });
        }
      } else if (f.blob_sha256) {
        const cachedGitOid = this.git.getCachedGitBlobOid(projectId, f.blob_sha256);
        if (cachedGitOid) {
          treeEntries[f.path] = { kind: 'oid', oid: cachedGitOid };
        } else {
          const data = await this.blobs.get(f.blob_sha256);
          if (data) {
            treeEntries[f.path] = {
              kind: 'content',
              content: data,
              contentSha256: f.blob_sha256,
            };
          }
        }
      }
    }

    const treeOid = await this.git.writeTreeFromResolvedEntries(projectId, treeEntries);
    const currentHeadOid = await this.git.resolveRef(projectId, CANONICAL_MAIN_REF);

    // If tree hasn't changed and caller didn't force a commit (e.g. manual checkpoint / merge commit), return existing head revision
    if (
      currentHeadOid &&
      !opts.forceCommit &&
      (!opts.extraParents || opts.extraParents.length === 0)
    ) {
      const currentTreeOid = await this.git.getCommitTreeOid(projectId, currentHeadOid);
      if (currentTreeOid === treeOid && project.head_revision_id) {
        const existingRev = this.sqlite.getRevisionById(projectId, project.head_revision_id);
        if (existingRev) {
          if ((this.projectMutationEpoch.get(projectId) ?? 0) === epochBefore) {
            this.cleanHeadCommitByProject.set(projectId, {
              revisionId: existingRev.id,
              commitOid: existingRev.git_commit_oid,
            });
          }
          this.clearProjectDirty(projectId);
          return existingRev;
        }
      }
    }

    const parents: string[] = [];
    if (currentHeadOid) parents.push(currentHeadOid);
    if (opts.extraParents) {
      for (const p of opts.extraParents) {
        if (!parents.includes(p)) parents.push(p);
      }
    }

    const message =
      opts.summary?.trim() ||
      opts.label?.trim() ||
      `CoLaTeX ${opts.kind} snapshot`;

    const commitOid = await this.git.commitTree(projectId, {
      treeOid,
      parents,
      message,
      authorName: opts.authorPrincipal.display_name,
      authorEmail: `${opts.authorPrincipal.handle}@colatex.local`,
      trailers: opts.trailers,
    });

    await this.git.updateRef(projectId, CANONICAL_MAIN_REF, commitOid, currentHeadOid ?? undefined);

    const stateVectors = this.getProjectStateVectors(projectId);
    const now = new Date().toISOString();
    const revision: Revision = {
      id: createPrefixedId('rev'),
      project_id: projectId,
      git_commit_oid: commitOid,
      parent_commit_oids: parents,
      yjs_state_vectors: stateVectors,
      kind: opts.kind,
      label: opts.label ?? null,
      summary: opts.summary ?? message,
      created_by_principal_id: opts.authorPrincipal.id,
      created_at: now,
    };

    this.sqlite.insertRevision(revision);
    this.sqlite.updateProject(projectId, {
      head_revision_id: revision.id,
      updated_at: now,
    });

    if ((this.projectMutationEpoch.get(projectId) ?? 0) === epochBefore) {
      this.cleanHeadCommitByProject.set(projectId, {
        revisionId: revision.id,
        commitOid: revision.git_commit_oid,
      });
    }
    this.clearProjectDirty(projectId);

    return revision;
  }

  async destroy(): Promise<void> {
    if (this.destroyed) return;
    await this.flushAllDirtySnapshots();
    this.destroyed = true;
    // Persist all open live documents before shutting down
    for (const [docKey, doc] of this.hocuspocus.documents.entries()) {
      this.persistDoc(docKey, doc);
    }
    await this.hocuspocus.destroy();
  }
}
