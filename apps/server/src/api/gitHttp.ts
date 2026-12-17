import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ProposalAsset, ProposalFileEditInput } from '@colatex/shared';
import { classifyImportedFile } from '../adapters/zip.js';
import { AppError, isAppError } from '../errors.js';
import type { DomainKernel } from '../kernel/domainKernel.js';
import type { AuthContext } from '../middleware/auth.js';
import {
  GIT_PUSH_TOKEN_PREFIX,
  GIT_SIGNED_TOKEN_PREFIX,
  type SignedTokenService,
} from '../middleware/signedTokens.js';
import { RATE_LIMIT_RULES, type RateLimiter } from '../middleware/rateLimit.js';

const execFileAsync = promisify(execFile);
const gunzipAsync = promisify(zlib.gunzip);

const UPLOAD_PACK_HEADER = Buffer.from('001e# service=git-upload-pack\n0000', 'ascii');
const RECEIVE_PACK_HEADER = Buffer.from('001f# service=git-receive-pack\n0000', 'ascii');
const PROPOSAL_REF_RE = /^refs\/for\/proposal(?:\/(prp_[a-zA-Z0-9_-]+))?$/;
const ZERO_OID_RE = /^0+$/;
const MAX_GIT_RPC_BODY_BYTES = 50 * 1024 * 1024;
const MAX_GIT_RPC_STDOUT_BYTES = 50 * 1024 * 1024;
const MAX_GIT_PUSH_CUMULATIVE_BYTES = 50 * 1024 * 1024;
const MAX_GIT_PUSH_FILES = 200;
const GIT_RPC_TIMEOUT_MS = 60_000;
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

export interface GitReceivePackCommand {
  oldOid: string;
  newOid: string;
  refName: string;
}

/**
 * Pure parser for the pkt-line command section of a `git-receive-pack` stateless RPC body.
 * Parses `<oldOid> <newOid> <refname>[\0<capabilities>]` entries until the `0000` flush-pkt.
 */
export function parseGitReceivePackCommands(buf: Buffer): GitReceivePackCommand[] {
  const commands: GitReceivePackCommand[] = [];
  let offset = 0;

  while (offset + 4 <= buf.length) {
    const lenHex = buf.subarray(offset, offset + 4).toString('ascii');
    if (lenHex === '0000') {
      break;
    }
    if (!/^[0-9a-f]{4}$/i.test(lenHex)) {
      throw new AppError(400, 'invalid_git_pktline', 'Malformed git-receive-pack pkt-line header');
    }
    const pktLen = Number.parseInt(lenHex, 16);
    if (pktLen < 4 || offset + pktLen > buf.length) {
      throw new AppError(400, 'invalid_git_pktline', 'Truncated git-receive-pack pkt-line packet');
    }
    const payload = buf.subarray(offset + 4, offset + pktLen);
    offset += pktLen;

    const nulIdx = payload.indexOf(0x00);
    const cmdText = (nulIdx >= 0 ? payload.subarray(0, nulIdx) : payload)
      .toString('utf8')
      .replace(/[\r\n]+$/, '');

    const match = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) (.+)$/i.exec(cmdText);
    if (!match) {
      throw new AppError(400, 'invalid_git_pktline', `Malformed git-receive-pack command: ${cmdText}`);
    }
    commands.push({
      oldOid: match[1].toLowerCase(),
      newOid: match[2].toLowerCase(),
      refName: match[3],
    });
  }

  return commands;
}

function normalizeGitProjectId(rawProjectId: string): string {
  return rawProjectId.replace(/\.git$/i, '').trim();
}

