import { existsSync } from 'node:fs';
import path from 'node:path';
import fastifyCompress from '@fastify/compress';
import fastifyCookie from '@fastify/cookie';
import fastifyCors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { DEFAULT_SERVER_PORT, YJS_WS_PATH } from '@colatex/shared';
import { LocalBlobStore } from './adapters/blobs.js';
import { RealtimeEventBus } from './adapters/eventBus.js';
import { BareGitStore } from './adapters/git.js';
import { SqliteStore } from './adapters/sqlite.js';
import { registerGitHttpRoutes } from './api/gitHttp.js';
import { registerApiRoutes, type PrincipalStreamHandle } from './api/routes.js';
import {
  ServerCompiler,
  type ServerCompileMode,
  type ServerCompileRunner,
} from './compiler/serverCompiler.js';
import { CrdtManager } from './crdt/hocuspocus.js';
import { isAppError } from './errors.js';
import { DomainKernel } from './kernel/domainKernel.js';
import { registerMcpGateway } from './mcp/gateway.js';
import { AuthService } from './middleware/auth.js';
import { MiddlewarePipeline } from './middleware/guardrails.js';
import { RateLimiter } from './middleware/rateLimit.js';
import { SignedTokenService } from './middleware/signedTokens.js';
import { MergeEngine } from './vcs/merge.js';

const DEFAULT_BODY_LIMIT_BYTES = 1 * 1024 * 1024; // 1 MB global default
const MAX_WS_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MB max WebSocket frame payload

function isLoopbackHostString(rawHost: string | undefined): boolean {
  if (!rawHost) return false;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) return false;
  // Handle IPv6 `[::1]` or `[::1]:port`
  if (trimmed.startsWith('[')) {
    return trimmed === '[::1]' || trimmed.startsWith('[::1]:');
  }
  const colonIdx = trimmed.indexOf(':');
  const hostname = colonIdx === -1 ? trimmed : trimmed.slice(0, colonIdx);
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
}

function extractSafeOriginHost(rawOrigin: string | undefined): string | null {
  if (!rawOrigin || !rawOrigin.trim()) return null;
  try {
    const parsed = new URL(rawOrigin.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return /^[a-zA-Z0-9.:\[\]-]+$/.test(parsed.host) ? parsed.host : null;
  } catch {
    return null;
  }
}

export function buildContentSecurityPolicy(
  reqHost: string | undefined,
  publicOrigin?: string,
): string {
  const safeHost =
    reqHost && /^[a-zA-Z0-9.:\[\]-]+$/.test(reqHost.trim()) ? reqHost.trim() : null;
  const publicHost = extractSafeOriginHost(publicOrigin);
  const wsHosts = Array.from(new Set([safeHost, publicHost].filter((h): h is string => Boolean(h))));
  const connectSources = [
    "'self'",
    'http://127.0.0.1:*',
    'https://127.0.0.1:*',
    'http://localhost:*',
    'https://localhost:*',
    'http://[::1]:*',
    'https://[::1]:*',
    'ws://127.0.0.1:*',
    'wss://127.0.0.1:*',
    'ws://localhost:*',
    'wss://localhost:*',
    'ws://[::1]:*',
    'wss://[::1]:*',
    ...wsHosts.flatMap((h) => [`ws://${h}`, `wss://${h}`]),
  ];
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self' blob:",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    `connect-src ${connectSources.join(' ')}`,
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; ');
}

export type OriginValidator = (
  origin: string | undefined,
  reqHost: string | undefined,
  reqProto?: string,
) => boolean;

export function buildAllowedOriginSet(opts?: {
  allowedOrigins?: string[];
  publicOrigin?: string;
}): Set<string> {
  const set = new Set<string>();
  const rawList = [...(opts?.allowedOrigins ?? []), ...(opts?.publicOrigin ? [opts.publicOrigin] : [])];
  for (const raw of rawList) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        set.add(parsed.origin.toLowerCase());
      }
    } catch {
      // ignore invalid origin entries
    }
  }
  return set;
}

