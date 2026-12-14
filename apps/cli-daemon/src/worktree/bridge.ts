import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MCP_ENDPOINT_PATH,
  type CommentThread,
  type CompileReport,
  type DiscussionThread,
  type DocumentFile,
  type Proposal,
  type ProposalEditHunkInput,
  type ProposalFileEditInput,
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
const WORKSPACE_TOKEN_FILE = 'token';
const BASE_BLOBS_FILE = '.base-blobs.json';

/** Root-level agent harness files that must NEVER be proposed into the LaTeX paper. */
const IGNORED_ROOT_HARNESS_FILES = new Set(['agents.md', 'claude.md', '.mcp.json']);

/** First-class binary figure/plot asset extensions synced & uploaded via Hub blob storage. */
export const BINARY_ASSET_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.eps',
  '.pdf',
]);

/** TeX build artifacts & VCS internals ignored when diffing/watching workspaces (root `.pdf` handled dynamically). */
export const IGNORED_WORKSPACE_EXTENSIONS = new Set([
  '.aux',
  '.log',
  '.fls',
  '.fdb_latexmk',
  '.synctex',
  '.gz',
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
  writeMcpConfig?: boolean;
  cliCommand?: string;
  fetchImpl?: FetchLike;
  onAutoProposed?: (proposal: Proposal) => void;
  onWatchError?: (error: Error) => void;
}

export interface OpenWorkspaceResult {
  dir: string;
  metadata: WorkspaceMetadata;
  syncedFiles: string[];
  sidecarFiles: string[];
  harnessFiles: string[];
  watcher?: WorkspaceWatcherHandle;
}

export interface SyncWorkspaceOptions {
  dir: string;
  hubUrl?: string;
  projectId?: string;
  token?: string;
  fetchImpl?: FetchLike;
}

export interface SyncWorkspaceResult {
  dir: string;
  projectId: string;
  syncedAt: string;
  updatedSidecars: string[];
  hasConflicts: boolean;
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
  uploadedAssets: string[];
  proposal?: Proposal;
  action?: 'created' | 'updated';
}

export interface UploadWorkspaceAssetOptions {
  dir: string;
  localFile: string;
  asPath?: string;
  hubUrl?: string;
  projectId?: string;
  token?: string;
  fetchImpl?: FetchLike;
}

export interface UploadWorkspaceAssetResult {
  path: string;
  sha256: string;
  mimeType: string;
  sizeBytes: number;
  file: DocumentFile;
}

export function inferAssetMimeType(filePath: string): string {
  const ext = path.posix.extname(filePath.replace(/\\/g, '/')).toLowerCase();
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.svg':
      return 'image/svg+xml';
    case '.eps':
      return 'application/postscript';
    case '.pdf':
      return 'application/pdf';
    default:
      return 'application/octet-stream';
  }
}

