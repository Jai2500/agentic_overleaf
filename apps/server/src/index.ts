import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { DEFAULT_SERVER_PORT } from '@colatex/shared';
import type { ServerCompileMode } from './compiler/serverCompiler.js';
import { createServer } from './server.js';

export const SERVER_PACKAGE_NAME = '@colatex/server';

export {
  createServer,
  buildAllowedOriginSet,
  buildContentSecurityPolicy,
  isAllowedRequestOrigin,
  type ColatexServerInstance,
  type OriginValidator,
  type ServerConfig,
} from './server.js';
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
  MAX_YJS_DOC_STATE_BYTES,
  MAX_YJS_GLOBAL_CONNECTIONS,
  MAX_YJS_PER_PRINCIPAL_CONNECTIONS,
  YJS_TEXT_FIELD,
  YJS_MANIFEST_MAP_FIELD,
  YJS_TRACK_CHANGES_FIELD,
  type BatchFileMergeInput,
  type BatchMinimalDeltaMergeResult,
  type StaleAfterMergeInfo,
  type TrackChangeSummary,
} from './crdt/hocuspocus.js';
export {
  AuthService,
  SESSION_COOKIE_NAME,
  hashPassphrase,
  verifyPassphrase,
  sanitizeAvatarUrl,
  type AuthContext,
  type AuthServiceOptions,
} from './middleware/auth.js';
export {
  RateLimiter,
  RATE_LIMIT_RULES,
  type RateLimitResult,
  type RateLimitRule,
} from './middleware/rateLimit.js';
export {
  MiddlewarePipeline,
  matchGlob,
  isPathAllowedByScope,
  truncateAtWordBoundary,
} from './middleware/guardrails.js';
export {
  SignedTokenService,
  GIT_SIGNED_TOKEN_PREFIX,
  GIT_PUSH_TOKEN_PREFIX,
  type SignedBlobUploadResult,
  type SignedGitReadResult,
  type SignedPdfResult,
} from './middleware/signedTokens.js';
export {
  MergeEngine,
  applyResolutionsToMergedText,
  computeVerificationBadges,
} from './vcs/merge.js';
export { DomainKernel, extractReferencedDiscussionIds } from './kernel/domainKernel.js';
export {
  parseGitReceivePackCommands,
  registerGitHttpRoutes,
  type GitReceivePackCommand,
} from './api/gitHttp.js';
export {
  assertSafeSearchRegex,
  createBoundMcpServer,
  registerMcpGateway,
  runRegexSearchInVm,
  type SearchDocumentMatch,
} from './mcp/gateway.js';
export {
  BWRAP_TECTONIC_CACHE_DIR,
  BWRAP_XDG_CACHE_HOME,
  DEFAULT_COMPILE_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_COMPILES,
  DEFAULT_MAX_CONCURRENT_COMPILES_PER_PROJECT,
  KeyedBuildQueue,
  MAX_QUEUED_WAITERS,
  ServerCompiler,
  buildBwrapTectonicArgs,
  buildSecureTexArgs,
  computeBuildInputHash,
  countPdfPages,
  createDisabledCompilerEnvironment,
  discoverServerTexEngine,
  parsePageCountFromTexOutput,
  purgeTransientTexAuxFiles,
  resolveContainedPath,
  sanitizeCompilerVersionString,
  scanTexForUnsafeTectonicDirectives,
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
  type ServerCompilerEnvironment,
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

function parseTrustProxy(
  raw: string | undefined,
): boolean | string | string[] {
  if (!raw || !raw.trim()) return false;
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'true' || lower === '1') return true;
  if (lower === 'false' || lower === '0') return false;
  if (trimmed.includes(',')) {
    return trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return trimmed;
}

function parseBoolEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function resolveDefaultCompileCacheDir(
  dataDir: string,
  explicitCompileCacheDir?: string,
  opts?: { platform?: NodeJS.Platform; tmpDir?: string; uid?: number },
): string | undefined {
  if (explicitCompileCacheDir && explicitCompileCacheDir.trim()) {
    return path.resolve(explicitCompileCacheDir.trim());
  }
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'linux') {
    return undefined;
  }
  const rawTmpDir = opts?.tmpDir ?? os.tmpdir();
  const realDataDir = safeRealpath(dataDir);
  const realTmpDir = safeRealpath(rawTmpDir);
  const rel = path.relative(realTmpDir, realDataDir);
  const isInsideTmp = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  if (isInsideTmp) {
    return undefined;
  }
  const uid = opts?.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
  const hash12 = createHash('sha256').update(realDataDir, 'utf8').digest('hex').slice(0, 12);
  return path.join(path.resolve(rawTmpDir), `colatex-compile-${uid}-${hash12}`);
}