export function isAllowedRequestOrigin(
  origin: string | undefined,
  reqHost: string | undefined,
  allowedOrigins: ReadonlySet<string>,
  reqProto?: string,
  opts?: { allowImplicitLoopback?: boolean },
): boolean {
  if (!origin) return true;
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  if (allowedOrigins.has(parsed.origin.toLowerCase())) {
    return true;
  }
  if (reqHost && parsed.host.toLowerCase() === reqHost.trim().toLowerCase()) {
    // Enforce scheme match when served over HTTPS (prevents http:// downgrade origin match)
    if (reqProto?.toLowerCase() === 'https' && parsed.protocol !== 'https:') {
      return false;
    }
    return true;
  }
  // Only implicitly allow loopback dev origins when no non-loopback publicOrigin is configured
  // AND the server request host itself is loopback.
  const allowImplicitLoopback = opts?.allowImplicitLoopback !== false;
  if (!allowImplicitLoopback) {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  const originIsLoopback =
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '::1' ||
    hostname === '[::1]';
  if (originIsLoopback && isLoopbackHostString(reqHost)) {
    return true;
  }
  return false;
}

export interface ServerConfig {
  port?: number;
  host?: string;
  dataDir: string;
  staticWebDir?: string;
  diagnosticStormDelayMs?: number;
  autoSnapshotIdleMs?: number;
  serverCompile?: ServerCompileMode;
  texBinDir?: string;
  maxConcurrentCompiles?: number;
  maxConcurrentCompilesPerProject?: number;
  compileTimeoutMs?: number;
  compileCacheDir?: string;
  compileRunner?: ServerCompileRunner;
  allowUnsandboxedTectonic?: boolean;
  signingSecret?: string;
  pdfSigningSecret?: string;
  allowedOrigins?: string[];
  publicOrigin?: string;
  accessSecret?: string;
  inviteOnly?: boolean;
  trustProxy?: boolean | string | string[];
  rateLimitEnabled?: boolean;
  maxYjsDocStateBytes?: number;
  maxYjsGlobalConnections?: number;
  maxYjsPerPrincipalConnections?: number;
  logger?: boolean;
}

export interface ColatexServerInstance {
  app: FastifyInstance;
  sqlite: SqliteStore;
  blobs: LocalBlobStore;
  git: BareGitStore;
  eventBus: RealtimeEventBus;
  auth: AuthService;
  middleware: MiddlewarePipeline;
  signedTokens: SignedTokenService;
  crdt: CrdtManager;
  mergeEngine: MergeEngine;
  kernel: DomainKernel;
  serverCompiler: ServerCompiler;
  start: () => Promise<{ url: string; port: number; host: string }>;
  stop: () => Promise<void>;
}

/**
 * Create a self-contained single-process CoLaTeX Hub Server instance.
 * Hosts REST API (`/api/v1`), SSE/WS Event Bus, Hocuspocus CRDT (`/ws/yjs`),
 * Streamable HTTP MCP Gateway (`/mcp`), and optional static SPA serving.
 */
export async function createServer(config: ServerConfig): Promise<ColatexServerInstance> {
  const port = config.port ?? DEFAULT_SERVER_PORT;
  const host = config.host ?? '127.0.0.1';
  const dataDir = path.resolve(config.dataDir);
  const allowedOriginSet = buildAllowedOriginSet({
    allowedOrigins: config.allowedOrigins,
    publicOrigin: config.publicOrigin,
  });
  const publicOriginHost = extractSafeOriginHost(config.publicOrigin);
  const allowImplicitLoopback =
    !publicOriginHost || isLoopbackHostString(publicOriginHost);
  const isOriginAllowed: OriginValidator = (origin, reqHost, reqProto) =>
    isAllowedRequestOrigin(origin, reqHost, allowedOriginSet, reqProto, {
      allowImplicitLoopback,
    });

  const sqlite = new SqliteStore(dataDir);
  const blobs = new LocalBlobStore(dataDir);
  const git = new BareGitStore(dataDir);
  const eventBus = new RealtimeEventBus(sqlite);
  const auth = new AuthService(sqlite, {
    accessSecret: config.accessSecret,
    inviteOnly: config.inviteOnly,
  });
  const middleware = new MiddlewarePipeline(sqlite);
  const rateLimiter = new RateLimiter({ enabled: config.rateLimitEnabled !== false });
  const signedTokens = new SignedTokenService(config.signingSecret ?? config.pdfSigningSecret);
  let mergeEngineRef: MergeEngine | null = null;
  let isClosing = false;
  const autoSnapshotReevalTimers = new Map<string, NodeJS.Timeout>();
  const principalStreamCleanups = new Map<string, Set<PrincipalStreamHandle>>();
  const scheduleOpenProposalReevaluation = (projectId: string, actorPrincipalId: string) => {
    if (isClosing) return;
    const existing = autoSnapshotReevalTimers.get(projectId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      autoSnapshotReevalTimers.delete(projectId);
      if (isClosing || !mergeEngineRef) return;
      void mergeEngineRef
        .reEvaluateOpenProposalsForProject(projectId, actorPrincipalId)
        .catch(() => undefined);
    }, 50);
    timer.unref?.();
    autoSnapshotReevalTimers.set(projectId, timer);
  };

  const crdt = new CrdtManager({
    sqlite,
    git,
    blobs,
    auth,
    middleware,
    autoSnapshotIdleMs: config.autoSnapshotIdleMs,
    maxDocStateBytes: config.maxYjsDocStateBytes,
    maxGlobalConnections: config.maxYjsGlobalConnections,
    maxPerPrincipalConnections: config.maxYjsPerPrincipalConnections,
    onAutoSnapshot: (projectId, revision) => {
      eventBus.publish({
        projectId,
        type: 'revision.created',
        actorPrincipalId: revision.created_by_principal_id,
        payload: {
          revision_id: revision.id,
          git_commit_oid: revision.git_commit_oid,
          kind: revision.kind,
          label: revision.label,
          summary: revision.summary,
        },
      });
      scheduleOpenProposalReevaluation(projectId, revision.created_by_principal_id);
    },
  });
  const mergeEngine = new MergeEngine({ sqlite, git, crdt, eventBus, middleware });
  mergeEngineRef = mergeEngine;
  const kernel = new DomainKernel({
    sqlite,
    blobs,
    git,
    crdt,
    eventBus,
    auth,
    middleware,
    mergeEngine,
    diagnosticStormDelayMs: config.diagnosticStormDelayMs,
  });
  const serverCompiler = new ServerCompiler(kernel, {
    dataDir,
    mode: config.serverCompile,
    texBinDir: config.texBinDir,
    maxConcurrentCompiles: config.maxConcurrentCompiles,
    maxConcurrentCompilesPerProject: config.maxConcurrentCompilesPerProject,
    compileTimeoutMs: config.compileTimeoutMs,
    compileCacheDir: config.compileCacheDir,
    compileRunner: config.compileRunner,
    allowUnsandboxedTectonic: config.allowUnsandboxedTectonic,
    pdfSigningSecret: config.pdfSigningSecret,
    signedTokens,
  });
  await serverCompiler.init();
  kernel.setProposalCleanupHandler((projectId, proposalId) =>
    serverCompiler.cleanupProposalWorkdir(projectId, proposalId),
  );
  kernel.setPrincipalRevokedHandler((principalId, projectId) => {
    if (projectId) {
      crdt.disconnectProjectPrincipal(projectId, principalId);
      const handles = principalStreamCleanups.get(principalId);
      if (handles) {
        for (const h of Array.from(handles)) {
          if (h.projectId === projectId) {
            handles.delete(h);
            try {
              h.close();
            } catch {
              // ignore close errors
            }
          }
        }
        if (handles.size === 0) {
          principalStreamCleanups.delete(principalId);
        }
      }
      return;
    }
    crdt.disconnectPrincipal(principalId);
    const handles = principalStreamCleanups.get(principalId);
    if (handles) {
      principalStreamCleanups.delete(principalId);
      for (const h of Array.from(handles)) {
        try {
          h.close();
        } catch {
          // ignore close errors
        }
      }
    }
  });

  const app = Fastify({
    logger: config.logger ?? false,
    bodyLimit: DEFAULT_BODY_LIMIT_BYTES,
    trustProxy: config.trustProxy ?? false,
    keepAliveTimeout: 5000,
  });
  const activeSseCleanups = new Set<() => void>();

  await app.register(fastifyCors, {
    delegator: (req, cb) => {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      if (isOriginAllowed(origin, req.host, req.protocol)) {
        cb(null, {
          origin: true,
          credentials: true,
          methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        });
      } else {
        cb(null, {
          origin: false,
          credentials: false,
        });
      }
    },
  });
  await app.register(fastifyCookie);
  // Register onRoute BEFORE @fastify/compress so @fastify/compress's own onRoute hook sees
  // `routeOptions.compress = false` on SSE streams and secret-bearing routes (BREACH defense).
  app.addHook('onRoute', (routeOptions) => {
    const url = (routeOptions.url ?? '').toLowerCase();
    const methods = Array.isArray(routeOptions.method)
      ? routeOptions.method.map((m) => m.toUpperCase())
      : [String(routeOptions.method ?? '').toUpperCase()];
    const isAuthOrSecretRoute =
      url.startsWith('/api/v1/auth/') ||
      url === '/api/v1/projects' ||
      url === '/api/v1/projects/import-zip' ||
      url === '/api/v1/projects/join' ||
      url.endsWith('/manifest') ||
      url.endsWith('/members') ||
      url.endsWith('/policy') ||
      url.includes('/events/sse') ||
      url.includes('/invite') ||
      url.includes('/token') ||
      url.includes('/export.zip') ||
      url.includes('/output.pdf') ||
      url.includes('/git/') ||
      (url.endsWith('/agents') && methods.includes('POST'));
    if (isAuthOrSecretRoute) {
      routeOptions.compress = false;
    }
  });
  await app.register(fastifyCompress, {
    global: true,
    globalDecompression: false,
    threshold: 1024,
    respectNoTransform: true,
    encodings: ['br', 'gzip', 'deflate'],
    customTypes: (contentType: string) => {
      const lower = contentType.toLowerCase();
      if (
        lower.includes('text/event-stream') ||
        lower.startsWith('application/pdf') ||
        lower.startsWith('image/') ||
        lower.startsWith('application/zip') ||
        lower.startsWith('application/x-zip') ||
        lower.startsWith('application/x-git-') ||
        lower.startsWith('application/octet-stream')
      ) {
        return false;
      }
      return /^(?:text\/|application\/(?:json|javascript|xml|x-javascript)|.*\+json|.*\+xml)/i.test(
        lower,
      );
    },
  });
  await app.register(fastifyWebsocket, {
    options: {
      maxPayload: MAX_WS_PAYLOAD_BYTES,
    },
  });

  // Cookie-authenticated CSRF protection on state-mutating requests (no Authorization: Bearer header)
  // Fail-closed: require verified same-origin or allowed Origin/Referer on cookie-authenticated mutations.
  app.addHook('preHandler', async (req, reply) => {
    const method = req.method.toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      return;
    }
    const authHeader =
      typeof req.headers.authorization === 'string' ? req.headers.authorization.trim() : '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      return;
    }
    const hasSessionCookie =
      Boolean(req.cookies?.colatex_session) ||
      (typeof req.headers.cookie === 'string' && req.headers.cookie.includes('colatex_session='));
    if (!hasSessionCookie) {
      return;
    }
    const secFetchSite =
      typeof req.headers['sec-fetch-site'] === 'string'
        ? req.headers['sec-fetch-site'].trim().toLowerCase()
        : '';
    const origin =
      typeof req.headers.origin === 'string' && req.headers.origin.trim()
        ? req.headers.origin.trim()
        : undefined;

    if (secFetchSite === 'cross-site') {
      return reply.code(403).send({
        error: {
          code: 'csrf_origin_rejected',
          message: 'Cross-site cookie-authenticated mutation rejected',
        },
      });
    }

    if (secFetchSite === 'same-site') {
      if (!origin || !isOriginAllowed(origin, req.host, req.protocol)) {
        return reply.code(403).send({
          error: {
            code: 'csrf_origin_rejected',
            message: 'Same-site cookie-authenticated mutation requires an allowed Origin header',
          },
        });
      }
      return;
    }

    if (secFetchSite === 'same-origin') {
      if (origin && !isOriginAllowed(origin, req.host, req.protocol)) {
        return reply.code(403).send({
          error: {
            code: 'csrf_origin_rejected',
            message: 'Cross-origin cookie-authenticated mutation rejected',
          },
        });
      }
      return;
    }

    // Sec-Fetch-Site is absent, 'none', or unrecognized -> fail closed unless Origin (or Referer origin) is present & allowed
    let candidateOrigin = origin;
    if (!candidateOrigin && typeof req.headers.referer === 'string' && req.headers.referer.trim()) {
      try {
        const parsedReferer = new URL(req.headers.referer.trim());
        if (parsedReferer.protocol === 'http:' || parsedReferer.protocol === 'https:') {
          candidateOrigin = parsedReferer.origin;
        }
      } catch {
        candidateOrigin = undefined;
      }
    }
    if (!candidateOrigin || !isOriginAllowed(candidateOrigin, req.host, req.protocol)) {
      return reply.code(403).send({
        error: {
          code: 'csrf_origin_rejected',
          message: 'Cookie-authenticated mutation requires verified same-origin headers',
        },
      });
    }
  });

  // Defense-in-depth security headers on every HTTP response
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Content-Security-Policy', buildContentSecurityPolicy(req.host, config.publicOrigin));
    if (req.protocol === 'https') {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    return payload;
  });

  // Raw binary body parser for figure/PDF/ZIP/Git Smart HTTP uploads
  const binaryMimeTypes = [
    'application/octet-stream',
    'application/pdf',
    'application/zip',
    'application/x-zip-compressed',
    'application/x-git-upload-pack-request',
    'application/x-git-receive-pack-request',
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
    'image/svg+xml',
    'application/postscript',
  ];
  app.addContentTypeParser(binaryMimeTypes, { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });

  // Unified AppError handler -> canonical ApiError JSON envelope (never leak raw 500 internals)
  app.setErrorHandler((err, _req, reply) => {
    if (isAppError(err)) {
      return reply.code(err.statusCode).send(err.toApiError());
    }
    const statusCode =
      typeof (err as { statusCode?: number }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
    const message =
      statusCode >= 500
        ? 'Internal Server Error'
        : err instanceof Error
          ? err.message
          : 'Bad Request';
    return reply.code(statusCode).send({
      error: {
        code: statusCode >= 500 ? 'internal_error' : 'request_error',
        message,
      },
    });
  });

  // Flush any pending dirty CRDT snapshots before Fastify closes
  app.addHook('onClose', async () => {
    isClosing = true;
    for (const timer of autoSnapshotReevalTimers.values()) {
      clearTimeout(timer);
    }
    autoSnapshotReevalTimers.clear();
    await crdt.flushAllDirtySnapshots();
    // Clear again after flushAllDirtySnapshots in case an in-flight snapshot raced with shutdown
    for (const timer of autoSnapshotReevalTimers.values()) {
      clearTimeout(timer);
    }
    autoSnapshotReevalTimers.clear();
  });

  // Attach Hocuspocus CRDT WebSocket Gateway at `/ws/yjs` with strict Origin validation & connection cap
  app.get(
    YJS_WS_PATH,
    {
      websocket: true,
      preValidation: async (req, reply) => {
        const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
        if (origin && !isOriginAllowed(origin, req.host, req.protocol)) {
          return reply.code(403).send({
            error: { code: 'origin_not_allowed', message: 'WebSocket origin not allowed' },
          });
        }
        if (!crdt.hasGlobalConnectionCapacity()) {
          return reply.code(429).send({
            error: { code: 'too_many_connections', message: 'Too many concurrent Yjs connections' },
          });
        }
      },
    },
    (socket, req) => {
      const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
      if (origin && !isOriginAllowed(origin, req.host, req.protocol)) {
        socket.close(4003, 'Origin not allowed');
        return;
      }
      crdt.handleWebSocketConnection(socket, req.raw);
    },
  );

  // Register REST + SSE + WS routes under `/api/v1` and `/health`
  registerApiRoutes(app, kernel, serverCompiler, signedTokens, activeSseCleanups, {
    rateLimiter,
    isOriginAllowed,
    publicOrigin: config.publicOrigin,
    principalStreamCleanups,
    onSessionRevoked: (tokenId: string) => {
      crdt.disconnectSessionToken(tokenId, 'Session logged out');
      for (const [principalId, handles] of Array.from(principalStreamCleanups.entries())) {
        for (const h of Array.from(handles)) {
          if (h.tokenId === tokenId) {
            handles.delete(h);
            try {
              h.close();
            } catch {
              // ignore close errors
            }
          }
        }
        if (handles.size === 0) {
          principalStreamCleanups.delete(principalId);
        }
      }
    },
  });

  // Register Read-Only & Proposal-Push Git Smart HTTP routes under `/git/:projectId(.git)/*`
  registerGitHttpRoutes(app, kernel, signedTokens, rateLimiter);

  // Register Streamable HTTP MCP Gateway at `/mcp`
  registerMcpGateway(app, kernel, serverCompiler, signedTokens, {
    rateLimiter,
    publicOrigin: config.publicOrigin,
  });

  // Optional static Web SPA hosting
  if (config.staticWebDir && existsSync(config.staticWebDir)) {
    const resolvedStaticDir = path.resolve(config.staticWebDir);
    const NO_CACHE_HEADER = 'no-cache, no-store, must-revalidate';
    const STATIC_ASSET_EXT_RE =
      /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|wasm)$/i;
    await app.register(fastifyStatic, {
      root: resolvedStaticDir,
      prefix: '/',
      wildcard: true,
      dotfiles: 'ignore',
      cacheControl: false,
      setHeaders: (reply, filePath) => {
        const relPath = path.relative(resolvedStaticDir, filePath).split(path.sep).join('/');
        if (relPath === 'index.html' || relPath.endsWith('.html')) {
          reply.header('Cache-Control', NO_CACHE_HEADER);
        } else if (relPath.startsWith('assets/')) {
          reply.header('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          reply.header('Cache-Control', 'no-cache');
        }
      },
    });
    app.setNotFoundHandler((req, reply) => {
      const pathname = (req.url.split('?')[0] ?? req.url).trim();
      const isGetOrHead = req.method === 'GET' || req.method === 'HEAD';
      const hasDotSegment = pathname
        .split('/')
        .some((seg) => seg.startsWith('.') || seg.toLowerCase().startsWith('%2e'));
      if (
        !isGetOrHead ||
        hasDotSegment ||
        pathname.startsWith('/api/') ||
        pathname.startsWith('/mcp') ||
        pathname.startsWith('/ws/') ||
        pathname.startsWith('/git/') ||
        pathname.startsWith('/assets/') ||
        STATIC_ASSET_EXT_RE.test(pathname)
      ) {
        return reply.code(404).send({
          error: { code: 'not_found', message: `Route ${req.method} ${req.url} not found` },
        });
      }
      reply.header('Cache-Control', NO_CACHE_HEADER);
      return reply.sendFile('index.html');
    });
  }

  let closed = false;

  const start = async () => {
    const address = await app.listen({ port, host });
    const addrInfo = app.server.address();
    const resolvedPort =
      addrInfo && typeof addrInfo === 'object' ? addrInfo.port : port;
    return {
      url: address,
      port: resolvedPort,
      host,
    };
  };

  const stop = async () => {
    if (closed) return;
    closed = true;
    rateLimiter.destroy();
    for (const cleanup of Array.from(activeSseCleanups)) {
      cleanup();
    }
    activeSseCleanups.clear();
    await crdt.flushAllDirtySnapshots();
    eventBus.close();
    await crdt.destroy();
    await app.close();
    sqlite.close();
  };

  return {
    app,
    sqlite,
    blobs,
    git,
    eventBus,
    auth,
    middleware,
    signedTokens,
    crdt,
    mergeEngine,
    kernel,
    serverCompiler,
    start,
    stop,
  };
}