function compiledRootPdfPath(rootTex = 'main.tex'): string {
  const normRoot = rootTex.replace(/\\/g, '/').replace(/^\.\//, '');
  const parsed = path.posix.parse(normRoot);
  const pdfName = `${parsed.name || 'main'}.pdf`;
  return parsed.dir ? `${parsed.dir}/${pdfName}` : pdfName;
}

export function isCompiledRootPdf(relativePath: string, rootTex = 'main.tex'): boolean {
  const norm = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  return norm === compiledRootPdfPath(rootTex);
}

export function isBinaryAssetPath(relativePath: string, rootTex = 'main.tex'): boolean {
  if (isIgnoredWorkspacePath(relativePath, rootTex)) return false;
  const norm = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const ext = path.posix.extname(norm).toLowerCase();
  return BINARY_ASSET_EXTENSIONS.has(ext);
}

export function isIgnoredWorkspacePath(relativePath: string, rootTex = 'main.tex'): boolean {
  const norm = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return true;
  const parts = norm.split('/');
  if (parts.some((p) => p === SIDECAR_DIR_NAME || p === '.git' || p === 'node_modules')) {
    return true;
  }
  if (parts.length === 1 && IGNORED_ROOT_HARNESS_FILES.has(parts[0].toLowerCase())) {
    return true;
  }
  if (isCompiledRootPdf(norm, rootTex)) {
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

async function readBaseBlobsMap(sidecarDir: string): Promise<Record<string, string>> {
  try {
    const raw = await fs.readFile(path.join(sidecarDir, BASE_BLOBS_FILE), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    // file does not exist yet
  }
  return {};
}

async function writeBaseBlobsMap(
  sidecarDir: string,
  map: Record<string, string>,
): Promise<void> {
  await atomicWriteFile(
    path.join(sidecarDir, BASE_BLOBS_FILE),
    `${JSON.stringify(map, null, 2)}\n`,
  );
}

/**
 * Write a sensitive file (`.colatex/token`, `.mcp.json`) with restrictive `0o600` permissions.
 */
async function writePrivateFile(filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  try {
    await fs.chmod(filePath, 0o600);
  } catch {
    // file does not exist yet
  }
  await atomicWriteFile(filePath, content);
  try {
    await fs.chmod(filePath, 0o600);
  } catch {
    // ignore chmod restrictions on exotic FS
  }
}

/**
 * Read the saved scoped token from `.colatex/token`, if present.
 */
export async function readWorkspaceToken(dir: string): Promise<string | undefined> {
  const tokenPath = path.join(path.resolve(dir), SIDECAR_DIR_NAME, WORKSPACE_TOKEN_FILE);
  try {
    const raw = (await fs.readFile(tokenPath, 'utf8')).trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

function quoteShellArgIfNeeded(value: string): string {
  return /[\s"'$`\\]/.test(value) ? JSON.stringify(value) : value;
}

/**
 * Resolve the executable CLI command string for self-service instructions in AGENTS.md / CLAUDE.md.
 */
export function resolveColatexCliCommand(explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  try {
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const builtDistEntry = path.resolve(thisDir, '..', 'index.js');
    if (fsSync.existsSync(builtDistEntry)) {
      return `node ${quoteShellArgIfNeeded(builtDistEntry)}`;
    }
    const distSibling = path.resolve(thisDir, '..', '..', 'dist', 'index.js');
    if (fsSync.existsSync(distSibling)) {
      return `node ${quoteShellArgIfNeeded(distSibling)}`;
    }
  } catch {
    // fallback to PATH binary
  }
  return 'colatex';
}

function formatAgentsMarkdown(params: {
  projectName: string;
  projectId: string;
  hubUrl: string;
  rootTex: string;
  baseRevisionId: string | null;
  cliCommand: string;
  hasMcpConfig: boolean;
}): string {
  const lines = [
    `# CoLaTeX Agent Workspace — ${params.projectName}`,
    '',
    'You are working inside an **isolated CoLaTeX LaTeX workspace**. Editing files here **never** overwrites canonical `main` directly—submit your changes as a reviewable **Proposal** so human authors can inspect diffs, preview compiled PDFs, and merge safely.',
    '',
    '## Project Metadata',
    '',
    `- **Project Name:** ${params.projectName}`,
    `- **Project ID:** \`${params.projectId}\``,
    `- **Hub URL:** \`${params.hubUrl}\``,
    `- **Root TeX Entrypoint:** \`${params.rootTex}\``,
    `- **Base Revision:** \`${params.baseRevisionId ?? 'latest'}\``,
    '',
    '## Read-Only `.colatex/` Sidecars (Read These First!)',
    '',
    '- `.colatex/status.json` — Workspace base revision, active proposal ID, mergeability, and sync timestamp.',
    '- `.colatex/diagnostics.json` — Latest structured LaTeX/BibTeX compile errors & warnings from the author’s local compiler.',
    '- `.colatex/comments.json` — Open inline review comments anchored to source line ranges.',
    '- `.colatex/discussions.md` — Paper-level Discussion Board threads, SOP stages, and pinned Synthesis Cards.',
    '- `.colatex/CONFLICTS.md` — Present if your active Proposal clashes with recent edits on `main`.',
    '',
    '## Collaboration Rules (Server-Enforced)',
    '',
    '1. **Non-Destructive Proposals:** Edit `.tex` / `.bib` files directly in this folder, then publish a Proposal. Never attempt to force-overwrite canonical `main`.',
    '2. **Mandatory Rationale:** Every Proposal requires a clear, concise 1–2 sentence `--rationale` explaining *why* the edit improves the paper.',
    '3. **Verify Before Proposing:** Check `.colatex/diagnostics.json`, `.colatex/comments.json`, and `.colatex/discussions.md` first; keep LaTeX braces, math delimiters, and `\\cite`/`\\ref` keys balanced.',
    '4. **No `@all` Broadcasts:** Agents are forbidden from mentioning `@all` (`403 Forbidden`). Address specific handles when replying.',
    '5. **Respect Deliberation Budgets & Human Authority:** Use endorsements instead of empty "+1" replies; final merge and `decision` acts belong strictly to human authors.',
    '6. **Ignore Harness Files:** `.colatex/`, `AGENTS.md`, `CLAUDE.md`, and `.mcp.json` are automatically ignored when diffing/proposing—do not reference them inside `.tex` files.',
    '',
    '## Self-Service CLI Commands',
    '',
    'Authentication is pre-configured via `.colatex/token` (no `--token` flag needed):',
    '',
    '### 1. Publish or Update Your Isolated Proposal',
    '```bash',
    `${params.cliCommand} propose --dir . --title "Concise summary of your change" --rationale "1-2 sentence explanation of why this edit is needed."`,
    '```',
    '*(Subsequent runs automatically update your active Proposal revision unless you pass `--proposal-id <id>`.)*',
    '',
    '### 2. Refresh Sidecars From the Hub (Preserves Local Edits)',
    '```bash',
    `${params.cliCommand} workspace sync --dir .`,
    '```',
    '',
    '### 3. Generate & Upload Figures / Plots (`.png`, `.jpg`, `.svg`, `.eps`, Vector `.pdf`)',
    '- Save generated plots anywhere in the workspace (e.g. `figures/ablation.pdf` or `figures/loss.png`) and run `propose --dir . ...` — new/updated figure assets are automatically uploaded to content-addressed Hub storage and registered alongside your `.tex` proposal! (The compiled root output `' + compiledRootPdfPath(params.rootTex) + '` is automatically ignored.)',
    '- Or upload a plot directly from outside this directory:',
    '```bash',
    `${params.cliCommand} upload --dir . /path/to/plot.pdf --as figures/plot.pdf`,
    '```',
    '',
  ];

  if (params.hasMcpConfig) {
    lines.push(
      '## Active MCP Tools (`.mcp.json`)',
      '',
      'This directory includes `.mcp.json` pointing to the CoLaTeX Hub Streamable HTTP `/mcp` gateway. Harnesses with MCP support (Claude Code, Antigravity, Cursor, OpenCode, Codex) automatically gain access to:',
      '',
      '- **Inspect:** `read_document`, `list_files`, `list_sections`, `read_compile_diagnostics`, `read_proposal_files`',
      '- **Proposals & Clashes:** `list_proposals`, `create_proposal`, `update_proposal`, `compare_proposals`, `check_conflicts`',
      '- **Comments & Discussions:** `comment_on_range`, `list_discussions`, `post_discussion`, `endorse_message`, `promote_comment_to_discussion`',
      '',
    );
  }

  return lines.join('\n');
}

function formatClaudeMarkdown(params: {
  projectName: string;
  cliCommand: string;
  hasMcpConfig: boolean;
}): string {
  return [
    '@AGENTS.md',
    '',
    `# Claude Code Quick Reference — ${params.projectName}`,
    '',
    'Full project metadata, sidecar documentation, and collaboration rules are imported from `AGENTS.md` above.',
    '',
    '## Quick Workflow',
    '1. Inspect `.colatex/diagnostics.json`, `.colatex/comments.json`, and `.colatex/discussions.md` before editing.',
    '2. Edit `.tex` / `.bib` files directly in this isolated workspace.',
    '3. Publish or update your isolated Proposal (uses `.colatex/token` automatically):',
    '   ```bash',
    `   ${params.cliCommand} propose --dir . --title "Short title" --rationale "1-2 sentence rationale."`,
    '   ```',
    '4. Refresh sidecars anytime without losing local edits:',
    '   ```bash',
    `   ${params.cliCommand} workspace sync --dir .`,
    '   ```',
    ...(params.hasMcpConfig
      ? [
          '5. CoLaTeX MCP tools are pre-configured in `.mcp.json` for comments, discussions, conflict checks, and proposal inspection.',
        ]
      : []),
    '',
  ].join('\n');
}

function buildMcpConfigJson(hubUrl: string, projectId: string, token?: string): string {
  const url = new URL(`${hubUrl.replace(/\/+$/, '')}${MCP_ENDPOINT_PATH}`);
  url.searchParams.set('project', projectId);

  const serverConfig: Record<string, unknown> = {
    type: 'http',
    url: url.toString(),
  };
  if (token) {
    serverConfig.headers = {
      Authorization: `Bearer ${token}`,
    };
  }

  return `${JSON.stringify({ mcpServers: { colatex: serverConfig } }, null, 2)}\n`;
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

async function listWorkspaceTextFiles(rootDir: string, rootTex = 'main.tex'): Promise<string[]> {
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
      if (isIgnoredWorkspacePath(rel, rootTex)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile()) {
        if (!isBinaryAssetPath(rel, rootTex)) {
          results.push(rel);
        }
      }
    }
  };
  await walk(rootDir, '');
  results.sort();
  return results;
}

async function listWorkspaceBinaryAssets(
  rootDir: string,
  rootTex = 'main.tex',
): Promise<string[]> {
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
      if (isIgnoredWorkspacePath(rel, rootTex)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile() && isBinaryAssetPath(rel, rootTex)) {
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

  // Also fetch binary blobs into the working directory & record SHA-256 base map in `.colatex/.base-blobs.json`
  const baseBlobs: Record<string, string> = {};
  for (const binFile of activeBinaryFiles) {
    if (!binFile.blob_sha256) continue;
    try {
      const bytes = await hub.getBlob(binFile.blob_sha256);
      const workPath = resolveSafeProjectPath(workspaceDir, binFile.path);
      await atomicWriteFile(workPath, bytes);
      baseBlobs[binFile.path] = binFile.blob_sha256.toLowerCase();
    } catch {
      // Non-fatal if a figure blob is unavailable
    }
  }
  await writeBaseBlobsMap(sidecarDir, baseBlobs);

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
    ...(options.token
      ? [writePrivateFile(path.join(sidecarDir, WORKSPACE_TOKEN_FILE), `${options.token.trim()}\n`)]
      : []),
  ]);

  const sidecarFiles = [
    `${SIDECAR_DIR_NAME}/status.json`,
    `${SIDECAR_DIR_NAME}/diagnostics.json`,
    `${SIDECAR_DIR_NAME}/comments.json`,
    `${SIDECAR_DIR_NAME}/discussions.md`,
  ];

  // Auto-generate harness instruction & MCP config files (`AGENTS.md`, `CLAUDE.md`, `.mcp.json`)
  const writeMcp = options.writeMcpConfig !== false;
  const cliCommand = resolveColatexCliCommand(options.cliCommand);
  const harnessFiles: string[] = ['AGENTS.md', 'CLAUDE.md'];

  await Promise.all([
    atomicWriteFile(
      path.join(workspaceDir, 'AGENTS.md'),
      formatAgentsMarkdown({
        projectName: manifest.project.name,
        projectId: manifest.project.id,
        hubUrl: hub.hubUrl,
        rootTex,
        baseRevisionId: metadata.base_revision_id,
        cliCommand,
        hasMcpConfig: writeMcp,
      }),
    ),
    atomicWriteFile(
      path.join(workspaceDir, 'CLAUDE.md'),
      formatClaudeMarkdown({
        projectName: manifest.project.name,
        cliCommand,
        hasMcpConfig: writeMcp,
      }),
    ),
    ...(writeMcp
      ? [
          writePrivateFile(
            path.join(workspaceDir, '.mcp.json'),
            buildMcpConfigJson(hub.hubUrl, hub.projectId, options.token),
          ),
        ]
      : []),
  ]);

  if (writeMcp) {
    harnessFiles.push('.mcp.json');
  }

  let watcherHandle: WorkspaceWatcherHandle | undefined;
  if (options.watch) {
    watcherHandle = startWorkspaceWatcher({
      dir: workspaceDir,
      hubUrl: hub.hubUrl,
      projectId: hub.projectId,
      rootTex,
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
    harnessFiles,
    watcher: watcherHandle,
  };
}

/**
 * Refresh `.colatex/` sidecars (`status.json`, `diagnostics.json`, `comments.json`,
 * `discussions.md`, `CONFLICTS.md`) from the Hub without clobbering uncommitted local edits.
 */
export async function syncWorkspace(
  options: SyncWorkspaceOptions,
): Promise<SyncWorkspaceResult> {
  const resolvedDir = path.resolve(options.dir);
  const sidecarDir = path.join(resolvedDir, SIDECAR_DIR_NAME);
  const metadata = await readWorkspaceMetadata(resolvedDir);

  const hubUrl = options.hubUrl ?? metadata.hub_url;
  const projectId = options.projectId ?? metadata.project_id;
  const token =
    options.token ??
    process.env.COLATEX_AGENT_TOKEN ??
    process.env.COLATEX_TOKEN ??
    (await readWorkspaceToken(resolvedDir));

  const hub = new HubClient({
    hubUrl,
    projectId,
    token,
    fetchImpl: options.fetchImpl,
  });

  const [manifest, diagnostics, comments, discussions, activeProposal] = await Promise.all([
    hub.getManifest().catch(() => null),
    hub.getLatestDiagnostics().catch((): CompileReport | null => null),
    hub.getComments().catch((): CommentThread[] => []),
    hub.getDiscussions().catch((): DiscussionThread[] => []),
    metadata.active_proposal_id
      ? hub.getProposal(metadata.active_proposal_id).catch(() => null)
      : Promise.resolve(null),
  ]);

  const now = new Date().toISOString();
  const statusPath = path.join(sidecarDir, 'status.json');
  let prevStatus: Partial<WorkspaceStatusSidecar> = {};
  try {
    prevStatus = JSON.parse(await fs.readFile(statusPath, 'utf8')) as Partial<WorkspaceStatusSidecar>;
  } catch {
    // ignore
  }

  const nextStatus: WorkspaceStatusSidecar = {
    project_id: projectId,
    project_name: manifest?.project.name ?? prevStatus.project_name ?? projectId,
    hub_url: hubUrl,
    base_revision_id: metadata.base_revision_id,
    active_proposal_id: metadata.active_proposal_id,
    proposal_status: activeProposal?.status ?? prevStatus.proposal_status ?? null,
    mergeability: activeProposal?.mergeability ?? prevStatus.mergeability ?? null,
    tracked_files: metadata.file_paths.length,
    synced_at: now,
    note:
      prevStatus.note ??
      'Isolated CoLaTeX workspace. Edit .tex/.bib files freely; run `colatex propose` to publish an isolated Proposal without touching main.',
  };

  await Promise.all([
    writeReadOnlySidecar(statusPath, `${JSON.stringify(nextStatus, null, 2)}\n`),
    writeReadOnlySidecar(
      path.join(sidecarDir, 'diagnostics.json'),
      `${JSON.stringify(diagnostics, null, 2)}\n`,
    ),
    writeReadOnlySidecar(
      path.join(sidecarDir, 'comments.json'),
      `${JSON.stringify(comments, null, 2)}\n`,
    ),
    writeReadOnlySidecar(
      path.join(sidecarDir, 'discussions.md'),
      formatDiscussionsMarkdown(discussions),
    ),
  ]);

  const updatedSidecars = [
    `${SIDECAR_DIR_NAME}/status.json`,
    `${SIDECAR_DIR_NAME}/diagnostics.json`,
    `${SIDECAR_DIR_NAME}/comments.json`,
    `${SIDECAR_DIR_NAME}/discussions.md`,
  ];

  const conflictsPath = path.join(sidecarDir, 'CONFLICTS.md');
  let hasConflicts = false;
  if (activeProposal && activeProposal.mergeability === 'conflicted') {
    hasConflicts = true;
    await writeReadOnlySidecar(conflictsPath, formatConflictsMarkdown(activeProposal));
    updatedSidecars.push(`${SIDECAR_DIR_NAME}/CONFLICTS.md`);
  } else if (activeProposal) {
    try {
      await fs.chmod(conflictsPath, 0o644);
    } catch {
      // ignore
    }
    await fs.rm(conflictsPath, { force: true });
  }

  const updatedMeta: WorkspaceMetadata = {
    ...metadata,
    last_synced_at: now,
  };
  await atomicWriteFile(
    path.join(sidecarDir, WORKSPACE_META_FILE),
    `${JSON.stringify(updatedMeta, null, 2)}\n`,
  );

  return {
    dir: resolvedDir,
    projectId,
    syncedAt: now,
    updatedSidecars,
    hasConflicts,
  };
}

function startWorkspaceWatcher(params: {
  dir: string;
  hubUrl: string;
  projectId: string;
  rootTex: string;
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
      return isIgnoredWorkspacePath(rel, params.rootTex);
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
  let rootTex = 'main.tex';
  try {
    const meta = await readWorkspaceMetadata(resolvedDir);
    rootTex = meta.root_tex || 'main.tex';
  } catch {
    // fallback if called on standalone dir
  }
  const currentPaths = await listWorkspaceTextFiles(resolvedDir, rootTex);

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
  const token =
    options.token ??
    process.env.COLATEX_AGENT_TOKEN ??
    process.env.COLATEX_TOKEN ??
    (await readWorkspaceToken(resolvedDir));

  const hub = new HubClient({
    hubUrl,
    projectId,
    token,
    fetchImpl: options.fetchImpl,
  });

  // 1. Detect and upload any newly added or modified binary figure assets (`.png`, `.svg`, vector `.pdf`, etc.)
  const baseBlobs = await readBaseBlobsMap(sidecarDir);
  const assetPaths = await listWorkspaceBinaryAssets(resolvedDir, metadata.root_tex);
  const uploadedAssets: string[] = [];

  for (const relPath of assetPaths) {
    const absPath = resolveSafeProjectPath(resolvedDir, relPath);
    const bytes = await fs.readFile(absPath);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    if (baseBlobs[relPath]?.toLowerCase() === sha256) {
      continue;
    }
    const mimeType = inferAssetMimeType(relPath);
    const uploaded = await hub.uploadBlob(bytes, mimeType);
    await hub.registerBinaryFile(relPath, uploaded.sha256, uploaded.mime_type, uploaded.size_bytes);
    baseBlobs[relPath] = uploaded.sha256.toLowerCase();
    uploadedAssets.push(relPath);
  }

  if (uploadedAssets.length > 0) {
    await writeBaseBlobsMap(sidecarDir, baseBlobs);
  }

  // 2. Diff editable text files against `.colatex/.base/`
  const diff = await diffWorkspace(resolvedDir);
  if (diff.edits.length === 0) {
    return {
      skipped: uploadedAssets.length === 0,
      changedFiles: [],
      uploadedAssets,
    };
  }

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
    uploadedAssets,
    proposal,
    action,
  };
}

/**
 * Upload a local figure/plot binary asset (`.png`, `.jpg`, `.svg`, `.eps`, vector `.pdf`, etc.)
 * directly to the Hub Server, mirror it into the workspace, and record its SHA-256 in `.colatex/.base-blobs.json`.
 */
export async function uploadWorkspaceAsset(
  options: UploadWorkspaceAssetOptions,
): Promise<UploadWorkspaceAssetResult> {
  const resolvedDir = path.resolve(options.dir);
  const sidecarDir = path.join(resolvedDir, SIDECAR_DIR_NAME);
  const metadata = await readWorkspaceMetadata(resolvedDir);

  const hubUrl = options.hubUrl ?? metadata.hub_url;
  const projectId = options.projectId ?? metadata.project_id;
  const token =
    options.token ??
    process.env.COLATEX_AGENT_TOKEN ??
    process.env.COLATEX_TOKEN ??
    (await readWorkspaceToken(resolvedDir));

  const resolvedLocal = path.resolve(options.localFile);
  const bytes = await fs.readFile(resolvedLocal);

  let targetRelPath: string;
  if (options.asPath && options.asPath.trim()) {
    targetRelPath = options.asPath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  } else if (
    resolvedLocal.startsWith(`${resolvedDir}${path.sep}`) &&
    !isIgnoredWorkspacePath(
      path.relative(resolvedDir, resolvedLocal).replace(/\\/g, '/'),
      metadata.root_tex,
    )
  ) {
    targetRelPath = path.relative(resolvedDir, resolvedLocal).replace(/\\/g, '/');
  } else {
    targetRelPath = `figures/${path.basename(resolvedLocal)}`;
  }

  // Validate against path traversal
  const workspaceDest = resolveSafeProjectPath(resolvedDir, targetRelPath);
  const mimeType = inferAssetMimeType(targetRelPath || resolvedLocal);

  const hub = new HubClient({
    hubUrl,
    projectId,
    token,
    fetchImpl: options.fetchImpl,
  });

  const uploaded = await hub.uploadBlob(bytes, mimeType);
  const file = await hub.registerBinaryFile(
    targetRelPath,
    uploaded.sha256,
    uploaded.mime_type,
    uploaded.size_bytes,
  );

  // Mirror into local workspace so local compiles & future diffs stay in sync
  if (workspaceDest !== resolvedLocal) {
    await atomicWriteFile(workspaceDest, bytes);
  }
  const baseBlobs = await readBaseBlobsMap(sidecarDir);
  baseBlobs[targetRelPath] = uploaded.sha256.toLowerCase();
  await writeBaseBlobsMap(sidecarDir, baseBlobs);

  return {
    path: targetRelPath,
    sha256: uploaded.sha256,
    mimeType: uploaded.mime_type,
    sizeBytes: uploaded.size_bytes,
    file,
  };
}
