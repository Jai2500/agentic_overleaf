import {
  API_BASE_PATH,
  type AuditEvent,
  type AuthSessionResponse,
  type ClashGroup,
  type CommentThread,
  type CompileDiagnostic,
  type CompileReport,
  type ConflictHunk,
  type CreateCommentRequest,
  type CreateDiscussionRequest,
  type CreateFileRequest,
  type CreateProjectRequest,
  type CreateProposalRequest,
  type CreateRevisionRequest,
  type DiscussionMessage,
  type DiscussionThread,
  type DocumentFile,
  type EndorseMessageRequest,
  type LinkCommentRequest,
  type MarkDiscussionReadResponse,
  type MergeProposalRequest,
  type MergeWarning,
  type PostDiscussionMessageRequest,
  type Principal,
  type Project,
  type ProjectInviteRole,
  type ProjectManifestResponse,
  type ProjectMemberInfo,
  type ProjectMemberRole,
  type PromoteCommentRequest,
  type Proposal,
  type ProposalHunk,
  type ProposalRevisionCompareMode,
  type ProposalRevisionDiffResponse,
  type ProposalRevisionListResponse,
  type RegisterAgentRequest,
  type RegisterAgentResponse,
  type RegisterHumanRequest,
  type RejectProposalRequest,
  type RenameFileRequest,
  type Revision,
  type RoleInviteCodes,
  type SoftLease,
  type SyncTeXForwardResult,
  type SyncTeXInverseResult,
  type TrackChangeOverlap,
  type UpdateAgentRequest,
  type UpdateCommentStatusRequest,
  type UpdateDiscussionStageRequest,
  type UpdateProjectPolicyRequest,
  type UpdateProposalRequest,
  type UpdateProposalVisibilityRequest,
} from '@colatex/shared';
import type { LatexSection } from '@colatex/latex-merge';

const AUTH_TOKEN_STORAGE_KEY = 'colatex_session_token';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export interface ProjectSummary extends Project {
  invite_code?: string;
}

export interface ProjectSectionSummary extends LatexSection {
  open_proposals: number;
  open_comments: number;
}

export interface ProjectSectionsResponse {
  rev_id: string;
  sections: ProjectSectionSummary[];
}

export interface CompareProposalsOverlap {
  a: string;
  b: string;
  path: string;
  overlap_lines: [number, number];
  clash_type: 'adjacent' | 'overlapping';
}

export interface CompareProposalsFileGroup {
  file_path: string;
  proposals: Array<{
    proposal_id: string;
    title: string;
    author_principal_id: string;
    hunks: ProposalHunk[];
  }>;
}

export interface CompareProposalsResult {
  common_base_rev: string | null;
  head_rev: string | null;
  pairwise_overlaps: CompareProposalsOverlap[];
  side_by_side_hunks: CompareProposalsFileGroup[];
}

export interface AgentsMdSource {
  project_id: string;
  project_name: string;
  updated_at: string;
  content_preview: string;
  content: string;
}

export interface ProjectZipImportSummary {
  imported_files_count: number;
  text_files_count: number;
  binary_files_count: number;
  root_tex_path: string | null;
  skipped_count: number;
}

export interface ProjectZipImportResponse {
  project: ProjectSummary;
  import_summary: ProjectZipImportSummary;
}

export interface HubCompileStatusResponse {
  enabled: boolean;
  available: boolean;
  engine: string | null;
  active_build_id: string | null;
  latest_report: CompileReport | null;
  active_jobs: number;
}

export interface HubCompileResultResponse {
  build_id: string;
  report: CompileReport;
  pdf_url: string;
  cached?: boolean;
}

export interface HubCompileOptions {
  force?: boolean;
  fastDraft?: boolean;
}

export interface ProposalFileDetail {
  base: string;
  proposed: string;
  current?: string;
  merged?: string;
  merged_hash?: string;
  has_drift?: boolean;
  no_op_merge?: boolean;
}

export interface ProposalConflictReport {
  proposal_id: string;
  proposal_revision?: number;
  proposal_head_commit_oid?: string;
  mergeability: Proposal['mergeability'];
  conflicts: ConflictHunk[];
  clash_groups?: ClashGroup[];
  live_head_vector?: Record<string, string>;
  merged_hashes?: Record<string, string>;
  merge_warnings?: MergeWarning[];
  track_change_overlaps?: TrackChangeOverlap[];
  no_op_merge?: boolean;
}

export interface ProposalDetail extends Proposal {
  conflicts?: ConflictHunk[];
  files?: Record<string, ProposalFileDetail>;
  live_head_oid?: string | null;
  live_head_vector?: Record<string, string>;
  merge_warnings?: MergeWarning[];
  track_change_overlaps?: TrackChangeOverlap[];
}

