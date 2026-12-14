import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DEFAULT_SERVER_PORT } from '@colatex/shared';
import { createServer } from './server.js';

export const SERVER_PACKAGE_NAME = '@colatex/server';

export { createServer, type ColatexServerInstance, type ServerConfig } from './server.js';
export { AppError, isAppError } from './errors.js';
export { SqliteStore } from './adapters/sqlite.js';
export { LocalBlobStore, type BlobStore } from './adapters/blobs.js';
export { BareGitStore } from './adapters/git.js';
export { RealtimeEventBus } from './adapters/eventBus.js';
export {
  CrdtManager,
  YJS_TEXT_FIELD,
  YJS_MANIFEST_MAP_FIELD,
  YJS_TRACK_CHANGES_FIELD,
  type TrackChangeSummary,
} from './crdt/hocuspocus.js';
export { AuthService, SESSION_COOKIE_NAME, type AuthContext } from './middleware/auth.js';
export { MiddlewarePipeline, matchGlob, isPathAllowedByScope } from './middleware/guardrails.js';
export { MergeEngine, computeVerificationBadges } from './vcs/merge.js';
export { DomainKernel } from './kernel/domainKernel.js';
export { createBoundMcpServer, registerMcpGateway } from './mcp/gateway.js';

function parseCliArgs(argv: string[]): {
  port: number;
  host: string;
  dataDir: string;
  staticWebDir?: string;
} {
  let port = Number.parseInt(process.env.COLATEX_PORT ?? '', 10) || DEFAULT_SERVER_PORT;
  let host = process.env.COLATEX_HOST ?? '0.0.0.0';
  let dataDir = process.env.COLATEX_DATA_DIR ?? path.resolve(process.cwd(), 'colatex-data');
  let staticWebDir = process.env.COLATEX_WEB_DIR;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      port = Number.parseInt(argv[++i], 10) || DEFAULT_SERVER_PORT;
    } else if (arg === '--host' && argv[i + 1]) {
      host = argv[++i];
    } else if ((arg === '--data' || arg === '--data-dir') && argv[i + 1]) {
      dataDir = path.resolve(argv[++i]);
    } else if (arg === '--web-dir' && argv[i + 1]) {
      staticWebDir = path.resolve(argv[++i]);
    }
  }

  return { port, host, dataDir, staticWebDir };
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const opts = parseCliArgs(process.argv.slice(2));
  const server = await createServer({
    port: opts.port,
    host: opts.host,
    dataDir: opts.dataDir,
    staticWebDir: opts.staticWebDir,
    logger: false,
  });

  const info = await server.start();
  console.log(`CoLaTeX Hub Server listening on ${info.url} (data: ${opts.dataDir})`);

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