export interface ParsedCliArgs {
  port: number;
  host: string;
  dataDir: string;
  staticWebDir?: string;
  serverCompile: ServerCompileMode;
  texBinDir?: string;
  compileTimeoutMs?: number;
  maxConcurrentCompiles?: number;
  maxConcurrentCompilesPerProject?: number;
  compileCacheDir?: string;
  publicOrigin?: string;
  allowedOrigins: string[];
  accessSecret?: string;
  inviteOnly: boolean;
  trustProxy: boolean | string | string[];
  allowUnsandboxedTectonic: boolean;
}

export function parseCliArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedCliArgs {
  let port = Number.parseInt(env.COLATEX_PORT ?? '', 10) || DEFAULT_SERVER_PORT;
  let host = env.COLATEX_HOST ?? '127.0.0.1';
  let dataDir = env.COLATEX_DATA_DIR ?? path.resolve(process.cwd(), 'colatex-data');
  let staticWebDir = env.COLATEX_WEB_DIR;
  let serverCompile: ServerCompileMode =
    parseServerCompileMode(env.COLATEX_SERVER_COMPILE) ?? 'auto';
  let texBinDir = env.COLATEX_TEX_BIN;
  let compileTimeoutMs = parsePositiveInt(env.COLATEX_COMPILE_TIMEOUT_MS);
  let maxConcurrentCompiles = parsePositiveInt(env.COLATEX_MAX_CONCURRENT_COMPILES);
  let maxConcurrentCompilesPerProject = parsePositiveInt(
    env.COLATEX_MAX_CONCURRENT_COMPILES_PER_PROJECT,
  );
  let compileCacheDir = env.COLATEX_COMPILE_CACHE_DIR?.trim()
    ? path.resolve(env.COLATEX_COMPILE_CACHE_DIR.trim())
    : undefined;
  let publicOrigin = env.COLATEX_PUBLIC_ORIGIN?.trim() || undefined;
  const allowedOrigins: string[] = (env.COLATEX_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  let accessSecret = env.COLATEX_ACCESS_SECRET?.trim() || undefined;
  let inviteOnly = parseBoolEnv(env.COLATEX_INVITE_ONLY);
  let trustProxy = parseTrustProxy(env.COLATEX_TRUST_PROXY);
  let allowUnsandboxedTectonic = parseBoolEnv(env.COLATEX_ALLOW_UNSANDBOXED_TECTONIC);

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
    } else if (arg.startsWith('--compile-timeout=')) {
      compileTimeoutMs =
        parsePositiveInt(arg.slice('--compile-timeout='.length)) ?? compileTimeoutMs;
    } else if (arg === '--compile-timeout' && argv[i + 1]) {
      compileTimeoutMs = parsePositiveInt(argv[++i]) ?? compileTimeoutMs;
    } else if (arg.startsWith('--max-concurrent-compiles=')) {
      maxConcurrentCompiles =
        parsePositiveInt(arg.slice('--max-concurrent-compiles='.length)) ?? maxConcurrentCompiles;
    } else if (arg === '--max-concurrent-compiles' && argv[i + 1]) {
      maxConcurrentCompiles = parsePositiveInt(argv[++i]) ?? maxConcurrentCompiles;
    } else if (arg.startsWith('--max-concurrent-compiles-per-project=')) {
      maxConcurrentCompilesPerProject =
        parsePositiveInt(arg.slice('--max-concurrent-compiles-per-project='.length)) ??
        maxConcurrentCompilesPerProject;
    } else if (arg === '--max-concurrent-compiles-per-project' && argv[i + 1]) {
      maxConcurrentCompilesPerProject =
        parsePositiveInt(argv[++i]) ?? maxConcurrentCompilesPerProject;
    } else if (arg.startsWith('--compile-cache-dir=')) {
      const val = arg.slice('--compile-cache-dir='.length).trim();
      compileCacheDir = val ? path.resolve(val) : compileCacheDir;
    } else if (arg === '--compile-cache-dir' && argv[i + 1]) {
      const val = argv[++i].trim();
      compileCacheDir = val ? path.resolve(val) : compileCacheDir;
    } else if (arg === '--public-origin' && argv[i + 1]) {
      publicOrigin = argv[++i].trim() || undefined;
    } else if (arg.startsWith('--public-origin=')) {
      publicOrigin = arg.slice('--public-origin='.length).trim() || undefined;
    } else if (arg === '--allowed-origin' && argv[i + 1]) {
      allowedOrigins.push(argv[++i].trim());
    } else if (arg === '--allowed-origins' && argv[i + 1]) {
      allowedOrigins.push(...argv[++i].split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg === '--access-secret' && argv[i + 1]) {
      accessSecret = argv[++i].trim() || undefined;
    } else if (arg.startsWith('--access-secret=')) {
      accessSecret = arg.slice('--access-secret='.length).trim() || undefined;
    } else if (arg === '--invite-only') {
      inviteOnly = true;
    } else if (arg === '--trust-proxy' && argv[i + 1]) {
      trustProxy = parseTrustProxy(argv[++i]);
    } else if (arg.startsWith('--trust-proxy=')) {
      trustProxy = parseTrustProxy(arg.slice('--trust-proxy='.length));
    } else if (arg === '--allow-unsandboxed-tectonic') {
      allowUnsandboxedTectonic = true;
    }
  }

  return {
    port,
    host,
    dataDir,
    staticWebDir,
    serverCompile,
    texBinDir,
    compileTimeoutMs,
    maxConcurrentCompiles,
    maxConcurrentCompilesPerProject,
    compileCacheDir,
    publicOrigin,
    allowedOrigins,
    accessSecret,
    inviteOnly,
    trustProxy,
    allowUnsandboxedTectonic,
  };
}

