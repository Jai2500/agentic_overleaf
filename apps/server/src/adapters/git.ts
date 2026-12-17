import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ProposalRevisionSummary } from '@colatex/shared';
import { AppError } from '../errors.js';

const execFileAsync = promisify(execFile);
const GIT_OID_RE = /^[0-9a-f]{40,64}$/i;
const GIT_PROJECT_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const ASCII_CONTROL_RE = /[\x00-\x1f\x7f]/;
const MAX_COMMIT_TEXT_CACHE_ENTRIES = 500;
const MAX_COMMIT_TEXT_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_SINGLE_COMMIT_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_COMMIT_TEXT_BLOB_BYTES = 16 * 1024 * 1024;
const MAX_CAT_FILE_BATCH_BYTES = 64 * 1024 * 1024;
const MAX_RUN_GIT_BUFFER_BYTES = 80 * 1024 * 1024;
const MAX_BLOB_OID_CACHE_ENTRIES = 10_000;
const SKIP_COMMIT_TEXT_BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.eps',
  '.pdf',
  '.zip',
  '.gz',
  '.tif',
  '.tiff',
  '.bmp',
  '.ico',
  '.otf',
  '.ttf',
  '.woff',
  '.woff2',
]);

function buildSafeGitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    GIT_TERMINAL_PROMPT: '0',
    LANG: process.env.LANG ?? 'C.UTF-8',
  };
  if (process.env.HOME) env.HOME = process.env.HOME;
  if (process.env.TZ) env.TZ = process.env.TZ;
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      env[k] = v;
    }
  }
  return env;
}

export function assertValidGitOid(oid: string, label = 'git OID'): string {
  const trimmed = oid.trim();
  if (!GIT_OID_RE.test(trimmed)) {
    throw new AppError(400, 'invalid_git_oid', `Invalid ${label}: '${oid}'`);
  }
  return trimmed;
}

function assertValidGitRef(ref: string): string {
  const trimmed = ref.trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed.includes('\0') ||
    trimmed.includes('..') ||
    /[\s~^:?*[\]\\]/.test(trimmed)
  ) {
    throw new AppError(400, 'invalid_git_ref', `Invalid git ref: '${ref}'`);
  }
  return trimmed;
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface GitCommitOptions {
  treeOid: string;
  parents: string[];
  message: string;
  authorName: string;
  authorEmail: string;
  trailers?: Record<string, string | undefined>;
}

export interface GitMergeTreeResult {
  clean: boolean;
  treeOid: string;
  conflictedPaths: string[];
  rawOutput: string;
}

export interface GitCommitInfo {
  oid: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authoredAt: string;
  message: string;
  trailers: Record<string, string[]>;
}

export interface GitDiffStat {
  path: string;
  insertions: number;
  deletions: number;
}

export interface GitDiffResult {
  unifiedDiff: string;
  filesChanged: GitDiffStat[];
}

interface TreeNode {
  blobs: Map<string, { mode: string; oid: string }>;
  dirs: Map<string, TreeNode>;
}

function makeTreeNode(): TreeNode {
  return { blobs: new Map(), dirs: new Map() };
}

function normalizePosixPath(filePath: string): string {
  if (ASCII_CONTROL_RE.test(filePath)) {
    throw new AppError(400, 'invalid_file_path', `Invalid repository path: ${filePath}`);
  }
  const cleaned = filePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  const segments = cleaned.split('/');
  if (
    !cleaned ||
    /^[a-zA-Z]:/.test(cleaned) ||
    segments.some(
      (seg) =>
        seg === '' ||
        seg === '.' ||
        seg === '..' ||
        /[. ]$/.test(seg) ||
        seg.toLowerCase() === '.git',
    )
  ) {
    throw new AppError(400, 'invalid_file_path', `Invalid repository path: ${filePath}`);
  }
  return cleaned;
}

function formatCommitMessageWithTrailers(
  message: string,
  trailers?: Record<string, string | undefined>,
): string {
  // Strip NUL bytes globally and strip ASCII control chars from the commit subject (first line)
  // for defense-in-depth against log parser / terminal control-character injection.
  const normalized = message.replace(/\r\n/g, '\n').replace(/\x00/g, '').trimEnd();
  const nlIdx = normalized.indexOf('\n');
  const sanitizedSubject = (nlIdx === -1 ? normalized : normalized.slice(0, nlIdx))
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .trim();
  const body = nlIdx === -1 ? '' : normalized.slice(nlIdx);
  const base = `${sanitizedSubject}${body}`;
  if (!trailers) return `${base}\n`;
  const lines: string[] = [];
  for (const [k, v] of Object.entries(trailers)) {
    if (v !== undefined && v.trim().length > 0) {
      const cleanVal = v.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
      if (cleanVal.length > 0) {
        lines.push(`${k}: ${cleanVal}`);
      }
    }
  }
  if (lines.length === 0) return `${base}\n`;
  return `${base}\n\n${lines.join('\n')}\n`;
}

