import path from 'node:path';
import vm from 'node:vm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { MCP_ENDPOINT_PATH, type ProposalAsset } from '@colatex/shared';
import {
  createDisabledCompilerEnvironment,
  type ServerCompiler,
} from '../compiler/serverCompiler.js';
import { AppError, isAppError } from '../errors.js';
import { normalizeRelativePath, type DomainKernel } from '../kernel/domainKernel.js';
import type { AuthContext } from '../middleware/auth.js';
import { RATE_LIMIT_RULES, type RateLimiter } from '../middleware/rateLimit.js';
import type { SignedTokenService } from '../middleware/signedTokens.js';

function getRequestOrigin(req: FastifyRequest, publicOrigin?: string): string {
  if (publicOrigin && publicOrigin.trim()) {
    return publicOrigin.trim().replace(/\/+$/, '');
  }
  const proto = req.protocol || 'http';
  const host = req.host || '127.0.0.1:8443';
  return `${proto}://${host}`;
}

const MAX_SEARCH_REGEX_LEN = 200;
const MAX_SEARCH_LINE_LEN = 4096;
const MAX_UNBOUNDED_QUANTIFIERS = 4;
const SEARCH_VM_TIMEOUT_MS = 200;

interface RegexGroupFrame {
  hasInnerQuantifier: boolean;
  hasAlternation: boolean;
}

/**
 * Inspect whether a `{...}` token at index `start` is a valid regex quantifier,
 * returning its end index (inclusive) and whether it is unbounded (`{n,}`).
 */
function parseBraceQuantifier(
  pattern: string,
  start: number,
): { end: number; unbounded: boolean } | null {
  const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(start));
  if (!m) return null;
  const hasComma = m[0].includes(',');
  const upper = m[2];
  const unbounded = hasComma && (!upper || upper.length === 0);
  return { end: start + m[0].length - 1, unbounded };
}

/**
 * Reject obviously catastrophic regex constructs (overly long patterns, backreferences,
 * quantified groups containing inner quantifiers or alternation at ANY nesting depth
 * such as `((a)+)+$`, `(a|aa)+$`, `([a-z]+)*`, and excessive unbounded quantifiers like `a*a*a*a*a*b`)
 * before compiling `RegExp`.
 */
export function assertSafeSearchRegex(pattern: string): void {
  if (pattern.length > MAX_SEARCH_REGEX_LEN) {
    throw new AppError(
      400,
      'unsafe_regex',
      `Regex query exceeds maximum length of ${MAX_SEARCH_REGEX_LEN} characters`,
    );
  }
  if (/\\[1-9]/.test(pattern)) {
    throw new AppError(400, 'unsafe_regex', 'Regex backreferences are not permitted');
  }

  const stack: RegexGroupFrame[] = [];
  let inCharClass = false;
  let unboundedQuantifiers = 0;
  let lastTokenWasQuantifier = false;

  const markAllFramesQuantified = () => {
    for (const frame of stack) {
      frame.hasInnerQuantifier = true;
    }
  };

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];

    // Escaped character
    if (ch === '\\') {
      i += 1; // skip escaped char
      lastTokenWasQuantifier = false;
      continue;
    }

    // Character class `[...]`
    if (inCharClass) {
      if (ch === ']') {
        inCharClass = false;
        lastTokenWasQuantifier = false;
      }
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      lastTokenWasQuantifier = false;
      continue;
    }

    if (ch === '(') {
      stack.push({ hasInnerQuantifier: false, hasAlternation: false });
      lastTokenWasQuantifier = false;
      // Skip non-capturing/lookaround group header `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`, `(?<name>`
      if (pattern[i + 1] === '?') {
        const next2 = pattern[i + 2];
        if (next2 === ':' || next2 === '=' || next2 === '!') {
          i += 2;
        } else if (next2 === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) {
          i += 3;
        } else if (next2 === '<') {
          const closeAngle = pattern.indexOf('>', i + 3);
          if (closeAngle !== -1) i = closeAngle;
        }
      }
      continue;
    }

    if (ch === '|') {
      for (const frame of stack) {
        frame.hasAlternation = true;
      }
      lastTokenWasQuantifier = false;
      continue;
    }

    if (ch === ')') {
      const closed = stack.pop();
      if (closed && stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (closed.hasInnerQuantifier) parent.hasInnerQuantifier = true;
        if (closed.hasAlternation) parent.hasAlternation = true;
      }

      // Inspect quantifier immediately following `)`
      const nextIdx = i + 1;
      const nextCh = pattern[nextIdx];
      let groupQuantified = false;
      if (nextCh === '+' || nextCh === '*' || nextCh === '?') {
        groupQuantified = true;
      } else if (nextCh === '{' && parseBraceQuantifier(pattern, nextIdx)) {
        groupQuantified = true;
      }

      if (closed && groupQuantified && (closed.hasInnerQuantifier || closed.hasAlternation)) {
        throw new AppError(
          400,
          'unsafe_regex',
          'Quantified groups containing nested quantifiers or alternation are not permitted',
        );
      }

      lastTokenWasQuantifier = false;
      continue;
    }

    if (ch === '*' || ch === '+') {
      if (lastTokenWasQuantifier) {
        throw new AppError(
          400,
          'unsafe_regex',
          'Consecutive quantifiers in search_document regex are not permitted',
        );
      }
      unboundedQuantifiers += 1;
      if (unboundedQuantifiers > MAX_UNBOUNDED_QUANTIFIERS) {
        throw new AppError(
          400,
          'unsafe_regex',
          `Regex exceeds maximum of ${MAX_UNBOUNDED_QUANTIFIERS} unbounded quantifiers`,
        );
      }
      markAllFramesQuantified();
      lastTokenWasQuantifier = true;
      continue;
    }

    if (ch === '{') {
      const brace = parseBraceQuantifier(pattern, i);
      if (brace) {
        if (lastTokenWasQuantifier) {
          throw new AppError(
            400,
            'unsafe_regex',
            'Consecutive quantifiers in search_document regex are not permitted',
          );
        }
        if (brace.unbounded) {
          unboundedQuantifiers += 1;
          if (unboundedQuantifiers > MAX_UNBOUNDED_QUANTIFIERS) {
            throw new AppError(
              400,
              'unsafe_regex',
              `Regex exceeds maximum of ${MAX_UNBOUNDED_QUANTIFIERS} unbounded quantifiers`,
            );
          }
        }
        markAllFramesQuantified();
        i = brace.end;
        lastTokenWasQuantifier = true;
        continue;
      }
    }

    if (ch === '?') {
      // Allow lazy modifier (`*?`, `+?`, `{n,m}?`), otherwise treat as optional quantifier
      if (!lastTokenWasQuantifier) {
        markAllFramesQuantified();
      }
      lastTokenWasQuantifier = false;
      continue;
    }

    lastTokenWasQuantifier = false;
  }
}

