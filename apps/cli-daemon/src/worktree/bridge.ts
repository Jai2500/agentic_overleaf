import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLatexSyntax, threeWayTextMerge } from '@colatex/latex-merge';
import {
  DEFAULT_DAEMON_URL,
  MCP_ENDPOINT_PATH,
  type CommentThread,
  type CompileReport,
  type DiscussionMessage,
  type DiscussionThread,
  type DocumentFile,
  type Proposal,
  type ProposalAsset,
  type ProposalEditHunkInput,
  type ProposalFileEditInput,
} from '@colatex/shared';
import chokidar, { type FSWatcher } from 'chokidar';
import {
  HubClient,
  type FetchLike,
  type HubTrackChange,
  assertSafeEntityId,
  atomicWriteFile,
  isForbiddenProjectFilePath,
  mapWithConcurrency,
  resolveSafeProjectPath,
} from '../daemon/sync.js';

const SIDECAR_DIR_NAME = '.colatex';
const BASE_SNAPSHOT_DIR_NAME = '.base';
const LAST_PROPOSED_DIR_NAME = '.last-proposed';
const WORKSPACE_META_FILE = 'workspace.json';
const WORKSPACE_TOKEN_FILE = 'token';
const BASE_BLOBS_FILE = '.base-blobs.json';
const BASE_ETAGS_FILE = '.base-etags.json';
const LAST_PROPOSED_BLOBS_FILE = '.last-proposed-blobs.json';
const WORKSPACE_SYNC_CONCURRENCY = 6;

const TERMINAL_PROPOSAL_STATUSES = new Set<Proposal['status']>([
  'merged',
  'rejected',
  'superseded',
  'withdrawn',
]);

/** Root-level agent harness files that must NEVER be proposed into the LaTeX paper.
 * Note: project `AGENTS.md` IS a regular versioned project file (synced, diffed, and proposable);
 * CoLaTeX's auto-generated CLI harness instructions live at `.colatex/HARNESS.md`.
 */
const IGNORED_ROOT_HARNESS_FILES = new Set(['claude.md', '.mcp.json']);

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
  rebased: boolean;
  clearedTerminalProposalId: string | null;
  updatedFiles: string[];
  conflictedFiles: string[];
  failedFiles: string[];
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
  hunks?: ProposalEditHunkInput[];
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
  forceNew?: boolean;
  hubUrl?: string;
  projectId?: string;
  token?: string;
  verifyWithDaemon?: boolean;
  daemonUrl?: string;
  daemonPairingToken?: string;
  fetchImpl?: FetchLike;
}

export interface CheckProposalWithDaemonOptions {
  dir: string;
  proposalId?: string;
  daemonUrl?: string;
  pairingToken?: string;
  fetchImpl?: FetchLike;
}

export interface CheckProposalWithDaemonResult {
  reachable: boolean;
  proposalId: string;
  daemonUrl: string;
  report?: CompileReport;
  error?: string;
}

export interface ProposeWorkspaceResult {
  skipped: boolean;
  changedFiles: string[];
  uploadedAssets: string[];
  proposal?: Proposal;
  action?: 'created' | 'updated';
  rebasedFromTerminalProposalId?: string | null;
  compileCheck?: CheckProposalWithDaemonResult;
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

async function readBlobsMapFile(filePath: string): Promise<Record<string, string>> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, string>;
    }
  } catch {
    // file does not exist yet
  }
  return {};
}

async function writeBlobsMapFile(
  filePath: string,
  map: Record<string, string>,
): Promise<void> {
  await atomicWriteFile(filePath, `${JSON.stringify(map, null, 2)}\n`);
}

async function readBaseBlobsMap(sidecarDir: string): Promise<Record<string, string>> {
  return readBlobsMapFile(path.join(sidecarDir, BASE_BLOBS_FILE));
}

async function writeBaseBlobsMap(
  sidecarDir: string,
  map: Record<string, string>,
): Promise<void> {
  await writeBlobsMapFile(path.join(sidecarDir, BASE_BLOBS_FILE), map);
}

async function readLastProposedBlobsMap(sidecarDir: string): Promise<Record<string, string>> {
  return readBlobsMapFile(path.join(sidecarDir, LAST_PROPOSED_BLOBS_FILE));
}

async function writeLastProposedBlobsMap(
  sidecarDir: string,
  map: Record<string, string>,
): Promise<void> {
  await writeBlobsMapFile(path.join(sidecarDir, LAST_PROPOSED_BLOBS_FILE), map);
}

async function readBaseEtagsMap(sidecarDir: string): Promise<Record<string, string>> {
  return readBlobsMapFile(path.join(sidecarDir, BASE_ETAGS_FILE));
}

async function writeBaseEtagsMap(
  sidecarDir: string,
  map: Record<string, string>,
): Promise<void> {
  await writeBlobsMapFile(path.join(sidecarDir, BASE_ETAGS_FILE), map);
}

/**
 * Write a sensitive file (`.colatex/token`, `.mcp.json`) atomically with `0o600` permissions
 * from initial file creation (eliminating any `0o644 -> 0o600` TOCTOU window).
 */
async function writePrivateFile(filePath: string, content: string): Promise<void> {
  await atomicWriteFile(filePath, content, { mode: 0o600 });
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
 * Resolve the executable CLI command string for self-service instructions in `.colatex/HARNESS.md` / `CLAUDE.md`.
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

export interface WorkspaceProposalSummary {
  id: string;
  title: string;
  rationale: string;
  status: Proposal['status'];
  mergeability: Proposal['mergeability'];
  visibility: Proposal['visibility'];
  author_principal_id: string;
  owner_user_id: string;
  linked_discussion_id: string | null;
  files_touched: string[];
  revision_number: number;
  verification_badges: Proposal['verification_badges'];
  updated_at: string;
  hunks_count: number;
  hunks: Array<{
    file_path: string;
    start_line?: number;
    end_line?: number;
    status: string;
  }>;
}

export function formatProposalsSidecar(proposals: Proposal[]): WorkspaceProposalSummary[] {
  return proposals.map((p) => {
    const hunks = (p.hunks ?? []).map((h) => ({
      file_path: h.file_path,
      ...(h.start_line !== undefined ? { start_line: h.start_line } : {}),
      ...(h.end_line !== undefined ? { end_line: h.end_line } : {}),
      status: h.status,
    }));
    return {
      id: p.id,
      title: p.title,
      rationale: p.rationale,
      status: p.status,
      mergeability: p.mergeability,
      visibility: p.visibility,
      author_principal_id: p.author_principal_id,
      owner_user_id: p.owner_user_id,
      linked_discussion_id: p.linked_discussion_id ?? null,
      files_touched: p.files_touched ?? [],
      revision_number: p.revision_number,
      verification_badges: p.verification_badges,
      updated_at: p.updated_at,
      hunks_count: hunks.length,
      hunks,
    };
  });
}

const MAX_HARNESS_PROJECT_NAME_LENGTH = 120;

/**
 * Sanitize untrusted project names before interpolating into generated `CLAUDE.md` and
 * `.colatex/HARNESS.md` files (auto-loaded by coding agents) to prevent newline, control-char,
 * or Markdown heading/code-fence prompt injection.
 */
export function sanitizeHarnessProjectName(rawName: string): string {
  const cleaned = String(rawName ?? '')
    .replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ')
    .replace(/`+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[#>`@\s]+/, '')
    .trim();

  if (!cleaned) return 'CoLaTeX Project';
  return cleaned.length > MAX_HARNESS_PROJECT_NAME_LENGTH
    ? cleaned.slice(0, MAX_HARNESS_PROJECT_NAME_LENGTH).trimEnd()
    : cleaned;
}

