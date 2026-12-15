import { execFile, spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { AppError } from '../errors.js';

const execFileAsync = promisify(execFile);
const GIT_OID_RE = /^[0-9a-f]{40,64}$/i;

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
  const cleaned = filePath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned.includes('..') || cleaned.split('/').some((seg) => seg === '' || seg === '.')) {
    throw new Error(`Invalid repository path: ${filePath}`);
  }
  return cleaned;
}

function formatCommitMessageWithTrailers(
  message: string,
  trailers?: Record<string, string | undefined>,
): string {
  const base = message.trimEnd();
  if (!trailers) return `${base}\n`;
  const lines: string[] = [];
  for (const [k, v] of Object.entries(trailers)) {
    if (v !== undefined && v.trim().length > 0) {
      lines.push(`${k}: ${v.trim()}`);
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

/**
 * Pure bare-repository Git plumbing store (`git init --bare` per project).
 * Zero working-tree checkouts; all operations use `execFile('git', ...)` / `spawn('git', ...)`.
 */
export class BareGitStore {
  readonly reposDir: string;

  constructor(dataDir: string) {
    this.reposDir = path.join(dataDir, 'repos');
  }

  getRepoPath(projectId: string): string {
    return path.join(this.reposDir, `${projectId}.git`);
  }

  private async runGit(
    repoPath: string,
    args: string[],
    options?: { stdin?: string | Buffer; env?: Record<string, string>; allowFailure?: boolean },
  ): Promise<GitExecResult> {
    if (options?.stdin !== undefined) {
      return new Promise<GitExecResult>((resolve, reject) => {
        const child = spawn('git', ['--git-dir', repoPath, ...args], {
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: '0',
            ...options.env,
          },
          stdio: ['pipe', 'pipe', 'pipe'],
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
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          ...options?.env,
        },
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
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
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
      entries.push(`${blob.mode} blob ${blob.oid}\t${name}`);
    }

    for (const [dirName, childNode] of node.dirs.entries()) {
      const childTreeOid = await this.mktreeRecursive(repoPath, childNode);
      entries.push(`040000 tree ${childTreeOid}\t${dirName}`);
    }

    entries.sort();
    const input = entries.length > 0 ? `${entries.join('\n')}\n` : '';
    const res = await this.runGit(repoPath, ['mktree'], { stdin: input });
    return res.stdout.trim();
  }

  /**
   * Build a Git tree object directly from a map of relative POSIX file paths -> content.
   */
  async writeTreeFromFiles(
    projectId: string,
    files: Record<string, string | Buffer>,
  ): Promise<string> {
    const repoPath = this.getRepoPath(projectId);
    const root = makeTreeNode();

    for (const [rawPath, content] of Object.entries(files)) {
      const normalized = normalizePosixPath(rawPath);
      const oid = await this.hashObject(projectId, content);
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
    const repoPath = this.getRepoPath(projectId);
    const args = ['update-ref', ref, newOid];
    if (expectedOldOid !== undefined) {
      args.push(expectedOldOid);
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

  async readFileAtCommit(
    projectId: string,
    commitOrTreeOid: string,
    filePath: string,
  ): Promise<string | null> {
    const repoPath = this.getRepoPath(projectId);
    const safeOid = assertValidGitOid(commitOrTreeOid, 'commit/tree OID');
    const normalized = normalizePosixPath(filePath);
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
  ): Promise<Record<string, string>> {
    const paths = await this.listTreePaths(projectId, commitOrTreeOid);
    const out: Record<string, string> = {};
    for (const p of paths) {
      if (includePaths && !includePaths.has(p)) continue;
      const content = await this.readFileAtCommit(projectId, commitOrTreeOid, p);
      if (content !== null) {
        out[p] = content;
      }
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
}
