import { existsSync } from 'node:fs';
import path from 'node:path';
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
import { registerApiRoutes } from './api/routes.js';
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
import { SignedTokenService } from './middleware/signedTokens.js';
import { MergeEngine } from './vcs/merge.js';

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
  compileTimeoutMs?: number;
  compileRunner?: ServerCompileRunner;
  signingSecret?: string;
  pdfSigningSecret?: string;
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
  const host = config.host ?? '0.0.0.0';
  const dataDir = path.resolve(config.dataDir);

  const sqlite = new SqliteStore(dataDir);
  const blobs = new LocalBlobStore(dataDir);
  const git = new BareGitStore(dataDir);
  const eventBus = new RealtimeEventBus(sqlite);
  const auth = new AuthService(sqlite);
  const middleware = new MiddlewarePipeline(sqlite);
  const signedTokens = new SignedTokenService(config.signingSecret ?? config.pdfSigningSecret);
  const crdt = new CrdtManager({
    sqlite,
    git,
    blobs,
    auth,
    middleware,
    autoSnapshotIdleMs: config.autoSnapshotIdleMs,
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
    },
  });
  const mergeEngine = new MergeEngine({ sqlite, git, crdt, eventBus, middleware });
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
    compileTimeoutMs: config.compileTimeoutMs,
    compileRunner: config.compileRunner,
    pdfSigningSecret: config.pdfSigningSecret,
    signedTokens,
  });
  await serverCompiler.init();

  const app = Fastify({
    logger: config.logger ?? false,
    bodyLimit: 50 * 1024 * 1024, // 50 MB for PDF/image/ZIP blob uploads
    trustProxy: true,
    keepAliveTimeout: 5000,
  });
  const activeSseCleanups = new Set<() => void>();

  await app.register(fastifyCors, {
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  });
  await app.register(fastifyCookie);
  await app.register(fastifyWebsocket);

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

  // Unified AppError handler -> canonical ApiError JSON envelope
  app.setErrorHandler((err, _req, reply) => {
    if (isAppError(err)) {
      return reply.code(err.statusCode).send(err.toApiError());
    }
    const statusCode =
      typeof (err as { statusCode?: number }).statusCode === 'number'
        ? (err as { statusCode: number }).statusCode
        : 500;
    const message = err instanceof Error ? err.message : 'Internal Server Error';
    return reply.code(statusCode).send({
      error: {
        code: statusCode >= 500 ? 'internal_error' : 'request_error',
        message,
      },
    });
  });

  // Flush any pending dirty CRDT snapshots before Fastify closes
  app.addHook('onClose', async () => {
    await crdt.flushAllDirtySnapshots();
  });

  // Attach Hocuspocus CRDT WebSocket Gateway at `/ws/yjs`
  app.get(YJS_WS_PATH, { websocket: true }, (socket, req) => {
    crdt.handleWebSocketConnection(socket, req.raw);
  });

  // Register REST + SSE + WS routes under `/api/v1` and `/health`
  registerApiRoutes(app, kernel, serverCompiler, signedTokens, activeSseCleanups);

  // Register Read-Only Git Smart HTTP routes under `/git/:projectId(.git)/*`
  registerGitHttpRoutes(app, kernel, signedTokens);

  // Register Streamable HTTP MCP Gateway at `/mcp`
  registerMcpGateway(app, kernel, serverCompiler, signedTokens);

  // Optional static Web SPA hosting
  if (config.staticWebDir && existsSync(config.staticWebDir)) {
    const resolvedStaticDir = path.resolve(config.staticWebDir);
    const NO_CACHE_HEADER = 'no-cache, no-store, must-revalidate';
    await app.register(fastifyStatic, {
      root: resolvedStaticDir,
      prefix: '/',
      wildcard: false,
      cacheControl: false,
      setHeaders: (res, filePath) => {
        const relPath = path.relative(resolvedStaticDir, filePath).split(path.sep).join('/');
        if (relPath === 'index.html' || relPath.endsWith('.html')) {
          res.setHeader('Cache-Control', NO_CACHE_HEADER);
        } else if (relPath.startsWith('assets/')) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        } else {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    });
    app.setNotFoundHandler((req, reply) => {
      if (
        req.url.startsWith('/api/') ||
        req.url.startsWith('/mcp') ||
        req.url.startsWith('/ws/') ||
        req.url.startsWith('/git/')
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