function formatHarnessMarkdown(params: {
  projectName: string;
  projectId: string;
  hubUrl: string;
  rootTex: string;
  baseRevisionId: string | null;
  cliCommand: string;
  hasMcpConfig: boolean;
}): string {
  const safeProjectName = sanitizeHarnessProjectName(params.projectName);
  const lines = [
    `# CoLaTeX Agent Workspace — ${safeProjectName}`,
    '',
    'You are working inside an **isolated CoLaTeX LaTeX workspace**. Editing files here **never** overwrites canonical `main` directly—submit your changes as a reviewable **Proposal** so human authors can inspect diffs, preview compiled PDFs, and merge safely.',
    '',
    '## Project Metadata',
    '',
    `- **Project Name:** ${safeProjectName}`,
    `- **Project ID:** \`${params.projectId}\``,
    `- **Hub URL:** \`${params.hubUrl}\``,
    `- **Root TeX Entrypoint:** \`${params.rootTex}\``,
    `- **Base Revision:** \`${params.baseRevisionId ?? 'latest'}\``,
    '',
    '## Read-Only `.colatex/` Sidecars (Read These First!)',
    '',
    '- `.colatex/status.json` — Workspace base revision, active proposal ID, mergeability, and sync timestamp.',
    '- `.colatex/proposals.json` — Summary of all team-visible proposals (from humans and peer agents), including status, mergeability, `linked_discussion_id`, files touched, verification badges, and hunk line ranges.',
    '- `.colatex/diagnostics.json` — Latest structured LaTeX/BibTeX compile errors & warnings from the author’s local compiler.',
    '- `.colatex/comments.json` — Open inline review comments anchored to source line ranges.',
    '- `.colatex/track-changes.json` — Pending human inline Track Changes (Suggesting mode insertions, deletions, and replacements with line numbers and authors). Read and respect these pending human suggestions before proposing overlapping edits.',
    '- `.colatex/discussions.md` — Paper-level & proposal-linked Discussion Board threads, SOP stages, and pinned Synthesis Cards. A proposal may have a `linked_discussion_id` in `.colatex/proposals.json` whose full human/agent conversation is in `.colatex/discussions.md` (and accessible via MCP `list_discussions` / `post_discussion`).',
    '- `.colatex/CONFLICTS.md` — Present if your active Proposal clashes with recent edits on `main`.',
    '',
    '## Collaboration Rules (Server-Enforced)',
    '',
    '1. **Non-Destructive Proposals:** Edit `.tex` / `.bib` files directly in this folder, then publish a Proposal. Never attempt to force-overwrite canonical `main`.',
    '2. **Mandatory Rationale:** Every Proposal requires a clear, concise 1–2 sentence `--rationale` explaining *why* the edit improves the paper.',
    '3. **Verify Before Proposing:** Check `.colatex/diagnostics.json`, `.colatex/comments.json`, `.colatex/track-changes.json`, and `.colatex/discussions.md` first; respect pending human suggestions and keep LaTeX braces, math delimiters, and `\\cite`/`\\ref` keys balanced.',
    '4. **No `@all` Broadcasts:** Agents are forbidden from mentioning `@all` (`403 Forbidden`). Address specific handles when replying.',
    '5. **Respect Deliberation Budgets & Human Authority:** Use endorsements instead of empty "+1" replies; final merge and `decision` acts belong strictly to human authors.',
    '6. **Project `AGENTS.md` vs. Harness Files:** `.colatex/` (including `.colatex/HARNESS.md`), `CLAUDE.md`, and `.mcp.json` are automatically ignored when diffing/proposing—do not reference them inside `.tex` files. By contrast, a root `AGENTS.md` IS a regular versioned project file synced from canonical `main`: read it for paper-specific rules (notation, citations, protected sections), and you may propose updates to it like any `.tex` file.',
    '',
    '## Self-Service CLI Commands',
    '',
    'Authentication is pre-configured via `.colatex/token` (no `--token` flag needed):',
    '',
    '### 1. Publish or Update Your Isolated Proposal (Auto-Verifies Compile via Local Daemon)',
    '```bash',
    `${params.cliCommand} propose --dir . --title "Concise summary of your change" --rationale "1-2 sentence explanation of why this edit is needed."`,
    '```',
    '*(Automatically updates your active open Proposal; once a previous Proposal is merged/rejected, `propose --dir .` automatically rebases onto the latest `main` and opens a fresh Proposal containing only your new edits. Pass `--new` anytime to force a brand-new Proposal. Also auto-verifies LaTeX compilation via `127.0.0.1:47821` even without TeX on PATH!)*',
    '',
    '### 2. Compile-Verify Your Active Proposal Anytime via Local Daemon',
    '```bash',
    `${params.cliCommand} check --dir .`,
    '```',
    '*(Compiles your Proposal in isolation via the local companion daemon, prints any LaTeX/BibTeX diagnostics + page delta, and updates the UI `Compile: pass/warn/fail` badge automatically.)*',
    '',
    '### 3. Pull Latest `main` & Refresh Sidecars (Safe Rebase, Never Clobbers Local Edits)',
    '```bash',
    `${params.cliCommand} workspace sync --dir .`,
    '```',
    '*(Safely pulls & 3-way rebases onto the latest `main`, clears merged/terminal active proposals, refreshes all `.colatex/` sidecars, and records any overlapping conflicts in `.colatex/CONFLICTS.md` without overwriting your local edits.)*',
    '',
    '### 4. Generate & Propose Figures / Plots (`.png`, `.jpg`, `.svg`, `.eps`, Vector `.pdf`)',
    '- Save generated plots anywhere in the workspace (e.g. `figures/ablation.pdf` or `figures/loss.png`) and run `propose --dir . ...` — new/updated figure assets are uploaded to content-addressed blob storage and attached as **isolated proposed assets** inside your Proposal (never polluting canonical `main` before review!). They are immediately viewable pre-merge via **PDF Preview**, **Visual Diff**, full-size virtual preview tabs, and `check --dir .`, and are promoted to `main` only when a human clicks **Accept**. (The compiled root output `' + compiledRootPdfPath(params.rootTex) + '` is automatically ignored.)',
    '- For an explicit direct canonical upload outside a Proposal, you can also run:',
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
      '- **Inspect:** `get_project_instructions`, `read_document`, `list_files`, `list_sections`, `read_compile_diagnostics`, `read_proposal_files`, `list_track_changes`',
      '- **Proposals & Clashes:** `list_proposals`, `create_proposal`, `update_proposal`, `compare_proposals`, `check_conflicts`',
      '- **Comments & Discussions:** `list_comments`, `comment_on_range`, `list_discussions`, `post_discussion`, `endorse_message`, `promote_comment_to_discussion`',
      '',
    );
  }

  return lines.join('\n');
}