function validateSafePushedPath(rawPath: string): string {
  if (ASCII_CONTROL_RE.test(rawPath)) {
    throw new AppError(400, 'invalid_file_path', `Unsafe or reserved path in git push: '${rawPath}'`);
  }
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  const segments = normalized.split('/');
  const baseLower = (segments[segments.length - 1] ?? '').toLowerCase();
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    segments.some(
      (seg) =>
        seg === '..' ||
        seg === '' ||
        seg === '.' ||
        seg.startsWith('-') ||
        /[. ]$/.test(seg) ||
        BLOCKED_RESERVED_DIR_SEGMENTS.has(seg.toLowerCase()),
    ) ||
    BLOCKED_TEX_CONFIG_BASENAMES.has(baseLower)
  ) {
    throw new AppError(400, 'invalid_file_path', `Unsafe or reserved path in git push: '${rawPath}'`);
  }
  return normalized;
}

function extractGitAuthToken(req: FastifyRequest, kernel: DomainKernel): string | null {
  const authHeader =
    typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';

  if (authHeader.toLowerCase().startsWith('basic ')) {
    const encoded = authHeader.slice(6).trim();
    if (encoded) {
      const decoded = Buffer.from(encoded, 'base64').toString('utf8');
      const colonIdx = decoded.indexOf(':');
      if (colonIdx !== -1) {
        const user = decoded.slice(0, colonIdx).trim();
        const pass = decoded.slice(colonIdx + 1).trim();
        // Prefer password (`colatex:<token>`), fall back to username (`<token>:`)
        const candidate = pass || user;
        if (candidate) return candidate;
      } else if (decoded.trim()) {
        return decoded.trim();
      }
    }
  }

  return kernel.auth.extractTokenFromRequest(
    {
      authorization: authHeader || undefined,
      cookie: typeof req.headers.cookie === 'string' ? req.headers.cookie : undefined,
    },
    req.cookies,
  );
}

function sendGitAuthChallenge(reply: FastifyReply, message = 'Authentication required'): FastifyReply {
  return reply
    .code(401)
    .header('WWW-Authenticate', 'Basic realm="CoLaTeX Git"')
    .header('Content-Type', 'text/plain; charset=utf-8')
    .send(`${message}\n`);
}

function authenticateGitRequest(
  req: FastifyRequest,
  reply: FastifyReply,
  kernel: DomainKernel,
  projectId: string,
  mode: 'read' | 'push',
  signedTokens?: SignedTokenService,
): { ctx: AuthContext; repoPath: string } | null {
  const rawToken = extractGitAuthToken(req, kernel);
  if (!rawToken) {
    sendGitAuthChallenge(reply, 'Authentication required');
    return null;
  }

  let ctx: AuthContext;
  if (rawToken.startsWith(GIT_SIGNED_TOKEN_PREFIX)) {
    if (mode === 'push') {
      reply
        .code(403)
        .header('Content-Type', 'text/plain; charset=utf-8')
        .send(
          'Read-only signed Git token (gitsig_) cannot push. Use a proposer token or signed git push URL (gitpush_) with HEAD:refs/for/proposal.\n',
        );
      return null;
    }
    const verified = signedTokens?.verifyGitRead(projectId, rawToken) ?? null;
    if (!verified) {
      sendGitAuthChallenge(reply, 'Signed Git token is invalid or has expired');
      return null;
    }
    if (verified.sessionId) {
      const sess = kernel.sqlite.getSessionById(verified.sessionId);
      if (!sess || sess.revoked_at) {
        sendGitAuthChallenge(reply, 'Session associated with signed Git token has been revoked');
        return null;
      }
    }
    const principal = kernel.sqlite.getPrincipalById(verified.actorPrincipalId);
    if (!principal || principal.status !== 'active') {
      sendGitAuthChallenge(reply, 'Principal associated with signed Git token is not active');
      return null;
    }
    ctx = {
      principal,
      adapter: 'rest_api',
      tokenId: verified.sessionId ?? 'signed_git_read',
      tokenProjectId: principal.kind === 'agent' ? projectId : null,
    };
  } else if (rawToken.startsWith(GIT_PUSH_TOKEN_PREFIX)) {
    const verified = signedTokens?.verifyGitPush(projectId, rawToken) ?? null;
    if (!verified) {
      sendGitAuthChallenge(reply, 'Signed Git push token is invalid or has expired');
      return null;
    }
    if (verified.sessionId) {
      const sess = kernel.sqlite.getSessionById(verified.sessionId);
      if (!sess || sess.revoked_at) {
        sendGitAuthChallenge(reply, 'Session associated with signed Git push token has been revoked');
        return null;
      }
    }
    const principal = kernel.sqlite.getPrincipalById(verified.actorPrincipalId);
    if (!principal || principal.status !== 'active') {
      sendGitAuthChallenge(reply, 'Principal associated with signed Git push token is not active');
      return null;
    }
    ctx = {
      principal,
      adapter: 'rest_api',
      tokenId: verified.sessionId ?? 'signed_git_push',
      tokenProjectId: principal.kind === 'agent' ? projectId : null,
    };
  } else {
    try {
      ctx = kernel.auth.authenticateToken(rawToken, 'rest_api');
    } catch (err) {
      if (isAppError(err) && err.statusCode === 401) {
        sendGitAuthChallenge(reply, err.message);
        return null;
      }
      throw err;
    }
  }

  const { project } = kernel.middleware.authorize(
    ctx,
    projectId,
    mode === 'push'
      ? {
          requiredCapability: 'proposer',
          isWrite: true,
          action: 'git.push_proposal',
          targetType: 'project',
          targetId: projectId,
        }
      : {
          requiredCapability: 'observer',
          action: 'git.http_read',
          targetType: 'project',
          targetId: projectId,
        },
  );

  if (!project.git_repo_path || !existsSync(project.git_repo_path)) {
    throw new AppError(404, 'git_repo_not_found', `Git repository for project ${projectId} not found`);
  }

  return { ctx, repoPath: project.git_repo_path };
}