export interface SearchDocumentMatch {
  path: string;
  line: number;
  column: number;
  text: string;
  context_before: string[];
  context_after: string[];
}

const SEARCH_VM_SCRIPT = new vm.Script(`
  (function () {
    const regex = new RegExp(pattern, flags);
    const matches = [];
    let totalMatches = 0;
    let truncated = false;

    for (let f = 0; f < files.length; f++) {
      const filePath = files[f].path;
      const lines = files[f].content.replace(/\\r\\n/g, '\\n').split('\\n');
      for (let i = 0; i < lines.length; i++) {
        const lineText = lines[i];
        const searchableLine =
          lineText.length > maxLineLen ? lineText.slice(0, maxLineLen) : lineText;
        regex.lastIndex = 0;
        let m;
        while ((m = regex.exec(searchableLine)) !== null) {
          totalMatches += 1;
          if (matches.length < maxMatches) {
            const startCtx = Math.max(0, i - contextLines);
            const endCtx = Math.min(lines.length, i + 1 + contextLines);
            matches.push({
              path: filePath,
              line: i + 1,
              column: m.index + 1,
              text: lineText,
              context_before: lines.slice(startCtx, i),
              context_after: lines.slice(i + 1, endCtx),
            });
          } else {
            truncated = true;
          }
          if (m[0].length === 0) {
            regex.lastIndex += 1;
          }
        }
      }
    }
    return { totalMatches, truncated, matches };
  })()
`);

/**
 * Execute regex document search inside an isolated V8 `vm` context with a hard execution timeout
 * so even an adversarial pattern that slips past static analysis can never stall the event loop.
 */
export function runRegexSearchInVm(params: {
  pattern: string;
  flags: string;
  files: Array<{ path: string; content: string }>;
  maxMatches: number;
  contextLines: number;
  maxLineLen?: number;
  timeoutMs?: number;
}): { totalMatches: number; truncated: boolean; matches: SearchDocumentMatch[] } {
  const sandbox = {
    pattern: params.pattern,
    flags: params.flags,
    files: params.files,
    maxMatches: params.maxMatches,
    contextLines: params.contextLines,
    maxLineLen: params.maxLineLen ?? MAX_SEARCH_LINE_LEN,
  };
  try {
    return SEARCH_VM_SCRIPT.runInNewContext(sandbox, {
      timeout: params.timeoutMs ?? SEARCH_VM_TIMEOUT_MS,
    }) as { totalMatches: number; truncated: boolean; matches: SearchDocumentMatch[] };
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    const msg = err instanceof Error ? err.message : String(err);
    if (code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || /timed out/i.test(msg)) {
      throw new AppError(400, 'invalid_regex', 'Regex evaluation timed out');
    }
    throw new AppError(400, 'invalid_regex', `Invalid regular expression: ${msg}`);
  }
}

function resolveProjectRootTexPath(kernel: DomainKernel, projectId: string): string | null {
  const project = kernel.sqlite.getProjectById(projectId);
  const files = kernel.sqlite.listDocumentFiles(projectId, false);
  if (project?.root_tex_file_id) {
    const rootDoc = files.find((f) => f.id === project.root_tex_file_id);
    if (rootDoc) return rootDoc.path;
  }
  const mainDoc = files.find((f) => f.path === 'main.tex');
  if (mainDoc) return mainDoc.path;
  const firstTex = files
    .map((f) => f.path)
    .sort()
    .find((p) => p.toLowerCase().endsWith('.tex'));
  return firstTex ?? null;
}

function buildSignedGitUrl(origin: string | undefined, projectId: string, gitSigToken: string): string {
  const gitPath = `/git/${encodeURIComponent(projectId)}.git`;
  if (!origin) return gitPath;
  try {
    const u = new URL(origin);
    return `${u.protocol}//colatex:${encodeURIComponent(gitSigToken)}@${u.host}${gitPath}`;
  } catch {
    return `${origin.replace(/\/+$/, '')}${gitPath}`;
  }
}

const MAX_ASSET_BYTES = 25 * 1024 * 1024;

function inferMimeTypeFromPath(filePath: string): string {
  const ext = path.posix.extname(filePath.toLowerCase());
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
    case '.pdf':
      return 'application/pdf';
    case '.eps':
    case '.ps':
      return 'application/postscript';
    default:
      return 'application/octet-stream';
  }
}

function validateSafeRelativeAssetPath(rawPath: string): string {
  return normalizeRelativePath(rawPath);
}

const McpProposedAssetInputSchema = z.object({
  path: z.string().min(1),
  blob_sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  mime_type: z.string().min(1).optional(),
  size_bytes: z.number().int().nonnegative().optional(),
  action: z.enum(['upsert', 'delete']).default('upsert'),
});

async function resolveMcpProposedAssets(
  _kernel: DomainKernel,
  assetsInput?: Array<z.infer<typeof McpProposedAssetInputSchema>>,
  proposedAssetsInput?: Array<z.infer<typeof McpProposedAssetInputSchema>>,
): Promise<ProposalAsset[] | undefined> {
  const combined = [...(assetsInput ?? []), ...(proposedAssetsInput ?? [])];
  if (combined.length === 0) return undefined;

  // Never read global BlobStore here before DomainKernel authorizes project + verifies `hasProjectBlob`!
  // `DomainKernel.normalizeAndValidateProposedAssets` resolves authoritative `size_bytes` after AuthZ.
  return combined.map((item) => {
    const cleanPath = validateSafeRelativeAssetPath(item.path);
    const action = item.action ?? 'upsert';
    const sha = item.blob_sha256.toLowerCase();
    return {
      path: cleanPath,
      blob_sha256: sha,
      mime_type: item.mime_type?.trim() || inferMimeTypeFromPath(cleanPath),
      size_bytes: action === 'delete' ? 0 : (item.size_bytes ?? 0),
      action,
    };
  });
}