function formatClaudeMarkdown(params: {
  projectName: string;
  cliCommand: string;
  hasMcpConfig: boolean;
  hasProjectAgentsMd: boolean;
}): string {
  const safeProjectName = sanitizeHarnessProjectName(params.projectName);
  return [
    '@.colatex/HARNESS.md',
    ...(params.hasProjectAgentsMd ? ['@AGENTS.md'] : []),
    '',
    `# Claude Code Quick Reference — ${safeProjectName}`,
    '',
    `Full project metadata, sidecar documentation, and collaboration rules are imported from \`.colatex/HARNESS.md\`${params.hasProjectAgentsMd ? ' and project-specific rules from `AGENTS.md`' : ''} above.`,
    '',
    '## Quick Workflow',
    '1. Inspect `.colatex/proposals.json`, `.colatex/diagnostics.json`, `.colatex/comments.json`, `.colatex/track-changes.json`, and `.colatex/discussions.md` before editing. If a proposal has a `linked_discussion_id` in `.colatex/proposals.json`, read its full human/agent conversation in `.colatex/discussions.md` (and via MCP `list_discussions` / `post_discussion`).',
    '2. Edit `.tex` / `.bib` files directly in this isolated workspace.',
    '3. Publish or update your isolated Proposal (uses `.colatex/token`, auto-transitions to a fresh Proposal after a previous one is merged—or pass `--new`—and auto-verifies LaTeX compilation via the local daemon on `127.0.0.1:47821`):',
    '   ```bash',
    `   ${params.cliCommand} propose --dir . --title "Short title" --rationale "1-2 sentence rationale."`,
    '   ```',
    '4. Re-run isolated LaTeX compile verification anytime via the running local daemon:',
    '   ```bash',
    `   ${params.cliCommand} check --dir .`,
    '   ```',
    '5. Pull/rebase onto latest `main` and refresh sidecars anytime without clobbering local edits:',
    '   ```bash',
    `   ${params.cliCommand} workspace sync --dir .`,
    '   ```',
    ...(params.hasMcpConfig
      ? [
          '6. CoLaTeX MCP tools are pre-configured in `.mcp.json` for comments, discussions, conflict checks, and proposal inspection.',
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

async function fetchMessagesForThreads(
  hub: HubClient,
  threads: DiscussionThread[],
): Promise<Record<string, DiscussionMessage[]>> {
  const messagesByThreadId: Record<string, DiscussionMessage[]> = {};
  const targets = threads.filter((t) => t.status === 'open').slice(0, 50);
  await mapWithConcurrency(targets, WORKSPACE_SYNC_CONCURRENCY, async (thread) => {
    try {
      const msgs = await hub.getDiscussionMessages(thread.id);
      messagesByThreadId[thread.id] = msgs;
    } catch {
      // Best-effort: skip threads whose messages endpoint is unavailable
    }
  });
  return messagesByThreadId;
}

/**
 * Format Discussion Board threads (and visible server-filtered messages) into a concise,
 * agent-readable Markdown digest (`.colatex/discussions.md`).
 */
export function formatDiscussionsMarkdown(
  threads: DiscussionThread[],
  messagesByThreadId: Record<string, DiscussionMessage[]> = {},
): string {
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
    const linkedProposalIds: string[] = [];
    if (t.scope_type === 'proposal' && t.scope_ref && t.scope_ref.trim()) {
      linkedProposalIds.push(t.scope_ref.trim());
    }
    for (const pid of t.linked_proposal_ids ?? []) {
      if (pid && !linkedProposalIds.includes(pid)) {
        linkedProposalIds.push(pid);
      }
    }
    if (linkedProposalIds.length > 0) {
      lines.push(
        `- **Linked Proposal(s):** ${linkedProposalIds.map((id) => `\`${id}\``).join(', ')}`,
      );
    }
    lines.push(
      `- **Stage:** \`${t.stage}\` | **Status:** \`${t.status}\` | **Scope:** \`${t.scope_type}${t.scope_ref ? `:${t.scope_ref}` : ''}\``,
    );
    if (t.topics.length > 0) {
      lines.push(`- **Topics:** ${t.topics.join(', ')}`);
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

    const messages = messagesByThreadId[t.id] ?? [];
    if (messages.length > 0) {
      lines.push('');
      lines.push('### Messages');
      for (const m of messages) {
        const endorsements = m.endorsements ?? [];
        let endorseNote = '';
        if (endorsements.length > 0) {
          const counts = new Map<string, number>();
          for (const e of endorsements) {
            counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
          }
          const summary = Array.from(counts.entries())
            .map(([kind, count]) => `${count} ${kind}`)
            .join(', ');
          endorseNote = ` · endorsements: ${summary}`;
        }
        lines.push(
          `- **[${m.message_type}]** \`${m.author_principal_id}\` (${m.created_at})${endorseNote}`,
        );
        for (const bodyLine of m.body_md.trim().split(/\r?\n/)) {
          lines.push(`  > ${bodyLine}`);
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

interface LineEditSpan {
  baseStart: number;
  baseEnd: number;
  replacement: string[];
}

export interface RebaseConflictChunk {
  filePath: string;
  startLine: number;
  endLine: number;
  baseText: string;
  mainText: string;
  localText: string;
}

function computeRawLineSpans(baseLines: string[], targetLines: string[]): LineEditSpan[] {
  let prefix = 0;
  const minLen = Math.min(baseLines.length, targetLines.length);
  while (prefix < minLen && baseLines[prefix] === targetLines[prefix]) {
    prefix += 1;
  }

  let baseEnd = baseLines.length - 1;
  let targetEnd = targetLines.length - 1;
  while (baseEnd >= prefix && targetEnd >= prefix && baseLines[baseEnd] === targetLines[targetEnd]) {
    baseEnd -= 1;
    targetEnd -= 1;
  }

  const a = prefix <= baseEnd ? baseLines.slice(prefix, baseEnd + 1) : [];
  const b = prefix <= targetEnd ? targetLines.slice(prefix, targetEnd + 1) : [];
  const m = a.length;
  const n = b.length;

  if (m === 0 && n === 0) return [];

  type Op = { kind: 'eq' | 'del' | 'add'; baseIdx: number; targetIdx: number };
  const ops: Op[] = [];

  if (m === 0) {
    for (let j = 0; j < n; j++) ops.push({ kind: 'add', baseIdx: prefix, targetIdx: prefix + j });
  } else if (n === 0) {
    for (let i = 0; i < m; i++) ops.push({ kind: 'del', baseIdx: prefix + i, targetIdx: prefix });
  } else if (m * n <= 2_000_000) {
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        ops.push({ kind: 'eq', baseIdx: prefix + i, targetIdx: prefix + j });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        ops.push({ kind: 'del', baseIdx: prefix + i, targetIdx: prefix + j });
        i += 1;
      } else {
        ops.push({ kind: 'add', baseIdx: prefix + i, targetIdx: prefix + j });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ kind: 'del', baseIdx: prefix + i, targetIdx: prefix + j });
      i += 1;
    }
    while (j < n) {
      ops.push({ kind: 'add', baseIdx: prefix + i, targetIdx: prefix + j });
      j += 1;
    }
  } else {
    return [{ baseStart: prefix, baseEnd: baseEnd + 1, replacement: b }];
  }

  const spans: LineEditSpan[] = [];
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].kind === 'eq') {
      idx += 1;
      continue;
    }
    let bStart = Number.POSITIVE_INFINITY;
    let bEnd = -1;
    let tStart = Number.POSITIVE_INFINITY;
    let tEnd = -1;
    const insertBase = ops[idx].baseIdx;

    while (idx < ops.length && ops[idx].kind !== 'eq') {
      const op = ops[idx];
      if (op.kind === 'del') {
        if (op.baseIdx < bStart) bStart = op.baseIdx;
        if (op.baseIdx + 1 > bEnd) bEnd = op.baseIdx + 1;
      } else {
        if (op.targetIdx < tStart) tStart = op.targetIdx;
        if (op.targetIdx + 1 > tEnd) tEnd = op.targetIdx + 1;
      }
      idx += 1;
    }

    const start = bEnd > bStart ? bStart : insertBase;
    const end = bEnd > bStart ? bEnd : insertBase;
    const replacement = tEnd > tStart ? targetLines.slice(tStart, tEnd) : [];
    spans.push({ baseStart: start, baseEnd: end, replacement });
  }
  return spans;
}

function spansOverlap(a: LineEditSpan, b: LineEditSpan): boolean {
  const aPureAdd = a.baseStart === a.baseEnd;
  const bPureAdd = b.baseStart === b.baseEnd;
  if (aPureAdd && bPureAdd) {
    return a.baseStart === b.baseStart;
  }
  if (aPureAdd) {
    return a.baseStart >= b.baseStart && a.baseStart <= b.baseEnd;
  }
  if (bPureAdd) {
    return b.baseStart >= a.baseStart && b.baseStart <= a.baseEnd;
  }
  return Math.max(a.baseStart, b.baseStart) < Math.min(a.baseEnd, b.baseEnd);
}

function stringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Clean line-level 3-way merge (`baseText`, `mainText`, `localText`) for safe workspace rebasing.
 */
export function threeWayMergeLines(
  filePath: string,
  baseText: string,
  mainText: string,
  localText: string,
): { clean: true; merged: string } | { clean: false; conflicts: RebaseConflictChunk[] } {
  const normBase = normalizeLineEndings(baseText);
  const normMain = normalizeLineEndings(mainText);
  const normLocal = normalizeLineEndings(localText);

  if (normLocal === normBase) return { clean: true, merged: normMain };
  if (normMain === normBase) return { clean: true, merged: normLocal };
  if (normLocal === normMain) return { clean: true, merged: normMain };

  const baseLines = normBase.split('\n');
  const mainLines = normMain.split('\n');
  const localLines = normLocal.split('\n');

  const mainSpans = computeRawLineSpans(baseLines, mainLines);
  const localSpans = computeRawLineSpans(baseLines, localLines);

  const conflicts: RebaseConflictChunk[] = [];
  const mergedSpans: LineEditSpan[] = [];

  let i = 0;
  let j = 0;
  while (i < mainSpans.length && j < localSpans.length) {
    const ms = mainSpans[i];
    const ls = localSpans[j];

    if (spansOverlap(ms, ls)) {
      if (
        ms.baseStart === ls.baseStart &&
        ms.baseEnd === ls.baseEnd &&
        stringArraysEqual(ms.replacement, ls.replacement)
      ) {
        mergedSpans.push(ms);
        i += 1;
        j += 1;
        continue;
      }

      // Collect any chained overlaps into a single conflict chunk
      let cStart = Math.min(ms.baseStart, ls.baseStart);
      let cEnd = Math.max(ms.baseEnd, ls.baseEnd);
      const mainCluster: LineEditSpan[] = [ms];
      const localCluster: LineEditSpan[] = [ls];
      i += 1;
      j += 1;

      let extended = true;
      while (extended) {
        extended = false;
        while (i < mainSpans.length && mainSpans[i].baseStart <= cEnd) {
          cEnd = Math.max(cEnd, mainSpans[i].baseEnd);
          mainCluster.push(mainSpans[i]);
          i += 1;
          extended = true;
        }
        while (j < localSpans.length && localSpans[j].baseStart <= cEnd) {
          cEnd = Math.max(cEnd, localSpans[j].baseEnd);
          localCluster.push(localSpans[j]);
          j += 1;
          extended = true;
        }
      }

      const applyCluster = (cluster: LineEditSpan[]): string => {
        const out: string[] = [];
        let cursor = cStart;
        for (const sp of cluster) {
          if (sp.baseStart > cursor) out.push(...baseLines.slice(cursor, sp.baseStart));
          out.push(...sp.replacement);
          cursor = sp.baseEnd;
        }
        if (cursor < cEnd) out.push(...baseLines.slice(cursor, cEnd));
        return out.join('\n');
      };

      conflicts.push({
        filePath,
        startLine: cStart + 1,
        endLine: Math.max(cStart + 1, cEnd),
        baseText: baseLines.slice(cStart, cEnd).join('\n'),
        mainText: applyCluster(mainCluster),
        localText: applyCluster(localCluster),
      });
      continue;
    }

    if (ms.baseStart < ls.baseStart || (ms.baseStart === ls.baseStart && ms.baseEnd <= ls.baseEnd)) {
      mergedSpans.push(ms);
      i += 1;
    } else {
      mergedSpans.push(ls);
      j += 1;
    }
  }

  while (i < mainSpans.length) mergedSpans.push(mainSpans[i++]);
  while (j < localSpans.length) mergedSpans.push(localSpans[j++]);

  if (conflicts.length > 0) {
    return { clean: false, conflicts };
  }

  const out: string[] = [];
  let cursor = 0;
  for (const sp of mergedSpans) {
    if (sp.baseStart > cursor) {
      out.push(...baseLines.slice(cursor, sp.baseStart));
    }
    out.push(...sp.replacement);
    cursor = sp.baseEnd;
  }
  if (cursor < baseLines.length) {
    out.push(...baseLines.slice(cursor));
  }

  return { clean: true, merged: out.join('\n') };
}

const LATEX_OR_BIB_EXTENSIONS = new Set([
  '.tex',
  '.bib',
  '.sty',
  '.cls',
  '.ltx',
  '.dtx',
  '.ins',
]);

function isLatexOrBibFile(filePath: string): boolean {
  return LATEX_OR_BIB_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function formatRebaseConflictsMarkdown(conflicts: RebaseConflictChunk[]): string {
  const lines: string[] = [
    '# Local Workspace Rebase Conflicts',
    '',
    'Your local working file(s) were **NOT overwritten**. Reconcile the overlapping changes below against `main`, then re-run `colatex workspace sync --dir .` or `colatex propose --dir .`.',
    '',
  ];
  for (const c of conflicts) {
    lines.push(`## \`${c.filePath}\` (lines ${c.startLine}-${c.endLine})`);
    lines.push('');
    lines.push('### Base');
    lines.push('```tex');
    lines.push(c.baseText);
    lines.push('```');
    lines.push('### Canonical (`main`)');
    lines.push('```tex');
    lines.push(c.mainText);
    lines.push('```');
    lines.push('### Local Working Copy (Preserved)');
    lines.push('```tex');
    lines.push(c.localText);
    lines.push('```');
    lines.push('');
  }
  return lines.join('\n');
}

function extractManifestLatestRevisionId(
  manifest: { project: { head_revision_id?: string | null }; latest_revision_id?: string | null } | null,
): string | null {
  if (!manifest) return null;
  if (typeof manifest.latest_revision_id === 'string' && manifest.latest_revision_id) {
    return manifest.latest_revision_id;
  }
  return manifest.project.head_revision_id ?? null;
}

/**
 * Normalize CRLF/CR line endings to LF (`\n`).
 */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Compute minimal line-level multi-hunk diffs using LCS between `baseText` and `currentText`,
 * normalizing `\r\n` -> `\n` so CRLF vs LF produces 0 hunks and disjoint edits produce separate
 * crisp hunks without unchanged middle lines.
 */
export function computeMinimalLineHunks(
  baseText: string,
  currentText: string,
): ProposalEditHunkInput[] {
  const normBase = normalizeLineEndings(baseText);
  const normCur = normalizeLineEndings(currentText);
  if (normBase === normCur) return [];

  const baseLines = normBase.split('\n');
  const curLines = normCur.split('\n');

  // Trim identical outer prefix & suffix lines first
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

  const a = prefix <= baseEnd ? baseLines.slice(prefix, baseEnd + 1) : [];
  const b = prefix <= curEnd ? curLines.slice(prefix, curEnd + 1) : [];

  type EditOp = { kind: 'eq' | 'del' | 'add'; baseIdx: number; curIdx: number };
  const ops: EditOp[] = [];

  const m = a.length;
  const n = b.length;

  if (m === 0) {
    for (let j = 0; j < n; j++) {
      ops.push({ kind: 'add', baseIdx: prefix, curIdx: prefix + j });
    }
  } else if (n === 0) {
    for (let i = 0; i < m; i++) {
      ops.push({ kind: 'del', baseIdx: prefix + i, curIdx: prefix });
    }
  } else if (m * n <= 2_000_000) {
    // Exact bottom-up LCS DP table over the changed middle slice
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        ops.push({ kind: 'eq', baseIdx: prefix + i, curIdx: prefix + j });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
        ops.push({ kind: 'del', baseIdx: prefix + i, curIdx: prefix + j });
        i += 1;
      } else {
        ops.push({ kind: 'add', baseIdx: prefix + i, curIdx: prefix + j });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ kind: 'del', baseIdx: prefix + i, curIdx: prefix + j });
      i += 1;
    }
    while (j < n) {
      ops.push({ kind: 'add', baseIdx: prefix + i, curIdx: prefix + j });
      j += 1;
    }
  } else {
    // Safety fallback for extraordinarily large diffs
    for (let i = 0; i < m; i++) {
      ops.push({ kind: 'del', baseIdx: prefix + i, curIdx: prefix });
    }
    for (let j = 0; j < n; j++) {
      ops.push({ kind: 'add', baseIdx: prefix + m, curIdx: prefix + j });
    }
  }

  // Group contiguous non-'eq' runs into separate minimal hunks
  const hunks: ProposalEditHunkInput[] = [];
  let idx = 0;
  while (idx < ops.length) {
    if (ops[idx].kind === 'eq') {
      idx += 1;
      continue;
    }

    let bStart = Number.POSITIVE_INFINITY;
    let bEndExcl = -1;
    let cStart = Number.POSITIVE_INFINITY;
    let cEndExcl = -1;
    const insertPointBase = ops[idx].baseIdx;

    while (idx < ops.length && ops[idx].kind !== 'eq') {
      const op = ops[idx];
      if (op.kind === 'del') {
        if (op.baseIdx < bStart) bStart = op.baseIdx;
        if (op.baseIdx + 1 > bEndExcl) bEndExcl = op.baseIdx + 1;
      } else {
        if (op.curIdx < cStart) cStart = op.curIdx;
        if (op.curIdx + 1 > cEndExcl) cEndExcl = op.curIdx + 1;
      }
      idx += 1;
    }

    const hasDel = bEndExcl > bStart;
    const hasAdd = cEndExcl > cStart;

    if (hasDel) {
      hunks.push({
        start_line: bStart + 1,
        end_line: bEndExcl,
        expected_text: baseLines.slice(bStart, bEndExcl).join('\n'),
        replacement_text: hasAdd ? curLines.slice(cStart, cEndExcl).join('\n') : '',
      });
    } else if (hasAdd) {
      const inserted = curLines.slice(cStart, cEndExcl);
      if (insertPointBase > 0 && insertPointBase - 1 < baseLines.length) {
        // Anchor pure insertion cleanly onto the preceding unchanged line
        const anchorIdx = insertPointBase - 1;
        hunks.push({
          start_line: anchorIdx + 1,
          end_line: anchorIdx + 1,
          expected_text: baseLines[anchorIdx],
          replacement_text: [baseLines[anchorIdx], ...inserted].join('\n'),
        });
      } else if (baseLines.length > 0) {
        // Insertion at very top of file: anchor onto line 1
        hunks.push({
          start_line: 1,
          end_line: 1,
          expected_text: baseLines[0],
          replacement_text: [...inserted, baseLines[0]].join('\n'),
        });
      } else {
        hunks.push({
          start_line: 1,
          end_line: 1,
          expected_text: '',
          replacement_text: inserted.join('\n'),
        });
      }
    }
  }

  return hunks;
}

