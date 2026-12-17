import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  API_BASE_PATH,
  type CommentThread,
  type CompileReport,
  type CreateProposalRequest,
  type DiscussionMessage,
  type DiscussionThread,
  type DocumentFile,
  type ProjectManifestResponse,
  type Proposal,
  type ProposalAsset,
  type UpdateProposalRequest,
  YJS_WS_PATH,
  fileDocKey,
  manifestDocKey,
} from '@colatex/shared';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import WebSocket from 'ws';
import * as Y from 'yjs';

export type FetchLike = typeof fetch;

export interface HubClientOptions {
  hubUrl: string;
  projectId: string;
  token?: string;
  fetchImpl?: FetchLike;
}

export interface HubFileResponse {
  path: string;
  content: string;
  revId?: string;
  etag?: string;
  notModified?: boolean;
}

export type HubProposalFileEntry =
  | string
  | {
      base?: string;
      proposed: string;
      current?: string;
      merged?: string;
      merged_hash?: string;
      has_drift?: boolean;
      no_op_merge?: boolean;
    };

export interface HubProposalDetail extends Proposal {
  files?: Record<string, HubProposalFileEntry>;
  file_contents?: Record<string, HubProposalFileEntry>;
  proposed_assets?: ProposalAsset[];
}

export interface HubTrackChange {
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
  context_excerpt?: string;
}

function extractProposedFileContent(
  entry: HubProposalFileEntry | unknown,
  preferMerged = false,
): string | null {
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object') {
    if (preferMerged && 'merged' in entry) {
      const merged = (entry as { merged?: unknown }).merged;
      if (typeof merged === 'string') return merged;
    }
    if ('proposed' in entry) {
      const proposed = (entry as { proposed?: unknown }).proposed;
      if (typeof proposed === 'string') return proposed;
    }
  }
  return null;
}

export const SAFE_ENTITY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const PATH_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WINDOWS_TRAILING_DOT_OR_SPACE_RE = /[. ]$/;
export const FORBIDDEN_PROJECT_BASENAMES = new Set([
  '.latexmkrc',
  'latexmkrc',
  'texmf.cnf',
  '_colatex_draft_entry.tex',
  '.git',
  '.colatex',
  '.claude',
  '.cursor',
  '.codex',
  '.vscode',
  '.mcp.json',
  'claude.md',
  '.envrc',
  '.aider.conf.yml',
]);

/**
 * Strictly validate an entity ID (`projectId`, `proposalId`) so path traversal IDs such as
 * `".."` or `"."` can never escape or wipe local cache directories.
 */
export function assertSafeEntityId(id: string, label = 'id'): string {
  if (typeof id !== 'string' || !SAFE_ENTITY_ID_RE.test(id)) {
    throw new Error(`Invalid ${label}: "${String(id)}"`);
  }
  return id;
}

/**
 * Strictly validate a 64-character hexadecimal SHA-256 blob digest.
 */
export function assertValidSha256(sha256: string): string {
  if (typeof sha256 !== 'string' || !SHA256_HEX_RE.test(sha256)) {
    throw new Error(`Invalid SHA-256 hash: "${String(sha256)}"`);
  }
  return sha256.toLowerCase();
}

/**
 * Check whether a relative project file path targets a dangerous TeX/latexmk config file
 * (`.latexmkrc`, `latexmkrc`, `texmf.cnf`), reserved harness/editor config directory or file
 * (`.colatex`, `.claude`, `.cursor`, `.codex`, `.vscode`, `.mcp.json`, `CLAUDE.md`, `.envrc`,
 * `.aider.conf.yml`), or contains ASCII control characters. Project `AGENTS.md` remains allowed.
 */
export function isForbiddenProjectFilePath(relativePath: string): boolean {
  if (PATH_CONTROL_CHAR_RE.test(relativePath)) return true;
  const cleaned = relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!cleaned) return false;
  const parts = cleaned.split('/').filter(Boolean);
  return parts.some(
    (segment) =>
      FORBIDDEN_PROJECT_BASENAMES.has(segment.toLowerCase()) ||
      WINDOWS_TRAILING_DOT_OR_SPACE_RE.test(segment),
  );
}

/**
 * Verify that `targetPath` (and its nearest existing ancestor directory) does not escape
 * `baseDir` via symlinks.
 */
