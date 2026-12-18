import { createReadStream } from 'node:fs';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { formatProjectEventSseFrame } from '../adapters/eventBus.js';
import {
  API_BASE_PATH,
  AcquireSoftLeaseRequestSchema,
  CreateCommentRequestSchema,
  CreateDiscussionRequestSchema,
  CreateFileRequestSchema,
  CreateProjectRequestSchema,
  CreateProposalRequestSchema,
  CreateRevisionRequestSchema,
  EndorseMessageRequestSchema,
  LinkCommentRequestSchema,
  ListProposalsQuerySchema,
  PostDiscussionMessageRequestSchema,
  PromoteCommentRequestSchema,
  ProposalRevisionCompareModeSchema,
  PublishCompileReportRequestSchema,
  RegisterAgentRequestSchema,
  RegisterHumanRequestSchema,
  RejectProposalRequestSchema,
  RenameFileRequestSchema,
  RotateInviteLinkRequestSchema,
  UpdateAgentRequestSchema,
  UpdateCommentStatusRequestSchema,
  UpdateDiscussionStageRequestSchema,
  UpdateMemberRoleRequestSchema,
  UpdateProjectPolicyRequestSchema,
  UpdateProposalRequestSchema,
  UpdateProposalVisibilityRequestSchema,
  WS_KEEPALIVE_INTERVAL_MS,
  safeRecordSchema,
} from '@colatex/shared';
import type { ServerCompiler } from '../compiler/serverCompiler.js';
import { AppError } from '../errors.js';
import type { DomainKernel } from '../kernel/domainKernel.js';
import { SESSION_COOKIE_NAME, type AuthContext } from '../middleware/auth.js';
import { RATE_LIMIT_RULES, type RateLimiter } from '../middleware/rateLimit.js';
import type { SignedTokenService } from '../middleware/signedTokens.js';
import type { OriginValidator } from '../server.js';
import type { FlexibleHunkResolutionAction } from '../vcs/merge.js';

const LARGE_UPLOAD_BODY_LIMIT_BYTES = 50 * 1024 * 1024;

const LinkProposalToDiscussionRequestSchema = z.object({
  proposal_id: z.string().min(1),
});

const RegisterHumanExtendedSchema = RegisterHumanRequestSchema.extend({
  access_secret: z.string().max(256).optional(),
});

const JoinProjectSchema = z.object({
  invite_code: z.string().trim().min(1),
});

const CompareProposalsBodySchema = z.object({
  proposal_ids: z.array(z.string().min(1).max(128)).min(1).max(20),
});

const RestoreRevisionBodySchema = z.object({
  mode: z.enum(['direct', 'proposal']).default('direct'),
});

const ProposalRevisionDiffQuerySchema = z.object({
  compare_to: ProposalRevisionCompareModeSchema.default('base'),
});

const CompileTriggerBodySchema = z
  .object({
    force: z.boolean().optional(),
    fast_draft: z.boolean().optional(),
  })
  .optional();

const FlexibleResolutionSchema = z.object({
  kind: z.enum([
    'accept_canonical',
    'keep_canonical',
    'accept_incoming',
    'accept_both',
    'manual_edit',
    'delegate_agent_synthesis',
    'request_synthesis',
  ]),
  order: z.enum(['canonical_first', 'incoming_first']).optional(),
  separator: z.string().max(64).optional(),
  resolved_text: z.string().max(512_000).optional(),
  resolvedText: z.string().max(512_000).optional(),
  target_agent_id: z.string().max(128).optional(),
  targetAgentId: z.string().max(128).optional(),
  instruction: z.string().max(4000).optional(),
});

const FlexibleMergeProposalSchema = z.object({
  expected_live_head_vector: safeRecordSchema(z.string().max(1024), 500).optional(),
  expected_merged_hashes: safeRecordSchema(z.string().max(1024), 500).optional(),
  expected_proposal_revision: z.number().int().min(1).max(1_000_000).optional(),
  expected_head_commit_oid: z.string().regex(/^[0-9a-f]{40,64}$/i).optional(),
  acknowledge_warnings: z.boolean().optional(),
  track_change_policy: z.enum(['block_on_overlap', 'mark_stale']).optional(),
  hunk_resolutions: safeRecordSchema(FlexibleResolutionSchema, 500).default({}),
  commit_message: z.string().max(1000).optional(),
  idempotency_key: z.string().min(1).max(128).optional(),
});

const CreateDiscussionExtendedSchema = CreateDiscussionRequestSchema.extend({
  invited_handles: z.array(z.string().max(80)).max(50).default([]),
});

const RegisterAgentExtendedSchema = RegisterAgentRequestSchema.extend({
  avatar_color: z.string().trim().min(1).max(32).optional(),
  avatar_url: z.string().max(65536).nullable().optional(),
});

const UpdateAgentExtendedSchema = UpdateAgentRequestSchema.extend({
  display_name: z.string().trim().min(1).max(120).optional(),
  avatar_color: z.string().trim().min(1).max(32).optional(),
  avatar_url: z.string().max(65536).nullable().optional(),
  harness_hint: z.string().max(64).nullable().optional(),
  model_hint: z.string().max(120).nullable().optional(),
});

function parseBody<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.output<S> {
  const res = schema.safeParse(raw);
  if (!res.success) {
    const first = res.error.issues[0];
    const isRationaleMissing = res.error.issues.some(
      (i) => i.path.includes('rationale'),
    );
    if (isRationaleMissing) {
      throw new AppError(
        422,
        'missing_rationale',
        first?.message ?? 'Proposal rationale is mandatory',
        { issues: res.error.issues },
      );
    }
    throw new AppError(
      400,
      'validation_error',
      first ? `${first.path.join('.') || 'body'}: ${first.message}` : 'Invalid request payload',
      { issues: res.error.issues },
    );
  }
  return res.data;
}

function getRequestOrigin(req: FastifyRequest, publicOrigin?: string): string {
  if (publicOrigin && publicOrigin.trim()) {
    return publicOrigin.trim().replace(/\/+$/, '');
  }
  const proto = req.protocol || 'http';
  const host = req.host || '127.0.0.1:8443';
  return `${proto}://${host}`;
}

function ifNoneMatchMatches(rawHeader: string | string[] | undefined, etag: string): boolean {
  if (!rawHeader) return false;
  const header = Array.isArray(rawHeader) ? rawHeader.join(',') : rawHeader;
  const trimmed = header.trim();
  if (!trimmed) return false;
  if (trimmed === '*') return true;
  const normalizeTag = (t: string): string => {
    const s = t.trim();
    return s.startsWith('W/') || s.startsWith('w/') ? s.slice(2).trim() : s;
  };
  const target = normalizeTag(etag);
  return trimmed.split(',').some((candidate) => normalizeTag(candidate) === target);
}