/**
 * Compute minimal line hunks between `baseText` and `currentText`
 * (compatible with `ProposalEditHunkInputSchema`; delegates to `computeMinimalLineHunks`).
 */
export function computeSingleSpanHunk(
  baseText: string,
  currentText: string,
): ProposalEditHunkInput[] {
  return computeMinimalLineHunks(baseText, currentText);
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

  const safeProject = assertSafeEntityId(options.projectId, 'projectId');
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
  await fs.mkdir(sidecarDir, { recursive: true, mode: 0o700 });
  await fs.chmod(sidecarDir, 0o700).catch(() => undefined);
  await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });

  const manifest = await hub.getManifest({ ensureSnapshot: true });
  const baseRevisionId = extractManifestLatestRevisionId(manifest);
  const activeTextFiles = manifest.files.filter(
    (f) => !f.deleted_at && f.kind === 'text' && !isForbiddenProjectFilePath(f.path),
  );
  const activeBinaryFiles = manifest.files.filter(
    (f) => !f.deleted_at && f.kind === 'binary' && !isForbiddenProjectFilePath(f.path),
  );

  let rootTex = 'main.tex';
  for (const file of activeTextFiles) {
    if (manifest.project.root_tex_file_id && file.id === manifest.project.root_tex_file_id) {
      rootTex = file.path;
    }
  }

  const baseEtags: Record<string, string> = {};
  const syncedFiles = await mapWithConcurrency(
    activeTextFiles,
    WORKSPACE_SYNC_CONCURRENCY,
    async (file) => {
      const fetched = await hub.getFile(
        file.path,
        baseRevisionId ? { rev: baseRevisionId } : undefined,
      );
      const workPath = resolveSafeProjectPath(workspaceDir, file.path);
      const basePath = resolveSafeProjectPath(baseDir, file.path);
      await atomicWriteFile(workPath, fetched.content);
      await atomicWriteFile(basePath, fetched.content);
      if (fetched.etag) {
        baseEtags[file.path] = fetched.etag;
      }
      return file.path;
    },
  );
  if (Object.keys(baseEtags).length > 0) {
    await writeBaseEtagsMap(sidecarDir, baseEtags);
  }

  // Also fetch binary blobs into the working directory & record SHA-256 base map in `.colatex/.base-blobs.json`
  const baseBlobs: Record<string, string> = {};
  await mapWithConcurrency(activeBinaryFiles, WORKSPACE_SYNC_CONCURRENCY, async (binFile) => {
    if (!binFile.blob_sha256) return;
    try {
      const bytes = await hub.getBlob(binFile.blob_sha256);
      const workPath = resolveSafeProjectPath(workspaceDir, binFile.path);
      await atomicWriteFile(workPath, bytes);
      baseBlobs[binFile.path] = binFile.blob_sha256.toLowerCase();
    } catch {
      // Non-fatal if a figure blob is unavailable
    }
  });
  await writeBaseBlobsMap(sidecarDir, baseBlobs);

  // Fetch read-only sidecar data (best-effort so missing/optional Hub endpoints never break open)
  const [diagnostics, comments, discussions, proposals, trackChanges] = await Promise.all([
    hub.getLatestDiagnostics().catch((): CompileReport | null => null),
    hub.getComments().catch((): CommentThread[] => []),
    hub.getDiscussions().catch((): DiscussionThread[] => []),
    hub.listProposals().catch((): Proposal[] => []),
    hub.getTrackChanges().catch((): HubTrackChange[] => []),
  ]);
  const discussionMessages = await fetchMessagesForThreads(hub, discussions);

  const now = new Date().toISOString();
  const metadata: WorkspaceMetadata = {
    version: 1,
    hub_url: hub.hubUrl,
    project_id: hub.projectId,
    base_revision_id: baseRevisionId,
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
  const proposalsPath = path.join(sidecarDir, 'proposals.json');
  const diagnosticsPath = path.join(sidecarDir, 'diagnostics.json');
  const commentsPath = path.join(sidecarDir, 'comments.json');
  const trackChangesPath = path.join(sidecarDir, 'track-changes.json');
  const discussionsPath = path.join(sidecarDir, 'discussions.md');

  await Promise.all([
    writeReadOnlySidecar(statusPath, `${JSON.stringify(statusSidecar, null, 2)}\n`),
    writeReadOnlySidecar(
      proposalsPath,
      `${JSON.stringify(formatProposalsSidecar(proposals), null, 2)}\n`,
    ),
    writeReadOnlySidecar(diagnosticsPath, `${JSON.stringify(diagnostics, null, 2)}\n`),
    writeReadOnlySidecar(commentsPath, `${JSON.stringify(comments, null, 2)}\n`),
    writeReadOnlySidecar(trackChangesPath, `${JSON.stringify(trackChanges, null, 2)}\n`),
    writeReadOnlySidecar(
      discussionsPath,
      formatDiscussionsMarkdown(discussions, discussionMessages),
    ),
    ...(options.token
      ? [writePrivateFile(path.join(sidecarDir, WORKSPACE_TOKEN_FILE), `${options.token.trim()}\n`)]
      : []),
  ]);

  const sidecarFiles = [
    `${SIDECAR_DIR_NAME}/status.json`,
    `${SIDECAR_DIR_NAME}/proposals.json`,
    `${SIDECAR_DIR_NAME}/diagnostics.json`,
    `${SIDECAR_DIR_NAME}/comments.json`,
    `${SIDECAR_DIR_NAME}/track-changes.json`,
    `${SIDECAR_DIR_NAME}/discussions.md`,
  ];

  // Auto-generate harness instruction & MCP config files (`.colatex/HARNESS.md`, `CLAUDE.md`, `.mcp.json`)
  // Project `AGENTS.md` (if present on canonical `main`) is left untouched as a regular versioned file.
  const writeMcp = options.writeMcpConfig !== false;
  const cliCommand = resolveColatexCliCommand(options.cliCommand);
  const harnessRelPath = `${SIDECAR_DIR_NAME}/HARNESS.md`;
  const harnessFiles: string[] = [harnessRelPath, 'CLAUDE.md'];
  let hasProjectAgentsMd = false;
  try {
    await fs.access(path.join(workspaceDir, 'AGENTS.md'));
    hasProjectAgentsMd = true;
  } catch {
    hasProjectAgentsMd = false;
  }

  await Promise.all([
    atomicWriteFile(
      path.join(sidecarDir, 'HARNESS.md'),
      formatHarnessMarkdown({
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
        hasProjectAgentsMd,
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
 * Safely rebase workspace onto the latest canonical `main` and refresh `.colatex/` sidecars
 * (`status.json`, `proposals.json`, `diagnostics.json`, `comments.json`, `track-changes.json`,
 * `discussions.md`, `CONFLICTS.md`) without ever clobbering conflicting local edits.
 */
export async function syncWorkspace(
  options: SyncWorkspaceOptions,
): Promise<SyncWorkspaceResult> {
  const resolvedDir = path.resolve(options.dir);
  const sidecarDir = path.join(resolvedDir, SIDECAR_DIR_NAME);
  const baseDir = path.join(sidecarDir, BASE_SNAPSHOT_DIR_NAME);
  const lastProposedDir = path.join(sidecarDir, LAST_PROPOSED_DIR_NAME);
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

  const [
    manifest,
    diagnostics,
    comments,
    discussions,
    proposals,
    trackChanges,
    activeProposalFetched,
  ] = await Promise.all([
    hub.getManifest({ ensureSnapshot: true }).catch(() => null),
    hub.getLatestDiagnostics().catch((): CompileReport | null => null),
    hub.getComments().catch((): CommentThread[] => []),
    hub.getDiscussions().catch((): DiscussionThread[] => []),
    hub.listProposals().catch((): Proposal[] => []),
    hub.getTrackChanges().catch((): HubTrackChange[] => []),
    metadata.active_proposal_id
      ? hub.getProposal(metadata.active_proposal_id).catch(() => null)
      : Promise.resolve(null),
  ]);

  const activeProposal =
    activeProposalFetched ??
    (metadata.active_proposal_id
      ? proposals.find((p) => p.id === metadata.active_proposal_id) ?? null
      : null);

  let terminalProposalId: string | null = null;
  let mergedProposalDetail =
    activeProposal && activeProposal.status === 'merged' ? activeProposalFetched : null;

  if (metadata.active_proposal_id) {
    const isTerminal = activeProposal
      ? TERMINAL_PROPOSAL_STATUSES.has(activeProposal.status)
      : manifest !== null; // proposal missing on reachable Hub
    if (isTerminal) {
      terminalProposalId = metadata.active_proposal_id;
      if (activeProposal?.status === 'merged' && !mergedProposalDetail) {
        mergedProposalDetail = activeProposal;
      }
    }
  }

  const updatedFiles: string[] = [];
  const conflictedFiles: string[] = [];
  const failedFiles: string[] = [];
  const rebaseConflicts: RebaseConflictChunk[] = [];
  let rootTex = metadata.root_tex;
  const syncedTextPaths = new Set<string>(metadata.file_paths);

  const latestRevId = extractManifestLatestRevisionId(manifest);

  if (manifest) {
    const activeTextFiles = manifest.files.filter(
      (f) => !f.deleted_at && f.kind === 'text' && !isForbiddenProjectFilePath(f.path),
    );
    const activeBinaryFiles = manifest.files.filter(
      (f) => !f.deleted_at && f.kind === 'binary' && !isForbiddenProjectFilePath(f.path),
    );

    for (const file of activeTextFiles) {
      if (manifest.project.root_tex_file_id && file.id === manifest.project.root_tex_file_id) {
        rootTex = file.path;
      }
      syncedTextPaths.add(file.path);
    }

    const baseEtags = await readBaseEtagsMap(sidecarDir);
    let baseEtagsChanged = false;

    interface TextSyncOutcome {
      updated?: string;
      conflicted?: string;
      failed?: string;
      conflicts?: RebaseConflictChunk[];
      nextEtag?: string;
    }

    const textOutcomes = await mapWithConcurrency(
      activeTextFiles,
      WORKSPACE_SYNC_CONCURRENCY,
      async (file): Promise<TextSyncOutcome> => {
        const workPath = resolveSafeProjectPath(resolvedDir, file.path);
        const basePath = resolveSafeProjectPath(baseDir, file.path);
        const lastPropPath = resolveSafeProjectPath(lastProposedDir, file.path);

        let oldBaseText: string | null = null;
        try {
          oldBaseText = normalizeLineEndings(await fs.readFile(basePath, 'utf8'));
        } catch {
          oldBaseText = null;
        }

        const cachedEtag = oldBaseText !== null ? baseEtags[file.path] : undefined;
        let newMainText: string;
        let fetchedEtag: string | undefined;
        try {
          const fetched = await hub.getFile(file.path, {
            ...(latestRevId ? { rev: latestRevId } : {}),
            ...(cachedEtag ? { ifNoneMatch: cachedEtag } : {}),
          });
          fetchedEtag = fetched.etag;
          if (fetched.notModified && oldBaseText !== null) {
            newMainText = oldBaseText;
          } else {
            newMainText = normalizeLineEndings(fetched.content);
          }
        } catch {
          return { failed: file.path };
        }

        let localText: string | null = null;
        try {
          localText = normalizeLineEndings(await fs.readFile(workPath, 'utf8'));
        } catch {
          localText = null;
        }

        // If the active proposal was just merged, use its last-proposed content as effective base
        // so round-2 edits made on top of the merged proposal rebase cleanly onto the new main!
        let effectiveBaseText: string | null = oldBaseText;
        if (mergedProposalDetail) {
          let proposedText: string | null = null;
          try {
            proposedText = normalizeLineEndings(await fs.readFile(lastPropPath, 'utf8'));
          } catch {
            const entry = mergedProposalDetail.files?.[file.path];
            if (typeof entry === 'string') {
              proposedText = normalizeLineEndings(entry);
            } else if (entry && typeof entry === 'object') {
              const preferred = typeof entry.merged === 'string' ? entry.merged : entry.proposed;
              if (typeof preferred === 'string') {
                proposedText = normalizeLineEndings(preferred);
              }
            }
          }
          if (proposedText !== null) {
            effectiveBaseText = proposedText;
          }
        }

        // Case 1: Brand-new canonical file on main not present locally
        if (localText === null) {
          await atomicWriteFile(workPath, newMainText);
          await atomicWriteFile(basePath, newMainText);
          return { updated: file.path, nextEtag: fetchedEtag };
        }

        // Case 2: Fast-forward (no local edits relative to effectiveBase OR local already matches main)
        if (
          (effectiveBaseText !== null && localText === effectiveBaseText) ||
          localText === newMainText
        ) {
          if (oldBaseText !== newMainText) {
            await atomicWriteFile(basePath, newMainText);
          }
          if (localText !== newMainText) {
            await atomicWriteFile(workPath, newMainText);
            return { updated: file.path, nextEtag: fetchedEtag };
          }
          return { nextEtag: fetchedEtag };
        }

        // Case 3: Main unchanged relative to effectiveBase -> keep local edits intact, advance .base if needed
        if (effectiveBaseText !== null && newMainText === effectiveBaseText) {
          if (oldBaseText !== newMainText) {
            await atomicWriteFile(basePath, newMainText);
          }
          return { nextEtag: fetchedEtag };
        }

        // Case 4: Both local and main modified -> semantic 3-way merge via @colatex/latex-merge for
        // LaTeX/BibTeX files, falling back to line-level 3-way merge for other plain-text files.
        if (isLatexOrBibFile(file.path)) {
          const semanticMerge = threeWayTextMerge(
            effectiveBaseText ?? '',
            newMainText,
            localText,
            { filePath: file.path, mode: 'auto' },
          );
          const introducedSyntaxError =
            semanticMerge.clean &&
            !semanticMerge.syntaxCheck.valid &&
            checkLatexSyntax(newMainText).valid &&
            checkLatexSyntax(localText).valid;

          if (semanticMerge.clean && semanticMerge.conflicts.length === 0 && !introducedSyntaxError) {
            await atomicWriteFile(workPath, semanticMerge.mergedText);
            await atomicWriteFile(basePath, newMainText);
            return { updated: file.path, nextEtag: fetchedEtag };
          }
          // NEVER overwrite local working file on conflict; keep .base untouched for this file
          const fileConflicts: RebaseConflictChunk[] =
            semanticMerge.conflicts.length > 0
              ? semanticMerge.conflicts.map((c) => ({
                  filePath: c.file_path || file.path,
                  startLine: c.start_line,
                  endLine: c.end_line,
                  baseText: c.base_text,
                  mainText: c.ours_text,
                  localText: c.theirs_text,
                }))
              : [
                  {
                    filePath: file.path,
                    startLine: 1,
                    endLine: Math.max(1, newMainText.split('\n').length),
                    baseText: effectiveBaseText ?? '',
                    mainText: newMainText,
                    localText,
                  },
                ];
          return { conflicted: file.path, conflicts: fileConflicts };
        }

        const mergeResult = threeWayMergeLines(
          file.path,
          effectiveBaseText ?? '',
          newMainText,
          localText,
        );
        if (mergeResult.clean) {
          await atomicWriteFile(workPath, mergeResult.merged);
          await atomicWriteFile(basePath, newMainText);
          return { updated: file.path, nextEtag: fetchedEtag };
        }
        // NEVER overwrite local working file on conflict; keep .base untouched for this file
        return { conflicted: file.path, conflicts: mergeResult.conflicts };
      },
    );

    for (let i = 0; i < activeTextFiles.length; i++) {
      const file = activeTextFiles[i];
      const outcome = textOutcomes[i];
      if (outcome.failed) {
        failedFiles.push(outcome.failed);
        continue;
      }
      if (outcome.updated) updatedFiles.push(outcome.updated);
      if (outcome.conflicted) conflictedFiles.push(outcome.conflicted);
      if (outcome.conflicts && outcome.conflicts.length > 0) {
        rebaseConflicts.push(...outcome.conflicts);
      }
      if (outcome.nextEtag && baseEtags[file.path] !== outcome.nextEtag) {
        baseEtags[file.path] = outcome.nextEtag;
        baseEtagsChanged = true;
      }
    }
    if (baseEtagsChanged) {
      await writeBaseEtagsMap(sidecarDir, baseEtags);
    }

    // Sync newly added or updated canonical binary figures (when not locally modified)
    const baseBlobs = await readBaseBlobsMap(sidecarDir);
    let baseBlobsChanged = false;
    const binOutcomes = await mapWithConcurrency(
      activeBinaryFiles,
      WORKSPACE_SYNC_CONCURRENCY,
      async (binFile): Promise<{ updated?: string; nextBaseSha?: string }> => {
        if (!binFile.blob_sha256) return {};
        const remoteSha = binFile.blob_sha256.toLowerCase();
        const baseSha = baseBlobs[binFile.path]?.toLowerCase();
        const workPath = resolveSafeProjectPath(resolvedDir, binFile.path);

        let localSha: string | null = null;
        try {
          const localBytes = await fs.readFile(workPath);
          localSha = crypto.createHash('sha256').update(localBytes).digest('hex');
        } catch {
          localSha = null;
        }

        if (localSha === remoteSha) {
          return baseSha !== remoteSha ? { nextBaseSha: remoteSha } : {};
        }

        // Only pull remote binary if missing locally or unmodified relative to baseSha
        if (localSha === null || (baseSha && localSha === baseSha)) {
          try {
            const bytes = await hub.getBlob(remoteSha);
            await atomicWriteFile(workPath, bytes);
            return { updated: binFile.path, nextBaseSha: remoteSha };
          } catch {
            // non-fatal
          }
        }
        return {};
      },
    );
    for (let i = 0; i < activeBinaryFiles.length; i++) {
      const binFile = activeBinaryFiles[i];
      const outcome = binOutcomes[i];
      if (outcome.nextBaseSha) {
        baseBlobs[binFile.path] = outcome.nextBaseSha;
        baseBlobsChanged = true;
      }
      if (outcome.updated) {
        updatedFiles.push(outcome.updated);
      }
    }
    if (baseBlobsChanged) {
      await writeBaseBlobsMap(sidecarDir, baseBlobs);
    }
  }

  const syncClean = conflictedFiles.length === 0 && failedFiles.length === 0;
  const clearedTerminalProposalId = syncClean ? terminalProposalId : null;
  const nextActiveProposalId: string | null = clearedTerminalProposalId
    ? null
    : metadata.active_proposal_id;

  if (clearedTerminalProposalId) {
    await fs.rm(lastProposedDir, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(path.join(sidecarDir, LAST_PROPOSED_BLOBS_FILE), { force: true }).catch(() => undefined);
  }

  const now = new Date().toISOString();
  const nextBaseRevisionId =
    syncClean && latestRevId ? latestRevId : metadata.base_revision_id;
  const rebased =
    syncClean &&
    (clearedTerminalProposalId !== null ||
      nextBaseRevisionId !== metadata.base_revision_id ||
      updatedFiles.length > 0);

  const statusPath = path.join(sidecarDir, 'status.json');
  let prevStatus: Partial<WorkspaceStatusSidecar> = {};
  try {
    prevStatus = JSON.parse(await fs.readFile(statusPath, 'utf8')) as Partial<WorkspaceStatusSidecar>;
  } catch {
    // ignore
  }

  const projectName = manifest?.project.name ?? prevStatus.project_name ?? projectId;
  const nextStatus: WorkspaceStatusSidecar = {
    project_id: projectId,
    project_name: projectName,
    hub_url: hubUrl,
    base_revision_id: nextBaseRevisionId,
    active_proposal_id: nextActiveProposalId,
    proposal_status: nextActiveProposalId ? (activeProposal?.status ?? prevStatus.proposal_status ?? null) : null,
    mergeability: nextActiveProposalId ? (activeProposal?.mergeability ?? prevStatus.mergeability ?? null) : null,
    tracked_files: syncedTextPaths.size,
    synced_at: now,
    note:
      prevStatus.note ??
      'Isolated CoLaTeX workspace. Edit .tex/.bib files freely; run `colatex propose` to publish an isolated Proposal without touching main.',
  };

  const discussionMessages = await fetchMessagesForThreads(hub, discussions);

  await Promise.all([
    writeReadOnlySidecar(statusPath, `${JSON.stringify(nextStatus, null, 2)}\n`),
    writeReadOnlySidecar(
      path.join(sidecarDir, 'proposals.json'),
      `${JSON.stringify(formatProposalsSidecar(proposals), null, 2)}\n`,
    ),
    writeReadOnlySidecar(
      path.join(sidecarDir, 'diagnostics.json'),
      `${JSON.stringify(diagnostics, null, 2)}\n`,
    ),
    writeReadOnlySidecar(
      path.join(sidecarDir, 'comments.json'),
      `${JSON.stringify(comments, null, 2)}\n`,
    ),
    writeReadOnlySidecar(
      path.join(sidecarDir, 'track-changes.json'),
      `${JSON.stringify(trackChanges, null, 2)}\n`,
    ),
    writeReadOnlySidecar(
      path.join(sidecarDir, 'discussions.md'),
      formatDiscussionsMarkdown(discussions, discussionMessages),
    ),
  ]);

  const updatedSidecars = [
    `${SIDECAR_DIR_NAME}/status.json`,
    `${SIDECAR_DIR_NAME}/proposals.json`,
    `${SIDECAR_DIR_NAME}/diagnostics.json`,
    `${SIDECAR_DIR_NAME}/comments.json`,
    `${SIDECAR_DIR_NAME}/track-changes.json`,
    `${SIDECAR_DIR_NAME}/discussions.md`,
  ];

  const conflictsPath = path.join(sidecarDir, 'CONFLICTS.md');
  let hasConflicts = false;
  if (rebaseConflicts.length > 0) {
    hasConflicts = true;
    await writeReadOnlySidecar(conflictsPath, formatRebaseConflictsMarkdown(rebaseConflicts));
    updatedSidecars.push(`${SIDECAR_DIR_NAME}/CONFLICTS.md`);
  } else if (nextActiveProposalId && activeProposal && activeProposal.mergeability === 'conflicted') {
    hasConflicts = true;
    await writeReadOnlySidecar(conflictsPath, formatConflictsMarkdown(activeProposal));
    updatedSidecars.push(`${SIDECAR_DIR_NAME}/CONFLICTS.md`);
  } else if (syncClean && (manifest || activeProposal || clearedTerminalProposalId)) {
    try {
      await fs.chmod(conflictsPath, 0o644);
    } catch {
      // ignore
    }
    await fs.rm(conflictsPath, { force: true });
  }

  const updatedMeta: WorkspaceMetadata = {
    ...metadata,
    base_revision_id: nextBaseRevisionId,
    active_proposal_id: nextActiveProposalId,
    root_tex: rootTex,
    file_paths: Array.from(syncedTextPaths).sort(),
    last_synced_at: now,
  };
  await atomicWriteFile(
    path.join(sidecarDir, WORKSPACE_META_FILE),
    `${JSON.stringify(updatedMeta, null, 2)}\n`,
  );

  // Refresh `.colatex/HARNESS.md` & `CLAUDE.md` with latest base_revision_id when manifest is available
  if (manifest) {
    let hasMcpConfig = false;
    try {
      await fs.access(path.join(resolvedDir, '.mcp.json'));
      hasMcpConfig = true;
    } catch {
      hasMcpConfig = false;
    }
    let hasProjectAgentsMd = false;
    try {
      await fs.access(path.join(resolvedDir, 'AGENTS.md'));
      hasProjectAgentsMd = true;
    } catch {
      hasProjectAgentsMd = false;
    }
    const cliCommand = resolveColatexCliCommand();
    await Promise.all([
      atomicWriteFile(
        path.join(sidecarDir, 'HARNESS.md'),
        formatHarnessMarkdown({
          projectName,
          projectId,
          hubUrl,
          rootTex,
          baseRevisionId: nextBaseRevisionId,
          cliCommand,
          hasMcpConfig,
        }),
      ),
      atomicWriteFile(
        path.join(resolvedDir, 'CLAUDE.md'),
        formatClaudeMarkdown({
          projectName,
          cliCommand,
          hasMcpConfig,
          hasProjectAgentsMd,
        }),
      ),
    ]);
  }

  return {
    dir: resolvedDir,
    projectId,
    syncedAt: now,
    rebased,
    clearedTerminalProposalId,
    updatedFiles,
    conflictedFiles,
    failedFiles,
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

    const normBase = normalizeLineEndings(baseContent);
    const normCurrent = normalizeLineEndings(currentContent);

    if (!isNew && normCurrent === normBase) {
      continue;
    }

    const hunks = isNew ? undefined : computeMinimalLineHunks(normBase, normCurrent);
    // Hub API enforces mutual exclusion between `new_content` and `hunks` on each file edit.
    // Workspace proposals always anchor full-file `new_content` against `base_revision_id`.
    const edit: ProposalFileEditInput = {
      path: relPath,
      new_content: normCurrent,
    };

    changedFiles.push({
      path: relPath,
      status: isNew ? 'added' : 'modified',
      baseContent,
      currentContent,
      ...(hunks && hunks.length > 0 ? { hunks } : {}),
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
  const lastProposedDir = path.join(sidecarDir, LAST_PROPOSED_DIR_NAME);
  let metadata = await readWorkspaceMetadata(resolvedDir);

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

  // 0. If an active proposal exists (and neither --new nor explicit --proposal-id was passed),
  //    check whether it reached a terminal state (merged/rejected/superseded/withdrawn).
  //    If so, auto-rebase onto the newly merged main and create a fresh Proposal cleanly!
  let targetProposalId: string | null = options.forceNew
    ? null
    : (options.proposalId ?? metadata.active_proposal_id);
  let rebasedFromTerminalProposalId: string | null = null;

  const autoRebaseFromTerminal = async (terminalId: string): Promise<void> => {
    const syncRes = await syncWorkspace({
      dir: resolvedDir,
      hubUrl,
      projectId,
      token,
      fetchImpl: options.fetchImpl,
    });
    if (syncRes.conflictedFiles.length > 0) {
      throw new Error(
        `Cannot auto-rebase onto latest main after proposal ${terminalId}: conflicts in ${syncRes.conflictedFiles.join(', ')}. See .colatex/CONFLICTS.md to reconcile your local copy.`,
      );
    }
    if (syncRes.failedFiles.length > 0) {
      throw new Error(
        `Cannot auto-rebase onto latest main after proposal ${terminalId}: failed to fetch ${syncRes.failedFiles.join(', ')}. Re-run \`colatex workspace sync\` once the Hub is reachable.`,
      );
    }
    metadata = await readWorkspaceMetadata(resolvedDir);
    rebasedFromTerminalProposalId = syncRes.clearedTerminalProposalId ?? terminalId;
    targetProposalId = null;
  };

  if (!options.forceNew && !options.proposalId && targetProposalId) {
    const existing = await hub.getProposal(targetProposalId).catch(() => null);
    if (existing && TERMINAL_PROPOSAL_STATUSES.has(existing.status)) {
      await autoRebaseFromTerminal(targetProposalId);
    }
  }

  // 1. Detect new/modified binary figure assets and upload blobs ONLY (never registering onto canonical `main`!)
  const collectProposedAssets = async (): Promise<{
    assets: ProposalAsset[];
    uploadedPaths: string[];
    proposedBlobsMap: Record<string, string>;
  }> => {
    const baseBlobs = await readBaseBlobsMap(sidecarDir);
    const prevProposedBlobs = await readLastProposedBlobsMap(sidecarDir);
    const assetPaths = await listWorkspaceBinaryAssets(resolvedDir, metadata.root_tex);
    const assets: ProposalAsset[] = [];
    const uploadedPaths: string[] = [];
    const proposedBlobsMap: Record<string, string> = {};

    for (const relPath of assetPaths) {
      const absPath = resolveSafeProjectPath(resolvedDir, relPath);
      const bytes = await fs.readFile(absPath);
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      if (baseBlobs[relPath]?.toLowerCase() === sha256) {
        continue;
      }
      const mimeType = inferAssetMimeType(relPath);
      let finalSha = sha256;
      let finalMime = mimeType;
      let finalSize = bytes.byteLength;

      // Upload to content-addressed blob storage (never mutating canonical document_files)
      if (prevProposedBlobs[relPath]?.toLowerCase() !== sha256) {
        const uploaded = await hub.uploadBlob(bytes, mimeType);
        finalSha = uploaded.sha256;
        finalMime = uploaded.mime_type;
        finalSize = uploaded.size_bytes;
      }

      assets.push({
        path: relPath,
        blob_sha256: finalSha,
        mime_type: finalMime,
        size_bytes: finalSize,
        action: 'upsert',
      });
      uploadedPaths.push(relPath);
      proposedBlobsMap[relPath] = finalSha.toLowerCase();
    }

    return { assets, uploadedPaths, proposedBlobsMap };
  };

  let assetBatch = await collectProposedAssets();

  // 2. Diff editable text files against `.colatex/.base/`
  let diff = await diffWorkspace(resolvedDir);
  if (diff.edits.length === 0 && assetBatch.assets.length === 0) {
    return {
      skipped: true,
      changedFiles: [],
      uploadedAssets: [],
      ...(rebasedFromTerminalProposalId ? { rebasedFromTerminalProposalId } : {}),
    };
  }

  const createFreshProposal = async (): Promise<Proposal> => {
    const title = (options.title ?? '').trim();
    const rationale = (options.rationale ?? '').trim();
    if (!title) {
      throw new Error('Proposal --title is required when creating a new proposal.');
    }
    if (!rationale) {
      throw new Error('Proposal --rationale is mandatory when creating a new proposal.');
    }

    return hub.createProposal({
      title,
      rationale,
      description_md: '',
      ...(metadata.base_revision_id ? { base_revision_id: metadata.base_revision_id } : {}),
      conflict_policy: 'stage_with_conflicts',
      supersedes_proposal_ids: [],
      edits: diff.edits,
      ...(assetBatch.assets.length > 0 ? { assets: assetBatch.assets } : {}),
      idempotency_key: crypto.randomUUID(),
    });
  };

  let proposal: Proposal;
  let action: 'created' | 'updated';

  if (targetProposalId) {
    try {
      proposal = await hub.updateProposal(targetProposalId, {
        ...(options.title ? { title: options.title } : {}),
        ...(options.rationale ? { rationale_append: options.rationale } : {}),
        ...(metadata.base_revision_id ? { base_revision_id: metadata.base_revision_id } : {}),
        conflict_policy: 'stage_with_conflicts',
        ...(diff.edits.length > 0 ? { edits: diff.edits } : {}),
        ...(assetBatch.assets.length > 0 ? { assets: assetBatch.assets } : {}),
        idempotency_key: crypto.randomUUID(),
      });
      action = 'updated';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isNotEditable =
        !options.proposalId &&
        (/\b409\b/.test(msg) || /proposal_not_editable/i.test(msg) || /cannot update/i.test(msg));
      if (!isNotEditable) {
        throw err;
      }
      // Proposal became terminal concurrently -> auto-rebase & create fresh proposal cleanly
      await autoRebaseFromTerminal(targetProposalId);
      assetBatch = await collectProposedAssets();
      diff = await diffWorkspace(resolvedDir);
      if (diff.edits.length === 0 && assetBatch.assets.length === 0) {
        return {
          skipped: true,
          changedFiles: [],
          uploadedAssets: [],
          rebasedFromTerminalProposalId,
        };
      }
      proposal = await createFreshProposal();
      action = 'created';
    }
  } else {
    proposal = await createFreshProposal();
    action = 'created';
  }

  // Snapshot proposed text files & proposed blob hashes (keep `.base-blobs.json` strictly on canonical `main`!)
  await fs.rm(lastProposedDir, { recursive: true, force: true }).catch(() => undefined);
  for (const changed of diff.changedFiles) {
    const snapPath = resolveSafeProjectPath(lastProposedDir, changed.path);
    await atomicWriteFile(snapPath, normalizeLineEndings(changed.currentContent));
  }
  await writeLastProposedBlobsMap(sidecarDir, assetBatch.proposedBlobsMap);
  const uploadedAssets = assetBatch.uploadedPaths;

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

  // Optional compile verification via running local CoLaTeX Companion Daemon
  let compileCheck: CheckProposalWithDaemonResult | undefined;
  if (options.verifyWithDaemon) {
    compileCheck = await checkProposalWithDaemon({
      dir: resolvedDir,
      proposalId: proposal.id,
      daemonUrl: options.daemonUrl,
      pairingToken: options.daemonPairingToken,
      fetchImpl: options.fetchImpl,
    });
  }

  return {
    skipped: false,
    changedFiles: diff.changedFiles.map((f) => f.path),
    uploadedAssets,
    proposal,
    action,
    ...(rebasedFromTerminalProposalId ? { rebasedFromTerminalProposalId } : {}),
    ...(compileCheck ? { compileCheck } : {}),
  };
}

/**
 * Compile-verify an isolated Proposal through the running local CoLaTeX Companion Daemon
 * (`POST <daemonUrl>/builds/proposal/<proposalId>`), which compiles in isolation and
 * publishes the resulting `CompileReport` to the Hub (updating the UI Compile badge).
 */
export async function checkProposalWithDaemon(
  options: CheckProposalWithDaemonOptions,
): Promise<CheckProposalWithDaemonResult> {
  const resolvedDir = path.resolve(options.dir);
  const metadata = await readWorkspaceMetadata(resolvedDir);
  const proposalId = options.proposalId ?? metadata.active_proposal_id;
  if (!proposalId) {
    throw new Error(
      'No active proposal ID found in workspace. Run `colatex propose` first or pass --proposal-id <id>.',
    );
  }

  const daemonUrl = (
    options.daemonUrl ??
    process.env.COLATEX_DAEMON_URL ??
    DEFAULT_DAEMON_URL
  ).replace(/\/+$/, '');
  const pairingToken = options.pairingToken ?? process.env.COLATEX_DAEMON_PAIRING;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (pairingToken) {
    headers['X-Colatex-Pairing'] = pairingToken;
  }

  try {
    const res = await fetchImpl(
      `${daemonUrl}/builds/proposal/${encodeURIComponent(proposalId)}`,
      {
        method: 'POST',
        headers,
        body: '{}',
      },
    );

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      return {
        reachable: true,
        proposalId,
        daemonUrl,
        error: `Daemon HTTP ${res.status}: ${errText || res.statusText}`,
      };
    }

    const report = (await res.json()) as CompileReport;
    return {
      reachable: true,
      proposalId,
      daemonUrl,
      report,
    };
  } catch (err) {
    return {
      reachable: false,
      proposalId,
      daemonUrl,
      error: err instanceof Error ? err.message : String(err),
    };
  }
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
