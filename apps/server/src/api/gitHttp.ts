import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { AppError, isAppError } from '../errors.js';
import type { DomainKernel } from '../kernel/domainKernel.js';
import type { AuthContext } from '../middleware/auth.js';

const execFileAsync = promisify(execFile);

const DIRECT_PUSH_DISABLED_MESSAGE =
  'Direct git push is disabled on CoLaTeX. Submit edits as isolated Proposals via MCP (create_proposal) or colatex propose.\n';

const UPLOAD_PACK_HEADER = Buffer.from('001e# service=git-upload-pack\n0000', 'ascii');

function normalizeGitProjectId(rawProjectId: string): string {
  return rawProjectId.replace(/\.git$/i, '').trim();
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
): { ctx: AuthContext; repoPath: string } | null {
  const rawToken = extractGitAuthToken(req, kernel);
  if (!rawToken) {
    sendGitAuthChallenge(reply, 'Authentication required');
    return null;
  }

  let ctx: AuthContext;
  try {
    ctx = kernel.auth.authenticateToken(rawToken, 'rest_api');
  } catch (err) {
    if (isAppError(err) && err.statusCode === 401) {
      sendGitAuthChallenge(reply, err.message);
      return null;
    }
    throw err;
  }

  const { project } = kernel.middleware.authorize(ctx, projectId, {
    requiredCapability: 'observer',
    action: 'git.http_read',
    targetType: 'project',
    targetId: projectId,
  });

  if (!project.git_repo_path || !existsSync(project.git_repo_path)) {
    throw new AppError(404, 'git_repo_not_found', `Git repository for project ${projectId} not found`);
  }

  return { ctx, repoPath: project.git_repo_path };
}

function buildGitProcessEnv(req: FastifyRequest): NodeJS.ProcessEnv {
  const gitProtocol = req.headers['git-protocol'];
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (typeof gitProtocol === 'string' && gitProtocol.trim()) {
    env.GIT_PROTOCOL = gitProtocol.trim();
  }
  return env;
}

/**
 * Register read-only Git Smart HTTP routes (`/git/:projectId[.git]/info/refs`,
 * `/git/:projectId[.git]/git-upload-pack`, and `/git/:projectId[.git]/git-receive-pack`).
 * Supports `git clone` and `git pull` with Basic Auth (`colatex:<token>`), Bearer, or session cookie,
 * auto-snapshots live CRDT edits before ref advertisement, hides `refs/proposals/*`, and blocks direct pushes.
 */
export function registerGitHttpRoutes(app: FastifyInstance, kernel: DomainKernel): void {
  // GET /git/:projectId(.git)/info/refs?service=git-upload-pack
  app.get<{
    Params: { projectId: string };
    Querystring: { service?: string };
  }>('/git/:projectId/info/refs', async (req, reply) => {
    const projectId = normalizeGitProjectId(req.params.projectId);
    const service = req.query.service?.trim() ?? '';

    const auth = authenticateGitRequest(req, reply, kernel, projectId);
    if (!auth) return reply;

    if (service === 'git-receive-pack') {
      return reply
        .code(403)
        .header('Content-Type', 'text/plain; charset=utf-8')
        .send(DIRECT_PUSH_DISABLED_MESSAGE);
    }

    if (service !== 'git-upload-pack') {
      return reply
        .code(400)
        .header('Content-Type', 'text/plain; charset=utf-8')
        .send('Unsupported or missing git service; only git-upload-pack is enabled.\n');
    }

    // Flush any unsnapshotted live CRDT edits to refs/heads/main before advertising refs
    await kernel.ensureLatestGitSnapshot(auth.ctx, projectId);

    const { stdout } = await execFileAsync(
      'git',
      [
        '-c',
        'uploadpack.hideRefs=refs/proposals/',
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
    async (req, reply) => {
      const projectId = normalizeGitProjectId(req.params.projectId);
      const auth = authenticateGitRequest(req, reply, kernel, projectId);
      if (!auth) return reply;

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
          requestBody = zlib.gunzipSync(requestBody);
        } catch {
          return reply
            .code(400)
            .header('Content-Type', 'text/plain; charset=utf-8')
            .send('Invalid gzipped git-upload-pack request body.\n');
        }
      }

      const resultBuf = await new Promise<Buffer>((resolve, reject) => {
        const child = spawn(
          'git',
          [
            '-c',
            'uploadpack.hideRefs=refs/proposals/',
            'upload-pack',
            '--stateless-rpc',
            auth.repoPath,
          ],
          {
            env: buildGitProcessEnv(req),
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];

        child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
        child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
        child.stdin.on('error', () => {
          // Ignore EPIPE if git closes stdin early
        });
        child.on('error', (err) => reject(err));
        child.on('close', (code) => {
          if (code !== 0) {
            const errText = Buffer.concat(stderrChunks).toString('utf8').trim();
            reject(
              new AppError(
                500,
                'git_upload_pack_failed',
                errText || `git upload-pack exited with code ${code}`,
              ),
            );
            return;
          }
          resolve(Buffer.concat(stdoutChunks));
        });

        child.stdin.end(requestBody);
      });

      return reply
        .code(200)
        .header('Content-Type', 'application/x-git-upload-pack-result')
        .header('Cache-Control', 'no-cache')
        .send(resultBuf);
    },
  );

  // POST /git/:projectId(.git)/git-receive-pack -> always disabled (403)
  app.post<{ Params: { projectId: string } }>(
    '/git/:projectId/git-receive-pack',
    async (req, reply) => {
      const projectId = normalizeGitProjectId(req.params.projectId);
      const auth = authenticateGitRequest(req, reply, kernel, projectId);
      if (!auth) return reply;

      return reply
        .code(403)
        .header('Content-Type', 'text/plain; charset=utf-8')
        .send(DIRECT_PUSH_DISABLED_MESSAGE);
    },
  );
}