function assertNoSymlinkEscapeSync(resolvedBase: string, resolvedTarget: string): void {
  let realBase: string;
  try {
    realBase = fsSync.realpathSync(resolvedBase);
  } catch {
    // baseDir does not exist yet on disk; nothing to traverse via symlink inside it
    return;
  }

  // Walk upward from targetPath to the nearest existing path on disk and confirm its realpath stays within realBase
  let cursor = resolvedTarget;
  while (true) {
    try {
      const lstat = fsSync.lstatSync(cursor);
      if (lstat.isSymbolicLink()) {
        // Check symlink destination via realpath (or reject dangling symlinks outright)
        let realCursor: string;
        try {
          realCursor = fsSync.realpathSync(cursor);
        } catch {
          throw new Error(`Symlink escape rejected: "${resolvedTarget}"`);
        }
        if (realCursor !== realBase && !realCursor.startsWith(`${realBase}${path.sep}`)) {
          throw new Error(`Symlink escape rejected: "${resolvedTarget}"`);
        }
      } else {
        const realCursor = fsSync.realpathSync(cursor);
        if (realCursor !== realBase && !realCursor.startsWith(`${realBase}${path.sep}`)) {
          throw new Error(`Symlink escape rejected: "${resolvedTarget}"`);
        }
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
}

/**
 * Safely resolve a relative POSIX file path inside `baseDir`, preventing path traversal,
 * symlink escapes, and dangerous TeX config files (`.latexmkrc`, `latexmkrc`, `texmf.cnf`).
 */
export function resolveSafeProjectPath(baseDir: string, relativePath: string): string {
  const cleaned = relativePath.replace(/\\/g, '/');
  if (
    !cleaned ||
    PATH_CONTROL_CHAR_RE.test(cleaned) ||
    cleaned.startsWith('/') ||
    /^[a-zA-Z]:/.test(cleaned)
  ) {
    throw new Error(`Invalid project file path: "${relativePath}"`);
  }
  if (isForbiddenProjectFilePath(cleaned)) {
    throw new Error(`Forbidden project file rejected: "${relativePath}"`);
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, cleaned);
  if (
    resolvedTarget !== resolvedBase &&
    !resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)
  ) {
    throw new Error(`Path traversal rejected: "${relativePath}"`);
  }
  assertNoSymlinkEscapeSync(resolvedBase, resolvedTarget);
  return resolvedTarget;
}

/**
 * Atomically write text or binary bytes to disk via temp file + rename.
 * When `opts.mode` is provided (e.g. `0o600`), the temporary file is created directly with that
 * mode so secrets are never transiently world-readable.
 */
export async function atomicWriteFile(
  filePath: string,
  content: string | Uint8Array,
  opts?: { mode?: number; dirMode?: number; baseDir?: string },
): Promise<void> {
  if (opts?.baseDir) {
    assertNoSymlinkEscapeSync(path.resolve(opts.baseDir), path.resolve(filePath));
  }
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, ...(opts?.dirMode !== undefined ? { mode: opts.dirMode } : {}) });
  const tmpName = `.colatex-tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  await fs.writeFile(
    tmpPath,
    content,
    opts?.mode !== undefined ? { mode: opts.mode } : undefined,
  );
  if (opts?.mode !== undefined) {
    try {
      await fs.chmod(tmpPath, opts.mode);
    } catch {
      // ignore chmod restrictions on exotic FS
    }
  }
  await fs.rename(tmpPath, filePath);
}

/**
 * Canonical REST client for the CoLaTeX Hub Server (`/api/v1/projects/:projectId/...`).
 */
export class HubClient {
  readonly hubUrl: string;
  readonly projectId: string;
  readonly token?: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: HubClientOptions) {
    this.hubUrl = options.hubUrl.replace(/\/+$/, '');
    this.projectId = options.projectId;
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  get projectApiBase(): string {
    return `${this.hubUrl}${API_BASE_PATH}/projects/${encodeURIComponent(this.projectId)}`;
  }

  get yjsWsUrl(): string {
    const parsed = new URL(this.hubUrl);
    parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    parsed.pathname = YJS_WS_PATH;
    parsed.search = '';
    return parsed.toString();
  }

  private buildHeaders(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { ...extra };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async requestJson<T>(url: string, init?: RequestInit): Promise<T> {
    const res = await this.fetchImpl(url, {
      ...init,
      headers: this.buildHeaders(init?.headers as Record<string, string> | undefined),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Hub API ${init?.method ?? 'GET'} ${url} failed (${res.status}): ${text}`);
    }
    if (res.status === 204) {
      return undefined as T;
    }
    return (await res.json()) as T;
  }

  async getManifest(opts?: { ensureSnapshot?: boolean }): Promise<ProjectManifestResponse> {
    const url = new URL(`${this.projectApiBase}/manifest`);
    if (opts?.ensureSnapshot) {
      url.searchParams.set('ensure_snapshot', 'true');
    }
    return this.requestJson<ProjectManifestResponse>(url.toString());
  }

  async getFile(
    relativePath: string,
    opts?: { rev?: string; proposalId?: string; ifNoneMatch?: string },
  ): Promise<HubFileResponse> {
    const encodedPath = relativePath
      .replace(/^\/+/, '')
      .split('/')
      .map(encodeURIComponent)
      .join('/');
    const url = new URL(`${this.projectApiBase}/files/${encodedPath}`);
    if (opts?.rev) url.searchParams.set('rev', opts.rev);
    if (opts?.proposalId) url.searchParams.set('proposal_id', opts.proposalId);

    const extraHeaders = opts?.ifNoneMatch ? { 'If-None-Match': opts.ifNoneMatch } : undefined;
    const res = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: this.buildHeaders(extraHeaders),
    });
    if (res.status === 304) {
      return {
        path: relativePath,
        content: '',
        revId: res.headers.get('x-rev-id') ?? undefined,
        etag: res.headers.get('etag') ?? opts?.ifNoneMatch,
        notModified: true,
      };
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Hub API GET file "${relativePath}" failed (${res.status}): ${text}`);
    }

    const contentType = res.headers.get('content-type') ?? '';
    const revId = res.headers.get('x-rev-id') ?? undefined;
    const etag = res.headers.get('etag') ?? undefined;

    if (contentType.includes('application/json')) {
      const data = (await res.json()) as Record<string, unknown>;
      const content =
        typeof data.content === 'string'
          ? data.content
          : typeof data.text === 'string'
            ? data.text
            : '';
      return {
        path: typeof data.path === 'string' ? data.path : relativePath,
        content,
        revId: typeof data.rev_id === 'string' ? data.rev_id : revId,
        etag: typeof data.etag === 'string' ? data.etag : etag,
      };
    }

    const text = await res.text();
    return { path: relativePath, content: text, revId, etag };
  }

  async getBlob(sha256: string): Promise<Buffer> {
    const cleanSha = assertValidSha256(sha256);
    const url = `${this.projectApiBase}/blobs/${encodeURIComponent(cleanSha)}`;
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers: this.buildHeaders(),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Hub API GET blob "${cleanSha}" failed (${res.status}): ${text}`);
    }
    const arr = await res.arrayBuffer();
    return Buffer.from(arr);
  }

  async uploadBlob(
    data: Buffer | Uint8Array,
    mimeType = 'application/octet-stream',
  ): Promise<{ sha256: string; size_bytes: number; mime_type: string }> {
    const url = `${this.projectApiBase}/blobs`;
    const bodyBytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: this.buildHeaders({ 'Content-Type': mimeType }),
      body: bodyBytes,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Hub API POST blob failed (${res.status}): ${text}`);
    }
    const json = (await res.json()) as Partial<{
      sha256: string;
      size_bytes: number;
      mime_type: string;
    }>;
    const sha256 =
      typeof json.sha256 === 'string' && json.sha256.length === 64
        ? json.sha256.toLowerCase()
        : crypto.createHash('sha256').update(data).digest('hex');
    return {
      sha256,
      size_bytes: typeof json.size_bytes === 'number' ? json.size_bytes : data.byteLength,
      mime_type: typeof json.mime_type === 'string' ? json.mime_type : mimeType,
    };
  }

  async registerBinaryFile(
    relativePath: string,
    sha256: string,
    mimeType: string,
    sizeBytes: number,
  ): Promise<DocumentFile> {
    const raw = await this.requestJson<DocumentFile | { file: DocumentFile }>(
      `${this.projectApiBase}/files`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: relativePath.replace(/\\/g, '/').replace(/^\/+/, ''),
          kind: 'binary',
          blob_sha256: sha256.toLowerCase(),
          mime_type: mimeType,
          size_bytes: sizeBytes,
        }),
      },
    );
    return raw && typeof raw === 'object' && 'file' in raw && raw.file
      ? raw.file
      : (raw as DocumentFile);
  }

  async getProposal(proposalId: string): Promise<HubProposalDetail> {
    const raw = await this.requestJson<HubProposalDetail | { proposal: HubProposalDetail }>(
      `${this.projectApiBase}/proposals/${encodeURIComponent(proposalId)}`,
    );
    if (raw && typeof raw === 'object' && 'proposal' in raw && raw.proposal) {
      return raw.proposal;
    }
    return raw as HubProposalDetail;
  }

  async listProposals(): Promise<Proposal[]> {
    const raw = await this.requestJson<Proposal[] | { proposals: Proposal[] }>(
      `${this.projectApiBase}/proposals`,
    );
    return Array.isArray(raw) ? raw : (raw.proposals ?? []);
  }

  async createProposal(payload: CreateProposalRequest): Promise<Proposal> {
    const raw = await this.requestJson<Proposal | { proposal: Proposal }>(
      `${this.projectApiBase}/proposals`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    );
    return raw && typeof raw === 'object' && 'proposal' in raw && raw.proposal
      ? raw.proposal
      : (raw as Proposal);
  }

  async updateProposal(proposalId: string, payload: UpdateProposalRequest): Promise<Proposal> {
    const raw = await this.requestJson<Proposal | { proposal: Proposal }>(
      `${this.projectApiBase}/proposals/${encodeURIComponent(proposalId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    );
    return raw && typeof raw === 'object' && 'proposal' in raw && raw.proposal
      ? raw.proposal
      : (raw as Proposal);
  }

  async getComments(): Promise<CommentThread[]> {
    const raw = await this.requestJson<CommentThread[] | { threads?: CommentThread[]; comments?: CommentThread[] }>(
      `${this.projectApiBase}/comments`,
    );
    if (Array.isArray(raw)) return raw;
    return raw.threads ?? raw.comments ?? [];
  }

  async getTrackChanges(opts?: { filePath?: string }): Promise<HubTrackChange[]> {
    const url = new URL(`${this.projectApiBase}/track-changes`);
    if (opts?.filePath) {
      url.searchParams.set('file_path', opts.filePath);
    }
    const res = await this.fetchImpl(url.toString(), {
      method: 'GET',
      headers: this.buildHeaders(),
    });
    if (res.status === 404) return [];
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Hub API GET track-changes failed (${res.status}): ${text}`);
    }
    const raw = (await res.json()) as
      | HubTrackChange[]
      | { track_changes?: HubTrackChange[] };
    if (Array.isArray(raw)) return raw;
    return raw.track_changes ?? [];
  }

  async getDiscussions(): Promise<DiscussionThread[]> {
    const raw = await this.requestJson<DiscussionThread[] | { threads?: DiscussionThread[]; discussions?: DiscussionThread[] }>(
      `${this.projectApiBase}/discussions`,
    );
    if (Array.isArray(raw)) return raw;
    return raw.threads ?? raw.discussions ?? [];
  }

  async getDiscussionMessages(threadId: string): Promise<DiscussionMessage[]> {
    const raw = await this.requestJson<DiscussionMessage[] | { messages?: DiscussionMessage[] }>(
      `${this.projectApiBase}/discussions/${encodeURIComponent(threadId)}/messages`,
    );
    if (Array.isArray(raw)) return raw;
    return raw.messages ?? [];
  }

  async getLatestDiagnostics(): Promise<CompileReport | null> {
    const url = `${this.projectApiBase}/diagnostics/latest`;
    const res = await this.fetchImpl(url, {
      method: 'GET',
      headers: this.buildHeaders(),
    });
    if (res.status === 404) return null;
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Hub API GET diagnostics/latest failed (${res.status}): ${text}`);
    }
    const raw = (await res.json()) as CompileReport | { report?: CompileReport | null };
    if (raw && typeof raw === 'object' && 'report' in raw) {
      return raw.report ?? null;
    }
    return raw as CompileReport;
  }

  /**
   * Publish metadata-only `CompileReport` JSON to Hub (never uploads PDFs).
   */
  async publishDiagnostics(report: CompileReport): Promise<void> {
    // Strip localhost-only pdf_url so Hub stores clean metadata
    const metadataOnly: CompileReport = {
      ...report,
      pdf_url: undefined,
    };
    await this.requestJson<unknown>(`${this.projectApiBase}/diagnostics`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metadataOnly),
    });
  }
}

