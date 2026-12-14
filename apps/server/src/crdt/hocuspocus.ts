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
import type { BareGitStore } from '../adapters/git.js';
import type { SqliteStore } from '../adapters/sqlite.js';
import type { AuthService } from '../middleware/auth.js';
import type { MiddlewarePipeline } from '../middleware/guardrails.js';

export const YJS_TEXT_FIELD = 'content';
export const YJS_MANIFEST_MAP_FIELD = 'files';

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

/**
 * Real-Time CRDT Gateway (`@hocuspocus/server` on `/ws/yjs`) + CRDT <-> Git Bridge.
 * Manages multiplexed per-file `Y.Doc`s with SQLite persistence, 25s keepalive,
 * auth verification, `snapshotToGit`, and minimal-delta CRDT merge injection.
 */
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
  private destroyed = false;

  constructor(deps: {
    sqlite: SqliteStore;
    git: BareGitStore;
    blobs: BlobStore;
    auth: AuthService;
    middleware: MiddlewarePipeline;
    autoSnapshotIdleMs?: number;
    onAutoSnapshot?: (projectId: string, revision: Revision) => void;
  }) {
    this.sqlite = deps.sqlite;
    this.git = deps.git;
    this.blobs = deps.blobs;
    this.auth = deps.auth;
    this.middleware = deps.middleware;
    this.autoSnapshotIdleMs = deps.autoSnapshotIdleMs ?? CRDT_MATERIALIZE_QUIESCENCE_MS;
    this.onAutoSnapshot = deps.onAutoSnapshot;

    this.hocuspocus = new Hocuspocus({
      name: 'colatex-crdt',
      timeout: WS_KEEPALIVE_INTERVAL_MS,
      debounce: 500,
      maxDebounce: 2000,
      quiet: true,
      stopOnSignals: false,
      onAuthenticate: async ({ token, documentName, requestHeaders, connection }) => {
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

        // Agents are read-only on canonical live Y.Doc in Phase 1 (P1 Non-Destructive Isolation)
        if (ctx.principal.kind === 'agent' || access.effectiveCapability !== 'co-editor') {
          connection.readOnly = true;
        }

        return {
          principal: ctx.principal,
          projectId,
          effectiveCapability: access.effectiveCapability,
        };
      },
      onLoadDocument: async ({ documentName, document }) => {
        const stored = this.sqlite.getYjsDocument(documentName);
        if (stored && stored.state_blob.byteLength > 0) {
          Y.applyUpdate(document, stored.state_blob);
        }
        return document;
      },
      onStoreDocument: async ({ documentName, document }) => {
        this.persistDoc(documentName, document);
      },
      onChange: async ({ documentName, context }) => {
        const projectId = parseProjectIdFromDocKey(documentName);
        if (!projectId) return;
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

  handleWebSocketConnection(socket: WebSocket, request: IncomingMessage): void {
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
      this.persistDoc(docKey, doc);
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
    const state = Y.encodeStateAsUpdate(doc);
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
    return this.withDoc(key, (doc) => doc.getText(YJS_TEXT_FIELD).toString(), false);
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
   */
  getProjectStateVectors(projectId: string): Record<string, string> {
    const files = this.sqlite.listDocumentFiles(projectId, false);
    const vectors: Record<string, string> = {};
    for (const f of files) {
      if (f.kind !== 'text') continue;
      const key = fileDocKey(projectId, f.id);
      vectors[f.id] = this.withDoc(
        key,
        (doc) => Buffer.from(Y.encodeStateVector(doc)).toString('base64'),
        false,
      );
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

    const activeFiles = this.sqlite.listDocumentFiles(projectId, false);
    const treeEntries: Record<string, string | Buffer> = {};
    for (const f of activeFiles) {
      if (f.kind === 'text') {
        const text = this.getFileText(projectId, f.id);
        treeEntries[f.path] = text;
        const sizeBytes = Buffer.byteLength(text, 'utf8');
        if (sizeBytes !== f.size_bytes) {
          this.sqlite.updateDocumentFile(projectId, f.id, { size_bytes: sizeBytes });
        }
      } else if (f.blob_sha256) {
        const data = await this.blobs.get(f.blob_sha256);
        if (data) {
          treeEntries[f.path] = data;
        }
      }
    }

    const treeOid = await this.git.writeTreeFromFiles(projectId, treeEntries);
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