export interface ReadFileResponse {
  content: string;
  rev_id?: string;
  etag?: string;
  path?: string;
}

export interface MergeProposalResponse {
  proposal?: Proposal;
  revision?: Revision;
  delegated_synthesis?: boolean;
  discussion_id?: string;
}

export interface RevisionDiffResponse {
  from_revision_id: string;
  to_revision_id: string;
  files: Array<{
    path: string;
    old_content: string;
    new_content: string;
    additions: number;
    deletions: number;
  }>;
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
    proposal_id?: string | null;
    proposal_title?: string | null;
    proposed_by?: string | null;
    approved_by?: string | null;
    agent_owner?: string | null;
    harness_hint?: string | null;
    files_touched?: string[];
  }>;
  disclosure_markdown?: string;
  disclosure_latex?: string;
}

export interface BlobUploadResponse {
  sha256: string;
  size_bytes: number;
  mime_type: string;
  url: string;
}

let inMemoryToken: string | null = null;

/**
 * Returns the in-memory session token (never persisted to `localStorage`; browser reloads
 * authenticate via the `HttpOnly` `colatex_session` cookie with `credentials: 'include'`).
 */
export function getAuthToken(): string | null {
  return inMemoryToken;
}

export function setAuthToken(token: string | null): void {
  inMemoryToken = token;
  // Purge any legacy plaintext session token left in localStorage from older builds
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
    } catch {
      // ignore storage errors
    }
  }
}

/**
 * Unwraps array responses whether the server returns a bare array or `{ [key]: [...] }` / `{ items: [...] }`.
 */
export function unwrapList<T>(data: unknown, ...keys: string[]): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    for (const key of [...keys, 'items', 'data']) {
      if (Array.isArray(obj[key])) {
        return obj[key] as T[];
      }
    }
  }
  return [];
}

/**
 * Unwraps single-object responses whether bare or wrapped in `{ [key]: T }`.
 */
export function unwrapObject<T>(data: unknown, ...keys: string[]): T {
  if (data && typeof data === 'object') {
    const obj = data as Record<string, unknown>;
    for (const key of keys) {
      if (obj[key] !== undefined && obj[key] !== null) {
        return obj[key] as T;
      }
    }
  }
  return data as T;
}

export interface ApiRequestOptions {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  idempotencyKey?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Core relative-URL fetch wrapper (`/api/v1/...`). Zero hardcoded origins for LAN & WAN parity.
 */
export async function apiRequest<T>(path: string, options: ApiRequestOptions = {}): Promise<T> {
  const {
    method = 'GET',
    body,
    headers = {},
    signal,
    idempotencyKey,
    fetchImpl = fetch,
  } = options;

  const url = path.startsWith('/') ? path : `${API_BASE_PATH}/${path}`;
  const reqHeaders: Record<string, string> = {
    Accept: 'application/json',
    ...headers,
  };

  const token = getAuthToken();
  if (token && !reqHeaders.Authorization) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }
  if (idempotencyKey) {
    reqHeaders['Idempotency-Key'] = idempotencyKey;
  }

  let reqBody: BodyInit | undefined;
  if (body instanceof Blob || body instanceof ArrayBuffer || body instanceof FormData) {
    reqBody = body as BodyInit;
  } else if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
    reqBody = JSON.stringify(body);
  }

  const response = await fetchImpl(url, {
    method,
    headers: reqHeaders,
    body: reqBody,
    credentials: 'include',
    signal,
  });

  const contentType = response.headers.get('content-type') ?? '';
  const isJson = contentType.includes('application/json');

  if (!response.ok) {
    let code = `HTTP_${response.status}`;
    let message = response.statusText || `Request failed (${response.status})`;
    let details: Record<string, unknown> | undefined;

    if (isJson) {
      try {
        const errPayload = (await response.json()) as {
          error?: { code?: string; message?: string; details?: Record<string, unknown> } | string;
          message?: string;
        };
        if (errPayload.error && typeof errPayload.error === 'object') {
          code = errPayload.error.code ?? code;
          message = errPayload.error.message ?? message;
          details = errPayload.error.details;
        } else if (typeof errPayload.error === 'string') {
          message = errPayload.error;
        } else if (errPayload.message) {
          message = errPayload.message;
        }
      } catch {
        // Ignore parse failures on error responses
      }
    }
    throw new ApiClientError(response.status, code, message, details);
  }

  if (response.status === 204) {
    return undefined as T;
  }
  if (isJson) {
    return (await response.json()) as T;
  }
  return (await response.text()) as unknown as T;
}

