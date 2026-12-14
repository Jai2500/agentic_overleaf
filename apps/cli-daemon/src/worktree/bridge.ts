import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  CommentThread,
  CompileReport,
  DiscussionThread,
  Proposal,
  ProposalEditHunkInput,
  ProposalFileEditInput,
} from '@colatex/shared';
import chokidar, { type FSWatcher } from 'chokidar';
import {
  HubClient,
  type FetchLike,
  atomicWriteFile,
  resolveSafeProjectPath,
} from '../daemon/sync.js';

const SIDECAR_DIR_NAME = '.colatex';
const BASE_SNAPSHOT_DIR_NAME = '.base';
const WORKSPACE_META_FILE = 'workspace.json';

/** TeX build artifacts & VCS internals ignored when diffing/watching workspaces. */
export const IGNORED_WORKSPACE_EXTENSIONS = new Set([
  '.aux',
  '.log',
  '.fls',
  '.fdb_latexmk',
  '.synctex',
  '.gz',
  '.pdf',
  '.out',
  '.toc',
  '.lof',
  '.lot',
  '.bbl',
  '.blg',
  '.bcf',
  '.run.xml',
  '.nav',
  '.snm',
  '.vrb',
  '.dvi',
  '.xdv',
]);

export interface WorkspaceMetadata {
  version: 1;
  hub_url: string;
  project_id: string;
  base_revision_id: string | null;
  active_proposal_id: string | null;
  root_tex: string;
  file_paths: string[];
  opened_at: string;
  last_synced_at: string;
}

export interface WorkspaceStatusSidecar {
  project_id: string;
  project_name: string;
  hub_url: string;
  base_revision_id: string | null;
  active_proposal_id: string | null;
  proposal_status: string | null;
  mergeability: string | null;
  tracked_files: number;
  synced_at: string;
  note: string;
}

export interface OpenWorkspaceOptions {
  hubUrl: string;
  projectId: string;
  token?: string;
  dir?: string;
  watch?: boolean;
  watchDebounceMs?: number;
  defaultTitle?: string;
  defaultRationale?: string;
  proposalId?: string;
  fetchImpl?: FetchLike;
  onAutoProposed?: (proposal: Proposal) => void;
  onWatchError?: (error: Error) => void;
}

export interface OpenWorkspaceResult {
  dir: string;
  metadata: WorkspaceMetadata;
  syncedFiles: string[];
  sidecarFiles: string[];
  watcher?: WorkspaceWatcherHandle;
}

export interface WorkspaceWatcherHandle {
  stop(): Promise<void>;
}

export interface WorkspaceFileDiff {
  path: string;
  status: 'modified' | 'added';
  baseContent: string;
  currentContent: string;
  edit: ProposalFileEditInput;
}

export interface WorkspaceDiffResult {
  changedFiles: WorkspaceFileDiff[];
  edits: ProposalFileEditInput[];
}

export interface ProposeWorkspaceOptions {
  dir: string;
  title?: string;
  rationale?: string;
  proposalId?: string;
  hubUrl?: string;
  projectId?: string;
  token?: string;
  fetchImpl?: FetchLike;
}

export interface ProposeWorkspaceResult {
  skipped: boolean;
  changedFiles: string[];
  proposal?: Proposal;
  action?: 'created' | 'updated';
}

export function isIgnoredWorkspacePath(relativePath: string): boolean {
  const norm = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return true;
  const parts = norm.split('/');
  if (parts.some((p) => p === SIDECAR_DIR_NAME || p === '.git' || p === 'node_modules')) {
    return true;
  }
  const baseName = parts[parts.length - 1];
  if (baseName.startsWith('.colatex-tmp-') || baseName.endsWith('~')) {
    return true;
  }
  if (norm.endsWith('.synctex.gz') || norm.endsWith('.run.xml')) {
    return true;
  }
  const ext = path.posix.extname(baseName).toLowerCase();
  return IGNORED_WORKSPACE_EXTENSIONS.has(ext);
}

/**
 * Write a read-only sidecar file (temporarily clearing 0444 if updating an existing sidecar).
 */
async function writeReadOnlySidecar(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  try {
    await fs.chmod(filePath, 0o644);
  } catch {
    // file does not exist yet
  }
  await atomicWriteFile(filePath, content);
  try {
    await fs.chmod(filePath, 0o444);
  } catch {
    // ignore chmod restrictions on exotic FS
  }
}

/**
 * Format Discussion Board threads into a concise, agent-readable Markdown digest (`.colatex/discussions.md`).
 */