function buildGitProcessEnv(req: FastifyRequest): NodeJS.ProcessEnv {
  const gitProtocol =
    typeof req.headers['git-protocol'] === 'string' ? req.headers['git-protocol'].trim() : '';
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: process.env.LANG || 'C.UTF-8',
    GIT_TERMINAL_PROMPT: '0',
  };
  // Only forward strictly allowlisted Git wire protocol value
  if (gitProtocol === 'version=2') {
    env.GIT_PROTOCOL = 'version=2';
  }
  return env;
}

async function decodeRequestBuffer(req: FastifyRequest): Promise<Buffer> {
  let requestBody = Buffer.isBuffer(req.body)
    ? req.body
    : typeof req.body === 'string'
      ? Buffer.from(req.body, 'binary')
      : Buffer.alloc(0);

  const contentEncoding =
    typeof req.headers['content-encoding'] === 'string'
      ? req.headers['content-encoding'].toLowerCase()
      : '';
  if (contentEncoding === 'gzip' && requestBody.length > 0) {
    try {
      requestBody = (await gunzipAsync(requestBody, {
        maxOutputLength: MAX_GIT_RPC_BODY_BYTES,
      })) as Buffer;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ERR_BUFFER_TOO_LARGE') {
        throw new AppError(
          413,
          'payload_too_large',
          'Decompressed Git Smart HTTP request body exceeds 50 MB limit',
        );
      }
      throw new AppError(400, 'invalid_gzip', 'Invalid gzipped Git Smart HTTP request body');
    }
  }
  return requestBody;
}