export interface ProjectMirrorOptions {
  hub: HubClient;
  cacheRoot?: string;
  localOnly?: boolean;
  connectYjs?: boolean;
  onFileChanged?: (relativePath: string) => void;
  onSyncError?: (error: Error) => void;
}

export interface ProjectCachePaths {
  cacheRoot: string;
  blobsDir: string;
  projectDir: string;
  workDir: string;
  canonicalBuildDir: string;
  previewsDir: string;
  previewBuildsDir: string;
}

export function resolveProjectCachePaths(
  projectId: string,
  cacheRoot = path.join(os.homedir(), '.cache', 'colatex'),
): ProjectCachePaths {
  const safeId = assertSafeEntityId(projectId, 'projectId');
  const resolvedRoot = path.resolve(cacheRoot);
  const projectDir = path.join(resolvedRoot, 'projects', safeId);
  return {
    cacheRoot: resolvedRoot,
    blobsDir: path.join(resolvedRoot, 'blobs'),
    projectDir,
    workDir: path.join(projectDir, 'work'),
    canonicalBuildDir: path.join(projectDir, 'build', 'canonical'),
    previewsDir: path.join(projectDir, 'previews'),
    previewBuildsDir: path.join(projectDir, 'build', 'previews'),
  };
}

const MIRROR_SYNC_CONCURRENCY = 6;