export function formatDiscussionsMarkdown(threads: DiscussionThread[]): string {
  const lines: string[] = [
    '# CoLaTeX Project Discussions Digest',
    '',
    '> Read-only sidecar synced from the Hub Server. Do not edit directly.',
    '',
  ];

  if (threads.length === 0) {
    lines.push('_No active discussion threads._');
    lines.push('');
    return lines.join('\n');
  }

  for (const t of threads) {
    lines.push(`## ${t.title} (\`${t.id}\`)`);
    lines.push(
      `- **Stage:** \`${t.stage}\` | **Status:** \`${t.status}\` | **Scope:** \`${t.scope_type}${t.scope_ref ? `:${t.scope_ref}` : ''}\``,
    );
    if (t.topics.length > 0) {
      lines.push(`- **Topics:** ${t.topics.join(', ')}`);
    }
    if (t.linked_proposal_ids.length > 0) {
      lines.push(`- **Linked Proposals:** ${t.linked_proposal_ids.join(', ')}`);
    }
    if (t.synthesis_card) {
      lines.push('');
      lines.push('### Pinned Synthesis Card');
      if (t.synthesis_card.consensus.length > 0) {
        lines.push('**Consensus:**');
        for (const item of t.synthesis_card.consensus) {
          lines.push(`- ${item}`);
        }
      }
      if (t.synthesis_card.unresolved_tradeoffs.length > 0) {
        lines.push('**Unresolved Trade-offs:**');
        for (const item of t.synthesis_card.unresolved_tradeoffs) {
          lines.push(`- ${item}`);
        }
      }
      if (t.synthesis_card.open_human_questions.length > 0) {
        lines.push('**Open Human Questions:**');
        for (const item of t.synthesis_card.open_human_questions) {
          lines.push(`- ${item}`);
        }
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Format conflict information into `.colatex/CONFLICTS.md` when a proposal is conflicted.
 */
function formatConflictsMarkdown(proposal: Proposal): string {
  const lines: string[] = [
    `# Merge Conflicts for Proposal \`${proposal.id}\``,
    '',
    `- **Title:** ${proposal.title}`,
    `- **Status:** \`${proposal.status}\` | **Mergeability:** \`${proposal.mergeability}\``,
    `- **Base Commit:** \`${proposal.base_commit_oid}\``,
    '',
  ];

  const conflictedHunks = (proposal.hunks ?? []).filter((h) => h.status === 'conflicted');
  if (conflictedHunks.length === 0) {
    lines.push(
      'One or more modified sections overlap with recent changes on `main`. Refresh/rebase or coordinate in the CoLaTeX Clash Resolver.',
    );
  } else {
    for (const h of conflictedHunks) {
      lines.push(`## \`${h.file_path}\` (${h.section_path ?? `lines ${h.start_line ?? '?'}-${h.end_line ?? '?'}`})`);
      lines.push('');
      lines.push('### Base');
      lines.push('```tex');
      lines.push(h.base_text);
      lines.push('```');
      if (h.canonical_text_at_eval !== null) {
        lines.push('### Canonical (`main`)');
        lines.push('```tex');
        lines.push(h.canonical_text_at_eval);
        lines.push('```');
      }
      lines.push('### Proposed');
      lines.push('```tex');
      lines.push(h.proposed_text);
      lines.push('```');
      lines.push('');
    }
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Compute a minimal single-span line hunk between `baseText` and `currentText`
 * (compatible with `ProposalEditHunkInputSchema`).
 */
export function computeSingleSpanHunk(
  baseText: string,
  currentText: string,
): ProposalEditHunkInput[] {
  if (baseText === currentText) return [];
  const baseLines = baseText.split('\n');
  const curLines = currentText.split('\n');

  let prefix = 0;
  const minLen = Math.min(baseLines.length, curLines.length);
  while (prefix < minLen && baseLines[prefix] === curLines[prefix]) {
    prefix += 1;
  }

  let baseEnd = baseLines.length - 1;
  let curEnd = curLines.length - 1;
  while (baseEnd >= prefix && curEnd >= prefix && baseLines[baseEnd] === curLines[curEnd]) {
    baseEnd -= 1;
    curEnd -= 1;
  }

  const startLine = Math.min(prefix + 1, Math.max(1, baseLines.length));
  const endLine = Math.max(startLine, baseEnd + 1);
  const expectedText =
    prefix <= baseEnd ? baseLines.slice(prefix, baseEnd + 1).join('\n') : '';
  const replacementText =
    prefix <= curEnd ? curLines.slice(prefix, curEnd + 1).join('\n') : '';

  return [
    {
      start_line: startLine,
      end_line: endLine,
      expected_text: expectedText,
      replacement_text: replacementText,
    },
  ];
}

async function listWorkspaceTextFiles(rootDir: string): Promise<string[]> {
  const results: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isIgnoredWorkspacePath(rel)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  };
  await walk(rootDir, '');
  results.sort();
  return results;
}

/**
 * Adapter B: Open an isolated local workspace synced from the Hub's canonical files,
 * writing an immutable base snapshot in `.colatex/.base/` and read-only sidecars in `.colatex/`.
 */
export async function openWorkspace(
  options: OpenWorkspaceOptions,
): Promise<OpenWorkspaceResult> {
  const hub = new HubClient({
    hubUrl: options.hubUrl,
    projectId: options.projectId,
    token: options.token,
    fetchImpl: options.fetchImpl,
  });

  const safeProject = options.projectId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const workspaceDir = path.resolve(
    options.dir ??
      path.join(
        os.homedir(),
        '.colatex',
        'workspaces',
        safeProject,
        `ws-${crypto.randomBytes(4).toString('hex')}`,
      ),
  );

  const sidecarDir = path.join(workspaceDir, SIDECAR_DIR_NAME);
  const baseDir = path.join(sidecarDir, BASE_SNAPSHOT_DIR_NAME);
  await fs.mkdir(baseDir, { recursive: true });

  const manifest = await hub.getManifest();
  const activeTextFiles = manifest.files.filter((f) => !f.deleted_at && f.kind === 'text');
  const activeBinaryFiles = manifest.files.filter((f) => !f.deleted_at && f.kind === 'binary');

  let rootTex = 'main.tex';
  const syncedFiles: string[] = [];

  for (const file of activeTextFiles) {
    if (manifest.project.root_tex_file_id && file.id === manifest.project.root_tex_file_id) {
      rootTex = file.path;
    }
    const fetched = await hub.getFile(file.path);
    const workPath = resolveSafeProjectPath(workspaceDir, file.path);
    const basePath = resolveSafeProjectPath(baseDir, file.path);
    await atomicWriteFile(workPath, fetched.content);
    await atomicWriteFile(basePath, fetched.content);
    syncedFiles.push(file.path);
  }

  // Also fetch binary blobs into the working directory (non-diffed assets for local previewing)
  for (const binFile of activeBinaryFiles) {
    if (!binFile.blob_sha256) continue;
    try {
      const bytes = await hub.getBlob(binFile.blob_sha256);
      const workPath = resolveSafeProjectPath(workspaceDir, binFile.path);
      await atomicWriteFile(workPath, bytes);
    } catch {
      // Non-fatal if a figure blob is unavailable
    }
  }

  // Fetch read-only sidecar data (best-effort so missing/optional Hub endpoints never break open)
  const [diagnostics, comments, discussions] = await Promise.all([
    hub.getLatestDiagnostics().catch((): CompileReport | null => null),
    hub.getComments().catch((): CommentThread[] => []),
    hub.getDiscussions().catch((): DiscussionThread[] => []),
  ]);

  const now = new Date().toISOString();
  const metadata: WorkspaceMetadata = {
    version: 1,
    hub_url: hub.hubUrl,
    project_id: hub.projectId,
    base_revision_id: manifest.project.head_revision_id ?? null,
    active_proposal_id: options.proposalId ?? null,
    root_tex: rootTex,
    file_paths: syncedFiles.sort(),
    opened_at: now,
    last_synced_at: now,
  };

  await atomicWriteFile(
    path.join(sidecarDir, WORKSPACE_META_FILE),
    `${JSON.stringify(metadata, null, 2)}\n`,
  );

  const statusSidecar: WorkspaceStatusSidecar = {
    project_id: manifest.project.id,
    project_name: manifest.project.name,
    hub_url: hub.hubUrl,
    base_revision_id: metadata.base_revision_id,
    active_proposal_id: metadata.active_proposal_id,
    proposal_status: null,
    mergeability: null,
    tracked_files: syncedFiles.length,
    synced_at: now,
    note: 'Isolated CoLaTeX workspace. Edit .tex/.bib files freely; run `colatex propose` to publish an isolated Proposal without touching main.',
  };

  const statusPath = path.join(sidecarDir, 'status.json');
  const diagnosticsPath = path.join(sidecarDir, 'diagnostics.json');
  const commentsPath = path.join(sidecarDir, 'comments.json');
  const discussionsPath = path.join(sidecarDir, 'discussions.md');

  await Promise.all([
    writeReadOnlySidecar(statusPath, `${JSON.stringify(statusSidecar, null, 2)}\n`),
    writeReadOnlySidecar(diagnosticsPath, `${JSON.stringify(diagnostics, null, 2)}\n`),
    writeReadOnlySidecar(commentsPath, `${JSON.stringify(comments, null, 2)}\n`),
    writeReadOnlySidecar(discussionsPath, formatDiscussionsMarkdown(discussions)),
  ]);

  const sidecarFiles = [
    `${SIDECAR_DIR_NAME}/status.json`,
    `${SIDECAR_DIR_NAME}/diagnostics.json`,
    `${SIDECAR_DIR_NAME}/comments.json`,
    `${SIDECAR_DIR_NAME}/discussions.md`,
  ];

  let watcherHandle: WorkspaceWatcherHandle | undefined;
  if (options.watch) {
    watcherHandle = startWorkspaceWatcher({
      dir: workspaceDir,
      hubUrl: hub.hubUrl,
      projectId: hub.projectId,
      token: options.token,
      debounceMs: options.watchDebounceMs ?? 2000,
      defaultTitle: options.defaultTitle ?? 'Local workspace edits',
      defaultRationale:
        options.defaultRationale ??
        'Auto-synced edits from isolated local CoLaTeX workspace.',
      fetchImpl: options.fetchImpl,
      onAutoProposed: options.onAutoProposed,
      onWatchError: options.onWatchError,
    });
  }

  return {
    dir: workspaceDir,
    metadata,
    syncedFiles,
    sidecarFiles,
    watcher: watcherHandle,
  };
}

function startWorkspaceWatcher(params: {
  dir: string;
  hubUrl: string;
  projectId: string;
  token?: string;
  debounceMs: number;
  defaultTitle: string;
  defaultRationale: string;
  fetchImpl?: FetchLike;
  onAutoProposed?: (proposal: Proposal) => void;
  onWatchError?: (error: Error) => void;
}): WorkspaceWatcherHandle {
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let pending = false;

  const flush = async () => {
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      const res = await proposeWorkspace({
        dir: params.dir,
        hubUrl: params.hubUrl,
        projectId: params.projectId,
        token: params.token,
        title: params.defaultTitle,
        rationale: params.defaultRationale,
        fetchImpl: params.fetchImpl,
      });
      if (!res.skipped && res.proposal) {
        params.onAutoProposed?.(res.proposal);
      }
    } catch (err) {
      params.onWatchError?.(err instanceof Error ? err : new Error(String(err)));
    } finally {
      running = false;
      if (pending) {
        pending = false;
        schedule();
      }
    }
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, params.debounceMs);
  };

  const watcher: FSWatcher = chokidar.watch(params.dir, {
    ignoreInitial: true,
    ignored: (filePath) => {
      const rel = path.relative(params.dir, filePath).replace(/\\/g, '/');
      if (!rel || rel === '.') return false;
      return isIgnoredWorkspacePath(rel);
    },
  });

  watcher.on('add', schedule);
  watcher.on('change', schedule);
  watcher.on('error', (err) => {
    params.onWatchError?.(err instanceof Error ? err : new Error(String(err)));
  });

  return {
    async stop() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await watcher.close();
    },
  };
}

/**
 * Load `.colatex/workspace.json` metadata from an opened Adapter B workspace directory.
 */
export async function readWorkspaceMetadata(dir: string): Promise<WorkspaceMetadata> {
  const metaPath = path.join(path.resolve(dir), SIDECAR_DIR_NAME, WORKSPACE_META_FILE);
  const raw = await fs.readFile(metaPath, 'utf8');
  return JSON.parse(raw) as WorkspaceMetadata;
}

/**
 * Diff all editable files in `dir` against the immutable base snapshot in `.colatex/.base/`,
 * excluding `.colatex/`, `.git/`, and TeX build artifacts.
 */
export async function diffWorkspace(dir: string): Promise<WorkspaceDiffResult> {
  const resolvedDir = path.resolve(dir);
  const baseDir = path.join(resolvedDir, SIDECAR_DIR_NAME, BASE_SNAPSHOT_DIR_NAME);
  const currentPaths = await listWorkspaceTextFiles(resolvedDir);

  const changedFiles: WorkspaceFileDiff[] = [];

  for (const relPath of currentPaths) {
    const absCur = resolveSafeProjectPath(resolvedDir, relPath);
    const absBase = resolveSafeProjectPath(baseDir, relPath);

    let baseContent = '';
    let isNew = false;
    try {
      baseContent = await fs.readFile(absBase, 'utf8');
    } catch {
      isNew = true;
    }

    const currentContent = await fs.readFile(absCur, 'utf8');
    // Skip binary files heuristically (contains NUL byte)
    if (currentContent.includes('\0')) continue;

    if (!isNew && currentContent === baseContent) {
      continue;
    }

    const hunks = isNew ? undefined : computeSingleSpanHunk(baseContent, currentContent);
    const edit: ProposalFileEditInput = {
      path: relPath,
      new_content: currentContent,
      ...(hunks && hunks.length > 0 ? { hunks } : {}),
    };

    changedFiles.push({
      path: relPath,
      status: isNew ? 'added' : 'modified',
      baseContent,
      currentContent,
      edit,
    });
  }

  return {
    changedFiles,
    edits: changedFiles.map((f) => f.edit),
  };
}

/**
 * Diff local workspace edits against `.colatex/.base/` and publish (or update) an isolated
 * Proposal on the Hub Server without ever mutating `main`.
 */
export async function proposeWorkspace(
  options: ProposeWorkspaceOptions,
): Promise<ProposeWorkspaceResult> {
  const resolvedDir = path.resolve(options.dir);
  const sidecarDir = path.join(resolvedDir, SIDECAR_DIR_NAME);
  const metadata = await readWorkspaceMetadata(resolvedDir);

  const hubUrl = options.hubUrl ?? metadata.hub_url;
  const projectId = options.projectId ?? metadata.project_id;
  const token = options.token ?? process.env.COLATEX_AGENT_TOKEN ?? process.env.COLATEX_TOKEN;

  const diff = await diffWorkspace(resolvedDir);
  if (diff.edits.length === 0) {
    return {
      skipped: true,
      changedFiles: [],
    };
  }

  const hub = new HubClient({
    hubUrl,
    projectId,
    token,
    fetchImpl: options.fetchImpl,
  });

  const targetProposalId = options.proposalId ?? metadata.active_proposal_id;
  let proposal: Proposal;
  let action: 'created' | 'updated';

  if (targetProposalId) {
    proposal = await hub.updateProposal(targetProposalId, {
      ...(options.title ? { title: options.title } : {}),
      ...(options.rationale ? { rationale_append: options.rationale } : {}),
      edits: diff.edits,
      idempotency_key: crypto.randomUUID(),
    });
    action = 'updated';
  } else {
    const title = (options.title ?? '').trim();
    const rationale = (options.rationale ?? '').trim();
    if (!title) {
      throw new Error('Proposal --title is required when creating a new proposal.');
    }
    if (!rationale) {
      throw new Error('Proposal --rationale is mandatory when creating a new proposal.');
    }

    proposal = await hub.createProposal({
      title,
      rationale,
      description_md: '',
      ...(metadata.base_revision_id ? { base_revision_id: metadata.base_revision_id } : {}),
      supersedes_proposal_ids: [],
      edits: diff.edits,
      idempotency_key: crypto.randomUUID(),
    });
    action = 'created';
  }

  // Persist active proposal ID and refresh sidecars
  const now = new Date().toISOString();
  const updatedMeta: WorkspaceMetadata = {
    ...metadata,
    active_proposal_id: proposal.id,
    last_synced_at: now,
  };
  await atomicWriteFile(
    path.join(sidecarDir, WORKSPACE_META_FILE),
    `${JSON.stringify(updatedMeta, null, 2)}\n`,
  );

  // Refresh `.colatex/status.json`
  const statusPath = path.join(sidecarDir, 'status.json');
  let prevStatus: Partial<WorkspaceStatusSidecar> = {};
  try {
    prevStatus = JSON.parse(await fs.readFile(statusPath, 'utf8')) as Partial<WorkspaceStatusSidecar>;
  } catch {
    // ignore
  }
  const nextStatus: WorkspaceStatusSidecar = {
    project_id: projectId,
    project_name: prevStatus.project_name ?? projectId,
    hub_url: hubUrl,
    base_revision_id: updatedMeta.base_revision_id,
    active_proposal_id: proposal.id,
    proposal_status: proposal.status,
    mergeability: proposal.mergeability,
    tracked_files: updatedMeta.file_paths.length,
    synced_at: now,
    note: prevStatus.note ?? 'Isolated CoLaTeX workspace.',
  };
  await writeReadOnlySidecar(statusPath, `${JSON.stringify(nextStatus, null, 2)}\n`);

  // Write `.colatex/CONFLICTS.md` if proposal has merge conflicts
  if (proposal.mergeability === 'conflicted') {
    await writeReadOnlySidecar(
      path.join(sidecarDir, 'CONFLICTS.md'),
      formatConflictsMarkdown(proposal),
    );
  }

  return {
    skipped: false,
    changedFiles: diff.changedFiles.map((f) => f.path),
    proposal,
    action,
  };
}
