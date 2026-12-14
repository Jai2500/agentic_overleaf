import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DEFAULT_SERVER_PORT } from '@colatex/shared';
import type { ServerCompileMode } from './compiler/serverCompiler.js';
import { createServer } from './server.js';

export const SERVER_PACKAGE_NAME = '@colatex/server';

export { createServer, type ColatexServerInstance, type ServerConfig } from './server.js';
export { AppError, isAppError } from './errors.js';
export { SqliteStore } from './adapters/sqlite.js';
export { LocalBlobStore, type BlobStore } from './adapters/blobs.js';
export { BareGitStore } from './adapters/git.js';
export { RealtimeEventBus } from './adapters/eventBus.js';
export {
  buildZipBuffer,
  classifyImportedFile,
  crc32,
  detectRootTexPath,
  extractZipEntries,
  type ExtractZipOptions,
  type ExtractZipResult,
  type ZipEntry,
} from './adapters/zip.js';
export {
  CrdtManager,
  YJS_TEXT_FIELD,
  YJS_MANIFEST_MAP_FIELD,
  YJS_TRACK_CHANGES_FIELD,
  type TrackChangeSummary,
} from './crdt/hocuspocus.js';
export { AuthService, SESSION_COOKIE_NAME, type AuthContext } from './middleware/auth.js';
export { MiddlewarePipeline, matchGlob, isPathAllowedByScope } from './middleware/guardrails.js';
export {
  SignedTokenService,
  GIT_SIGNED_TOKEN_PREFIX,
  GIT_PUSH_TOKEN_PREFIX,
  type SignedBlobUploadResult,
  type SignedGitReadResult,
  type SignedPdfResult,
} from './middleware/signedTokens.js';
export { MergeEngine, computeVerificationBadges } from './vcs/merge.js';
export { DomainKernel } from './kernel/domainKernel.js';
export {
  parseGitReceivePackCommands,
  registerGitHttpRoutes,
  type GitReceivePackCommand,
} from './api/gitHttp.js';
export { createBoundMcpServer, registerMcpGateway } from './mcp/gateway.js';
export {
  KeyedBuildQueue,
  ServerCompiler,
  buildSecureTexArgs,
  computeBuildInputHash,
  countPdfPages,
  discoverServerTexEngine,
  parsePageCountFromTexOutput,
  resolveContainedPath,
  validateBuildId,
  type CachedBuildEntry,
  type DiscoveredTexEngine,
  type ServerCompileMode,
  type ServerCompileOptions,
  type ServerCompileResult,
  type ServerCompileRunner,
  type ServerCompileRunnerInput,
  type ServerCompileRunnerOutput,
  type ServerCompileStatus,
  type ServerCompilerConfig,
} from './compiler/serverCompiler.js';
export {
  ServerSyncTeXIndex,
  loadSyncTeXFile,
  normalizeSyncTeXPath,
  parseSyncTeXBuffer,
  parseSyncTeXText,
} from './compiler/synctex.js';

function parseServerCompileMode(raw: string | undefined): ServerCompileMode | undefined {
  if (!raw) return undefined;
  const val = raw.trim().toLowerCase();
  if (val === 'auto' || val === 'on' || val === 'off') return val;
  if (val === 'true' || val === '1') return 'on';
  if (val === 'false' || val === '0') return 'off';
  return undefined;
}

function parseCliArgs(argv: string[]): {
  port: number;
  host: string;
  dataDir: string;
  staticWebDir?: string;
  serverCompile: ServerCompileMode;
  texBinDir?: string;
} {
  let port = Number.parseInt(process.env.COLATEX_PORT ?? '', 10) || DEFAULT_SERVER_PORT;
  let host = process.env.COLATEX_HOST ?? '0.0.0.0';
  let dataDir = process.env.COLATEX_DATA_DIR ?? path.resolve(process.cwd(), 'colatex-data');
  let staticWebDir = process.env.COLATEX_WEB_DIR;
  let serverCompile: ServerCompileMode =
    parseServerCompileMode(process.env.COLATEX_SERVER_COMPILE) ?? 'auto';
  let texBinDir = process.env.COLATEX_TEX_BIN;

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
    } else if (arg === '--no-server-compile') {
      serverCompile = 'off';
    } else if (arg.startsWith('--server-compile=')) {
      serverCompile = parseServerCompileMode(arg.slice('--server-compile='.length)) ?? serverCompile;
    } else if (arg === '--server-compile' && argv[i + 1]) {
      serverCompile = parseServerCompileMode(argv[++i]) ?? serverCompile;
    } else if (arg.startsWith('--tex-bin=')) {
      texBinDir = path.resolve(arg.slice('--tex-bin='.length));
    } else if (arg === '--tex-bin' && argv[i + 1]) {
      texBinDir = path.resolve(argv[++i]);
    }
  }

  return { port, host, dataDir, staticWebDir, serverCompile, texBinDir };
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
    serverCompile: opts.serverCompile,
    texBinDir: opts.texBinDir,
    logger: false,
  });

  const info = await server.start();
  console.log(`CoLaTeX Hub Server listening on ${info.url} (data: ${opts.dataDir})`);
  console.log(`Server compile fallback: ${server.serverCompiler.getStartupSummary()}`);

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