/**
 * Run an async worker over `items` with a bounded concurrency pool while preserving result order.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

export interface SerializedDiskWriterHandle {
  schedule: () => Promise<void>;
  stop: () => void;
}

/**
 * Serializes rapid Yjs-to-disk writes per file using a coalescing `inFlight`/`dirty` loop so
 * concurrent `ytext.observe` notifications can never race out-of-order and revert newer edits on disk.
 */
export function createSerializedYjsDiskWriter(options: {
  readText: () => string;
  writeText: (text: string) => Promise<void>;
  onWritten?: () => void;
  onError?: (err: Error) => void;
}): SerializedDiskWriterHandle {
  let inFlight: Promise<void> | null = null;
  let dirty = false;
  let stopped = false;

  const drain = async (): Promise<void> => {
    try {
      while (dirty && !stopped) {
        dirty = false;
        const text = options.readText();
        if (text.length === 0) continue;
        try {
          await options.writeText(text);
          if (!stopped) {
            options.onWritten?.();
          }
        } catch (err) {
          options.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
      }
    } finally {
      inFlight = null;
      if (dirty && !stopped) {
        inFlight = drain();
      }
    }
  };

  return {
    schedule: () => {
      if (stopped) return Promise.resolve();
      dirty = true;
      if (!inFlight) {
        inFlight = drain();
      }
      return inFlight;
    },
    stop: () => {
      stopped = true;
      dirty = false;
    },
  };
}

/**
 * Mirrors a CoLaTeX project's canonical text files (REST + live Yjs CRDT via Hocuspocus)
 * and content-addressed SHA-256 binary blobs (hardlinked) into `~/.cache/colatex/projects/<id>/work/`.
 */
export class ProjectMirror {
  readonly hub: HubClient;
  readonly paths: ProjectCachePaths;
  readonly localOnly: boolean;
  private readonly connectYjs: boolean;
  private readonly onFileChanged?: (relativePath: string) => void;
  private readonly onSyncError?: (error: Error) => void;

  private filesById = new Map<string, DocumentFile>();
  private fileIdByPathMap: Record<string, string> = {};
  private readonly workBinaryShaByPath = new Map<string, string>();
  private rootTexPath = 'main.tex';

  private wsClient: HocuspocusProviderWebsocket | null = null;
  private manifestProvider: HocuspocusProvider | null = null;
  private readonly fileProviders = new Map<string, HocuspocusProvider>();
  private readonly fileDocs = new Map<string, Y.Doc>();
  private readonly fileDiskWriters = new Map<string, SerializedDiskWriterHandle>();
  private readonly materializeQueues = new Map<string, Promise<unknown>>();

  constructor(options: ProjectMirrorOptions) {
    this.hub = options.hub;
    this.paths = resolveProjectCachePaths(options.hub.projectId, options.cacheRoot);
    this.localOnly = options.localOnly ?? false;
    this.connectYjs = options.connectYjs ?? true;
    this.onFileChanged = options.onFileChanged;
    this.onSyncError = options.onSyncError;
  }

  getRootTexPath(): string {
    return this.rootTexPath;
  }

  getFileIdByPath(): Record<string, string> {
    return { ...this.fileIdByPathMap };
  }

  getTrackedFiles(): DocumentFile[] {
    return Array.from(this.filesById.values());
  }

  /**
   * Initialize directories, fetch manifest + all text/binary files from Hub,
   * and optionally attach live Hocuspocus Yjs subscriptions.
   */
  async start(): Promise<ProjectManifestResponse> {
    await fs.mkdir(this.paths.cacheRoot, { recursive: true, mode: 0o700 });
    await fs.chmod(this.paths.cacheRoot, 0o700).catch(() => undefined);
    await Promise.all([
      fs.mkdir(this.paths.blobsDir, { recursive: true, mode: 0o700 }),
      fs.mkdir(this.paths.workDir, { recursive: true, mode: 0o700 }),
      fs.mkdir(this.paths.canonicalBuildDir, { recursive: true, mode: 0o700 }),
      fs.mkdir(this.paths.previewsDir, { recursive: true, mode: 0o700 }),
      fs.mkdir(this.paths.previewBuildsDir, { recursive: true, mode: 0o700 }),
    ]);

    const manifest = await this.syncFromHub();

    if (this.connectYjs) {
      this.startYjsMirror(manifest);
    }

    return manifest;
  }

  /**
   * Perform a full REST snapshot sync of canonical text files and hardlinked SHA-256 blobs.
   */
  async syncFromHub(): Promise<ProjectManifestResponse> {
    const manifest = await this.hub.getManifest();
    this.filesById.clear();
    this.fileIdByPathMap = {};

    const activeFiles = manifest.files.filter(
      (f) => !f.deleted_at && !isForbiddenProjectFilePath(f.path),
    );
    for (const file of activeFiles) {
      this.filesById.set(file.id, file);
      this.fileIdByPathMap[file.path] = file.id;
      if (manifest.project.root_tex_file_id && file.id === manifest.project.root_tex_file_id) {
        this.rootTexPath = file.path;
      }
    }

    await mapWithConcurrency(activeFiles, MIRROR_SYNC_CONCURRENCY, async (file) => {
      if (file.kind === 'binary' && file.blob_sha256) {
        const sha = assertValidSha256(file.blob_sha256);
        await this.ensureHardlinkedBlob(sha, this.paths.workDir, file.path);
        this.workBinaryShaByPath.set(file.path, sha);
      } else if (file.kind === 'text') {
        const fetched = await this.hub.getFile(file.path);
        const targetPath = resolveSafeProjectPath(this.paths.workDir, file.path);
        await atomicWriteFile(targetPath, fetched.content, { baseDir: this.paths.workDir });
      }
    });

    return manifest;
  }

  /**
   * Re-fetch the project manifest from Hub, download & hardlink any newly added or
   * updated binary figure assets (comparing `blob_sha256`), and attach live Yjs sync
   * for any newly added text files without restarting the daemon.
   */
  async refreshManifestAssets(): Promise<ProjectManifestResponse> {
    const manifest = await this.hub.getManifest();
    const prevIds = new Set(this.filesById.keys());

    this.filesById.clear();
    this.fileIdByPathMap = {};

    const activeFiles = manifest.files.filter(
      (f) => !f.deleted_at && !isForbiddenProjectFilePath(f.path),
    );
    for (const file of activeFiles) {
      this.filesById.set(file.id, file);
      this.fileIdByPathMap[file.path] = file.id;
      if (manifest.project.root_tex_file_id && file.id === manifest.project.root_tex_file_id) {
        this.rootTexPath = file.path;
      }
    }

    await mapWithConcurrency(activeFiles, MIRROR_SYNC_CONCURRENCY, async (file) => {
      if (file.kind === 'binary' && file.blob_sha256) {
        const sha = assertValidSha256(file.blob_sha256);
        const destPath = resolveSafeProjectPath(this.paths.workDir, file.path);
        let existsOnDisk = false;
        try {
          await fs.access(destPath);
          existsOnDisk = true;
        } catch {
          existsOnDisk = false;
        }

        if (!existsOnDisk || this.workBinaryShaByPath.get(file.path) !== sha) {
          await this.ensureHardlinkedBlob(sha, this.paths.workDir, file.path);
          this.workBinaryShaByPath.set(file.path, sha);
        }
      } else if (file.kind === 'text' && !prevIds.has(file.id)) {
        try {
          const fetched = await this.hub.getFile(file.path);
          const targetPath = resolveSafeProjectPath(this.paths.workDir, file.path);
          await atomicWriteFile(targetPath, fetched.content, { baseDir: this.paths.workDir });
        } catch (err) {
          this.onSyncError?.(err instanceof Error ? err : new Error(String(err)));
        }
        if (this.connectYjs && this.wsClient) {
          this.attachFileYjsDoc(file);
        }
      }
    });

    return manifest;
  }

  /**
   * Ensure a SHA-256 binary blob is cached under `<cacheRoot>/blobs/<sha256>`
   * and hardlinked into `<targetDir>/<relativePath>`.
   */
  async ensureHardlinkedBlob(
    sha256: string,
    targetDir: string,
    relativePath: string,
  ): Promise<string> {
    const cleanHash = assertValidSha256(sha256);
    const blobPath = path.join(this.paths.blobsDir, cleanHash);
    try {
      await fs.access(blobPath);
    } catch {
      const data = await this.hub.getBlob(cleanHash);
      await atomicWriteFile(blobPath, data, { baseDir: this.paths.blobsDir });
    }

    const destPath = resolveSafeProjectPath(targetDir, relativePath);
    await fs.mkdir(path.dirname(destPath), { recursive: true });
    await fs.rm(destPath, { force: true });
    try {
      await fs.link(blobPath, destPath);
    } catch {
      // Fallback for filesystems/mounts where hardlinks fail (e.g. EXDEV)
      await fs.copyFile(blobPath, destPath);
    }
    return destPath;
  }

  /**
   * Materialize an unmerged proposal into `previews/<proposalId>/` reusing canonical files
   * and hardlinked binary blobs, overlaying the proposal's changed files.
   */
  async materializeProposal(
    proposalId: string,
    inlineFiles?: Record<string, string>,
  ): Promise<{ previewWorkDir: string; previewOutDir: string }> {
    assertSafeEntityId(proposalId, 'proposalId');
    const prev = this.materializeQueues.get(proposalId) ?? Promise.resolve();
    const next = prev.then(
      () => this.materializeProposalUnsafe(proposalId, inlineFiles),
      () => this.materializeProposalUnsafe(proposalId, inlineFiles),
    );
    const tail = next.finally(() => {
      if (this.materializeQueues.get(proposalId) === tail) {
        this.materializeQueues.delete(proposalId);
      }
    });
    // Prevent unhandledRejection on the internal queue bookkeeping promise when `next` rejects
    tail.catch(() => undefined);
    this.materializeQueues.set(proposalId, tail);
    return next;
  }

  private async materializeProposalUnsafe(
    proposalId: string,
    inlineFiles?: Record<string, string>,
  ): Promise<{ previewWorkDir: string; previewOutDir: string }> {
    const safePropId = assertSafeEntityId(proposalId, 'proposalId');
    const previewWorkDir = path.join(this.paths.previewsDir, safePropId);
    const previewOutDir = path.join(this.paths.previewBuildsDir, safePropId);

    await fs.rm(previewWorkDir, { recursive: true, force: true });
    await fs.mkdir(previewWorkDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(previewOutDir, { recursive: true, mode: 0o700 });

    // 0. Refresh manifest so any newly uploaded binary figures/files since startup are fetched & hardlinked
    await this.refreshManifestAssets().catch((err) => {
      this.onSyncError?.(err instanceof Error ? err : new Error(String(err)));
    });

    // 1. Copy canonical text files & hardlink binary blobs into previewWorkDir
    await this.copyCanonicalTreeToPreview(previewWorkDir);

    // 2. Overlay inline files (when provided directly) OR fetch proposal tree from Hub
    if (inlineFiles && Object.keys(inlineFiles).length > 0) {
      for (const [relPath, content] of Object.entries(inlineFiles)) {
        const dst = resolveSafeProjectPath(previewWorkDir, relPath);
        await atomicWriteFile(dst, content, { baseDir: previewWorkDir });
      }
      return { previewWorkDir, previewOutDir };
    }

    const proposal = await this.hub.getProposal(proposalId);
    const proposedAssets = (proposal.proposed_assets ?? []).filter(
      (a) => !isForbiddenProjectFilePath(a.path),
    );
    const proposedAssetPaths = new Set<string>(proposedAssets.map((a) => a.path));

    const preferMerged = proposal.mergeability !== 'conflicted';
    const directFiles = proposal.files ?? proposal.file_contents;
    let wroteTextFromDirect = false;
    if (directFiles && Object.keys(directFiles).length > 0) {
      for (const [relPath, entry] of Object.entries(directFiles)) {
        if (proposedAssetPaths.has(relPath) || isForbiddenProjectFilePath(relPath)) continue;
        const content = extractProposedFileContent(entry, preferMerged);
        if (content === null) continue;
        const dst = resolveSafeProjectPath(previewWorkDir, relPath);
        await atomicWriteFile(dst, content, { baseDir: previewWorkDir });
        wroteTextFromDirect = true;
      }
    }

    if (!wroteTextFromDirect) {
      const touchedPaths = new Set<string>(proposal.files_touched ?? []);
      if (proposal.hunks) {
        for (const hunk of proposal.hunks) {
          if (hunk.file_path) touchedPaths.add(hunk.file_path);
        }
      }

      for (const relPath of touchedPaths) {
        if (proposedAssetPaths.has(relPath) || isForbiddenProjectFilePath(relPath)) continue;
        const fetched = await this.hub.getFile(relPath, { proposalId });
        const dst = resolveSafeProjectPath(previewWorkDir, relPath);
        await atomicWriteFile(dst, fetched.content, { baseDir: previewWorkDir });
      }
    }

    // 3. Materialize isolated proposed binary assets (`proposed_assets`) into previewWorkDir
    //    so PDF Preview / Visual Diff / `colatex check` compile with figures not yet on `main`.
    for (const asset of proposedAssets) {
      if (asset.action === 'delete') {
        const dst = resolveSafeProjectPath(previewWorkDir, asset.path);
        await fs.rm(dst, { force: true });
      } else {
        await this.ensureHardlinkedBlob(asset.blob_sha256, previewWorkDir, asset.path);
      }
    }

    return { previewWorkDir, previewOutDir };
  }

  private async copyCanonicalTreeToPreview(previewWorkDir: string): Promise<void> {
    // Hardlink known binary blobs first
    const binaryPaths = new Set<string>();
    for (const file of this.filesById.values()) {
      if (file.kind === 'binary' && file.blob_sha256) {
        binaryPaths.add(file.path);
        await this.ensureHardlinkedBlob(file.blob_sha256, previewWorkDir, file.path);
      }
    }

    // Copy remaining canonical files from workDir
    const walk = async (currentDir: string, prefix: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (binaryPaths.has(rel) || isForbiddenProjectFilePath(rel)) continue;
        const src = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          await walk(src, rel);
        } else if (entry.isFile()) {
          const dst = resolveSafeProjectPath(previewWorkDir, rel);
          await fs.mkdir(path.dirname(dst), { recursive: true });
          await fs.copyFile(src, dst);
        }
      }
    };
    await walk(this.paths.workDir, '');
  }

  /**
   * Publish metadata-only CompileReport to Hub unless `--local-only` is enabled.
   */
  async publishDiagnosticsIfEnabled(report: CompileReport): Promise<boolean> {
    if (this.localOnly) return false;
    await this.hub.publishDiagnostics(report);
    return true;
  }

  private startYjsMirror(manifest: ProjectManifestResponse): void {
    try {
      const wsClient = new HocuspocusProviderWebsocket({
        url: this.hub.yjsWsUrl,
        WebSocketPolyfill: WebSocket as unknown as typeof globalThis.WebSocket,
      });
      this.wsClient = wsClient;

      // Subscribe to manifest Y.Doc
      const manifestDoc = new Y.Doc();
      this.manifestProvider = new HocuspocusProvider({
        websocketProvider: wsClient,
        name: manifestDocKey(this.hub.projectId),
        document: manifestDoc,
        token: this.hub.token ?? null,
      });

      // Subscribe to each active text file's multiplexed Y.Doc
      for (const file of manifest.files) {
        if (!file.deleted_at && file.kind === 'text') {
          this.attachFileYjsDoc(file);
        }
      }
    } catch (err) {
      this.onSyncError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private attachFileYjsDoc(file: DocumentFile): void {
    if (!this.wsClient || this.fileProviders.has(file.id)) return;
    const doc = new Y.Doc();
    const docName = file.yjs_doc_key || fileDocKey(this.hub.projectId, file.id);

    const ytext = doc.getText('content');
    const diskWriter = createSerializedYjsDiskWriter({
      readText: () => ytext.toString(),
      writeText: async (text) => {
        const currentFile = this.filesById.get(file.id) ?? file;
        const dest = resolveSafeProjectPath(this.paths.workDir, currentFile.path);
        await atomicWriteFile(dest, text, { baseDir: this.paths.workDir });
      },
      onWritten: () => {
        const currentFile = this.filesById.get(file.id) ?? file;
        this.onFileChanged?.(currentFile.path);
      },
      onError: (err) => {
        this.onSyncError?.(err);
      },
    });
    this.fileDiskWriters.set(file.id, diskWriter);

    ytext.observe(() => {
      void diskWriter.schedule();
    });

    const provider = new HocuspocusProvider({
      websocketProvider: this.wsClient,
      name: docName,
      document: doc,
      token: this.hub.token ?? null,
    });

    this.fileDocs.set(file.id, doc);
    this.fileProviders.set(file.id, provider);
  }

  stop(): void {
    for (const writer of this.fileDiskWriters.values()) {
      writer.stop();
    }
    this.fileDiskWriters.clear();
    for (const provider of this.fileProviders.values()) {
      try {
        provider.destroy();
      } catch {
        // ignore
      }
    }
    this.fileProviders.clear();
    for (const doc of this.fileDocs.values()) {
      try {
        doc.destroy();
      } catch {
        // ignore
      }
    }
    this.fileDocs.clear();
    try {
      this.manifestProvider?.destroy();
    } catch {
      // ignore
    }
    this.manifestProvider = null;
    try {
      this.wsClient?.destroy();
    } catch {
      // ignore
    }
    this.wsClient = null;
  }
}