function spawnGitRpc(
  args: string[],
  requestBody: Buffer,
  env: NodeJS.ProcessEnv,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const isPosix = process.platform !== 'win32';
    const child = spawn('git', args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: isPosix,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let killEscalation: NodeJS.Timeout | null = null;

    const killGroup = (signal: NodeJS.Signals) => {
      if (isPosix && typeof child.pid === 'number') {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // fallback to direct kill
        }
      }
      try {
        child.kill(signal);
      } catch {
        // already exited
      }
    };

    const cleanupTimers = () => {
      clearTimeout(timeoutTimer);
      if (killEscalation) clearTimeout(killEscalation);
    };

    const failAndKill = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      killGroup('SIGTERM');
      killEscalation = setTimeout(() => killGroup('SIGKILL'), 2_000);
      killEscalation.unref?.();
      reject(err);
    };

    const timeoutTimer = setTimeout(() => {
      failAndKill(new AppError(504, 'git_rpc_timeout', 'Git Smart HTTP operation timed out'));
    }, GIT_RPC_TIMEOUT_MS);
    timeoutTimer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_GIT_RPC_STDOUT_BYTES) {
        failAndKill(
          new AppError(500, 'git_rpc_output_limit', 'Git Smart HTTP output exceeded 50 MB limit'),
        );
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes < 64 * 1024) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });
    child.stdin.on('error', () => {
      // Ignore EPIPE if git closes stdin early
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (code !== 0) {
        const errText = Buffer.concat(stderrChunks).toString('utf8').trim();
        reject(
          new AppError(
            500,
            'git_rpc_failed',
            errText || `git ${args[0] ?? 'rpc'} exited with code ${code}`,
          ),
        );
        return;
      }
      resolve(Buffer.concat(stdoutChunks));
    });

    child.stdin.end(requestBody);
  });
}

/**
 * Register Git Smart HTTP routes:
 * - Read-only `git clone` / `git pull` (`git-upload-pack`) hiding `refs/proposals/*` and
 *   auto-snapshotting live CRDT edits before ref advertisement
 * - Gerrit-style `git push HEAD:refs/for/proposal[/<proposalId>]` (`git-receive-pack`)
 *   converting pushed commits into isolated CoLaTeX Proposals (text edits + binary `proposed_assets`)
 *   while strictly blocking direct pushes to `refs/heads/main`, tags, or other refs (`403`).
 */