function parseTrailers(message: string): Record<string, string[]> {
  const trailers: Record<string, string[]> = {};
  const lines = message.replace(/\r\n/g, '\n').trimEnd().split('\n');
  // Parse trailing contiguous Key: Value lines
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line.trim() === '') break;
    const match = line.match(/^([A-Za-z][A-Za-z0-9-]*):\s+(.+)$/);
    if (!match) break;
    const [, key, value] = match;
    if (!trailers[key]) trailers[key] = [];
    trailers[key].unshift(value.trim());
  }
  return trailers;
}

export function assertSafeGitPath(filePath: string): string {
  return normalizePosixPath(filePath);
}

export function isBinaryCommitPath(filePath: string): boolean {
  const extLower = path.posix.extname(filePath).toLowerCase();
  return SKIP_COMMIT_TEXT_BINARY_EXTS.has(extLower);
}

export interface ProposalCommitChainResult {
  revisions: ProposalRevisionSummary[];
  truncated: boolean;
}

export interface GitTreeBlobEntry {
  path: string;
  oid: string;
  size: number;
  mode: string;
}

export type ResolvedTreeEntryInput =
  | { kind: 'oid'; oid: string }
  | { kind: 'content'; content: string | Buffer; contentSha256?: string };

/**
 * Pure bare-repository Git plumbing store (`git init --bare` per project).
 * Zero working-tree checkouts; all operations use `execFile('git', ...)` / `spawn('git', ...)`.
 */
export class BareGitStore {
  readonly reposDir: string;
  private readonly commitTextCache = new Map<
    string,
    { files: Record<string, string>; omittedPaths: Set<string>; bytes: number }
  >();
  private commitTextCacheBytes = 0;
  private readonly blobShaToGitOidCache = new Map<string, string>();

  constructor(dataDir: string) {
    this.reposDir = path.join(dataDir, 'repos');
  }

  clearProjectCaches(projectId: string): void {
    const prefix = `${projectId}:`;
    for (const [k, v] of Array.from(this.commitTextCache.entries())) {
      if (k.startsWith(prefix)) {
        this.commitTextCache.delete(k);
        this.commitTextCacheBytes = Math.max(0, this.commitTextCacheBytes - v.bytes);
      }
    }
    for (const k of Array.from(this.blobShaToGitOidCache.keys())) {
      if (k.startsWith(prefix)) {
        this.blobShaToGitOidCache.delete(k);
      }
    }
  }

  getCachedGitBlobOid(projectId: string, contentSha256: string): string | null {
    const key = `${projectId}:${contentSha256.toLowerCase()}`;
    const oid = this.blobShaToGitOidCache.get(key);
    if (!oid) return null;
    // Refresh LRU order
    this.blobShaToGitOidCache.delete(key);
    this.blobShaToGitOidCache.set(key, oid);
    return oid;
  }

  private setCachedGitBlobOid(projectId: string, contentSha256: string, gitOid: string): void {
    const safeOid = assertValidGitOid(gitOid, 'git blob OID');
    const key = `${projectId}:${contentSha256.toLowerCase()}`;
    this.blobShaToGitOidCache.delete(key);
    while (this.blobShaToGitOidCache.size >= MAX_BLOB_OID_CACHE_ENTRIES) {
      const oldest = this.blobShaToGitOidCache.keys().next().value;
      if (oldest === undefined) break;
      this.blobShaToGitOidCache.delete(oldest);
    }
    this.blobShaToGitOidCache.set(key, safeOid);
  }

  private getCachedCommitEntry(
    projectId: string,
    commitOrTreeOid: string,
  ): { files: Record<string, string>; omittedPaths: Set<string> } | undefined {
    const key = `${projectId}:${commitOrTreeOid}`;
    const entry = this.commitTextCache.get(key);
    if (!entry) return undefined;
    // Refresh LRU order
    this.commitTextCache.delete(key);
    this.commitTextCache.set(key, entry);
    return entry;
  }

  private setCachedCommitText(
    projectId: string,
    commitOrTreeOid: string,
    files: Record<string, string>,
    omittedPaths: Set<string>,
  ): void {
    let bytes = 0;
    for (const [p, text] of Object.entries(files)) {
      bytes += Buffer.byteLength(p, 'utf8') + Buffer.byteLength(text, 'utf8');
    }
    if (bytes > MAX_SINGLE_COMMIT_CACHE_BYTES) return;
    const key = `${projectId}:${commitOrTreeOid}`;
    const existing = this.commitTextCache.get(key);
    if (existing) {
      this.commitTextCache.delete(key);
      this.commitTextCacheBytes = Math.max(0, this.commitTextCacheBytes - existing.bytes);
    }
    while (
      this.commitTextCache.size >= MAX_COMMIT_TEXT_CACHE_ENTRIES ||
      this.commitTextCacheBytes + bytes > MAX_COMMIT_TEXT_CACHE_BYTES
    ) {
      const oldestKey = this.commitTextCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.commitTextCache.get(oldestKey);
      this.commitTextCache.delete(oldestKey);
      if (oldest) {
        this.commitTextCacheBytes = Math.max(0, this.commitTextCacheBytes - oldest.bytes);
      }
    }
    this.commitTextCache.set(key, {
      files: { ...files },
      omittedPaths: new Set(omittedPaths),
      bytes,
    });
    this.commitTextCacheBytes += bytes;
  }

