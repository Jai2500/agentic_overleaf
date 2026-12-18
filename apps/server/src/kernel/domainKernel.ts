import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  checkLatexSyntax,
  parseLatexOutline,
  threeWayBibMerge,
  threeWayTextMerge,
  type LatexSection,
} from '@colatex/latex-merge';
import {
  CANONICAL_MAIN_REF,
  COMPILE_ERROR_STORM_DELAY_MS,
  DEFAULT_PROPOSAL_VISIBILITY,
  ProjectPolicySchema,
  capabilityAtLeast,
  createPrefixedId,
  fileDocKey,
  proposalGitRef,
  type AcquireSoftLeaseRequest,
  type AnchoredComment,
  type ClashGroup,
  type CommentThread,
  type CompileReport,
  type ConflictHunk,
  type CreateCommentRequest,
  type CreateDiscussionRequest,
  type CreateFileRequest,
  type CreateProjectRequest,
  type CreateProposalRequest,
  type CreateRevisionRequest,
  type DiscussionMessage,
  type DiscussionStage,
  type DiscussionThread,
  type DocumentFile,
  type EndorseMessageRequest,
  type HumanProjectRole,
  type LinkCommentRequest,
  type MarkDiscussionReadResponse,
  type MergeWarning,
  type PostDiscussionMessageRequest,
  type Principal,
  type ProjectInviteRole,
  type ProjectManifestResponse,
  type ProjectMemberInfo,
  type PromoteCommentRequest,
  type Proposal,
  type ProposalAsset,
  type ProposalFileEditInput,
  type ProposalHunk,
  type ProposalRevisionBinaryChange,
  type ProposalRevisionCompareMode,
  type ProposalRevisionDiffResponse,
  type ProposalRevisionListResponse,
  type ProposalRevisionTextFileDiff,
  type ProposalVisibility,
  type PublishCompileReportRequest,
  type RegisterAgentRequest,
  type RegisterAgentResponse,
  type RejectProposalRequest,
  type RenameFileRequest,
  type Revision,
  type RoleInviteCodes,
  type SoftLease,
  type TrackChangeOverlap,
  type UpdateAgentRequest,
  type UpdateCommentStatusRequest,
  type UpdateDiscussionStageRequest,
  type UpdateProjectPolicyRequest,
  type UpdateProposalRequest,
  type UpdateProposalVisibilityRequest,
} from '@colatex/shared';
import type { BlobStore } from '../adapters/blobs.js';
import type { RealtimeEventBus } from '../adapters/eventBus.js';
import { isBinaryCommitPath, type BareGitStore, type GitTreeBlobEntry } from '../adapters/git.js';
import {
  buildZipBuffer,
  classifyImportedFile,
  detectRootTexPath,
  extractZipEntries,
} from '../adapters/zip.js';
import type {
  DiscussionMessageInternal,
  DiscussionThreadInternal,
  PrincipalWithAvatar,
  ProjectRowExtra,
  ProposalInternal,
  SqliteStore,
} from '../adapters/sqlite.js';
import type { CrdtManager, TrackChangeSummary } from '../crdt/hocuspocus.js';
import { AppError } from '../errors.js';
import {
  normalizeInviteCode,
  sanitizeAvatarUrl,
  type AuthContext,
  type AuthService,
  type RegisterAgentInput,
} from '../middleware/auth.js';

export type UpdateAgentInput = UpdateAgentRequest & {
  display_name?: string;
  avatar_color?: string;
  avatar_url?: string | null;
  harness_hint?: string | null;
  model_hint?: string | null;
};
import {
  MiddlewarePipeline,
  normalizeContentHash,
} from '../middleware/guardrails.js';
import {
  MergeEngine,
  autoCloseProposalDiscussions,
  computeSimpleFileHunks,
  computeVerificationBadges,
  type MergeProposalInput,
  type MergeProposalResult,
} from '../vcs/merge.js';
import { getProjectTemplate } from './templates.js';

export interface ProposalDetailFileEntry {
  base: string;
  proposed: string;
  current: string;
  merged: string;
  merged_hash: string;
  has_drift: boolean;
  no_op_merge: boolean;
}

export type ProposalListItem = Proposal & {
  blocking_warning_count?: number;
  merge_warning_count?: number;
};

export interface ProposalDetailResponse extends Proposal {
  conflicts: ConflictHunk[];
  files: Record<string, ProposalDetailFileEntry>;
  live_head_oid: string | null;
  live_head_vector: Record<string, string>;
  merge_warnings: MergeWarning[];
  track_change_overlaps: TrackChangeOverlap[];
}

export interface RevisionDiffFileEntry {
  path: string;
  old_content: string;
  new_content: string;
  additions: number;
  deletions: number;
}

export interface RevisionDiffResponse {
  from_revision_id: string;
  to_revision_id: string;
  unified_diff: string;
  files: RevisionDiffFileEntry[];
}

export interface ProvenanceReport {
  project_id: string;
  project_name: string;
  generated_at: string;
  summary: {
    total_revisions: number;
    agent_assisted_merges: number;
    human_approvers: string[];
    agents_involved: Array<{
      id: string;
      handle: string;
      display_name: string;
      owner_user_id: string | null;
      harness_hint?: string | null;
      model_hint?: string | null;
      merged_proposals: number;
    }>;
  };
  entries: Array<{
    revision_id: string;
    git_commit_oid: string;
    created_at: string;
    proposal_id: string | null;
    proposal_title: string | null;
    proposed_by: string | null;
    approved_by: string | null;
    agent_owner: string | null;
    harness_hint: string | null;
    files_touched: string[];
  }>;
  disclosure_markdown: string;
  disclosure_latex: string;
}

export interface ProjectZipImportSummary {
  imported_files_count: number;
  text_files_count: number;
  binary_files_count: number;
  root_tex_path: string | null;
  skipped_count: number;
}

export interface CompareProposalsResult {
  common_base_rev: string | null;
  head_rev: string | null;
  pairwise_overlaps: Array<{
    a: string;
    b: string;
    path: string;
    overlap_lines: [number, number];
    clash_type: 'disjoint' | 'adjacent' | 'overlapping';
  }>;
  side_by_side_hunks: Array<{
    file_path: string;
    proposals: Array<{
      proposal_id: string;
      title: string;
      author_principal_id: string;
      hunks: ProposalHunk[];
    }>;
  }>;
  clash_groups: ClashGroup[];
}

const ASCII_CONTROL_RE = /[\x00-\x1f\x7f]/;
const BLOCKED_RESERVED_DIR_SEGMENTS = new Set([
  '.git',
  '.colatex',
  '.claude',
  '.cursor',
  '.codex',
  '.vscode',
]);
const BLOCKED_TEX_CONFIG_BASENAMES = new Set([
  '.latexmkrc',
  'latexmkrc',
  'texmf.cnf',
  '.colatex-manifest.json',
  '.colatex-materialized.json',
  '_colatex_draft_entry.tex',
  '.mcp.json',
  'claude.md',
  '.envrc',
  '.aider.conf.yml',
]);
const ALLOWED_AGENT_BINARY_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.eps',
  '.pdf',
]);
const BLOCKED_BINARY_TEX_CONFIG_EXTS = new Set([
  '.tex',
  '.sty',
  '.cls',
  '.bib',
  '.bst',
  '.def',
  '.cfg',
  '.clo',
  '.fd',
  '.ltx',
  '.txt',
  '.md',
]);
const MAX_COMPILE_REPORT_DIAGNOSTICS = 500;

export function normalizeRelativePath(raw: string): string {
  if (ASCII_CONTROL_RE.test(raw)) {
    throw new AppError(400, 'invalid_file_path', `Invalid relative file path: ${raw}`);
  }
  const cleaned = raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  const segments = cleaned.split('/');
  const baseLower = (segments[segments.length - 1] ?? '').toLowerCase();
  if (
    !cleaned ||
    /^[a-zA-Z]:/.test(cleaned) ||
    segments.some(
      (seg) =>
        seg === '' ||
        seg === '.' ||
        seg === '..' ||
        seg.startsWith('-') ||
        /[. ]$/.test(seg) ||
        BLOCKED_RESERVED_DIR_SEGMENTS.has(seg.toLowerCase()),
    )
  ) {
    throw new AppError(400, 'invalid_file_path', `Invalid relative file path: ${raw}`);
  }
  if (BLOCKED_TEX_CONFIG_BASENAMES.has(baseLower)) {
    throw new AppError(
      400,
      'invalid_file_path',
      `Blocked configuration filename '${segments[segments.length - 1]}' is not permitted`,
    );
  }
  return cleaned;
}

const REFERENCED_DISCUSSION_ID_RE = /(?<![a-zA-Z0-9_])(dsc_[a-zA-Z0-9-]{8,64})(?![a-zA-Z0-9_])/g;

/**
 * Extracts unique GitHub-style `dsc_...` discussion thread references from proposal rationale or
 * description text, preserving order of appearance and stripping trailing punctuation/hyphens.
 */
export function extractReferencedDiscussionIds(text: string): string[] {
  if (!text || typeof text !== 'string') return [];
  const seen = new Set<string>();
  const results: string[] = [];
  REFERENCED_DISCUSSION_ID_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = REFERENCED_DISCUSSION_ID_RE.exec(text)) !== null) {
    const cleaned = match[1].replace(/-+$/, '');
    if (cleaned.length < 12 || cleaned.length > 68) continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      results.push(cleaned);
    }
  }
  return results;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function applyFileEditSpec(baseContent: string, edit: ProposalFileEditInput): string {
  const hasNewContent = edit.new_content !== undefined;
  const hasHunks = Boolean(edit.hunks && edit.hunks.length > 0);
  if (hasNewContent && hasHunks) {
    throw new AppError(
      400,
      'invalid_proposal_edit',
      `Edit for '${edit.path}' cannot specify both 'new_content' and 'hunks' on the same file`,
    );
  }
  if (hasNewContent) {
    return edit.new_content!.replace(/\r\n/g, '\n');
  }
  if (!edit.hunks || edit.hunks.length === 0) {
    throw new AppError(
      400,
      'invalid_proposal_edit',
      `Edit for '${edit.path}' must supply either 'new_content' or non-empty 'hunks'`,
    );
  }

  // Apply hunks in descending line order so earlier insertions/deletions never shift later start_lines
  const sortedHunks = [...edit.hunks].sort(
    (a, b) => b.start_line - a.start_line || b.end_line - a.end_line,
  );
  let text = baseContent.replace(/\r\n/g, '\n');

  for (const hunk of sortedHunks) {
    const expectedText = hunk.expected_text.replace(/\r\n/g, '\n');
    const replacementText = hunk.replacement_text.replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    const startIdx = Math.max(0, Math.min(lines.length, hunk.start_line - 1));
    const endIdx = Math.max(startIdx, Math.min(lines.length, hunk.end_line));
    const slice = lines.slice(startIdx, endIdx).join('\n');

    if (expectedText.length > 0) {
      if (slice === expectedText) {
        const replacementLines = replacementText === '' ? [] : replacementText.split('\n');
        lines.splice(startIdx, endIdx - startIdx, ...replacementLines);
        text = lines.join('\n');
        continue;
      }
      // Fallback: if expected_text appears uniquely in the file, replace that exact span
      const firstPos = text.indexOf(expectedText);
      if (firstPos !== -1 && text.indexOf(expectedText, firstPos + 1) === -1) {
        text =
          text.slice(0, firstPos) +
          replacementText +
          text.slice(firstPos + expectedText.length);
        continue;
      }
      throw new AppError(
        409,
        'expected_text_mismatch',
        `Hunk expected_text did not match lines ${hunk.start_line}-${hunk.end_line} of ${edit.path}`,
        { path: edit.path, start_line: hunk.start_line, end_line: hunk.end_line },
      );
    }

    // Pure insertion or blank-line replacement when expected_text is empty
    const replacementLines = replacementText === '' ? [] : replacementText.split('\n');
    if (startIdx < lines.length && lines[startIdx] === '' && endIdx - startIdx === 1) {
      lines.splice(startIdx, 1, ...replacementLines);
    } else {
      lines.splice(startIdx, 0, ...replacementLines);
    }
    text = lines.join('\n');
  }

  return text;
}

function lineOffsetsFromText(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) offsets.push(i + 1);
  }
  return offsets;
}

function computeQuoteBoundsInText(
  text: string,
  quote: string,
  startLine?: number,
  endLine?: number,
): { startIdx: number; endIdx: number; prefix: string; suffix: string } {
  let startIdx = -1;
  let endIdx = -1;

  if (quote.length > 0) {
    const offsets = lineOffsetsFromText(text);
    const approxOffset =
      startLine && startLine >= 1 && startLine <= offsets.length ? offsets[startLine - 1] : 0;
    const nearPos = text.indexOf(quote, Math.max(0, approxOffset - 64));
    const foundPos = nearPos !== -1 ? nearPos : text.indexOf(quote);
    if (foundPos !== -1) {
      startIdx = foundPos;
      endIdx = foundPos + quote.length;
    }
  }

  if (startIdx === -1) {
    const offsets = lineOffsetsFromText(text);
    const sLine = Math.max(1, Math.min(offsets.length, startLine ?? 1));
    const eLine = Math.max(sLine, Math.min(offsets.length, endLine ?? sLine));
    startIdx = offsets[sLine - 1] ?? 0;
    endIdx = eLine < offsets.length ? offsets[eLine] - 1 : text.length;
  }

  const prefix = text.slice(Math.max(0, startIdx - 32), startIdx);
  const suffix = text.slice(endIdx, Math.min(text.length, endIdx + 32));
  return { startIdx, endIdx, prefix, suffix };
}

function generateInviteCode(): string {
  return `inv_${randomBytes(16).toString('base64url')}`;
}

export class DomainKernel {
  readonly sqlite: SqliteStore;
  readonly blobs: BlobStore;
  readonly git: BareGitStore;
  readonly crdt: CrdtManager;
  readonly eventBus: RealtimeEventBus;
  readonly auth: AuthService;
  readonly middleware: MiddlewarePipeline;
  readonly mergeEngine: MergeEngine;
  readonly diagnosticStormDelayMs: number;
  private onProposalClosed?: (projectId: string, proposalId: string) => Promise<void> | void;
  private onPrincipalRevoked?: (principalId: string, projectId?: string) => void;
  private readonly outlineCacheBySha256 = new Map<string, LatexSection[]>();
  private static readonly MAX_OUTLINE_CACHE_ENTRIES = 256;

  constructor(deps: {
    sqlite: SqliteStore;
    blobs: BlobStore;
    git: BareGitStore;
    crdt: CrdtManager;
    eventBus: RealtimeEventBus;
    auth: AuthService;
    middleware: MiddlewarePipeline;
    mergeEngine: MergeEngine;
    diagnosticStormDelayMs?: number;
  }) {
    this.sqlite = deps.sqlite;
    this.blobs = deps.blobs;
    this.git = deps.git;
    this.crdt = deps.crdt;
    this.eventBus = deps.eventBus;
    this.auth = deps.auth;
    this.middleware = deps.middleware;
    this.mergeEngine = deps.mergeEngine;
    this.diagnosticStormDelayMs = deps.diagnosticStormDelayMs ?? COMPILE_ERROR_STORM_DELAY_MS;
  }

  setProposalCleanupHandler(
    handler: (projectId: string, proposalId: string) => Promise<void> | void,
  ): void {
    this.onProposalClosed = handler;
    this.mergeEngine.setProposalCleanupHandler(handler);
  }

  setPrincipalRevokedHandler(handler: (principalId: string, projectId?: string) => void): void {
    this.onPrincipalRevoked = handler;
  }

  private triggerProposalCleanup(projectId: string, proposalId: string): void {
    this.mergeEngine.evictEvaluationSummary(proposalId);
    if (!this.onProposalClosed) return;
    void Promise.resolve(this.onProposalClosed(projectId, proposalId)).catch(() => {});
  }

  // =========================================================================
  // Projects & Files
  // =========================================================================

  listProjects(ctx: AuthContext): ProjectRowExtra[] {
    if (ctx.principal.kind === 'agent') {
      const scopedId = ctx.tokenProjectId ?? ctx.principal.scope?.project_id;
      if (!scopedId) return [];
      const p = this.sqlite.getProjectById(scopedId);
      if (!p) return [];
      return [{ ...p, invite_code: '' }];
    }
    return this.sqlite.listProjectsForPrincipal(ctx.principal.id).map((p) => {
      const member = this.sqlite.getProjectMember(p.id, ctx.principal.id);
      if (member?.role === 'owner') {
        const invites = this.sqlite.getOrCreateProjectInviteLinks(p.id);
        return { ...p, invite_code: invites.editor };
      }
      return { ...p, invite_code: '' };
    });
  }