export function buildProjectUrl(projectId: string, suffix: string): string {
  const cleanSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`;
  return `${API_BASE_PATH}/projects/${encodeURIComponent(projectId)}${cleanSuffix}`;
}

export function buildSseUrl(projectId: string, afterSeq?: number | 'latest'): string {
  const params = new URLSearchParams();
  if (typeof afterSeq === 'number' && afterSeq > 0) {
    params.set('after_seq', String(afterSeq));
  } else {
    params.set('after_seq', 'latest');
  }
  const qs = params.toString();
  return `${buildProjectUrl(projectId, '/events/sse')}${qs ? `?${qs}` : ''}`;
}

export function buildBlobUrl(projectId: string, sha256: string): string {
  return buildProjectUrl(projectId, `/blobs/${encodeURIComponent(sha256)}`);
}

export function buildHubBuildPdfUrl(projectId: string, buildId: string): string {
  return buildProjectUrl(projectId, `/compile/builds/${encodeURIComponent(buildId)}/output.pdf`);
}

/**
 * Derives a clean, human-readable project name from an uploaded `.zip` filename.
 * Strips directory prefixes and trailing `.zip`, tidies underscores/hyphens,
 * and falls back to `'Imported Project'` if nothing usable remains.
 */
export function deriveProjectNameFromZipFilename(filename: string): string {
  const baseName = (filename.split(/[/\\]/).pop() ?? '').trim();
  const withoutZip = baseName.replace(/\.zip$/i, '');
  const tidied = withoutZip
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return tidied || 'Imported Project';
}

function buildZipExportFilename(projectName?: string, fallbackId?: string): string {
  const raw = (projectName?.trim() || fallbackId?.trim() || 'colatex-project')
    .replace(/\.zip$/i, '')
    .replace(/[<>:"/\\|?*\u0000-\u001F]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `${raw || 'colatex-project'}.zip`;
}

function parseFilenameFromContentDisposition(header: string | null): string | null {
  if (!header) return null;
  const utf8Match = header.match(/filename\*=UTF-8''([^;\r\n]+)/i);
  if (utf8Match?.[1]) {
    try {
      const decoded = decodeURIComponent(utf8Match[1].trim());
      if (decoded) return decoded;
    } catch {
      // fall through
    }
  }
  const plainMatch = header.match(/filename="([^"]+)"|filename=([^;\r\n]+)/i);
  const candidate = (plainMatch?.[1] ?? plainMatch?.[2] ?? '').trim();
  return candidate || null;
}

/**
 * Extracts a bare `inv_...` invite code from either a raw code or a full/relative
 * invite URL such as `https://example.trycloudflare.com/?project=prj_1&invite=inv_abc`.
 */
export function extractInviteCode(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = trimmed.includes('://')
      ? new URL(trimmed)
      : trimmed.startsWith('/') || trimmed.startsWith('?')
        ? new URL(trimmed, 'http://localhost')
        : null;
    const fromParam = parsed?.searchParams.get('invite')?.trim();
    if (fromParam) return fromParam;
  } catch {
    // fall through to regex check
  }
  const match = trimmed.match(/(?:^|[?&])invite=([^&#\s]+)/i);
  if (match?.[1]) {
    try {
      return decodeURIComponent(match[1]).trim();
    } catch {
      return match[1].trim();
    }
  }
  return trimmed;
}

// ---- High-level Typed API Client ----

export const apiClient = {
  // Auth
  async createSession(
    input: RegisterHumanRequest & { access_secret?: string },
  ): Promise<AuthSessionResponse & { joined_project_id?: string | null }> {
    const normalizedInput: RegisterHumanRequest & { access_secret?: string } = input.invite_code
      ? { ...input, invite_code: extractInviteCode(input.invite_code) }
      : input;
    const res = await apiRequest<AuthSessionResponse & { joined_project_id?: string | null }>(
      `${API_BASE_PATH}/auth/session`,
      {
        method: 'POST',
        body: normalizedInput,
      },
    );
    if (res.token) {
      setAuthToken(res.token);
    }
    return res;
  },

  async getMe(): Promise<{ principal: Principal }> {
    const res = await apiRequest<unknown>(`${API_BASE_PATH}/auth/me`);
    const principal = unwrapObject<Principal>(res, 'principal', 'user');
    return { principal };
  },

  async signOut(fetchImpl?: typeof fetch): Promise<void> {
    try {
      await apiRequest<unknown>(`${API_BASE_PATH}/auth/logout`, {
        method: 'POST',
        fetchImpl,
      });
    } catch {
      // Always clear local token even if server is unreachable or already signed out
    } finally {
      setAuthToken(null);
    }
  },

  // Projects
  async listProjects(): Promise<ProjectSummary[]> {
    const res = await apiRequest<unknown>(`${API_BASE_PATH}/projects`);
    return unwrapList<ProjectSummary>(res, 'projects');
  },

  async listAgentsMdSources(): Promise<{ sources: AgentsMdSource[] }> {
    const res = await apiRequest<unknown>(`${API_BASE_PATH}/projects/agents-md-sources`);
    const sources = unwrapList<AgentsMdSource>(res, 'sources');
    return { sources };
  },

  async createProject(input: CreateProjectRequest): Promise<ProjectSummary> {
    const res = await apiRequest<unknown>(`${API_BASE_PATH}/projects`, {
      method: 'POST',
      body: input,
    });
    return unwrapObject<ProjectSummary>(res, 'project');
  },

  async importProjectZip(
    file: File,
    projectName?: string,
    fetchImpl?: typeof fetch,
  ): Promise<ProjectZipImportResponse> {
    const resolvedName = (projectName?.trim() || deriveProjectNameFromZipFilename(file.name)).trim();
    const buffer =
      typeof file.arrayBuffer === 'function'
        ? await file.arrayBuffer()
        : await new Response(file).arrayBuffer();
    return apiRequest<ProjectZipImportResponse>(`${API_BASE_PATH}/projects/import-zip`, {
      method: 'POST',
      body: buffer,
      headers: {
        'Content-Type': 'application/zip',
        'X-Project-Name': encodeURIComponent(resolvedName),
      },
      fetchImpl,
    });
  },

  async downloadProjectZip(
    projectId: string,
    projectName?: string,
    fetchImpl: typeof fetch = fetch,
  ): Promise<void> {
    const url = buildProjectUrl(projectId, '/export.zip');
    const headers: Record<string, string> = {
      Accept: 'application/zip, application/octet-stream',
    };
    const token = getAuthToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const response = await fetchImpl(url, {
      method: 'GET',
      headers,
      credentials: 'include',
    });

    if (!response.ok) {
      let code = `HTTP_${response.status}`;
      let message = response.statusText || `Export failed (${response.status})`;
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        try {
          const errPayload = (await response.json()) as {
            error?: { code?: string; message?: string } | string;
            message?: string;
          };
          if (errPayload.error && typeof errPayload.error === 'object') {
            code = errPayload.error.code ?? code;
            message = errPayload.error.message ?? message;
          } else if (typeof errPayload.error === 'string') {
            message = errPayload.error;
          } else if (errPayload.message) {
            message = errPayload.message;
          }
        } catch {
          // Ignore JSON parse errors on error payloads
        }
      }
      throw new ApiClientError(response.status, code, message);
    }

    const blob = await response.blob();
    const filename =
      parseFilenameFromContentDisposition(response.headers.get('content-disposition')) ??
      buildZipExportFilename(projectName, projectId);

    const objectUrl = URL.createObjectURL(blob);
    try {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = filename;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  },

  async joinProject(inviteCode: string, fetchImpl?: typeof fetch): Promise<ProjectSummary> {
    const normalized = extractInviteCode(inviteCode);
    const res = await apiRequest<unknown>(`${API_BASE_PATH}/projects/join`, {
      method: 'POST',
      body: { invite_code: normalized },
      fetchImpl,
    });
    return unwrapObject<ProjectSummary>(res, 'project');
  },

  async getProjectManifest(projectId: string): Promise<ProjectManifestResponse> {
    return apiRequest<ProjectManifestResponse>(buildProjectUrl(projectId, '/manifest'));
  },

  async updateMemberRole(
    projectId: string,
    principalId: string,
    role: ProjectMemberRole,
  ): Promise<{ member: ProjectMemberInfo; members: ProjectMemberInfo[] }> {
    return apiRequest<{ member: ProjectMemberInfo; members: ProjectMemberInfo[] }>(
      buildProjectUrl(projectId, `/members/${encodeURIComponent(principalId)}`),
      {
        method: 'PATCH',
        body: { role },
      },
    );
  },

  async removeMember(
    projectId: string,
    principalId: string,
  ): Promise<{ removed_principal_id: string; members: ProjectMemberInfo[] }> {
    return apiRequest<{ removed_principal_id: string; members: ProjectMemberInfo[] }>(
      buildProjectUrl(projectId, `/members/${encodeURIComponent(principalId)}`),
      {
        method: 'DELETE',
      },
    );
  },

  async rotateInviteLink(
    projectId: string,
    role: ProjectInviteRole,
  ): Promise<{ role: ProjectInviteRole; invite_code: string; role_invites: RoleInviteCodes }> {
    return apiRequest<{
      role: ProjectInviteRole;
      invite_code: string;
      role_invites: RoleInviteCodes;
    }>(buildProjectUrl(projectId, '/invites/rotate'), {
      method: 'POST',
      body: { role },
    });
  },

  async updateProjectPolicy(
    projectId: string,
    policy: UpdateProjectPolicyRequest,
  ): Promise<Project> {
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, '/policy'), {
      method: 'PATCH',
      body: policy,
    });
    return unwrapObject<Project>(res, 'project');
  },

  // Files & Blobs
  async createFile(projectId: string, input: CreateFileRequest): Promise<DocumentFile> {
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, '/files'), {
      method: 'POST',
      body: input,
    });
    return unwrapObject<DocumentFile>(res, 'file');
  },

  async renameFile(
    projectId: string,
    fileId: string,
    input: RenameFileRequest,
  ): Promise<DocumentFile> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(projectId, `/files/${encodeURIComponent(fileId)}`),
      {
        method: 'PATCH',
        body: input,
      },
    );
    return unwrapObject<DocumentFile>(res, 'file');
  },

  async deleteFile(projectId: string, fileId: string): Promise<void> {
    await apiRequest<void>(buildProjectUrl(projectId, `/files/${encodeURIComponent(fileId)}`), {
      method: 'DELETE',
    });
  },

  async readFile(
    projectId: string,
    filePath: string,
    params?: { rev?: string; proposal_id?: string },
  ): Promise<ReadFileResponse> {
    const qs = new URLSearchParams();
    if (params?.rev) qs.set('rev', params.rev);
    if (params?.proposal_id) qs.set('proposal_id', params.proposal_id);
    const suffix = `/files/${filePath.split('/').map(encodeURIComponent).join('/')}${qs.toString() ? `?${qs.toString()}` : ''}`;
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, suffix));
    if (typeof res === 'string') {
      return { content: res, path: filePath };
    }
    if (res && typeof res === 'object') {
      const obj = res as Record<string, unknown>;
      return {
        content: String(obj.content ?? ''),
        rev_id: typeof obj.rev_id === 'string' ? obj.rev_id : undefined,
        etag: typeof obj.etag === 'string' ? obj.etag : undefined,
        path: typeof obj.path === 'string' ? obj.path : filePath,
      };
    }
    return { content: '', path: filePath };
  },

  async getFileContent(
    projectId: string,
    filePath: string,
    params?: { rev?: string; proposal_id?: string },
  ): Promise<string> {
    const res = await this.readFile(projectId, filePath, params);
    return res.content;
  },

  async uploadBlob(projectId: string, file: File): Promise<BlobUploadResponse> {
    const buffer = await file.arrayBuffer();
    return apiRequest<BlobUploadResponse>(buildProjectUrl(projectId, '/blobs'), {
      method: 'POST',
      body: buffer,
      headers: {
        'Content-Type': file.type || 'application/octet-stream',
        'X-Filename': encodeURIComponent(file.name),
      },
    });
  },

  // Proposals & Clash Resolution
  async listProposals(projectId: string): Promise<Proposal[]> {
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, '/proposals'));
    return unwrapList<Proposal>(res, 'proposals');
  },

  async getProposal(projectId: string, proposalId: string): Promise<ProposalDetail> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(projectId, `/proposals/${encodeURIComponent(proposalId)}`),
    );
    return unwrapObject<ProposalDetail>(res, 'proposal');
  },

  async listProposalRevisions(
    projectId: string,
    proposalId: string,
  ): Promise<ProposalRevisionListResponse> {
    return apiRequest<ProposalRevisionListResponse>(
      buildProjectUrl(projectId, `/proposals/${encodeURIComponent(proposalId)}/revisions`),
    );
  },

  async getProposalRevisionDiff(
    projectId: string,
    proposalId: string,
    revNum: number,
    compareTo: ProposalRevisionCompareMode = 'base',
  ): Promise<ProposalRevisionDiffResponse> {
    const safeRev = Math.max(1, Math.floor(revNum));
    const params = new URLSearchParams({ compare_to: compareTo });
    return apiRequest<ProposalRevisionDiffResponse>(
      buildProjectUrl(
        projectId,
        `/proposals/${encodeURIComponent(proposalId)}/revisions/${safeRev}?${params.toString()}`,
      ),
    );
  },

  async createProposal(projectId: string, input: CreateProposalRequest): Promise<Proposal> {
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, '/proposals'), {
      method: 'POST',
      body: input,
      idempotencyKey: input.idempotency_key,
    });
    return unwrapObject<Proposal>(res, 'proposal');
  },

  async updateProposal(
    projectId: string,
    proposalId: string,
    input: UpdateProposalRequest,
  ): Promise<Proposal> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(projectId, `/proposals/${encodeURIComponent(proposalId)}`),
      {
        method: 'PATCH',
        body: input,
        idempotencyKey: input.idempotency_key,
      },
    );
    return unwrapObject<Proposal>(res, 'proposal');
  },

  async updateProposalVisibility(
    projectId: string,
    proposalId: string,
    input: UpdateProposalVisibilityRequest,
  ): Promise<Proposal> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(projectId, `/proposals/${encodeURIComponent(proposalId)}/visibility`),
      {
        method: 'PATCH',
        body: input,
      },
    );
    return unwrapObject<Proposal>(res, 'proposal');
  },

  async checkProposalConflicts(
    projectId: string,
    proposalId: string,
  ): Promise<ProposalConflictReport> {
    return apiRequest<ProposalConflictReport>(
      buildProjectUrl(projectId, `/proposals/${encodeURIComponent(proposalId)}/check-conflicts`),
      { method: 'POST', body: {} },
    );
  },

  async listClashGroups(projectId: string): Promise<ClashGroup[]> {
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, '/proposals/conflicts'));
    return unwrapList<ClashGroup>(res, 'clash_groups', 'clashes');
  },

  async compareProposals(
    projectId: string,
    proposalIds: string[],
  ): Promise<CompareProposalsResult> {
    return apiRequest<CompareProposalsResult>(
      buildProjectUrl(projectId, '/proposals/compare'),
      {
        method: 'POST',
        body: { proposal_ids: proposalIds },
      },
    );
  },

  async listSections(projectId: string): Promise<ProjectSectionsResponse> {
    return apiRequest<ProjectSectionsResponse>(buildProjectUrl(projectId, '/sections'));
  },

  async listAuditEvents(projectId: string): Promise<AuditEvent[]> {
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, '/audit'));
    return unwrapList<AuditEvent>(res, 'events', 'audit');
  },

  async listLeases(projectId: string): Promise<SoftLease[]> {
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, '/leases'));
    return unwrapList<SoftLease>(res, 'leases');
  },

  async mergeProposal(
    projectId: string,
    proposalId: string,
    input: MergeProposalRequest,
  ): Promise<MergeProposalResponse> {
    return apiRequest<MergeProposalResponse>(
      buildProjectUrl(projectId, `/proposals/${encodeURIComponent(proposalId)}/merge`),
      {
        method: 'POST',
        body: input,
        idempotencyKey: input.idempotency_key,
      },
    );
  },

  async rejectProposal(
    projectId: string,
    proposalId: string,
    input: RejectProposalRequest,
  ): Promise<Proposal> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(projectId, `/proposals/${encodeURIComponent(proposalId)}/reject`),
      {
        method: 'POST',
        body: input,
      },
    );
    return unwrapObject<Proposal>(res, 'proposal');
  },

  // Anchored Inline Comments
  async listComments(projectId: string): Promise<CommentThread[]> {
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, '/comments'));
    return unwrapList<CommentThread>(res, 'threads', 'comments');
  },

  async createComment(projectId: string, input: CreateCommentRequest): Promise<CommentThread> {
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, '/comments'), {
      method: 'POST',
      body: input,
      idempotencyKey: input.idempotency_key,
    });
    return unwrapObject<CommentThread>(res, 'thread', 'comment');
  },

  async updateCommentStatus(
    projectId: string,
    threadId: string,
    input: UpdateCommentStatusRequest,
  ): Promise<CommentThread> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(projectId, `/comments/${encodeURIComponent(threadId)}`),
      {
        method: 'PATCH',
        body: input,
      },
    );
    return unwrapObject<CommentThread>(res, 'thread');
  },

  async promoteComment(
    projectId: string,
    threadId: string,
    input: PromoteCommentRequest,
  ): Promise<DiscussionThread> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(projectId, `/comments/${encodeURIComponent(threadId)}/promote`),
      {
        method: 'POST',
        body: input,
      },
    );
    return unwrapObject<DiscussionThread>(res, 'discussion', 'thread');
  },

  async linkComment(
    projectId: string,
    threadId: string,
    input: LinkCommentRequest,
  ): Promise<CommentThread> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(projectId, `/comments/${encodeURIComponent(threadId)}/link`),
      {
        method: 'POST',
        body: input,
      },
    );
    return unwrapObject<CommentThread>(res, 'thread', 'comment');
  },

  // Structured Discussion Board
  async listDiscussions(projectId: string): Promise<DiscussionThread[]> {
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, '/discussions'));
    return unwrapList<DiscussionThread>(res, 'discussions', 'threads');
  },

  async createDiscussion(
    projectId: string,
    input: CreateDiscussionRequest,
  ): Promise<DiscussionThread> {
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, '/discussions'), {
      method: 'POST',
      body: input,
      idempotencyKey: input.idempotency_key,
    });
    return unwrapObject<DiscussionThread>(res, 'discussion', 'thread');
  },

  async listDiscussionMessages(
    projectId: string,
    threadId: string,
  ): Promise<DiscussionMessage[]> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(projectId, `/discussions/${encodeURIComponent(threadId)}/messages`),
    );
    return unwrapList<DiscussionMessage>(res, 'messages');
  },

  async postDiscussionMessage(
    projectId: string,
    threadId: string,
    input: PostDiscussionMessageRequest,
  ): Promise<DiscussionMessage> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(projectId, `/discussions/${encodeURIComponent(threadId)}/messages`),
      {
        method: 'POST',
        body: input,
        idempotencyKey: input.idempotency_key,
      },
    );
    return unwrapObject<DiscussionMessage>(res, 'message');
  },

  async endorseMessage(
    projectId: string,
    threadId: string,
    messageId: string,
    input: EndorseMessageRequest,
  ): Promise<DiscussionMessage> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(
        projectId,
        `/discussions/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}/endorse`,
      ),
      {
        method: 'POST',
        body: input,
      },
    );
    return unwrapObject<DiscussionMessage>(res, 'message');
  },

  async updateDiscussionStage(
    projectId: string,
    threadId: string,
    input: UpdateDiscussionStageRequest,
  ): Promise<DiscussionThread> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(projectId, `/discussions/${encodeURIComponent(threadId)}/stage`),
      {
        method: 'PATCH',
        body: input,
      },
    );
    return unwrapObject<DiscussionThread>(res, 'discussion', 'thread');
  },

  async linkProposalToDiscussion(
    projectId: string,
    threadId: string,
    proposalId: string,
  ): Promise<DiscussionThread> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(projectId, `/discussions/${encodeURIComponent(threadId)}/link-proposal`),
      {
        method: 'POST',
        body: { proposal_id: proposalId },
      },
    );
    return unwrapObject<DiscussionThread>(res, 'discussion', 'thread');
  },

  async markDiscussionRead(
    projectId: string,
    threadId: string,
  ): Promise<MarkDiscussionReadResponse> {
    return apiRequest<MarkDiscussionReadResponse>(
      buildProjectUrl(projectId, `/discussions/${encodeURIComponent(threadId)}/read`),
      {
        method: 'POST',
        body: {},
      },
    );
  },

  // Revisions & Provenance
  async listRevisions(projectId: string): Promise<Revision[]> {
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, '/revisions'));
    return unwrapList<Revision>(res, 'revisions');
  },

  async createRevision(projectId: string, input: CreateRevisionRequest): Promise<Revision> {
    const res = await apiRequest<unknown>(buildProjectUrl(projectId, '/revisions'), {
      method: 'POST',
      body: input,
    });
    return unwrapObject<Revision>(res, 'revision');
  },

  async getRevisionDiff(
    projectId: string,
    fromId: string,
    toId: string,
  ): Promise<RevisionDiffResponse> {
    return apiRequest<RevisionDiffResponse>(
      buildProjectUrl(
        projectId,
        `/revisions/${encodeURIComponent(fromId)}...${encodeURIComponent(toId)}`,
      ),
    );
  },

  async restoreRevision(
    projectId: string,
    revisionId: string,
    mode: 'direct' | 'proposal' = 'direct',
  ): Promise<{ revision?: Revision; proposal?: Proposal }> {
    return apiRequest<{ revision?: Revision; proposal?: Proposal }>(
      buildProjectUrl(projectId, `/revisions/${encodeURIComponent(revisionId)}/restore`),
      {
        method: 'POST',
        body: { mode },
      },
    );
  },

  async getProvenanceReport(projectId: string): Promise<ProvenanceReport> {
    return apiRequest<ProvenanceReport>(buildProjectUrl(projectId, '/provenance'));
  },

  // Agents & Diagnostics
  async registerAgent(
    projectId: string,
    input: RegisterAgentRequest & {
      avatar_color?: string;
      avatar_url?: string | null;
    },
    fetchImpl?: typeof fetch,
  ): Promise<RegisterAgentResponse> {
    return apiRequest<RegisterAgentResponse>(buildProjectUrl(projectId, '/agents'), {
      method: 'POST',
      body: input,
      fetchImpl,
    });
  },

  async updateAgent(
    projectId: string,
    agentId: string,
    input: UpdateAgentRequest & {
      display_name?: string;
      role_tag?: string | null;
      harness_hint?: string | null;
      avatar_color?: string;
      avatar_url?: string | null;
    },
    fetchImpl?: typeof fetch,
  ): Promise<Principal> {
    const res = await apiRequest<unknown>(
      buildProjectUrl(projectId, `/agents/${encodeURIComponent(agentId)}`),
      {
        method: 'PATCH',
        body: input,
        fetchImpl,
      },
    );
    return unwrapObject<Principal>(res, 'principal', 'agent');
  },

  async getLatestCompileReport(
    projectId: string,
    opts?: { proposalId?: string; severity?: 'error' | 'warning' | 'all' },
    fetchImpl?: typeof fetch,
  ): Promise<CompileReport | null> {
    const params = new URLSearchParams();
    if (opts?.proposalId) params.set('proposal_id', opts.proposalId);
    if (opts?.severity) params.set('severity', opts.severity);
    const qs = params.toString();
    const path = qs ? `/diagnostics/latest?${qs}` : '/diagnostics/latest';
    try {
      const res = await apiRequest<unknown>(buildProjectUrl(projectId, path), { fetchImpl });
      if (!res) return null;
      return unwrapObject<CompileReport>(res, 'report', 'compile_report');
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 404) return null;
      throw err;
    }
  },

  async getLatestDiagnostics(projectId: string): Promise<CompileReport | null> {
    return this.getLatestCompileReport(projectId);
  },

  // Hub-Side Fallback Compiler
  async getHubCompileStatus(
    projectId: string,
    fetchImpl?: typeof fetch,
  ): Promise<HubCompileStatusResponse> {
    return apiRequest<HubCompileStatusResponse>(
      buildProjectUrl(projectId, '/compile/status'),
      { fetchImpl },
    );
  },

  async triggerHubCompile(
    projectId: string,
    optsOrFetch?: HubCompileOptions | typeof fetch,
    fetchImplArg?: typeof fetch,
  ): Promise<HubCompileResultResponse> {
    const opts = typeof optsOrFetch === 'function' ? undefined : optsOrFetch;
    const fetchImpl = typeof optsOrFetch === 'function' ? optsOrFetch : fetchImplArg;
    const body: Record<string, unknown> = {};
    if (opts?.force !== undefined) body.force = opts.force;
    if (opts?.fastDraft !== undefined) body.fast_draft = opts.fastDraft;
    return apiRequest<HubCompileResultResponse>(
      buildProjectUrl(projectId, '/compile'),
      {
        method: 'POST',
        body,
        fetchImpl,
      },
    );
  },

  async triggerHubProposalCompile(
    projectId: string,
    proposalId: string,
    optsOrFetch?: HubCompileOptions | typeof fetch,
    fetchImplArg?: typeof fetch,
  ): Promise<HubCompileResultResponse> {
    const opts = typeof optsOrFetch === 'function' ? undefined : optsOrFetch;
    const fetchImpl = typeof optsOrFetch === 'function' ? optsOrFetch : fetchImplArg;
    const body: Record<string, unknown> = {};
    if (opts?.force !== undefined) body.force = opts.force;
    if (opts?.fastDraft !== undefined) body.fast_draft = opts.fastDraft;
    return apiRequest<HubCompileResultResponse>(
      buildProjectUrl(projectId, `/proposals/${encodeURIComponent(proposalId)}/compile`),
      {
        method: 'POST',
        body,
        fetchImpl,
      },
    );
  },

  async hubSynctexForward(
    projectId: string,
    buildId: string,
    file: string,
    line: number,
    col = 1,
    fetchImpl?: typeof fetch,
  ): Promise<SyncTeXForwardResult | null> {
    const qs = new URLSearchParams({
      file,
      line: String(line),
      col: String(col),
    });
    try {
      return await apiRequest<SyncTeXForwardResult>(
        buildProjectUrl(
          projectId,
          `/compile/builds/${encodeURIComponent(buildId)}/synctex/forward?${qs.toString()}`,
        ),
        { fetchImpl },
      );
    } catch {
      return null;
    }
  },

  async hubSynctexInverse(
    projectId: string,
    buildId: string,
    page: number,
    x: number,
    y: number,
    fetchImpl?: typeof fetch,
  ): Promise<SyncTeXInverseResult | null> {
    const qs = new URLSearchParams({
      page: String(page),
      x: String(Math.round(x * 100) / 100),
      y: String(Math.round(y * 100) / 100),
    });
    try {
      return await apiRequest<SyncTeXInverseResult>(
        buildProjectUrl(
          projectId,
          `/compile/builds/${encodeURIComponent(buildId)}/synctex/inverse?${qs.toString()}`,
        ),
        { fetchImpl },
      );
    } catch {
      return null;
    }
  },

  async askAgentToFixDiagnostic(
    projectId: string,
    diagnostic: CompileDiagnostic,
    agentHandle: string,
  ): Promise<DiscussionThread> {
    return apiClient.createDiscussion(projectId, {
      title: `Fix compile ${diagnostic.severity}: ${diagnostic.path}${diagnostic.line ? `:${diagnostic.line}` : ''}`,
      scope_type: 'diagnostic',
      scope_ref: `${diagnostic.path}:${diagnostic.line ?? 1}`,
      topics: ['compile-errors'],
      stage: 'open_qa',
      initial_message: {
        message_type: 'question',
        body_md: `@${agentHandle} Please create an isolated Proposal to fix this compile ${diagnostic.severity}:\n\n- **File:** \`${diagnostic.path}\`${diagnostic.line ? ` (line ${diagnostic.line})` : ''}\n- **Message:** ${diagnostic.message}${diagnostic.hint ? `\n- **Hint:** ${diagnostic.hint}` : ''}`,
        mentions: [agentHandle],
      },
    });
  },
};