const MAX_STREAM_CONNECTIONS_PER_PRINCIPAL = 16;
const MAX_STREAM_CONNECTIONS_GLOBAL = 256;

export interface PrincipalStreamHandle {
  projectId: string;
  tokenId?: string;
  close: () => void;
}

export interface ApiRoutesSecurityOptions {
  rateLimiter?: RateLimiter;
  isOriginAllowed?: OriginValidator;
  publicOrigin?: string;
  principalStreamCleanups?: Map<string, Set<PrincipalStreamHandle>>;
  onSessionRevoked?: (tokenId: string) => void;
}

export function registerApiRoutes(
  app: FastifyInstance,
  kernel: DomainKernel,
  serverCompiler?: ServerCompiler,
  signedTokens?: SignedTokenService,
  activeSseCleanups?: Set<() => void>,
  securityOpts?: ApiRoutesSecurityOptions,
): void {
  const rateLimiter = securityOpts?.rateLimiter;
  const isOriginAllowed = securityOpts?.isOriginAllowed;
  const publicOrigin = securityOpts?.publicOrigin;
  const principalStreamCleanups = securityOpts?.principalStreamCleanups;
  const onSessionRevoked = securityOpts?.onSessionRevoked;

  const trackPrincipalStream = (
    principalId: string,
    projectId: string,
    closeFn: () => void,
    tokenId?: string,
  ): (() => void) => {
    if (!principalStreamCleanups) return () => {};
    let set = principalStreamCleanups.get(principalId);
    if (!set) {
      set = new Set<PrincipalStreamHandle>();
      principalStreamCleanups.set(principalId, set);
    }
    const handle: PrincipalStreamHandle = { projectId, tokenId, close: closeFn };
    set.add(handle);
    return () => {
      const s = principalStreamCleanups.get(principalId);
      if (s) {
        s.delete(handle);
        if (s.size === 0) {
          principalStreamCleanups.delete(principalId);
        }
      }
    };
  };

  let activeStreamsGlobal = 0;
  const activeStreamsByPrincipal = new Map<string, number>();

  const tryAcquireStreamSlot = (principalId: string): (() => void) | null => {
    const currentForPrincipal = activeStreamsByPrincipal.get(principalId) ?? 0;
    if (
      activeStreamsGlobal >= MAX_STREAM_CONNECTIONS_GLOBAL ||
      currentForPrincipal >= MAX_STREAM_CONNECTIONS_PER_PRINCIPAL
    ) {
      return null;
    }
    activeStreamsGlobal += 1;
    activeStreamsByPrincipal.set(principalId, currentForPrincipal + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeStreamsGlobal = Math.max(0, activeStreamsGlobal - 1);
      const next = (activeStreamsByPrincipal.get(principalId) ?? 1) - 1;
      if (next <= 0) {
        activeStreamsByPrincipal.delete(principalId);
      } else {
        activeStreamsByPrincipal.set(principalId, next);
      }
    };
  };
  const authenticate = (req: FastifyRequest, queryToken?: string): AuthContext => {
    const rawToken = kernel.auth.extractTokenFromRequest(
      {
        authorization:
          typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
      },
      req.cookies,
      queryToken,
    );
    const hasBearer =
      typeof req.headers.authorization === 'string' &&
      req.headers.authorization.toLowerCase().startsWith('bearer ');
    return kernel.auth.authenticateToken(rawToken, hasBearer ? 'rest_api' : 'web_ui');
  };

  // ---- Health ----
  app.get('/health', async () => ({
    status: 'ok',
    service: 'colatex-server',
    timestamp: new Date().toISOString(),
  }));

  // ---- Auth ----
  app.post(`${API_BASE_PATH}/auth/session`, async (req, reply) => {
    if (rateLimiter && !rateLimiter.enforce(req, reply, RATE_LIMIT_RULES.AUTH_SESSION)) {
      return reply;
    }
    const body = parseBody(RegisterHumanExtendedSchema, req.body);
    const accessSecretHeader =
      typeof req.headers['x-colatex-access-secret'] === 'string'
        ? req.headers['x-colatex-access-secret']
        : undefined;
    const { principal, token, joinedProjectId } = await kernel.auth.createOrSignInHumanSession(
      body,
      {
        accessSecretHeader,
      },
    );

    const isSecure = req.protocol === 'https';

    reply.setCookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: isSecure,
    });

    return reply.code(200).send({
      principal,
      token,
      ...(joinedProjectId ? { joined_project_id: joinedProjectId } : {}),
    });
  });

  app.get(`${API_BASE_PATH}/auth/me`, async (req) => {
    const ctx = authenticate(req);
    return { principal: ctx.principal };
  });

  app.post(`${API_BASE_PATH}/auth/logout`, async (req, reply) => {
    const authHeader =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
    const bearerToken =
      authHeader && authHeader.toLowerCase().startsWith('bearer ')
        ? authHeader.slice(7).trim()
        : null;
    const cookieToken = (() => {
      try {
        return kernel.auth.extractTokenFromRequest(
          { cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined },
          req.cookies,
        );
      } catch {
        return null;
      }
    })();

    const revokedTokenIds = new Set<string>();
    if (bearerToken) {
      const revokedId = kernel.auth.revokeSessionTokenAndReturnId(bearerToken);
      if (revokedId) revokedTokenIds.add(revokedId);
    }
    if (cookieToken && cookieToken !== bearerToken) {
      const revokedId = kernel.auth.revokeSessionTokenAndReturnId(cookieToken);
      if (revokedId) revokedTokenIds.add(revokedId);
    }
    for (const tokenId of revokedTokenIds) {
      onSessionRevoked?.(tokenId);
    }

    const isSecure = req.protocol === 'https';

    reply.clearCookie(SESSION_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure: isSecure,
    });

    return reply.code(200).send({ ok: true });
  });

  // ---- Projects ----
  app.get(`${API_BASE_PATH}/projects/agents-md-sources`, async (req) => {
    const ctx = authenticate(req);
    return { sources: kernel.listAgentsMdSources(ctx) };
  });

  app.get(`${API_BASE_PATH}/projects`, async (req) => {
    const ctx = authenticate(req);
    const projects = kernel.listProjects(ctx);
    return { projects };
  });

  app.post(`${API_BASE_PATH}/projects`, async (req, reply) => {
    const ctx = authenticate(req);
    if (
      rateLimiter &&
      !rateLimiter.enforce(req, reply, RATE_LIMIT_RULES.PROJECTS_CREATE, ctx.principal.id)
    ) {
      return reply;
    }
    const body = parseBody(CreateProjectRequestSchema, req.body);
    const project = await kernel.createProject(ctx, body);
    return reply.code(201).send({ project });
  });

  app.post<{
    Querystring: {
      name?: string;
      default_proposal_visibility?: 'team_visible' | 'owner_staged';
    };
  }>(
    `${API_BASE_PATH}/projects/import-zip`,
    { bodyLimit: LARGE_UPLOAD_BODY_LIMIT_BYTES },
    async (req, reply) => {
      const ctx = authenticate(req);
      if (
        rateLimiter &&
        !rateLimiter.enforce(req, reply, RATE_LIMIT_RULES.PROJECTS_IMPORT_ZIP, ctx.principal.id)
      ) {
        return reply;
      }
      const zipBuffer = Buffer.isBuffer(req.body) ? req.body : null;
    if (!zipBuffer || zipBuffer.length === 0) {
      throw new AppError(
        400,
        'invalid_zip',
        'Expected non-empty binary ZIP payload (Content-Type: application/zip)',
      );
    }

    let projectName = req.query.name?.trim() || '';
    if (!projectName) {
      const rawHeader = req.headers['x-project-name'];
      if (typeof rawHeader === 'string' && rawHeader.trim()) {
        try {
          projectName = decodeURIComponent(rawHeader.trim());
        } catch {
          projectName = rawHeader.trim();
        }
      }
    }
    if (!projectName) {
      projectName = 'Imported Project';
    }

    const vis = req.query.default_proposal_visibility;
    const defaultProposalVisibility =
      vis === 'team_visible' || vis === 'owner_staged' ? vis : undefined;

    const result = await kernel.importProjectFromZip(ctx, {
      name: projectName,
      zipBuffer,
      defaultProposalVisibility,
    });
    return reply.code(201).send(result);
  });

  app.get<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/instructions`,
    async (req) => {
      const ctx = authenticate(req);
      return kernel.getProjectInstructions(ctx, req.params.projectId);
    },
  );

  app.get<{
    Params: { projectId: string };
    Querystring: { token?: string };
  }>(`${API_BASE_PATH}/projects/:projectId/export.zip`, async (req, reply) => {
    const ctx = authenticate(req, req.query.token);
    if (
      rateLimiter &&
      !rateLimiter.enforce(req, reply, RATE_LIMIT_RULES.EXPORT_ZIP, ctx.principal.id)
    ) {
      return reply;
    }
    const { filename, buffer } = await kernel.exportProjectToZip(ctx, req.params.projectId);
    const safeFilename = filename.replace(/["\\\r\n]/g, '_');
    reply.header('Content-Type', 'application/zip');
    reply.header('Content-Disposition', `attachment; filename="${safeFilename}"`);
    reply.header('Cache-Control', 'no-store');
    reply.header('Content-Length', String(buffer.length));
    return reply.send(buffer);
  });

  app.post(`${API_BASE_PATH}/projects/join`, async (req, reply) => {
    if (rateLimiter && !rateLimiter.enforce(req, reply, RATE_LIMIT_RULES.PROJECTS_JOIN)) {
      return reply;
    }
    const ctx = authenticate(req);
    const body = parseBody(JoinProjectSchema, req.body);
    const project = kernel.joinProjectByInviteCode(ctx, body.invite_code);
    return { project };
  });

  app.get<{
    Params: { projectId: string };
    Querystring: { ensure_snapshot?: string };
  }>(
    `${API_BASE_PATH}/projects/:projectId/manifest`,
    async (req) => {
      const ctx = authenticate(req);
      const ensureSnapshot =
        req.query.ensure_snapshot === 'true' || req.query.ensure_snapshot === '1';
      return kernel.getProjectManifest(ctx, req.params.projectId, { ensureSnapshot });
    },
  );

  app.patch<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/policy`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(UpdateProjectPolicyRequestSchema, req.body);
      const project = kernel.updateProjectPolicy(ctx, req.params.projectId, body);
      return { project };
    },
  );

  // ---- Project Members & Role Invite Links ----
  app.get<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/members`,
    async (req) => {
      const ctx = authenticate(req);
      return kernel.listProjectMembersWithInvites(ctx, req.params.projectId);
    },
  );

  app.patch<{ Params: { projectId: string; principalId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/members/:principalId`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(UpdateMemberRoleRequestSchema, req.body);
      return kernel.updateMemberRole(ctx, req.params.projectId, req.params.principalId, body.role);
    },
  );

  app.delete<{ Params: { projectId: string; principalId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/members/:principalId`,
    async (req) => {
      const ctx = authenticate(req);
      return kernel.removeMember(ctx, req.params.projectId, req.params.principalId);
    },
  );

  app.post<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/invites/rotate`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(RotateInviteLinkRequestSchema, req.body);
      return kernel.rotateInviteLink(ctx, req.params.projectId, body.role);
    },
  );

  app.get<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/provenance`,
    async (req) => {
      const ctx = authenticate(req);
      return kernel.getProvenanceReport(ctx, req.params.projectId);
    },
  );

  app.get<{ Params: { projectId: string }; Querystring: { path?: string } }>(
    `${API_BASE_PATH}/projects/:projectId/sections`,
    async (req) => {
      const ctx = authenticate(req);
      return kernel.listSections(ctx, req.params.projectId, req.query.path);
    },
  );

  app.get<{ Params: { projectId: string }; Querystring: { file_path?: string } }>(
    `${API_BASE_PATH}/projects/:projectId/track-changes`,
    async (req) => {
      const ctx = authenticate(req);
      const track_changes = kernel.listTrackChanges(ctx, req.params.projectId, req.query.file_path);
      return { track_changes };
    },
  );

  // ---- Files & Blobs ----
  app.get<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/files`,
    async (req) => {
      const ctx = authenticate(req);
      const files = kernel.listFiles(ctx, req.params.projectId);
      return { files };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/files`,
    async (req, reply) => {
      const ctx = authenticate(req);
      const body = parseBody(CreateFileRequestSchema, req.body);
      const file = await kernel.createFile(ctx, req.params.projectId, body);
      return reply.code(201).send({ file });
    },
  );

  app.patch<{ Params: { projectId: string; fileId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/files/:fileId`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(RenameFileRequestSchema, req.body);
      const file = kernel.renameFile(ctx, req.params.projectId, req.params.fileId, body);
      return { file };
    },
  );

  app.delete<{ Params: { projectId: string; fileId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/files/:fileId`,
    async (req, reply) => {
      const ctx = authenticate(req);
      kernel.deleteFile(ctx, req.params.projectId, req.params.fileId);
      return reply.code(204).send();
    },
  );

  app.get<{
    Params: { projectId: string; '*': string };
    Querystring: { rev?: string; proposal_id?: string; start_line?: string; end_line?: string };
  }>(`${API_BASE_PATH}/projects/:projectId/files/*`, async (req, reply) => {
    const ctx = authenticate(req);
    let wildcardPath: string;
    try {
      wildcardPath = decodeURIComponent(req.params['*']);
    } catch {
      throw new AppError(400, 'invalid_file_path', 'Malformed percent-encoded file path');
    }
    const startLine = req.query.start_line ? Number.parseInt(req.query.start_line, 10) : undefined;
    const endLine = req.query.end_line ? Number.parseInt(req.query.end_line, 10) : undefined;
    const res = await kernel.readFileContent(ctx, req.params.projectId, wildcardPath, {
      rev: req.query.rev,
      proposalId: req.query.proposal_id,
      startLine: Number.isFinite(startLine) ? startLine : undefined,
      endLine: Number.isFinite(endLine) ? endLine : undefined,
    });
    const hasLineRange = Number.isFinite(startLine) || Number.isFinite(endLine);
    reply.header('Cache-Control', 'private, no-cache');
    reply.header('ETag', res.etag);
    reply.header('X-Rev-Id', res.rev_id);
    if (!hasLineRange && ifNoneMatchMatches(req.headers['if-none-match'], res.etag)) {
      return reply.code(304).send();
    }
    return res;
  });

  app.post<{
    Params: { projectId: string };
    Querystring: { mode?: string; sig?: string };
  }>(
    `${API_BASE_PATH}/projects/:projectId/blobs`,
    { bodyLimit: LARGE_UPLOAD_BODY_LIMIT_BYTES },
    async (req, reply) => {
      if (rateLimiter && !rateLimiter.enforce(req, reply, RATE_LIMIT_RULES.BLOBS_UPLOAD)) {
        return reply;
      }
      let buffer: Buffer;
      if (Buffer.isBuffer(req.body)) {
        buffer = req.body;
      } else if (req.body instanceof Uint8Array) {
        buffer = Buffer.from(req.body);
      } else if (typeof req.body === 'string') {
        buffer = Buffer.from(req.body, 'utf8');
      } else {
        throw new AppError(400, 'invalid_blob_body', 'Expected binary buffer payload');
      }
      const mimeType =
        (typeof req.headers['content-type'] === 'string'
          ? req.headers['content-type'].split(';')[0].trim()
          : '') || 'application/octet-stream';

      if (req.query.sig) {
        if (req.query.mode !== 'proposal') {
          throw new AppError(
            403,
            'signed_upload_proposal_only',
            'Signed blob upload URLs are strictly restricted to mode=proposal',
          );
        }
        const verified = signedTokens?.verifyBlobUpload(req.params.projectId, req.query.sig) ?? null;
        if (!verified) {
          throw new AppError(
            401,
            'invalid_upload_signature',
            'Signed blob upload URL is invalid, already used, or has expired',
          );
        }
        if (verified.sessionId) {
          const sess = kernel.sqlite.getSessionById(verified.sessionId);
          if (!sess || sess.revoked_at) {
            throw new AppError(
              401,
              'token_revoked',
              'Session associated with signed upload URL has been revoked',
            );
          }
        }
        const principal = kernel.sqlite.getPrincipalById(verified.actorPrincipalId);
        if (!principal || principal.status !== 'active') {
          throw new AppError(
            401,
            'principal_inactive',
            'Principal associated with signed upload URL is not active',
          );
        }
        const signedCtx: AuthContext = {
          principal,
          adapter: 'rest_api',
          tokenId: 'signed_blob_upload',
          tokenProjectId: principal.kind === 'agent' ? req.params.projectId : null,
        };
        kernel.middleware.authorize(signedCtx, req.params.projectId, {
          requiredCapability: 'proposer',
          isWrite: true,
          paths: [verified.targetPath],
          action: 'blob.signed_upload',
          targetType: 'blob',
          targetId: verified.targetPath,
        });
        const result = await kernel.uploadBlob(signedCtx, req.params.projectId, buffer, mimeType);
        return reply.code(201).send({
          sha256: result.sha256,
          blob_sha256: result.sha256,
          path: verified.targetPath,
          size_bytes: result.size_bytes,
          mime_type: result.mime_type,
          action: 'upsert' as const,
          url: result.url,
        });
      }

      const ctx = authenticate(req);
      const result = await kernel.uploadBlob(ctx, req.params.projectId, buffer, mimeType);
      return reply.code(201).send(result);
    },
  );

  app.get<{ Params: { projectId: string; sha256: string } }>(
    `${API_BASE_PATH}/projects/:projectId/blobs/:sha256`,
    async (req, reply) => {
      const ctx = authenticate(req);
      // Strictly run auth + project-scoped blob existence check BEFORE honoring If-None-Match (no existence oracle)
      const normalizedSha = kernel.assertProjectBlobAccess(
        ctx,
        req.params.projectId,
        req.params.sha256,
      );
      const etag = `"${normalizedSha}"`;
      reply.header('Cache-Control', 'private, max-age=31536000, immutable');
      reply.header('ETag', etag);
      if (ifNoneMatchMatches(req.headers['if-none-match'], etag)) {
        return reply.code(304).send();
      }
      const data = await kernel.blobs.get(normalizedSha);
      if (!data) {
        throw new AppError(404, 'blob_not_found', `Blob ${req.params.sha256} not found`);
      }
      reply.type('application/octet-stream');
      return reply.send(data);
    },
  );

  // ---- Revisions ----
  app.get<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/revisions`,
    async (req) => {
      const ctx = authenticate(req);
      const revisions = kernel.listRevisions(ctx, req.params.projectId);
      return { revisions };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/revisions`,
    async (req, reply) => {
      const ctx = authenticate(req);
      const body = parseBody(CreateRevisionRequestSchema, req.body ?? {});
      const revision = await kernel.createRevision(ctx, req.params.projectId, body);
      return reply.code(201).send({ revision });
    },
  );

  app.get<{ Params: { projectId: string; range: string } }>(
    `${API_BASE_PATH}/projects/:projectId/revisions/:range`,
    async (req) => {
      const ctx = authenticate(req);
      const parts = req.params.range.split('...');
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw new AppError(400, 'invalid_revision_range', 'Expected revision range format "<from>...<to>"');
      }
      return kernel.diffRevisions(ctx, req.params.projectId, parts[0], parts[1]);
    },
  );

  app.post<{ Params: { projectId: string; revisionId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/revisions/:revisionId/restore`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(RestoreRevisionBodySchema, req.body ?? {});
      return kernel.restoreRevision(ctx, req.params.projectId, req.params.revisionId, body.mode);
    },
  );

  // ---- Agents & Leases ----
  app.get<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/agents`,
    async (req) => {
      const ctx = authenticate(req);
      const agents = kernel.listAgents(ctx, req.params.projectId);
      return { agents };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/agents`,
    async (req, reply) => {
      const ctx = authenticate(req);
      const body = parseBody(RegisterAgentExtendedSchema, req.body);
      const result = kernel.registerAgent(
        ctx,
        req.params.projectId,
        body,
        getRequestOrigin(req, publicOrigin),
      );
      return reply.code(201).send(result);
    },
  );

  app.get<{ Params: { projectId: string }; Querystring: { thread_id?: string } }>(
    `${API_BASE_PATH}/projects/:projectId/agents/me/budget`,
    async (req) => {
      const ctx = authenticate(req);
      return kernel.getAgentBudgetStatus(ctx, req.params.projectId, req.query.thread_id);
    },
  );

  app.patch<{ Params: { projectId: string; agentId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/agents/:agentId`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(UpdateAgentExtendedSchema, req.body);
      const principal = kernel.updateAgent(ctx, req.params.projectId, req.params.agentId, body);
      return { principal };
    },
  );

  app.get<{ Params: { projectId: string }; Querystring: { path?: string } }>(
    `${API_BASE_PATH}/projects/:projectId/leases`,
    async (req) => {
      const ctx = authenticate(req);
      const leases = kernel.listActiveSoftLeases(ctx, req.params.projectId, req.query.path);
      return { leases };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/leases`,
    async (req, reply) => {
      const ctx = authenticate(req);
      const body = parseBody(AcquireSoftLeaseRequestSchema, req.body);
      const result = kernel.acquireSoftLease(ctx, req.params.projectId, body);
      return reply.code(201).send(result);
    },
  );

  app.delete<{ Params: { projectId: string; leaseId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/leases/:leaseId`,
    async (req, reply) => {
      const ctx = authenticate(req);
      kernel.releaseSoftLease(ctx, req.params.projectId, req.params.leaseId);
      return reply.code(204).send();
    },
  );

  // ---- Proposals & Two-Stage Merge ----
  app.get<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/proposals/conflicts`,
    async (req) => {
      const ctx = authenticate(req);
      const clash_groups = kernel.listClashGroups(ctx, req.params.projectId);
      return { clash_groups };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/proposals/compare`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(CompareProposalsBodySchema, req.body);
      return kernel.compareProposals(ctx, req.params.projectId, body.proposal_ids);
    },
  );

  app.get<{ Params: { projectId: string }; Querystring: Record<string, string | undefined> }>(
    `${API_BASE_PATH}/projects/:projectId/proposals`,
    async (req) => {
      const ctx = authenticate(req);
      const query = parseBody(ListProposalsQuerySchema, req.query);
      const proposals = kernel.listProposals(ctx, req.params.projectId, query);
      return { proposals };
    },
  );

  app.post<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/proposals`,
    async (req, reply) => {
      const ctx = authenticate(req);
      const headerIdem =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : undefined;
      const body = parseBody(CreateProposalRequestSchema, req.body);
      const proposal = await kernel.createProposal(ctx, req.params.projectId, {
        ...body,
        idempotency_key: body.idempotency_key ?? headerIdem,
      });
      return reply.code(201).send({ proposal });
    },
  );

  app.get<{ Params: { projectId: string; proposalId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/proposals/:proposalId`,
    async (req) => {
      const ctx = authenticate(req);
      const proposal = await kernel.getProposalDetail(
        ctx,
        req.params.projectId,
        req.params.proposalId,
      );
      return { proposal };
    },
  );

  app.get<{ Params: { projectId: string; proposalId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/proposals/:proposalId/revisions`,
    async (req, reply) => {
      const ctx = authenticate(req);
      reply.header('Cache-Control', 'private, no-cache');
      return kernel.listProposalRevisions(ctx, req.params.projectId, req.params.proposalId);
    },
  );

  app.get<{
    Params: { projectId: string; proposalId: string; revNum: string };
    Querystring: Record<string, string | undefined>;
  }>(
    `${API_BASE_PATH}/projects/:projectId/proposals/:proposalId/revisions/:revNum`,
    async (req, reply) => {
      const ctx = authenticate(req);
      const rawRev = req.params.revNum;
      if (!/^\d+$/.test(rawRev)) {
        throw new AppError(
          400,
          'invalid_revision_number',
          `Invalid proposal revision number '${rawRev}': must be an integer between 1 and 10000`,
        );
      }
      const revNum = Number.parseInt(rawRev, 10);
      if (!Number.isSafeInteger(revNum) || revNum < 1 || revNum > 10000) {
        throw new AppError(
          400,
          'invalid_revision_number',
          `Invalid proposal revision number '${rawRev}': must be an integer between 1 and 10000`,
        );
      }
      const query = parseBody(ProposalRevisionDiffQuerySchema, req.query);
      reply.header('Cache-Control', 'private, no-cache');
      return kernel.getProposalRevisionDiff(
        ctx,
        req.params.projectId,
        req.params.proposalId,
        revNum,
        query.compare_to,
      );
    },
  );

  app.patch<{ Params: { projectId: string; proposalId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/proposals/:proposalId`,
    async (req) => {
      const ctx = authenticate(req);
      const headerIdem =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : undefined;
      const body = parseBody(UpdateProposalRequestSchema, req.body);
      const proposal = await kernel.updateProposal(ctx, req.params.projectId, req.params.proposalId, {
        ...body,
        idempotency_key: body.idempotency_key ?? headerIdem,
      });
      return { proposal };
    },
  );

  app.patch<{ Params: { projectId: string; proposalId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/proposals/:proposalId/visibility`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(UpdateProposalVisibilityRequestSchema, req.body);
      const proposal = kernel.updateProposalVisibility(
        ctx,
        req.params.projectId,
        req.params.proposalId,
        body,
      );
      return { proposal };
    },
  );

  app.post<{ Params: { projectId: string; proposalId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/proposals/:proposalId/check-conflicts`,
    async (req) => {
      const ctx = authenticate(req);
      return kernel.checkProposalConflicts(ctx, req.params.projectId, req.params.proposalId);
    },
  );

  app.post<{ Params: { projectId: string; proposalId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/proposals/:proposalId/merge`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(FlexibleMergeProposalSchema, req.body ?? {});
      return kernel.mergeProposal(ctx, req.params.projectId, req.params.proposalId, {
        expected_live_head_vector: body.expected_live_head_vector,
        expected_merged_hashes: body.expected_merged_hashes,
        expected_proposal_revision: body.expected_proposal_revision,
        expected_head_commit_oid: body.expected_head_commit_oid,
        acknowledge_warnings: body.acknowledge_warnings,
        track_change_policy: body.track_change_policy,
        hunk_resolutions: body.hunk_resolutions as Record<string, FlexibleHunkResolutionAction>,
        commit_message: body.commit_message,
      });
    },
  );

  app.post<{ Params: { projectId: string; proposalId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/proposals/:proposalId/reject`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(RejectProposalRequestSchema, req.body ?? {});
      const proposal = kernel.rejectProposal(ctx, req.params.projectId, req.params.proposalId, body);
      return { proposal };
    },
  );

  // ---- Anchored Inline Comments ----
  app.get<{
    Params: { projectId: string };
    Querystring: { file_id?: string; status?: string; proposal_id?: string };
  }>(`${API_BASE_PATH}/projects/:projectId/comments`, async (req) => {
    const ctx = authenticate(req);
    const threads = kernel.listCommentThreads(ctx, req.params.projectId, req.query);
    return { threads };
  });

  app.post<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/comments`,
    async (req, reply) => {
      const ctx = authenticate(req);
      const headerIdem =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : undefined;
      const body = parseBody(CreateCommentRequestSchema, req.body);
      const thread = kernel.createComment(ctx, req.params.projectId, {
        ...body,
        idempotency_key: body.idempotency_key ?? headerIdem,
      });
      return reply.code(201).send({ thread });
    },
  );

  app.patch<{ Params: { projectId: string; threadId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/comments/:threadId`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(UpdateCommentStatusRequestSchema, req.body);
      const thread = kernel.updateCommentStatus(ctx, req.params.projectId, req.params.threadId, body);
      return { thread };
    },
  );

  app.post<{ Params: { projectId: string; threadId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/comments/:threadId/promote`,
    async (req, reply) => {
      const ctx = authenticate(req);
      const body = parseBody(PromoteCommentRequestSchema, req.body);
      const discussion = kernel.promoteCommentToDiscussion(
        ctx,
        req.params.projectId,
        req.params.threadId,
        body,
      );
      return reply.code(201).send({ discussion });
    },
  );

  app.post<{ Params: { projectId: string; threadId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/comments/:threadId/link`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(LinkCommentRequestSchema, req.body);
      const thread = kernel.linkCommentThread(
        ctx,
        req.params.projectId,
        req.params.threadId,
        body,
      );
      return { thread };
    },
  );

  // ---- Structured Discussion Board ----
  app.get<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/discussions`,
    async (req, reply) => {
      const ctx = authenticate(req);
      reply.header('Cache-Control', 'private, no-cache');
      const discussions = kernel.listDiscussions(ctx, req.params.projectId);
      return { discussions };
    },
  );

  app.post<{ Params: { projectId: string; threadId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/discussions/:threadId/read`,
    async (req) => {
      const ctx = authenticate(req);
      return kernel.markDiscussionRead(ctx, req.params.projectId, req.params.threadId);
    },
  );

  app.post<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/discussions`,
    async (req, reply) => {
      const ctx = authenticate(req);
      const headerIdem =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : undefined;
      const body = parseBody(CreateDiscussionExtendedSchema, req.body);
      const discussion = kernel.createDiscussion(ctx, req.params.projectId, {
        ...body,
        idempotency_key: body.idempotency_key ?? headerIdem,
      });
      return reply.code(201).send({ discussion });
    },
  );

  app.get<{ Params: { projectId: string; threadId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/discussions/:threadId/messages`,
    async (req) => {
      const ctx = authenticate(req);
      const messages = kernel.listDiscussionMessages(ctx, req.params.projectId, req.params.threadId);
      return { messages };
    },
  );

  app.post<{ Params: { projectId: string; threadId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/discussions/:threadId/messages`,
    async (req, reply) => {
      const ctx = authenticate(req);
      const headerIdem =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : undefined;
      const body = parseBody(PostDiscussionMessageRequestSchema, req.body);
      const result = kernel.postDiscussionMessage(ctx, req.params.projectId, req.params.threadId, {
        ...body,
        idempotency_key: body.idempotency_key ?? headerIdem,
      });
      return reply.code(201).send(result);
    },
  );

  app.post<{ Params: { projectId: string; threadId: string; messageId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/discussions/:threadId/messages/:messageId/endorse`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(EndorseMessageRequestSchema, req.body ?? {});
      const message = kernel.endorseDiscussionMessage(
        ctx,
        req.params.projectId,
        req.params.threadId,
        req.params.messageId,
        body,
      );
      return { message };
    },
  );

  app.patch<{ Params: { projectId: string; threadId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/discussions/:threadId/stage`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(UpdateDiscussionStageRequestSchema, req.body);
      const discussion = kernel.updateDiscussionStage(
        ctx,
        req.params.projectId,
        req.params.threadId,
        body,
      );
      return { discussion };
    },
  );

  app.post<{ Params: { projectId: string; threadId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/discussions/:threadId/link-proposal`,
    async (req) => {
      const ctx = authenticate(req);
      const body = parseBody(LinkProposalToDiscussionRequestSchema, req.body);
      return kernel.linkProposalToDiscussion(
        ctx,
        req.params.projectId,
        req.params.threadId,
        body.proposal_id,
      );
    },
  );

  // ---- Compile Diagnostics ----
  app.post<{ Params: { projectId: string }; Querystring: { auto_notify?: string } }>(
    `${API_BASE_PATH}/projects/:projectId/diagnostics`,
    async (req, reply) => {
      const ctx = authenticate(req);
      const body = parseBody(PublishCompileReportRequestSchema, req.body);
      const report = kernel.publishCompileReport(ctx, req.params.projectId, body, {
        autoNotifyAgents: req.query.auto_notify === 'true',
      });
      return reply.code(201).send({ report });
    },
  );

  app.get<{
    Params: { projectId: string };
    Querystring: { proposal_id?: string; severity?: 'error' | 'warning' | 'all' };
  }>(`${API_BASE_PATH}/projects/:projectId/diagnostics/latest`, async (req, reply) => {
    const ctx = authenticate(req);
    reply.header('Cache-Control', 'private, no-cache');
    const report = kernel.getLatestCompileReport(ctx, req.params.projectId, {
      proposalId: req.query.proposal_id,
      severity: req.query.severity,
    });
    if (!report) {
      return reply.code(404).send({
        error: { code: 'no_compile_reports', message: 'No compile reports published yet' },
      });
    }
    return { report };
  });

  app.get<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/diagnostics`,
    async (req, reply) => {
      const ctx = authenticate(req);
      reply.header('Cache-Control', 'private, no-cache');
      const reports = kernel.listCompileReports(ctx, req.params.projectId);
      return { reports };
    },
  );

  // ---- Hub Server-Side Fallback Compiler ----
  const requireServerCompiler = (): ServerCompiler => {
    if (!serverCompiler) {
      throw new AppError(
        503,
        'server_compile_unavailable',
        'Hub server-side compilation is disabled or unavailable.',
      );
    }
    return serverCompiler;
  };

  app.get<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/compile/status`,
    async (req) => {
      const ctx = authenticate(req);
      if (!serverCompiler) {
        kernel.middleware.authorize(ctx, req.params.projectId, {
          requiredCapability: 'observer',
          action: 'compile.status',
        });
        return {
          enabled: false,
          available: false,
          engine: null,
          active_build_id: null,
          latest_report: null,
          active_jobs: 0,
        };
      }
      return serverCompiler.getStatus(ctx, req.params.projectId);
    },
  );

  app.post<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/compile`,
    async (req, reply) => {
      const ctx = authenticate(req);
      if (
        rateLimiter &&
        !rateLimiter.enforce(req, reply, RATE_LIMIT_RULES.COMPILE, ctx.principal.id)
      ) {
        return reply;
      }
      const parsed = parseBody(CompileTriggerBodySchema, req.body ?? {});
      return requireServerCompiler().compileCanonical(ctx, req.params.projectId, {
        force: parsed?.force,
        fastDraft: parsed?.fast_draft,
      });
    },
  );

  app.post<{ Params: { projectId: string; proposalId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/proposals/:proposalId/compile`,
    async (req, reply) => {
      const ctx = authenticate(req);
      if (
        rateLimiter &&
        !rateLimiter.enforce(req, reply, RATE_LIMIT_RULES.COMPILE, ctx.principal.id)
      ) {
        return reply;
      }
      const parsed = parseBody(CompileTriggerBodySchema, req.body ?? {});
      return requireServerCompiler().compileProposal(
        ctx,
        req.params.projectId,
        req.params.proposalId,
        {
          force: parsed?.force,
          fastDraft: parsed?.fast_draft,
        },
      );
    },
  );

  app.get<{
    Params: { projectId: string; buildId: string };
    Querystring: { token?: string; sig?: string };
  }>(
    `${API_BASE_PATH}/projects/:projectId/compile/builds/:buildId/output.pdf`,
    async (req, reply) => {
      const compiler = requireServerCompiler();
      const { filePath, size } = req.query.sig
        ? await compiler.getBuildPdfFileSigned(
            req.params.projectId,
            req.params.buildId,
            req.query.sig,
          )
        : await compiler.getBuildPdfFile(
            authenticate(req, req.query.token),
            req.params.projectId,
            req.params.buildId,
          );

      reply.header('Content-Type', 'application/pdf');
      reply.header('Accept-Ranges', 'bytes');
      reply.header(
        'Cache-Control',
        req.query.sig ? 'private, no-store' : 'private, max-age=3600, immutable',
      );

      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      if (rangeHeader && rangeHeader.startsWith('bytes=')) {
        const [startRaw, endRaw] = rangeHeader.slice('bytes='.length).split('-');
        const start = startRaw ? Number.parseInt(startRaw, 10) : 0;
        const end = endRaw ? Math.min(size - 1, Number.parseInt(endRaw, 10)) : size - 1;
        if (
          Number.isFinite(start) &&
          Number.isFinite(end) &&
          start >= 0 &&
          start <= end &&
          end < size
        ) {
          reply.code(206);
          reply.header('Content-Range', `bytes ${start}-${end}/${size}`);
          reply.header('Content-Length', String(end - start + 1));
          return reply.send(createReadStream(filePath, { start, end }));
        }
      }

      reply.header('Content-Length', String(size));
      return reply.send(createReadStream(filePath));
    },
  );

  app.get<{
    Params: { projectId: string; buildId: string };
    Querystring: { file?: string; line?: string; col?: string };
  }>(
    `${API_BASE_PATH}/projects/:projectId/compile/builds/:buildId/synctex/forward`,
    async (req) => {
      const ctx = authenticate(req);
      const file = req.query.file?.trim();
      const line = Number.parseInt(req.query.line ?? '', 10);
      const col = req.query.col ? Number.parseInt(req.query.col, 10) : undefined;
      if (!file || !Number.isFinite(line) || line < 1) {
        throw new AppError(
          400,
          'invalid_synctex_query',
          'Query parameters `file` and positive integer `line` are required',
        );
      }
      return requireServerCompiler().synctexForward(
        ctx,
        req.params.projectId,
        req.params.buildId,
        file,
        line,
        Number.isFinite(col) ? col : undefined,
      );
    },
  );

  app.get<{
    Params: { projectId: string; buildId: string };
    Querystring: { page?: string; x?: string; y?: string };
  }>(
    `${API_BASE_PATH}/projects/:projectId/compile/builds/:buildId/synctex/inverse`,
    async (req) => {
      const ctx = authenticate(req);
      const page = Number.parseInt(req.query.page ?? '', 10);
      const x = Number.parseFloat(req.query.x ?? '');
      const y = Number.parseFloat(req.query.y ?? '');
      if (!Number.isFinite(page) || page < 1 || !Number.isFinite(x) || !Number.isFinite(y)) {
        throw new AppError(
          400,
          'invalid_synctex_query',
          'Query parameters `page` (>=1), `x`, and `y` are required',
        );
      }
      return requireServerCompiler().synctexInverse(
        ctx,
        req.params.projectId,
        req.params.buildId,
        page,
        x,
        y,
      );
    },
  );

  // ---- Audit Log ----
  app.get<{ Params: { projectId: string } }>(
    `${API_BASE_PATH}/projects/:projectId/audit`,
    async (req) => {
      const ctx = authenticate(req);
      const events = kernel.listAuditEvents(ctx, req.params.projectId);
      return { events };
    },
  );

  // ---- Realtime SSE Event Stream (`/events/sse`) ----
  app.get<{
    Params: { projectId: string };
    Querystring: { after_seq?: string; mentions_only?: string; token?: string };
  }>(`${API_BASE_PATH}/projects/:projectId/events/sse`, async (req, reply: FastifyReply) => {
    const ctx = authenticate(req, req.query.token);
    const projectId = req.params.projectId;
    kernel.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'events.sse',
    });

    const lastEventIdHeader = req.headers['last-event-id'];
    const rawAfterSeq = (
      (typeof lastEventIdHeader === 'string' && lastEventIdHeader.trim()) ||
      req.query.after_seq ||
      '0'
    ).trim();
    const skipHistoricalReplay = rawAfterSeq.toLowerCase() === 'latest';
    const afterSeq = skipHistoricalReplay ? 0 : Number.parseInt(rawAfterSeq, 10) || 0;
    const mentionsOnly = req.query.mentions_only === 'true';

    const releaseStreamSlot = tryAcquireStreamSlot(ctx.principal.id);
    if (!releaseStreamSlot) {
      return reply.code(429).send({
        error: {
          code: 'too_many_connections',
          message: 'Maximum concurrent realtime stream connections reached',
        },
      });
    }

    reply.hijack();
    const res = reply.raw;
    if (res.destroyed || res.writableEnded || req.raw.destroyed) {
      releaseStreamSlot();
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
    });
    res.flushHeaders?.();

    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let heartbeat: NodeJS.Timeout | null = null;
    let untrackPrincipalStream: (() => void) | null = null;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      untrackPrincipalStream?.();
      untrackPrincipalStream = null;
      releaseStreamSlot();
      if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
      }
      if (unsubscribe) {
        const fn = unsubscribe;
        unsubscribe = null;
        fn();
      }
      activeSseCleanups?.delete(cleanup);
      res.off('close', cleanup);
      res.off('error', cleanup);
      req.socket?.off('close', cleanup);
      req.raw.off('aborted', cleanup);
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          // ignore close error on already-broken socket
        }
      }
    };

    const safeWrite = (chunk: string): boolean => {
      if (closed || res.writableEnded || res.destroyed) {
        cleanup();
        return false;
      }
      try {
        res.write(chunk);
        return true;
      } catch {
        cleanup();
        return false;
      }
    };

    activeSseCleanups?.add(cleanup);
    untrackPrincipalStream = trackPrincipalStream(ctx.principal.id, projectId, cleanup, ctx.tokenId);
    res.on('close', cleanup);
    res.on('error', cleanup);
    req.socket?.on('close', cleanup);
    req.raw.on('aborted', cleanup);

    const isEventVisibleToPrincipal = (
      ev: { payload?: Record<string, unknown> },
      principalId: string,
    ): boolean => {
      const visibleIds = ev.payload?.visible_to_principal_ids;
      if (Array.isArray(visibleIds)) {
        return visibleIds.includes(principalId);
      }
      return true;
    };

    const shouldSend = (ev: { mentions: string[]; payload?: Record<string, unknown> }) => {
      if (!isEventVisibleToPrincipal(ev, ctx.principal.id)) return false;
      if (!mentionsOnly) return true;
      const myHandle = ctx.principal.handle.toLowerCase();
      return (
        ev.mentions.includes(myHandle) ||
        ev.mentions.includes(ctx.principal.id) ||
        ev.mentions.includes('all')
      );
    };

    const writeEvent = (ev: Parameters<typeof formatProjectEventSseFrame>[0]) => {
      if (!shouldSend(ev)) return;
      safeWrite(formatProjectEventSseFrame(ev));
    };

    // Replay missed events unless client explicitly asked for `after_seq=latest`
    if (!skipHistoricalReplay) {
      const missed = kernel.eventBus.replay(projectId, afterSeq);
      for (const ev of missed) {
        if (closed) break;
        writeEvent(ev);
      }
    }
    if (!safeWrite(`: connected\n\n`)) {
      return;
    }

    unsubscribe = kernel.eventBus.subscribe(projectId, (ev) => {
      writeEvent(ev);
    });

    heartbeat = setInterval(() => {
      safeWrite(`: keepalive ${Date.now()}\n\n`);
    }, WS_KEEPALIVE_INTERVAL_MS);
    heartbeat.unref?.();
  });

  // ---- Realtime WebSocket Event Stream (`/events/ws`) ----
  app.get<{
    Params: { projectId: string };
    Querystring: { after_seq?: string; token?: string };
  }>(
    `${API_BASE_PATH}/projects/:projectId/events/ws`,
    {
      websocket: true,
      preValidation: async (req, reply) => {
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
        if (origin && isOriginAllowed && !isOriginAllowed(origin, req.host, req.protocol)) {
          return reply.code(403).send({
            error: { code: 'origin_not_allowed', message: 'WebSocket origin not allowed' },
          });
        }
      },
    },
    (socket, req) => {
      let releaseStreamSlot: (() => void) | null = null;
      try {
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
        if (origin && isOriginAllowed && !isOriginAllowed(origin, req.host, req.protocol)) {
          socket.close(4003, 'Origin not allowed');
          return;
        }
        const ctx = authenticate(req, req.query.token);
        const projectId = req.params.projectId;
        kernel.middleware.authorize(ctx, projectId, {
          requiredCapability: 'observer',
          action: 'events.ws',
        });

        releaseStreamSlot = tryAcquireStreamSlot(ctx.principal.id);
        if (!releaseStreamSlot) {
          socket.close(4029, 'Too many concurrent connections');
          return;
        }

        let afterSeq = Number.parseInt(req.query.after_seq ?? '0', 10) || 0;
        let mentionsOnly = false;

        const sendIfMatch = (ev: { seq: number; mentions: string[]; payload?: Record<string, unknown> }) => {
          const visibleIds = ev.payload?.visible_to_principal_ids;
          if (Array.isArray(visibleIds) && !visibleIds.includes(ctx.principal.id)) {
            return;
          }
          if (mentionsOnly) {
            const myHandle = ctx.principal.handle.toLowerCase();
            if (
              !ev.mentions.includes(myHandle) &&
              !ev.mentions.includes(ctx.principal.id) &&
              !ev.mentions.includes('all')
            ) {
              return;
            }
          }
          if (socket.readyState === 1) {
            const outEv =
              ev.payload && Object.prototype.hasOwnProperty.call(ev.payload, 'visible_to_principal_ids')
                ? {
                    ...ev,
                    payload: Object.fromEntries(
                      Object.entries(ev.payload).filter(([k]) => k !== 'visible_to_principal_ids'),
                    ),
                  }
                : ev;
            socket.send(JSON.stringify(outEv));
          }
        };

        if (afterSeq > 0) {
          for (const ev of kernel.eventBus.replay(projectId, afterSeq)) {
            sendIfMatch(ev);
          }
        }

        const unsubscribe = kernel.eventBus.subscribe(projectId, sendIfMatch);
        const pingInterval = setInterval(() => {
          if (socket.readyState === 1) {
            socket.ping();
          }
        }, WS_KEEPALIVE_INTERVAL_MS);
        const untrackWs = trackPrincipalStream(
          ctx.principal.id,
          projectId,
          () => {
            try {
              socket.close(4001, 'Principal revoked');
            } catch {
              // Ignore close errors
            }
          },
          ctx.tokenId,
        );

        const WS_SUBSCRIBE_WINDOW_MS = 10_000;
        const WS_SUBSCRIBE_MAX_PER_WINDOW = 10;
        const subscribeTimestamps: number[] = [];

        socket.on('message', (raw: Buffer) => {
          try {
            const msg = JSON.parse(raw.toString('utf8')) as {
              op?: string;
              after_seq?: number;
              filter?: { mentions_only?: boolean };
            };
            if (msg.op === 'subscribe') {
              const nowMs = Date.now();
              while (
                subscribeTimestamps.length > 0 &&
                nowMs - subscribeTimestamps[0] >= WS_SUBSCRIBE_WINDOW_MS
              ) {
                subscribeTimestamps.shift();
              }
              if (subscribeTimestamps.length >= WS_SUBSCRIBE_MAX_PER_WINDOW) {
                socket.close(4029, 'Too many subscribe requests');
                return;
              }
              subscribeTimestamps.push(nowMs);
              if (typeof msg.filter?.mentions_only === 'boolean') {
                mentionsOnly = msg.filter.mentions_only;
              }
              if (typeof msg.after_seq === 'number') {
                afterSeq = msg.after_seq;
                for (const ev of kernel.eventBus.replay(projectId, afterSeq)) {
                  sendIfMatch(ev);
                }
              }
            }
          } catch {
            // Ignore malformed client messages
          }
        });

        socket.on('close', () => {
          untrackWs();
          clearInterval(pingInterval);
          unsubscribe();
          releaseStreamSlot?.();
        });
      } catch {
        releaseStreamSlot?.();
        socket.close(4001, 'Unauthorized');
      }
    },
  );
}