  /**
   * Read canonical `main` branch `AGENTS.md` instructions for `projectId` (never unmerged proposals).
   */
  async getProjectInstructions(
    ctx: AuthContext,
    projectId: string,
  ): Promise<{
    project_id: string;
    exists: boolean;
    path: 'AGENTS.md';
    rev_id: string | null;
    etag: string | null;
    content: string | null;
    content_trust: 'project_canonical_instructions';
    hint?: string;
  }> {
    const { project } = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'project.read_instructions',
    });

    const docFile = this.sqlite.getActiveDocumentFileByPath(projectId, 'AGENTS.md');
    if (!docFile || docFile.deleted_at || docFile.kind !== 'text') {
      return {
        project_id: projectId,
        exists: false,
        path: 'AGENTS.md',
        rev_id: project.head_revision_id ?? null,
        etag: null,
        content: null,
        content_trust: 'project_canonical_instructions',
        hint: 'No AGENTS.md exists on canonical main yet. Follow standard academic LaTeX conventions or propose creating AGENTS.md via create_proposal.',
      };
    }

    const canonical = await this.readFileContent(ctx, projectId, 'AGENTS.md', {});
    return {
      project_id: projectId,
      exists: true,
      path: 'AGENTS.md',
      rev_id: canonical.rev_id,
      etag: canonical.etag,
      content: canonical.content,
      content_trust: 'project_canonical_instructions',
    };
  }

  /**
   * List `AGENTS.md` files across ONLY the projects where `ctx.principal` is an active human member
   * (strictly tenant-isolated for cross-project reuse in the Web UI).
   */
  listAgentsMdSources(ctx: AuthContext): Array<{
    project_id: string;
    project_name: string;
    updated_at: string;
    content_preview: string;
    content: string;
  }> {
    if (ctx.principal.kind !== 'human') {
      throw new AppError(
        403,
        'human_only_action',
        'Only human project members can list cross-project AGENTS.md sources',
      );
    }

    const projects = this.sqlite.listProjectsForPrincipal(ctx.principal.id);
    const sources: Array<{
      project_id: string;
      project_name: string;
      updated_at: string;
      content_preview: string;
      content: string;
    }> = [];

    for (const proj of projects) {
      const docFile = this.sqlite.getActiveDocumentFileByPath(proj.id, 'AGENTS.md');
      if (!docFile || docFile.deleted_at || docFile.kind !== 'text') continue;
      const content = this.crdt.getFileText(proj.id, docFile.id);
      const compact = content.replace(/\r\n/g, '\n').trim();
      const contentPreview =
        compact.length > 240 ? `${compact.slice(0, 240).trimEnd()}…` : compact;
      sources.push({
        project_id: proj.id,
        project_name: proj.name,
        updated_at: docFile.updated_at,
        content_preview: contentPreview,
        content,
      });
    }

    sources.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return sources;
  }

  async createProject(ctx: AuthContext, req: CreateProjectRequest): Promise<ProjectRowExtra> {
    if (ctx.principal.kind !== 'human') {
      throw new AppError(403, 'human_only_action', 'Only human principals can create projects');
    }

    const projectId = createPrefixedId('prj');
    const now = new Date().toISOString();
    const repoPath = await this.git.initBareRepo(projectId);

    const policy = ProjectPolicySchema.parse({
      default_proposal_visibility: req.default_proposal_visibility ?? DEFAULT_PROPOSAL_VISIBILITY,
    });

    const project: ProjectRowExtra = {
      id: projectId,
      name: req.name,
      root_tex_file_id: null,
      default_engine: req.default_engine,
      git_repo_path: repoPath,
      head_revision_id: null,
      policy,
      invite_code: generateInviteCode(),
      created_at: now,
      updated_at: now,
    };

    this.sqlite.insertProject(project);
    this.sqlite.upsertProjectMember(projectId, ctx.principal.id, 'owner');
    this.sqlite.getOrCreateProjectInviteLinks(projectId);

    // Auto-seed starter main.tex + refs.bib in both Yjs CRDT & Bare Git
    const seed = getProjectTemplate(req.template ?? 'article', req.name);
    const mainFileId = createPrefixedId('fil');
    const bibFileId = createPrefixedId('fil');

    const mainFile: DocumentFile = {
      id: mainFileId,
      project_id: projectId,
      path: 'main.tex',
      kind: 'text',
      mime_type: 'text/x-tex',
      yjs_doc_key: fileDocKey(projectId, mainFileId),
      blob_sha256: null,
      size_bytes: Buffer.byteLength(seed.mainTex, 'utf8'),
      deleted_at: null,
      updated_at: now,
    };
    const bibFile: DocumentFile = {
      id: bibFileId,
      project_id: projectId,
      path: 'refs.bib',
      kind: 'text',
      mime_type: 'text/x-bibtex',
      yjs_doc_key: fileDocKey(projectId, bibFileId),
      blob_sha256: null,
      size_bytes: Buffer.byteLength(seed.refsBib, 'utf8'),
      deleted_at: null,
      updated_at: now,
    };

    this.sqlite.insertDocumentFile(mainFile);
    this.sqlite.insertDocumentFile(bibFile);
    this.sqlite.updateProject(projectId, { root_tex_file_id: mainFileId });

    this.crdt.setInitialFileText(projectId, mainFileId, seed.mainTex);
    this.crdt.setInitialFileText(projectId, bibFileId, seed.refsBib);
    this.crdt.syncManifestDoc(projectId);

    await this.crdt.snapshotToGit(projectId, {
      kind: 'import',
      label: 'Initial project seed',
      summary: `Seed project "${req.name}" (${req.template ?? 'article'} template)`,
      authorPrincipal: ctx.principal,
      forceCommit: true,
    });

    this.middleware.logAudit(ctx, projectId, 'project.create', 'project', projectId, {
      name: req.name,
      template: req.template ?? 'article',
    });

    return this.sqlite.getProjectById(projectId)!;
  }

  async importProjectFromZip(
    ctx: AuthContext,
    opts: {
      name: string;
      zipBuffer: Buffer;
      defaultProposalVisibility?: ProposalVisibility;
    },
  ): Promise<{ project: ProjectRowExtra; import_summary: ProjectZipImportSummary }> {
    if (ctx.principal.kind !== 'human') {
      throw new AppError(403, 'human_only_action', 'Only human principals can import projects');
    }

    const projectName = opts.name.trim().slice(0, 120) || 'Imported Project';
    const { entries, skippedCount } = extractZipEntries(opts.zipBuffer);
    if (entries.length === 0) {
      throw new AppError(
        400,
        'empty_zip',
        'ZIP archive contains no usable project files after filtering junk entries',
      );
    }

    const projectId = createPrefixedId('prj');
    const now = new Date().toISOString();
    const repoPath = await this.git.initBareRepo(projectId);

    const policy = ProjectPolicySchema.parse({
      default_proposal_visibility: opts.defaultProposalVisibility ?? DEFAULT_PROPOSAL_VISIBILITY,
    });

    const project: ProjectRowExtra = {
      id: projectId,
      name: projectName,
      root_tex_file_id: null,
      default_engine: 'pdflatex',
      git_repo_path: repoPath,
      head_revision_id: null,
      policy,
      invite_code: generateInviteCode(),
      created_at: now,
      updated_at: now,
    };

    this.sqlite.insertProject(project);
    this.sqlite.upsertProjectMember(projectId, ctx.principal.id, 'owner');
    this.sqlite.getOrCreateProjectInviteLinks(projectId);

    const textPaths: string[] = [];
    const textContents = new Map<string, string>();
    const fileIdByPath = new Map<string, string>();
    let firstTextFileId: string | null = null;
    let textFilesCount = 0;
    let binaryFilesCount = 0;

    for (const entry of entries) {
      const cleanPath = normalizeRelativePath(entry.path);
      const { kind, mimeType } = classifyImportedFile(cleanPath, entry.data);
      const fileId = createPrefixedId('fil');
      fileIdByPath.set(cleanPath, fileId);

      if (kind === 'text') {
        const text = entry.data.toString('utf8').replace(/\r\n/g, '\n');
        const docFile: DocumentFile = {
          id: fileId,
          project_id: projectId,
          path: cleanPath,
          kind: 'text',
          mime_type: mimeType,
          yjs_doc_key: fileDocKey(projectId, fileId),
          blob_sha256: null,
          size_bytes: Buffer.byteLength(text, 'utf8'),
          deleted_at: null,
          updated_at: now,
        };
        this.sqlite.insertDocumentFile(docFile);
        this.crdt.setInitialFileText(projectId, fileId, text);
        textPaths.push(cleanPath);
        textContents.set(cleanPath, text);
        if (!firstTextFileId) firstTextFileId = fileId;
        textFilesCount += 1;
      } else {
        const stored = await this.blobs.put(entry.data);
        this.sqlite.recordProjectBlob(projectId, stored.sha256);
        const docFile: DocumentFile = {
          id: fileId,
          project_id: projectId,
          path: cleanPath,
          kind: 'binary',
          mime_type: mimeType,
          yjs_doc_key: null,
          blob_sha256: stored.sha256,
          size_bytes: stored.sizeBytes,
          deleted_at: null,
          updated_at: now,
        };
        this.sqlite.insertDocumentFile(docFile);
        binaryFilesCount += 1;
      }
    }

    const detectedRootPath = detectRootTexPath(textPaths, textContents);
    const rootFileId =
      (detectedRootPath ? fileIdByPath.get(detectedRootPath) : null) ?? firstTextFileId;
    if (rootFileId) {
      this.sqlite.updateProject(projectId, { root_tex_file_id: rootFileId });
    }

    this.crdt.syncManifestDoc(projectId);

    await this.crdt.snapshotToGit(projectId, {
      kind: 'import',
      label: 'Initial import from ZIP',
      summary: `Initial import from ZIP (${entries.length} file${entries.length === 1 ? '' : 's'})`,
      authorPrincipal: ctx.principal,
      forceCommit: true,
    });

    const summary: ProjectZipImportSummary = {
      imported_files_count: entries.length,
      text_files_count: textFilesCount,
      binary_files_count: binaryFilesCount,
      root_tex_path: detectedRootPath,
      skipped_count: skippedCount,
    };

    this.middleware.logAudit(ctx, projectId, 'project.import_zip', 'project', projectId, {
      name: projectName,
      ...summary,
    });

    return {
      project: this.sqlite.getProjectById(projectId)!,
      import_summary: summary,
    };
  }

  async exportProjectToZip(
    ctx: AuthContext,
    projectId: string,
  ): Promise<{ filename: string; buffer: Buffer }> {
    const { project } = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'project.export_zip',
    });

    const liveText = this.crdt.readAllCanonicalTextFiles(projectId);
    const activeFiles = this.sqlite.listDocumentFiles(projectId, false);
    const zipEntries: Array<{ path: string; data: Buffer }> = [];

    for (const file of activeFiles) {
      if (file.kind === 'text') {
        const content = liveText[file.path] ?? this.crdt.getFileText(projectId, file.id);
        zipEntries.push({
          path: file.path,
          data: Buffer.from(content, 'utf8'),
        });
      } else if (file.blob_sha256) {
        const blob = await this.blobs.get(file.blob_sha256);
        if (blob) {
          zipEntries.push({
            path: file.path,
            data: blob,
          });
        }
      }
    }

    const safeSlug =
      project.name
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 64) || project.id;

    return {
      filename: `${safeSlug}.zip`,
      buffer: buildZipBuffer(zipEntries),
    };
  }

  joinProjectByInviteCode(ctx: AuthContext, inviteCode: string): ProjectRowExtra {
    if (ctx.principal.kind !== 'human') {
      throw new AppError(403, 'human_only_action', 'Only human principals can join via invite code');
    }
    const normalized = normalizeInviteCode(inviteCode);
    const invite = this.sqlite.getProjectInviteByCode(normalized);
    if (!invite) {
      throw new AppError(404, 'invalid_invite_code', 'Invite code not found');
    }
    const { project, role: invitedRole } = invite;
    const roleRank: Record<HumanProjectRole, number> = {
      owner: 4,
      editor: 3,
      commenter: 2,
      viewer: 1,
    };
    const existing = this.sqlite.getProjectMember(project.id, ctx.principal.id);
    let finalRole: HumanProjectRole = invitedRole;
    if (!existing) {
      this.sqlite.upsertProjectMember(project.id, ctx.principal.id, invitedRole);
    } else if (roleRank[invitedRole] > roleRank[existing.role]) {
      this.sqlite.upsertProjectMember(project.id, ctx.principal.id, invitedRole);
    } else {
      finalRole = existing.role;
    }

    this.middleware.logAudit(ctx, project.id, 'project.join', 'project', project.id, {
      role: finalRole,
      invited_role: invitedRole,
    });
    this.eventBus.publish({
      projectId: project.id,
      type: 'member.updated',
      actorPrincipalId: ctx.principal.id,
      payload: {
        principal_id: ctx.principal.id,
        role: finalRole,
        action: existing ? 'upgraded' : 'joined',
      },
    });
    return {
      ...project,
      invite_code: finalRole === 'owner' ? project.invite_code : '',
    };
  }

  listProjectMembersWithInvites(
    ctx: AuthContext,
    projectId: string,
  ): {
    current_user_role: HumanProjectRole;
    members: ProjectMemberInfo[];
    role_invites: RoleInviteCodes | null;
  } {
    const { ownerRole } = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'member.list',
    });
    const isOwner = ctx.principal.kind === 'human' && ownerRole === 'owner';
    return {
      current_user_role: ownerRole,
      members: this.sqlite.listProjectMembersDetailed(projectId),
      role_invites: isOwner ? this.sqlite.getOrCreateProjectInviteLinks(projectId) : null,
    };
  }

  updateMemberRole(
    ctx: AuthContext,
    projectId: string,
    targetPrincipalId: string,
    nextRole: HumanProjectRole,
  ): { member: ProjectMemberInfo; members: ProjectMemberInfo[] } {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      requireOwner: true,
      isWrite: true,
      action: 'member.update_role',
      targetType: 'member',
      targetId: targetPrincipalId,
    });

    const existing = this.sqlite.getProjectMember(projectId, targetPrincipalId);
    if (!existing) {
      throw new AppError(
        404,
        'member_not_found',
        `Member ${targetPrincipalId} not found in project ${projectId}`,
      );
    }
    if (
      existing.role === 'owner' &&
      nextRole !== 'owner' &&
      this.sqlite.countProjectOwners(projectId) <= 1
    ) {
      throw new AppError(
        409,
        'cannot_demote_last_owner',
        'Cannot demote the last remaining project owner',
      );
    }

    const roleRank: Record<HumanProjectRole, number> = {
      owner: 4,
      editor: 3,
      commenter: 2,
      viewer: 1,
    };
    const isDowngrade = roleRank[nextRole] < roleRank[existing.role];
    this.sqlite.updateProjectMemberRole(projectId, targetPrincipalId, nextRole);

    if (isDowngrade) {
      this.crdt.disconnectProjectPrincipal(projectId, targetPrincipalId, 'Role downgraded');
      this.onPrincipalRevoked?.(targetPrincipalId, projectId);
      // If downgraded below editor, also disconnect live streams of project agents owned by this member
      if (roleRank[nextRole] < roleRank.editor) {
        for (const agent of this.sqlite.listProjectAgents(projectId)) {
          if (agent.owner_user_id === targetPrincipalId && agent.status !== 'revoked') {
            this.crdt.disconnectProjectPrincipal(projectId, agent.id, 'Owner role downgraded');
            this.onPrincipalRevoked?.(agent.id, projectId);
          }
        }
      }
    }

    const members = this.sqlite.listProjectMembersDetailed(projectId);
    const updatedMember = members.find((m) => m.principal_id === targetPrincipalId)!;

    this.middleware.logAudit(ctx, projectId, 'member.update_role', 'member', targetPrincipalId, {
      previous_role: existing.role,
      new_role: nextRole,
    });
    this.eventBus.publish({
      projectId,
      type: 'member.updated',
      actorPrincipalId: ctx.principal.id,
      payload: {
        principal_id: targetPrincipalId,
        previous_role: existing.role,
        role: nextRole,
        action: 'role_changed',
      },
    });
    return { member: updatedMember, members };
  }

  removeMember(
    ctx: AuthContext,
    projectId: string,
    targetPrincipalId: string,
  ): { removed_principal_id: string; members: ProjectMemberInfo[] } {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      requireOwner: true,
      isWrite: true,
      action: 'member.remove',
      targetType: 'member',
      targetId: targetPrincipalId,
    });

    const existing = this.sqlite.getProjectMember(projectId, targetPrincipalId);
    if (!existing) {
      throw new AppError(
        404,
        'member_not_found',
        `Member ${targetPrincipalId} not found in project ${projectId}`,
      );
    }
    if (existing.role === 'owner' && this.sqlite.countProjectOwners(projectId) <= 1) {
      throw new AppError(
        409,
        'cannot_remove_last_owner',
        'Cannot remove the last remaining project owner',
      );
    }

    this.sqlite.removeProjectMember(projectId, targetPrincipalId);

    // Revoke any agents owned by the removed member in this project + terminate their sessions/streams
    const now = new Date().toISOString();
    const projectAgents = this.sqlite.listProjectAgents(projectId);
    const revokedAgentIds: string[] = [];
    for (const agent of projectAgents) {
      if (agent.owner_user_id === targetPrincipalId && agent.status !== 'revoked') {
        this.sqlite.updatePrincipal(agent.id, { status: 'revoked' });
        this.sqlite.revokeSessionsForPrincipal(agent.id, now);
        this.crdt.disconnectPrincipal(agent.id);
        this.onPrincipalRevoked?.(agent.id);
        revokedAgentIds.push(agent.id);
      }
    }

    // Disconnect the removed member's live Yjs/SSE/WS sessions for this project
    this.crdt.disconnectProjectPrincipal(projectId, targetPrincipalId, 'Removed from project');
    this.onPrincipalRevoked?.(targetPrincipalId, projectId);

    const members = this.sqlite.listProjectMembersDetailed(projectId);
    this.middleware.logAudit(ctx, projectId, 'member.remove', 'member', targetPrincipalId, {
      previous_role: existing.role,
      revoked_agent_ids: revokedAgentIds,
    });
    this.eventBus.publish({
      projectId,
      type: 'member.updated',
      actorPrincipalId: ctx.principal.id,
      payload: {
        principal_id: targetPrincipalId,
        action: 'removed',
        revoked_agent_ids: revokedAgentIds,
      },
    });
    return { removed_principal_id: targetPrincipalId, members };
  }

  rotateInviteLink(
    ctx: AuthContext,
    projectId: string,
    role: ProjectInviteRole,
  ): { role: ProjectInviteRole; invite_code: string; role_invites: RoleInviteCodes } {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      requireOwner: true,
      isWrite: true,
      action: 'invite.rotate',
      targetType: 'project',
      targetId: projectId,
    });

    const rotated = this.sqlite.rotateProjectInviteLink(projectId, role);
    this.middleware.logAudit(ctx, projectId, 'invite.rotate', 'project', projectId, {
      role,
    });
    this.eventBus.publish({
      projectId,
      type: 'project.updated',
      actorPrincipalId: ctx.principal.id,
      payload: {
        project_id: projectId,
        invite_rotated_role: role,
      },
    });
    return rotated;
  }

  private resolveAutoSnapshotAuthor(ctx: AuthContext, projectId: string): Principal {
    if (ctx.principal.kind === 'human') return ctx.principal;
    if (ctx.principal.owner_user_id) {
      const sponsor = this.sqlite.getPrincipalById(ctx.principal.owner_user_id);
      if (sponsor) return sponsor;
    }
    const members = this.sqlite.listProjectMembers(projectId);
    const owner = members.find((m) => m.role === 'owner' && m.principal)?.principal;
    return owner ?? members[0]?.principal ?? ctx.principal;
  }

  async ensureLatestGitSnapshot(ctx: AuthContext, projectId: string): Promise<ProjectRowExtra> {
    const { project } = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'git.ensure_snapshot',
    });

    await this.crdt.snapshotToGit(projectId, {
      kind: 'auto',
      summary: 'Auto-snapshot live CRDT state for git sync',
      authorPrincipal: this.resolveAutoSnapshotAuthor(ctx, projectId),
    });

    return this.sqlite.getProjectById(projectId) ?? project;
  }

  async getProjectManifest(
    ctx: AuthContext,
    projectId: string,
    opts?: { ensureSnapshot?: boolean },
  ): Promise<
    ProjectManifestResponse & {
      invite_code?: string;
      head_commit_oid?: string | null;
      latest_revision_id?: string | null;
    }
  > {
    const authz = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'project.manifest',
    });
    let { project } = authz;
    const { ownerRole } = authz;

    if (opts?.ensureSnapshot) {
      await this.crdt.snapshotToGit(projectId, {
        kind: 'auto',
        summary: 'Auto-snapshot live CRDT state for manifest',
        authorPrincipal: this.resolveAutoSnapshotAuthor(ctx, projectId),
      });
      project = this.sqlite.getProjectById(projectId) ?? project;
    }

    const files = this.sqlite.listDocumentFiles(projectId, false);
    const principals = this.sqlite.listProjectPrincipals(projectId);
    const members = this.sqlite.listProjectMembersDetailed(projectId);
    const headRev = project.head_revision_id
      ? this.sqlite.getRevisionById(projectId, project.head_revision_id)
      : null;

    const isOwner = ctx.principal.kind === 'human' && ownerRole === 'owner';
    const roleInvites = isOwner ? this.sqlite.getOrCreateProjectInviteLinks(projectId) : null;
    const projectPayload = {
      ...project,
      invite_code: isOwner && roleInvites ? roleInvites.editor : '',
    };

    return {
      project: projectPayload,
      files,
      principals,
      current_user_role: ownerRole,
      members,
      role_invites: roleInvites,
      ...(isOwner && roleInvites ? { invite_code: roleInvites.editor } : {}),
      head_commit_oid: headRev?.git_commit_oid ?? null,
      latest_revision_id: project.head_revision_id ?? null,
    };
  }

  updateProjectPolicy(
    ctx: AuthContext,
    projectId: string,
    patch: UpdateProjectPolicyRequest,
  ): ProjectRowExtra {
    const { project } = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      requireOwner: true,
      isWrite: true,
      action: 'project.update_policy',
    });
    const nextPolicy = ProjectPolicySchema.parse({ ...project.policy, ...patch });
    const updated = this.sqlite.updateProject(projectId, { policy: nextPolicy })!;

    this.middleware.logAudit(ctx, projectId, 'project.update_policy', 'project', projectId, {
      policy: nextPolicy,
    });
    this.eventBus.publish({
      projectId,
      type: 'agent.status_changed',
      actorPrincipalId: ctx.principal.id,
      payload: { agents_paused: nextPolicy.agents_paused, policy: nextPolicy },
    });
    return updated;
  }

  listFiles(ctx: AuthContext, projectId: string): DocumentFile[] {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'file.list',
    });
    return this.sqlite.listDocumentFiles(projectId, false);
  }

  async createFile(
    ctx: AuthContext,
    projectId: string,
    req: CreateFileRequest,
  ): Promise<DocumentFile> {
    const cleanPath = normalizeRelativePath(req.path);
    const isBinary = req.kind === 'binary';

    // Binary figure/asset registration is permitted for `proposer+` (strictly path-scoped,
    // safe asset extensions only, brand-new files only); text file creation & overwriting any
    // existing canonical file remain human-only (`co-editor`) so agents never mutate canonical
    // sources or figures outside Proposals.
    const access = this.middleware.authorize(ctx, projectId, {
      requiredCapability: isBinary ? 'proposer' : 'co-editor',
      humanOnly: !isBinary,
      isWrite: true,
      paths: [cleanPath],
      action: 'file.create',
      targetType: 'file',
      targetId: cleanPath,
    });
    const isHumanCoEditor =
      ctx.principal.kind === 'human' && capabilityAtLeast(access.effectiveCapability, 'co-editor');

    const now = new Date().toISOString();
    let normalizedBlobSha: string | null = null;
    let verifiedBlobSize: number | null = null;
    if (isBinary) {
      const extLower = path.posix.extname(cleanPath).toLowerCase();
      if (BLOCKED_BINARY_TEX_CONFIG_EXTS.has(extLower)) {
        throw new AppError(
          403,
          'disallowed_binary_extension',
          `TeX or text source extension '${extLower}' cannot be registered as a binary file`,
        );
      }
      if (!isHumanCoEditor && !ALLOWED_AGENT_BINARY_EXTS.has(extLower)) {
        throw new AppError(
          403,
          'disallowed_binary_extension',
          `Agents may only register binary assets with safe extensions (${Array.from(ALLOWED_AGENT_BINARY_EXTS).join(', ')}); got '${extLower || '(none)'}'`,
        );
      }
      if (!req.blob_sha256 || !req.blob_sha256.trim()) {
        if (!isHumanCoEditor) {
          throw new AppError(
            400,
            'blob_required',
            'Binary file registration by an agent requires a verified blob_sha256 uploaded to this project',
          );
        }
      } else {
        normalizedBlobSha = req.blob_sha256.trim().toLowerCase();
        if (!this.sqlite.hasProjectBlob(projectId, normalizedBlobSha)) {
          throw new AppError(
            404,
            'blob_not_found',
            `Blob ${normalizedBlobSha} not found in project ${projectId}`,
          );
        }
        verifiedBlobSize = await this.blobs.statSize(normalizedBlobSha);
        if (verifiedBlobSize === null) {
          throw new AppError(
            404,
            'blob_not_found',
            `Blob ${normalizedBlobSha} not found in storage`,
          );
        }
      }
    }
    const existing = this.sqlite.getActiveDocumentFileByPath(projectId, cleanPath);
    if (existing) {
      // Only human co-editors may overwrite an existing canonical binary figure in-place;
      // agents must submit a proposal with updated assets instead of silently mutating canonical files.
      if (isBinary && existing.kind === 'binary') {
        if (!isHumanCoEditor) {
          throw new AppError(
            403,
            'human_only_action',
            `Overwriting existing canonical file '${cleanPath}' requires a human co-editor; submit a proposal with updated assets instead.`,
          );
        }
        const updated = this.sqlite.updateDocumentFile(projectId, existing.id, {
          mime_type: req.mime_type,
          blob_sha256: normalizedBlobSha ?? existing.blob_sha256,
          size_bytes: verifiedBlobSize ?? existing.size_bytes,
          updated_at: now,
        })!;
        this.crdt.syncManifestDoc(projectId);

        this.middleware.logAudit(ctx, projectId, 'file.update_binary', 'file', existing.id, {
          path: cleanPath,
          blob_sha256: updated.blob_sha256,
          size_bytes: updated.size_bytes,
        });
        this.eventBus.publish({
          projectId,
          type: 'file.created',
          actorPrincipalId: ctx.principal.id,
          payload: {
            file_id: existing.id,
            path: cleanPath,
            kind: 'binary',
            blob_sha256: updated.blob_sha256,
            updated: true,
          },
        });
        return updated;
      }
      throw new AppError(409, 'file_already_exists', `File '${cleanPath}' already exists`);
    }

    const fileId = createPrefixedId('fil');
    const initialContent = req.initial_content ?? '';

    const docFile: DocumentFile = {
      id: fileId,
      project_id: projectId,
      path: cleanPath,
      kind: req.kind,
      mime_type: req.mime_type,
      yjs_doc_key: isBinary ? null : fileDocKey(projectId, fileId),
      blob_sha256: isBinary ? normalizedBlobSha : null,
      size_bytes: isBinary
        ? (verifiedBlobSize ?? 0)
        : Buffer.byteLength(initialContent, 'utf8'),
      deleted_at: null,
      updated_at: now,
    };

    this.sqlite.insertDocumentFile(docFile);
    if (!isBinary) {
      this.crdt.setInitialFileText(projectId, fileId, initialContent);
    }
    this.crdt.syncManifestDoc(projectId);

    this.middleware.logAudit(ctx, projectId, 'file.create', 'file', fileId, {
      path: cleanPath,
      kind: req.kind,
    });
    this.eventBus.publish({
      projectId,
      type: 'file.created',
      actorPrincipalId: ctx.principal.id,
      payload: { file_id: fileId, path: cleanPath, kind: req.kind },
    });

    return docFile;
  }

  renameFile(
    ctx: AuthContext,
    projectId: string,
    fileId: string,
    req: RenameFileRequest,
  ): DocumentFile {
    const newPath = normalizeRelativePath(req.new_path);
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      isWrite: true,
      paths: [newPath],
      action: 'file.rename',
      targetType: 'file',
      targetId: fileId,
    });

    const file = this.sqlite.getDocumentFileById(projectId, fileId);
    if (!file || file.deleted_at) {
      throw new AppError(404, 'file_not_found', `File ${fileId} not found`);
    }
    const conflict = this.sqlite.getActiveDocumentFileByPath(projectId, newPath);
    if (conflict && conflict.id !== fileId) {
      throw new AppError(409, 'file_already_exists', `File '${newPath}' already exists`);
    }

    const oldPath = file.path;
    const updated = this.sqlite.updateDocumentFile(projectId, fileId, { path: newPath })!;
    this.crdt.syncManifestDoc(projectId);

    this.middleware.logAudit(ctx, projectId, 'file.rename', 'file', fileId, {
      old_path: oldPath,
      new_path: newPath,
    });
    this.eventBus.publish({
      projectId,
      type: 'file.renamed',
      actorPrincipalId: ctx.principal.id,
      payload: { file_id: fileId, old_path: oldPath, new_path: newPath },
    });

    return updated;
  }

  deleteFile(ctx: AuthContext, projectId: string, fileId: string): void {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      isWrite: true,
      action: 'file.delete',
      targetType: 'file',
      targetId: fileId,
    });

    const file = this.sqlite.getDocumentFileById(projectId, fileId);
    if (!file || file.deleted_at) {
      throw new AppError(404, 'file_not_found', `File ${fileId} not found`);
    }

    const now = new Date().toISOString();
    this.sqlite.updateDocumentFile(projectId, fileId, { deleted_at: now, updated_at: now });
    this.crdt.evictDocStateSizeCache(fileDocKey(projectId, fileId));
    this.crdt.syncManifestDoc(projectId);

    this.middleware.logAudit(ctx, projectId, 'file.delete', 'file', fileId, {
      path: file.path,
    });
    this.eventBus.publish({
      projectId,
      type: 'file.deleted',
      actorPrincipalId: ctx.principal.id,
      payload: { file_id: fileId, path: file.path },
    });
  }

  async readFileContent(
    ctx: AuthContext,
    projectId: string,
    rawPath: string,
    opts?: { rev?: string; proposalId?: string; startLine?: number; endLine?: number; includeLineNumbers?: boolean },
  ): Promise<{
    path: string;
    file_id: string | null;
    rev_id: string;
    etag: string;
    total_lines: number;
    content: string;
    active_proposals: string[];
    active_leases: SoftLease[];
    content_trust: 'untrusted_document_or_peer';
  }> {
    const cleanPath = normalizeRelativePath(rawPath);
    const { project } = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'file.read',
      targetType: 'file',
      targetId: cleanPath,
    });

    let content: string | null = null;
    let revId = project.head_revision_id ?? '';
    let fileId: string | null = null;

    if (opts?.proposalId) {
      const prop = this.sqlite.getProposalById(projectId, opts.proposalId);
      if (!prop) {
        throw new AppError(404, 'proposal_not_found', `Proposal ${opts.proposalId} not found`);
      }
      this.assertProposalVisibleTo(ctx, prop);
      content = await this.git.readFileAtCommit(projectId, prop.head_commit_oid, cleanPath);
      revId = prop.head_commit_oid;
    } else if (opts?.rev) {
      const revRecord =
        this.sqlite.getRevisionById(projectId, opts.rev) ??
        this.sqlite.getRevisionByOid(projectId, opts.rev);
      if (!revRecord) {
        throw new AppError(404, 'revision_not_found', `Revision '${opts.rev}' not found`);
      }
      content = await this.git.readFileAtCommit(projectId, revRecord.git_commit_oid, cleanPath);
      revId = revRecord.id;
    } else {
      const docFile = this.sqlite.getActiveDocumentFileByPath(projectId, cleanPath);
      if (docFile && docFile.kind === 'text') {
        fileId = docFile.id;
        content = this.crdt.getFileText(projectId, docFile.id);

        // Ensure the returned `rev_id` genuinely matches the live CRDT text byte-for-byte
        // so agents passing `base_revision_id: rev_id` never diff against a stale pre-edit commit.
        // Fast-path when CRDT canonical state is clean at `project.head_revision_id` (zero git spawns!).
        if (!this.crdt.isProjectCleanAtRevision(projectId, project.head_revision_id)) {
          const headRev = project.head_revision_id
            ? this.sqlite.getRevisionById(projectId, project.head_revision_id)
            : null;
          const gitContent = headRev
            ? await this.git.readFileAtCommit(projectId, headRev.git_commit_oid, cleanPath)
            : null;
          if (!headRev || gitContent !== content) {
            const freshRev = await this.crdt.snapshotToGit(projectId, {
              kind: 'auto',
              summary: 'Auto-snapshot live CRDT state on read',
              authorPrincipal: this.resolveAutoSnapshotAuthor(ctx, projectId),
            });
            revId = freshRev.id;
          }
        }
      } else {
        const headOid = await this.git.resolveRef(projectId, CANONICAL_MAIN_REF);
        if (headOid) {
          content = await this.git.readFileAtCommit(projectId, headOid, cleanPath);
        }
      }
    }

    if (content === null) {
      throw new AppError(404, 'file_not_found', `File '${cleanPath}' not found`);
    }

    const allLines = content.replace(/\r\n/g, '\n').split('\n');
    const totalLines = allLines.length;
    const sLine = Math.max(1, opts?.startLine ?? 1);
    const eLine = Math.min(totalLines, opts?.endLine ?? totalLines);
    const sliced = allLines.slice(sLine - 1, eLine);
    const finalContent = opts?.includeLineNumbers
      ? sliced.map((l, idx) => `${sLine + idx}: ${l}`).join('\n')
      : sliced.join('\n');

    const etag = `"${createHash('sha256').update(content).digest('hex').slice(0, 16)}"`;
    const openProposals = this.sqlite
      .listOpenProposalsTouchingPath(projectId, cleanPath)
      .filter((p) => this.isProposalVisibleToPrincipal(ctx.principal.id, p))
      .map((p) => p.id);
    const activeLeases = this.sqlite.listActiveSoftLeases(projectId, cleanPath);

    return {
      path: cleanPath,
      file_id: fileId,
      rev_id: revId,
      etag,
      total_lines: totalLines,
      content: finalContent,
      active_proposals: openProposals,
      active_leases: activeLeases,
      content_trust: 'untrusted_document_or_peer',
    };
  }

  async uploadBlob(
    ctx: AuthContext,
    projectId: string,
    data: Buffer,
    mimeType: string,
  ): Promise<{ sha256: string; size_bytes: number; mime_type: string; url: string }> {
    const MAX_BLOB_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB cap
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'proposer',
      isWrite: true,
      action: 'blob.upload',
      targetType: 'blob',
    });

    if (data.length > MAX_BLOB_SIZE_BYTES) {
      throw new AppError(
        413,
        'blob_too_large',
        `Blob size ${data.length} bytes exceeds maximum allowed ${MAX_BLOB_SIZE_BYTES} bytes (25 MB)`,
        { size_bytes: data.length, max_bytes: MAX_BLOB_SIZE_BYTES },
      );
    }

    const stored = await this.blobs.put(data);
    this.sqlite.recordProjectBlob(projectId, stored.sha256);
    this.middleware.logAudit(ctx, projectId, 'blob.upload', 'blob', stored.sha256, {
      size_bytes: stored.sizeBytes,
      mime_type: mimeType,
    });

    return {
      sha256: stored.sha256,
      size_bytes: stored.sizeBytes,
      mime_type: mimeType,
      url: `/api/v1/projects/${encodeURIComponent(projectId)}/blobs/${stored.sha256}`,
    };
  }

  assertProjectBlobAccess(ctx: AuthContext, projectId: string, sha256: string): string {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'blob.download',
      targetType: 'blob',
      targetId: sha256,
    });
    const normalizedSha = sha256.toLowerCase();
    if (!this.sqlite.hasProjectBlob(projectId, normalizedSha)) {
      throw new AppError(404, 'blob_not_found', `Blob ${sha256} not found`);
    }
    return normalizedSha;
  }

  async downloadBlob(ctx: AuthContext, projectId: string, sha256: string): Promise<Buffer> {
    const normalizedSha = this.assertProjectBlobAccess(ctx, projectId, sha256);
    const data = await this.blobs.get(normalizedSha);
    if (!data) {
      throw new AppError(404, 'blob_not_found', `Blob ${sha256} not found`);
    }
    return data;
  }

  listTrackChanges(
    ctx: AuthContext,
    projectId: string,
    filePath?: string,
  ): TrackChangeSummary[] {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'track_changes.list',
    });
    return this.crdt.listTrackChanges(projectId, filePath);
  }

  private getCachedLatexOutline(filePath: string, content: string): LatexSection[] {
    const cacheKey = `${filePath}:${sha256Hex(content)}`;
    const cached = this.outlineCacheBySha256.get(cacheKey);
    if (cached) {
      // Refresh LRU order
      this.outlineCacheBySha256.delete(cacheKey);
      this.outlineCacheBySha256.set(cacheKey, cached);
      return cached;
    }
    const parsed = parseLatexOutline(content, filePath);
    if (this.outlineCacheBySha256.size >= DomainKernel.MAX_OUTLINE_CACHE_ENTRIES) {
      const oldestKey = this.outlineCacheBySha256.keys().next().value;
      if (oldestKey !== undefined) {
        this.outlineCacheBySha256.delete(oldestKey);
      }
    }
    this.outlineCacheBySha256.set(cacheKey, parsed);
    return parsed;
  }

  listSections(
    ctx: AuthContext,
    projectId: string,
    filePath?: string,
  ): { rev_id: string; sections: Array<LatexSection & { open_proposals: number; open_comments: number }> } {
    const { project } = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'sections.list',
    });

    const files = this.sqlite
      .listDocumentFiles(projectId, false)
      .filter((f) => f.kind === 'text' && f.path.toLowerCase().endsWith('.tex'))
      .filter((f) => (!filePath ? true : f.path === normalizeRelativePath(filePath)));

    // Strictly caller-filtered lists (never cache cross-principal counts)
    const openProposals = this.listProposals(ctx, projectId, { status: 'open' });
    const openComments = this.listCommentThreads(ctx, projectId, { status: 'open' });

    // Index proposal hunk spans by file_path and comment threads by file_id: O(P + C + S)
    const proposalHunksByPath = new Map<
      string,
      Array<{ proposalId: string; startLine: number; endLine: number }>
    >();
    for (const p of openProposals) {
      for (const h of p.hunks ?? []) {
        let list = proposalHunksByPath.get(h.file_path);
        if (!list) {
          list = [];
          proposalHunksByPath.set(h.file_path, list);
        }
        const startLine = h.start_line ?? 1;
        list.push({
          proposalId: p.id,
          startLine,
          endLine: h.end_line ?? startLine,
        });
      }
    }

    const commentsByFileId = new Map<string, Array<{ startLine: number; endLine: number }>>();
    for (const c of openComments) {
      let list = commentsByFileId.get(c.file_id);
      if (!list) {
        list = [];
        commentsByFileId.set(c.file_id, list);
      }
      const startLine = c.fallback_start_line ?? 1;
      list.push({
        startLine,
        endLine: c.fallback_end_line ?? startLine,
      });
    }

    const sections: Array<LatexSection & { open_proposals: number; open_comments: number }> = [];
    for (const f of files) {
      const content = this.crdt.getFileText(projectId, f.id);
      const parsed = this.getCachedLatexOutline(f.path, content);
      const fileHunks = proposalHunksByPath.get(f.path) ?? [];
      const fileComments = commentsByFileId.get(f.id) ?? [];

      for (const sec of parsed) {
        let propCount = 0;
        if (fileHunks.length > 0) {
          const matchedPropIds = new Set<string>();
          for (const h of fileHunks) {
            if (h.startLine <= sec.end_line && h.endLine >= sec.start_line) {
              matchedPropIds.add(h.proposalId);
            }
          }
          propCount = matchedPropIds.size;
        }
        let cmtCount = 0;
        for (const c of fileComments) {
          if (c.startLine <= sec.end_line && c.endLine >= sec.start_line) {
            cmtCount += 1;
          }
        }
        sections.push({
          ...sec,
          open_proposals: propCount,
          open_comments: cmtCount,
        });
      }
    }

    return {
      rev_id: project.head_revision_id ?? '',
      sections,
    };
  }

  // =========================================================================
  // Revisions & Provenance
  // =========================================================================

  listRevisions(ctx: AuthContext, projectId: string): Revision[] {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'revision.list',
    });
    return this.sqlite.listRevisions(projectId);
  }

  async createRevision(
    ctx: AuthContext,
    projectId: string,
    req: CreateRevisionRequest,
  ): Promise<Revision> {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      isWrite: true,
      action: 'revision.create',
      targetType: 'revision',
    });

    const revision = await this.crdt.snapshotToGit(projectId, {
      kind: req.kind ?? 'manual',
      label: req.label ?? null,
      summary: req.summary ?? req.label ?? 'Manual checkpoint',
      authorPrincipal: ctx.principal,
      forceCommit: true,
    });

    this.middleware.logAudit(ctx, projectId, 'revision.create', 'revision', revision.id, {
      git_commit_oid: revision.git_commit_oid,
      label: revision.label,
    });
    this.eventBus.publish({
      projectId,
      type: 'revision.created',
      actorPrincipalId: ctx.principal.id,
      payload: {
        revision_id: revision.id,
        git_commit_oid: revision.git_commit_oid,
        label: revision.label,
      },
    });
    return revision;
  }

  async diffRevisions(
    ctx: AuthContext,
    projectId: string,
    fromId: string,
    toId: string,
  ): Promise<RevisionDiffResponse> {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'revision.diff',
    });

    const fromRev =
      this.sqlite.getRevisionById(projectId, fromId) ??
      this.sqlite.getRevisionByOid(projectId, fromId);
    if (!fromRev) {
      throw new AppError(404, 'revision_not_found', `Revision '${fromId}' not found`);
    }
    const toRev =
      this.sqlite.getRevisionById(projectId, toId) ?? this.sqlite.getRevisionByOid(projectId, toId);
    if (!toRev) {
      throw new AppError(404, 'revision_not_found', `Revision '${toId}' not found`);
    }

    const fromOid = fromRev.git_commit_oid;
    const toOid = toRev.git_commit_oid;

    const diff = await this.git.diffCommits(projectId, fromOid, toOid);
    const files: RevisionDiffFileEntry[] = [];
    for (const stat of diff.filesChanged) {
      const oldContent = (await this.git.readFileAtCommit(projectId, fromOid, stat.path)) ?? '';
      const newContent = (await this.git.readFileAtCommit(projectId, toOid, stat.path)) ?? '';
      files.push({
        path: stat.path,
        old_content: oldContent,
        new_content: newContent,
        additions: stat.insertions,
        deletions: stat.deletions,
      });
    }

    return {
      from_revision_id: fromRev.id,
      to_revision_id: toRev.id,
      unified_diff: diff.unifiedDiff,
      files,
    };
  }

  async restoreRevision(
    ctx: AuthContext,
    projectId: string,
    revisionId: string,
    mode: 'direct' | 'proposal' = 'direct',
  ): Promise<{ revision?: Revision; proposal?: Proposal }> {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      isWrite: true,
      action: 'revision.restore',
      targetType: 'revision',
      targetId: revisionId,
    });

    const targetRev =
      this.sqlite.getRevisionById(projectId, revisionId) ??
      this.sqlite.getRevisionByOid(projectId, revisionId);
    if (!targetRev) {
      throw new AppError(404, 'revision_not_found', `Revision ${revisionId} not found`);
    }

    const targetFiles = await this.git.readAllTextFilesAtCommit(projectId, targetRev.git_commit_oid);
    const currentFiles = this.crdt.readAllCanonicalTextFiles(projectId);

    if (mode === 'proposal') {
      const edits: ProposalFileEditInput[] = [];
      for (const [p, content] of Object.entries(targetFiles)) {
        if (currentFiles[p] !== content) {
          edits.push({ path: p, new_content: content });
        }
      }
      if (edits.length === 0) {
        throw new AppError(400, 'no_changes', 'Target revision matches current canonical files');
      }
      const liveHead = await this.crdt.snapshotToGit(projectId, {
        kind: 'auto',
        summary: 'Auto-snapshot before revision restore proposal',
        authorPrincipal: ctx.principal,
      });
      const proposal = await this.createProposal(ctx, projectId, {
        title: `Restore checkpoint ${targetRev.label ?? targetRev.id.slice(0, 12)}`,
        rationale: `Restore document contents to revision ${targetRev.id} (${targetRev.git_commit_oid.slice(0, 8)}).`,
        description_md: '',
        base_revision_id: liveHead.id,
        conflict_policy: 'stage_with_conflicts',
        supersedes_proposal_ids: [],
        edits,
      });
      return { proposal };
    }

    // Direct restore via minimal-delta CRDT injection (preserving cursors & anchors)
    for (const [filePath, targetContent] of Object.entries(targetFiles)) {
      const docFile = this.sqlite.getActiveDocumentFileByPath(projectId, filePath);
      if (docFile && docFile.kind === 'text') {
        this.crdt.applyMinimalDeltaMerge(projectId, docFile.id, targetContent, {
          kind: 'revision_restore',
          revisionId: targetRev.id,
          approvedByPrincipalId: ctx.principal.id,
        });
      }
    }

    const restoredRev = await this.crdt.snapshotToGit(projectId, {
      kind: 'rollback',
      label: `Restore ${targetRev.label ?? targetRev.id.slice(0, 12)}`,
      summary: `Restored canonical files from revision ${targetRev.id}`,
      authorPrincipal: ctx.principal,
      forceCommit: true,
    });

    this.middleware.logAudit(ctx, projectId, 'revision.restore', 'revision', restoredRev.id, {
      restored_from: targetRev.id,
    });
    this.eventBus.publish({
      projectId,
      type: 'revision.created',
      actorPrincipalId: ctx.principal.id,
      payload: {
        revision_id: restoredRev.id,
        restored_from_revision_id: targetRev.id,
      },
    });

    return { revision: restoredRev };
  }

  async getProvenanceReport(ctx: AuthContext, projectId: string): Promise<ProvenanceReport> {
    const { project } = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'project.provenance',
    });

    const revisions = this.sqlite.listRevisions(projectId, 500);
    const proposals = this.sqlite.listProposals(projectId);
    const principals = this.sqlite.listProjectPrincipals(projectId);
    const principalById = new Map(principals.map((p) => [p.id, p]));
    const proposalByMergedRev = new Map(
      proposals.filter((p) => p.merged_revision_id).map((p) => [p.merged_revision_id!, p]),
    );

    const approverSet = new Set<string>();
    const agentMergeCounts = new Map<string, number>();
    const entries: ProvenanceReport['entries'] = [];
    let agentAssistedMerges = 0;

    for (const rev of revisions) {
      const mergedProp = proposalByMergedRev.get(rev.id) ?? null;
      const author = mergedProp ? principalById.get(mergedProp.author_principal_id) ?? null : null;
      const approver = principalById.get(mergedProp?.merged_by_principal_id ?? rev.created_by_principal_id) ?? null;
      const owner = mergedProp ? principalById.get(mergedProp.owner_user_id) ?? null : null;

      if (mergedProp && author?.kind === 'agent') {
        agentAssistedMerges += 1;
        agentMergeCounts.set(author.id, (agentMergeCounts.get(author.id) ?? 0) + 1);
      }
      if (approver && approver.kind === 'human') {
        approverSet.add(`${approver.display_name} (@${approver.handle})`);
      }

      entries.push({
        revision_id: rev.id,
        git_commit_oid: rev.git_commit_oid,
        created_at: rev.created_at,
        proposal_id: mergedProp?.id ?? null,
        proposal_title: mergedProp?.title ?? rev.label ?? rev.summary ?? null,
        proposed_by: author ? `${author.display_name} (@${author.handle})` : null,
        approved_by: approver ? `${approver.display_name} (@${approver.handle})` : null,
        agent_owner: author?.kind === 'agent' && owner ? `${owner.display_name} (@${owner.handle})` : null,
        harness_hint: author?.harness_hint ?? null,
        files_touched: mergedProp?.files_touched ?? [],
      });
    }

    const agentsInvolved = principals
      .filter((p) => p.kind === 'agent')
      .map((a) => ({
        id: a.id,
        handle: a.handle,
        display_name: a.display_name,
        owner_user_id: a.owner_user_id,
        harness_hint: a.harness_hint ?? null,
        model_hint: a.model_hint ?? null,
        merged_proposals: agentMergeCounts.get(a.id) ?? 0,
      }));

    const agentSummaryLines = agentsInvolved
      .filter((a) => a.merged_proposals > 0)
      .map(
        (a) =>
          `- **${a.display_name}** (@${a.handle}${a.harness_hint ? `, harness: ${a.harness_hint}` : ''}${a.model_hint ? `, model: ${a.model_hint}` : ''}): ${a.merged_proposals} human-approved merge(s)`,
      );

    const disclosureMarkdown = [
      `# AI Assistance & Provenance Disclosure — ${project.name}`,
      ``,
      `Generated: ${new Date().toISOString()}`,
      `Total recorded revisions: ${revisions.length} | Agent-assisted human-approved merges: ${agentAssistedMerges}`,
      ``,
      agentSummaryLines.length > 0
        ? `## Participating AI Agents\n${agentSummaryLines.join('\n')}`
        : `No agent-authored proposals were merged into canonical main.`,
      ``,
      `All agent proposals were reviewed and explicitly approved by human authors before merging into the canonical manuscript.`,
    ].join('\n');

    const disclosureLatex = [
      `\\paragraph{AI Assistance Disclosure.}`,
      agentAssistedMerges > 0
        ? `During the preparation of this manuscript, ${agentAssistedMerges} isolated AI-proposed revision(s) were reviewed and explicitly approved by the human authors via CoLaTeX dual-attribution provenance tracking.`
        : `No AI-proposed revisions were merged into the canonical manuscript.`,
    ].join(' ');

    return {
      project_id: project.id,
      project_name: project.name,
      generated_at: new Date().toISOString(),
      summary: {
        total_revisions: revisions.length,
        agent_assisted_merges: agentAssistedMerges,
        human_approvers: Array.from(approverSet),
        agents_involved: agentsInvolved,
      },
      entries,
      disclosure_markdown: disclosureMarkdown,
      disclosure_latex: disclosureLatex,
    };
  }

  // =========================================================================
  // Agents & Advisory Soft-Leases
  // =========================================================================

  registerAgent(
    ctx: AuthContext,
    projectId: string,
    req: RegisterAgentInput,
    serverOrigin: string,
  ): RegisterAgentResponse & { principal: PrincipalWithAvatar } {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      isWrite: true,
      action: 'agent.register',
      targetType: 'agent',
    });

    const result = this.auth.registerAgent(projectId, ctx.principal, req, serverOrigin);
    this.middleware.logAudit(ctx, projectId, 'agent.register', 'agent', result.principal.id, {
      handle: result.principal.handle,
      capability: result.principal.capability,
      role_tag: result.principal.role_tag,
      avatar_color: result.principal.avatar_color,
      avatar_url: result.principal.avatar_url ?? null,
    });
    this.eventBus.publish({
      projectId,
      type: 'agent.registered',
      actorPrincipalId: ctx.principal.id,
      payload: {
        agent_id: result.principal.id,
        handle: result.principal.handle,
        display_name: result.principal.display_name,
        capability: result.principal.capability,
        avatar_color: result.principal.avatar_color,
        avatar_url: result.principal.avatar_url ?? null,
      },
    });
    return result;
  }

  listAgents(ctx: AuthContext, projectId: string): PrincipalWithAvatar[] {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'agent.list',
    });
    return this.sqlite.listProjectAgents(projectId);
  }

  updateAgent(
    ctx: AuthContext,
    projectId: string,
    agentId: string,
    req: UpdateAgentInput,
  ): PrincipalWithAvatar {
    const { ownerRole } = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      isWrite: true,
      action: 'agent.update',
      targetType: 'agent',
      targetId: agentId,
    });

    const agent = this.sqlite.getPrincipalById(agentId);
    if (!agent || agent.kind !== 'agent' || agent.scope?.project_id !== projectId) {
      throw new AppError(404, 'agent_not_found', `Agent ${agentId} not found in project ${projectId}`);
    }

    // Only the sponsoring owner or a project owner can pause/revoke/modify an agent
    if (agent.owner_user_id !== ctx.principal.id && ownerRole !== 'owner') {
      throw new AppError(
        403,
        'not_agent_owner',
        'Only the agent sponsor or a project owner can modify this agent',
      );
    }

    // Revocation is permanent (sessions are revoked and the handle may be reused): forbid reactivation
    if (agent.status === 'revoked' && req.status && req.status !== 'revoked') {
      throw new AppError(
        409,
        'agent_revoked_immutable',
        `Agent @${agent.handle} has been permanently revoked and cannot be reactivated; register a new agent instead.`,
      );
    }

    const nextScope = req.scope
      ? {
          project_id: projectId,
          allow_paths: req.scope.allow_paths ?? agent.scope?.allow_paths ?? ['**'],
          deny_paths: req.scope.deny_paths ?? agent.scope?.deny_paths ?? [],
          ...(req.scope.allow_sections ?? agent.scope?.allow_sections
            ? { allow_sections: req.scope.allow_sections ?? agent.scope?.allow_sections }
            : {}),
          ...(req.scope.co_edit_branch ?? agent.scope?.co_edit_branch
            ? { co_edit_branch: req.scope.co_edit_branch ?? agent.scope?.co_edit_branch }
            : {}),
          can_trigger_webhooks:
            req.scope.can_trigger_webhooks ?? agent.scope?.can_trigger_webhooks ?? false,
          subscriptions: {
            mentions:
              req.scope.subscriptions?.mentions ?? agent.scope?.subscriptions?.mentions ?? true,
            topics: req.scope.subscriptions?.topics ?? agent.scope?.subscriptions?.topics ?? [],
            paths: req.scope.subscriptions?.paths ?? agent.scope?.subscriptions?.paths ?? [],
            compile_diagnostics:
              req.scope.subscriptions?.compile_diagnostics ??
              agent.scope?.subscriptions?.compile_diagnostics ??
              false,
          },
        }
      : undefined;

    const nextAvatarUrl =
      req.avatar_url !== undefined ? sanitizeAvatarUrl(req.avatar_url) : undefined;

    const updated = this.sqlite.updatePrincipal(agentId, {
      display_name: req.display_name?.trim() || undefined,
      avatar_color: req.avatar_color?.trim() || undefined,
      avatar_url: nextAvatarUrl,
      harness_hint: req.harness_hint,
      model_hint: req.model_hint,
      status: req.status,
      capability: req.capability,
      role_tag: req.role_tag,
      scope: nextScope,
    })!;

    if (req.status === 'revoked') {
      this.sqlite.revokeSessionsForPrincipal(agentId, new Date().toISOString());
      this.crdt.disconnectPrincipal(agentId);
      this.onPrincipalRevoked?.(agentId);
    }

    this.middleware.logAudit(ctx, projectId, 'agent.update', 'agent', agentId, {
      display_name: updated.display_name,
      avatar_color: updated.avatar_color,
      avatar_url: updated.avatar_url ?? null,
      harness_hint: updated.harness_hint ?? null,
      status: updated.status,
      capability: updated.capability,
    });
    this.eventBus.publish({
      projectId,
      type: 'agent.updated',
      actorPrincipalId: ctx.principal.id,
      payload: {
        agent_id: agentId,
        display_name: updated.display_name,
        avatar_color: updated.avatar_color,
        avatar_url: updated.avatar_url ?? null,
        harness_hint: updated.harness_hint ?? null,
        role_tag: updated.role_tag ?? null,
        status: updated.status,
        capability: updated.capability,
      },
    });
    return updated;
  }

  getAgentBudgetStatus(
    ctx: AuthContext,
    projectId: string,
    threadId?: string,
  ): {
    agent_status: Principal['status'];
    project_agents_paused: boolean;
    actions_remaining_hour: number;
    open_proposals: number;
    max_open_proposals: number;
    thread_turns_remaining?: number;
  } {
    const { project } = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'agent.budget',
    });

    const writesLastHour = this.sqlite.countAgentWritesLastHour(projectId, ctx.principal.id);
    const openProposals = this.sqlite.countOpenProposalsByAuthor(projectId, ctx.principal.id);
    let threadTurnsRemaining: number | undefined;
    if (threadId) {
      const thread = this.sqlite.getDiscussionThreadById(projectId, threadId);
      if (thread && this.isDiscussionVisibleTo(ctx, projectId, thread)) {
        threadTurnsRemaining = Math.max(
          0,
          thread.max_agent_turns_without_human - thread.agent_turns_since_human,
        );
      }
    }

    return {
      agent_status: ctx.principal.status,
      project_agents_paused: project.policy.agents_paused,
      actions_remaining_hour: Math.max(0, 40 - writesLastHour),
      open_proposals: openProposals,
      max_open_proposals: project.policy.max_open_proposals_per_agent,
      ...(threadTurnsRemaining !== undefined
        ? { thread_turns_remaining: threadTurnsRemaining }
        : {}),
    };
  }

  listActiveSoftLeases(
    ctx: AuthContext,
    projectId: string,
    filePath?: string,
  ): SoftLease[] {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'lease.list',
    });
    const cleanPath = filePath?.trim() ? normalizeRelativePath(filePath) : undefined;
    return this.sqlite.listActiveSoftLeases(projectId, cleanPath);
  }

  acquireSoftLease(
    ctx: AuthContext,
    projectId: string,
    req: AcquireSoftLeaseRequest,
  ): { lease: SoftLease; existing_leases: SoftLease[] } {
    const cleanPath = normalizeRelativePath(req.path);
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'proposer',
      isWrite: true,
      paths: [cleanPath],
      action: 'lease.acquire',
      targetType: 'lease',
      targetId: cleanPath,
    });

    const existing = this.sqlite.listActiveSoftLeases(projectId, cleanPath);
    const nowMs = Date.now();
    const lease: SoftLease = {
      lease_id: createPrefixedId('lse'),
      project_id: projectId,
      principal_id: ctx.principal.id,
      path: cleanPath,
      section_id: req.section_id ?? null,
      intent: req.intent,
      advisory_only: true,
      acquired_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + req.ttl_seconds * 1000).toISOString(),
    };
    this.sqlite.insertSoftLease(lease);

    this.eventBus.publish({
      projectId,
      type: 'lease.acquired',
      actorPrincipalId: ctx.principal.id,
      payload: { lease_id: lease.lease_id, path: cleanPath, section_id: lease.section_id },
    });

    return { lease, existing_leases: existing };
  }

  releaseSoftLease(ctx: AuthContext, projectId: string, leaseId: string): void {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'proposer',
      isWrite: true,
      action: 'lease.release',
      targetType: 'lease',
      targetId: leaseId,
    });
    this.sqlite.deleteSoftLease(projectId, leaseId);
    this.eventBus.publish({
      projectId,
      type: 'lease.released',
      actorPrincipalId: ctx.principal.id,
      payload: { lease_id: leaseId },
    });
  }

  // =========================================================================
  // Proposals & Two-Stage Merge
  // =========================================================================

  private isProposalVisibleToPrincipal(
    principalId: string,
    proposal: Pick<ProposalInternal, 'visibility' | 'owner_user_id' | 'author_principal_id'>,
  ): boolean {
    if (proposal.visibility === 'team_visible') return true;
    return principalId === proposal.owner_user_id || principalId === proposal.author_principal_id;
  }

  private assertProposalVisibleTo(ctx: AuthContext, proposal: ProposalInternal): void {
    if (this.isProposalVisibleToPrincipal(ctx.principal.id, proposal)) {
      return;
    }
    throw new AppError(404, 'proposal_not_found', `Proposal ${proposal.id} not found`);
  }

  private getProposalVisibilityScope(
    proposal: Pick<ProposalInternal, 'visibility' | 'owner_user_id' | 'author_principal_id'>,
  ): string[] | undefined {
    if (proposal.visibility !== 'owner_staged') return undefined;
    return Array.from(new Set([proposal.owner_user_id, proposal.author_principal_id]));
  }

  private getDiscussionVisibilityScope(
    projectId: string,
    thread: DiscussionThreadInternal,
    proposalMeta?: Map<
      string,
      {
        id: string;
        visibility: Proposal['visibility'];
        owner_user_id: string;
        author_principal_id: string;
      }
    >,
  ): string[] | undefined {
    // Derive discussion visibility strictly from its primary scoped proposal (`scope_type === 'proposal'`),
    // never from arbitrary `linked_proposal_ids`, so linking a private proposal never locks teams out of
    // public discussions or locks an agent out of its own synthesis thread.
    if (thread.scope_type !== 'proposal' || !thread.scope_ref) return undefined;
    const primary = proposalMeta
      ? proposalMeta.get(thread.scope_ref)
      : this.sqlite.getProposalById(projectId, thread.scope_ref);
    if (!primary || primary.visibility !== 'owner_staged') return undefined;
    return this.getProposalVisibilityScope(primary);
  }

  private filterVisibleProposalIds(
    ctx: AuthContext,
    projectId: string,
    proposalIds: string[],
    proposalMeta?: Map<
      string,
      {
        id: string;
        visibility: Proposal['visibility'];
        owner_user_id: string;
        author_principal_id: string;
      }
    >,
  ): string[] {
    if (!proposalIds || proposalIds.length === 0) return [];
    return proposalIds.filter((pid) => {
      const prop = proposalMeta ? proposalMeta.get(pid) : this.sqlite.getProposalById(projectId, pid);
      if (!prop) return true;
      return this.isProposalVisibleToPrincipal(ctx.principal.id, prop);
    });
  }

  private sanitizeSynthesisCardForCaller(
    ctx: AuthContext,
    projectId: string,
    card: DiscussionThreadInternal['synthesis_card'],
    proposalMeta?: Map<
      string,
      {
        id: string;
        visibility: Proposal['visibility'];
        owner_user_id: string;
        author_principal_id: string;
      }
    >,
  ): DiscussionThreadInternal['synthesis_card'] {
    if (!card) return card;
    const isVisible = (pid: string): boolean => {
      const prop = proposalMeta ? proposalMeta.get(pid) : this.sqlite.getProposalById(projectId, pid);
      if (!prop) return true;
      return this.isProposalVisibleToPrincipal(ctx.principal.id, prop);
    };
    return {
      ...card,
      linked_proposal_ids: (card.linked_proposal_ids ?? []).filter(isVisible),
      options: (card.options ?? []).map((opt) => ({
        ...opt,
        linked_proposal_id:
          opt.linked_proposal_id && isVisible(opt.linked_proposal_id)
            ? opt.linked_proposal_id
            : null,
      })),
    };
  }

  private sanitizeSynthesisCardForThreadScope(
    projectId: string,
    thread: DiscussionThreadInternal,
    card: DiscussionThreadInternal['synthesis_card'],
  ): DiscussionThreadInternal['synthesis_card'] {
    if (!card) return card;
    const allowed = (pid: string): boolean =>
      this.isProposalScopeAllowedInThread(projectId, thread, pid);
    return {
      ...card,
      linked_proposal_ids: (card.linked_proposal_ids ?? []).filter(allowed),
      options: (card.options ?? []).map((opt) => ({
        ...opt,
        linked_proposal_id:
          opt.linked_proposal_id && allowed(opt.linked_proposal_id)
            ? opt.linked_proposal_id
            : null,
      })),
    };
  }

  private isProposalScopeAllowedInThread(
    projectId: string,
    thread: DiscussionThreadInternal,
    proposalId: string,
  ): boolean {
    const prop = this.sqlite.getProposalById(projectId, proposalId);
    if (!prop) return true;
    return this.canLinkProposalScopeToThread(
      projectId,
      this.getProposalVisibilityScope(prop),
      thread,
    );
  }

  private sanitizeDiscussionForCaller(
    ctx: AuthContext,
    projectId: string,
    thread: DiscussionThreadInternal,
    proposalMeta?: Map<
      string,
      {
        id: string;
        visibility: Proposal['visibility'];
        owner_user_id: string;
        author_principal_id: string;
      }
    >,
  ): DiscussionThreadInternal {
    return {
      ...thread,
      linked_proposal_ids: this.filterVisibleProposalIds(
        ctx,
        projectId,
        thread.linked_proposal_ids ?? [],
        proposalMeta,
      ),
      synthesis_card: this.sanitizeSynthesisCardForCaller(
        ctx,
        projectId,
        thread.synthesis_card,
        proposalMeta,
      ),
    };
  }

  private sanitizeDiscussionMessageForCaller(
    ctx: AuthContext,
    projectId: string,
    message: DiscussionMessageInternal,
    proposalMeta?: Map<
      string,
      {
        id: string;
        visibility: Proposal['visibility'];
        owner_user_id: string;
        author_principal_id: string;
      }
    >,
  ): DiscussionMessageInternal {
    return {
      ...message,
      linked_proposal_ids: this.filterVisibleProposalIds(
        ctx,
        projectId,
        message.linked_proposal_ids ?? [],
        proposalMeta,
      ),
    };
  }

  private isDiscussionVisibleTo(
    ctx: AuthContext,
    projectId: string,
    thread: DiscussionThreadInternal,
    proposalMeta?: Map<
      string,
      {
        id: string;
        visibility: Proposal['visibility'];
        owner_user_id: string;
        author_principal_id: string;
      }
    >,
  ): boolean {
    const allowed = this.getDiscussionVisibilityScope(projectId, thread, proposalMeta);
    return !allowed || allowed.includes(ctx.principal.id);
  }

  private assertDiscussionVisibleTo(
    ctx: AuthContext,
    projectId: string,
    thread: DiscussionThreadInternal,
  ): void {
    if (!this.isDiscussionVisibleTo(ctx, projectId, thread)) {
      throw new AppError(404, 'discussion_not_found', `Discussion thread ${thread.id} not found`);
    }
  }

  private isCommentThreadVisibleTo(
    ctx: AuthContext,
    projectId: string,
    thread: Pick<CommentThread, 'proposal_id' | 'linked_proposal_id'>,
    proposalMeta?: Map<
      string,
      {
        id: string;
        visibility: Proposal['visibility'];
        owner_user_id: string;
        author_principal_id: string;
      }
    >,
  ): boolean {
    const propId = thread.proposal_id ?? thread.linked_proposal_id;
    if (!propId) return true;
    const prop = proposalMeta
      ? proposalMeta.get(propId)
      : this.sqlite.getProposalById(projectId, propId);
    if (!prop) return true;
    return this.isProposalVisibleToPrincipal(ctx.principal.id, prop);
  }

  private scopesEqual(a: string[] | undefined, b: string[] | undefined): boolean {
    if (a === undefined || b === undefined) return a === b;
    const setA = new Set(a);
    const setB = new Set(b);
    if (setA.size !== setB.size) return false;
    for (const id of setA) {
      if (!setB.has(id)) return false;
    }
    return true;
  }

  private getCommentThreadVisibilityScope(
    projectId: string,
    thread: Pick<CommentThread, 'proposal_id' | 'linked_proposal_id'>,
  ): string[] | undefined {
    const propId = thread.proposal_id ?? thread.linked_proposal_id;
    if (!propId) return undefined;
    const prop = this.sqlite.getProposalById(projectId, propId);
    if (!prop) return undefined;
    return this.getProposalVisibilityScope(prop);
  }

  listAuditEvents(ctx: AuthContext, projectId: string, limit = 200) {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'audit.list',
    });

    const proposalMeta = this.sqlite.listProposalVisibilityMeta(projectId);
    const invisibleProposalIds = new Set<string>();
    for (const p of proposalMeta.values()) {
      if (!this.isProposalVisibleToPrincipal(ctx.principal.id, p)) {
        invisibleProposalIds.add(p.id);
      }
    }

    const events = this.sqlite.listAuditEvents(projectId, limit);
    if (invisibleProposalIds.size === 0) return events;

    const needsDiscussionScan = events.some(
      (ev) => ev.target_type === 'discussion' || ev.target_type === 'discussion_message',
    );
    const invisibleDiscussionIds = new Set<string>();
    if (needsDiscussionScan) {
      for (const d of this.sqlite.listDiscussionThreads(projectId)) {
        if (!this.isDiscussionVisibleTo(ctx, projectId, d, proposalMeta)) {
          invisibleDiscussionIds.add(d.id);
        }
      }
    }

    const needsCommentScan = events.some((ev) => ev.target_type === 'comment_thread');
    const invisibleCommentIds = new Set<string>();
    if (needsCommentScan) {
      for (const c of this.sqlite.listCommentThreads(projectId)) {
        if (!this.isCommentThreadVisibleTo(ctx, projectId, c, proposalMeta)) {
          invisibleCommentIds.add(c.thread_id);
        }
      }
    }

    const needsBuildScan = events.some((ev) => ev.target_type === 'compile_report');
    const invisibleBuildIds = new Set<string>();
    if (needsBuildScan) {
      for (const rep of this.sqlite.listCompileReports(projectId, 200)) {
        if (
          rep.target.kind === 'proposal' &&
          rep.target.proposal_id &&
          invisibleProposalIds.has(rep.target.proposal_id)
        ) {
          invisibleBuildIds.add(rep.build_id);
        }
      }
    }

    return events.filter((ev) => {
      if (ev.target_type === 'proposal' && ev.target_id && invisibleProposalIds.has(ev.target_id)) {
        return false;
      }
      if (
        ev.target_type === 'discussion' &&
        ev.target_id &&
        invisibleDiscussionIds.has(ev.target_id)
      ) {
        return false;
      }
      if (
        ev.target_type === 'discussion_message' &&
        typeof ev.metadata?.thread_id === 'string' &&
        invisibleDiscussionIds.has(ev.metadata.thread_id)
      ) {
        return false;
      }
      if (
        ev.target_type === 'comment_thread' &&
        ev.target_id &&
        invisibleCommentIds.has(ev.target_id)
      ) {
        return false;
      }
      if (
        ev.target_type === 'compile_report' &&
        ev.target_id &&
        invisibleBuildIds.has(ev.target_id)
      ) {
        return false;
      }
      if (
        (typeof ev.metadata?.proposal_id === 'string' &&
          invisibleProposalIds.has(ev.metadata.proposal_id)) ||
        (typeof ev.metadata?.linked_proposal_id === 'string' &&
          invisibleProposalIds.has(ev.metadata.linked_proposal_id))
      ) {
        return false;
      }
      return true;
    });
  }

  private canLinkProposalScopeToThread(
    projectId: string,
    proposalVisibilityScope: string[] | undefined,
    thread: DiscussionThreadInternal,
  ): boolean {
    if (!proposalVisibilityScope) return true;
    // Never link a private `owner_staged` proposal into a team-visible discussion (or wider scope)
    const threadScope = this.getDiscussionVisibilityScope(projectId, thread);
    if (!threadScope) return false;
    return threadScope.every((id) => proposalVisibilityScope.includes(id));
  }

  getVisibleProposal(
    ctx: AuthContext,
    projectId: string,
    proposalId: string,
  ): ProposalInternal {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'proposal.read',
      targetType: 'proposal',
      targetId: proposalId,
    });
    const proposal = this.sqlite.getProposalById(projectId, proposalId);
    if (!proposal) {
      throw new AppError(404, 'proposal_not_found', `Proposal ${proposalId} not found`);
    }
    this.assertProposalVisibleTo(ctx, proposal);
    return proposal;
  }

  async listProposalRevisions(
    ctx: AuthContext,
    projectId: string,
    proposalId: string,
  ): Promise<ProposalRevisionListResponse> {
    const proposal = this.getVisibleProposal(ctx, projectId, proposalId);
    const { revisions, truncated } = await this.git.readProposalCommitChain(
      projectId,
      proposal.id,
      proposal.head_commit_oid,
      proposal.base_commit_oid,
      proposal.revision_number,
    );
    return {
      proposal_id: proposal.id,
      current_revision: proposal.revision_number,
      truncated,
      revisions,
    };
  }

  async getProposalRevisionDiff(
    ctx: AuthContext,
    projectId: string,
    proposalId: string,
    revisionNumber: number,
    compareTo: ProposalRevisionCompareMode = 'base',
  ): Promise<ProposalRevisionDiffResponse> {
    const proposal = this.getVisibleProposal(ctx, projectId, proposalId);
    const { revisions } = await this.git.readProposalCommitChain(
      projectId,
      proposal.id,
      proposal.head_commit_oid,
      proposal.base_commit_oid,
      proposal.revision_number,
    );
    const targetIdx = revisions.findIndex((r) => r.revision_number === revisionNumber);
    if (targetIdx === -1) {
      throw new AppError(
        404,
        'proposal_revision_not_found',
        `Revision v${revisionNumber} not found for proposal ${proposalId}`,
      );
    }

    const target = revisions[targetIdx];
    const prev = targetIdx > 0 ? revisions[targetIdx - 1] : null;
    const effectiveCompareTo: ProposalRevisionCompareMode =
      compareTo === 'prev' && prev !== null ? 'prev' : 'base';
    const comparedFromRevision =
      effectiveCompareTo === 'prev' && prev !== null ? prev.revision_number : null;
    const fromCommitOid =
      effectiveCompareTo === 'prev' && prev !== null ? prev.commit_oid : target.base_commit_oid;
    const toCommitOid = target.commit_oid;
    const needRebaseFilter = effectiveCompareTo === 'prev' && target.rebased && prev !== null;

    const [
      fromText,
      toText,
      fromTreeEntries,
      toTreeEntries,
      prevBaseText,
      currBaseText,
      prevBaseEntries,
      currBaseEntries,
    ] = await Promise.all([
      this.git.readAllTextFilesAtCommit(projectId, fromCommitOid),
      this.git.readAllTextFilesAtCommit(projectId, toCommitOid),
      this.git.listTreeEntriesWithMeta(projectId, fromCommitOid),
      this.git.listTreeEntriesWithMeta(projectId, toCommitOid),
      needRebaseFilter
        ? this.git.readAllTextFilesAtCommit(projectId, prev.base_commit_oid)
        : Promise.resolve(null),
      needRebaseFilter
        ? this.git.readAllTextFilesAtCommit(projectId, target.base_commit_oid)
        : Promise.resolve(null),
      needRebaseFilter
        ? this.git.listTreeEntriesWithMeta(projectId, prev.base_commit_oid)
        : Promise.resolve(null),
      needRebaseFilter
        ? this.git.listTreeEntriesWithMeta(projectId, target.base_commit_oid)
        : Promise.resolve(null),
    ]);

    const toEntryMap = (entries: GitTreeBlobEntry[] | null): Map<string, GitTreeBlobEntry> => {
      const map = new Map<string, GitTreeBlobEntry>();
      if (!entries) return map;
      for (const entry of entries) {
        map.set(entry.path, entry);
      }
      return map;
    };

    const fromEntryMap = toEntryMap(fromTreeEntries);
    const toEntryMapObj = toEntryMap(toTreeEntries);
    const prevBaseEntryMap = toEntryMap(prevBaseEntries);
    const currBaseEntryMap = toEntryMap(currBaseEntries);

    const knownBinaryPaths = new Set<string>();
    for (const f of this.sqlite.listDocumentFiles(projectId, true)) {
      if (f.kind === 'binary') {
        knownBinaryPaths.add(f.path);
      }
    }
    for (const a of proposal.proposed_assets ?? []) {
      knownBinaryPaths.add(a.path);
    }

    const candidatePaths = new Set<string>();
    for (const p of fromEntryMap.keys()) candidatePaths.add(p);
    for (const p of toEntryMapObj.keys()) candidatePaths.add(p);
    for (const p of Object.keys(fromText)) candidatePaths.add(p);
    for (const p of Object.keys(toText)) candidatePaths.add(p);

    const sortedPaths = Array.from(candidatePaths).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    const files: Record<string, ProposalRevisionTextFileDiff> = Object.create(null);
    const binaryChanges: ProposalRevisionBinaryChange[] = [];

    for (const filePath of sortedPaths) {
      const hasFromText = Object.prototype.hasOwnProperty.call(fromText, filePath);
      const hasToText = Object.prototype.hasOwnProperty.call(toText, filePath);
      const fromEntry = fromEntryMap.get(filePath);
      const toEntry = toEntryMapObj.get(filePath);
      const treatAsBinary =
        knownBinaryPaths.has(filePath) ||
        isBinaryCommitPath(filePath) ||
        ((fromEntry !== undefined || toEntry !== undefined) && !hasFromText && !hasToText);

      if (treatAsBinary) {
        const fromOid = fromEntry?.oid ?? null;
        const toOid = toEntry?.oid ?? null;
        if (fromOid === toOid) continue;
        if (needRebaseFilter) {
          const prevBaseOid = prevBaseEntryMap.get(filePath)?.oid ?? null;
          const currBaseOid = currBaseEntryMap.get(filePath)?.oid ?? null;
          if (fromOid === prevBaseOid && toOid === currBaseOid) continue;
        }
        const changeKind = !fromEntry ? 'added' : !toEntry ? 'deleted' : 'modified';
        binaryChanges.push({
          path: filePath,
          change_kind: changeKind,
          before_size: fromEntry ? fromEntry.size : null,
          after_size: toEntry ? toEntry.size : null,
        });
        continue;
      }

      const before = hasFromText ? fromText[filePath] : '';
      const after = hasToText ? toText[filePath] : '';
      if (before === after) continue;
      if (needRebaseFilter && prevBaseText && currBaseText) {
        const prevBaseVal = Object.prototype.hasOwnProperty.call(prevBaseText, filePath)
          ? prevBaseText[filePath]
          : '';
        const currBaseVal = Object.prototype.hasOwnProperty.call(currBaseText, filePath)
          ? currBaseText[filePath]
          : '';
        if (before === prevBaseVal && after === currBaseVal) continue;
      }
      const changeKind = !hasFromText ? 'added' : !hasToText ? 'deleted' : 'modified';
      files[filePath] = {
        before,
        after,
        change_kind: changeKind,
      };
    }

    return {
      proposal_id: proposal.id,
      revision_number: target.revision_number,
      current_revision: proposal.revision_number,
      compare_to: effectiveCompareTo,
      compared_from_revision: comparedFromRevision,
      from_commit_oid: fromCommitOid,
      to_commit_oid: toCommitOid,
      rebased: target.rebased,
      subject: target.subject,
      created_at: target.created_at,
      files,
      binary_changes: binaryChanges,
    };
  }

  listProposals(
    ctx: AuthContext,
    projectId: string,
    filters?: { status?: string; visibility?: string; author_principal_id?: string },
  ): ProposalListItem[] {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'proposal.list',
    });
    const all = this.sqlite.listProposals(projectId, filters);
    // Filter out owner_staged proposals from other collaborators (Sponsor-to-Share P7)
    // and attach O(1) cached merge-warning counts for open/draft proposals.
    return all
      .filter(
        (p) =>
          p.visibility === 'team_visible' ||
          p.owner_user_id === ctx.principal.id ||
          p.author_principal_id === ctx.principal.id,
      )
      .map((p): ProposalListItem => {
        if (p.status !== 'open' && p.status !== 'draft') {
          return p;
        }
        const evalSummary = this.mergeEngine.getLastEvaluationSummary(p.id);
        if (!evalSummary) {
          return p;
        }
        const blockingWarningCount = evalSummary.warnings.filter(
          (w) => w.severity === 'blocking',
        ).length;
        return {
          ...p,
          blocking_warning_count: blockingWarningCount,
          merge_warning_count: evalSummary.warnings.length,
        };
      });
  }

  async getProposalDetail(
    ctx: AuthContext,
    projectId: string,
    proposalId: string,
  ): Promise<ProposalDetailResponse> {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'proposal.read',
      targetType: 'proposal',
      targetId: proposalId,
    });

    const proposal = this.sqlite.getProposalById(projectId, proposalId);
    if (!proposal) {
      throw new AppError(404, 'proposal_not_found', `Proposal ${proposalId} not found`);
    }
    this.assertProposalVisibleTo(ctx, proposal);

    let conflicts: ConflictHunk[] = [];
    let resolvedFiles: Record<string, string> = {};
    let mergedHashes: Record<string, string> = {};
    let liveHeadOid: string | null = null;
    let liveHeadVector: Record<string, string> = {};
    let mergeWarnings: MergeWarning[] = [];
    let trackChangeOverlaps: TrackChangeOverlap[] = [];
    let evalBaseFiles: Record<string, string> | null = null;
    let evalProposedFiles: Record<string, string> | null = null;
    let evalLiveFiles: Record<string, string> | null = null;

    if (proposal.status === 'open' || proposal.status === 'draft') {
      const evaluation = await this.mergeEngine.evaluateProposal(projectId, proposalId, ctx.principal);
      conflicts = evaluation.conflicts;
      resolvedFiles = evaluation.resolvedFiles;
      mergedHashes = evaluation.mergedHashes;
      liveHeadOid = evaluation.liveHeadOid;
      liveHeadVector = evaluation.liveHeadVector;
      mergeWarnings = evaluation.warnings;
      trackChangeOverlaps = evaluation.trackChangeOverlaps;
      evalBaseFiles = evaluation.baseFiles;
      evalProposedFiles = evaluation.proposedFiles;
      evalLiveFiles = evaluation.liveFiles;
    } else {
      liveHeadOid = await this.git.resolveRef(projectId, CANONICAL_MAIN_REF);
      liveHeadVector = this.crdt.getProjectStateVectors(projectId);
    }

    const refreshed = this.sqlite.getProposalById(projectId, proposalId) ?? proposal;
    const currentFiles = evalLiveFiles ?? this.crdt.readAllCanonicalTextFiles(projectId);
    const assetPaths = new Set((refreshed.proposed_assets ?? []).map((a) => a.path));
    const binaryPaths = new Set(
      this.sqlite
        .listDocumentFiles(projectId, false)
        .filter((f) => f.kind === 'binary')
        .map((f) => f.path),
    );
    const files: Record<string, ProposalDetailFileEntry> = {};
    const conflictedFilePaths = new Set(conflicts.map((c) => c.file_path));
    const blockingWarningPaths = new Set(
      mergeWarnings.filter((w) => w.severity === 'blocking').map((w) => w.file_path),
    );

    for (const filePath of refreshed.files_touched) {
      if (assetPaths.has(filePath) || binaryPaths.has(filePath)) continue;
      const base =
        evalBaseFiles !== null
          ? (evalBaseFiles[filePath] ?? '')
          : ((await this.git.readFileAtCommit(projectId, refreshed.base_commit_oid, filePath)) ?? '');
      const proposed =
        evalProposedFiles !== null
          ? (evalProposedFiles[filePath] ?? '')
          : ((await this.git.readFileAtCommit(projectId, refreshed.head_commit_oid, filePath)) ?? '');
      const current = currentFiles[filePath] ?? base;
      const merged = resolvedFiles[filePath] ?? proposed;
      const mergedHash = mergedHashes[filePath] ?? sha256Hex(merged);
      files[filePath] = {
        base,
        proposed,
        current,
        merged,
        merged_hash: mergedHash,
        has_drift: base !== current,
        no_op_merge:
          !conflictedFilePaths.has(filePath) &&
          !blockingWarningPaths.has(filePath) &&
          merged === current,
      };
    }

    return {
      ...refreshed,
      proposed_assets: refreshed.proposed_assets ?? [],
      conflicts,
      files,
      live_head_oid: liveHeadOid,
      live_head_vector: liveHeadVector,
      merge_warnings: mergeWarnings,
      track_change_overlaps: trackChangeOverlaps,
    };
  }

  private async normalizeAndValidateProposedAssets(
    projectId: string,
    rawAssets: ProposalAsset[] | undefined,
    opts?: { isHumanCoEditor?: boolean },
  ): Promise<{ assets: ProposalAsset[]; buffers: Map<string, Buffer> }> {
    const byPath = new Map<string, ProposalAsset>();
    const buffers = new Map<string, Buffer>();
    const isHumanCoEditor = Boolean(opts?.isHumanCoEditor);

    for (const asset of rawAssets ?? []) {
      const cleanPath = normalizeRelativePath(asset.path);
      const extLower = path.posix.extname(cleanPath).toLowerCase();
      if (BLOCKED_BINARY_TEX_CONFIG_EXTS.has(extLower)) {
        throw new AppError(
          403,
          'disallowed_binary_extension',
          `TeX or text source extension '${extLower}' cannot be proposed as a binary asset`,
        );
      }
      if (!isHumanCoEditor && !ALLOWED_AGENT_BINARY_EXTS.has(extLower)) {
        throw new AppError(
          403,
          'disallowed_binary_extension',
          `Agents may only propose binary assets with safe extensions (${Array.from(ALLOWED_AGENT_BINARY_EXTS).join(', ')}); got '${extLower || '(none)'}'`,
        );
      }
      const action = asset.action ?? 'upsert';
      if (action === 'delete') {
        const existingCanonical = this.sqlite.getActiveDocumentFileByPath(projectId, cleanPath);
        if (existingCanonical && existingCanonical.kind !== 'binary') {
          throw new AppError(
            403,
            'disallowed_binary_extension',
            `Cannot delete non-binary canonical file '${cleanPath}' via proposed binary assets`,
          );
        }
        // If this path does not exist on canonical main, deleting it simply withdraws any
        // prior uncommitted upsert in this proposal rather than leaving a no-op delete entry.
        if (!existingCanonical) {
          byPath.delete(cleanPath);
          buffers.delete(cleanPath);
          continue;
        }
      }
      const normalized: ProposalAsset = {
        path: cleanPath,
        blob_sha256: asset.blob_sha256.toLowerCase(),
        mime_type: asset.mime_type,
        size_bytes: asset.size_bytes,
        action,
      };
      if (action === 'upsert') {
        if (!this.sqlite.hasProjectBlob(projectId, normalized.blob_sha256)) {
          throw new AppError(
            404,
            'blob_not_found',
            `Blob ${normalized.blob_sha256} for proposed asset '${cleanPath}' not found`,
            { path: cleanPath, blob_sha256: normalized.blob_sha256 },
          );
        }
        const buf = await this.blobs.get(normalized.blob_sha256);
        if (!buf) {
          throw new AppError(
            404,
            'blob_not_found',
            `Blob ${normalized.blob_sha256} for proposed asset '${cleanPath}' not found`,
            { path: cleanPath, blob_sha256: normalized.blob_sha256 },
          );
        }
        normalized.size_bytes = buf.length;
        buffers.set(cleanPath, buf);
      } else {
        normalized.size_bytes = 0;
        buffers.delete(cleanPath);
      }
      byPath.set(cleanPath, normalized);
    }

    return {
      assets: Array.from(byPath.values()),
      buffers,
    };
  }

  async createProposal(
    ctx: AuthContext,
    projectId: string,
    req: CreateProposalRequest,
  ): Promise<ProposalInternal> {
    if (req.idempotency_key) {
      const cached = this.sqlite.getIdempotentResponse<ProposalInternal>(
        projectId,
        ctx.principal.id,
        `create_proposal:${req.idempotency_key}`,
      );
      if (cached) return cached;
    }

    // Validate mandatory rationale (`422`)
    this.middleware.assertRationalePresent(ctx, projectId, req.rationale);

    const edits = req.edits ?? [];
    const rawAssets = req.assets ?? [];
    if (edits.length === 0 && rawAssets.length === 0) {
      throw new AppError(
        400,
        'invalid_proposal_edit',
        'Proposal must include at least one file edit or proposed asset',
      );
    }

    const textTouchedPaths = edits.map((e) => normalizeRelativePath(e.path));
    const assetTouchedPaths = rawAssets.map((a) => normalizeRelativePath(a.path));
    const allTouchedPaths = Array.from(new Set([...textTouchedPaths, ...assetTouchedPaths]));

    const access = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'proposer',
      isWrite: true,
      paths: allTouchedPaths,
      action: 'proposal.create',
      targetType: 'proposal',
    });
    const { project } = access;
    const isHumanCoEditor =
      ctx.principal.kind === 'human' && capabilityAtLeast(access.effectiveCapability, 'co-editor');

    // Enforce max_open_proposals cap (default 5 per agent)
    this.middleware.assertOpenProposalCap(ctx, project);

    // Validate all proposed binary asset blobs exist in BlobStore and belong to this project before committing proposal ref
    const { assets: proposedAssets, buffers: assetBuffers } =
      await this.normalizeAndValidateProposedAssets(projectId, rawAssets, { isHumanCoEditor });
    const assetPathSet = new Set(proposedAssets.map((a) => a.path));

    // Ensure canonical live CRDT is materialized in Git before branching
    const snapAuthor =
      ctx.principal.kind === 'human'
        ? ctx.principal
        : (this.sqlite.getPrincipalById(ctx.principal.owner_user_id!) ?? ctx.principal);
    const liveHeadRev = await this.crdt.snapshotToGit(projectId, {
      kind: 'auto',
      summary: 'Auto-snapshot before proposal branch',
      authorPrincipal: snapAuthor,
    });

    const activeFiles = this.sqlite.listDocumentFiles(projectId, false);
    const fileByPath = new Map(activeFiles.map((f) => [f.path, f]));
    const fileIdByPath = new Map(activeFiles.map((f) => [f.path, f.id]));
    const binaryPathSet = new Set([
      ...activeFiles.filter((f) => f.kind === 'binary').map((f) => f.path),
      ...assetPathSet,
    ]);

    const rawLiveFiles = await this.git.readAllTextFilesAtCommit(projectId, liveHeadRev.git_commit_oid);
    const liveFiles: Record<string, string> = {};
    for (const [p, content] of Object.entries(rawLiveFiles)) {
      if (!binaryPathSet.has(p)) {
        liveFiles[p] = content;
      }
    }

    // Enforce causal anchoring: never silently anchor full-file `new_content` (or empty-expected_text hunks)
    // on existing files to `liveHeadRev`, which would erase concurrent human edits!
    // On MCP, require `base_revision_id` for ANY edit to an existing file (post-authorization!).
    if (!req.base_revision_id) {
      const requireBaseForAnyExistingEdit =
        ctx.adapter === 'mcp_http' || ctx.adapter === 'mcp_stdio';
      for (const edit of edits) {
        const cleanPath = normalizeRelativePath(edit.path);
        const existsOnMain = Object.prototype.hasOwnProperty.call(liveFiles, cleanPath);
        if (!existsOnMain) continue;
        const usesFullContent = edit.new_content !== undefined;
        const usesUnanchoredHunk = Boolean(
          edit.hunks && edit.hunks.some((h) => h.expected_text.length === 0),
        );
        if (requireBaseForAnyExistingEdit || usesFullContent || usesUnanchoredHunk) {
          throw new AppError(
            422,
            'missing_base_revision',
            `Missing base_revision_id / base_rev_id for edit to existing file '${cleanPath}'. Pass rev_id from read_document so concurrent human edits are never overwritten.`,
            { path: cleanPath, current_rev_id: liveHeadRev.id },
          );
        }
      }
    }

    const ownerUserId =
      ctx.principal.kind === 'agent' ? ctx.principal.owner_user_id! : ctx.principal.id;
    const visibility = req.visibility ?? project.policy.default_proposal_visibility;
    const privateProposalScope =
      visibility === 'owner_staged'
        ? Array.from(new Set([ownerUserId, ctx.principal.id]))
        : undefined;

    const explicitLinkedDiscussionId = req.linked_discussion_id?.trim() || null;
    if (explicitLinkedDiscussionId) {
      const linkedThread = this.sqlite.getDiscussionThreadById(
        projectId,
        explicitLinkedDiscussionId,
      );
      if (!linkedThread) {
        throw new AppError(
          404,
          'discussion_not_found',
          `Discussion thread ${explicitLinkedDiscussionId} not found`,
        );
      }
      this.assertDiscussionVisibleTo(ctx, projectId, linkedThread);
      if (!this.canLinkProposalScopeToThread(projectId, privateProposalScope, linkedThread)) {
        throw new AppError(
          403,
          'private_proposal_link_forbidden',
          'Cannot link a private owner_staged proposal into a team-visible discussion; share the proposal first.',
        );
      }
    }

    const explicitLinkedCommentId = req.linked_comment_id?.trim() || null;
    let linkedCommentThread: CommentThread | null = null;
    if (explicitLinkedCommentId) {
      const foundComment = this.sqlite.getCommentThreadById(projectId, explicitLinkedCommentId);
      if (!foundComment || !this.isCommentThreadVisibleTo(ctx, projectId, foundComment)) {
        throw new AppError(
          404,
          'comment_thread_not_found',
          `Comment thread ${explicitLinkedCommentId} not found`,
        );
      }
      const commentScope = this.getCommentThreadVisibilityScope(projectId, foundComment);
      if (visibility === 'team_visible' && commentScope !== undefined) {
        throw new AppError(
          403,
          'private_proposal_link_forbidden',
          'Cannot link a team-visible proposal to a private owner_staged comment thread; share the private proposal first.',
        );
      }
      linkedCommentThread = foundComment;
    }

    let baseRev = liveHeadRev;
    if (req.base_revision_id) {
      const found =
        this.sqlite.getRevisionById(projectId, req.base_revision_id) ??
        this.sqlite.getRevisionByOid(projectId, req.base_revision_id);
      if (!found) {
        throw new AppError(404, 'base_revision_not_found', `Base revision ${req.base_revision_id} not found`);
      }
      baseRev = found;
    }

    const rawBaseFiles =
      baseRev.git_commit_oid === liveHeadRev.git_commit_oid
        ? rawLiveFiles
        : await this.git.readAllTextFilesAtCommit(projectId, baseRev.git_commit_oid);
    const baseFiles: Record<string, string> = {};
    for (const [p, content] of Object.entries(rawBaseFiles)) {
      if (!binaryPathSet.has(p)) {
        baseFiles[p] = content;
      }
    }

    // Optional per-file base ETag defense-in-depth verification
    // Accepts both the 16-char quoted ETag returned by `read_document` and full 64-char SHA-256 hex digests.
    if (req.base_etags) {
      for (const [rawPath, expectedRaw] of Object.entries(req.base_etags)) {
        const cleanPath = normalizeRelativePath(rawPath);
        const expectedHex = expectedRaw.trim().replace(/^W\//i, '').replace(/^"|"$/g, '').toLowerCase();
        if (!expectedHex || !/^[0-9a-f]{16}([0-9a-f]{48})?$/.test(expectedHex)) {
          throw new AppError(
            400,
            'invalid_base_etag',
            `Invalid or empty base ETag '${expectedRaw}' for '${cleanPath}'. Pass the exact ETag returned by read_document (16- or 64-character hex digest).`,
            { path: cleanPath, expected_etag: expectedRaw },
          );
        }
        const actualFullHex = sha256Hex(baseFiles[cleanPath] ?? '').toLowerCase();
        const actualShortHex = actualFullHex.slice(0, 16);
        if (expectedHex !== actualFullHex && expectedHex !== actualShortHex) {
          throw new AppError(
            409,
            'base_etag_mismatch',
            `Base ETag mismatch for '${cleanPath}' at revision ${baseRev.id}`,
            {
              path: cleanPath,
              base_rev_id: baseRev.id,
              expected_etag: expectedRaw,
              actual_etag: `"${actualShortHex}"`,
            },
          );
        }
      }
    }

    const seenEditPaths = new Set<string>();
    for (const edit of edits) {
      const cleanPath = normalizeRelativePath(edit.path);
      if (seenEditPaths.has(cleanPath)) {
        throw new AppError(
          400,
          'duplicate_edit_path',
          `Duplicate file path '${cleanPath}' in proposal edits. Combine changes to the same file into a single edit entry.`,
          { path: cleanPath },
        );
      }
      seenEditPaths.add(cleanPath);
    }

    const proposedFiles: Record<string, string> = { ...baseFiles };

    for (const edit of edits) {
      const cleanPath = normalizeRelativePath(edit.path);
      const baseText = baseFiles[cleanPath] ?? '';
      proposedFiles[cleanPath] = applyFileEditSpec(baseText, { ...edit, path: cleanPath });
    }

    const uniqueTextTouchedPaths = Array.from(
      new Set(textTouchedPaths.filter((p) => !assetPathSet.has(p))),
    );

    // Pre-submission conflict policy (`reject_on_conflict` default on MCP):
    // evaluate candidate 3-way merge + structural guards BEFORE persisting any Git ref or SQLite row!
    if (
      req.conflict_policy === 'reject_on_conflict' &&
      baseRev.git_commit_oid !== liveHeadRev.git_commit_oid &&
      uniqueTextTouchedPaths.length > 0
    ) {
      const cand = this.mergeEngine.evaluateCandidateFiles({
        projectId,
        proposalId: 'prp_candidate',
        baseFiles,
        liveFiles,
        proposedFiles,
        touchedPaths: uniqueTextTouchedPaths,
        fileIdByPath,
        baseDiffersFromLiveHead: true,
      });
      const blockingWarnings = cand.warnings.filter((w) => w.severity === 'blocking');
      const adjacentWarnings = cand.warnings.filter((w) => w.kind === 'adjacent_sentence_coedit');
      if (cand.conflicts.length > 0 || blockingWarnings.length > 0 || adjacentWarnings.length > 0) {
        const currentEtags: Record<string, string> = {};
        for (const p of uniqueTextTouchedPaths) {
          currentEtags[p] = `"${sha256Hex(liveFiles[p] ?? '').slice(0, 16)}"`;
        }
        const escalationReasons = Array.from(
          new Set([
            ...(cand.conflicts.length > 0 ? ['same_sentence_conflict'] : []),
            ...blockingWarnings.map((w) => w.kind),
            ...adjacentWarnings.map((w) => w.kind),
          ]),
        );
        throw new AppError(
          409,
          'stale_base_conflict',
          `${uniqueTextTouchedPaths.join(', ')} changed in an overlapping or adjacent region since ${baseRev.id}. Re-read with read_document and reconcile against ${liveHeadRev.id}, or pass conflict_policy: 'stage_with_conflicts'.`,
          {
            base_rev_id: baseRev.id,
            current_rev_id: liveHeadRev.id,
            current_etags: currentEtags,
            escalation_reasons: escalationReasons,
            conflicts: cand.conflicts,
            warnings: cand.warnings,
          },
        );
      }
    }

    // Diff oscillation guard: include both text edits and proposed asset digests in contentHash
    const hashInputs: Record<string, string> = { ...proposedFiles };
    for (const asset of proposedAssets) {
      hashInputs[`__asset__:${asset.path}`] = `${asset.action}:${asset.blob_sha256}`;
    }
    const contentHash = normalizeContentHash(hashInputs);
    if (ctx.principal.kind === 'agent') {
      const priorRejected = this.sqlite.findRejectedProposalByContentHash(projectId, contentHash);
      if (priorRejected) {
        this.middleware.logAudit(ctx, projectId, 'denied.edit_oscillation', 'proposal', priorRejected.id, {
          content_hash: contentHash,
        });
        throw new AppError(
          409,
          'edit_oscillation_detected',
          `Proposed edits match previously rejected proposal ${priorRejected.id}`,
          { rejected_proposal_id: priorRejected.id },
        );
      }
    }

    const proposalId = createPrefixedId('prp');
    const gitRef = proposalGitRef(proposalId);

    // Build proposal Git tree: text files + canonical binary blobs + isolated proposed_assets
    // (NEVER inserting proposed_assets into canonical document_files!)
    const treeInput: Record<string, string | Buffer> = { ...proposedFiles };
    for (const f of activeFiles) {
      if (f.kind === 'binary' && f.blob_sha256) {
        const blobData = await this.blobs.get(f.blob_sha256);
        if (blobData) treeInput[f.path] = blobData;
      }
    }
    for (const asset of proposedAssets) {
      if (asset.action === 'upsert') {
        const buf = assetBuffers.get(asset.path);
        if (buf) treeInput[asset.path] = buf;
      } else if (asset.action === 'delete') {
        delete treeInput[asset.path];
      }
    }

    const treeOid = await this.git.writeTreeFromFiles(projectId, treeInput);
    const headCommitOid = await this.git.commitTree(projectId, {
      treeOid,
      parents: [baseRev.git_commit_oid],
      message: `${req.title}\n\n${req.rationale}`,
      authorName: ctx.principal.display_name,
      authorEmail: `${ctx.principal.handle}@colatex.local`,
      trailers: {
        'Proposal-Id': proposalId,
        ...(ctx.principal.kind === 'agent'
          ? {
              'Proposed-by-Agent': `${ctx.principal.display_name} (@${ctx.principal.handle})`,
              'Agent-Owner': ctx.principal.owner_user_id ?? undefined,
              'Agent-Harness': ctx.principal.harness_hint ?? undefined,
            }
          : {}),
      },
    });
    await this.git.updateRef(projectId, gitRef, headCommitOid);

    const badges = computeVerificationBadges(baseFiles, proposedFiles, null);
    const now = new Date().toISOString();

    const isSameOwnerRevokedPredecessor = (old: ProposalInternal): boolean => {
      if (ctx.principal.kind !== 'agent') return false;
      if (old.owner_user_id !== ownerUserId) return false;
      const oldAuthor = this.sqlite.getPrincipalById(old.author_principal_id);
      return Boolean(oldAuthor && oldAuthor.kind === 'agent' && oldAuthor.status === 'revoked');
    };

    // Resolve & normalize `supersedes_proposal_ids` (supporting unique >=10-char short prefixes)
    // Strictly enforce visibility on BOTH exact-ID and prefix matches so callers can never probe
    // or inherit metadata from another user's private `owner_staged` proposal.
    const rawSupersedes = req.supersedes_proposal_ids ?? [];
    const normalizedSupersedesIds: string[] = [];
    let cachedProjectProposals: ProposalInternal[] | null = null;
    for (const rawId of rawSupersedes) {
      const trimmed = rawId.trim();
      if (!trimmed || trimmed === proposalId) continue;
      let resolvedId: string | null = null;
      const exact = this.sqlite.getProposalById(projectId, trimmed);
      if (exact) {
        if (
          this.isProposalVisibleToPrincipal(ctx.principal.id, exact) ||
          isSameOwnerRevokedPredecessor(exact)
        ) {
          resolvedId = exact.id;
        }
      } else if (trimmed.length >= 10) {
        if (!cachedProjectProposals) {
          cachedProjectProposals = this.sqlite.listProposals(projectId);
        }
        const matches = cachedProjectProposals.filter(
          (p) =>
            p.id.startsWith(trimmed) &&
            (this.isProposalVisibleToPrincipal(ctx.principal.id, p) ||
              isSameOwnerRevokedPredecessor(p)),
        );
        if (matches.length === 1) {
          resolvedId = matches[0].id;
        } else if (matches.length > 1) {
          const openMatches = matches.filter((p) => p.status === 'open' || p.status === 'draft');
          if (openMatches.length === 1) {
            resolvedId = openMatches[0].id;
          }
        }
      }
      if (resolvedId && !normalizedSupersedesIds.includes(resolvedId)) {
        normalizedSupersedesIds.push(resolvedId);
      }
    }

    const canAutoLinkThread = (thread: DiscussionThreadInternal): boolean => {
      if (!this.isDiscussionVisibleTo(ctx, projectId, thread)) return false;
      return this.canLinkProposalScopeToThread(projectId, privateProposalScope, thread);
    };

    // Resolve effective linked_discussion_id:
    // (a) explicit param, (b) inherited from superseded proposals, (c) GitHub-style `dsc_...`
    // references parsed from rationale/description_md (strictly enforcing visibility & owner_staged privacy).
    let effectiveLinkedDiscussionId: string | null = explicitLinkedDiscussionId;
    if (!effectiveLinkedDiscussionId && normalizedSupersedesIds.length > 0) {
      for (const supId of normalizedSupersedesIds) {
        const old = this.sqlite.getProposalById(projectId, supId);
        if (!old) continue;
        const candidateThread =
          (old.linked_discussion_id
            ? this.sqlite.getDiscussionThreadById(projectId, old.linked_discussion_id)
            : null) ?? this.sqlite.findDiscussionThreadForProposal(projectId, old.id);
        if (candidateThread && canAutoLinkThread(candidateThread)) {
          effectiveLinkedDiscussionId = candidateThread.id;
          break;
        }
      }
    }

    if (!effectiveLinkedDiscussionId) {
      const referencedCandidates = extractReferencedDiscussionIds(
        `${req.rationale}\n${req.description_md ?? ''}`,
      );
      if (referencedCandidates.length > 0) {
        let cachedProjectThreads: DiscussionThreadInternal[] | null = null;
        const resolvedThreads: DiscussionThreadInternal[] = [];
        const seenResolvedIds = new Set<string>();
        for (const cand of referencedCandidates) {
          let resolved: DiscussionThreadInternal | null = null;
          const exact = this.sqlite.getDiscussionThreadById(projectId, cand);
          if (exact) {
            if (canAutoLinkThread(exact)) {
              resolved = exact;
            }
          } else if (cand.length >= 10) {
            if (!cachedProjectThreads) {
              cachedProjectThreads = this.sqlite.listDiscussionThreads(projectId);
            }
            const matches = cachedProjectThreads.filter(
              (t) => t.id.startsWith(cand) && canAutoLinkThread(t),
            );
            if (matches.length === 1) {
              resolved = matches[0];
            } else if (matches.length > 1) {
              const openMatches = matches.filter(
                (t) => t.status === 'open' && t.stage !== 'closed',
              );
              if (openMatches.length === 1) {
                resolved = openMatches[0];
              }
            }
          }
          if (resolved && !seenResolvedIds.has(resolved.id)) {
            seenResolvedIds.add(resolved.id);
            resolvedThreads.push(resolved);
          }
        }

        const preferred =
          resolvedThreads.find((t) => t.status === 'open' && t.stage !== 'closed') ??
          resolvedThreads[0];
        if (preferred) {
          effectiveLinkedDiscussionId = preferred.id;
        }
      }
    }

    const proposal: ProposalInternal = {
      id: proposalId,
      project_id: projectId,
      title: req.title,
      rationale: req.rationale.trim(),
      description_md: req.description_md ?? '',
      git_ref: gitRef,
      revision_number: 1,
      base_revision_id: baseRev.id,
      base_commit_oid: baseRev.git_commit_oid,
      head_commit_oid: headCommitOid,
      author_principal_id: ctx.principal.id,
      owner_user_id: ownerUserId,
      visibility,
      status: 'open',
      mergeability: 'unknown',
      verification_badges: badges,
      evaluated_against_head_oid: null,
      supersedes_proposal_ids: normalizedSupersedesIds,
      superseded_by_proposal_id: null,
      merged_revision_id: null,
      merged_by_principal_id: null,
      linked_discussion_id: effectiveLinkedDiscussionId,
      linked_comment_id: explicitLinkedCommentId,
      files_touched: allTouchedPaths,
      proposed_assets: proposedAssets,
      content_hash: contentHash,
      created_at: now,
      updated_at: now,
    };

    this.sqlite.insertProposal(proposal);

    if (linkedCommentThread && !linkedCommentThread.linked_proposal_id) {
      const commentScope = this.getCommentThreadVisibilityScope(projectId, linkedCommentThread);
      const proposalScope = this.getProposalVisibilityScope(proposal);
      if (this.scopesEqual(commentScope, proposalScope)) {
        this.sqlite.updateCommentThread(projectId, linkedCommentThread.thread_id, {
          linked_proposal_id: proposalId,
          updated_at: now,
        });
        const commentVisibleTo = this.getCommentThreadVisibilityScope(projectId, {
          proposal_id: linkedCommentThread.proposal_id,
          linked_proposal_id: proposalId,
        });
        this.eventBus.publish({
          projectId,
          type: 'comment.updated',
          actorPrincipalId: ctx.principal.id,
          payload: {
            thread_id: linkedCommentThread.thread_id,
            linked_proposal_id: proposalId,
            ...(commentVisibleTo ? { visible_to_principal_ids: commentVisibleTo } : {}),
          },
        });
      }
    }

    // Immediately mark superseded open/draft proposals by the same author, by a human superseding
    // their own / owned-agent proposal, or by a newly registered agent replacing a revoked
    // predecessor agent owned by the same user. Competing active-author proposals stay open until merge.
    for (const supId of proposal.supersedes_proposal_ids) {
      if (supId === proposalId) continue;
      const old = this.sqlite.getProposalById(projectId, supId);
      if (!old || (old.status !== 'open' && old.status !== 'draft')) continue;
      const canSupersedeImmediately =
        old.author_principal_id === ctx.principal.id ||
        (ctx.principal.kind === 'human' && old.owner_user_id === ctx.principal.id) ||
        isSameOwnerRevokedPredecessor(old);
      if (!canSupersedeImmediately) continue;

      this.sqlite.updateProposal(projectId, old.id, {
        status: 'superseded',
        superseded_by_proposal_id: proposalId,
        updated_at: now,
      });
      this.triggerProposalCleanup(projectId, old.id);

      const oldVisibleTo =
        old.visibility === 'owner_staged'
          ? Array.from(new Set([old.owner_user_id, old.author_principal_id]))
          : undefined;
      this.eventBus.publish({
        projectId,
        type: 'proposal.updated',
        actorPrincipalId: ctx.principal.id,
        payload: {
          proposal_id: old.id,
          title: old.title,
          revision_number: old.revision_number,
          status: 'superseded',
          superseded_by_proposal_id: proposalId,
          mergeability: old.mergeability,
          ...(oldVisibleTo ? { visible_to_principal_ids: oldVisibleTo } : {}),
        },
      });
    }

    if (effectiveLinkedDiscussionId) {
      this.sqlite.addLinkedProposalToDiscussion(projectId, effectiveLinkedDiscussionId, proposalId);
      const linkedThread = this.sqlite.getDiscussionThreadById(
        projectId,
        effectiveLinkedDiscussionId,
      );
      const threadVisibleTo = linkedThread
        ? this.getDiscussionVisibilityScope(projectId, linkedThread)
        : undefined;
      const proposalVisibleTo = this.getProposalVisibilityScope(proposal);
      let eventVisibleTo: string[] | undefined = threadVisibleTo;
      if (proposalVisibleTo) {
        eventVisibleTo = eventVisibleTo
          ? eventVisibleTo.filter((id) => proposalVisibleTo.includes(id))
          : proposalVisibleTo;
      }
      this.eventBus.publish({
        projectId,
        type: 'discussion.updated',
        actorPrincipalId: ctx.principal.id,
        payload: {
          thread_id: effectiveLinkedDiscussionId,
          linked_proposal_id: proposalId,
          ...(eventVisibleTo ? { visible_to_principal_ids: eventVisibleTo } : {}),
        },
      });
    }

    // Compute and store proposal hunks for text files with CRDT relative anchors
    const hunks: ProposalHunk[] = [];
    for (const filePath of Array.from(new Set(textTouchedPaths))) {
      if (assetPathSet.has(filePath)) continue;
      const docFile = fileByPath.get(filePath);
      const fileId = docFile?.id ?? filePath;
      const fileHunks = computeSimpleFileHunks(
        proposalId,
        fileId,
        filePath,
        baseFiles[filePath] ?? '',
        proposedFiles[filePath] ?? '',
      );
      if (docFile && docFile.kind === 'text') {
        const liveText = this.crdt.getFileText(projectId, docFile.id);
        for (const h of fileHunks) {
          const bounds = computeQuoteBoundsInText(liveText, h.base_text, h.start_line, h.end_line);
          const rel = this.crdt.computeRelativeAnchor(
            projectId,
            docFile.id,
            bounds.startIdx,
            bounds.endIdx,
          );
          h.base_start_relpos = rel.startRelPos;
          h.base_end_relpos = rel.endRelPos;
        }
      }
      hunks.push(...fileHunks);
    }
    this.sqlite.replaceProposalHunks(proposalId, hunks);

    // Run Two-Stage evaluation immediately so mergeability & clashes are accurate on return
    await this.mergeEngine.evaluateProposal(projectId, proposalId, snapAuthor);
    const finalProposal = this.sqlite.getProposalById(projectId, proposalId)!;

    this.middleware.logAudit(ctx, projectId, 'proposal.create', 'proposal', proposalId, {
      title: proposal.title,
      files_touched: proposal.files_touched,
      proposed_assets: proposedAssets.map((a) => ({ path: a.path, action: a.action })),
      mergeability: finalProposal.mergeability,
      visibility: finalProposal.visibility,
    });
    const stagedVisibleTo =
      finalProposal.visibility === 'owner_staged'
        ? Array.from(new Set([finalProposal.owner_user_id, finalProposal.author_principal_id]))
        : undefined;
    this.eventBus.publish({
      projectId,
      type: 'proposal.created',
      actorPrincipalId: ctx.principal.id,
      payload: {
        proposal_id: proposalId,
        title: proposal.title,
        rationale: proposal.rationale,
        mergeability: finalProposal.mergeability,
        visibility: finalProposal.visibility,
        files_touched: finalProposal.files_touched,
        proposed_assets: finalProposal.proposed_assets ?? [],
        ...(stagedVisibleTo ? { visible_to_principal_ids: stagedVisibleTo } : {}),
      },
    });

    if (req.idempotency_key) {
      this.sqlite.saveIdempotentResponse(
        projectId,
        ctx.principal.id,
        `create_proposal:${req.idempotency_key}`,
        finalProposal,
      );
    }

    return finalProposal;
  }

  async updateProposal(
    ctx: AuthContext,
    projectId: string,
    proposalId: string,
    req: UpdateProposalRequest,
    options?: { replaceSnapshot?: boolean },
  ): Promise<ProposalInternal> {
    if (req.idempotency_key) {
      const cached = this.sqlite.getIdempotentResponse<ProposalInternal>(
        projectId,
        ctx.principal.id,
        `update_proposal:${proposalId}:${req.idempotency_key}`,
      );
      if (cached) return cached;
    }

    const editPaths = req.edits?.map((e) => normalizeRelativePath(e.path)) ?? [];
    const seenUpdateEditPaths = new Set<string>();
    for (const cleanPath of editPaths) {
      if (seenUpdateEditPaths.has(cleanPath)) {
        throw new AppError(
          400,
          'duplicate_edit_path',
          `Duplicate file path '${cleanPath}' in proposal update edits. Combine changes to the same file into a single edit entry.`,
          { path: cleanPath },
        );
      }
      seenUpdateEditPaths.add(cleanPath);
    }
    const assetPaths = req.assets?.map((a) => normalizeRelativePath(a.path)) ?? [];
    const touchedPaths = Array.from(new Set([...editPaths, ...assetPaths]));

    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'proposer',
      isWrite: true,
      paths: touchedPaths,
      action: 'proposal.update',
      targetType: 'proposal',
      targetId: proposalId,
    });

    const existing = this.sqlite.getProposalById(projectId, proposalId);
    if (!existing) {
      throw new AppError(404, 'proposal_not_found', `Proposal ${proposalId} not found`);
    }
    this.assertProposalVisibleTo(ctx, existing);

    // Agents may only mutate their own proposals; humans who own the agent or are editors can withdraw
    if (ctx.principal.kind === 'agent' && existing.author_principal_id !== ctx.principal.id) {
      throw new AppError(
        403,
        'not_proposal_author',
        'Agents may only update their own proposals. Create a new proposal with supersedes_proposal_ids instead.',
      );
    }

    if (existing.status === 'merged' || existing.status === 'superseded') {
      throw new AppError(
        409,
        'proposal_immutable',
        `Proposal ${proposalId} is '${existing.status}' and cannot be updated`,
      );
    }
    if (existing.status === 'rejected' || existing.status === 'withdrawn') {
      throw new AppError(
        409,
        'proposal_not_editable',
        `Proposal ${proposalId} is '${existing.status}' and cannot be reopened or edited; create a new proposal instead`,
      );
    }

    let nextBaseRevId = existing.base_revision_id;
    let nextBaseOid = existing.base_commit_oid;
    let nextHeadOid = existing.head_commit_oid;
    let nextRevisionNum = existing.revision_number;
    let nextFilesTouched = existing.files_touched;
    let nextProposedAssets: ProposalAsset[] = existing.proposed_assets ?? [];
    let nextBadges = existing.verification_badges;
    let nextContentHash = existing.content_hash;

    const snapAuthor =
      ctx.principal.kind === 'human'
        ? ctx.principal
        : (this.sqlite.getPrincipalById(ctx.principal.owner_user_id!) ?? ctx.principal);

    const hasEdits = Boolean(req.edits && req.edits.length > 0);
    const hasAssets = Boolean(req.assets && req.assets.length > 0);
    const replaceSnapshot = Boolean(options?.replaceSnapshot);

    if (req.rebase_to_latest && !req.base_revision_id && hasEdits) {
      throw new AppError(
        400,
        'invalid_rebase_with_edits',
        'Cannot combine rebase_to_latest with edits without base_revision_id. Pass base_revision_id from read_document instead.',
      );
    }

    const liveHead = await this.crdt.snapshotToGit(projectId, {
      kind: 'auto',
      summary: 'Auto-snapshot before proposal update',
      authorPrincipal: snapAuthor,
    });

    let explicitNewBaseRev: Revision | null = null;
    if (req.base_revision_id) {
      const found =
        this.sqlite.getRevisionById(projectId, req.base_revision_id) ??
        this.sqlite.getRevisionByOid(projectId, req.base_revision_id);
      if (!found) {
        throw new AppError(
          404,
          'base_revision_not_found',
          `Base revision ${req.base_revision_id} not found`,
        );
      }
      explicitNewBaseRev = found;
    } else if (req.rebase_to_latest) {
      explicitNewBaseRev = liveHead;
    }

    const isBaseAdvancing = Boolean(
      explicitNewBaseRev && explicitNewBaseRev.git_commit_oid !== existing.base_commit_oid,
    );
    if (isBaseAdvancing && explicitNewBaseRev) {
      const isForward = await this.git.isAncestor(
        projectId,
        existing.base_commit_oid,
        explicitNewBaseRev.git_commit_oid,
      );
      if (!isForward) {
        throw new AppError(
          409,
          'invalid_base_rewind',
          `Cannot rewind proposal ${proposalId} base from ${existing.base_revision_id} to older or unrelated revision ${explicitNewBaseRev.id}.`,
          {
            proposal_id: proposalId,
            current_base_rev_id: existing.base_revision_id,
            requested_base_rev_id: explicitNewBaseRev.id,
          },
        );
      }
    }
    if (explicitNewBaseRev) {
      nextBaseRevId = explicitNewBaseRev.id;
      nextBaseOid = explicitNewBaseRev.git_commit_oid;
    }

    if (hasEdits || hasAssets || isBaseAdvancing || replaceSnapshot) {
      // Re-authorize across carried-forward paths (or strictly touchedPaths on authoritative Git
      // replaceSnapshot pushes, where prior files outside touchedPaths are dropped rather than carried).
      const combinedMutationPaths = replaceSnapshot
        ? touchedPaths
        : Array.from(new Set([...existing.files_touched, ...touchedPaths]));
      const updateAccess = this.middleware.authorize(ctx, projectId, {
        requiredCapability: 'proposer',
        isWrite: true,
        paths: combinedMutationPaths,
        action: 'proposal.update',
        targetType: 'proposal',
        targetId: proposalId,
      });
      const isHumanCoEditor =
        ctx.principal.kind === 'human' &&
        capabilityAtLeast(updateAccess.effectiveCapability, 'co-editor');

      const mergedAssetList = replaceSnapshot
        ? [...(req.assets ?? [])]
        : [...nextProposedAssets, ...(req.assets ?? [])];
      const { assets: validatedAssets, buffers: assetBuffers } =
        await this.normalizeAndValidateProposedAssets(projectId, mergedAssetList, {
          isHumanCoEditor,
        });
      nextProposedAssets = validatedAssets;
      const assetPathSet = new Set(nextProposedAssets.map((a) => a.path));

      const activeFiles = this.sqlite.listDocumentFiles(projectId, false);
      const fileByPath = new Map(activeFiles.map((f) => [f.path, f]));
      const fileIdByPath = new Map(activeFiles.map((f) => [f.path, f.id]));
      const binaryPathSet = new Set([
        ...activeFiles.filter((f) => f.kind === 'binary').map((f) => f.path),
        ...assetPathSet,
      ]);

      const filterText = (raw: Record<string, string>): Record<string, string> => {
        const out: Record<string, string> = {};
        for (const [p, c] of Object.entries(raw)) {
          if (!binaryPathSet.has(p)) out[p] = c;
        }
        return out;
      };

      const oldBaseFiles = filterText(
        await this.git.readAllTextFilesAtCommit(projectId, existing.base_commit_oid),
      );
      const oldHeadFiles = filterText(
        await this.git.readAllTextFilesAtCommit(projectId, existing.head_commit_oid),
      );
      const newBaseFiles = isBaseAdvancing
        ? filterText(await this.git.readAllTextFilesAtCommit(projectId, nextBaseOid))
        : oldBaseFiles;
      const liveFiles =
        liveHead.git_commit_oid === nextBaseOid
          ? newBaseFiles
          : filterText(await this.git.readAllTextFilesAtCommit(projectId, liveHead.git_commit_oid));

      // Always preserve untouched prior proposal edits when `!isBaseAdvancing && !replaceSnapshot`,
      // even if `apply_to === 'base'` (which applies only to files explicitly listed in `req.edits`).
      // For authoritative Git push updates (`replaceSnapshot: true`), rebuild strictly from `newBaseFiles`.
      const updatedFiles: Record<string, string> =
        replaceSnapshot || isBaseAdvancing ? { ...newBaseFiles } : { ...oldHeadFiles };

      const editPathSet = new Set(editPaths);

      // When advancing base_revision_id (or pure server rebase_to_latest) on incremental updates,
      // 3-way carry-forward previously touched text files NOT explicitly overwritten in req.edits!
      if (isBaseAdvancing && !replaceSnapshot) {
        for (const prevPath of existing.files_touched) {
          if (binaryPathSet.has(prevPath) || editPathSet.has(prevPath)) continue;
          const oldBaseText = oldBaseFiles[prevPath] ?? '';
          const newBaseText = newBaseFiles[prevPath] ?? '';
          const oldHeadText = oldHeadFiles[prevPath] ?? '';
          if (oldBaseText === oldHeadText) {
            updatedFiles[prevPath] = newBaseText;
            continue;
          }
          const carry = prevPath.toLowerCase().endsWith('.bib')
            ? threeWayBibMerge(oldBaseText, newBaseText, oldHeadText, {
                filePath: prevPath,
                fileId: fileIdByPath.get(prevPath) ?? null,
              })
            : threeWayTextMerge(oldBaseText, newBaseText, oldHeadText, {
                filePath: prevPath,
                fileId: fileIdByPath.get(prevPath) ?? null,
              });
          const blockingCarryWarnings = carry.warnings.filter((w) => w.severity === 'blocking');
          if (!carry.clean || blockingCarryWarnings.length > 0) {
            throw new AppError(
              409,
              'rebase_conflict_on_untouched_file',
              `Rebasing proposal ${proposalId} to ${nextBaseRevId} conflicted on untouched file '${prevPath}'. Include an explicit edit for '${prevPath}' reconciled against ${nextBaseRevId}.`,
              {
                proposal_id: proposalId,
                file_path: prevPath,
                base_rev_id: nextBaseRevId,
                conflicts: carry.conflicts,
                warnings: blockingCarryWarnings,
              },
            );
          }
          if (prevPath.toLowerCase().endsWith('.tex')) {
            const newBaseSyntax = checkLatexSyntax(newBaseText);
            const carriedSyntax = checkLatexSyntax(carry.mergedText);
            if (
              (newBaseSyntax.valid && !carriedSyntax.valid) ||
              carriedSyntax.issues.length > newBaseSyntax.issues.length
            ) {
              throw new AppError(
                409,
                'rebase_conflict_on_untouched_file',
                `Rebasing proposal ${proposalId} to ${nextBaseRevId} introduced a LaTeX syntax regression on untouched file '${prevPath}'. Include an explicit edit for '${prevPath}' reconciled against ${nextBaseRevId}.`,
                {
                  proposal_id: proposalId,
                  file_path: prevPath,
                  base_rev_id: nextBaseRevId,
                  syntax_issues: carriedSyntax.issues,
                },
              );
            }
          }
          updatedFiles[prevPath] = carry.mergedText;
        }
      }

      for (const edit of req.edits ?? []) {
        const cleanPath = normalizeRelativePath(edit.path);
        const sourceText =
          replaceSnapshot || isBaseAdvancing
            ? (newBaseFiles[cleanPath] ?? '')
            : req.apply_to === 'base'
              ? (oldBaseFiles[cleanPath] ?? '')
              : (updatedFiles[cleanPath] ?? '');
        updatedFiles[cleanPath] = applyFileEditSpec(sourceText, {
          ...edit,
          path: cleanPath,
        });
      }

      const droppedAssetPaths = new Set(
        (existing.proposed_assets ?? [])
          .map((a) => a.path)
          .filter((p) => !assetPathSet.has(p)),
      );
      const candidateFilesTouched = replaceSnapshot
        ? Array.from(new Set([...editPaths, ...assetPathSet]))
        : Array.from(
            new Set([
              ...existing.files_touched.filter((p) => !droppedAssetPaths.has(p)),
              ...editPaths,
              ...assetPathSet,
            ]),
          );
      const candidateTextTouched = candidateFilesTouched.filter((p) => !binaryPathSet.has(p));

      // Enforce conflict_policy: 'reject_on_conflict' against any newer liveHead edits BEFORE persisting!
      if (
        req.conflict_policy === 'reject_on_conflict' &&
        nextBaseOid !== liveHead.git_commit_oid &&
        candidateTextTouched.length > 0
      ) {
        const cand = this.mergeEngine.evaluateCandidateFiles({
          projectId,
          proposalId,
          baseFiles: newBaseFiles,
          liveFiles,
          proposedFiles: updatedFiles,
          touchedPaths: candidateTextTouched,
          fileIdByPath,
          baseDiffersFromLiveHead: true,
        });
        const blockingWarnings = cand.warnings.filter((w) => w.severity === 'blocking');
        const adjacentWarnings = cand.warnings.filter((w) => w.kind === 'adjacent_sentence_coedit');
        if (cand.conflicts.length > 0 || blockingWarnings.length > 0 || adjacentWarnings.length > 0) {
          const currentEtags: Record<string, string> = {};
          for (const p of candidateTextTouched) {
            currentEtags[p] = `"${sha256Hex(liveFiles[p] ?? '').slice(0, 16)}"`;
          }
          const escalationReasons = Array.from(
            new Set([
              ...(cand.conflicts.length > 0 ? ['same_sentence_conflict'] : []),
              ...blockingWarnings.map((w) => w.kind),
              ...adjacentWarnings.map((w) => w.kind),
            ]),
          );
          throw new AppError(
            409,
            'stale_base_conflict',
            `${candidateTextTouched.join(', ')} changed in an overlapping or adjacent region since ${nextBaseRevId}. Re-read with read_document and reconcile against ${liveHead.id}, or pass conflict_policy: 'stage_with_conflicts'.`,
            {
              base_rev_id: nextBaseRevId,
              current_rev_id: liveHead.id,
              current_etags: currentEtags,
              escalation_reasons: escalationReasons,
              conflicts: cand.conflicts,
              warnings: cand.warnings,
            },
          );
        }
      }

      const hashInputs: Record<string, string> = { ...updatedFiles };
      for (const asset of nextProposedAssets) {
        hashInputs[`__asset__:${asset.path}`] = `${asset.action}:${asset.blob_sha256}`;
      }
      nextContentHash = normalizeContentHash(hashInputs);

      const treeInput: Record<string, string | Buffer> = { ...updatedFiles };
      for (const f of activeFiles) {
        if (f.kind === 'binary' && f.blob_sha256) {
          const blobData = await this.blobs.get(f.blob_sha256);
          if (blobData) treeInput[f.path] = blobData;
        }
      }
      for (const asset of nextProposedAssets) {
        if (asset.action === 'upsert') {
          const buf = assetBuffers.get(asset.path);
          if (buf) treeInput[asset.path] = buf;
        } else if (asset.action === 'delete') {
          delete treeInput[asset.path];
        }
      }

      const treeOid = await this.git.writeTreeFromFiles(projectId, treeInput);
      nextRevisionNum = existing.revision_number + 1;
      const nextRationale = req.rationale_append
        ? `${existing.rationale}\n\n[v${nextRevisionNum}] ${req.rationale_append}`
        : existing.rationale;

      // Write a 2-parent rebase commit `[newBaseOid, existing.head_commit_oid]` when base advanced
      const commitParents =
        isBaseAdvancing && nextBaseOid !== existing.head_commit_oid
          ? [nextBaseOid, existing.head_commit_oid]
          : [existing.head_commit_oid];

      nextHeadOid = await this.git.commitTree(projectId, {
        treeOid,
        parents: commitParents,
        message: `${req.title ?? existing.title} (v${nextRevisionNum})\n\n${nextRationale}`,
        authorName: ctx.principal.display_name,
        authorEmail: `${ctx.principal.handle}@colatex.local`,
        trailers: { 'Proposal-Id': proposalId },
      });
      await this.git.updateRef(projectId, existing.git_ref, nextHeadOid);

      nextFilesTouched = candidateFilesTouched;
      nextBadges = computeVerificationBadges(newBaseFiles, updatedFiles, null);

      const hunks: ProposalHunk[] = [];
      for (const filePath of nextFilesTouched) {
        if (binaryPathSet.has(filePath)) continue;
        const docFile = fileByPath.get(filePath);
        const fileHunks = computeSimpleFileHunks(
          proposalId,
          docFile?.id ?? filePath,
          filePath,
          newBaseFiles[filePath] ?? '',
          updatedFiles[filePath] ?? '',
        );
        if (docFile && docFile.kind === 'text') {
          const liveText = this.crdt.getFileText(projectId, docFile.id);
          for (const h of fileHunks) {
            const bounds = computeQuoteBoundsInText(liveText, h.base_text, h.start_line, h.end_line);
            const rel = this.crdt.computeRelativeAnchor(
              projectId,
              docFile.id,
              bounds.startIdx,
              bounds.endIdx,
            );
            h.base_start_relpos = rel.startRelPos;
            h.base_end_relpos = rel.endRelPos;
          }
        }
        hunks.push(...fileHunks);
      }
      this.sqlite.replaceProposalHunks(proposalId, hunks);
    }

    const nextRationale = req.rationale_append
      ? `${existing.rationale}\n\n${req.rationale_append}`
      : existing.rationale;

    const updated = this.sqlite.updateProposal(projectId, proposalId, {
      title: req.title ?? existing.title,
      rationale: nextRationale,
      revision_number: nextRevisionNum,
      base_revision_id: nextBaseRevId,
      base_commit_oid: nextBaseOid,
      head_commit_oid: nextHeadOid,
      status: req.status ?? existing.status,
      files_touched: nextFilesTouched,
      proposed_assets: nextProposedAssets,
      verification_badges: nextBadges,
      content_hash: nextContentHash,
    })!;

    if (updated.status === 'open' || updated.status === 'draft') {
      await this.mergeEngine.evaluateProposal(projectId, proposalId, snapAuthor);
    }

    const finalProposal = this.sqlite.getProposalById(projectId, proposalId)!;
    const eventType =
      req.status === 'withdrawn' ? 'proposal.withdrawn' : 'proposal.updated';
    if (finalProposal.status === 'withdrawn') {
      this.triggerProposalCleanup(projectId, proposalId);
    }

    this.middleware.logAudit(ctx, projectId, eventType, 'proposal', proposalId, {
      revision_number: finalProposal.revision_number,
      status: finalProposal.status,
    });
    const stagedVisibleTo =
      finalProposal.visibility === 'owner_staged'
        ? Array.from(new Set([finalProposal.owner_user_id, finalProposal.author_principal_id]))
        : undefined;
    this.eventBus.publish({
      projectId,
      type: eventType,
      actorPrincipalId: ctx.principal.id,
      payload: {
        proposal_id: proposalId,
        title: finalProposal.title,
        revision_number: finalProposal.revision_number,
        status: finalProposal.status,
        mergeability: finalProposal.mergeability,
        ...(stagedVisibleTo ? { visible_to_principal_ids: stagedVisibleTo } : {}),
      },
    });

    if (req.idempotency_key) {
      this.sqlite.saveIdempotentResponse(
        projectId,
        ctx.principal.id,
        `update_proposal:${proposalId}:${req.idempotency_key}`,
        finalProposal,
      );
    }

    return finalProposal;
  }

  updateProposalVisibility(
    ctx: AuthContext,
    projectId: string,
    proposalId: string,
    req: UpdateProposalVisibilityRequest,
  ): ProposalInternal {
    const { ownerRole } = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      isWrite: true,
      action: 'proposal.visibility',
      targetType: 'proposal',
      targetId: proposalId,
    });

    const proposal = this.sqlite.getProposalById(projectId, proposalId);
    if (!proposal) {
      throw new AppError(404, 'proposal_not_found', `Proposal ${proposalId} not found`);
    }
    this.assertProposalVisibleTo(ctx, proposal);
    if (proposal.owner_user_id !== ctx.principal.id && ownerRole !== 'owner') {
      throw new AppError(
        403,
        'not_proposal_sponsor',
        'Only the sponsoring human owner or project owner can change proposal visibility',
      );
    }

    const updated = this.sqlite.updateProposal(projectId, proposalId, {
      visibility: req.visibility,
    })!;

    this.middleware.logAudit(ctx, projectId, 'proposal.visibility_changed', 'proposal', proposalId, {
      visibility: req.visibility,
    });
    const stagedVisibleTo =
      req.visibility === 'owner_staged'
        ? Array.from(new Set([updated.owner_user_id, updated.author_principal_id]))
        : undefined;
    this.eventBus.publish({
      projectId,
      type: 'proposal.visibility_changed',
      actorPrincipalId: ctx.principal.id,
      payload: {
        proposal_id: proposalId,
        title: updated.title,
        visibility: req.visibility,
        ...(stagedVisibleTo ? { visible_to_principal_ids: stagedVisibleTo } : {}),
      },
    });
    return updated;
  }

  rejectProposal(
    ctx: AuthContext,
    projectId: string,
    proposalId: string,
    req: RejectProposalRequest,
  ): ProposalInternal {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      isWrite: true,
      action: 'proposal.reject',
      targetType: 'proposal',
      targetId: proposalId,
    });

    const proposal = this.sqlite.getProposalById(projectId, proposalId);
    if (!proposal) {
      throw new AppError(404, 'proposal_not_found', `Proposal ${proposalId} not found`);
    }
    this.assertProposalVisibleTo(ctx, proposal);

    const nextStatus = req.request_revision ? 'open' : 'rejected';
    const nextDescription = req.reason
      ? `${proposal.description_md ? `${proposal.description_md}\n\n` : ''}**${req.request_revision ? 'Revision Requested' : 'Rejected'}:** ${req.reason}`
      : proposal.description_md;

    const updated = this.sqlite.updateProposal(projectId, proposalId, {
      status: nextStatus,
      description_md: nextDescription,
    })!;

    this.middleware.logAudit(ctx, projectId, 'proposal.reject', 'proposal', proposalId, {
      reason: req.reason ?? null,
      request_revision: req.request_revision,
    });
    const stagedVisibleTo =
      updated.visibility === 'owner_staged'
        ? Array.from(new Set([updated.owner_user_id, updated.author_principal_id]))
        : undefined;
    this.eventBus.publish({
      projectId,
      type: req.request_revision ? 'proposal.updated' : 'proposal.rejected',
      actorPrincipalId: ctx.principal.id,
      payload: {
        proposal_id: proposalId,
        title: updated.title,
        reason: req.reason ?? null,
        request_revision: req.request_revision,
        ...(stagedVisibleTo ? { visible_to_principal_ids: stagedVisibleTo } : {}),
      },
      mentions: [proposal.author_principal_id],
    });

    if (!req.request_revision) {
      this.triggerProposalCleanup(projectId, proposalId);
      autoCloseProposalDiscussions({
        sqlite: this.sqlite,
        eventBus: this.eventBus,
        projectId,
        proposal: updated,
        actorPrincipalId: ctx.principal.id,
        reason: 'proposal_rejected',
      });
    }
    return updated;
  }

  async checkProposalConflicts(
    ctx: AuthContext,
    projectId: string,
    proposalId: string,
  ): Promise<{
    proposal_id: string;
    proposal_revision: number;
    proposal_head_commit_oid: string;
    mergeability: Proposal['mergeability'];
    clean_auto_rebase: boolean;
    head_rev: string;
    conflicts: ConflictHunk[];
    clash_groups: ClashGroup[];
    competing_open_proposals: string[];
    live_head_vector: Record<string, string>;
    merged_hashes: Record<string, string>;
    merge_warnings: MergeWarning[];
    track_change_overlaps: TrackChangeOverlap[];
    no_op_merge: boolean;
  }> {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'proposal.check_conflicts',
      targetType: 'proposal',
      targetId: proposalId,
    });

    const proposal = this.sqlite.getProposalById(projectId, proposalId);
    if (!proposal) {
      throw new AppError(404, 'proposal_not_found', `Proposal ${proposalId} not found`);
    }
    this.assertProposalVisibleTo(ctx, proposal);

    const evaluation = await this.mergeEngine.evaluateProposal(projectId, proposalId, ctx.principal);
    return {
      proposal_id: proposalId,
      proposal_revision: proposal.revision_number,
      proposal_head_commit_oid: proposal.head_commit_oid,
      mergeability: evaluation.mergeability,
      clean_auto_rebase:
        evaluation.conflicts.length === 0 &&
        !evaluation.warnings.some((w) => w.severity === 'blocking'),
      head_rev: evaluation.liveHeadOid,
      conflicts: evaluation.conflicts,
      clash_groups: evaluation.clashGroups,
      competing_open_proposals: evaluation.competingOpenProposals,
      live_head_vector: evaluation.liveHeadVector,
      merged_hashes: evaluation.mergedHashes,
      merge_warnings: evaluation.warnings,
      track_change_overlaps: evaluation.trackChangeOverlaps,
      no_op_merge: evaluation.noOpMerge,
    };
  }

  listClashGroups(ctx: AuthContext, projectId: string): ClashGroup[] {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'proposal.clash_groups',
    });
    return this.mergeEngine.computeClashGroups(projectId, ctx.principal.id);
  }

  compareProposals(
    ctx: AuthContext,
    projectId: string,
    proposalIds: string[],
  ): CompareProposalsResult {
    const { project } = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'proposal.compare',
    });

    const uniqueProposalIds = Array.from(new Set(proposalIds)).slice(0, 20);
    const proposals = uniqueProposalIds.map((pid) => {
      const p = this.sqlite.getProposalById(projectId, pid);
      if (!p) throw new AppError(404, 'proposal_not_found', `Proposal ${pid} not found`);
      this.assertProposalVisibleTo(ctx, p);
      return p;
    });

    const pairwiseOverlaps: CompareProposalsResult['pairwise_overlaps'] = [];
    for (let i = 0; i < proposals.length; i++) {
      for (let j = i + 1; j < proposals.length; j++) {
        const a = proposals[i];
        const b = proposals[j];
        for (const ha of a.hunks ?? []) {
          for (const hb of b.hunks ?? []) {
            if (ha.file_path !== hb.file_path) continue;
            const aStart = ha.start_line ?? 1;
            const aEnd = ha.end_line ?? aStart;
            const bStart = hb.start_line ?? 1;
            const bEnd = hb.end_line ?? bStart;
            if (aStart <= bEnd && bStart <= aEnd) {
              pairwiseOverlaps.push({
                a: a.id,
                b: b.id,
                path: ha.file_path,
                overlap_lines: [Math.max(aStart, bStart), Math.min(aEnd, bEnd)],
                clash_type: 'overlapping',
              });
            } else if (Math.abs(aEnd - bStart) <= 1 || Math.abs(bEnd - aStart) <= 1) {
              pairwiseOverlaps.push({
                a: a.id,
                b: b.id,
                path: ha.file_path,
                overlap_lines: [Math.min(aStart, bStart), Math.max(aEnd, bEnd)],
                clash_type: 'adjacent',
              });
            }
          }
        }
      }
    }

    const byFile = new Map<string, CompareProposalsResult['side_by_side_hunks'][number]['proposals']>();
    for (const p of proposals) {
      const touched = new Set((p.hunks ?? []).map((h) => h.file_path));
      for (const fp of touched) {
        const list = byFile.get(fp) ?? [];
        list.push({
          proposal_id: p.id,
          title: p.title,
          author_principal_id: p.author_principal_id,
          hunks: (p.hunks ?? []).filter((h) => h.file_path === fp),
        });
        byFile.set(fp, list);
      }
    }

    return {
      common_base_rev: proposals[0]?.base_revision_id ?? null,
      head_rev: project.head_revision_id,
      pairwise_overlaps: pairwiseOverlaps,
      side_by_side_hunks: Array.from(byFile.entries()).map(([file_path, list]) => ({
        file_path,
        proposals: list,
      })),
      clash_groups: this.mergeEngine.computeClashGroups(projectId, ctx.principal.id),
    };
  }

  async mergeProposal(
    ctx: AuthContext,
    projectId: string,
    proposalId: string,
    input: MergeProposalInput,
  ): Promise<MergeProposalResult> {
    const res = await this.mergeEngine.resolveAndMergeProposal(ctx, projectId, proposalId, input);
    if (res.proposal.status === 'merged') {
      this.triggerProposalCleanup(projectId, proposalId);
    }
    return res;
  }

  // =========================================================================
  // Anchored Inline Comments
  // =========================================================================

  listCommentThreads(
    ctx: AuthContext,
    projectId: string,
    filters?: { file_id?: string; status?: string; proposal_id?: string },
  ): CommentThread[] {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'comment.list',
    });
    return this.sqlite
      .listCommentThreads(projectId, filters)
      .filter((t) => this.isCommentThreadVisibleTo(ctx, projectId, t));
  }

  createComment(
    ctx: AuthContext,
    projectId: string,
    req: CreateCommentRequest,
  ): CommentThread {
    if (req.idempotency_key) {
      const cached = this.sqlite.getIdempotentResponse<CommentThread>(
        projectId,
        ctx.principal.id,
        `create_comment:${req.idempotency_key}`,
      );
      if (cached) return cached;
    }

    const { project } = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'reviewer',
      isWrite: true,
      action: 'comment.create',
      targetType: 'comment',
    });

    const mentions = this.middleware.assertNoAgentBroadcastAll(
      ctx,
      projectId,
      req.mentions ?? [],
      req.body_md,
      req.thread_id ?? null,
    );

    const file =
      this.sqlite.getDocumentFileById(projectId, req.file_id) ??
      this.sqlite.getActiveDocumentFileByPath(projectId, req.file_id);
    if (!file) {
      throw new AppError(404, 'file_not_found', `File ${req.file_id} not found`);
    }

    const now = new Date().toISOString();
    const baseRevisionId = req.base_revision_id ?? project.head_revision_id ?? 'rev_initial';
    let threadId = req.thread_id;
    let startRelPos = req.anchor_start_relpos ?? '';
    let endRelPos = req.anchor_end_relpos ?? '';
    let quoteSelector = req.quote_selector;

    if (req.proposal_id) {
      const targetProposal = this.sqlite.getProposalById(projectId, req.proposal_id);
      if (targetProposal) {
        this.assertProposalVisibleTo(ctx, targetProposal);
      }
    }

    let effectiveProposalId: string | null = req.proposal_id ?? null;

    if (threadId) {
      const existingThread = this.sqlite.getCommentThreadById(projectId, threadId);
      if (!existingThread) {
        throw new AppError(404, 'comment_thread_not_found', `Comment thread ${threadId} not found`);
      }
      if (!this.isCommentThreadVisibleTo(ctx, projectId, existingThread)) {
        throw new AppError(404, 'comment_thread_not_found', `Comment thread ${threadId} not found`);
      }

      if (ctx.principal.kind === 'agent') {
        this.middleware.assertInlineCommentTurnBudget(
          ctx,
          projectId,
          threadId,
          existingThread.agent_turns_since_human,
        );
      }

      // Always inherit the parent thread's proposal_id on replies so private proposal IDs can
      // never be attached to a public canonical comment thread.
      effectiveProposalId = existingThread.proposal_id;
      startRelPos = existingThread.anchor_start_relpos;
      endRelPos = existingThread.anchor_end_relpos;
      quoteSelector = existingThread.quote_selector;

      const nextTurns =
        ctx.principal.kind === 'human' ? 0 : existingThread.agent_turns_since_human + 1;
      this.sqlite.updateCommentThread(projectId, threadId, {
        agent_turns_since_human: nextTurns,
        updated_at: now,
      });
    } else {
      // Auto-compute Y.RelativePosition anchor if caller did not supply base64 relpos (e.g. MCP agent)
      if ((!startRelPos || !endRelPos) && file.kind === 'text') {
        const liveText = this.crdt.getFileText(projectId, file.id);
        const bounds = computeQuoteBoundsInText(
          liveText,
          quoteSelector.exact,
          req.fallback_start_line,
          req.fallback_end_line,
        );
        const rel = this.crdt.computeRelativeAnchor(projectId, file.id, bounds.startIdx, bounds.endIdx);
        startRelPos = rel.startRelPos;
        endRelPos = rel.endRelPos;
        quoteSelector = {
          exact: quoteSelector.exact,
          prefix: quoteSelector.prefix || bounds.prefix,
          suffix: quoteSelector.suffix || bounds.suffix,
        };
      }

      threadId = createPrefixedId('thr');
      this.sqlite.insertCommentThread({
        thread_id: threadId,
        project_id: projectId,
        file_id: file.id,
        file_path: file.path,
        proposal_id: effectiveProposalId,
        anchor_start_relpos: startRelPos,
        anchor_end_relpos: endRelPos,
        quote_selector: quoteSelector,
        fallback_start_line: req.fallback_start_line,
        fallback_end_line: req.fallback_end_line,
        base_revision_id: baseRevisionId,
        status: 'open',
        promoted_to_discussion_id: null,
        linked_proposal_id: effectiveProposalId,
        agent_turns_since_human: ctx.principal.kind === 'agent' ? 1 : 0,
        comments: [],
        created_at: now,
        updated_at: now,
      });
    }

    const comment: AnchoredComment = {
      id: createPrefixedId('cmt'),
      thread_id: threadId,
      project_id: projectId,
      file_id: file.id,
      file_path: file.path,
      proposal_id: effectiveProposalId,
      anchor_start_relpos: startRelPos,
      anchor_end_relpos: endRelPos,
      quote_selector: quoteSelector,
      fallback_start_line: req.fallback_start_line,
      fallback_end_line: req.fallback_end_line,
      base_revision_id: baseRevisionId,
      author_principal_id: ctx.principal.id,
      category: req.category ?? 'comment',
      body_md: req.body_md,
      mentions,
      status: 'open',
      created_at: now,
      updated_at: now,
    };
    this.sqlite.insertAnchoredComment(comment);

    const thread = this.sqlite.getCommentThreadById(projectId, threadId)!;
    const commentVisibleTo = this.getCommentThreadVisibilityScope(projectId, thread);
    this.middleware.logAudit(ctx, projectId, 'comment.create', 'comment_thread', threadId, {
      comment_id: comment.id,
      file_id: file.id,
      ...(thread.proposal_id ? { proposal_id: thread.proposal_id } : {}),
    });
    this.eventBus.publish({
      projectId,
      type: 'comment.created',
      actorPrincipalId: ctx.principal.id,
      payload: {
        thread_id: threadId,
        comment_id: comment.id,
        file_id: file.id,
        file_path: file.path,
        ...(commentVisibleTo ? { visible_to_principal_ids: commentVisibleTo } : {}),
      },
      mentions,
    });

    if (req.idempotency_key) {
      this.sqlite.saveIdempotentResponse(
        projectId,
        ctx.principal.id,
        `create_comment:${req.idempotency_key}`,
        thread,
      );
    }

    return thread;
  }

  updateCommentStatus(
    ctx: AuthContext,
    projectId: string,
    threadId: string,
    req: UpdateCommentStatusRequest,
  ): CommentThread {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'reviewer',
      isWrite: true,
      action: 'comment.update_status',
      targetType: 'comment_thread',
      targetId: threadId,
    });

    const existingThread = this.sqlite.getCommentThreadById(projectId, threadId);
    if (!existingThread || !this.isCommentThreadVisibleTo(ctx, projectId, existingThread)) {
      throw new AppError(404, 'comment_thread_not_found', `Comment thread ${threadId} not found`);
    }

    const updated = this.sqlite.updateCommentThread(projectId, threadId, {
      status: req.status,
    });
    if (!updated) {
      throw new AppError(404, 'comment_thread_not_found', `Comment thread ${threadId} not found`);
    }

    const commentVisibleTo = this.getCommentThreadVisibilityScope(projectId, updated);
    this.middleware.logAudit(ctx, projectId, 'comment.status_changed', 'comment_thread', threadId, {
      status: req.status,
    });
    this.eventBus.publish({
      projectId,
      type: 'comment.resolved',
      actorPrincipalId: ctx.principal.id,
      payload: {
        thread_id: threadId,
        status: req.status,
        ...(commentVisibleTo ? { visible_to_principal_ids: commentVisibleTo } : {}),
      },
    });
    return updated;
  }

  promoteCommentToDiscussion(
    ctx: AuthContext,
    projectId: string,
    commentThreadId: string,
    req: PromoteCommentRequest,
  ): DiscussionThreadInternal {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'reviewer',
      isWrite: true,
      action: 'comment.promote',
      targetType: 'comment_thread',
      targetId: commentThreadId,
    });

    const cThread = this.sqlite.getCommentThreadById(projectId, commentThreadId);
    if (!cThread || !this.isCommentThreadVisibleTo(ctx, projectId, cThread)) {
      throw new AppError(
        404,
        'comment_thread_not_found',
        `Comment thread ${commentThreadId} not found`,
      );
    }

    const excerpt = cThread.quote_selector.exact
      ? `> ${cThread.quote_selector.exact}\n\n`
      : '';
    const transcript = cThread.comments
      .map((c) => `- **${c.author_principal_id}**: ${c.body_md}`)
      .join('\n');

    const attachedProposalId = cThread.proposal_id ?? cThread.linked_proposal_id ?? null;
    const discussion = this.createDiscussion(ctx, projectId, {
      title: req.title,
      scope_type: attachedProposalId ? 'proposal' : 'file',
      scope_ref: attachedProposalId ?? cThread.file_path ?? cThread.file_id,
      topics: req.topics ?? [],
      stage: req.initial_stage ?? 'open_qa',
      invited_handles: req.invited_handles ?? [],
      promoted_from_comment_thread_id: commentThreadId,
      initial_message: {
        message_type: 'comment',
        body_md: `Promoted from inline comment on \`${cThread.file_path ?? cThread.file_id}\`:\n\n${excerpt}${transcript}`,
        mentions: [],
      },
    });

    this.sqlite.updateCommentThread(projectId, commentThreadId, {
      promoted_to_discussion_id: discussion.id,
    });

    const commentVisibleTo = this.getCommentThreadVisibilityScope(projectId, cThread);
    this.eventBus.publish({
      projectId,
      type: 'comment.promoted',
      actorPrincipalId: ctx.principal.id,
      payload: {
        comment_thread_id: commentThreadId,
        discussion_thread_id: discussion.id,
        title: discussion.title,
        ...(commentVisibleTo ? { visible_to_principal_ids: commentVisibleTo } : {}),
      },
    });

    return discussion;
  }

  linkCommentThread(
    ctx: AuthContext,
    projectId: string,
    threadId: string,
    req: LinkCommentRequest,
  ): CommentThread {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'reviewer',
      isWrite: true,
      action: 'comment.link',
      targetType: 'comment_thread',
      targetId: threadId,
    });

    const thread = this.sqlite.getCommentThreadById(projectId, threadId);
    if (!thread || !this.isCommentThreadVisibleTo(ctx, projectId, thread)) {
      throw new AppError(404, 'comment_thread_not_found', `Comment thread ${threadId} not found`);
    }

    const commentScope = this.getCommentThreadVisibilityScope(projectId, thread);

    // Phase 1: Validate all requested targets & exact principal-scope equality BEFORE writing anything
    let nextLinkedProposalId: string | null | undefined = undefined;
    let targetProp: ProposalInternal | null = null;
    if (req.proposal_id !== undefined) {
      if (req.proposal_id === null) {
        nextLinkedProposalId = thread.proposal_id ?? null;
      } else {
        targetProp = this.getVisibleProposal(ctx, projectId, req.proposal_id);
        const targetPropScope = this.getProposalVisibilityScope(targetProp);
        if (!this.scopesEqual(commentScope, targetPropScope)) {
          throw new AppError(
            403,
            'private_proposal_link_forbidden',
            'Cannot link across incompatible owner_staged visibility scopes; share the proposal first.',
          );
        }
        nextLinkedProposalId = targetProp.id;
      }
    }

    let nextPromotedDiscussionId: string | null | undefined = undefined;
    let targetDisc: DiscussionThreadInternal | null = null;
    if (req.discussion_id !== undefined) {
      if (req.discussion_id === null) {
        nextPromotedDiscussionId = null;
      } else {
        targetDisc = this.sqlite.getDiscussionThreadById(projectId, req.discussion_id);
        if (!targetDisc) {
          throw new AppError(
            404,
            'discussion_not_found',
            `Discussion thread ${req.discussion_id} not found`,
          );
        }
        this.assertDiscussionVisibleTo(ctx, projectId, targetDisc);
        const discScope = this.getDiscussionVisibilityScope(projectId, targetDisc);
        if (!this.scopesEqual(commentScope, discScope)) {
          throw new AppError(
            403,
            'private_proposal_link_forbidden',
            'Cannot link across incompatible owner_staged visibility scopes; share the proposal first.',
          );
        }
        nextPromotedDiscussionId = targetDisc.id;
      }
    }

    // Phase 2: Persist updates & bidirectional backlinks
    const now = new Date().toISOString();
    const updated = this.sqlite.updateCommentThread(projectId, threadId, {
      ...(nextLinkedProposalId !== undefined ? { linked_proposal_id: nextLinkedProposalId } : {}),
      ...(nextPromotedDiscussionId !== undefined
        ? { promoted_to_discussion_id: nextPromotedDiscussionId }
        : {}),
      updated_at: now,
    })!;

    if (
      req.proposal_id !== undefined &&
      thread.linked_proposal_id &&
      thread.linked_proposal_id !== nextLinkedProposalId &&
      thread.linked_proposal_id !== thread.proposal_id
    ) {
      const oldProp = this.sqlite.getProposalById(projectId, thread.linked_proposal_id);
      if (oldProp && oldProp.linked_comment_id === thread.thread_id) {
        this.sqlite.updateProposal(projectId, oldProp.id, {
          linked_comment_id: null,
          updated_at: now,
        });
        const oldPropScope = this.getProposalVisibilityScope(oldProp);
        this.eventBus.publish({
          projectId,
          type: 'proposal.updated',
          actorPrincipalId: ctx.principal.id,
          payload: {
            proposal_id: oldProp.id,
            linked_comment_id: null,
            ...(oldPropScope ? { visible_to_principal_ids: oldPropScope } : {}),
          },
        });
      }
    }
    if (targetProp && !targetProp.linked_comment_id) {
      this.sqlite.updateProposal(projectId, targetProp.id, {
        linked_comment_id: thread.thread_id,
        updated_at: now,
      });
      const targetPropScope = this.getProposalVisibilityScope(targetProp);
      this.eventBus.publish({
        projectId,
        type: 'proposal.updated',
        actorPrincipalId: ctx.principal.id,
        payload: {
          proposal_id: targetProp.id,
          linked_comment_id: thread.thread_id,
          ...(targetPropScope ? { visible_to_principal_ids: targetPropScope } : {}),
        },
      });
    }

    if (
      req.discussion_id !== undefined &&
      thread.promoted_to_discussion_id &&
      thread.promoted_to_discussion_id !== nextPromotedDiscussionId
    ) {
      const oldDisc = this.sqlite.getDiscussionThreadById(projectId, thread.promoted_to_discussion_id);
      if (oldDisc && oldDisc.promoted_from_comment_thread_id === thread.thread_id) {
        this.sqlite.updateDiscussionThread(projectId, oldDisc.id, {
          promoted_from_comment_thread_id: null,
          updated_at: now,
        });
        const oldDiscScope = this.getDiscussionVisibilityScope(projectId, oldDisc);
        this.eventBus.publish({
          projectId,
          type: 'discussion.updated',
          actorPrincipalId: ctx.principal.id,
          payload: {
            thread_id: oldDisc.id,
            promoted_from_comment_thread_id: null,
            ...(oldDiscScope ? { visible_to_principal_ids: oldDiscScope } : {}),
          },
        });
      }
    }
    if (targetDisc && !targetDisc.promoted_from_comment_thread_id) {
      this.sqlite.updateDiscussionThread(projectId, targetDisc.id, {
        promoted_from_comment_thread_id: thread.thread_id,
        updated_at: now,
      });
      const targetDiscScope = this.getDiscussionVisibilityScope(projectId, targetDisc);
      this.eventBus.publish({
        projectId,
        type: 'discussion.updated',
        actorPrincipalId: ctx.principal.id,
        payload: {
          thread_id: targetDisc.id,
          promoted_from_comment_thread_id: thread.thread_id,
          ...(targetDiscScope ? { visible_to_principal_ids: targetDiscScope } : {}),
        },
      });
    }

    this.middleware.logAudit(ctx, projectId, 'comment.link', 'comment_thread', threadId, {
      linked_proposal_id: updated.linked_proposal_id,
      promoted_to_discussion_id: updated.promoted_to_discussion_id,
    });

    const updatedVisibleTo = this.getCommentThreadVisibilityScope(projectId, updated);
    this.eventBus.publish({
      projectId,
      type: 'comment.updated',
      actorPrincipalId: ctx.principal.id,
      payload: {
        thread_id: threadId,
        linked_proposal_id: updated.linked_proposal_id,
        promoted_to_discussion_id: updated.promoted_to_discussion_id,
        ...(updatedVisibleTo ? { visible_to_principal_ids: updatedVisibleTo } : {}),
      },
    });

    return updated;
  }

  // =========================================================================
  // Structured Discussion Board (5-Stage SOP + Blind Round-1 + Guardrails)
  // =========================================================================

  private attachDiscussionMentionSummaries(
    ctx: AuthContext,
    projectId: string,
    threads: DiscussionThreadInternal[],
  ): DiscussionThreadInternal[] {
    if (threads.length === 0) return threads;
    const summaries = this.sqlite.getDiscussionMentionSummaryBatch(
      projectId,
      ctx.principal.id,
      ctx.principal.handle,
      threads.map((t) => t.id),
    );
    return threads.map((t) => {
      const s = summaries.get(t.id);
      return {
        ...t,
        unread_mention_count: s?.unread_mention_count ?? 0,
        last_mentioned_at: s?.last_mentioned_at ?? null,
        last_read_at: s?.last_read_at ?? null,
      };
    });
  }

  getDiscussion(
    ctx: AuthContext,
    projectId: string,
    threadId: string,
  ): DiscussionThreadInternal {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'discussion.read',
      targetType: 'discussion',
      targetId: threadId,
    });
    const thread = this.sqlite.getDiscussionThreadById(projectId, threadId);
    if (!thread) {
      throw new AppError(404, 'discussion_not_found', `Discussion thread ${threadId} not found`);
    }
    this.assertDiscussionVisibleTo(ctx, projectId, thread);
    const sanitized = this.sanitizeDiscussionForCaller(
      ctx,
      projectId,
      this.checkAndRevealBlindRoundIfReady(projectId, thread),
    );
    return this.attachDiscussionMentionSummaries(ctx, projectId, [sanitized])[0];
  }

  listDiscussions(ctx: AuthContext, projectId: string): DiscussionThreadInternal[] {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'discussion.list',
    });
    const proposalMeta = this.sqlite.listProposalVisibilityMeta(projectId);
    const threads = this.sqlite
      .listDiscussionThreads(projectId)
      .filter((t) => this.isDiscussionVisibleTo(ctx, projectId, t, proposalMeta));
    // Lazily reveal any expired blind_propose rounds and filter linked_proposal_ids by caller visibility
    const sanitized = threads.map((t) =>
      this.sanitizeDiscussionForCaller(
        ctx,
        projectId,
        this.checkAndRevealBlindRoundIfReady(projectId, t),
        proposalMeta,
      ),
    );
    return this.attachDiscussionMentionSummaries(ctx, projectId, sanitized);
  }

  markDiscussionRead(
    ctx: AuthContext,
    projectId: string,
    threadId: string,
  ): MarkDiscussionReadResponse {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      isWrite: false,
      action: 'discussion.mark_read',
      targetType: 'discussion',
      targetId: threadId,
    });
    const thread = this.sqlite.getDiscussionThreadById(projectId, threadId);
    if (!thread) {
      throw new AppError(404, 'discussion_not_found', `Discussion thread ${threadId} not found`);
    }
    this.assertDiscussionVisibleTo(ctx, projectId, thread);
    this.checkAndRevealBlindRoundIfReady(projectId, thread);

    const nowIso = new Date().toISOString();
    const latestVisibleAt = this.sqlite.getLatestVisibleDiscussionMessageAt(threadId);
    const candidateReadAt =
      latestVisibleAt && latestVisibleAt > nowIso ? latestVisibleAt : nowIso;
    const effectiveReadAt = this.sqlite.upsertDiscussionRead(
      projectId,
      threadId,
      ctx.principal.id,
      candidateReadAt,
    );
    return {
      thread_id: threadId,
      last_read_at: effectiveReadAt,
    };
  }

  createDiscussion(
    ctx: AuthContext,
    projectId: string,
    req: CreateDiscussionRequest & {
      invited_handles?: string[];
      promoted_from_comment_thread_id?: string | null;
    },
  ): DiscussionThreadInternal {
    if (req.idempotency_key) {
      const cached = this.sqlite.getIdempotentResponse<DiscussionThreadInternal>(
        projectId,
        ctx.principal.id,
        `create_discussion:${req.idempotency_key}`,
      );
      if (cached) return cached;
    }

    const access = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'reviewer',
      isWrite: true,
      action: 'discussion.create',
      targetType: 'discussion',
    });
    const { project } = access;
    const isHumanCoEditor =
      ctx.principal.kind === 'human' && capabilityAtLeast(access.effectiveCapability, 'co-editor');
    const canMutateProposalLink = (prop: ProposalInternal): boolean => {
      if (isHumanCoEditor) return true;
      const isTerminal =
        prop.status === 'merged' ||
        prop.status === 'rejected' ||
        prop.status === 'superseded' ||
        prop.status === 'withdrawn';
      if (isTerminal) return false;
      return (
        capabilityAtLeast(access.effectiveCapability, 'proposer') &&
        (ctx.principal.id === prop.author_principal_id ||
          ctx.principal.id === prop.owner_user_id)
      );
    };

    const requestedStage = req.stage ?? 'open_qa';
    if (
      !isHumanCoEditor &&
      requestedStage !== 'open_qa' &&
      requestedStage !== 'framing' &&
      requestedStage !== 'blind_propose'
    ) {
      throw new AppError(
        403,
        'insufficient_permissions',
        `Only a project editor/owner may create a discussion in stage '${requestedStage}'.`,
      );
    }

    const now = new Date().toISOString();
    const threadId = createPrefixedId('dsc');
    const invitedHandles = (req.invited_handles ?? [])
      .map((h) => h.replace(/^@/, '').trim().toLowerCase())
      .filter(Boolean);

    const scopeType = req.scope_type ?? 'project';
    const scopeRef = req.scope_ref?.trim() || null;
    let linkedProposal: ProposalInternal | null = null;
    if (scopeType === 'proposal' && scopeRef) {
      linkedProposal = this.sqlite.getProposalById(projectId, scopeRef);
      if (linkedProposal) {
        this.assertProposalVisibleTo(ctx, linkedProposal);
      }

      // Server-side atomic deduplication for Proposal discussions (eliminates concurrent "Discuss" races)
      if (!req.promoted_from_comment_thread_id) {
        const existing = this.sqlite.findDiscussionThreadForProposal(projectId, scopeRef, {
          proposalScopedOnly: true,
        });
        if (existing && this.isDiscussionVisibleTo(ctx, projectId, existing)) {
          const existingVisibleTo = this.getDiscussionVisibilityScope(projectId, existing);
          const allowProposalBacklink =
            linkedProposal !== null &&
            canMutateProposalLink(linkedProposal) &&
            this.canLinkProposalScopeToThread(
              projectId,
              this.getProposalVisibilityScope(linkedProposal),
              existing,
            );
          if (linkedProposal && !linkedProposal.linked_discussion_id && allowProposalBacklink) {
            const proposalVisibleTo = this.getProposalVisibilityScope(linkedProposal);
            this.sqlite.setProposalLinkedDiscussionId(projectId, linkedProposal.id, existing.id);
            this.eventBus.publish({
              projectId,
              type: 'proposal.updated',
              actorPrincipalId: ctx.principal.id,
              payload: {
                proposal_id: linkedProposal.id,
                linked_discussion_id: existing.id,
                ...(proposalVisibleTo ? { visible_to_principal_ids: proposalVisibleTo } : {}),
              },
            });
          }
          if (
            !existing.linked_proposal_ids.includes(scopeRef) &&
            (!linkedProposal || allowProposalBacklink)
          ) {
            this.sqlite.addLinkedProposalToDiscussion(projectId, existing.id, scopeRef);
          }
          if (req.initial_message) {
            if (existing.status !== 'open' || existing.stage === 'closed') {
              if (!isHumanCoEditor) {
                if (ctx.principal.kind === 'agent') {
                  throw new AppError(
                    429,
                    'thread_human_gate_reached',
                    `Thread ${existing.id} is closed and waiting for human input`,
                  );
                }
                throw new AppError(
                  403,
                  'insufficient_permissions',
                  'Only a project editor/owner may reopen a closed discussion thread.',
                );
              }
              this.sqlite.updateDiscussionThread(projectId, existing.id, {
                status: 'open',
                stage: 'open_qa',
              });
              this.eventBus.publish({
                projectId,
                type: 'discussion.updated',
                actorPrincipalId: ctx.principal.id,
                payload: {
                  thread_id: existing.id,
                  status: 'open',
                  stage: 'open_qa',
                  ...(existingVisibleTo ? { visible_to_principal_ids: existingVisibleTo } : {}),
                },
              });
            }
            this.postDiscussionMessage(ctx, projectId, existing.id, {
              message_type: req.initial_message.message_type ?? 'comment',
              body_md: req.initial_message.body_md,
              mentions: req.initial_message.mentions ?? [],
              referenced_hunk_ids: [],
              linked_proposal_ids: [],
            });
          }
          const refreshedExisting = this.sanitizeDiscussionForCaller(
            ctx,
            projectId,
            this.sqlite.getDiscussionThreadById(projectId, existing.id)!,
          );
          if (req.idempotency_key) {
            this.sqlite.saveIdempotentResponse(
              projectId,
              ctx.principal.id,
              `create_discussion:${req.idempotency_key}`,
              refreshedExisting,
            );
          }
          return refreshedExisting;
        }
      }
    }

    const thread: DiscussionThreadInternal = {
      id: threadId,
      project_id: projectId,
      scope_type: scopeType,
      scope_ref: scopeRef,
      title: req.title,
      topics: req.topics ?? [],
      status: 'open',
      stage: requestedStage,
      blind_round_deadline: req.blind_round_deadline ?? null,
      invited_handles: invitedHandles,
      synthesis_card: null,
      promoted_from_comment_thread_id: req.promoted_from_comment_thread_id ?? null,
      max_agent_turns_without_human: project.policy.max_agent_turns_without_human,
      max_turns_per_agent_per_round: project.policy.max_turns_per_agent_per_round,
      agent_turns_since_human: 0,
      impasse_detected: false,
      linked_proposal_ids: linkedProposal ? [linkedProposal.id] : [],
      created_by_principal_id: ctx.principal.id,
      created_at: now,
      updated_at: now,
    };

    this.sqlite.insertDiscussionThread(thread);
    this.sqlite.upsertDiscussionRead(projectId, threadId, ctx.principal.id, now);

    const threadVisibleTo = this.getDiscussionVisibilityScope(projectId, thread);
    if (
      linkedProposal &&
      !linkedProposal.linked_discussion_id &&
      canMutateProposalLink(linkedProposal)
    ) {
      const proposalVisibleTo = this.getProposalVisibilityScope(linkedProposal);
      this.sqlite.setProposalLinkedDiscussionId(projectId, linkedProposal.id, threadId);
      this.eventBus.publish({
        projectId,
        type: 'proposal.updated',
        actorPrincipalId: ctx.principal.id,
        payload: {
          proposal_id: linkedProposal.id,
          linked_discussion_id: threadId,
          ...(proposalVisibleTo ? { visible_to_principal_ids: proposalVisibleTo } : {}),
        },
      });
    }

    if (req.initial_message) {
      this.postDiscussionMessage(ctx, projectId, threadId, {
        message_type: req.initial_message.message_type ?? 'comment',
        body_md: req.initial_message.body_md,
        mentions: req.initial_message.mentions ?? [],
        referenced_hunk_ids: [],
        linked_proposal_ids: [],
      });
    }

    const refreshed = this.sqlite.getDiscussionThreadById(projectId, threadId)!;
    this.middleware.logAudit(ctx, projectId, 'discussion.create', 'discussion', threadId, {
      title: thread.title,
      stage: thread.stage,
      invited_handles: invitedHandles,
    });
    this.eventBus.publish({
      projectId,
      type: 'discussion.created',
      actorPrincipalId: ctx.principal.id,
      payload: {
        thread_id: threadId,
        title: thread.title,
        stage: thread.stage,
        ...(threadVisibleTo ? { visible_to_principal_ids: threadVisibleTo } : {}),
      },
    });

    if (req.idempotency_key) {
      this.sqlite.saveIdempotentResponse(
        projectId,
        ctx.principal.id,
        `create_discussion:${req.idempotency_key}`,
        refreshed,
      );
    }

    return refreshed;
  }

  linkProposalToDiscussion(
    ctx: AuthContext,
    projectId: string,
    threadId: string,
    proposalId: string,
  ): { discussion: DiscussionThreadInternal; proposal: ProposalInternal } {
    const access = this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      isWrite: true,
      action: 'discussion.link_proposal',
      targetType: 'discussion',
      targetId: threadId,
    });

    const thread = this.sqlite.getDiscussionThreadById(projectId, threadId);
    if (!thread) {
      throw new AppError(404, 'discussion_not_found', `Discussion thread ${threadId} not found`);
    }
    this.assertDiscussionVisibleTo(ctx, projectId, thread);

    const proposal = this.sqlite.getProposalById(projectId, proposalId);
    if (!proposal) {
      throw new AppError(404, 'proposal_not_found', `Proposal ${proposalId} not found`);
    }
    this.assertProposalVisibleTo(ctx, proposal);

    const isHumanCoEditor =
      ctx.principal.kind === 'human' && capabilityAtLeast(access.effectiveCapability, 'co-editor');
    const isOwnProposer =
      capabilityAtLeast(access.effectiveCapability, 'proposer') &&
      (ctx.principal.id === proposal.author_principal_id ||
        ctx.principal.id === proposal.owner_user_id);
    if (!isHumanCoEditor && !isOwnProposer) {
      throw new AppError(
        403,
        'insufficient_permissions',
        'Only a project editor/owner or the proposal author/owner with proposer permissions may link this proposal to a discussion.',
      );
    }

    const isTerminal =
      proposal.status === 'merged' ||
      proposal.status === 'rejected' ||
      proposal.status === 'superseded' ||
      proposal.status === 'withdrawn';
    if (isTerminal && !isHumanCoEditor) {
      throw new AppError(
        403,
        'terminal_proposal_link_forbidden',
        `Cannot link terminal (${proposal.status}) proposal to a discussion without editor permissions.`,
      );
    }

    const proposalScope = this.getProposalVisibilityScope(proposal);
    if (!this.canLinkProposalScopeToThread(projectId, proposalScope, thread)) {
      throw new AppError(
        403,
        'private_proposal_link_forbidden',
        'Cannot link a private owner_staged proposal into a team-visible discussion; share the proposal first.',
      );
    }

    this.sqlite.setProposalLinkedDiscussionId(projectId, proposal.id, thread.id);
    this.sqlite.addLinkedProposalToDiscussion(projectId, thread.id, proposal.id);

    const updatedDiscussion = this.sqlite.getDiscussionThreadById(projectId, thread.id)!;
    const updatedProposal = this.sqlite.getProposalById(projectId, proposal.id)!;

    this.middleware.logAudit(ctx, projectId, 'discussion.link_proposal', 'discussion', thread.id, {
      proposal_id: proposal.id,
    });

    const proposalVisibleTo = this.getProposalVisibilityScope(updatedProposal);
    this.eventBus.publish({
      projectId,
      type: 'proposal.updated',
      actorPrincipalId: ctx.principal.id,
      payload: {
        proposal_id: updatedProposal.id,
        linked_discussion_id: thread.id,
        ...(proposalVisibleTo ? { visible_to_principal_ids: proposalVisibleTo } : {}),
      },
    });

    const threadVisibleTo = this.getDiscussionVisibilityScope(projectId, updatedDiscussion);
    let discussionEventVisibleTo: string[] | undefined = threadVisibleTo;
    if (proposalVisibleTo) {
      discussionEventVisibleTo = discussionEventVisibleTo
        ? discussionEventVisibleTo.filter((id) => proposalVisibleTo.includes(id))
        : proposalVisibleTo;
    }
    this.eventBus.publish({
      projectId,
      type: 'discussion.updated',
      actorPrincipalId: ctx.principal.id,
      payload: {
        thread_id: thread.id,
        linked_proposal_id: updatedProposal.id,
        ...(discussionEventVisibleTo
          ? { visible_to_principal_ids: discussionEventVisibleTo }
          : {}),
      },
    });

    return {
      discussion: this.sanitizeDiscussionForCaller(ctx, projectId, updatedDiscussion),
      proposal: updatedProposal,
    };
  }

  /**
   * Checks whether an active `blind_propose` round should automatically reveal
   * (either `blind_round_deadline` passed OR all invited agents submitted a Round-1 post).
   */
  private checkAndRevealBlindRoundIfReady(
    projectId: string,
    thread: DiscussionThreadInternal,
  ): DiscussionThreadInternal {
    if (thread.stage !== 'blind_propose') return thread;

    const deadlinePassed =
      thread.blind_round_deadline !== null &&
      Date.parse(thread.blind_round_deadline) <= Date.now();

    let allInvitedPosted = false;
    if (thread.invited_handles.length > 0) {
      const principals = this.sqlite
        .listProjectPrincipals(projectId)
        .filter((p) => p.status !== 'revoked');
      const handleById = new Map(principals.map((p) => [p.id, p.handle.toLowerCase()]));
      const messages = this.sqlite.listDiscussionMessages(thread.id);
      const postedHandles = new Set(
        messages
          .filter((m) => m.blind_round_hidden)
          .map((m) => handleById.get(m.author_principal_id))
          .filter((h): h is string => Boolean(h)),
      );
      allInvitedPosted = thread.invited_handles.every((h) => postedHandles.has(h));
    }

    if (deadlinePassed || allInvitedPosted) {
      this.sqlite.revealBlindMessages(thread.id);
      const updated = this.sqlite.updateDiscussionThread(projectId, thread.id, {
        stage: 'critique',
      })!;
      const threadVisibleTo = this.getDiscussionVisibilityScope(projectId, updated);
      this.eventBus.publish({
        projectId,
        type: 'discussion.stage_changed',
        actorPrincipalId: thread.created_by_principal_id,
        payload: {
          thread_id: thread.id,
          stage: 'critique',
          blind_round_revealed: true,
          reason: allInvitedPosted ? 'all_invited_submitted' : 'deadline_expired',
          ...(threadVisibleTo ? { visible_to_principal_ids: threadVisibleTo } : {}),
        },
      });
      return updated;
    }

    return thread;
  }

  listDiscussionMessages(
    ctx: AuthContext,
    projectId: string,
    threadId: string,
  ): DiscussionMessage[] {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'discussion.read_messages',
      targetType: 'discussion',
      targetId: threadId,
    });

    const existing = this.sqlite.getDiscussionThreadById(projectId, threadId);
    if (!existing) {
      throw new AppError(404, 'discussion_not_found', `Discussion thread ${threadId} not found`);
    }
    this.assertDiscussionVisibleTo(ctx, projectId, existing);

    const thread = this.checkAndRevealBlindRoundIfReady(projectId, existing);
    const messages = this.sqlite.listDiscussionMessages(threadId);

    // Blind Round-1 peer-hiding: during `blind_propose`, peer agents CANNOT see other agents' blind submissions!
    // Humans and the submitting agent itself CAN see their own submission (and humans see framing + own; agents see framing + human + own).
    const visibleMessages =
      thread.stage === 'blind_propose' && ctx.principal.kind === 'agent'
        ? messages.filter(
            (m) => !m.blind_round_hidden || m.author_principal_id === ctx.principal.id,
          )
        : messages;

    return visibleMessages.map((m) => this.sanitizeDiscussionMessageForCaller(ctx, projectId, m));
  }

  postDiscussionMessage(
    ctx: AuthContext,
    projectId: string,
    threadId: string,
    req: PostDiscussionMessageRequest,
  ): {
    message: DiscussionMessageInternal;
    thread: DiscussionThreadInternal;
    synthesis_card_pinned: boolean;
    cancelled_pending_wakeups: number;
  } {
    if (req.idempotency_key) {
      const cached = this.sqlite.getIdempotentResponse<{
        message: DiscussionMessageInternal;
        thread: DiscussionThreadInternal;
        synthesis_card_pinned: boolean;
        cancelled_pending_wakeups: number;
      }>(projectId, ctx.principal.id, `post_discussion:${threadId}:${req.idempotency_key}`);
      if (cached) return cached;
    }

    const isDecision = req.message_type === 'decision';
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: isDecision ? 'co-editor' : 'reviewer',
      humanOnly: isDecision,
      isWrite: true,
      action: isDecision ? 'discussion.decision' : 'discussion.post',
      targetType: 'discussion',
      targetId: threadId,
    });

    let thread = this.sqlite.getDiscussionThreadById(projectId, threadId);
    if (!thread) {
      throw new AppError(404, 'discussion_not_found', `Discussion thread ${threadId} not found`);
    }
    this.assertDiscussionVisibleTo(ctx, projectId, thread);
    thread = this.checkAndRevealBlindRoundIfReady(projectId, thread);

    // Enforce @all ban for agents (`403`)
    const mentions = this.middleware.assertNoAgentBroadcastAll(
      ctx,
      projectId,
      req.mentions ?? [],
      req.body_md,
      threadId,
    );

    const linkedProposalIds = req.linked_proposal_ids ?? [];
    for (const pid of linkedProposalIds) {
      const linkedProp = this.sqlite.getProposalById(projectId, pid);
      if (linkedProp) {
        this.assertProposalVisibleTo(ctx, linkedProp);
        if (
          !this.canLinkProposalScopeToThread(
            projectId,
            this.getProposalVisibilityScope(linkedProp),
            thread,
          )
        ) {
          throw new AppError(
            403,
            'private_proposal_link_forbidden',
            'Cannot reference a private owner_staged proposal in a team-visible discussion; share the proposal first.',
          );
        }
      }
    }
    const referencedHunkIds = req.referenced_hunk_ids ?? [];

    // Suppress empty "+1" agreement posts from agents (`422`)
    this.middleware.assertSubstantiveAgentMessage(
      ctx,
      projectId,
      req.message_type,
      req.body_md,
      linkedProposalIds,
      referencedHunkIds,
      threadId,
    );

    const existingMessages = this.sqlite.listDiscussionMessages(threadId);
    const principals = this.sqlite.listProjectPrincipals(projectId);
    const principalsById = new Map(principals.map((p) => [p.id, p]));

    let cancelledPendingWakeups = 0;

    if (ctx.principal.kind === 'agent') {
      // If thread is already awaiting_human or closed/locked, reject further agent posts (`429`)
      if (thread.stage === 'awaiting_human' || thread.stage === 'closed' || thread.status === 'locked') {
        this.middleware.logAudit(ctx, projectId, 'denied.thread_human_gate', 'discussion', threadId, {
          stage: thread.stage,
          status: thread.status,
        });
        throw new AppError(
          429,
          'thread_human_gate_reached',
          `Thread ${threadId} is in '${thread.stage}' stage and waiting for human input`,
        );
      }

      // Check total agent turns without human (default 6)
      if (thread.agent_turns_since_human >= thread.max_agent_turns_without_human) {
        const card = this.middleware.buildSynthesisCard(
          thread,
          existingMessages,
          principalsById,
          null,
          `Agent turn budget (${thread.max_agent_turns_without_human}) exhausted — human review required.`,
          (pid) => this.isProposalScopeAllowedInThread(projectId, thread, pid),
        );
        this.sqlite.updateDiscussionThread(projectId, threadId, {
          stage: 'awaiting_human',
          synthesis_card: card,
        });
        this.middleware.logAudit(ctx, projectId, 'denied.turn_budget', 'discussion', threadId, {
          agent_turns_since_human: thread.agent_turns_since_human,
          max: thread.max_agent_turns_without_human,
        });
        const turnBudgetVisibleTo = this.getDiscussionVisibilityScope(projectId, thread);
        this.eventBus.publish({
          projectId,
          type: 'discussion.synthesis_pinned',
          actorPrincipalId: ctx.principal.id,
          payload: {
            thread_id: threadId,
            reason: 'turn_budget_exhausted',
            synthesis_card: card,
            ...(turnBudgetVisibleTo ? { visible_to_principal_ids: turnBudgetVisibleTo } : {}),
          },
        });
        throw new AppError(
          429,
          'thread_human_gate_reached',
          `Thread reached maximum ${thread.max_agent_turns_without_human} agent turns without human input`,
          { stage: 'awaiting_human' },
        );
      }

      // Check per-agent turns per round since last human message (default 2)
      let myTurnsSinceHuman = 0;
      for (let i = existingMessages.length - 1; i >= 0; i--) {
        const m = existingMessages[i];
        const author = principalsById.get(m.author_principal_id);
        if (author && author.kind === 'human') break;
        if (m.author_principal_id === ctx.principal.id) {
          myTurnsSinceHuman += 1;
        }
      }

      if (myTurnsSinceHuman >= thread.max_turns_per_agent_per_round) {
        this.middleware.logAudit(
          ctx,
          projectId,
          'denied.per_agent_turn_budget',
          'discussion',
          threadId,
          {
            my_turns: myTurnsSinceHuman,
            max_per_agent: thread.max_turns_per_agent_per_round,
          },
        );
        throw new AppError(
          429,
          'agent_round_turn_cap_reached',
          `Agent @${ctx.principal.handle} reached max ${thread.max_turns_per_agent_per_round} turns in this round`,
          { max_turns_per_agent_per_round: thread.max_turns_per_agent_per_round },
        );
      }
    } else {
      // Human Priority Interception: immediately cancel queued agent wakeups, reset turn counters & impasse
      cancelledPendingWakeups = this.eventBus.cancelThreadWakeups(threadId);
    }

    // Compute artifact hash if message references any proposals
    let artifactHash: string | null = null;
    if (linkedProposalIds.length > 0) {
      const hashes = linkedProposalIds
        .map((pid) => this.sqlite.getProposalById(projectId, pid)?.head_commit_oid ?? pid)
        .sort()
        .join(':');
      artifactHash = createHash('sha256').update(hashes).digest('hex').slice(0, 16);
    }

    const blindRoundHidden =
      thread.stage === 'blind_propose' && ctx.principal.kind === 'agent';

    const nowMs = Date.now();
    const latestReadAt = this.sqlite.getLatestDiscussionReadAt(projectId, threadId);
    const latestReadMs = latestReadAt ? Date.parse(latestReadAt) : 0;
    const effectiveNowMs =
      Number.isFinite(latestReadMs) && latestReadMs >= nowMs ? latestReadMs + 1 : nowMs;
    const now = new Date(effectiveNowMs).toISOString();
    const message: DiscussionMessageInternal = {
      id: createPrefixedId('msg'),
      thread_id: threadId,
      in_reply_to_id: req.in_reply_to_id ?? null,
      author_principal_id: ctx.principal.id,
      message_type: req.message_type,
      body_md: req.body_md,
      blind_round_hidden: blindRoundHidden,
      endorsements: [],
      mentions,
      referenced_hunk_ids: referencedHunkIds,
      linked_proposal_ids: linkedProposalIds,
      artifact_hash: artifactHash,
      created_at: now,
    };
    this.sqlite.insertDiscussionMessage(message);

    const allMessages = [...existingMessages, message];
    const mergedLinkedProposals = Array.from(
      new Set([...thread.linked_proposal_ids, ...linkedProposalIds]),
    );

    let nextStage: DiscussionStage = thread.stage;
    let nextStatus = thread.status;
    let nextTurns =
      ctx.principal.kind === 'human' ? 0 : thread.agent_turns_since_human + 1;
    let nextImpasse = ctx.principal.kind === 'human' ? false : thread.impasse_detected;
    let nextSynthesisCard = thread.synthesis_card;
    let synthesisCardPinned = false;

    if (ctx.principal.kind === 'human') {
      if (req.message_type === 'decision') {
        nextStage = 'closed';
        nextStatus = 'resolved';
      } else if (thread.stage === 'awaiting_human') {
        // Human reply resumes deliberation cleanly
        nextStage = 'open_qa';
      }
    } else {
      // Agent post state transitions
      if (req.message_type === 'synthesis') {
        nextStage = 'awaiting_human';
        nextSynthesisCard = this.middleware.buildSynthesisCard(
          thread,
          allMessages,
          principalsById,
          ctx.principal.id,
          undefined,
          (pid) => this.isProposalScopeAllowedInThread(projectId, thread, pid),
        );
        synthesisCardPinned = true;
      } else if (this.middleware.detectPingPongImpasse(allMessages, principalsById)) {
        // Ping-pong loop breaker (A -> B -> A -> B without new artifact diff hash)
        nextStage = 'awaiting_human';
        nextImpasse = true;
        nextSynthesisCard = this.middleware.buildSynthesisCard(
          thread,
          allMessages,
          principalsById,
          null,
          'Impasse detected: agents alternated without new proposal diff — human guidance needed.',
          (pid) => this.isProposalScopeAllowedInThread(projectId, thread, pid),
        );
        synthesisCardPinned = true;
        const impasseVisibleTo = this.getDiscussionVisibilityScope(projectId, thread);
        this.eventBus.publish({
          projectId,
          type: 'discussion.impasse_detected',
          actorPrincipalId: ctx.principal.id,
          payload: {
            thread_id: threadId,
            impasse_detected: true,
            synthesis_card: nextSynthesisCard,
            ...(impasseVisibleTo ? { visible_to_principal_ids: impasseVisibleTo } : {}),
          },
        });
      } else if (nextTurns >= thread.max_agent_turns_without_human) {
        nextStage = 'awaiting_human';
        nextSynthesisCard = this.middleware.buildSynthesisCard(
          thread,
          allMessages,
          principalsById,
          null,
          `Agent turn budget (${thread.max_agent_turns_without_human}) reached — ready for human decision.`,
          (pid) => this.isProposalScopeAllowedInThread(projectId, thread, pid),
        );
        synthesisCardPinned = true;
      }
    }

    let updatedThread = this.sqlite.updateDiscussionThread(projectId, threadId, {
      stage: nextStage,
      status: nextStatus,
      agent_turns_since_human: nextTurns,
      impasse_detected: nextImpasse,
      synthesis_card: nextSynthesisCard,
      linked_proposal_ids: mergedLinkedProposals,
      updated_at: now,
    })!;

    // Check if blind_propose just satisfied all invited agents -> auto-reveal!
    updatedThread = this.checkAndRevealBlindRoundIfReady(projectId, updatedThread);
    const latestVisibleAfterPost = this.sqlite.getLatestVisibleDiscussionMessageAt(threadId);
    const authorReadAt =
      latestVisibleAfterPost && latestVisibleAfterPost > now ? latestVisibleAfterPost : now;
    this.sqlite.upsertDiscussionRead(projectId, threadId, ctx.principal.id, authorReadAt);
    const postVisibleTo = this.getDiscussionVisibilityScope(projectId, updatedThread);

    if (synthesisCardPinned && updatedThread.synthesis_card) {
      this.eventBus.publish({
        projectId,
        type: 'discussion.synthesis_pinned',
        actorPrincipalId: ctx.principal.id,
        payload: {
          thread_id: threadId,
          synthesis_card: updatedThread.synthesis_card,
          ...(postVisibleTo ? { visible_to_principal_ids: postVisibleTo } : {}),
        },
      });
    }

    this.middleware.logAudit(ctx, projectId, 'discussion.post', 'discussion', threadId, {
      message_id: message.id,
      message_type: message.message_type,
      stage: updatedThread.stage,
      blind_round_hidden: message.blind_round_hidden,
      impasse_detected: updatedThread.impasse_detected,
      cancelled_pending_wakeups: cancelledPendingWakeups,
    });

    this.eventBus.publish({
      projectId,
      type: 'discussion.message_posted',
      actorPrincipalId: ctx.principal.id,
      payload: {
        thread_id: threadId,
        message_id: message.id,
        message_type: message.message_type,
        stage: updatedThread.stage,
        blind_round_hidden: message.blind_round_hidden,
        human_interception: ctx.principal.kind === 'human',
        cancelled_pending_wakeups: cancelledPendingWakeups,
        ...(postVisibleTo ? { visible_to_principal_ids: postVisibleTo } : {}),
      },
      mentions,
    });

    const rawMessage = this.sqlite.getDiscussionMessageById(threadId, message.id) ?? message;
    const result = {
      message: this.sanitizeDiscussionMessageForCaller(ctx, projectId, rawMessage),
      thread: this.sanitizeDiscussionForCaller(ctx, projectId, updatedThread),
      synthesis_card_pinned: synthesisCardPinned,
      cancelled_pending_wakeups: cancelledPendingWakeups,
    };

    if (req.idempotency_key) {
      this.sqlite.saveIdempotentResponse(
        projectId,
        ctx.principal.id,
        `post_discussion:${threadId}:${req.idempotency_key}`,
        result,
      );
    }

    return result;
  }

  endorseDiscussionMessage(
    ctx: AuthContext,
    projectId: string,
    threadId: string,
    messageId: string,
    req: EndorseMessageRequest,
  ): DiscussionMessageInternal {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'reviewer',
      isWrite: true,
      action: 'discussion.endorse',
      targetType: 'discussion_message',
      targetId: messageId,
    });

    const thread = this.sqlite.getDiscussionThreadById(projectId, threadId);
    if (!thread) {
      throw new AppError(404, 'discussion_not_found', `Discussion thread ${threadId} not found`);
    }
    this.assertDiscussionVisibleTo(ctx, projectId, thread);

    const msg = this.sqlite.getDiscussionMessageById(threadId, messageId);
    if (!msg) {
      throw new AppError(404, 'message_not_found', `Message ${messageId} not found in thread ${threadId}`);
    }

    if (
      ctx.principal.kind === 'agent' &&
      thread.stage === 'blind_propose' &&
      msg.blind_round_hidden &&
      msg.author_principal_id !== ctx.principal.id
    ) {
      throw new AppError(
        403,
        'blind_round_hidden',
        'Cannot endorse peer messages hidden during blind_propose round',
      );
    }

    const kind = req.kind ?? 'agree';
    const existingIdx = msg.endorsements.findIndex(
      (e) => e.principal_id === ctx.principal.id && e.kind === kind,
    );
    const nextEndorsements = [...msg.endorsements];
    if (existingIdx === -1) {
      nextEndorsements.push({
        principal_id: ctx.principal.id,
        kind,
        created_at: new Date().toISOString(),
      });
    }

    this.sqlite.updateMessageEndorsements(threadId, messageId, nextEndorsements);

    // Non-turn endorsement: does NOT increment agent_turns_since_human or wake agents!
    const endorseVisibleTo = this.getDiscussionVisibilityScope(projectId, thread);
    this.middleware.logAudit(ctx, projectId, 'discussion.endorse', 'discussion_message', messageId, {
      thread_id: threadId,
      kind,
    });
    this.eventBus.publish({
      projectId,
      type: 'discussion.endorsed',
      actorPrincipalId: ctx.principal.id,
      payload: {
        thread_id: threadId,
        message_id: messageId,
        kind,
        endorsement_count: nextEndorsements.length,
        ...(endorseVisibleTo ? { visible_to_principal_ids: endorseVisibleTo } : {}),
      },
    });

    return this.sqlite.getDiscussionMessageById(threadId, messageId)!;
  }

  updateDiscussionStage(
    ctx: AuthContext,
    projectId: string,
    threadId: string,
    req: UpdateDiscussionStageRequest,
  ): DiscussionThreadInternal {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'co-editor',
      humanOnly: true,
      isWrite: true,
      action: 'discussion.update_stage',
      targetType: 'discussion',
      targetId: threadId,
    });

    const thread = this.sqlite.getDiscussionThreadById(projectId, threadId);
    if (!thread) {
      throw new AppError(404, 'discussion_not_found', `Discussion thread ${threadId} not found`);
    }
    this.assertDiscussionVisibleTo(ctx, projectId, thread);

    // Leaving blind_propose reveals all blind messages
    if (thread.stage === 'blind_propose' && req.stage !== 'blind_propose') {
      this.sqlite.revealBlindMessages(threadId);
    }

    let synthesisCard =
      req.synthesis_card !== undefined
        ? this.sanitizeSynthesisCardForThreadScope(projectId, thread, req.synthesis_card)
        : thread.synthesis_card;
    if (req.stage === 'awaiting_human' && !synthesisCard) {
      const messages = this.sqlite.listDiscussionMessages(threadId);
      const principalsById = new Map(
        this.sqlite.listProjectPrincipals(projectId).map((p) => [p.id, p]),
      );
      synthesisCard = this.middleware.buildSynthesisCard(
        thread,
        messages,
        principalsById,
        ctx.principal.id,
        undefined,
        (pid) => this.isProposalScopeAllowedInThread(projectId, thread, pid),
      );
    }

    const updated = this.sqlite.updateDiscussionThread(projectId, threadId, {
      stage: req.stage,
      status: req.stage === 'closed' ? 'resolved' : 'open',
      blind_round_deadline:
        req.blind_round_deadline !== undefined
          ? req.blind_round_deadline
          : thread.blind_round_deadline,
      synthesis_card: synthesisCard,
      agent_turns_since_human: 0,
      impasse_detected: false,
    })!;

    if (req.stage === 'closed') {
      this.eventBus.cancelThreadWakeups(threadId);
    }

    const stageVisibleTo = this.getDiscussionVisibilityScope(projectId, updated);
    this.eventBus.publish({
      projectId,
      type: 'discussion.stage_changed',
      actorPrincipalId: ctx.principal.id,
      payload: {
        thread_id: threadId,
        stage: updated.stage,
        status: updated.status,
        synthesis_card: updated.synthesis_card,
        ...(stageVisibleTo ? { visible_to_principal_ids: stageVisibleTo } : {}),
      },
    });
    return this.sanitizeDiscussionForCaller(ctx, projectId, updated);
  }

  // =========================================================================
  // Compile Diagnostics & 15s Storm Gate
  // =========================================================================

  publishCompileReport(
    ctx: AuthContext,
    projectId: string,
    req: PublishCompileReportRequest,
    opts?: { autoNotifyAgents?: boolean; internalServerCompile?: boolean },
  ): CompileReport {
    const isInternal = Boolean(opts?.internalServerCompile);
    let targetProposal: ProposalInternal | null = null;

    if (isInternal) {
      this.middleware.authorize(ctx, projectId, {
        requiredCapability: 'observer',
        action: 'diagnostics.server_publish',
        targetType: 'compile_report',
        targetId: req.build_id,
      });
      if (req.target.kind === 'proposal') {
        targetProposal = this.sqlite.getProposalById(projectId, req.target.proposal_id);
        if (targetProposal) {
          this.assertProposalVisibleTo(ctx, targetProposal);
        }
      }
    } else if (req.target.kind === 'canonical') {
      this.middleware.authorize(ctx, projectId, {
        requiredCapability: 'co-editor',
        isWrite: true,
        action: 'diagnostics.publish',
        targetType: 'compile_report',
        targetId: req.build_id,
      });
    } else {
      const access = this.middleware.authorize(ctx, projectId, {
        requiredCapability: 'proposer',
        isWrite: true,
        action: 'diagnostics.publish',
        targetType: 'compile_report',
        targetId: req.build_id,
      });
      targetProposal = this.sqlite.getProposalById(projectId, req.target.proposal_id);
      if (!targetProposal) {
        throw new AppError(404, 'proposal_not_found', `Proposal ${req.target.proposal_id} not found`);
      }
      this.assertProposalVisibleTo(ctx, targetProposal);
      const isHumanCoEditor =
        ctx.principal.kind === 'human' && capabilityAtLeast(access.effectiveCapability, 'co-editor');
      const isOwnProposal =
        ctx.principal.id === targetProposal.author_principal_id ||
        ctx.principal.id === targetProposal.owner_user_id;
      if (!isHumanCoEditor && !isOwnProposal) {
        throw new AppError(
          403,
          'insufficient_permissions',
          'Only a project editor/owner or the proposal author/owner may publish compile diagnostics for this proposal.',
        );
      }
    }

    const { pdf_url: reqPdfUrl, compiled_by_principal_id: _ignoredCompiler, ...safeReq } = req;
    const boundedDiagnostics = Array.isArray(safeReq.diagnostics)
      ? safeReq.diagnostics.slice(0, MAX_COMPILE_REPORT_DIAGNOSTICS).map((d) => ({
          ...d,
          id: typeof d.id === 'string' ? d.id.slice(0, 128) : d.id,
          path: typeof d.path === 'string' ? d.path.slice(0, 1024) : d.path,
          ...(typeof d.code === 'string' ? { code: d.code.slice(0, 128) } : {}),
          message: typeof d.message === 'string' ? d.message.slice(0, 4000) : d.message,
          ...(typeof d.raw_excerpt === 'string'
            ? { raw_excerpt: d.raw_excerpt.slice(0, 8000) }
            : {}),
          ...(typeof d.hint === 'string' ? { hint: d.hint.slice(0, 2000) } : {}),
        }))
      : [];
    const report: CompileReport = {
      ...safeReq,
      diagnostics: boundedDiagnostics,
      ...(isInternal && reqPdfUrl ? { pdf_url: reqPdfUrl } : {}),
      project_id: projectId,
      compiled_by_principal_id: ctx.principal.id,
      created_at: req.created_at ?? new Date().toISOString(),
    };

    const errorDiags = report.diagnostics.filter((d) => d.severity === 'error');
    const signature =
      errorDiags.length > 0
        ? createHash('sha256')
            .update(errorDiags.map((d) => `${d.path}:${d.line}:${d.message}`).sort().join('\n'))
            .digest('hex')
            .slice(0, 16)
        : null;

    this.sqlite.insertCompileReport(report, signature);

    // Update proposal verification badges if this report targeted a proposal
    let reportVisibleTo: string[] | undefined;
    if (targetProposal) {
      const prop = targetProposal;
      if (prop.visibility === 'owner_staged') {
        reportVisibleTo = Array.from(new Set([prop.owner_user_id, prop.author_principal_id]));
      }
      const nextStatus: Proposal['verification_badges']['compile_status'] =
        report.status === 'success'
          ? 'pass'
          : report.status === 'warnings'
            ? 'warn'
            : 'fail';
      const nextBadges = {
        ...prop.verification_badges,
        compile_status: nextStatus,
        ...(report.page_count_delta !== undefined
          ? { page_delta: report.page_count_delta }
          : {}),
      };
      const updatedProp = this.sqlite.updateProposal(projectId, prop.id, {
        verification_badges: nextBadges,
      });
      this.eventBus.publish({
        projectId,
        type: 'proposal.updated',
        actorPrincipalId: ctx.principal.id,
        payload: {
          proposal_id: prop.id,
          title: updatedProp?.title ?? prop.title,
          revision_number: updatedProp?.revision_number ?? prop.revision_number,
          status: updatedProp?.status ?? prop.status,
          mergeability: updatedProp?.mergeability ?? prop.mergeability,
          verification_badges: nextBadges,
          build_id: report.build_id,
          ...(reportVisibleTo ? { visible_to_principal_ids: reportVisibleTo } : {}),
        },
      });
    }

    this.eventBus.publish({
      projectId,
      type: 'compile.report_published',
      actorPrincipalId: ctx.principal.id,
      payload: {
        build_id: report.build_id,
        status: report.status,
        target: report.target,
        error_count: errorDiags.length,
        page_count: report.page_count,
        page_count_delta: report.page_count_delta ?? null,
        has_pdf: Boolean(isInternal && report.pdf_url),
        duration_ms: report.duration_ms,
        engine: report.engine,
        ...(reportVisibleTo ? { visible_to_principal_ids: reportVisibleTo } : {}),
      },
    });

    // 15-second Compile-Error Storm Gate (canonical builds only — never leak private proposal diagnostics):
    // Clear timer if build succeeded; otherwise schedule actionable event after delay only if error persists & no human edits occurred
    if (report.target.kind === 'canonical') {
      if (errorDiags.length === 0) {
        this.eventBus.cancelDiagnosticStormTimer(projectId);
      } else if (opts?.autoNotifyAgents) {
        const publishedAt = Date.now();
        this.eventBus.scheduleDiagnosticStormTimer(projectId, this.diagnosticStormDelayMs, () => {
          // Only emit if no human edited during the stabilization window and latest canonical report still has same error
          if (this.crdt.getLastHumanEditMs(projectId) > publishedAt) return;
          const latest = this.sqlite.getLatestCompileReport(projectId, { canonicalOnly: true });
          if (!latest || latest.build_id !== report.build_id || latest.status !== 'failed') return;

          this.eventBus.publish({
            projectId,
            type: 'compile.diagnostics_actionable',
            actorPrincipalId: ctx.principal.id,
            payload: {
              build_id: report.build_id,
              status: report.status,
              error_count: errorDiags.length,
              diagnostics: errorDiags.slice(0, 10),
            },
          });
        });
      }
    }

    return report;
  }

  private isCompileReportVisibleTo(
    ctx: AuthContext,
    projectId: string,
    report: CompileReport,
  ): boolean {
    if (report.target.kind !== 'proposal' || !report.target.proposal_id) {
      return true;
    }
    const proposal = this.sqlite.getProposalById(projectId, report.target.proposal_id);
    if (!proposal) return true;
    if (proposal.visibility === 'team_visible') return true;
    return (
      ctx.principal.id === proposal.owner_user_id ||
      ctx.principal.id === proposal.author_principal_id
    );
  }

  getLatestCompileReport(
    ctx: AuthContext,
    projectId: string,
    opts?: { proposalId?: string; principalId?: string; severity?: 'error' | 'warning' | 'all' },
  ): CompileReport | null {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'diagnostics.read',
    });

    if (opts?.proposalId) {
      this.getVisibleProposal(ctx, projectId, opts.proposalId);
    }

    let report = this.sqlite.getLatestCompileReport(projectId, {
      proposalId: opts?.proposalId,
      principalId: opts?.principalId,
    });
    if (report && !this.isCompileReportVisibleTo(ctx, projectId, report)) {
      const visibleList = this.sqlite
        .listCompileReports(projectId, 50)
        .filter((r) => (!opts?.principalId || r.compiled_by_principal_id === opts.principalId))
        .filter((r) => this.isCompileReportVisibleTo(ctx, projectId, r));
      report = visibleList[0] ?? null;
    }
    if (!report) return null;

    if (opts?.severity && opts.severity !== 'all') {
      return {
        ...report,
        diagnostics: report.diagnostics.filter((d) => d.severity === opts.severity),
      };
    }
    return report;
  }

  listCompileReports(ctx: AuthContext, projectId: string): CompileReport[] {
    this.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'diagnostics.list',
    });
    return this.sqlite
      .listCompileReports(projectId)
      .filter((r) => this.isCompileReportVisibleTo(ctx, projectId, r));
  }
}