export function registerGitHttpRoutes(
  app: FastifyInstance,
  kernel: DomainKernel,
  signedTokens?: SignedTokenService,
  rateLimiter?: RateLimiter,
): void {
  // Per-project mutex serializing ephemeral `refs/for/proposal` pushes
  const pushLocks = new Map<string, Promise<void>>();
  const withProjectPushLock = async <T>(projectId: string, fn: () => Promise<T>): Promise<T> => {
    const prev = pushLocks.get(projectId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    pushLocks.set(projectId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (pushLocks.get(projectId) === chained) {
        pushLocks.delete(projectId);
      }
    }
  };

  // GET /git/:projectId(.git)/info/refs?service=git-upload-pack|git-receive-pack
  app.get<{
    Params: { projectId: string };
    Querystring: { service?: string };
  }>('/git/:projectId/info/refs', async (req, reply) => {
    if (rateLimiter && !rateLimiter.enforce(req, reply, RATE_LIMIT_RULES.GIT_HTTP)) {
      return reply;
    }
    const projectId = normalizeGitProjectId(req.params.projectId);
    const service = req.query.service?.trim() ?? '';

    if (service === 'git-receive-pack') {
      const auth = authenticateGitRequest(req, reply, kernel, projectId, 'push', signedTokens);
      if (!auth) return reply;

      await kernel.ensureLatestGitSnapshot(auth.ctx, projectId);

      const { stdout } = await execFileAsync(
        'git',
        [
          '-c',
          'receive.hideRefs=refs/proposals/',
          '-c',
          'receive.hideRefs=refs/for/',
          'receive-pack',
          '--stateless-rpc',
          '--advertise-refs',
          auth.repoPath,
        ],
        {
          encoding: 'buffer',
          maxBuffer: 16 * 1024 * 1024,
          env: buildGitProcessEnv(req),
        },
      );

      const payload = Buffer.concat([RECEIVE_PACK_HEADER, stdout]);
      return reply
        .code(200)
        .header('Content-Type', 'application/x-git-receive-pack-advertisement')
        .header('Cache-Control', 'no-cache')
        .send(payload);
    }

    const auth = authenticateGitRequest(req, reply, kernel, projectId, 'read', signedTokens);
    if (!auth) return reply;

    if (service !== 'git-upload-pack') {
      return reply
        .code(400)
        .header('Content-Type', 'text/plain; charset=utf-8')
        .send('Unsupported or missing git service.\n');
    }

    // Flush any unsnapshotted live CRDT edits to refs/heads/main before advertising refs
    await kernel.ensureLatestGitSnapshot(auth.ctx, projectId);

    const { stdout } = await execFileAsync(
      'git',
      [
        '-c',
        'uploadpack.hideRefs=refs/proposals/',
        '-c',
        'uploadpack.hideRefs=refs/for/',
        'upload-pack',
        '--stateless-rpc',
        '--advertise-refs',
        auth.repoPath,
      ],
      {
        encoding: 'buffer',
        maxBuffer: 16 * 1024 * 1024,
        env: buildGitProcessEnv(req),
      },
    );

    const payload = Buffer.concat([UPLOAD_PACK_HEADER, stdout]);
    return reply
      .code(200)
      .header('Content-Type', 'application/x-git-upload-pack-advertisement')
      .header('Cache-Control', 'no-cache')
      .send(payload);
  });

  // POST /git/:projectId(.git)/git-upload-pack
  app.post<{ Params: { projectId: string } }>(
    '/git/:projectId/git-upload-pack',
    { bodyLimit: MAX_GIT_RPC_BODY_BYTES },
    async (req, reply) => {
      if (rateLimiter && !rateLimiter.enforce(req, reply, RATE_LIMIT_RULES.GIT_HTTP)) {
        return reply;
      }
      const projectId = normalizeGitProjectId(req.params.projectId);
      const auth = authenticateGitRequest(req, reply, kernel, projectId, 'read', signedTokens);
      if (!auth) return reply;

      const requestBody = await decodeRequestBuffer(req);
      const resultBuf = await spawnGitRpc(
        [
          '-c',
          'uploadpack.hideRefs=refs/proposals/',
          '-c',
          'uploadpack.hideRefs=refs/for/',
          'upload-pack',
          '--stateless-rpc',
          auth.repoPath,
        ],
        requestBody,
        buildGitProcessEnv(req),
      );

      return reply
        .code(200)
        .header('Content-Type', 'application/x-git-upload-pack-result')
        .header('Cache-Control', 'no-cache')
        .send(resultBuf);
    },
  );

  // POST /git/:projectId(.git)/git-receive-pack -> ONLY HEAD:refs/for/proposal[/<proposalId>]
  app.post<{ Params: { projectId: string } }>(
    '/git/:projectId/git-receive-pack',
    { bodyLimit: MAX_GIT_RPC_BODY_BYTES },
    async (req, reply) => {
      if (rateLimiter && !rateLimiter.enforce(req, reply, RATE_LIMIT_RULES.GIT_HTTP)) {
        return reply;
      }
      const projectId = normalizeGitProjectId(req.params.projectId);
      const auth = authenticateGitRequest(req, reply, kernel, projectId, 'push', signedTokens);
      if (!auth) return reply;

      const requestBody = await decodeRequestBuffer(req);
      const commands = parseGitReceivePackCommands(requestBody);

      if (commands.length === 0) {
        return reply
          .code(400)
          .header('Content-Type', 'text/plain; charset=utf-8')
          .send('No ref update commands in git-receive-pack request.\n');
      }

      if (commands.length !== 1) {
        return reply
          .code(403)
          .header('Content-Type', 'text/plain; charset=utf-8')
          .send(
            'Multiple ref updates in a single push are blocked. Push a single ref to HEAD:refs/for/proposal (or HEAD:refs/for/proposal/<proposalId>).\n',
          );
      }

      const cmd = commands[0];
      if (ZERO_OID_RE.test(cmd.newOid)) {
        return reply
          .code(403)
          .header('Content-Type', 'text/plain; charset=utf-8')
          .send(
            `Deleting ref '${cmd.refName}' is blocked. Push to HEAD:refs/for/proposal (or HEAD:refs/for/proposal/<proposalId>) to submit an isolated CoLaTeX Proposal.\n`,
          );
      }

      const refMatch = PROPOSAL_REF_RE.exec(cmd.refName);
      if (!refMatch) {
        return reply
          .code(403)
          .header('Content-Type', 'text/plain; charset=utf-8')
          .send(
            `Direct push to '${cmd.refName}' is blocked. Push to HEAD:refs/for/proposal (or HEAD:refs/for/proposal/<proposalId>) to submit an isolated CoLaTeX Proposal.\n`,
          );
      }

      const targetProposalId = refMatch[1] ?? null;

      return withProjectPushLock(projectId, async () => {
        // Pre-validate open-proposal cap and target proposal visibility/ownership/editability
        // BEFORE spawning `git-receive-pack` so unauthorized or over-cap pushes never write
        // unreferenced packfiles into the bare repo.
        try {
          const { project: preProject } = kernel.middleware.authorize(auth.ctx, projectId, {
            requiredCapability: 'proposer',
            isWrite: true,
            action: targetProposalId ? 'proposal.update' : 'proposal.create',
            targetType: 'proposal',
            targetId: targetProposalId ?? projectId,
          });
          if (targetProposalId) {
            const preExistingProp = kernel.getVisibleProposal(
              auth.ctx,
              projectId,
              targetProposalId,
            );
            if (
              auth.ctx.principal.kind === 'agent' &&
              preExistingProp.author_principal_id !== auth.ctx.principal.id
            ) {
              throw new AppError(
                403,
                'not_proposal_author',
                'Agents may only update their own proposals.',
              );
            }
            if (
              preExistingProp.status === 'merged' ||
              preExistingProp.status === 'superseded'
            ) {
              throw new AppError(
                409,
                'proposal_immutable',
                `Proposal ${targetProposalId} is '${preExistingProp.status}' and cannot be updated`,
              );
            }
            if (
              preExistingProp.status === 'rejected' ||
              preExistingProp.status === 'withdrawn'
            ) {
              throw new AppError(
                409,
                'proposal_not_editable',
                `Proposal ${targetProposalId} is '${preExistingProp.status}' and cannot be reopened or edited`,
              );
            }
          } else {
            kernel.middleware.assertOpenProposalCap(auth.ctx, preProject);
          }
        } catch (err) {
          if (isAppError(err)) {
            return reply
              .code(err.statusCode)
              .header('Content-Type', 'text/plain; charset=utf-8')
              .send(`${err.message}\n`);
          }
          throw err;
        }

        // Ensure ephemeral ref doesn't collide before receiving objects
        await execFileAsync('git', ['--git-dir', auth.repoPath, 'update-ref', '-d', cmd.refName]).catch(
          () => {},
        );

        const receivePackStdout = await spawnGitRpc(
          [
            '-c',
            'core.hooksPath=/dev/null',
            '-c',
            'receive.maxInputSize=25m',
            '-c',
            'receive.denyDeletes=true',
            '-c',
            'receive.denyNonFastForwards=false',
            'receive-pack',
            '--stateless-rpc',
            auth.repoPath,
          ],
          requestBody,
          buildGitProcessEnv(req),
        );

        try {
          const { stdout: subjectRaw } = await execFileAsync('git', [
            '--git-dir',
            auth.repoPath,
            'log',
            '-1',
            '--format=%s',
            cmd.newOid,
          ]);
          const { stdout: bodyRaw } = await execFileAsync('git', [
            '--git-dir',
            auth.repoPath,
            'log',
            '-1',
            '--format=%b',
            cmd.newOid,
          ]);

          const title = subjectRaw.trim().slice(0, 200) || 'Git proposal push';
          const rationale = bodyRaw.trim() || title;

          let baseOid: string;
          try {
            const { stdout: mb } = await execFileAsync('git', [
              '--git-dir',
              auth.repoPath,
              'merge-base',
              'refs/heads/main',
              cmd.newOid,
            ]);
            baseOid = mb.trim();
          } catch {
            const { stdout: mainHead } = await execFileAsync('git', [
              '--git-dir',
              auth.repoPath,
              'rev-parse',
              'refs/heads/main',
            ]);
            baseOid = mainHead.trim();
          }

          // Resolve baseOid to a recorded SQLite revision (walking first-parent history if needed)
          let resolvedBaseRev = kernel.sqlite.getRevisionByOid(projectId, baseOid);
          if (!resolvedBaseRev) {
            const firstParents = await kernel.git.listFirstParentAncestors(projectId, baseOid, 64);
            for (const ancOid of firstParents) {
              const found = kernel.sqlite.getRevisionByOid(projectId, ancOid);
              if (found) {
                resolvedBaseRev = found;
                baseOid = found.git_commit_oid;
                break;
              }
            }
          }
          if (!resolvedBaseRev) {
            throw new AppError(
              409,
              'base_revision_not_found',
              'Pushed branch merge-base is not a recorded canonical revision. Run `git fetch origin main` and rebase onto `origin/main` before pushing.',
            );
          }

          const { stdout: diffBuf } = await execFileAsync(
            'git',
            [
              '--git-dir',
              auth.repoPath,
              'diff-tree',
              '-r',
              '--raw',
              '--no-renames',
              '-z',
              baseOid,
              cmd.newOid,
            ],
            { encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 },
          );

          const tokens = diffBuf
            .toString('utf8')
            .split('\0')
            .filter((t) => t.length > 0);

          const diffItems: Array<{ status: string; cleanPath: string }> = [];
          for (let i = 0; i + 1 < tokens.length; i += 2) {
            const meta = tokens[i];
            const rawPath = tokens[i + 1];
            // Format: `:<oldMode> <newMode> <oldOid> <newOid> <status>`
            const metaMatch = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/i.exec(meta);
            if (!metaMatch) continue;
            const newMode = metaMatch[2];
            const status = metaMatch[3].toUpperCase();

            // Skip non-regular git modes (e.g. `120000` symlinks, `160000` submodules/gitlinks)
            if (status !== 'D' && newMode !== '100644' && newMode !== '100755') {
              continue;
            }

            const cleanPath = validateSafePushedPath(rawPath);
            diffItems.push({ status, cleanPath });
          }

          if (diffItems.length === 0) {
            throw new AppError(
              400,
              'empty_proposal_push',
              'No file changes found compared to canonical main',
            );
          }
          if (diffItems.length > MAX_GIT_PUSH_FILES) {
            throw new AppError(
              413,
              'git_push_too_many_files',
              `Push touches ${diffItems.length} files, exceeding maximum ${MAX_GIT_PUSH_FILES}`,
            );
          }

          // Pre-validate path scope, open proposal cap, and target proposal ownership BEFORE uploading any blobs!
          const { project } = kernel.middleware.authorize(auth.ctx, projectId, {
            requiredCapability: 'proposer',
            isWrite: true,
            paths: diffItems.map((d) => d.cleanPath),
            action: targetProposalId ? 'proposal.update' : 'proposal.create',
            targetType: 'proposal',
            targetId: targetProposalId ?? projectId,
          });
          if (targetProposalId) {
            const existingProp = kernel.getVisibleProposal(auth.ctx, projectId, targetProposalId);
            if (
              auth.ctx.principal.kind === 'agent' &&
              existingProp.author_principal_id !== auth.ctx.principal.id
            ) {
              throw new AppError(
                403,
                'not_proposal_author',
                'Agents may only update their own proposals.',
              );
            }
            if (existingProp.status === 'merged' || existingProp.status === 'superseded') {
              throw new AppError(
                409,
                'proposal_immutable',
                `Proposal ${targetProposalId} is '${existingProp.status}' and cannot be updated`,
              );
            }
            if (existingProp.status === 'rejected' || existingProp.status === 'withdrawn') {
              throw new AppError(
                409,
                'proposal_not_editable',
                `Proposal ${targetProposalId} is '${existingProp.status}' and cannot be reopened or edited`,
              );
            }
            const isForward = await kernel.git.isAncestor(
              projectId,
              existingProp.base_commit_oid,
              resolvedBaseRev.git_commit_oid,
            );
            if (!isForward) {
              throw new AppError(
                409,
                'invalid_base_rewind',
                `Cannot push stale base (${resolvedBaseRev.id}) older than proposal ${targetProposalId}'s current base (${existingProp.base_revision_id}). Run 'git fetch origin main' and rebase before pushing.`,
              );
            }
          } else {
            kernel.middleware.assertOpenProposalCap(auth.ctx, project);
          }

          const edits: ProposalFileEditInput[] = [];
          const proposedAssets: ProposalAsset[] = [];
          let cumulativeUnpackedBytes = 0;

          for (const { status, cleanPath } of diffItems) {
            if (status === 'D') {
              const existing = kernel.sqlite.getActiveDocumentFileByPath(projectId, cleanPath);
              if (existing && existing.kind === 'binary' && existing.blob_sha256) {
                proposedAssets.push({
                  path: cleanPath,
                  blob_sha256: existing.blob_sha256,
                  mime_type: existing.mime_type,
                  size_bytes: 0,
                  action: 'delete',
                });
              } else {
                edits.push({ path: cleanPath, new_content: '' });
              }
            } else {
              const { stdout: blobBuf } = await execFileAsync(
                'git',
                ['--git-dir', auth.repoPath, 'cat-file', 'blob', `${cmd.newOid}:${cleanPath}`],
                { encoding: 'buffer', maxBuffer: 30 * 1024 * 1024 },
              );
              cumulativeUnpackedBytes += blobBuf.length;
              if (cumulativeUnpackedBytes > MAX_GIT_PUSH_CUMULATIVE_BYTES) {
                throw new AppError(
                  413,
                  'git_push_too_large',
                  'Cumulative unpacked files in git push exceed 50 MB limit',
                );
              }
              const { kind, mimeType } = classifyImportedFile(cleanPath, blobBuf);
              if (kind === 'text') {
                edits.push({
                  path: cleanPath,
                  new_content: blobBuf.toString('utf8').replace(/\r\n/g, '\n'),
                });
              } else {
                const uploaded = await kernel.uploadBlob(auth.ctx, projectId, blobBuf, mimeType);
                proposedAssets.push({
                  path: cleanPath,
                  blob_sha256: uploaded.sha256,
                  mime_type: uploaded.mime_type,
                  size_bytes: uploaded.size_bytes,
                  action: 'upsert',
                });
              }
            }
          }

          if (edits.length === 0 && proposedAssets.length === 0) {
            throw new AppError(
              400,
              'empty_proposal_push',
              'No file changes found compared to canonical main',
            );
          }

          const proposal = targetProposalId
            ? await kernel.updateProposal(
                auth.ctx,
                projectId,
                targetProposalId,
                {
                  title,
                  rationale_append: rationale,
                  base_revision_id: resolvedBaseRev.id,
                  conflict_policy: 'stage_with_conflicts',
                  edits,
                  assets: proposedAssets,
                },
                { replaceSnapshot: true },
              )
            : await kernel.createProposal(auth.ctx, projectId, {
                title,
                rationale,
                description_md: '',
                base_revision_id: resolvedBaseRev.id,
                conflict_policy: 'stage_with_conflicts',
                supersedes_proposal_ids: [],
                edits,
                assets: proposedAssets.length > 0 ? proposedAssets : undefined,
              });

          return reply
            .code(200)
            .header('Content-Type', 'application/x-git-receive-pack-result')
            .header('Cache-Control', 'no-cache')
            .header('X-Colatex-Proposal-Id', proposal.id)
            .header('X-Colatex-Mergeability', proposal.mergeability)
            .send(receivePackStdout);
        } catch (err) {
          if (isAppError(err)) {
            return reply
              .code(err.statusCode)
              .header('Content-Type', 'text/plain; charset=utf-8')
              .send(`${err.message}\n`);
          }
          throw err;
        } finally {
          await execFileAsync('git', ['--git-dir', auth.repoPath, 'update-ref', '-d', cmd.refName]).catch(
            () => {},
          );
        }
      });
    },
  );
}