  getRepoPath(projectId: string): string {
    if (!GIT_PROJECT_ID_RE.test(projectId)) {
      throw new AppError(400, 'invalid_project_id', `Invalid project identifier: '${projectId}'`);
    }
    const repoPath = path.resolve(this.reposDir, `${projectId}.git`);
    const rootWithSep = `${path.resolve(this.reposDir)}${path.sep}`;
    if (!repoPath.startsWith(rootWithSep)) {
      throw new AppError(400, 'invalid_project_id', `Invalid project identifier: '${projectId}'`);
    }
    return repoPath;
  }

  private async runGit(
    repoPath: string,
    args: string[],
    options?: { stdin?: string | Buffer; env?: Record<string, string>; allowFailure?: boolean },
  ): Promise<GitExecResult> {
    if (options?.stdin !== undefined) {
      return new Promise<GitExecResult>((resolve, reject) => {
        const child = spawn('git', ['--git-dir', repoPath, ...args], {
          env: buildSafeGitEnv(options.env),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        child.stdin.on('error', () => {
          // Suppress EPIPE when git exits early while large stdin is still flushing
        });
        const outChunks: Buffer[] = [];
        const errChunks: Buffer[] = [];
        child.stdout.on('data', (d: Buffer) => outChunks.push(d));
        child.stderr.on('data', (d: Buffer) => errChunks.push(d));
        child.on('error', reject);
        child.on('close', (code) => {
          const exitCode = code ?? 1;
          const stdout = Buffer.concat(outChunks).toString('utf8');
          const stderr = Buffer.concat(errChunks).toString('utf8');
          if (exitCode !== 0 && !options.allowFailure) {
            reject(new Error(`git ${args[0]} failed (${exitCode}): ${stderr || stdout}`));
          } else {
            resolve({ stdout, stderr, exitCode });
          }
        });
        child.stdin.end(options.stdin);
      });
    }

    try {
      const { stdout, stderr } = await execFileAsync('git', ['--git-dir', repoPath, ...args], {
        maxBuffer: 32 * 1024 * 1024,
        env: buildSafeGitEnv(options?.env),
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (err: unknown) {
      const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
      if (options?.allowFailure) {
        return {
          stdout: e.stdout ?? '',
          stderr: e.stderr ?? e.message ?? '',
          exitCode: typeof e.code === 'number' ? e.code : 1,
        };
      }
      throw new Error(`git ${args[0]} failed: ${e.stderr || e.message || String(err)}`);
    }
  }

  private runGitBuffer(
    repoPath: string,
    args: string[],
    options?: {
      stdin?: string | Buffer;
      env?: Record<string, string>;
      allowFailure?: boolean;
      maxBytes?: number;
    },
  ): Promise<{ stdout: Buffer; stderr: string; exitCode: number }> {
    const maxBytes = options?.maxBytes ?? MAX_RUN_GIT_BUFFER_BYTES;
    return new Promise((resolve, reject) => {
      const child = spawn('git', ['--git-dir', repoPath, ...args], {
        env: buildSafeGitEnv(options?.env),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdin.on('error', () => {
        // Suppress EPIPE when git exits early or is killed on maxBytes overflow
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      let totalOutBytes = 0;
      let overflowed = false;
      child.stdout.on('data', (d: Buffer) => {
        if (overflowed) return;
        totalOutBytes += d.length;
        if (totalOutBytes > maxBytes) {
          overflowed = true;
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore kill error
          }
          reject(
            new AppError(
              413,
              'git_output_too_large',
              `git ${args[0]} output exceeded maximum allowed buffer (${maxBytes} bytes)`,
            ),
          );
          return;
        }
        outChunks.push(d);
      });
      child.stderr.on('data', (d: Buffer) => {
        if (errChunks.length < 32) errChunks.push(d);
      });
      child.on('error', (err) => {
        if (!overflowed) reject(err);
      });
      child.on('close', (code) => {
        if (overflowed) return;
        const exitCode = code ?? 1;
        const stdout = Buffer.concat(outChunks);
        const stderr = Buffer.concat(errChunks).toString('utf8');
        if (exitCode !== 0 && !options?.allowFailure) {
          reject(new Error(`git ${args[0]} failed (${exitCode}): ${stderr}`));
        } else {
          resolve({ stdout, stderr, exitCode });
        }
      });
      if (options?.stdin !== undefined) {
        child.stdin.end(options.stdin);
      } else {
        child.stdin.end();
      }
    });
  }

  async initBareRepo(projectId: string): Promise<string> {
    const repoPath = this.getRepoPath(projectId);
    await fs.mkdir(this.reposDir, { recursive: true });
    try {
      await fs.access(path.join(repoPath, 'HEAD'));
      return repoPath;
    } catch {
      // Create bare repository
    }
    await execFileAsync('git', ['init', '--bare', '--initial-branch=main', repoPath], {
      env: buildSafeGitEnv(),
    });
    return repoPath;
  }

  async hashObject(projectId: string, content: string | Buffer): Promise<string> {
    const repoPath = this.getRepoPath(projectId);
    const res = await this.runGit(repoPath, ['hash-object', '-w', '--stdin'], { stdin: content });
    return res.stdout.trim();
  }

  private async mktreeRecursive(repoPath: string, node: TreeNode): Promise<string> {
    const entries: string[] = [];

    for (const [name, blob] of node.blobs.entries()) {
      if (!name || name === '.' || name === '..' || name.includes('/') || ASCII_CONTROL_RE.test(name)) {
        throw new AppError(400, 'invalid_file_path', `Unsafe git tree blob name: '${name}'`);
      }
      assertValidGitOid(blob.oid, 'git blob OID');
      entries.push(`${blob.mode} blob ${blob.oid}\t${name}`);
    }

    for (const [dirName, childNode] of node.dirs.entries()) {
      if (
        !dirName ||
        dirName === '.' ||
        dirName === '..' ||
        dirName.includes('/') ||
        ASCII_CONTROL_RE.test(dirName)
      ) {
        throw new AppError(400, 'invalid_file_path', `Unsafe git tree directory name: '${dirName}'`);
      }
      const childTreeOid = await this.mktreeRecursive(repoPath, childNode);
      entries.push(`040000 tree ${childTreeOid}\t${dirName}`);
    }

    entries.sort();
    const input = entries.length > 0 ? `${entries.join('\0')}\0` : '';
    const res = await this.runGit(repoPath, ['mktree', '-z'], { stdin: input });
    return res.stdout.trim();
  }

  /**
   * Build a Git tree object directly from resolved entries (reusing parent/cached blob OIDs
   * whenever available so unchanged files skip `git hash-object`).
   */
  async writeTreeFromResolvedEntries(
    projectId: string,
    entries: Record<string, ResolvedTreeEntryInput>,
  ): Promise<string> {
    const repoPath = this.getRepoPath(projectId);
    const root = makeTreeNode();

    for (const [rawPath, entry] of Object.entries(entries)) {
      const normalized = normalizePosixPath(rawPath);
      let oid: string;
      if (entry.kind === 'oid') {
        oid = assertValidGitOid(entry.oid, 'git blob OID');
      } else {
        const contentSha =
          entry.contentSha256?.toLowerCase() ??
          createHash('sha256').update(entry.content).digest('hex');
        const cachedOid = this.getCachedGitBlobOid(projectId, contentSha);
        if (cachedOid) {
          oid = cachedOid;
        } else {
          oid = await this.hashObject(projectId, entry.content);
          this.setCachedGitBlobOid(projectId, contentSha, oid);
        }
      }
      const parts = normalized.split('/');
      let cursor = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const seg = parts[i];
        let next = cursor.dirs.get(seg);
        if (!next) {
          next = makeTreeNode();
          cursor.dirs.set(seg, next);
        }
        cursor = next;
      }
      cursor.blobs.set(parts[parts.length - 1], { mode: '100644', oid });
    }

    return this.mktreeRecursive(repoPath, root);
  }

  /**
   * Build a Git tree object directly from a map of relative POSIX file paths -> content.
   */
  async writeTreeFromFiles(
    projectId: string,
    files: Record<string, string | Buffer>,
  ): Promise<string> {
    const resolved: Record<string, ResolvedTreeEntryInput> = {};
    for (const [rawPath, content] of Object.entries(files)) {
      resolved[rawPath] = { kind: 'content', content };
    }
    return this.writeTreeFromResolvedEntries(projectId, resolved);
  }

  async commitTree(projectId: string, opts: GitCommitOptions): Promise<string> {
    const repoPath = this.getRepoPath(projectId);
    const args = ['commit-tree', opts.treeOid];
    for (const p of opts.parents) {
      args.push('-p', p);
    }
    const fullMessage = formatCommitMessageWithTrailers(opts.message, opts.trailers);
    const nowSec = Math.floor(Date.now() / 1000);
    const dateStr = `${nowSec} +0000`;
    const res = await this.runGit(repoPath, args, {
      stdin: fullMessage,
      env: {
        GIT_AUTHOR_NAME: opts.authorName,
        GIT_AUTHOR_EMAIL: opts.authorEmail,
        GIT_COMMITTER_NAME: opts.authorName,
        GIT_COMMITTER_EMAIL: opts.authorEmail,
        GIT_AUTHOR_DATE: dateStr,
        GIT_COMMITTER_DATE: dateStr,
      },
    });
    return res.stdout.trim();
  }

  async updateRef(
    projectId: string,
    ref: string,
    newOid: string,
    expectedOldOid?: string,
  ): Promise<void> {
    const safeRef = assertValidGitRef(ref);
    const safeNewOid = assertValidGitOid(newOid, 'git ref OID');
    const safeExpectedOldOid =
      expectedOldOid !== undefined
        ? assertValidGitOid(expectedOldOid, 'expected old git OID')
        : undefined;
    const repoPath = this.getRepoPath(projectId);
    const args = ['update-ref', safeRef, safeNewOid];
    if (safeExpectedOldOid !== undefined) {
      args.push(safeExpectedOldOid);
    }
    await this.runGit(repoPath, args);
  }

  async resolveRef(projectId: string, ref: string): Promise<string | null> {
    const repoPath = this.getRepoPath(projectId);
    const safeRef = assertValidGitRef(ref);
    const res = await this.runGit(repoPath, ['rev-parse', '--verify', '--quiet', safeRef], {
      allowFailure: true,
    });
    if (res.exitCode !== 0) return null;
    const oid = res.stdout.trim();
    return oid || null;
  }

  async getCommitTreeOid(projectId: string, commitOid: string): Promise<string> {
    const repoPath = this.getRepoPath(projectId);
    const safeOid = assertValidGitOid(commitOid, 'commit OID');
    const res = await this.runGit(repoPath, ['rev-parse', `${safeOid}^{tree}`]);
    return res.stdout.trim();
  }

  async listTreePaths(projectId: string, commitOrTreeOid: string): Promise<string[]> {
    const repoPath = this.getRepoPath(projectId);
    const safeOid = assertValidGitOid(commitOrTreeOid, 'commit/tree OID');
    const res = await this.runGit(repoPath, ['ls-tree', '-r', '--name-only', '-z', safeOid], {
      allowFailure: true,
    });
    if (res.exitCode !== 0 || !res.stdout) return [];
    return res.stdout.split('\0').filter((p) => p.length > 0);
  }

  async listTreeEntriesWithMeta(
    projectId: string,
    commitOrTreeOid: string,
  ): Promise<GitTreeBlobEntry[]> {
    const repoPath = this.getRepoPath(projectId);
    const safeOid = assertValidGitOid(commitOrTreeOid, 'commit/tree OID');
    const res = await this.runGitBuffer(repoPath, ['ls-tree', '-r', '-l', '-z', safeOid], {
      allowFailure: true,
    });
    if (res.exitCode !== 0 || res.stdout.length === 0) return [];

    const entries: GitTreeBlobEntry[] = [];
    const records = res.stdout.toString('utf8').split('\0');
    for (const rec of records) {
      if (!rec) continue;
      const tabIdx = rec.indexOf('\t');
      if (tabIdx === -1) continue;
      const meta = rec.slice(0, tabIdx);
      const rawPath = rec.slice(tabIdx + 1);
      const metaParts = meta.trim().split(/\s+/);
      if (metaParts.length < 4) continue;
      const [mode, type, oid, sizeStr] = metaParts;
      if (type !== 'blob') continue;
      if (mode !== '100644' && mode !== '100755') continue;
      const safeBlobOid = assertValidGitOid(oid, 'git blob OID');
      const size = Number.parseInt(sizeStr, 10);
      if (!Number.isFinite(size) || size < 0) continue;
      const safePath = assertSafeGitPath(rawPath);
      entries.push({ path: safePath, oid: safeBlobOid, size, mode });
    }
    return entries;
  }

  async readFileAtCommit(
    projectId: string,
    commitOrTreeOid: string,
    filePath: string,
  ): Promise<string | null> {
    const repoPath = this.getRepoPath(projectId);
    const safeOid = assertValidGitOid(commitOrTreeOid, 'commit/tree OID');
    const normalized = normalizePosixPath(filePath);
    const extLower = path.posix.extname(normalized).toLowerCase();
    if (!SKIP_COMMIT_TEXT_BINARY_EXTS.has(extLower)) {
      const cachedEntry = this.getCachedCommitEntry(projectId, safeOid);
      if (cachedEntry && !cachedEntry.omittedPaths.has(normalized)) {
        return Object.prototype.hasOwnProperty.call(cachedEntry.files, normalized)
          ? cachedEntry.files[normalized]
          : null;
      }
    }
    const res = await this.runGit(
      repoPath,
      ['show', '--end-of-options', `${safeOid}:${normalized}`],
      { allowFailure: true },
    );
    if (res.exitCode !== 0) return null;
    return res.stdout;
  }

  async readBlobText(projectId: string, blobOid: string): Promise<string> {
    const repoPath = this.getRepoPath(projectId);
    const safeOid = assertValidGitOid(blobOid, 'blob OID');
    const res = await this.runGit(repoPath, ['cat-file', 'blob', safeOid]);
    return res.stdout;
  }

  async readAllTextFilesAtCommit(
    projectId: string,
    commitOrTreeOid: string,
    includePaths?: Set<string>,
    opts?: { maxBlobBytes?: number; maxBatchBytes?: number },
  ): Promise<Record<string, string>> {
    const repoPath = this.getRepoPath(projectId);
    const safeOid = assertValidGitOid(commitOrTreeOid, 'commit/tree OID');
    const maxBlobBytes = opts?.maxBlobBytes ?? MAX_COMMIT_TEXT_BLOB_BYTES;
    const maxBatchBytes = opts?.maxBatchBytes ?? MAX_CAT_FILE_BATCH_BYTES;

    const cachedEntry = this.getCachedCommitEntry(projectId, safeOid);
    if (cachedEntry && !opts) {
      if (!includePaths) {
        return { ...cachedEntry.files };
      }
      const hasOmittedIncluded = Array.from(includePaths).some((p) =>
        cachedEntry.omittedPaths.has(p),
      );
      if (!hasOmittedIncluded) {
        const filtered: Record<string, string> = {};
        for (const p of includePaths) {
          if (Object.prototype.hasOwnProperty.call(cachedEntry.files, p)) {
            filtered[p] = cachedEntry.files[p];
          }
        }
        return filtered;
      }
    }

    const entries = await this.listTreeEntriesWithMeta(projectId, safeOid);
    const selected: GitTreeBlobEntry[] = [];
    const omittedPaths = new Set<string>();
    const scheduledOids = new Set<string>();
    let scheduledBatchBytes = 0;

    for (const entry of entries) {
      if (includePaths && !includePaths.has(entry.path)) continue;
      const extLower = path.posix.extname(entry.path).toLowerCase();
      if (!includePaths && SKIP_COMMIT_TEXT_BINARY_EXTS.has(extLower)) {
        omittedPaths.add(entry.path);
        continue;
      }
      if (entry.size > maxBlobBytes) {
        omittedPaths.add(entry.path);
        continue;
      }
      const marginalBytes = scheduledOids.has(entry.oid) ? 0 : entry.size + 128;
      if (scheduledBatchBytes + marginalBytes > maxBatchBytes) {
        omittedPaths.add(entry.path);
        continue;
      }
      scheduledOids.add(entry.oid);
      scheduledBatchBytes += marginalBytes;
      selected.push(entry);
    }

    if (selected.length === 0) {
      if (!includePaths) {
        this.setCachedCommitText(projectId, safeOid, {}, omittedPaths);
      }
      return {};
    }

    // Deduplicate OIDs and send strictly validated `<oid>\n` lines ONLY on stdin (never paths!)
    const uniqueOids: string[] = [];
    const seenOids = new Set<string>();
    for (const entry of selected) {
      if (!seenOids.has(entry.oid)) {
        seenOids.add(entry.oid);
        uniqueOids.push(assertValidGitOid(entry.oid, 'git blob OID'));
      }
    }

    const batchRes = await this.runGitBuffer(repoPath, ['cat-file', '--batch'], {
      stdin: `${uniqueOids.join('\n')}\n`,
      maxBytes: Math.max(MAX_RUN_GIT_BUFFER_BYTES, maxBatchBytes + 16 * 1024 * 1024),
    });

    const contentByOid = new Map<string, string>();
    const buf = batchRes.stdout;
    let offset = 0;
    while (offset < buf.length) {
      const nlIdx = buf.indexOf(0x0a, offset);
      if (nlIdx === -1) break;
      const headerLine = buf.subarray(offset, nlIdx).toString('utf8');
      offset = nlIdx + 1;
      if (!headerLine || headerLine.endsWith(' missing')) continue;
      const parts = headerLine.split(' ');
      if (parts.length < 3) continue;
      const [oid, objType, sizeStr] = parts;
      const byteSize = Number.parseInt(sizeStr, 10);
      if (!Number.isFinite(byteSize) || byteSize < 0 || offset + byteSize > buf.length) {
        break;
      }
      const bodySlice = buf.subarray(offset, offset + byteSize);
      // Git appends a single LF after each object body in `cat-file --batch`
      offset += byteSize + (offset + byteSize < buf.length && buf[offset + byteSize] === 0x0a ? 1 : 0);
      if (objType === 'blob') {
        contentByOid.set(oid, bodySlice.toString('utf8'));
      }
    }

    const out: Record<string, string> = {};
    for (const entry of selected) {
      const text = contentByOid.get(entry.oid);
      if (text !== undefined) {
        out[entry.path] = text;
      }
    }

    if (!includePaths) {
      this.setCachedCommitText(projectId, safeOid, out, omittedPaths);
    }
    return out;
  }

  async isAncestor(
    projectId: string,
    ancestorOid: string,
    descendantOid: string,
  ): Promise<boolean> {
    const repoPath = this.getRepoPath(projectId);
    const safeAnc = assertValidGitOid(ancestorOid, 'ancestor OID');
    const safeDesc = assertValidGitOid(descendantOid, 'descendant OID');
    if (safeAnc === safeDesc) return true;
    const res = await this.runGit(
      repoPath,
      ['merge-base', '--is-ancestor', safeAnc, safeDesc],
      { allowFailure: true },
    );
    return res.exitCode === 0;
  }

  async listFirstParentAncestors(
    projectId: string,
    startOid: string,
    maxCount = 64,
  ): Promise<string[]> {
    const repoPath = this.getRepoPath(projectId);
    const safeStart = assertValidGitOid(startOid, 'start commit OID');
    const clamped = Math.max(1, Math.min(256, Math.floor(maxCount)));
    const res = await this.runGit(
      repoPath,
      ['rev-list', '--first-parent', `--max-count=${clamped}`, safeStart],
      { allowFailure: true },
    );
    if (res.exitCode !== 0) return [];
    return res.stdout
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /^[0-9a-f]{40,64}$/i.test(l));
  }

  /**
   * Stage-1 zero-checkout 3-way merge using `git merge-tree --write-tree --merge-base=<base> <ours> <theirs>`.
   */
  async mergeTree(
    projectId: string,
    baseOid: string,
    oursOid: string,
    theirsOid: string,
  ): Promise<GitMergeTreeResult> {
    const repoPath = this.getRepoPath(projectId);
    const safeBase = assertValidGitOid(baseOid, 'base OID');
    const safeOurs = assertValidGitOid(oursOid, 'ours OID');
    const safeTheirs = assertValidGitOid(theirsOid, 'theirs OID');
    const res = await this.runGit(
      repoPath,
      ['merge-tree', '--write-tree', '--name-only', `--merge-base=${safeBase}`, safeOurs, safeTheirs],
      { allowFailure: true },
    );

    const lines = res.stdout.replace(/\r\n/g, '\n').split('\n');
    const treeOid = (lines[0] ?? '').trim();

    if (res.exitCode === 0) {
      return {
        clean: true,
        treeOid,
        conflictedPaths: [],
        rawOutput: res.stdout,
      };
    }

    // Parse conflicted file paths from `--name-only` output (lines between treeOid and first blank line)
    const conflictedSet = new Set<string>();
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === '') break;
      conflictedSet.add(line.trim());
    }

    return {
      clean: false,
      treeOid,
      conflictedPaths: Array.from(conflictedSet),
      rawOutput: res.stdout,
    };
  }

  async diffCommits(
    projectId: string,
    fromOid: string,
    toOid: string,
    paths?: string[],
  ): Promise<GitDiffResult> {
    const repoPath = this.getRepoPath(projectId);
    const safeFrom = assertValidGitOid(fromOid, 'from commit OID');
    const safeTo = assertValidGitOid(toOid, 'to commit OID');
    const pathArgs = paths && paths.length > 0 ? ['--', ...paths] : [];

    const [diffRes, statRes] = await Promise.all([
      this.runGit(repoPath, ['diff', '--unified=3', '--end-of-options', safeFrom, safeTo, ...pathArgs]),
      this.runGit(repoPath, ['diff', '--numstat', '--end-of-options', safeFrom, safeTo, ...pathArgs]),
    ]);

    const filesChanged: GitDiffStat[] = [];
    for (const line of statRes.stdout.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const insertions = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
      const deletions = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
      filesChanged.push({ path: parts[2], insertions, deletions });
    }

    return {
      unifiedDiff: diffRes.stdout,
      filesChanged,
    };
  }

  async getCommitInfo(projectId: string, commitOid: string): Promise<GitCommitInfo | null> {
    const repoPath = this.getRepoPath(projectId);
    const safeOid = assertValidGitOid(commitOid, 'commit OID');
    const res = await this.runGit(
      repoPath,
      ['show', '-s', '--format=%H%n%P%n%an%n%ae%n%aI%n%B', '--end-of-options', safeOid],
      { allowFailure: true },
    );
    if (res.exitCode !== 0) return null;
    const lines = res.stdout.replace(/\r\n/g, '\n').split('\n');
    const oid = lines[0]?.trim() ?? commitOid;
    const parents = (lines[1] ?? '')
      .trim()
      .split(/\s+/)
      .filter((s) => s.length > 0);
    const authorName = lines[2] ?? '';
    const authorEmail = lines[3] ?? '';
    const authoredAt = lines[4] ?? new Date().toISOString();
    const message = lines.slice(5).join('\n').trimEnd();
    return {
      oid,
      parents,
      authorName,
      authorEmail,
      authoredAt,
      message,
      trailers: parseTrailers(message),
    };
  }

  /**
   * Walk a single proposal's commit chain in-memory from a single env-scrubbed NUL-delimited
   * `git log -z` invocation scoped strictly to `${fallbackBase}..${head}` so canonical `main`
   * commits (and any spoofed trailers on `main`) are excluded at the Git DAG level and cannot
   * starve or pollute the proposal chain. Follows parent commits carrying `Proposal-Id: <proposalId>`
   * across both 1-parent in-place updates (`[prevOid]`) and 2-parent rebases (`[nextBaseOid, prevOid]`).
   * Returns revisions ordered ascending (`v1..vN`, capped to the latest `maxRevisions`).
   */
  async readProposalCommitChain(
    projectId: string,
    proposalId: string,
    headCommitOid: string,
    fallbackBaseCommitOid: string,
    currentRevisionNumber: number,
    maxRevisions = 50,
  ): Promise<ProposalCommitChainResult> {
    const repoPath = this.getRepoPath(projectId);
    const safeHead = assertValidGitOid(headCommitOid, 'proposal head commit OID');
    const safeFallbackBase = assertValidGitOid(fallbackBaseCommitOid, 'proposal base commit OID');
    const clampedMax = Math.max(1, Math.min(200, Math.floor(maxRevisions)));

    if (safeFallbackBase === safeHead) {
      return { revisions: [], truncated: false };
    }

    // Because `updateProposal` enforces monotonic forward base movement (`isAncestor(oldBase, newBase)`),
    // scoping to `${safeFallbackBase}..${safeHead}` excludes ALL canonical `main` commits at the DAG
    // level (zero starvation across arbitrary `main` history and zero `main` trailer spoofing).
    const rangeSpec = `${safeFallbackBase}..${safeHead}`;
    const logLimit = Math.max(1000, (clampedMax + 1) * 4);

    const res = await this.runGit(
      repoPath,
      [
        'log',
        '-z',
        `--max-count=${logLimit}`,
        '--format=%H%x00%P%x00%an%x00%aI%x00%s%x00%(trailers:key=Proposal-Id,valueonly,separator=,)',
        '--end-of-options',
        rangeSpec,
      ],
      { allowFailure: true },
    );

    if (res.exitCode !== 0 || !res.stdout) {
      return { revisions: [], truncated: false };
    }

    interface ParsedLogNode {
      oid: string;
      parents: string[];
      authorName: string;
      createdAt: string;
      subject: string;
      proposalIds: string[];
    }

    const byOid = new Map<string, ParsedLogNode>();
    const parts = res.stdout.split('\0');
    for (let i = 0; i + 5 < parts.length; i += 6) {
      const oid = parts[i].trim();
      if (!GIT_OID_RE.test(oid) || byOid.has(oid)) continue;
      const parents = parts[i + 1]
        .trim()
        .split(/\s+/)
        .filter((p) => GIT_OID_RE.test(p));
      const authorName = parts[i + 2].replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 200);
      const createdAt = parts[i + 3].trim();
      const subject = parts[i + 4].replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 400);
      const proposalIds = parts[i + 5]
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      byOid.set(oid, { oid, parents, authorName, createdAt, subject, proposalIds });
    }

    const findPrevProposalParent = (node: ParsedLogNode): string | null => {
      // Iterate right-to-left so on 2-parent rebases `[nextBaseOid, prevProposalOid]`,
      // the second parent (previous proposal commit) is matched first.
      for (let i = node.parents.length - 1; i >= 0; i--) {
        const parentOid = node.parents[i];
        const parentNode = byOid.get(parentOid);
        if (parentNode && parentNode.proposalIds.includes(proposalId)) {
          return parentOid;
        }
      }
      return null;
    };

    interface ChainStep {
      node: ParsedLogNode;
      prevProposalParent: string | null;
      nonProposalParent: string | null;
    }

    const chainDesc: ChainStep[] = [];
    const visited = new Set<string>();
    let curOid: string | null = safeHead;

    while (curOid && !visited.has(curOid) && chainDesc.length < clampedMax + 1) {
      const node = byOid.get(curOid);
      if (!node) break;
      visited.add(curOid);
      const prevProposalParent = findPrevProposalParent(node);
      const nonProposalParent = prevProposalParent
        ? (node.parents.find((p) => p !== prevProposalParent) ?? null)
        : (node.parents[0] ?? null);
      chainDesc.push({ node, prevProposalParent, nonProposalParent });
      curOid = prevProposalParent;
    }

    if (chainDesc.length === 0) {
      return { revisions: [], truncated: false };
    }

    const truncated = chainDesc.length > clampedMax;
    const keptDesc = truncated ? chainDesc.slice(0, clampedMax) : chainDesc;
    const keptAsc = keptDesc.reverse();

    // Determine initial base_commit_oid for keptAsc[0].
    let initialBaseOid = keptAsc[0].nonProposalParent;
    if (!initialBaseOid && truncated) {
      // Walk further back in already-loaded log nodes to find the base commit active at keptAsc[0].
      const tailVisited = new Set<string>(keptAsc.map((s) => s.node.oid));
      let tailOid = keptAsc[0].prevProposalParent;
      while (tailOid && !tailVisited.has(tailOid)) {
        const tailNode = byOid.get(tailOid);
        if (!tailNode) break;
        tailVisited.add(tailOid);
        const tailPrev = findPrevProposalParent(tailNode);
        const tailBase = tailPrev
          ? (tailNode.parents.find((p) => p !== tailPrev) ?? null)
          : (tailNode.parents[0] ?? null);
        if (tailBase) {
          initialBaseOid = tailBase;
          break;
        }
        tailOid = tailPrev;
      }
    }
    let activeBaseOid = initialBaseOid ?? safeFallbackBase;

    const topRevNum = Math.max(keptAsc.length, Math.floor(currentRevisionNumber || 1));
    const revisions: ProposalRevisionSummary[] = [];

    for (let idx = 0; idx < keptAsc.length; idx++) {
      const step = keptAsc[idx];
      const prevBaseOid = activeBaseOid;
      if (idx > 0 && step.nonProposalParent) {
        activeBaseOid = step.nonProposalParent;
      }
      const revisionNumber = topRevNum - (keptAsc.length - 1 - idx);
      revisions.push({
        revision_number: revisionNumber,
        commit_oid: step.node.oid,
        base_commit_oid: activeBaseOid,
        author_name: step.node.authorName,
        created_at: step.node.createdAt,
        subject: step.node.subject,
        rebased: idx > 0 && activeBaseOid !== prevBaseOid,
      });
    }

    return { revisions, truncated };
  }
}