function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isEntrypointMainModule(
  argvEntry: string | undefined,
  moduleUrl: string,
): boolean {
  if (typeof argvEntry !== 'string' || !argvEntry.trim()) return false;
  return safeRealpath(argvEntry) === safeRealpath(fileURLToPath(moduleUrl));
}

const isMainModule = isEntrypointMainModule(process.argv[1], import.meta.url);

if (isMainModule) {
  const opts = parseCliArgs(process.argv.slice(2));
  const compileCacheDir = resolveDefaultCompileCacheDir(opts.dataDir, opts.compileCacheDir);
  const server = await createServer({
    port: opts.port,
    host: opts.host,
    dataDir: opts.dataDir,
    staticWebDir: opts.staticWebDir,
    serverCompile: opts.serverCompile,
    texBinDir: opts.texBinDir,
    compileTimeoutMs: opts.compileTimeoutMs,
    maxConcurrentCompiles: opts.maxConcurrentCompiles,
    maxConcurrentCompilesPerProject: opts.maxConcurrentCompilesPerProject,
    compileCacheDir,
    publicOrigin: opts.publicOrigin,
    allowedOrigins: opts.allowedOrigins,
    accessSecret: opts.accessSecret,
    inviteOnly: opts.inviteOnly,
    trustProxy: opts.trustProxy,
    allowUnsandboxedTectonic: opts.allowUnsandboxedTectonic,
    logger: false,
  });

  const info = await server.start();
  console.log(`CoLaTeX Hub Server listening on ${info.url} (data: ${opts.dataDir})`);
  console.log(`Server compile fallback: ${server.serverCompiler.getStartupSummary()}`);
  if (server.serverCompiler.isEnabled() && compileCacheDir) {
    console.log(`Server compile cache dir: ${server.serverCompiler.getCacheRootDir()}`);
  }
  const compileWarning = server.serverCompiler.getStartupWarning();
  if (compileWarning) {
    console.warn(compileWarning);
  }

  const shutdown = async () => {
    await server.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}