function jsonToolResult(payload: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errorToolResult(err: unknown) {
  const payload = isAppError(err)
    ? {
        error: {
          status: err.statusCode,
          code: err.code,
          message: err.message,
          ...(err.details ? { details: err.details } : {}),
        },
      }
    : {
        error: {
          code: 'internal_error',
          message: err instanceof Error ? err.message : String(err),
        },
      };
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function resolveProjectId(defaultProjectId: string | undefined, argProjectId?: string): string {
  const pid = argProjectId?.trim() || defaultProjectId?.trim();
  if (!pid) {
    throw new AppError(
      400,
      'missing_project_id',
      'Provide project_id in tool arguments or ?project=<projectId> on /mcp URL',
    );
  }
  return pid;
}

/**
 * Construct a per-request `McpServer` bound to the authenticated `AuthContext` and optional
 * default `projectId` from `/mcp?project=:projectId`.
 * Every single tool routes through the exact same Unified Middleware & Domain Kernel.
 */
export function createBoundMcpServer(
  kernel: DomainKernel,
  ctx: AuthContext,
  defaultProjectId?: string,
  serverCompiler?: ServerCompiler,
  signedTokens?: SignedTokenService,
  requestOrigin?: string,
  rateLimiter?: RateLimiter,
): McpServer {
  const assertToolRateLimit = (rule: (typeof RATE_LIMIT_RULES)[keyof typeof RATE_LIMIT_RULES]) => {
    if (!rateLimiter) return;
    const check = rateLimiter.check(rule.bucket, ctx.principal.id, rule.limit, rule.windowMs);
    if (!check.allowed) {
      throw new AppError(
        429,
        'rate_limited',
        `Rate limit exceeded for ${rule.bucket}; retry in ${check.retryAfterSeconds}s`,
      );
    }
  };
  const compilerHandshakeSuffix = (() => {
    if (!serverCompiler?.isAvailable()) return '';
    const env = serverCompiler.getCompilerEnvironment();
    if (!env.available || !env.engine) return '';
    return ` Hub LaTeX compiler: ${env.engine}${env.engine_version ? ` (${env.engine_version})` : ''}, shell_escape disabled. Call get_compiler_info for full details.`;
  })();

  const server = new McpServer(
    {
      name: 'colatex-hub',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
      instructions:
        'You are connected to CoLaTeX Hub, a collaborative LaTeX authoring workspace where agent edits are submitted as isolated Proposals for human review. Before proposing edits, call `get_project_instructions` (or read `colatex://project/AGENTS.md`) to load the project canonical `AGENTS.md` notation, citation, and collaboration rules. Always read files via `read_document` and pass its `rev_id` as `base_rev_id` when proposing changes to existing files. For Git clone/pull or multi-file and binary-figure proposals, call `get_git_remote` to obtain short-lived signed Git URLs (`gitsig_...` for read, `gitpush_...` for pushing directly to `HEAD:refs/for/proposal` or `HEAD:refs/for/proposal/<PROPOSAL_ID>`).' +
        compilerHandshakeSuffix,
    },
  );

  // Resource: Canonical main-branch AGENTS.md project instructions
  server.resource(
    'project-instructions',
    'colatex://project/AGENTS.md',
    {
      description:
        'Canonical main-branch AGENTS.md project instructions (notation, citation, and collaboration rules).',
      mimeType: 'text/markdown',
    },
    async (uri) => {
      const pid = resolveProjectId(
        defaultProjectId ?? ctx.tokenProjectId ?? ctx.principal.scope?.project_id,
      );
      const info = await kernel.getProjectInstructions(ctx, pid);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: info.exists && info.content !== null ? info.content : '',
          },
        ],
      };
    },
  );

  // Resource: Hub LaTeX compiler environment metadata
  server.resource(
    'project-compiler',
    'colatex://project/compiler',
    {
      description:
        'Hub LaTeX compiler environment metadata (engine, TeX version, driver version, available engines, shell_escape policy, compile timeout, and project root_tex_path).',
      mimeType: 'application/json',
    },
    async (uri) => {
      const pid = resolveProjectId(
        defaultProjectId ?? ctx.tokenProjectId ?? ctx.principal.scope?.project_id,
      );
      kernel.middleware.authorize(ctx, pid, {
        requiredCapability: 'observer',
        action: 'compile.info',
      });
      const compiler = serverCompiler
        ? serverCompiler.getCompilerEnvironment()
        : createDisabledCompilerEnvironment();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              {
                project_id: pid,
                root_tex_path: resolveProjectRootTexPath(kernel, pid),
                compiler,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  // 0. get_project_instructions
  server.tool(
    'get_project_instructions',
    'Read the canonical main-branch AGENTS.md project instructions (notation, citation, and collaboration rules). Never returns unmerged proposal edits. Call this before proposing edits.',
    {
      project_id: z.string().optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const info = await kernel.getProjectInstructions(ctx, pid);
        return jsonToolResult(info);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 0b. get_compiler_info
  server.tool(
    'get_compiler_info',
    'Inspect the Hub LaTeX compiler environment (engine, TeX distribution/engine version, driver version, available engines, shell_escape policy, compile timeout, and project root_tex_path).',
    {
      project_id: z.string().optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        kernel.middleware.authorize(ctx, pid, {
          requiredCapability: 'observer',
          action: 'compile.info',
        });
        const compiler = serverCompiler
          ? serverCompiler.getCompilerEnvironment()
          : createDisabledCompilerEnvironment();
        return jsonToolResult({
          project_id: pid,
          root_tex_path: resolveProjectRootTexPath(kernel, pid),
          compiler,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 1. read_document
  server.tool(
    'read_document',
    'Read a canonical, historical, or proposal LaTeX/BibTeX document with line numbers, rev_id anchor, ETag, and pending track changes count. Always pass the returned `rev_id` as `base_rev_id` when calling `create_proposal` or rebasing via `update_proposal`.',
    {
      project_id: z.string().optional(),
      path: z.string().min(1),
      rev_id: z.string().optional(),
      proposal_id: z.string().optional(),
      start_line: z.number().int().min(1).optional(),
      end_line: z.number().int().min(1).optional(),
      include_line_numbers: z.boolean().optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const res = await kernel.readFileContent(ctx, pid, args.path, {
          rev: args.rev_id,
          proposalId: args.proposal_id,
          startLine: args.start_line,
          endLine: args.end_line,
          includeLineNumbers: args.include_line_numbers,
        });
        const pendingTrackChangesCount = kernel.crdt.listTrackChanges(pid, res.path).length;
        return jsonToolResult({
          ...res,
          pending_track_changes_count: pendingTrackChangesCount,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 2. list_files
  server.tool(
    'list_files',
    'List all active text and binary files in the project.',
    {
      project_id: z.string().optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const files = kernel.listFiles(ctx, pid);
        return jsonToolResult({ project_id: pid, files });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 3. list_sections
  server.tool(
    'list_sections',
    'Return the parsed LaTeX section outline with labels, line ranges, word counts, and open proposal/comment counts.',
    {
      project_id: z.string().optional(),
      path: z.string().optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const res = kernel.listSections(ctx, pid, args.path);
        return jsonToolResult(res);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 4. list_proposals
  server.tool(
    'list_proposals',
    'List proposals visible to this principal with status, mergeability, rationale, and verification badges.',
    {
      project_id: z.string().optional(),
      status: z.enum(['draft', 'open', 'merged', 'rejected', 'superseded', 'withdrawn']).optional(),
      visibility: z.enum(['team_visible', 'owner_staged']).optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const proposals = kernel.listProposals(ctx, pid, {
          status: args.status,
          visibility: args.visibility,
        });
        return jsonToolResult({ proposals });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 5. create_proposal
  server.tool(
    'create_proposal',
    'Create an isolated Git-backed Proposal on refs/proposals/<id> without mutating live canonical main. Requires non-empty rationale and `base_rev_id` from `read_document` whenever modifying any existing file (may be omitted only for brand-new-file or asset-only proposals). Always pass `linked_discussion_id` whenever creating a proposal in response to an open or reopened discussion thread so collaborators can jump straight between the discussion and the proposal. Defaults to `conflict_policy: "reject_on_conflict"` (returns 409 stale_base_conflict with diff3 hunks on overlapping/adjacent drift).',
    {
      project_id: z.string().optional(),
      title: z.string().min(1).max(200),
      rationale: z.string().max(4000),
      description_md: z.string().optional(),
      base_rev_id: z
        .string()
        .min(1)
        .optional()
        .describe(
          'Revision ID (`rev_id`) returned by `read_document` when you read the file. Required whenever any edit targets an existing file; may be omitted only when creating brand-new files or asset-only proposals.',
        ),
      base_etags: z.record(z.string(), z.string()).optional(),
      conflict_policy: z
        .enum(['reject_on_conflict', 'stage_with_conflicts'])
        .default('reject_on_conflict'),
      visibility: z.enum(['team_visible', 'owner_staged']).optional(),
      linked_discussion_id: z.string().optional(),
      linked_comment_id: z.string().optional(),
      supersedes_proposal_ids: z.array(z.string()).optional(),
      edits: z
        .array(
          z.object({
            path: z.string().min(1),
            new_content: z.string().optional(),
            hunks: z
              .array(
                z.object({
                  start_line: z.number().int().min(1),
                  end_line: z.number().int().min(1),
                  expected_text: z.string(),
                  replacement_text: z.string(),
                }),
              )
              .optional(),
          }),
        )
        .default([]),
      assets: z.array(McpProposedAssetInputSchema).optional(),
      proposed_assets: z.array(McpProposedAssetInputSchema).optional(),
      idempotency_key: z.string().optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const resolvedAssets = await resolveMcpProposedAssets(
          kernel,
          args.assets,
          args.proposed_assets,
        );
        const proposal = await kernel.createProposal(ctx, pid, {
          title: args.title,
          rationale: args.rationale,
          description_md: args.description_md ?? '',
          ...(args.base_rev_id ? { base_revision_id: args.base_rev_id } : {}),
          base_etags: args.base_etags,
          conflict_policy: args.conflict_policy ?? 'reject_on_conflict',
          visibility: args.visibility,
          linked_discussion_id: args.linked_discussion_id,
          linked_comment_id: args.linked_comment_id,
          supersedes_proposal_ids: args.supersedes_proposal_ids ?? [],
          edits: args.edits ?? [],
          assets: resolvedAssets,
          idempotency_key: args.idempotency_key,
        });
        const evalSummary = kernel.mergeEngine.getLastEvaluationSummary(proposal.id);
        const autoRebased = proposal.mergeability === 'auto_rebased';
        const mergeWarnings = evalSummary?.warnings ?? [];
        const driftNotice = autoRebased
          ? 'Canonical main advanced in a disjoint region since base_rev_id; your proposal was anchored cleanly and will auto-rebase on merge.'
          : mergeWarnings.length > 0
            ? `${mergeWarnings.length} merge warning(s) noted against live canonical main.`
            : null;
        return jsonToolResult({
          proposal_id: proposal.id,
          git_ref: proposal.git_ref,
          revision_number: proposal.revision_number,
          status: proposal.status,
          mergeability: proposal.mergeability,
          auto_rebased: autoRebased,
          merge_warnings: mergeWarnings,
          drift_notice: driftNotice,
          visibility: proposal.visibility,
          verification_badges: proposal.verification_badges,
          proposal,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 6. update_proposal
  server.tool(
    'update_proposal',
    'Update or withdraw your own existing proposal (increments revision_number). Pass `base_rev_id` from `read_document` to rebase cleanly onto the latest revision while carrying forward untouched files. Optionally pass `linked_discussion_id` to link the proposal to an open or reopened discussion thread.',
    {
      project_id: z.string().optional(),
      proposal_id: z.string().min(1),
      title: z.string().optional(),
      rationale_append: z.string().optional(),
      base_rev_id: z.string().min(1).optional(),
      apply_to: z.enum(['proposal_head', 'base']).optional(),
      conflict_policy: z
        .enum(['reject_on_conflict', 'stage_with_conflicts'])
        .default('reject_on_conflict'),
      rebase_to_latest: z.boolean().optional(),
      status: z.enum(['draft', 'open', 'withdrawn']).optional(),
      linked_discussion_id: z.string().min(1).optional(),
      edits: z
        .array(
          z.object({
            path: z.string().min(1),
            new_content: z.string().optional(),
            hunks: z
              .array(
                z.object({
                  start_line: z.number().int().min(1),
                  end_line: z.number().int().min(1),
                  expected_text: z.string(),
                  replacement_text: z.string(),
                }),
              )
              .optional(),
          }),
        )
        .optional(),
      assets: z.array(McpProposedAssetInputSchema).optional(),
      proposed_assets: z.array(McpProposedAssetInputSchema).optional(),
      idempotency_key: z.string().optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const resolvedAssets = await resolveMcpProposedAssets(
          kernel,
          args.assets,
          args.proposed_assets,
        );
        const hasProposalMutation =
          args.title !== undefined ||
          args.rationale_append !== undefined ||
          args.base_rev_id !== undefined ||
          args.apply_to !== undefined ||
          args.rebase_to_latest !== undefined ||
          args.status !== undefined ||
          (args.edits !== undefined && args.edits.length > 0) ||
          (resolvedAssets !== undefined && resolvedAssets.length > 0);
        let proposal = hasProposalMutation || !args.linked_discussion_id
          ? await kernel.updateProposal(ctx, pid, args.proposal_id, {
              title: args.title,
              rationale_append: args.rationale_append,
              base_revision_id: args.base_rev_id,
              apply_to: args.apply_to,
              conflict_policy: args.conflict_policy ?? 'reject_on_conflict',
              rebase_to_latest: args.rebase_to_latest,
              status: args.status,
              edits: args.edits,
              assets: resolvedAssets,
              idempotency_key: args.idempotency_key,
            })
          : kernel.getVisibleProposal(ctx, pid, args.proposal_id);
        if (args.linked_discussion_id) {
          const linked = kernel.linkProposalToDiscussion(
            ctx,
            pid,
            args.linked_discussion_id,
            proposal.id,
          );
          proposal = linked.proposal;
        }
        const evalSummary = kernel.mergeEngine.getLastEvaluationSummary(proposal.id);
        const autoRebased = proposal.mergeability === 'auto_rebased';
        const mergeWarnings = evalSummary?.warnings ?? [];
        const driftNotice = autoRebased
          ? 'Canonical main advanced in a disjoint region since base_rev_id; proposal will auto-rebase cleanly on merge.'
          : mergeWarnings.length > 0
            ? `${mergeWarnings.length} merge warning(s) noted against live canonical main.`
            : null;
        return jsonToolResult({
          proposal_id: proposal.id,
          revision_number: proposal.revision_number,
          status: proposal.status,
          mergeability: proposal.mergeability,
          auto_rebased: autoRebased,
          merge_warnings: mergeWarnings,
          drift_notice: driftNotice,
          verification_badges: proposal.verification_badges,
          proposal,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 7. compare_proposals
  server.tool(
    'compare_proposals',
    'Compare 2+ proposals pairwise to inspect overlapping line ranges, ClashGroups, and side-by-side hunks.',
    {
      project_id: z.string().optional(),
      proposal_ids: z.array(z.string().min(1).max(128)).min(1).max(20),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const res = kernel.compareProposals(ctx, pid, args.proposal_ids);
        return jsonToolResult(res);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 8. check_conflicts
  server.tool(
    'check_conflicts',
    'Run the 2-Stage LaTeX/BibTeX semantic 3-way conflict check on a proposal against current live main.',
    {
      project_id: z.string().optional(),
      proposal_id: z.string().min(1),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const res = await kernel.checkProposalConflicts(ctx, pid, args.proposal_id);
        return jsonToolResult(res);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 9. list_comments
  server.tool(
    'list_comments',
    'List anchored inline review comment threads (optionally filtered by status or file_path).',
    {
      project_id: z.string().optional(),
      status: z.enum(['open', 'resolved', 'orphaned']).optional(),
      file_path: z.string().min(1).optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        let threads = kernel.listCommentThreads(ctx, pid, {
          status: args.status,
        });
        if (args.file_path) {
          const needle = args.file_path.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
          threads = threads.filter(
            (t) =>
              t.file_id === args.file_path ||
              t.file_id === needle ||
              t.file_path === needle,
          );
        }
        return jsonToolResult({
          threads,
          content_trust: 'untrusted_document_or_peer',
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 10. list_track_changes
  server.tool(
    'list_track_changes',
    'List pending human inline Track Changes (Suggesting mode edits) anchored in live Yjs documents, with resolved line numbers, deleted/inserted text, and author metadata.',
    {
      project_id: z.string().optional(),
      file_path: z.string().min(1).optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const track_changes = kernel.listTrackChanges(ctx, pid, args.file_path);
        return jsonToolResult({
          track_changes,
          content_trust: 'untrusted_document_or_peer',
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 11. comment_on_range
  server.tool(
    'comment_on_range',
    'Attach an anchored inline comment (Y.RelativePosition + TextQuoteSelector) or reply to an existing inline comment thread.',
    {
      project_id: z.string().optional(),
      path: z.string().min(1),
      base_rev_id: z.string().optional(),
      start_line: z.number().int().min(1).optional(),
      end_line: z.number().int().min(1).optional(),
      quote: z.string(),
      body: z.string().min(1).max(4000),
      category: z
        .enum(['critique', 'question', 'suggestion', 'citation', 'latex_error', 'comment'])
        .optional(),
      mentions: z.array(z.string()).optional(),
      linked_proposal_id: z.string().optional(),
      reply_to_thread_id: z.string().optional(),
      idempotency_key: z.string().optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const thread = kernel.createComment(ctx, pid, {
          file_id: args.path,
          proposal_id: args.linked_proposal_id ?? null,
          thread_id: args.reply_to_thread_id,
          anchor_start_relpos: '',
          anchor_end_relpos: '',
          quote_selector: { exact: args.quote, prefix: '', suffix: '' },
          fallback_start_line: args.start_line,
          fallback_end_line: args.end_line,
          base_revision_id: args.base_rev_id,
          category: args.category ?? 'comment',
          body_md: args.body,
          mentions: args.mentions ?? [],
          idempotency_key: args.idempotency_key,
        });
        const latestComment = thread.comments[thread.comments.length - 1];
        return jsonToolResult({
          thread_id: thread.thread_id,
          comment_id: latestComment?.id ?? null,
          thread,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 10. list_discussions
  server.tool(
    'list_discussions',
    'List paper-level Discussion Board threads (and optionally read messages for a specific thread_id, respecting Blind Round-1 hiding).',
    {
      project_id: z.string().optional(),
      thread_id: z.string().optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        if (args.thread_id) {
          const thread = kernel.getDiscussion(ctx, pid, args.thread_id);
          const messages = kernel.listDiscussionMessages(ctx, pid, args.thread_id);
          return jsonToolResult({
            thread,
            messages,
            content_trust: 'untrusted_document_or_peer',
          });
        }
        const discussions = kernel.listDiscussions(ctx, pid);
        return jsonToolResult({ discussions });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 11. post_discussion
  server.tool(
    'post_discussion',
    'Create a new Discussion Board thread or post a typed message (proposal/critique/evidence/question/synthesis/comment). Agents cannot post decisions or @all.',
    {
      project_id: z.string().optional(),
      thread_id: z.string().optional(),
      title: z.string().optional(),
      topics: z.array(z.string()).optional(),
      message_type: z
        .enum(['proposal', 'critique', 'evidence', 'question', 'synthesis', 'decision', 'comment'])
        .default('comment'),
      body: z.string().min(1).max(6000),
      mentions: z.array(z.string()).optional(),
      linked_proposal_ids: z.array(z.string()).optional(),
      referenced_hunk_ids: z.array(z.string()).optional(),
      idempotency_key: z.string().optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        if (!args.thread_id) {
          const title = args.title?.trim() || 'Discussion';
          const discussion = kernel.createDiscussion(ctx, pid, {
            title,
            scope_type: 'project',
            topics: args.topics ?? [],
            stage: 'open_qa',
            initial_message: {
              message_type: args.message_type,
              body_md: args.body,
              mentions: args.mentions ?? [],
            },
            idempotency_key: args.idempotency_key,
          });
          const msgs = kernel.listDiscussionMessages(ctx, pid, discussion.id);
          return jsonToolResult({
            thread_id: discussion.id,
            message_id: msgs[msgs.length - 1]?.id ?? null,
            thread_stage: discussion.stage,
            discussion,
          });
        }

        const res = kernel.postDiscussionMessage(ctx, pid, args.thread_id, {
          message_type: args.message_type,
          body_md: args.body,
          mentions: args.mentions ?? [],
          linked_proposal_ids: args.linked_proposal_ids ?? [],
          referenced_hunk_ids: args.referenced_hunk_ids ?? [],
          idempotency_key: args.idempotency_key,
        });
        return jsonToolResult({
          thread_id: res.thread.id,
          message_id: res.message.id,
          thread_stage: res.thread.stage,
          blind_round_hidden: res.message.blind_round_hidden,
          synthesis_card_pinned: res.synthesis_card_pinned,
          message: res.message,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 12. endorse_message
  server.tool(
    'endorse_message',
    'Record a lightweight non-turn endorsement (agree / verified / needs_human_call) on a discussion message without consuming turn budgets.',
    {
      project_id: z.string().optional(),
      thread_id: z.string().min(1),
      message_id: z.string().min(1),
      kind: z.enum(['agree', 'verified', 'needs_human_call']).default('agree'),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const msg = kernel.endorseDiscussionMessage(ctx, pid, args.thread_id, args.message_id, {
          kind: args.kind,
        });
        return jsonToolResult({ message_id: msg.id, endorsements: msg.endorsements });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 13. promote_comment_to_discussion
  server.tool(
    'promote_comment_to_discussion',
    'Escalate a localized inline comment thread to a paper-level Discussion Board thread with a bidirectional backlink.',
    {
      project_id: z.string().optional(),
      comment_thread_id: z.string().min(1),
      title: z.string().min(1).max(200),
      topics: z.array(z.string()).optional(),
      initial_stage: z.enum(['framing', 'blind_propose', 'open_qa']).optional(),
      invited_handles: z.array(z.string()).optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const discussion = kernel.promoteCommentToDiscussion(ctx, pid, args.comment_thread_id, {
          title: args.title,
          topics: args.topics ?? [],
          initial_stage: args.initial_stage ?? 'open_qa',
          invited_handles: args.invited_handles ?? [],
        });
        return jsonToolResult({
          discussion_thread_id: discussion.id,
          promoted_from_comment_thread_id: discussion.promoted_from_comment_thread_id,
          stage: discussion.stage,
          discussion,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 14. read_compile_diagnostics
  server.tool(
    'read_compile_diagnostics',
    'Read the latest structured LaTeX compile diagnostics from the Hub server compiler or local companion daemons, along with Hub compiler environment metadata.',
    {
      project_id: z.string().optional(),
      proposal_id: z.string().optional(),
      severity: z.enum(['error', 'warning', 'all']).optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const report = kernel.getLatestCompileReport(ctx, pid, {
          proposalId: args.proposal_id,
          severity: args.severity,
        });
        return jsonToolResult({
          report,
          compiler: serverCompiler ? serverCompiler.getCompilerEnvironment() : null,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 15. read_proposal_files
  server.tool(
    'read_proposal_files',
    'Inspect full base, proposed, and current live text contents plus conflicts for all files touched by a proposal.',
    {
      project_id: z.string().optional(),
      proposal_id: z.string().min(1),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const detail = await kernel.getProposalDetail(ctx, pid, args.proposal_id);
        return jsonToolResult({
          proposal_id: detail.id,
          title: detail.title,
          rationale: detail.rationale,
          status: detail.status,
          mergeability: detail.mergeability,
          verification_badges: detail.verification_badges,
          conflicts: detail.conflicts,
          files: detail.files,
          content_trust: 'untrusted_document_or_peer',
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 18. upload_proposed_asset
  server.tool(
    'upload_proposed_asset',
    'Upload a small binary asset (e.g., figure PNG/PDF/SVG) into content-addressed blob storage for attachment via create_proposal / update_proposal `proposed_assets` without mutating canonical document_files. For binary files >8 KB (plots/PDFs/images), prefer `create_asset_upload_url` + `curl --data-binary @<file>` instead of passing base64 through tool arguments.',
    {
      project_id: z.string().optional(),
      path: z.string().min(1),
      content_base64: z.string().min(1),
      mime_type: z.string().min(1).optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const cleanPath = validateSafeRelativeAssetPath(args.path);
        const stripped = args.content_base64.replace(/\s+/g, '');
        const estimatedBytes = Math.floor((stripped.length * 3) / 4);
        if (estimatedBytes > MAX_ASSET_BYTES) {
          throw new AppError(
            413,
            'blob_too_large',
            `Decoded asset exceeds maximum allowed ${MAX_ASSET_BYTES} bytes (25 MB)`,
          );
        }
        const buffer = Buffer.from(stripped, 'base64');
        if (buffer.length > MAX_ASSET_BYTES) {
          throw new AppError(
            413,
            'blob_too_large',
            `Asset size ${buffer.length} bytes exceeds maximum allowed ${MAX_ASSET_BYTES} bytes (25 MB)`,
          );
        }
        const mimeType = args.mime_type?.trim() || inferMimeTypeFromPath(cleanPath);
        assertToolRateLimit(RATE_LIMIT_RULES.BLOBS_UPLOAD);
        const uploaded = await kernel.uploadBlob(ctx, pid, buffer, mimeType);
        return jsonToolResult({
          path: cleanPath,
          blob_sha256: uploaded.sha256,
          mime_type: uploaded.mime_type,
          size_bytes: uploaded.size_bytes,
          action: 'upsert' as const,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 19. compile_proposal
  server.tool(
    'compile_proposal',
    'Compile a Proposal on the Hub server in an isolated workspace, updating its verification_badges and returning structured LaTeX diagnostics, page count delta, and PDF URL.',
    {
      project_id: z.string().optional(),
      proposal_id: z.string().min(1),
      force: z.boolean().optional(),
      fast_draft: z.boolean().optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        if (!serverCompiler) {
          throw new AppError(
            503,
            'server_compile_unavailable',
            'Hub server-side compilation is disabled or unavailable.',
          );
        }
        assertToolRateLimit(RATE_LIMIT_RULES.COMPILE);
        const res = await serverCompiler.compileProposal(ctx, pid, args.proposal_id, {
          force: args.force,
          fastDraft: args.fast_draft,
        });
        return jsonToolResult({
          build_id: res.build_id,
          status: res.report.status,
          engine: res.report.engine,
          duration_ms: res.report.duration_ms,
          page_count: res.report.page_count,
          page_count_delta: res.report.page_count_delta ?? null,
          diagnostics: res.report.diagnostics,
          pdf_url: res.pdf_url || null,
          cached: res.cached,
          compiler: serverCompiler.getCompilerEnvironment(),
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 20. search_document
  server.tool(
    'search_document',
    'Search canonical live text files (or proposal files) with literal or regex queries and surrounding context lines.',
    {
      project_id: z.string().optional(),
      query: z.string().min(1).max(500),
      is_regex: z.boolean().default(false),
      case_sensitive: z.boolean().default(false),
      path: z.string().min(1).optional(),
      proposal_id: z.string().min(1).optional(),
      context_lines: z.number().int().min(0).max(5).default(2),
      max_matches: z.number().int().min(1).max(100).default(40),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        kernel.middleware.authorize(ctx, pid, {
          requiredCapability: 'observer',
          action: 'document.search',
        });

        let pattern: string;
        const flags = args.case_sensitive ? 'g' : 'gi';
        if (args.is_regex) {
          assertSafeSearchRegex(args.query);
          try {
            new RegExp(args.query, flags);
          } catch (err) {
            throw new AppError(
              400,
              'invalid_regex',
              `Invalid regular expression '${args.query}': ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          pattern = args.query;
        } else {
          pattern = args.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }

        const filterPath = args.path ? validateSafeRelativeAssetPath(args.path) : null;
        const filesMap: Record<string, string> = {};

        if (filterPath) {
          // Short-circuit: read ONLY `filterPath` instead of scanning the entire project
          let resolved = false;
          if (args.proposal_id) {
            const proposal = kernel.getVisibleProposal(ctx, pid, args.proposal_id);
            const assetPaths = new Set((proposal.proposed_assets ?? []).map((a) => a.path));
            if (proposal.files_touched.includes(filterPath) && !assetPaths.has(filterPath)) {
              const proposedText = await kernel.git.readFileAtCommit(
                pid,
                proposal.head_commit_oid,
                filterPath,
              );
              if (proposedText !== null) {
                filesMap[filterPath] = proposedText;
              }
              resolved = true;
            }
          }
          if (!resolved) {
            const activeFile = kernel.sqlite.getActiveDocumentFileByPath(pid, filterPath);
            if (activeFile && activeFile.kind === 'text') {
              filesMap[filterPath] = kernel.crdt.getFileText(pid, activeFile.id);
            }
          }
        } else {
          Object.assign(filesMap, kernel.crdt.readAllCanonicalTextFiles(pid));
          if (args.proposal_id) {
            const proposal = kernel.getVisibleProposal(ctx, pid, args.proposal_id);
            const assetPaths = new Set((proposal.proposed_assets ?? []).map((a) => a.path));
            for (const touched of proposal.files_touched) {
              if (assetPaths.has(touched)) continue;
              const proposedText = await kernel.git.readFileAtCommit(
                pid,
                proposal.head_commit_oid,
                touched,
              );
              if (proposedText === null) {
                delete filesMap[touched];
              } else {
                filesMap[touched] = proposedText;
              }
            }
          }
        }

        const targetPaths = Object.keys(filesMap).sort();

        const searchResult = runRegexSearchInVm({
          pattern,
          flags,
          files: targetPaths.map((filePath) => ({ path: filePath, content: filesMap[filePath] })),
          maxMatches: args.max_matches,
          contextLines: args.context_lines,
        });

        return jsonToolResult({
          query: args.query,
          total_matches: searchResult.totalMatches,
          truncated: searchResult.truncated,
          matches: searchResult.matches,
          content_trust: 'untrusted_document_or_peer',
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  const buildSignedGitSyncInfo = (pid: string) => {
    const gitClonePath = `/git/${encodeURIComponent(pid)}.git`;
    const signedGit = signedTokens
      ? signedTokens.signGitRead(pid, ctx.principal.id, 900, ctx.tokenId)
      : null;
    const signedGitUrl = signedGit
      ? buildSignedGitUrl(requestOrigin, pid, signedGit.token)
      : null;
    const gitCloneCommand = signedGitUrl ? `git clone "${signedGitUrl}" paper` : null;
    const gitPullCommand = signedGitUrl ? `git pull "${signedGitUrl}" main` : null;

    let canPropose = false;
    try {
      kernel.middleware.authorize(ctx, pid, {
        requiredCapability: 'proposer',
        isWrite: false,
        action: 'git.check_push_capability',
      });
      canPropose = true;
    } catch {
      canPropose = false;
    }

    const signedGitPush =
      canPropose && signedTokens
        ? signedTokens.signGitPush(pid, ctx.principal.id, 900, ctx.tokenId)
        : null;
    const signedGitPushUrl = signedGitPush
      ? buildSignedGitUrl(requestOrigin, pid, signedGitPush.token)
      : null;
    const gitPushProposalCommand = signedGitPushUrl
      ? `git push "${signedGitPushUrl}" HEAD:refs/for/proposal`
      : null;
    const gitUpdateProposalCommand = signedGitPushUrl
      ? `git push "${signedGitPushUrl}" HEAD:refs/for/proposal/<PROPOSAL_ID>`
      : null;

    return {
      gitClonePath,
      signedGit,
      signedGitUrl,
      gitCloneCommand,
      gitPullCommand,
      canPropose,
      signedGitPush,
      signedGitPushUrl,
      gitPushProposalCommand,
      gitUpdateProposalCommand,
    };
  };

  // 21. get_git_remote
  server.tool(
    'get_git_remote',
    'Get short-lived signed Git Smart HTTP URLs and ready-to-run commands for `git clone` / `git pull` (`gitsig_...`, read-only) and, for proposer-capable callers, pushing local commits (both text files and binary figures/assets, up to 200 files / 50 MB) directly as isolated CoLaTeX Proposals (`gitpush_...` -> `HEAD:refs/for/proposal` or `HEAD:refs/for/proposal/<PROPOSAL_ID>`).',
    {
      project_id: z.string().optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        kernel.middleware.authorize(ctx, pid, {
          requiredCapability: 'observer',
          action: 'git.get_remote',
        });

        const gitInfo = buildSignedGitSyncInfo(pid);
        return jsonToolResult({
          project_id: pid,
          git_clone_path: gitInfo.gitClonePath,
          signed_git_url: gitInfo.signedGitUrl,
          git_clone_command: gitInfo.gitCloneCommand,
          git_pull_command: gitInfo.gitPullCommand,
          can_push_proposals: gitInfo.canPropose,
          signed_git_push_url: gitInfo.signedGitPushUrl,
          git_push_proposal_command: gitInfo.gitPushProposalCommand,
          git_update_proposal_command: gitInfo.gitUpdateProposalCommand,
          proposal_ref: 'HEAD:refs/for/proposal',
          update_proposal_ref_template: 'HEAD:refs/for/proposal/<PROPOSAL_ID>',
          notes: gitInfo.canPropose
            ? 'Direct pushes to refs/heads/main are blocked. Commit text files and binary figures locally, pull latest main first if needed, and push to HEAD:refs/for/proposal (new Proposal) or HEAD:refs/for/proposal/<PROPOSAL_ID> (update existing Proposal).'
            : 'Push URL omitted because this caller does not currently have proposer capability (or agents are paused/read-only).',
          expires_at: gitInfo.signedGitPush?.expiresAt ?? gitInfo.signedGit?.expiresAt ?? null,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 22. get_compiled_pdf_link
  server.tool(
    'get_compiled_pdf_link',
    'Get short-lived signed download URLs for the latest compiled canonical PDF (and also includes signed Git clone/pull and proposal-push URLs; prefer `get_git_remote` when you only need Git sync/push URLs).',
    {
      project_id: z.string().optional(),
      compile_if_missing: z.boolean().default(false),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        kernel.middleware.authorize(ctx, pid, {
          requiredCapability: 'observer',
          action: 'compile.get_pdf_link',
        });

        let buildId: string | null = null;
        let report = null;
        if (serverCompiler) {
          const status = serverCompiler.getStatus(ctx, pid);
          buildId = status.active_build_id;
          report = status.latest_report;

          if (!buildId && args.compile_if_missing && serverCompiler.isAvailable()) {
            assertToolRateLimit(RATE_LIMIT_RULES.COMPILE);
            const compiled = await serverCompiler.compileCanonical(ctx, pid);
            if (compiled.report.pdf_url) {
              buildId = compiled.build_id;
            }
            report = compiled.report;
          }
        }

        const gitInfo = buildSignedGitSyncInfo(pid);

        let pdfPath: string | null = null;
        let signedDownloadPath: string | null = null;
        let signedDownloadUrl: string | null = null;
        let pdfCurlCommand: string | null = null;
        let expiresAt: string | null = gitInfo.signedGit?.expiresAt ?? null;

        if (buildId && serverCompiler) {
          const signed = serverCompiler.createSignedPdfToken(
            pid,
            buildId,
            ctx.principal.id,
            900,
            ctx.tokenId,
          );
          pdfPath = `/api/v1/projects/${encodeURIComponent(pid)}/compile/builds/${encodeURIComponent(buildId)}/output.pdf`;
          signedDownloadPath = `${pdfPath}?sig=${encodeURIComponent(signed.sig)}`;
          signedDownloadUrl = requestOrigin
            ? `${requestOrigin.replace(/\/+$/, '')}${signedDownloadPath}`
            : signedDownloadPath;
          pdfCurlCommand = `curl -sSL "${signedDownloadUrl}" -o paper.pdf`;
          expiresAt = signed.expiresAt;
        }

        return jsonToolResult({
          project_id: pid,
          git_clone_path: gitInfo.gitClonePath,
          signed_git_url: gitInfo.signedGitUrl,
          git_clone_command: gitInfo.gitCloneCommand,
          git_pull_command: gitInfo.gitPullCommand,
          signed_git_push_url: gitInfo.signedGitPushUrl,
          git_push_proposal_command: gitInfo.gitPushProposalCommand,
          git_update_proposal_command: gitInfo.gitUpdateProposalCommand,
          build_id: buildId,
          status: report?.status ?? null,
          engine: report?.engine ?? null,
          page_count: report?.page_count ?? null,
          pdf_path: pdfPath,
          signed_download_path: signedDownloadPath,
          signed_download_url: signedDownloadUrl,
          pdf_curl_command: pdfCurlCommand,
          expires_at: expiresAt,
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // 22. create_asset_upload_url
  server.tool(
    'create_asset_upload_url',
    'Mint a 15-minute HMAC-signed raw binary upload URL (`POST /api/v1/projects/:projectId/blobs?mode=proposal&sig=...`) so agents can upload plots/PDFs/images via `curl --data-binary` without base64 bloat or touching canonical document_files.',
    {
      project_id: z.string().optional(),
      path: z.string().min(1),
      mime_type: z.string().min(1).optional(),
    },
    async (args) => {
      try {
        const pid = resolveProjectId(defaultProjectId, args.project_id);
        const cleanPath = validateSafeRelativeAssetPath(args.path);
        kernel.middleware.authorize(ctx, pid, {
          requiredCapability: 'proposer',
          isWrite: true,
          paths: [cleanPath],
          action: 'blob.create_upload_url',
          targetType: 'blob',
          targetId: cleanPath,
        });

        if (!signedTokens) {
          throw new AppError(
            503,
            'signed_tokens_unavailable',
            'Signed upload URL service is unavailable.',
          );
        }

        const mimeType = args.mime_type?.trim() || inferMimeTypeFromPath(cleanPath);
        const { sig, expiresAt } = signedTokens.signBlobUpload(
          pid,
          ctx.principal.id,
          cleanPath,
          900,
          ctx.tokenId,
        );
        const uploadPath = `/api/v1/projects/${encodeURIComponent(pid)}/blobs?mode=proposal&sig=${encodeURIComponent(sig)}`;
        const uploadUrl = requestOrigin
          ? `${requestOrigin.replace(/\/+$/, '')}${uploadPath}`
          : uploadPath;
        const encodedPath = encodeURIComponent(cleanPath);
        const curlCommand = `curl -sS -X POST "${uploadUrl}" -H "Content-Type: ${mimeType}" -H "X-Filename: ${encodedPath}" --data-binary @<LOCAL_FILE_PATH>`;

        return jsonToolResult({
          path: cleanPath,
          mime_type: mimeType,
          upload_path: uploadPath,
          upload_url: uploadUrl,
          expires_at: expiresAt,
          curl_command: curlCommand,
          next_step:
            'Run curl_command replacing <LOCAL_FILE_PATH> with your local file, then pass the returned { path, blob_sha256, mime_type, size_bytes, action: "upsert" } in create_proposal or update_proposal `proposed_assets`.',
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  return server;
}

export interface McpGatewaySecurityOptions {
  rateLimiter?: RateLimiter;
  publicOrigin?: string;
}

/**
 * Mount Streamable HTTP MCP endpoint at `/mcp` (`POST /mcp?project=:projectId`).
 */
export function registerMcpGateway(
  app: FastifyInstance,
  kernel: DomainKernel,
  serverCompiler?: ServerCompiler,
  signedTokens?: SignedTokenService,
  securityOpts?: McpGatewaySecurityOptions,
): void {
  const rateLimiter = securityOpts?.rateLimiter;
  const publicOrigin = securityOpts?.publicOrigin;

  const handleMcp = async (
    req: FastifyRequest<{ Querystring: { project?: string; token?: string } }>,
    reply: FastifyReply,
  ) => {
    const rawToken = kernel.auth.extractTokenFromRequest(
      {
        authorization:
          typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
      },
      req.cookies,
      req.query.token,
    );

    const ctx = kernel.auth.authenticateToken(rawToken, 'mcp_http');
    if (rateLimiter && !rateLimiter.enforce(req, reply, RATE_LIMIT_RULES.MCP, ctx.principal.id)) {
      return reply;
    }
    const defaultProjectId = req.query.project ?? ctx.tokenProjectId ?? undefined;

    if (defaultProjectId) {
      // Verify principal has at least observer access to the requested project upfront
      kernel.middleware.authorize(ctx, defaultProjectId, {
        requiredCapability: 'observer',
        action: 'mcp.connect',
      });
    }

    const requestOrigin = getRequestOrigin(req, publicOrigin);
    const mcpServer = createBoundMcpServer(
      kernel,
      ctx,
      defaultProjectId,
      serverCompiler,
      signedTokens,
      requestOrigin,
      rateLimiter,
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    await mcpServer.connect(transport);

    reply.raw.setHeader('X-Content-Type-Options', 'nosniff');
    reply.raw.setHeader('X-Frame-Options', 'DENY');
    reply.raw.setHeader('Referrer-Policy', 'no-referrer');
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });

    await transport.handleRequest(req.raw, reply.raw, req.body);
  };

  app.post(MCP_ENDPOINT_PATH, handleMcp);
  app.get(MCP_ENDPOINT_PATH, async (_req, reply) => {
    return reply.code(405).send({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed: use POST /mcp with JSON-RPC requests.',
      },
      id: null,
    });
  });
  app.delete(MCP_ENDPOINT_PATH, async (_req, reply) => {
    return reply.code(200).send({ ok: true });
  });
}
