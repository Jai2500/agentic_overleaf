import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  createPrefixedId,
  type CompileDiagnostic,
  type CompileEngine,
  type CompileReport,
  type CompileStatus,
  type SyncTeXForwardResult,
  type SyncTeXInverseResult,
} from '@colatex/shared';
import { parseCompileLogs } from '@colatex/tex-log-parser';
import { AppError } from '../errors.js';
import type { DomainKernel } from '../kernel/domainKernel.js';
import type { AuthContext } from '../middleware/auth.js';
import { SignedTokenService } from '../middleware/signedTokens.js';
import { loadSyncTeXFile, type ServerSyncTeXIndex } from './synctex.js';

const execFileAsync = promisify(execFile);
const gzipAsync = promisify(zlib.gzip);

export type ServerCompileMode = 'auto' | 'on' | 'off';
export type TexEngineBinary = 'latexmk' | 'pdflatex' | 'xelatex' | 'lualatex' | 'tectonic';

export interface DiscoveredTexEngine {
  binary: TexEngineBinary;
  commandPath: string;
  resolvedEngine: CompileEngine;
  flavor: 'pdflatex' | 'xelatex' | 'lualatex';
  binDir: string | null;
  version: string | null;
  flavorVersion?: string | null;
  availableEngines?: Array<{ name: TexEngineBinary; version: string | null }>;
}

export interface ServerCompilerEnvironment {
  enabled: boolean;
  available: boolean;
  engine: string | null;
  binary: TexEngineBinary | null;
  flavor: 'pdflatex' | 'xelatex' | 'lualatex' | null;
  resolved_engine: CompileEngine | null;
  engine_version: string | null;
  driver_version: string | null;
  available_engines: Array<{ name: TexEngineBinary; version: string | null }>;
  shell_escape: false;
  compile_timeout_ms: number;
}

export interface ServerCompileRunnerInput {
  workDir: string;
  outDir: string;
  rootTex: string;
  entryTex?: string;
  fastDraft?: boolean;
  engine: DiscoveredTexEngine;
  timeoutMs: number;
  dataDir?: string;
  bwrapPath?: string | null;
  tectonicCacheDir?: string;
  allowUnsandboxedTectonic?: boolean;
}

export interface ServerCompileRunnerOutput {
  exitCode: number;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  pdfPath: string | null;
  logPath: string | null;
  blgPath: string | null;
  synctexPath: string | null;
}

export type ServerCompileRunner = (
  input: ServerCompileRunnerInput,
) => Promise<ServerCompileRunnerOutput>;

export interface ServerCompilerConfig {
  dataDir: string;
  mode?: ServerCompileMode;
  texBinDir?: string;
  maxConcurrentCompiles?: number;
  maxConcurrentCompilesPerProject?: number;
  compileTimeoutMs?: number;
  compileCacheDir?: string;
  compileRunner?: ServerCompileRunner;
  allowUnsandboxedTectonic?: boolean;
  pdfSigningSecret?: string;
  signedTokens?: SignedTokenService;
}

export interface ServerCompileStatus {
  enabled: boolean;
  available: boolean;
  engine: string | null;
  engine_version?: string | null;
  driver_version?: string | null;
  active_build_id: string | null;
  latest_report: CompileReport | null;
  active_jobs: number;
}

export interface ServerCompileOptions {
  force?: boolean;
  fastDraft?: boolean;
}

export interface ServerCompileResult {
  build_id: string;
  report: CompileReport;
  pdf_url: string;
  cached: boolean;
}

export interface CachedBuildEntry {
  build_id: string;
  report: CompileReport;
  pdf_url: string;
  cached_at: string;
}

const MAX_RETAINED_BUILDS_PER_PROJECT = 20;
const MAX_CACHED_PROJECTS = 64;
const MAX_CACHE_ENTRIES_PER_PROJECT = 100;
export const MAX_QUEUED_WAITERS = 64;
export const DEFAULT_MAX_CONCURRENT_COMPILES = 4;
export const DEFAULT_MAX_CONCURRENT_COMPILES_PER_PROJECT = 2;
export const DEFAULT_COMPILE_TIMEOUT_MS = 180_000;
const BUILD_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const MANIFEST_FILENAME = '.colatex-manifest.json';
const LEGACY_MANIFEST_FILENAME = '.colatex-materialized.json';
const CACHE_INDEX_FILENAME = 'cache-index.json';
const DRAFT_ENTRY_FILENAME = '_colatex_draft_entry.tex';
const MATERIALIZE_CONCURRENCY = 8;
const MAX_PDF_OBJSTM_INFLATE_BYTES = 16 * 1024 * 1024;
const MAX_PDF_OBJSTM_CUMULATIVE_BYTES = 32 * 1024 * 1024;
const MAX_SYNCTEX_ARTIFACT_BYTES = 32 * 1024 * 1024;
const MAX_TEX_LOG_READ_BYTES = 2 * 1024 * 1024;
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
const SAFE_TECTONIC_BINARY_ASSET_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.eps',
  '.pdf',
  '.tif',
  '.tiff',
  '.bmp',
  '.otf',
  '.ttf',
  '.woff',
  '.woff2',
]);
const TRANSIENT_TEX_AUX_SUFFIXES = [
  '.aux',
  '.toc',
  '.lof',
  '.lot',
  '.out',
  '.nav',
  '.snm',
  '.bbl',
  '.bcf',
  '.blg',
  '.fls',
  '.fdb_latexmk',
  '.run.xml',
  '.synctex(busy)',
] as const;

function isTransientTexAuxFilename(filename: string): boolean {
  const lower = filename.toLowerCase();
  return TRANSIENT_TEX_AUX_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * Safely purges transient TeX/LaTeXmk auxiliary files inside `outDir` (recursively for
 * `\include{sub/file}` aux outputs) without following symlinks or touching `workDir`/`builds/`.
 * Prevents truncated `.aux`/`.fdb_latexmk`/`.synctex(busy)` files left behind by a killed TeX
 * process from poisoning subsequent compiles with bogus `Runaway argument` errors.
 */
export async function purgeTransientTexAuxFiles(outDir: string): Promise<void> {
  const resolvedRoot = path.resolve(outDir);
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(
      entries.map(async (entry) => {
        if (entry.isSymbolicLink()) return;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath);
          return;
        }
        if (entry.isFile() && isTransientTexAuxFilename(entry.name)) {
          await fs.rm(fullPath, { force: true }).catch(() => {});
        }
      }),
    );
  };
  await walk(resolvedRoot);
}
const TEX_ENTRYPOINT_FORBIDDEN_RE = /[\\#%$~^{}\r\n]/;

export function isBlockedTexConfigFilename(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (
    segments.some(
      (s) => /[. ]$/.test(s) || BLOCKED_RESERVED_DIR_SEGMENTS.has(s.toLowerCase()),
    )
  ) {
    return true;
  }
  const base = path.posix.basename(normalized).toLowerCase();
  return BLOCKED_TEX_CONFIG_BASENAMES.has(base);
}

const TECTONIC_HEX_ESCAPE_RE = /\^\^/;
const TECTONIC_FORBIDDEN_PRIMITIVE_STRICT_RE =
  /\\(?:catcode|openin|openout|read|pdffiledump|csname|@@input)(?![A-Za-z@])|\\write\s*18(?![0-9])|\\(?:file_get(?:_full)?|ior_open|iow_open|sys_shell_now)[A-Za-z0-9_]*:[A-Za-z]+/;
const TECTONIC_FORBIDDEN_PRIMITIVE_SANDBOXED_RE =
  /\\(?:openin|openout|read|pdffiledump|@@input)(?![A-Za-z@])|\\write\s*18(?![0-9])|\\csname\s*(?:openin|openout|read|write|input|@@input|pdffiledump)(?![A-Za-z@])|\\(?:file_get(?:_full)?|ior_open|iow_open|sys_shell_now)[A-Za-z0-9_]*:[A-Za-z]+/;
const TECTONIC_BRACED_INCLUDE_RE =
  /\\(?:input|include|includegraphics|verbatiminput|lstinputlisting|InputIfFileExists|bibliography|addbibresource|usepackage|documentclass|RequirePackage|LoadClass)(?![A-Za-z@])\s*(?:\[[^\]]*\]\s*)*\{([^}]+)\}/g;
const TECTONIC_UNBRACED_INPUT_RE =
  /\\input(?![A-Za-z@])(?:\s*["']([^"'\r\n]+)["']|\s+([^\s%{}]+))/g;

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function countPdfPagesFromFile(filePath: string): Promise<number | null> {
  const SMALL_PDF_THRESHOLD_BYTES = 2 * 1024 * 1024;
  const CHUNK_BYTES = 512 * 1024;
  const OVERLAP_BYTES = 64;
  let handle: fs.FileHandle | null = null;
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile() || st.size <= 0) return null;
    if (st.size <= SMALL_PDF_THRESHOLD_BYTES) {
      const buf = await fs.readFile(filePath);
      return countPdfPages(buf);
    }

    handle = await fs.open(filePath, 'r');
    const maxPagesFromText = (latin: string): number | null => {
      let maxCount = 0;
      const pagesDictRe = /\/Type\s*\/Pages\b[\s\S]{0,600}?\/Count\s+(\d+)/g;
      let m: RegExpExecArray | null;
      while ((m = pagesDictRe.exec(latin)) !== null) {
        const n = Number.parseInt(m[1], 10);
        if (Number.isFinite(n) && n > maxCount) maxCount = n;
      }
      const countBeforeTypeRe = /\/Count\s+(\d+)[\s\S]{0,600}?\/Type\s*\/Pages\b/g;
      while ((m = countBeforeTypeRe.exec(latin)) !== null) {
        const n = Number.parseInt(m[1], 10);
        if (Number.isFinite(n) && n > maxCount) maxCount = n;
      }
      return maxCount > 0 ? maxCount : null;
    };

    // Fast path: inspect tail 512 KB + head 512 KB for /Pages /Count N
    const readSlice = async (pos: number, len: number): Promise<string> => {
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await handle!.read(buf, 0, len, pos);
      return buf.subarray(0, bytesRead).toString('latin1');
    };
    const tailLen = Math.min(CHUNK_BYTES, st.size);
    const tailText = await readSlice(Math.max(0, st.size - tailLen), tailLen);
    const fromTail = maxPagesFromText(tailText);
    if (fromTail !== null) return fromTail;

    const headLen = Math.min(CHUNK_BYTES, st.size);
    const headText = await readSlice(0, headLen);
    const fromHead = maxPagesFromText(headText);
    if (fromHead !== null) return fromHead;

    // Streaming bounded fallback: scan file in 512 KB chunks with 64-byte overlap
    let pageMatches = 0;
    let carry = '';
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let offset = 0;
    while (offset < st.size) {
      const toRead = Math.min(CHUNK_BYTES, st.size - offset);
      const { bytesRead } = await handle.read(buf, 0, toRead, offset);
      if (bytesRead <= 0) break;
      const chunkStr = buf.subarray(0, bytesRead).toString('latin1');
      const combined = carry + chunkStr;
      const fromChunk = maxPagesFromText(combined);
      if (fromChunk !== null) return fromChunk;
      const scanEnd = offset + bytesRead < st.size ? Math.max(0, combined.length - OVERLAP_BYTES) : combined.length;
      const matches = combined.slice(0, scanEnd).match(/\/Type\s*\/Page\b(?!s)/g);
      if (matches) pageMatches += matches.length;
      carry = combined.slice(scanEnd);
      offset += bytesRead;
    }
    return pageMatches > 0 ? pageMatches : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readFileHeadUtf8(filePath: string, maxBytes: number): Promise<string> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, 'r');
    const st = await handle.stat();
    const toRead = Math.min(st.size, maxBytes);
    if (toRead <= 0) return '';
    const buf = Buffer.allocUnsafe(toRead);
    const { bytesRead } = await handle.read(buf, 0, toRead, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => {});
  }
}

function stripTexLineComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '%') {
      // Count preceding backslashes to distinguish escaped `\%` from real comment `%`
      let bs = 0;
      for (let j = i - 1; j >= 0 && line[j] === '\\'; j--) bs++;
      if (bs % 2 === 0) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function isUnsafeTectonicTargetPath(rawTarget: string): boolean {
  const trimmed = rawTarget.trim().replace(/^["']|["']$/g, '').trim();
  if (!trimmed) return false;
  if (
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    trimmed.startsWith('~') ||
    /^[A-Za-z]:/.test(trimmed)
  ) {
    return true;
  }
  const normalized = trimmed.replace(/\\/g, '/');
  return normalized.split('/').some((seg) => seg === '..');
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Defense-in-depth static pre-scan executed before invoking `tectonic` (which uses Rust
 * `FilesystemIo` rather than kpathsea `openin_any=p`). Strips `%` comments and scans across
 * newlines so multi-line includes, comma-separated targets, quoted unspaced `\input"/path"`,
 * `\usepackage`/`\documentclass` path traversal, and low-level I/O primitives (`\openin`,
 * `\openout`, `\read`, `\write18`, `\@@input`, `\pdffiledump`, `\csname`, expl3 file/shell
 * primitives) are all rejected while normal relative includes remain allowed.
 */
export function scanTexForUnsafeTectonicDirectives(
  textFiles: Record<string, string>,
  options?: { sandboxed?: boolean; binaryPaths?: string[] },
): void {
  const primitiveRe = options?.sandboxed
    ? TECTONIC_FORBIDDEN_PRIMITIVE_SANDBOXED_RE
    : TECTONIC_FORBIDDEN_PRIMITIVE_STRICT_RE;

  if (options?.binaryPaths) {
    for (const binPath of options.binaryPaths) {
      const ext = path.posix.extname(binPath).toLowerCase();
      if (!SAFE_TECTONIC_BINARY_ASSET_EXTS.has(ext)) {
        throw new AppError(
          400,
          'unsafe_tex_directive',
          `Disallowed binary asset extension '${ext || '(none)'}' for '${binPath}' under Tectonic server compilation.`,
        );
      }
    }
  }

  for (const [filePath, content] of Object.entries(textFiles)) {
    if (typeof content !== 'string' || !content) continue;

    const stripped = content
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map(stripTexLineComment)
      .join('\n');

    const hexEscapeMatch = TECTONIC_HEX_ESCAPE_RE.exec(stripped);
    if (hexEscapeMatch) {
      const lineNo = lineNumberAtOffset(stripped, hexEscapeMatch.index);
      throw new AppError(
        400,
        'unsafe_tex_directive',
        `Disallowed TeX hex escape '${hexEscapeMatch[0]}' in ${filePath}:${lineNo} (blocked under Tectonic server compilation).`,
      );
    }

    if (!stripped.includes('\\')) continue;

    const primMatch = primitiveRe.exec(stripped);
    if (primMatch) {
      const lineNo = lineNumberAtOffset(stripped, primMatch.index);
      throw new AppError(
        400,
        'unsafe_tex_directive',
        `Disallowed TeX I/O primitive '${primMatch[0]}' in ${filePath}:${lineNo} (blocked under Tectonic server compilation).`,
      );
    }

    TECTONIC_BRACED_INCLUDE_RE.lastIndex = 0;
    let braced: RegExpExecArray | null;
    while ((braced = TECTONIC_BRACED_INCLUDE_RE.exec(stripped)) !== null) {
      const rawTargets = braced[1].split(',');
      for (const rawTarget of rawTargets) {
        if (isUnsafeTectonicTargetPath(rawTarget)) {
          const lineNo = lineNumberAtOffset(stripped, braced.index);
          throw new AppError(
            400,
            'unsafe_tex_directive',
            `Disallowed external/traversal include path '${rawTarget.trim()}' in ${filePath}:${lineNo}.`,
          );
        }
      }
    }

    TECTONIC_UNBRACED_INPUT_RE.lastIndex = 0;
    let unbraced: RegExpExecArray | null;
    while ((unbraced = TECTONIC_UNBRACED_INPUT_RE.exec(stripped)) !== null) {
      const target = unbraced[1] ?? unbraced[2] ?? '';
      if (isUnsafeTectonicTargetPath(target)) {
        const lineNo = lineNumberAtOffset(stripped, unbraced.index);
        throw new AppError(
          400,
          'unsafe_tex_directive',
          `Disallowed external/traversal \\input path '${target.trim()}' in ${filePath}:${lineNo}.`,
        );
      }
    }
  }
}

export const BWRAP_XDG_CACHE_HOME = '/tmp/xdg-cache';
export const BWRAP_TECTONIC_CACHE_DIR = `${BWRAP_XDG_CACHE_HOME}/Tectonic`;

const BWRAP_SYSTEM_RO_PREFIXES = ['/usr', '/lib', '/lib64', '/bin'];

function isUserHomePrefixDir(prefixDir: string, extraHomeDir?: string | null): boolean {
  const normalized = prefixDir.replace(/\/+$/, '');
  const homeCandidates = new Set<string>();
  const rawHome = os.homedir().replace(/\/+$/, '');
  if (rawHome) homeCandidates.add(rawHome);
  if (extraHomeDir) homeCandidates.add(extraHomeDir.replace(/\/+$/, ''));
  for (const h of homeCandidates) {
    if (normalized === h || normalized === `${h}/.local`) {
      return true;
    }
  }
  // Also catch synthetic or symlink-resolved user home prefixes like `/home/<user>`,
  // `/home/<user>/.local`, `/Users/<user>`, `/root`, `/mnt/<vol>/<user>/.local`.
  return (
    /^\/(?:home|Users)\/[^/]+(?:\/\.local)?$/.test(normalized) ||
    /^\/root(?:\/\.local)?$/.test(normalized) ||
    /^\/mnt\/[^/]+\/[^/]+(?:\/\.local)?$/.test(normalized) ||
    normalized.endsWith('/.local')
  );
}

/**
 * Build Linux bubblewrap (`bwrap`) argv for confining Tectonic to a minimal read-only system
 * allowlist plus `realWorkDir`, `realOutDir`, and `realTectonicCacheDir` (mounted inside writable
 * `/tmp/xdg-cache/Tectonic`). Never mounts `/` or `$HOME`, isolating `~/.ssh`, `~/.aws`,
 * `~/.local/share`, `~/ssl`, `.env`, and `<realDataDir>/state.sqlite` from untrusted `.tex` compilation.
 */
export function buildBwrapTectonicArgs(params: {
  realWorkDir: string;
  realOutDir: string;
  realTectonicCacheDir: string;
  realDataDir?: string | null;
  realHomeDir?: string | null;
  command: string;
  commandArgs: string[];
}): string[] {
  const {
    realWorkDir,
    realOutDir,
    realTectonicCacheDir,
    realDataDir,
    realHomeDir,
    command,
    commandArgs,
  } = params;
  const bwrapArgs: string[] = [
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--new-session',
    '--ro-bind',
    '/usr',
    '/usr',
    '--ro-bind-try',
    '/lib',
    '/lib',
    '--ro-bind-try',
    '/lib64',
    '/lib64',
    '--ro-bind-try',
    '/bin',
    '/bin',
    '--ro-bind-try',
    '/etc/ssl',
    '/etc/ssl',
    '--ro-bind-try',
    '/etc/ca-certificates',
    '/etc/ca-certificates',
    '--ro-bind-try',
    '/etc/pki/ca-trust',
    '/etc/pki/ca-trust',
    '--ro-bind-try',
    '/etc/pki/tls/certs',
    '/etc/pki/tls/certs',
    '--ro-bind-try',
    '/etc/pki/tls/cert.pem',
    '/etc/pki/tls/cert.pem',
    '--ro-bind-try',
    '/etc/pki/tls/openssl.cnf',
    '/etc/pki/tls/openssl.cnf',
    '--ro-bind-try',
    '/etc/pki/tls/openssl.d',
    '/etc/pki/tls/openssl.d',
    '--ro-bind-try',
    '/etc/crypto-policies',
    '/etc/crypto-policies',
    '--ro-bind-try',
    '/etc/nsswitch.conf',
    '/etc/nsswitch.conf',
    '--ro-bind-try',
    '/etc/hosts',
    '/etc/hosts',
    '--ro-bind-try',
    '/etc/resolv.conf',
    '/etc/resolv.conf',
    '--ro-bind-try',
    '/etc/ld.so.cache',
    '/etc/ld.so.cache',
    '--ro-bind-try',
    '/etc/alternatives',
    '/etc/alternatives',
    '--ro-bind-try',
    '/etc/fonts',
    '/etc/fonts',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
  ];

  // If tectonic lives outside /usr|/bin|/lib:
  // - Under user home (`~/bin`, `~/.local/bin`): mount ONLY the exact binary (never `~/bin`, `~/.local/share`, or `~/ssl`).
  // - Under an isolated toolchain prefix (conda/micromamba/`/opt/...`): mount `cmdDir` + specific safe runtime subdirs only.
  if (path.posix.isAbsolute(command)) {
    const cmdDir = path.posix.dirname(command);
    const coveredBySystem = BWRAP_SYSTEM_RO_PREFIXES.some(
      (prefix) => cmdDir === prefix || cmdDir.startsWith(`${prefix}/`),
    );
    if (!coveredBySystem && cmdDir !== '/') {
      const isBinDir = path.posix.basename(cmdDir) === 'bin';
      const prefixDir = isBinDir ? path.posix.dirname(cmdDir) : cmdDir;
      if (isUserHomePrefixDir(prefixDir, realHomeDir) || isUserHomePrefixDir(cmdDir, realHomeDir)) {
        bwrapArgs.push('--ro-bind', command, command);
      } else {
        bwrapArgs.push('--ro-bind', cmdDir, cmdDir);
        if (isBinDir && prefixDir !== '/' && prefixDir !== '/home' && prefixDir !== '/mnt') {
          for (const subdir of [
            'lib',
            'lib64',
            'ssl/certs',
            'etc/ssl',
            'etc/fonts',
            'share/fontconfig',
          ]) {
            const target = path.posix.join(prefixDir, subdir);
            bwrapArgs.push('--ro-bind-try', target, target);
          }
        }
      }
    }
  }

  if (realDataDir) {
    bwrapArgs.push('--tmpfs', realDataDir);
  }
  bwrapArgs.push(
    '--bind',
    realWorkDir,
    realWorkDir,
    '--bind',
    realOutDir,
    realOutDir,
    '--bind',
    realTectonicCacheDir,
    BWRAP_TECTONIC_CACHE_DIR,
    '--setenv',
    'HOME',
    realWorkDir,
    '--setenv',
    'XDG_CACHE_HOME',
    BWRAP_XDG_CACHE_HOME,
    '--setenv',
    'TEXMFVAR',
    realOutDir,
    '--setenv',
    'TEXMFCONFIG',
    realOutDir,
    '--chdir',
    realWorkDir,
    '--die-with-parent',
    '--',
    command,
    ...commandArgs,
  );
  return bwrapArgs;
}

async function probeLinuxBwrap(): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  try {
    await execFileAsync(
      'bwrap',
      [
        '--unshare-pid',
        '--unshare-ipc',
        '--unshare-uts',
        '--new-session',
        '--ro-bind',
        '/usr',
        '/usr',
        '--ro-bind-try',
        '/lib',
        '/lib',
        '--ro-bind-try',
        '/lib64',
        '/lib64',
        '--ro-bind-try',
        '/bin',
        '/bin',
        '--dev',
        '/dev',
        '--proc',
        '/proc',
        '--tmpfs',
        '/tmp',
        '--',
        '/bin/true',
      ],
      { timeout: 3000 },
    );
    return 'bwrap';
  } catch {
    return null;
  }
}

export function validateTexEntrypointPath(relPath: string): string {
  if (!relPath || typeof relPath !== 'string' || TEX_ENTRYPOINT_FORBIDDEN_RE.test(relPath)) {
    throw new AppError(400, 'invalid_tex_entrypoint', `Unsafe TeX entrypoint path '${relPath}'`);
  }
  const normalized = relPath.trim().replace(/^\.\/+/, '');
  if (
    !normalized ||
    normalized.includes('\0') ||
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    !normalized.toLowerCase().endsWith('.tex')
  ) {
    throw new AppError(400, 'invalid_tex_entrypoint', `Unsafe TeX entrypoint path '${relPath}'`);
  }
  const segments = normalized.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..' || seg.startsWith('-') || seg.toLowerCase() === '.git')) {
    throw new AppError(400, 'invalid_tex_entrypoint', `Unsafe TeX entrypoint path '${relPath}'`);
  }
  const baseLower = segments[segments.length - 1].toLowerCase();
  // Allow internal draft entry wrapper `_colatex_draft_entry.tex` when passed to buildSecureTexArgs,
  // while still blocking TeX config files.
  if (baseLower === '.latexmkrc' || baseLower === 'latexmkrc' || baseLower === 'texmf.cnf') {
    throw new AppError(400, 'invalid_tex_entrypoint', `Blocked TeX config file '${relPath}'`);
  }
  return normalized;
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Pure deterministic SHA-256 hash of all compile inputs (engine, fastDraft, rootTex,
 * text file hashes, and binary blob hashes). Used for O(1) content-addressable build cache hits
 * without touching binary blobs on disk.
 */
export function computeBuildInputHash(params: {
  engine: string;
  rootTex: string;
  fastDraft: boolean;
  textFiles: Record<string, string>;
  binaryHashes: Record<string, string>;
}): string {
  const hash = createHash('sha256');
  hash.update(`engine:${params.engine}\0`);
  hash.update(`fastDraft:${params.fastDraft ? '1' : '0'}\0`);
  hash.update(`rootTex:${params.rootTex}\0`);

  const textPaths = Object.keys(params.textFiles).sort();
  for (const relPath of textPaths) {
    hash.update(`T:${relPath}\0${sha256Text(params.textFiles[relPath])}\0`);
  }

  const binPaths = Object.keys(params.binaryHashes).sort();
  for (const relPath of binPaths) {
    hash.update(`B:${relPath}\0${params.binaryHashes[relPath].toLowerCase()}\0`);
  }

  return hash.digest('hex');
}

// ============================================================================
// Concurrency-Safe Per-Key Serialized + Trailing-Coalescing Queue & Semaphore
// ============================================================================

interface PendingSlot {
  task: () => Promise<unknown>;
  promise: Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

interface KeyState {
  pending: PendingSlot | null;
  groupKey: string;
}

interface SemaphoreWaiter {
  groupKey: string;
  grant: () => void;
}

/**
 * Concurrency-safe build queue with:
 * 1. Per-key mutual exclusion (never runs two builds for the same target simultaneously)
 * 2. Trailing coalescing (N concurrent requests arriving while a build is active share a single
 *    coalesced follow-up run executing the freshest task — at most 1 trailing run)
 * 3. Global semaphore + per-group (per-project) concurrency cap with non-head-of-line-blocking
 *    FIFO draining so a single busy project cannot starve other projects
 */
export class KeyedBuildQueue {
  private readonly maxConcurrent: number;
  private readonly maxConcurrentPerGroup: number;
  private readonly maxQueuedWaiters: number;
  private activeGlobal = 0;
  private readonly activeByGroup = new Map<string, number>();
  private readonly semaphoreWaiters: SemaphoreWaiter[] = [];
  private readonly keys = new Map<string, KeyState>();

  constructor(
    maxConcurrent = DEFAULT_MAX_CONCURRENT_COMPILES,
    maxConcurrentPerGroup = DEFAULT_MAX_CONCURRENT_COMPILES_PER_PROJECT,
    maxQueuedWaiters = MAX_QUEUED_WAITERS,
  ) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
    this.maxConcurrentPerGroup = Math.max(
      1,
      Math.min(this.maxConcurrent, Math.floor(maxConcurrentPerGroup)),
    );
    this.maxQueuedWaiters = Math.max(1, Math.floor(maxQueuedWaiters));
  }

  getMaxConcurrent(): number {
    return this.maxConcurrent;
  }

  getMaxConcurrentPerGroup(): number {
    return this.maxConcurrentPerGroup;
  }

  getActiveCount(): number {
    return this.activeGlobal;
  }

  getActiveCountForGroup(groupKey: string): number {
    return this.activeByGroup.get(groupKey) ?? 0;
  }

  getQueuedKeyCount(): number {
    return this.keys.size;
  }

  private canStartForGroup(groupKey: string): boolean {
    return (
      this.activeGlobal < this.maxConcurrent &&
      (this.activeByGroup.get(groupKey) ?? 0) < this.maxConcurrentPerGroup
    );
  }

  private acquireSemaphore(groupKey: string): Promise<void> {
    if (this.canStartForGroup(groupKey)) {
      this.activeGlobal += 1;
      this.activeByGroup.set(groupKey, (this.activeByGroup.get(groupKey) ?? 0) + 1);
      return Promise.resolve();
    }
    if (this.semaphoreWaiters.length >= this.maxQueuedWaiters) {
      return Promise.reject(
        new AppError(
          429,
          'compile_queue_full',
          'Server compile queue is full; please retry shortly.',
        ),
      );
    }
    return new Promise<void>((resolve) => {
      this.semaphoreWaiters.push({ groupKey, grant: resolve });
    });
  }

  private drain(): void {
    while (this.activeGlobal < this.maxConcurrent && this.semaphoreWaiters.length > 0) {
      const idx = this.semaphoreWaiters.findIndex(
        (waiter) => (this.activeByGroup.get(waiter.groupKey) ?? 0) < this.maxConcurrentPerGroup,
      );
      if (idx === -1) break;
      const [waiter] = this.semaphoreWaiters.splice(idx, 1);
      this.activeGlobal += 1;
      this.activeByGroup.set(
        waiter.groupKey,
        (this.activeByGroup.get(waiter.groupKey) ?? 0) + 1,
      );
      waiter.grant();
    }
  }

  private releaseSemaphore(groupKey: string): void {
    this.activeGlobal = Math.max(0, this.activeGlobal - 1);
    const remaining = Math.max(0, (this.activeByGroup.get(groupKey) ?? 0) - 1);
    if (remaining === 0) {
      this.activeByGroup.delete(groupKey);
    } else {
      this.activeByGroup.set(groupKey, remaining);
    }
    this.drain();
  }

  private async runWithSemaphore<T>(groupKey: string, task: () => Promise<T>): Promise<T> {
    await this.acquireSemaphore(groupKey);
    try {
      return await task();
    } finally {
      this.releaseSemaphore(groupKey);
    }
  }

  private drainTrailing(key: string, state: KeyState): void {
    const slot = state.pending;
    if (!slot) {
      this.keys.delete(key);
      return;
    }
    state.pending = null;
    this.runWithSemaphore(state.groupKey, slot.task).then(
      (result) => {
        slot.resolve(result);
        this.drainTrailing(key, state);
      },
      (err) => {
        slot.reject(err);
        this.drainTrailing(key, state);
      },
    );
  }

  enqueue<T>(key: string, task: () => Promise<T>, groupKey = key): Promise<T> {
    const existing = this.keys.get(key);
    if (!existing) {
      const state: KeyState = { pending: null, groupKey };
      this.keys.set(key, state);
      return new Promise<T>((resolve, reject) => {
        this.runWithSemaphore(groupKey, task).then(
          (result) => {
            resolve(result);
            this.drainTrailing(key, state);
          },
          (err) => {
            reject(err);
            this.drainTrailing(key, state);
          },
        );
      });
    }

    if (existing.pending) {
      // Coalesce into the single trailing run using the freshest task
      existing.pending.task = task;
      return existing.pending.promise as Promise<T>;
    }

    let resolvePending!: (value: unknown) => void;
    let rejectPending!: (reason: unknown) => void;
    const promise = new Promise<unknown>((resolve, reject) => {
      resolvePending = resolve;
      rejectPending = reject;
    });
    existing.pending = {
      task,
      promise,
      resolve: resolvePending,
      reject: rejectPending,
    };
    return promise as Promise<T>;
  }
}

// ============================================================================
// Path Safety & PDF Page Counting Helpers
// ============================================================================

export function resolveContainedPath(baseDir: string, relPath: string): string {
  if (!relPath || typeof relPath !== 'string' || relPath.includes('\0')) {
    throw new AppError(400, 'invalid_path', 'Invalid file path');
  }
  const normalized = relPath.replace(/\\/g, '/').trim();
  const rawSegments = normalized.split('/');
  if (
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    rawSegments.some((seg) => seg === '..' || seg.startsWith('-'))
  ) {
    throw new AppError(400, 'invalid_path', `Unsafe file path '${relPath}'`);
  }
  const cleanRel = normalized.replace(/^\.\/+/, '').replace(/\/+/g, '/');
  if (!cleanRel || cleanRel === '.') {
    throw new AppError(400, 'invalid_path', `Invalid empty file path '${relPath}'`);
  }
  if (isBlockedTexConfigFilename(cleanRel)) {
    throw new AppError(
      400,
      'invalid_path',
      `Blocked TeX configuration filename '${path.posix.basename(cleanRel)}' is not permitted`,
    );
  }

  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, cleanRel);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) {
    throw new AppError(400, 'invalid_path', `Path escapes compile sandbox: '${relPath}'`);
  }
  return resolvedTarget;
}

export function validateBuildId(buildId: string): string {
  if (!BUILD_ID_RE.test(buildId)) {
    throw new AppError(400, 'invalid_build_id', `Invalid build ID '${buildId}'`);
  }
  return buildId;
}

function extractMaxPagesCount(text: string): number {
  let maxCount = 0;
  const pagesRe = /\/Type\s*\/Pages\b[\s\S]{0,400}?\/Count\s+(\d+)/g;
  for (const m of text.matchAll(pagesRe)) {
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n) && n > maxCount) maxCount = n;
  }
  const countFirstRe = /\/Count\s+(\d+)[\s\S]{0,400}?\/Type\s*\/Pages\b/g;
  for (const m of text.matchAll(countFirstRe)) {
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n) && n > maxCount) maxCount = n;
  }
  return maxCount;
}

function countLeafPageObjects(text: string): number {
  const leafPageRe = /\/Type\s*\/Page(?![sA-Za-z0-9_])/g;
  let count = 0;
  for (const _ of text.matchAll(leafPageRe)) {
    count += 1;
  }
  return count;
}

function inflateObjStmStreams(pdfBuffer: Buffer): string[] {
  const inflatedTexts: string[] = [];
  let totalInflatedBytes = 0;
  const streamToken = Buffer.from('stream');
  const endstreamToken = Buffer.from('endstream');
  let searchOffset = 0;

  while (searchOffset < pdfBuffer.length && totalInflatedBytes < MAX_PDF_OBJSTM_CUMULATIVE_BYTES) {
    const streamIdx = pdfBuffer.indexOf(streamToken, searchOffset);
    if (streamIdx === -1) break;

    if (streamIdx >= 3 && pdfBuffer.subarray(streamIdx - 3, streamIdx).toString('latin1') === 'end') {
      searchOffset = streamIdx + streamToken.length;
      continue;
    }

    const afterKeyword = streamIdx + streamToken.length;
    const nextByte = pdfBuffer[afterKeyword];
    const nextNextByte = pdfBuffer[afterKeyword + 1];
    if (!(nextByte === 0x0a || (nextByte === 0x0d && nextNextByte === 0x0a))) {
      searchOffset = afterKeyword;
      continue;
    }

    const dataStart = nextByte === 0x0d ? afterKeyword + 2 : afterKeyword + 1;
    const endIdx = pdfBuffer.indexOf(endstreamToken, dataStart);
    if (endIdx === -1) break;

    const dictStart = Math.max(0, streamIdx - 512);
    const dictText = pdfBuffer.subarray(dictStart, streamIdx).toString('latin1');
    if (/\/Type\s*\/ObjStm\b|\/ObjStm\b/.test(dictText)) {
      let dataEnd = endIdx;
      if (dataEnd > dataStart && pdfBuffer[dataEnd - 1] === 0x0a) dataEnd -= 1;
      if (dataEnd > dataStart && pdfBuffer[dataEnd - 1] === 0x0d) dataEnd -= 1;

      const rawSlice = pdfBuffer.subarray(dataStart, dataEnd);
      const remainingBudget = Math.min(
        MAX_PDF_OBJSTM_INFLATE_BYTES,
        MAX_PDF_OBJSTM_CUMULATIVE_BYTES - totalInflatedBytes,
      );
      if (remainingBudget <= 0) break;
      try {
        const inflated = zlib.inflateSync(rawSlice, { maxOutputLength: remainingBudget });
        totalInflatedBytes += inflated.length;
        inflatedTexts.push(inflated.toString('latin1'));
      } catch {
        try {
          const inflated = zlib.inflateRawSync(rawSlice, { maxOutputLength: remainingBudget });
          totalInflatedBytes += inflated.length;
          inflatedTexts.push(inflated.toString('latin1'));
        } catch {
          // ignore unreadable or oversized streams
        }
      }
    }

    searchOffset = endIdx + endstreamToken.length;
  }

  return inflatedTexts;
}

export function countPdfPages(pdfBuffer: Buffer): number | null {
  if (!pdfBuffer || pdfBuffer.length < 8) return null;
  const text = pdfBuffer.toString('latin1');
  if (!text.startsWith('%PDF-')) return null;

  let maxPagesCount = extractMaxPagesCount(text);
  if (maxPagesCount > 0) return maxPagesCount;

  const objStmTexts = inflateObjStmStreams(pdfBuffer);
  let inflatedLeafPages = 0;
  for (const stmText of objStmTexts) {
    const count = extractMaxPagesCount(stmText);
    if (count > maxPagesCount) maxPagesCount = count;
    inflatedLeafPages += countLeafPageObjects(stmText);
  }
  if (maxPagesCount > 0) return maxPagesCount;

  const totalLeafPages = countLeafPageObjects(text) + inflatedLeafPages;
  return totalLeafPages > 0 ? totalLeafPages : null;
}

export function parsePageCountFromTexOutput(...outputs: Array<string | undefined>): number | null {
  let found: number | null = null;
  const re = /Output written on [^\n(]+\((\d+)\s+pages?\b/gi;
  for (const text of outputs) {
    if (!text) continue;
    for (const m of text.matchAll(re)) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n) && n >= 0) {
        found = n;
      }
    }
  }
  return found;
}

// ============================================================================
// TeX Engine Auto-Discovery (mirrors cli-daemon/src/compiler/env.ts)
// ============================================================================

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(dirPath);
    return st.isDirectory();
  } catch {
    return false;
  }
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const st = await fs.stat(filePath);
    if (!st.isFile()) return false;
    if (process.platform !== 'win32') {
      await fs.access(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

async function listSubdirBins(envsDir: string): Promise<string[]> {
  const out: string[] = [];
  try {
    const entries = await fs.readdir(envsDir, { withFileTypes: true });
    const names = entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => {
        const aTex = /tex|latex|tectonic/i.test(a) ? 0 : 1;
        const bTex = /tex|latex|tectonic/i.test(b) ? 0 : 1;
        return aTex - bTex || a.localeCompare(b);
      });
    for (const name of names) {
      const binDir = path.join(envsDir, name, 'bin');
      if (await isDirectory(binDir)) out.push(binDir);
    }
  } catch {
    // ignore
  }
  return out;
}

async function listTexLiveBinDirs(baseDir: string): Promise<string[]> {
  const out: string[] = [];
  try {
    const years = (await fs.readdir(baseDir, { withFileTypes: true }))
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a));
    for (const yr of years) {
      const binRoot = path.join(baseDir, yr, 'bin');
      try {
        const arches = await fs.readdir(binRoot, { withFileTypes: true });
        for (const arch of arches) {
          if (arch.isDirectory()) out.push(path.join(binRoot, arch.name));
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return out;
}

async function listTinyTexBinDirs(binRoot: string): Promise<string[]> {
  const out: string[] = [];
  try {
    const entries = await fs.readdir(binRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) out.push(path.join(binRoot, entry.name));
    }
  } catch {
    // ignore
  }
  return out;
}

async function discoverCandidateTexBinDirs(opts: {
  texBinDir?: string;
  envVars?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<{ explicitDirs: string[]; autoDirs: string[]; pathDirs: string[] }> {
  const envVars = opts.envVars ?? process.env;
  const home = opts.homeDir ?? os.homedir();
  const explicitRaw: string[] = [];

  if (opts.texBinDir && opts.texBinDir.trim()) {
    explicitRaw.push(path.resolve(opts.texBinDir.trim()));
  }
  if (envVars.COLATEX_TEX_BIN) {
    for (const entry of envVars.COLATEX_TEX_BIN.split(path.delimiter)) {
      const trimmed = entry.trim();
      if (trimmed) explicitRaw.push(path.resolve(trimmed));
    }
  }

  const seen = new Set<string>();
  const explicitDirs: string[] = [];
  for (const dir of explicitRaw) {
    if (!seen.has(dir) && (await isDirectory(dir))) {
      seen.add(dir);
      explicitDirs.push(dir);
    }
  }

  const pathDirs = (envVars.PATH ?? '').split(path.delimiter).filter(Boolean);

  const autoDirs: string[] = [];
  const addAuto = async (dir: string) => {
    const resolved = path.resolve(dir);
    if (!seen.has(resolved) && (await isDirectory(resolved))) {
      seen.add(resolved);
      autoDirs.push(resolved);
    }
  };

  for (const d of await listTexLiveBinDirs('/usr/local/texlive')) {
    await addAuto(d);
  }
  await addAuto('/Library/TeX/texbin');
  for (const d of await listTinyTexBinDirs(path.join(home, '.TinyTeX', 'bin'))) {
    await addAuto(d);
  }
  for (const d of await listTinyTexBinDirs(path.join(home, 'Library', 'TinyTeX', 'bin'))) {
    await addAuto(d);
  }

  if (envVars.CONDA_PREFIX) {
    await addAuto(path.join(envVars.CONDA_PREFIX, 'bin'));
  }

  const condaRoots = new Set<string>();
  if (envVars.MAMBA_ROOT_PREFIX) {
    condaRoots.add(path.resolve(envVars.MAMBA_ROOT_PREFIX));
  }
  condaRoots.add(path.join(home, 'micromamba'));
  condaRoots.add(path.join(home, 'miniconda3'));
  condaRoots.add(path.join(home, 'mambaforge'));
  condaRoots.add(path.join(home, 'miniforge3'));
  condaRoots.add(path.join(home, 'anaconda3'));

  for (const entry of pathDirs) {
    const normalized = entry.replace(/[\\/]+$/, '');
    if (path.basename(normalized) === 'condabin') {
      const parent = path.dirname(normalized);
      if (parent && parent !== normalized) {
        condaRoots.add(path.resolve(parent));
      }
    }
  }

  for (const root of condaRoots) {
    for (const envBin of await listSubdirBins(path.join(root, 'envs'))) {
      await addAuto(envBin);
    }
    await addAuto(path.join(root, 'bin'));
  }

  return { explicitDirs, autoDirs, pathDirs };
}

async function resolveBinaryInDirs(name: string, dirs: string[]): Promise<string | null> {
  const candidates =
    process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name] : [name];
  for (const dir of dirs) {
    for (const file of candidates) {
      const full = path.join(dir, file);
      if (await isExecutableFile(full)) return full;
    }
  }
  return null;
}

async function probeTexBinary(
  name: TexEngineBinary,
  dirs: { explicitDirs: string[]; pathDirs: string[]; autoDirs: string[] },
): Promise<{ available: boolean; commandPath: string; binDir: string | null; version: string | null }> {
  const args = name === 'latexmk' ? ['-v'] : ['--version'];

  const tryExec = async (cmd: string): Promise<string | null> => {
    try {
      const { stdout, stderr } = await execFileAsync(cmd, args, {
        timeout: 3000,
        maxBuffer: 256 * 1024,
      });
      const combined = `${stdout ?? ''}\n${stderr ?? ''}`;
      for (const line of combined.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) return trimmed.slice(0, 160);
      }
      return 'available';
    } catch {
      return null;
    }
  };

  if (dirs.explicitDirs.length > 0) {
    const found = await resolveBinaryInDirs(name, dirs.explicitDirs);
    if (found) {
      const ver = await tryExec(found);
      if (ver) return { available: true, commandPath: found, binDir: path.dirname(found), version: ver };
    }
  }

  const foundOnPath = await resolveBinaryInDirs(name, dirs.pathDirs);
  if (foundOnPath) {
    const ver = await tryExec(foundOnPath);
    if (ver) {
      return {
        available: true,
        commandPath: foundOnPath,
        binDir: path.dirname(foundOnPath),
        version: ver,
      };
    }
  } else {
    const ver = await tryExec(name);
    if (ver) return { available: true, commandPath: name, binDir: null, version: ver };
  }

  if (dirs.autoDirs.length > 0) {
    const foundAuto = await resolveBinaryInDirs(name, dirs.autoDirs);
    if (foundAuto) {
      const ver = await tryExec(foundAuto);
      if (ver) {
        return {
          available: true,
          commandPath: foundAuto,
          binDir: path.dirname(foundAuto),
          version: ver,
        };
      }
    }
  }

  return { available: false, commandPath: name, binDir: null, version: null };
}

const ABSOLUTE_POSIX_PATH_IN_VERSION_RE =
  /(^|[\s([{"':=])\/(?:[^\s)\]}"',;]+\/)+[^\s)\]}"',;]*/g;
const ABSOLUTE_WIN_PATH_IN_VERSION_RE =
  /(^|[\s([{"':=])[A-Za-z]:\\[^\s)\]}"',;]*/g;

/**
 * Sanitizes a TeX binary/driver version string into a clean single-line value (<= 160 chars)
 * with any accidental host filesystem paths stripped.
 */
export function sanitizeCompilerVersionString(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return null;
  const stripped = firstLine
    .replace(ABSOLUTE_POSIX_PATH_IN_VERSION_RE, '$1')
    .replace(ABSOLUTE_WIN_PATH_IN_VERSION_RE, '$1')
    .replace(/\(\s*\)/g, '')
    .replace(/\[\s*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return null;
  return stripped.slice(0, 160);
}

export function createDisabledCompilerEnvironment(
  compileTimeoutMs = DEFAULT_COMPILE_TIMEOUT_MS,
): ServerCompilerEnvironment {
  return {
    enabled: false,
    available: false,
    engine: null,
    binary: null,
    flavor: null,
    resolved_engine: null,
    engine_version: null,
    driver_version: null,
    available_engines: [],
    shell_escape: false,
    compile_timeout_ms: compileTimeoutMs,
  };
}

export async function discoverServerTexEngine(opts?: {
  texBinDir?: string;
  envVars?: NodeJS.ProcessEnv;
  homeDir?: string;
}): Promise<DiscoveredTexEngine | null> {
  const dirs = await discoverCandidateTexBinDirs({
    texBinDir: opts?.texBinDir,
    envVars: opts?.envVars,
    homeDir: opts?.homeDir,
  });

  // Never auto-select lualatex on Hub server-side compiles (Lua io.open/os.getenv sandbox escape risk)
  const binaries: Array<Exclude<TexEngineBinary, 'lualatex'>> = [
    'latexmk',
    'pdflatex',
    'xelatex',
    'tectonic',
  ];
  const results = await Promise.all(binaries.map((b) => probeTexBinary(b, dirs)));
  const byName = Object.fromEntries(binaries.map((b, i) => [b, results[i]])) as Record<
    Exclude<TexEngineBinary, 'lualatex'>,
    Awaited<ReturnType<typeof probeTexBinary>>
  >;
  const availableEngines: Array<{ name: TexEngineBinary; version: string | null }> = binaries
    .filter((b) => byName[b].available)
    .map((b) => ({
      name: b,
      version: sanitizeCompilerVersionString(byName[b].version),
    }));

  // Rank kpathsea-confined engines (`latexmk`/`pdflatex`/`xelatex`) ahead of `tectonic`
  if (byName.latexmk.available && byName.pdflatex.available) {
    return {
      binary: 'latexmk',
      commandPath: byName.latexmk.commandPath,
      resolvedEngine: 'pdflatex',
      flavor: 'pdflatex',
      binDir: byName.latexmk.binDir ?? byName.pdflatex.binDir,
      version: byName.latexmk.version,
      flavorVersion: byName.pdflatex.version,
      availableEngines,
    };
  }
  if (byName.latexmk.available && byName.xelatex.available) {
    return {
      binary: 'latexmk',
      commandPath: byName.latexmk.commandPath,
      resolvedEngine: 'xelatex',
      flavor: 'xelatex',
      binDir: byName.latexmk.binDir ?? byName.xelatex.binDir,
      version: byName.latexmk.version,
      flavorVersion: byName.xelatex.version,
      availableEngines,
    };
  }
  if (byName.pdflatex.available) {
    return {
      binary: 'pdflatex',
      commandPath: byName.pdflatex.commandPath,
      resolvedEngine: 'pdflatex',
      flavor: 'pdflatex',
      binDir: byName.pdflatex.binDir,
      version: byName.pdflatex.version,
      flavorVersion: byName.pdflatex.version,
      availableEngines,
    };
  }
  if (byName.xelatex.available) {
    return {
      binary: 'xelatex',
      commandPath: byName.xelatex.commandPath,
      resolvedEngine: 'xelatex',
      flavor: 'xelatex',
      binDir: byName.xelatex.binDir,
      version: byName.xelatex.version,
      flavorVersion: byName.xelatex.version,
      availableEngines,
    };
  }
  if (byName.latexmk.available) {
    return {
      binary: 'latexmk',
      commandPath: byName.latexmk.commandPath,
      resolvedEngine: 'pdflatex',
      flavor: 'pdflatex',
      binDir: byName.latexmk.binDir,
      version: byName.latexmk.version,
      flavorVersion: null,
      availableEngines,
    };
  }
  if (byName.tectonic.available) {
    return {
      binary: 'tectonic',
      commandPath: byName.tectonic.commandPath,
      resolvedEngine: 'tectonic',
      flavor: 'pdflatex',
      binDir: byName.tectonic.binDir,
      version: byName.tectonic.version,
      flavorVersion: byName.tectonic.version,
      availableEngines,
    };
  }

  return null;
}

// ============================================================================
// Secure Subprocess Runner (Always -no-shell-escape + Hard Timeout)
// ============================================================================

export function buildSecureTexArgs(
  engine: DiscoveredTexEngine,
  outDir: string,
  rootTex: string,
  opts?: { fastDraft?: boolean },
): string[] {
  const fastDraft = Boolean(opts?.fastDraft);
  const validatedEntry = validateTexEntrypointPath(rootTex);
  const safeEntryArg = `./${validatedEntry}`;

  if (engine.binary === 'latexmk') {
    if (fastDraft) {
      return [
        '-synctex=1',
        '-file-line-error',
        '-interaction=nonstopmode',
        '-no-shell-escape',
        `-output-directory=${outDir}`,
        safeEntryArg,
      ];
    }
    const modeFlag =
      engine.flavor === 'xelatex'
        ? '-xelatex'
        : engine.flavor === 'lualatex'
          ? '-lualatex'
          : '-pdf';
    return [
      '-norc',
      modeFlag,
      '-synctex=1',
      '-file-line-error',
      '-interaction=nonstopmode',
      '-recorder',
      '-no-shell-escape',
      `-outdir=${outDir}`,
      safeEntryArg,
    ];
  }

  if (engine.binary === 'tectonic') {
    const args = [
      '-X',
      'compile',
      safeEntryArg,
      '--untrusted',
      '--synctex',
      '--keep-logs',
      '--keep-intermediates',
    ];
    if (fastDraft) {
      args.push('--reruns', '0');
    }
    args.push('--outdir', outDir);
    return args;
  }

  return [
    '-synctex=1',
    '-file-line-error',
    '-interaction=nonstopmode',
    '-recorder',
    '-no-shell-escape',
    `-output-directory=${outDir}`,
    safeEntryArg,
  ];
}

function rootTexStem(rootTex: string): string {
  const parsed = path.posix.parse(rootTex.replace(/\\/g, '/'));
  return parsed.name || 'main';
}

async function resolveDirectFlavorCommand(engine: DiscoveredTexEngine): Promise<string> {
  if (engine.binDir) {
    const candidate = path.join(engine.binDir, engine.flavor);
    if (await pathExists(candidate)) return candidate;
  }
  return engine.flavor;
}

export const defaultServerCompileRunner: ServerCompileRunner = async (input) => {
  const { workDir, outDir, rootTex, entryTex = rootTex, fastDraft = false, engine, timeoutMs } =
    input;
  await fs.mkdir(outDir, { recursive: true });

  // Scrubbed minimal environment for TeX subprocesses (prevents leaking server secrets & enforces paranoid kpathsea I/O)
  const basePath = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  const pathEntries = basePath.split(path.delimiter).filter(Boolean);
  const effectivePath =
    engine.binDir && !pathEntries.includes(engine.binDir)
      ? `${engine.binDir}${path.delimiter}${basePath}`
      : basePath;
  const childEnv: NodeJS.ProcessEnv = {
    PATH: effectivePath,
    HOME: workDir,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'),
    TEXMFVAR: outDir,
    TEXMFCONFIG: outDir,
    openin_any: 'p',
    openout_any: 'p',
    shell_escape: 'f',
    TECTONIC_UNTRUSTED_MODE: '1',
    LANG: process.env.LANG || 'C.UTF-8',
  };

  // Clear stale PDF, SyncTeX, latexmk dependency database, and TeX log before spawning TeX so a
  // failed run cannot reuse stale outputs or cause latexmk to short-circuit without running pdflatex,
  // while keeping .aux/.bbl/.toc/.out intact for fast incremental cross-ref/BibTeX caching.
  const stem = rootTexStem(entryTex);
  const candidatePdf = path.join(outDir, `${stem}.pdf`);
  const candidateFdbLatexmk = path.join(outDir, `${stem}.fdb_latexmk`);
  const candidateLog = path.join(outDir, `${stem}.log`);
  const candidateBlg = path.join(outDir, `${stem}.blg`);
  const candidateSynctexGz = path.join(outDir, `${stem}.synctex.gz`);
  const candidateSynctexRaw = path.join(outDir, `${stem}.synctex`);
  await Promise.all([
    fs.rm(candidatePdf, { force: true }).catch(() => {}),
    fs.rm(candidateFdbLatexmk, { force: true }).catch(() => {}),
    fs.rm(candidateLog, { force: true }).catch(() => {}),
    fs.rm(candidateSynctexGz, { force: true }).catch(() => {}),
    fs.rm(candidateSynctexRaw, { force: true }).catch(() => {}),
  ]);

  const spawnTex = (command: string, args: string[]) =>
    new Promise<{ exitCode: number; timedOut: boolean; stdout: string; stderr: string; enoent: boolean }>(
      (resolve) => {
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let enoent = false;

        const isPosix = process.platform !== 'win32';
        const child = spawn(command, args, {
          cwd: workDir,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: isPosix,
        });

        const maxCapture = 512 * 1024;
        child.stdout.on('data', (chunk: Buffer) => {
          if (stdout.length < maxCapture) stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
          if (stderr.length < maxCapture) stderr += chunk.toString('utf8');
        });

        const killProcessGroup = (signal: NodeJS.Signals) => {
          if (isPosix && typeof child.pid === 'number') {
            try {
              process.kill(-child.pid, signal);
              return;
            } catch {
              // fallback to direct child signal
            }
          }
          try {
            child.kill(signal);
          } catch {
            // already exited
          }
        };

        let killEscalation: NodeJS.Timeout | null = null;
        const timeoutTimer = setTimeout(() => {
          timedOut = true;
          killProcessGroup('SIGTERM');
          killEscalation = setTimeout(() => {
            killProcessGroup('SIGKILL');
          }, 2_000);
          killEscalation.unref?.();
        }, timeoutMs);
        timeoutTimer.unref?.();

        const cleanupTimers = () => {
          clearTimeout(timeoutTimer);
          if (killEscalation) clearTimeout(killEscalation);
        };

        child.on('error', (err) => {
          cleanupTimers();
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            enoent = true;
          }
          stderr += `\nFailed to spawn TeX engine '${command}': ${err.message}`;
          resolve({ exitCode: 1, timedOut, stdout, stderr, enoent });
        });

        child.on('close', (code) => {
          cleanupTimers();
          resolve({
            exitCode: typeof code === 'number' ? code : timedOut ? 124 : 1,
            timedOut,
            stdout,
            stderr,
            enoent,
          });
        });
      },
    );

  let runCommand = engine.commandPath;
  let runArgs = buildSecureTexArgs(engine, outDir, entryTex, { fastDraft });
  if (engine.binary === 'latexmk' && fastDraft) {
    runCommand = await resolveDirectFlavorCommand(engine);
  }

  // Refuse running unsandboxed Tectonic unless explicitly opted in
  if (
    engine.binary === 'tectonic' &&
    !(input.bwrapPath && process.platform === 'linux') &&
    !input.allowUnsandboxedTectonic
  ) {
    throw new AppError(
      503,
      'tectonic_sandbox_required',
      'Refusing to execute Tectonic without Linux bubblewrap (bwrap) confinement.',
    );
  }

  // When running Tectonic on Linux with bubblewrap (`bwrap`), confine filesystem access to
  // `realWorkDir`, `realOutDir`, and an isolated per-project `realTectonicCacheDir` (mounted
  // inside writable `/tmp`), hiding `<realDataDir>/state.sqlite` & `repos/` and preventing
  // cross-project cache poisoning.
  if (engine.binary === 'tectonic' && input.bwrapPath && process.platform === 'linux') {
    const safeRealpath = async (p: string): Promise<string> => {
      const resolved = path.resolve(p);
      try {
        return await fs.realpath(resolved);
      } catch {
        return resolved;
      }
    };
    const tectonicCacheDir = path.resolve(
      input.tectonicCacheDir ?? path.join(workDir, '.tectonic-cache'),
    );
    await fs.mkdir(tectonicCacheDir, { recursive: true, mode: 0o700 }).catch(() => {});
    const [realWorkDir, realOutDir, realTectonicCacheDir, realDataDir, realHomeDir, realCommand] =
      await Promise.all([
        safeRealpath(workDir),
        safeRealpath(outDir),
        safeRealpath(tectonicCacheDir),
        input.dataDir ? safeRealpath(input.dataDir) : Promise.resolve(null),
        safeRealpath(os.homedir()),
        path.isAbsolute(runCommand) ? safeRealpath(runCommand) : Promise.resolve(runCommand),
      ]);
    const realRunArgs = buildSecureTexArgs(engine, realOutDir, entryTex, { fastDraft });
    runArgs = buildBwrapTectonicArgs({
      realWorkDir,
      realOutDir,
      realTectonicCacheDir,
      realDataDir,
      realHomeDir,
      command: realCommand,
      commandArgs: realRunArgs,
    });
    runCommand = input.bwrapPath;
  }

  let procResult = await spawnTex(runCommand, runArgs);
  if (procResult.enoent && engine.binary === 'latexmk' && fastDraft) {
    // Fallback cleanly to latexmk if the direct flavor binary was unavailable
    runCommand = engine.commandPath;
    runArgs = buildSecureTexArgs(engine, outDir, entryTex, { fastDraft: false });
    procResult = await spawnTex(runCommand, runArgs);
  }

  const { exitCode, timedOut, stdout, stderr } = procResult;
  const [hasPdf, hasLog, hasBlg, hasSynctexGz, hasSynctexRaw] = await Promise.all([
    pathExists(candidatePdf),
    pathExists(candidateLog),
    pathExists(candidateBlg),
    pathExists(candidateSynctexGz),
    pathExists(candidateSynctexRaw),
  ]);

  return {
    exitCode,
    timedOut,
    stdout,
    stderr,
    pdfPath: hasPdf ? candidatePdf : null,
    logPath: hasLog ? candidateLog : null,
    blgPath: hasBlg ? candidateBlg : null,
    synctexPath: hasSynctexGz
      ? candidateSynctexGz
      : hasSynctexRaw
        ? candidateSynctexRaw
        : null,
  };
};

// ============================================================================
// ServerCompiler Orchestrator
// ============================================================================

export class ServerCompiler {
  private readonly kernel: DomainKernel;
  private readonly dataDir: string;
  private readonly requestedCompileCacheDir?: string;
  private cacheRootDir: string;
  private readonly mode: ServerCompileMode;
  private readonly texBinDir?: string;
  private readonly compileTimeoutMs: number;
  private readonly compileRunner: ServerCompileRunner;
  private readonly hasCustomRunner: boolean;
  private readonly allowUnsandboxedTectonic: boolean;
  private readonly signedTokens: SignedTokenService;
  readonly queue: KeyedBuildQueue;

  private discoveredEngine: DiscoveredTexEngine | null = null;
  private bwrapPath: string | null = null;
  private initialized = false;
  private readonly activeCanonicalBuildByProject = new Map<string, string>();
  private readonly synctexCache = new Map<string, ServerSyncTeXIndex>();
  private readonly synctexInFlight = new Map<string, Promise<ServerSyncTeXIndex>>();
  private readonly buildCacheByProject = new Map<string, Map<string, CachedBuildEntry>>();

  constructor(kernel: DomainKernel, config: ServerCompilerConfig) {
    this.kernel = kernel;
    this.dataDir = path.resolve(config.dataDir);
    const trimmedCacheDir = config.compileCacheDir?.trim();
    this.requestedCompileCacheDir = trimmedCacheDir ? path.resolve(trimmedCacheDir) : undefined;
    this.cacheRootDir = this.requestedCompileCacheDir ?? path.join(this.dataDir, 'compile-cache');
    this.mode = config.mode ?? 'auto';
    this.texBinDir = config.texBinDir;
    this.compileTimeoutMs = config.compileTimeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS;
    this.hasCustomRunner = Boolean(config.compileRunner);
    this.allowUnsandboxedTectonic = Boolean(config.allowUnsandboxedTectonic);
    this.compileRunner = config.compileRunner ?? defaultServerCompileRunner;
    this.signedTokens = config.signedTokens ?? new SignedTokenService(config.pdfSigningSecret);
    this.queue = new KeyedBuildQueue(
      config.maxConcurrentCompiles ?? DEFAULT_MAX_CONCURRENT_COMPILES,
      config.maxConcurrentCompilesPerProject ?? DEFAULT_MAX_CONCURRENT_COMPILES_PER_PROJECT,
    );
  }

  getCacheRootDir(): string {
    return this.cacheRootDir;
  }

  getCompileTimeoutMs(): number {
    return this.compileTimeoutMs;
  }

  private async fallbackToSafeTempCacheDir(reason: string): Promise<string> {
    console.warn(
      `[ServerCompiler] Refusing unsafe compile cache directory '${this.cacheRootDir}' (${reason}); falling back to a fresh private 0700 directory in ${os.tmpdir()}.`,
    );
    const fallback = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-compile-safe-'));
    await fs.chmod(fallback, 0o700);
    this.cacheRootDir = fallback;
    return fallback;
  }

  private async hasUnsafeTmpAncestor(targetDir: string): Promise<string | null> {
    const resolvedTmp = path.resolve(os.tmpdir());
    const rel = path.relative(resolvedTmp, targetDir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return null;
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    const segments = rel.split(path.sep).filter(Boolean);
    let current = resolvedTmp;
    for (const seg of segments) {
      current = path.join(current, seg);
      try {
        const st = await fs.lstat(current);
        if (st.isSymbolicLink()) {
          return `path component '${current}' is a symbolic link`;
        }
        if (!st.isDirectory()) {
          return `path component '${current}' is not a directory`;
        }
        if (uid !== null && st.uid !== uid) {
          return `path component '${current}' is owned by uid ${st.uid}, expected ${uid}`;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          break;
        }
        return `failed to inspect '${current}': ${code ?? String(err)}`;
      }
    }
    return null;
  }

  private async createDirStepwiseNonRecursive(
    targetDir: string,
    uid: number | null,
  ): Promise<string | null> {
    // Try direct non-recursive mkdir first (the common case when parent already exists, e.g., `/tmp/colatex-compile-...`).
    try {
      await fs.mkdir(targetDir, { recursive: false, mode: 0o700 });
      return null;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return null;
      }
      if (code !== 'ENOENT') {
        return `mkdir failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    // Parent does not exist yet: walk segments from nearest existing ancestor, verifying each via lstat
    // and creating missing directories strictly with `{ recursive: false, mode: 0o700 }`.
    const missingStack: string[] = [];
    let cursor = targetDir;
    while (true) {
      missingStack.push(cursor);
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      try {
        const st = await fs.lstat(parent);
        if (st.isSymbolicLink()) {
          return `parent path '${parent}' is a symbolic link`;
        }
        if (!st.isDirectory()) {
          return `parent path '${parent}' is not a directory`;
        }
        const resolvedTmp = path.resolve(os.tmpdir());
        const relToTmp = path.relative(resolvedTmp, parent);
        const isStrictlyInsideTmp =
          Boolean(relToTmp) && !relToTmp.startsWith('..') && !path.isAbsolute(relToTmp);
        if (isStrictlyInsideTmp && uid !== null && st.uid !== uid) {
          return `parent path '${parent}' is owned by uid ${st.uid}, expected ${uid}`;
        }
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          cursor = parent;
          continue;
        }
        return `failed to inspect parent '${parent}': ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    while (missingStack.length > 0) {
      const segPath = missingStack.pop()!;
      try {
        await fs.mkdir(segPath, { recursive: false, mode: 0o700 });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') {
          return `mkdir '${segPath}' failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      try {
        const st = await fs.lstat(segPath);
        if (st.isSymbolicLink()) {
          return `path component '${segPath}' is a symbolic link`;
        }
        if (!st.isDirectory()) {
          return `path component '${segPath}' is not a directory`;
        }
        if (uid !== null && st.uid !== uid) {
          return `path component '${segPath}' is owned by uid ${st.uid}, expected ${uid}`;
        }
      } catch (err) {
        return `lstat '${segPath}' failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    return null;
  }

  /**
   * Ensures the compile cache root directory exists, is not a symlink, is owned by the current
   * POSIX user, and has strict `0o700` permissions (critical on shared Linux clusters when using
   * local `/tmp`). Uses TOCTOU-hardened non-recursive `mkdir` and always verifies `lstat`
   * (non-symlink, directory, uid) BEFORE calling `chmod(0o700)`. If a pre-existing custom cache
   * path fails any check, falls back cleanly to a fresh `fs.mkdtemp(..., 0o700)` directory
   * without touching the untrusted target.
   */
  async ensureSecureCacheRootDir(): Promise<string> {
    const target = this.cacheRootDir;
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;

    // Step 1: Check any existing ancestors strictly inside os.tmpdir() BEFORE creating anything
    const ancestorIssue = await this.hasUnsafeTmpAncestor(target);
    if (ancestorIssue) {
      return this.fallbackToSafeTempCacheDir(ancestorIssue);
    }

    // Step 2: Create non-recursively (handles EEXIST cleanly without following symlinks)
    const createIssue = await this.createDirStepwiseNonRecursive(target, uid);
    if (createIssue) {
      return this.fallbackToSafeTempCacheDir(createIssue);
    }

    // Step 3: ALWAYS lstat & verify non-symlink + directory + uid BEFORE calling chmod(0o700)
    try {
      const beforeChmod = await fs.lstat(target);
      if (beforeChmod.isSymbolicLink()) {
        return this.fallbackToSafeTempCacheDir('target is a symbolic link');
      }
      if (!beforeChmod.isDirectory()) {
        return this.fallbackToSafeTempCacheDir('target is not a directory');
      }
      if (uid !== null && beforeChmod.uid !== uid) {
        return this.fallbackToSafeTempCacheDir(
          `owned by uid ${beforeChmod.uid}, expected ${uid}`,
        );
      }

      await fs.chmod(target, 0o700);

      const afterChmod = await fs.lstat(target);
      if (afterChmod.isSymbolicLink()) {
        return this.fallbackToSafeTempCacheDir('target became a symbolic link');
      }
      if (!afterChmod.isDirectory()) {
        return this.fallbackToSafeTempCacheDir('target is not a directory after chmod');
      }
      if (uid !== null && afterChmod.uid !== uid) {
        return this.fallbackToSafeTempCacheDir(
          `owned by uid ${afterChmod.uid}, expected ${uid}`,
        );
      }
      return target;
    } catch (err) {
      return this.fallbackToSafeTempCacheDir(
        `verify/chmod failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Re-verifies `this.cacheRootDir` and its `/tmp` ancestors via non-symlink-following `lstat`
   * on every compile (catching mid-run `/tmp` cron pruning + symlink replacement attacks),
   * falling back cleanly via `ensureSecureCacheRootDir()` whenever any check fails.
   */
  private async verifyOrRecreateSecureCacheRootDir(): Promise<void> {
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    try {
      const ancestorIssue = await this.hasUnsafeTmpAncestor(this.cacheRootDir);
      if (!ancestorIssue) {
        const st = await fs.lstat(this.cacheRootDir);
        const isSecure =
          !st.isSymbolicLink() &&
          st.isDirectory() &&
          (uid === null || st.uid === uid) &&
          (process.platform === 'win32' || (st.mode & 0o077) === 0);
        if (isSecure) {
          return;
        }
      }
    } catch {
      // Missing or inaccessible — fall through to ensureSecureCacheRootDir()
    }
    await this.ensureSecureCacheRootDir();
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    if (this.mode === 'off') {
      this.discoveredEngine = null;
      return;
    }

    await this.ensureSecureCacheRootDir();

    if (this.hasCustomRunner) {
      this.discoveredEngine = {
        binary: 'tectonic',
        commandPath: 'tectonic',
        resolvedEngine: 'tectonic',
        flavor: 'pdflatex',
        binDir: null,
        version: 'mock-runner',
        flavorVersion: 'mock-runner',
        availableEngines: [{ name: 'tectonic', version: 'mock-runner' }],
      };
      return;
    }

    const discovered = await discoverServerTexEngine({ texBinDir: this.texBinDir });
    if (discovered?.binary === 'tectonic') {
      this.bwrapPath = await probeLinuxBwrap();
      if (!(this.bwrapPath && process.platform === 'linux') && !this.allowUnsandboxedTectonic) {
        console.warn(
          '[ServerCompiler] Refusing to auto-select unsandboxed Tectonic because Linux bubblewrap (bwrap) is unavailable. Install TeX Live (pdflatex/latexmk) or bubblewrap, or set allowUnsandboxedTectonic: true to opt in explicitly.',
        );
        this.discoveredEngine = null;
        return;
      }
    }
    this.discoveredEngine = discovered;
  }

  isEnabled(): boolean {
    return this.mode !== 'off';
  }

  isAvailable(): boolean {
    return this.isEnabled() && this.discoveredEngine !== null;
  }

  getEngineName(): string | null {
    if (!this.isAvailable() || !this.discoveredEngine) return null;
    return this.discoveredEngine.binary === 'latexmk'
      ? `latexmk (${this.discoveredEngine.flavor})`
      : this.discoveredEngine.binary;
  }

  getCompilerEnvironment(): ServerCompilerEnvironment {
    if (!this.isAvailable() || !this.discoveredEngine) {
      return {
        enabled: this.isEnabled(),
        available: false,
        engine: null,
        binary: null,
        flavor: null,
        resolved_engine: null,
        engine_version: null,
        driver_version: null,
        available_engines: [],
        shell_escape: false,
        compile_timeout_ms: this.compileTimeoutMs,
      };
    }

    const eng = this.discoveredEngine;
    const isLatexmk = eng.binary === 'latexmk';
    const engineVersion = sanitizeCompilerVersionString(
      isLatexmk ? (eng.flavorVersion ?? null) : eng.version,
    );
    const driverVersion = isLatexmk ? sanitizeCompilerVersionString(eng.version) : null;
    const rawAvailable = eng.availableEngines ?? [{ name: eng.binary, version: eng.version }];
    const availableEngines = rawAvailable.map((item) => ({
      name: item.name,
      version: sanitizeCompilerVersionString(item.version),
    }));

    return {
      enabled: this.isEnabled(),
      available: true,
      engine: this.getEngineName(),
      binary: eng.binary,
      flavor: eng.flavor,
      resolved_engine: eng.resolvedEngine,
      engine_version: engineVersion,
      driver_version: driverVersion,
      available_engines: availableEngines,
      shell_escape: false,
      compile_timeout_ms: this.compileTimeoutMs,
    };
  }

  getStartupSummary(): string {
    if (!this.isEnabled()) return 'disabled';
    if (!this.discoveredEngine) return 'unavailable (no TeX engine found)';
    if (this.discoveredEngine.binary === 'tectonic') {
      return `enabled (tectonic, sandbox: ${this.bwrapPath ? 'bwrap' : 'pre-scan only'})`;
    }
    return `enabled (${this.getEngineName()})`;
  }

  getStartupWarning(): string | null {
    if (!this.isAvailable() || !this.discoveredEngine) return null;
    if (this.discoveredEngine.binary === 'tectonic' && !this.bwrapPath && !this.hasCustomRunner) {
      return 'WARNING: Server-side compilation is using unsandboxed Tectonic (bubblewrap `bwrap` not available). Tectonic ignores kpathsea openin_any=p; for multi-user or non-loopback deployments, install pdflatex/latexmk or bubblewrap (`bwrap`), or disable server compile (`--no-server-compile`).';
    }
    return null;
  }

  private assertAvailable(): DiscoveredTexEngine {
    if (!this.isEnabled()) {
      throw new AppError(
        503,
        'server_compile_unavailable',
        'Hub server-side compilation is disabled by configuration.',
      );
    }
    if (!this.discoveredEngine) {
      throw new AppError(
        503,
        'server_compile_unavailable',
        'Hub server-side compilation is unavailable: no TeX engine (latexmk, pdflatex, xelatex, lualatex, tectonic) was found on the server.',
      );
    }
    return this.discoveredEngine;
  }

  private getProjectBuildsDir(projectId: string): string {
    return resolveContainedPath(this.cacheRootDir, `${projectId}/builds`);
  }

  private getBuildPdfFilePath(projectId: string, buildId: string): string {
    const safeBuildId = validateBuildId(buildId);
    return path.join(this.getProjectBuildsDir(projectId), `${safeBuildId}.pdf`);
  }

  private getBuildSynctexFilePath(projectId: string, buildId: string): string {
    const safeBuildId = validateBuildId(buildId);
    return path.join(this.getProjectBuildsDir(projectId), `${safeBuildId}.synctex.gz`);
  }

  private getProjectCacheIndexPath(projectId: string): string {
    return resolveContainedPath(this.cacheRootDir, `${projectId}/${CACHE_INDEX_FILENAME}`);
  }

  private setProjectCacheEntry(
    cache: Map<string, CachedBuildEntry>,
    cacheKey: string,
    entry: CachedBuildEntry,
  ): void {
    // Refresh LRU position and cap per-project build cache entries
    cache.delete(cacheKey);
    cache.set(cacheKey, entry);
    while (cache.size > MAX_CACHE_ENTRIES_PER_PROJECT) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }

  private async getProjectBuildCache(projectId: string): Promise<Map<string, CachedBuildEntry>> {
    let cache = this.buildCacheByProject.get(projectId);
    if (cache) {
      // Refresh project LRU order
      this.buildCacheByProject.delete(projectId);
      this.buildCacheByProject.set(projectId, cache);
      return cache;
    }

    cache = new Map<string, CachedBuildEntry>();
    const indexPath = this.getProjectCacheIndexPath(projectId);
    try {
      const raw = await fs.readFile(indexPath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, CachedBuildEntry>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [hash, entry] of Object.entries(parsed)) {
          if (entry && typeof entry.build_id === 'string' && typeof entry.pdf_url === 'string') {
            this.setProjectCacheEntry(cache, hash, entry);
          }
        }
      }
    } catch {
      // Cache index does not exist yet
    }
    this.buildCacheByProject.set(projectId, cache);
    while (this.buildCacheByProject.size > MAX_CACHED_PROJECTS) {
      const oldestProjectId = this.buildCacheByProject.keys().next().value;
      if (oldestProjectId === undefined) break;
      this.buildCacheByProject.delete(oldestProjectId);
    }
    return cache;
  }

  private async persistProjectBuildCache(
    projectId: string,
    cache: Map<string, CachedBuildEntry>,
  ): Promise<void> {
    const indexPath = this.getProjectCacheIndexPath(projectId);
    await fs.mkdir(path.dirname(indexPath), { recursive: true });
    const obj: Record<string, CachedBuildEntry> = {};
    for (const [hash, entry] of cache.entries()) {
      obj[hash] = entry;
    }
    const tmpPath = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(obj, null, 2), 'utf8');
    await fs.rename(tmpPath, indexPath);
  }

  private resolveActiveBuildId(projectId: string, latestCanonical: CompileReport | null): string | null {
    const cached = this.activeCanonicalBuildByProject.get(projectId);
    if (cached && existsSync(this.getBuildPdfFilePath(projectId, cached))) {
      return cached;
    }
    if (
      latestCanonical &&
      BUILD_ID_RE.test(latestCanonical.build_id) &&
      existsSync(this.getBuildPdfFilePath(projectId, latestCanonical.build_id))
    ) {
      this.activeCanonicalBuildByProject.set(projectId, latestCanonical.build_id);
      return latestCanonical.build_id;
    }
    return null;
  }

  getStatus(ctx: AuthContext, projectId: string): ServerCompileStatus {
    this.kernel.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'compile.status',
    });

    const latestCanonical = this.kernel.sqlite.getLatestCompileReport(projectId, {
      canonicalOnly: true,
    });
    const activeBuildId = this.resolveActiveBuildId(projectId, latestCanonical);

    const env = this.getCompilerEnvironment();

    return {
      enabled: env.enabled,
      available: env.available,
      engine: env.engine,
      engine_version: env.engine_version,
      driver_version: env.driver_version,
      active_build_id: activeBuildId,
      latest_report: latestCanonical,
      active_jobs: this.queue.getActiveCount(),
    };
  }

  private resolveRootTexPath(projectId: string, textFiles: Record<string, string>): string {
    const project = this.kernel.sqlite.getProjectById(projectId);
    if (project?.root_tex_file_id) {
      const rootDoc = this.kernel.sqlite.getDocumentFileById(projectId, project.root_tex_file_id);
      if (rootDoc && !rootDoc.deleted_at && Object.prototype.hasOwnProperty.call(textFiles, rootDoc.path)) {
        return rootDoc.path;
      }
    }
    if (Object.prototype.hasOwnProperty.call(textFiles, 'main.tex')) {
      return 'main.tex';
    }
    const firstTex = Object.keys(textFiles)
      .sort()
      .find((p) => p.toLowerCase().endsWith('.tex'));
    if (!firstTex) {
      throw new AppError(
        400,
        'no_tex_entrypoint',
        'Project contains no .tex entrypoint to compile.',
      );
    }
    return firstTex;
  }

  private async materializeWorkspace(
    workDir: string,
    outDir: string,
    textFiles: Record<string, string>,
    binaryHashes: Record<string, string>,
  ): Promise<void> {
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(outDir, { recursive: true });

    const manifestPath = path.join(workDir, MANIFEST_FILENAME);
    const legacyManifestPath = path.join(workDir, LEGACY_MANIFEST_FILENAME);
    const prevHashes: Record<string, string> = {};

    const readManifestFile = async (p: string): Promise<boolean> => {
      try {
        const raw = await fs.readFile(p, 'utf8');
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          // Graceful migration from legacy `string[]` manifest format
          for (const item of parsed) {
            if (typeof item === 'string') prevHashes[item] = '';
          }
          return true;
        }
        if (parsed && typeof parsed === 'object') {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (typeof v === 'string') prevHashes[k] = v;
          }
          return true;
        }
      } catch {
        return false;
      }
      return false;
    };

    if (!(await readManifestFile(manifestPath))) {
      await readManifestFile(legacyManifestPath);
    }

    const desiredHashes: Record<string, string> = {};
    const pendingWrites: Array<{
      relPath: string;
      target: string;
      kind: 'text' | 'binary';
      text?: string;
      blobSha?: string;
    }> = [];

    for (const [relPath, text] of Object.entries(textFiles)) {
      if (isBlockedTexConfigFilename(relPath)) {
        throw new AppError(
          400,
          'invalid_path',
          `Blocked TeX configuration filename '${path.posix.basename(relPath)}' cannot be materialized`,
        );
      }
      const target = resolveContainedPath(workDir, relPath);
      const hash = sha256Text(text);
      desiredHashes[relPath] = hash;
      if (prevHashes[relPath] === hash && (await pathExists(target))) {
        // Zero-I/O skip: unchanged text file preserves mtime for incremental TeX builds
        continue;
      }
      pendingWrites.push({ relPath, target, kind: 'text', text });
    }

    for (const [relPath, blobSha] of Object.entries(binaryHashes)) {
      if (isBlockedTexConfigFilename(relPath)) {
        throw new AppError(
          400,
          'invalid_path',
          `Blocked TeX configuration filename '${path.posix.basename(relPath)}' cannot be materialized`,
        );
      }
      const target = resolveContainedPath(workDir, relPath);
      const normalizedSha = blobSha.toLowerCase();
      desiredHashes[relPath] = normalizedSha;
      if (prevHashes[relPath] === normalizedSha && (await pathExists(target))) {
        // Zero-I/O skip: never reads unchanged binary blob from BlobStore and preserves mtime!
        continue;
      }
      pendingWrites.push({ relPath, target, kind: 'binary', blobSha: normalizedSha });
    }

    // Remove previously materialized source files that were deleted, without touching `build/` cache
    const removals: string[] = [];
    for (const oldRel of Object.keys(prevHashes)) {
      if (Object.prototype.hasOwnProperty.call(desiredHashes, oldRel)) continue;
      removals.push(oldRel);
    }
    if (removals.length > 0) {
      await Promise.all(
        removals.map(async (oldRel) => {
          try {
            const target = resolveContainedPath(workDir, oldRel);
            await fs.rm(target, { force: true });
          } catch {
            // ignore stale/unsafe old entry
          }
        }),
      );
    }

    // Write only genuinely changed files concurrently with bounded parallelism
    for (let i = 0; i < pendingWrites.length; i += MATERIALIZE_CONCURRENCY) {
      const batch = pendingWrites.slice(i, i + MATERIALIZE_CONCURRENCY);
      await Promise.all(
        batch.map(async (item) => {
          await fs.mkdir(path.dirname(item.target), { recursive: true });
          if (item.kind === 'text') {
            await fs.writeFile(item.target, Buffer.from(item.text ?? '', 'utf8'));
          } else if (item.blobSha) {
            const buf = await this.kernel.blobs.get(item.blobSha);
            if (buf) {
              await fs.writeFile(item.target, buf);
            } else {
              delete desiredHashes[item.relPath];
            }
          }
        }),
      );
    }

    await fs.writeFile(manifestPath, JSON.stringify(desiredHashes, null, 2), 'utf8');
    if (await pathExists(legacyManifestPath)) {
      await fs.rm(legacyManifestPath, { force: true }).catch(() => {});
    }
  }

  private async persistImmutableArtifacts(
    projectId: string,
    buildId: string,
    pdfPath: string | null,
    synctexPath: string | null,
  ): Promise<{ pdfSaved: boolean; finalPdfPath: string | null; synctexSaved: boolean }> {
    const buildsDir = this.getProjectBuildsDir(projectId);
    await fs.mkdir(buildsDir, { recursive: true });

    let pdfSaved = false;
    let finalPdfPath: string | null = null;
    if (pdfPath) {
      const pdfStat = await fs.lstat(pdfPath).catch(() => null);
      if (pdfStat && pdfStat.isFile() && !pdfStat.isSymbolicLink()) {
        const finalPdf = this.getBuildPdfFilePath(projectId, buildId);
        const tmpPdf = `${finalPdf}.${process.pid}.${Date.now()}.tmp`;
        // Zero-RAM-buffering copy + atomic rename (avoids 10-50 MB JS heap spikes per compile)
        await fs.copyFile(pdfPath, tmpPdf);
        await fs.rename(tmpPdf, finalPdf);
        pdfSaved = true;
        finalPdfPath = finalPdf;
      }
    }

    let synctexSaved = false;
    if (synctexPath) {
      const syncStat = await fs.lstat(synctexPath).catch(() => null);
      if (
        syncStat &&
        syncStat.isFile() &&
        !syncStat.isSymbolicLink() &&
        syncStat.size <= MAX_SYNCTEX_ARTIFACT_BYTES
      ) {
        const rawSynctex = await fs.readFile(synctexPath);
        const isGzip = rawSynctex.length >= 2 && rawSynctex[0] === 0x1f && rawSynctex[1] === 0x8b;
        const gzBuffer = isGzip ? rawSynctex : ((await gzipAsync(rawSynctex)) as Buffer);
        const finalSynctex = this.getBuildSynctexFilePath(projectId, buildId);
        const tmpSynctex = `${finalSynctex}.${process.pid}.${Date.now()}.tmp`;
        await fs.writeFile(tmpSynctex, gzBuffer);
        await fs.rename(tmpSynctex, finalSynctex);
        synctexSaved = true;
      }
    }

    if (pdfSaved) {
      await this.pruneOldBuildArtifacts(projectId);
    }

    return { pdfSaved, finalPdfPath, synctexSaved };
  }

  private async pruneOldBuildArtifacts(projectId: string): Promise<void> {
    const buildsDir = this.getProjectBuildsDir(projectId);
    let entries: string[];
    try {
      entries = await fs.readdir(buildsDir);
    } catch {
      return;
    }

    const pdfBuilds: Array<{ buildId: string; mtimeMs: number }> = [];
    for (const name of entries) {
      if (!name.endsWith('.pdf')) continue;
      const buildId = name.slice(0, -'.pdf'.length);
      try {
        const st = await fs.stat(path.join(buildsDir, name));
        pdfBuilds.push({ buildId, mtimeMs: st.mtimeMs });
      } catch {
        // ignore racing deletion
      }
    }

    if (pdfBuilds.length <= MAX_RETAINED_BUILDS_PER_PROJECT) return;

    // Sort newest first; keep the latest N builds
    pdfBuilds.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const toRemove = pdfBuilds.slice(MAX_RETAINED_BUILDS_PER_PROJECT);
    const removedIds = new Set<string>();
    for (const item of toRemove) {
      removedIds.add(item.buildId);
      this.synctexCache.delete(`${projectId}:${item.buildId}`);
      await fs.rm(path.join(buildsDir, `${item.buildId}.pdf`), { force: true }).catch(() => {});
      await fs
        .rm(path.join(buildsDir, `${item.buildId}.synctex.gz`), { force: true })
        .catch(() => {});
    }

    if (removedIds.size > 0) {
      const cache = await this.getProjectBuildCache(projectId);
      let cacheMutated = false;
      for (const [hash, entry] of cache.entries()) {
        if (removedIds.has(entry.build_id)) {
          cache.delete(hash);
          cacheMutated = true;
        }
      }
      if (cacheMutated) {
        await this.persistProjectBuildCache(projectId, cache);
      }
    }
  }

  private buildFileIdByPath(projectId: string): Record<string, string> {
    const map: Record<string, string> = {};
    for (const f of this.kernel.sqlite.listDocumentFiles(projectId, false)) {
      map[f.path] = f.id;
    }
    return map;
  }

  private async runBuildAndRecord(params: {
    ctx: AuthContext;
    projectId: string;
    workDir: string;
    outDir: string;
    textFiles: Record<string, string>;
    binaryHashes: Record<string, string>;
    target: CompileReport['target'];
    engine: DiscoveredTexEngine;
    baseCanonicalReport?: CompileReport | null;
    options?: ServerCompileOptions;
  }): Promise<ServerCompileResult> {
    const {
      ctx,
      projectId,
      workDir,
      outDir,
      textFiles,
      binaryHashes,
      target,
      engine,
      baseCanonicalReport,
      options,
    } = params;

    const fastDraft = Boolean(options?.fastDraft);
    const force = Boolean(options?.force);

    const rootTex = validateTexEntrypointPath(this.resolveRootTexPath(projectId, textFiles));
    resolveContainedPath(workDir, rootTex);

    if (engine.binary === 'tectonic') {
      if (
        !this.hasCustomRunner &&
        !(this.bwrapPath && process.platform === 'linux') &&
        !this.allowUnsandboxedTectonic
      ) {
        throw new AppError(
          503,
          'tectonic_sandbox_required',
          'Refusing to execute Tectonic without Linux bubblewrap (bwrap) confinement.',
        );
      }
      scanTexForUnsafeTectonicDirectives(textFiles, {
        sandboxed: Boolean(this.bwrapPath && process.platform === 'linux'),
        binaryPaths: Object.keys(binaryHashes),
      });
    }

    const engineKey = `${engine.binary}:${engine.resolvedEngine}:${engine.flavor}`;
    const inputHash = computeBuildInputHash({
      engine: engineKey,
      rootTex,
      fastDraft,
      textFiles,
      binaryHashes,
    });

    // Scope build cache by target kind/proposal and exclude `owner_staged` proposals from shared
    // cache so private builds can never poison canonical builds or leak proposal IDs/PDFs.
    const targetProposal =
      target.kind === 'proposal' && target.proposal_id
        ? this.kernel.sqlite.getProposalById(projectId, target.proposal_id)
        : null;
    const isPrivateProposal =
      target.kind === 'proposal' && targetProposal?.visibility === 'owner_staged';
    const cacheKey =
      target.kind === 'canonical'
        ? `canonical:${inputHash}`
        : `proposal:${target.proposal_id ?? 'unknown'}:${inputHash}`;

    // O(1) Content-addressable build cache lookup (zero disk materialization, zero TeX spawn!)
    const projectCache = await this.getProjectBuildCache(projectId);
    if (!force && !isPrivateProposal) {
      const cachedEntry = projectCache.get(cacheKey);
      if (cachedEntry && (await pathExists(this.getBuildPdfFilePath(projectId, cachedEntry.build_id)))) {
        if (target.kind === 'canonical') {
          this.activeCanonicalBuildByProject.set(projectId, cachedEntry.build_id);
        } else if (targetProposal) {
          const desiredStatus: 'pass' | 'warn' | 'fail' =
            cachedEntry.report.status === 'failed'
              ? 'fail'
              : cachedEntry.report.status === 'warnings'
                ? 'warn'
                : 'pass';
          if (targetProposal.verification_badges.compile_status !== desiredStatus) {
            this.kernel.sqlite.updateProposal(projectId, targetProposal.id, {
              verification_badges: {
                ...targetProposal.verification_badges,
                compile_status: desiredStatus,
              },
            });
          }
        }
        return {
          build_id: cachedEntry.build_id,
          report: {
            ...cachedEntry.report,
            duration_ms: 0,
          },
          pdf_url: cachedEntry.pdf_url,
          cached: true,
        };
      }
    }

    await this.materializeWorkspace(workDir, outDir, textFiles, binaryHashes);
    const buildId = createPrefixedId('bld');
    const startedAt = Date.now();

    // Clear stale PDF, SyncTeX, latexmk .fdb_latexmk, and .log in sibling outDir before invoking
    // custom or default compile runner (keeping .aux/.bbl/.toc/.out intact when !force so incremental
    // BibTeX/cross-ref caching stays fast while ensuring latexmk never short-circuits on a cleared PDF).
    const entryStem = rootTexStem(fastDraft ? DRAFT_ENTRY_FILENAME : rootTex);
    await Promise.all([
      fs.rm(path.join(outDir, `${entryStem}.pdf`), { force: true }).catch(() => {}),
      fs.rm(path.join(outDir, `${entryStem}.fdb_latexmk`), { force: true }).catch(() => {}),
      fs.rm(path.join(outDir, `${entryStem}.log`), { force: true }).catch(() => {}),
      fs.rm(path.join(outDir, `${entryStem}.synctex.gz`), { force: true }).catch(() => {}),
      fs.rm(path.join(outDir, `${entryStem}.synctex`), { force: true }).catch(() => {}),
      ...(force ? [purgeTransientTexAuxFiles(outDir)] : []),
    ]);

    const draftEntryPath = path.join(workDir, DRAFT_ENTRY_FILENAME);
    let entryTex = rootTex;
    if (fastDraft) {
      const safeRootForInput = rootTex.replace(/[{}\r\n]/g, '');
      await fs.writeFile(
        draftEntryPath,
        `\\PassOptionsToPackage{draft}{graphicx}\n\\input{${safeRootForInput}}\n`,
        'utf8',
      );
      entryTex = DRAFT_ENTRY_FILENAME;
    } else if (await pathExists(draftEntryPath)) {
      await fs.rm(draftEntryPath, { force: true }).catch(() => {});
    }

    const projectTectonicCacheDir = resolveContainedPath(
      this.cacheRootDir,
      target.kind === 'proposal'
        ? path.posix.join(projectId, 'proposals-cache', target.proposal_id, 'tectonic-cache')
        : path.posix.join(projectId, 'tectonic-cache'),
    );
    let runResult: ServerCompileRunnerOutput;
    try {
      runResult = await this.compileRunner({
        workDir,
        outDir,
        rootTex,
        entryTex,
        fastDraft,
        engine,
        timeoutMs: this.compileTimeoutMs,
        dataDir: this.dataDir,
        bwrapPath: this.bwrapPath,
        tectonicCacheDir: projectTectonicCacheDir,
        allowUnsandboxedTectonic: this.allowUnsandboxedTectonic,
      });
    } finally {
      if (fastDraft) {
        await fs.rm(draftEntryPath, { force: true }).catch(() => {});
      }
    }
    const durationMs = Math.max(0, Date.now() - startedAt);

    const { pdfSaved, finalPdfPath } = await this.persistImmutableArtifacts(
      projectId,
      buildId,
      runResult.pdfPath,
      runResult.synctexPath,
    );

    const [texLog, blgLog] = await Promise.all([
      runResult.logPath && (await pathExists(runResult.logPath))
        ? readFileHeadUtf8(runResult.logPath, MAX_TEX_LOG_READ_BYTES)
        : Promise.resolve(''),
      runResult.blgPath && (await pathExists(runResult.blgPath))
        ? readFileHeadUtf8(runResult.blgPath, MAX_TEX_LOG_READ_BYTES)
        : Promise.resolve(''),
    ]);

    if (runResult.timedOut) {
      // Purge truncated/corrupt TeX aux files after reading logs so the next compile starts clean
      await purgeTransientTexAuxFiles(outDir);
    }

    const fileIdByPath = this.buildFileIdByPath(projectId);
    const diagnostics: CompileDiagnostic[] = parseCompileLogs({
      texLog: texLog || runResult.stdout,
      blgLog: blgLog || undefined,
      texOptions: {
        rootDir: workDir,
        defaultPath: rootTex,
        fileIdByPath,
      },
    });

    if (runResult.timedOut) {
      const hasPriorTexError = diagnostics.some((d) => d.severity === 'error');
      const hint = hasPriorTexError
        ? 'TeX hit an error before timing out and may have entered an infinite macro loop (common causes include revtex4-2 + modern array package conflicts or unclosed macros). Fix the TeX error listed below first, then recompile.'
        : 'Check for infinite TeX macro loops or oversized/unoptimized figures, or retry with Draft mode or Force Recompile.';
      diagnostics.unshift({
        id: `diag_${createHash('sha256').update(`timeout:${buildId}`).digest('hex').slice(0, 12)}`,
        severity: 'error',
        source: engine.binary === 'latexmk' ? 'latexmk' : 'tex',
        file_id: fileIdByPath[rootTex] ?? null,
        path: rootTex,
        line: null,
        column: null,
        anchor_relpos: null,
        message: `Compilation timed out after ${Math.round(this.compileTimeoutMs / 1000)}s.`,
        raw_excerpt: runResult.stderr.slice(0, 600),
        hint,
      });
    } else if ((runResult.exitCode !== 0 || !pdfSaved) && !diagnostics.some((d) => d.severity === 'error')) {
      const excerpt = (runResult.stderr || runResult.stdout || texLog).trim().slice(0, 600);
      diagnostics.unshift({
        id: `diag_${createHash('sha256').update(`exit:${runResult.exitCode}:${excerpt}`).digest('hex').slice(0, 12)}`,
        severity: 'error',
        source: engine.binary === 'latexmk' ? 'latexmk' : 'tex',
        file_id: fileIdByPath[rootTex] ?? null,
        path: rootTex,
        line: null,
        column: null,
        anchor_relpos: null,
        message:
          excerpt.split(/\r?\n/)[0]?.slice(0, 240) ||
          `TeX compilation failed with exit code ${runResult.exitCode}.`,
        raw_excerpt: excerpt,
      });
    }

    const pageCount =
      parsePageCountFromTexOutput(texLog, runResult.stdout, runResult.stderr) ??
      (finalPdfPath ? await countPdfPagesFromFile(finalPdfPath) : null);

    const hasError =
      runResult.timedOut ||
      runResult.exitCode !== 0 ||
      !pdfSaved ||
      diagnostics.some((d) => d.severity === 'error');
    const hasWarning = diagnostics.some((d) => d.severity === 'warning');
    const status: CompileStatus = hasError ? 'failed' : hasWarning ? 'warnings' : 'success';

    const pdfUrl = `/api/v1/projects/${encodeURIComponent(projectId)}/compile/builds/${encodeURIComponent(buildId)}/output.pdf`;

    const pageCountDelta =
      target.kind === 'proposal' &&
      pageCount !== null &&
      baseCanonicalReport?.page_count != null
        ? pageCount - baseCanonicalReport.page_count
        : undefined;

    const report = this.kernel.publishCompileReport(
      ctx,
      projectId,
      {
        build_id: buildId,
        project_id: projectId,
        target,
        engine: engine.resolvedEngine,
        status,
        duration_ms: durationMs,
        page_count: pageCount,
        ...(target.kind === 'proposal' && baseCanonicalReport
          ? { base_build_id: baseCanonicalReport.build_id }
          : {}),
        ...(pageCountDelta !== undefined ? { page_count_delta: pageCountDelta } : {}),
        ...(pdfSaved ? { pdf_url: pdfUrl } : {}),
        diagnostics,
      },
      { internalServerCompile: true },
    );

    if (target.kind === 'canonical' && pdfSaved) {
      this.activeCanonicalBuildByProject.set(projectId, buildId);
    }

    if (pdfSaved && status !== 'failed' && !isPrivateProposal) {
      this.setProjectCacheEntry(projectCache, cacheKey, {
        build_id: buildId,
        report,
        pdf_url: pdfUrl,
        cached_at: new Date().toISOString(),
      });
      await this.persistProjectBuildCache(projectId, projectCache);
    }

    return {
      build_id: buildId,
      report,
      pdf_url: pdfSaved ? pdfUrl : '',
      cached: false,
    };
  }

  async compileCanonical(
    ctx: AuthContext,
    projectId: string,
    options?: ServerCompileOptions,
  ): Promise<ServerCompileResult> {
    const isForced = Boolean(options?.force);
    this.kernel.middleware.authorize(ctx, projectId, {
      requiredCapability: isForced
        ? ctx.principal.kind === 'human'
          ? 'co-editor'
          : 'proposer'
        : 'observer',
      isWrite: isForced,
      enforcePause: true,
      action: 'compile.canonical',
    });
    const engine = this.assertAvailable();

    return this.queue.enqueue(`canonical:${projectId}`, async () => {
      await this.verifyOrRecreateSecureCacheRootDir();
      const workDir = resolveContainedPath(this.cacheRootDir, `${projectId}/canonical`);
      const outDir = resolveContainedPath(this.cacheRootDir, `${projectId}/canonical-out`);
      const textFiles = this.kernel.crdt.readAllCanonicalTextFiles(projectId);
      const binaryHashes: Record<string, string> = {};
      for (const f of this.kernel.sqlite.listDocumentFiles(projectId, false)) {
        if (f.kind === 'binary' && f.blob_sha256) {
          binaryHashes[f.path] = f.blob_sha256;
        }
      }

      const project = this.kernel.sqlite.getProjectById(projectId);
      const headRev = project?.head_revision_id
        ? this.kernel.sqlite.getRevisionById(projectId, project.head_revision_id)
        : null;

      return this.runBuildAndRecord({
        ctx,
        projectId,
        workDir,
        outDir,
        textFiles,
        binaryHashes,
        target: {
          kind: 'canonical',
          ...(headRev?.git_commit_oid ? { revision_oid: headRev.git_commit_oid } : {}),
        },
        engine,
        options,
      });
    }, projectId);
  }

  async compileProposal(
    ctx: AuthContext,
    projectId: string,
    proposalId: string,
    options?: ServerCompileOptions,
  ): Promise<ServerCompileResult> {
    const isForced = Boolean(options?.force);
    this.kernel.middleware.authorize(ctx, projectId, {
      requiredCapability:
        ctx.principal.kind === 'human'
          ? isForced
            ? 'co-editor'
            : 'observer'
          : 'proposer',
      isWrite: isForced || ctx.principal.kind !== 'human',
      enforcePause: true,
      action: 'compile.proposal',
      targetType: 'proposal',
      targetId: proposalId,
    });
    const engine = this.assertAvailable();
    // Validate proposal existence & visibility before enqueueing
    this.kernel.getVisibleProposal(ctx, projectId, proposalId);

    return this.queue.enqueue(`proposal:${projectId}:${proposalId}`, async () => {
      await this.verifyOrRecreateSecureCacheRootDir();
      const proposal = this.kernel.getVisibleProposal(ctx, projectId, proposalId);
      const workDir = resolveContainedPath(
        this.cacheRootDir,
        `${projectId}/proposals/${proposal.id}`,
      );
      const outDir = resolveContainedPath(
        this.cacheRootDir,
        `${projectId}/proposals-out/${proposal.id}`,
      );

      // Start from live canonical text & SQLite binary hashes (zero eager blob reads!)
      const textFiles: Record<string, string> = {
        ...this.kernel.crdt.readAllCanonicalTextFiles(projectId),
      };
      const binaryHashes: Record<string, string> = {};
      for (const f of this.kernel.sqlite.listDocumentFiles(projectId, false)) {
        if (f.kind === 'binary' && f.blob_sha256) {
          binaryHashes[f.path] = f.blob_sha256;
        }
      }

      const proposedAssetPaths = new Set((proposal.proposed_assets ?? []).map((a) => a.path));

      // For open/draft proposals, evaluate 3-way merge so PDF Preview & Visual Diff render the
      // exact post-merge document (`merged` text) whenever the proposal is non-conflicted.
      let mergedOverlay: Record<string, string> | null = null;
      if (proposal.status === 'open' || proposal.status === 'draft') {
        try {
          const evaluation = await this.kernel.mergeEngine.evaluateProposal(
            projectId,
            proposal.id,
            ctx.principal,
          );
          if (evaluation.mergeability !== 'conflicted') {
            mergedOverlay = evaluation.resolvedFiles;
          }
        } catch (err) {
          console.warn(
            `[ServerCompiler] evaluateProposal failed for ${projectId}/${proposal.id}; falling back to proposal head:`,
            err instanceof Error ? err.message : String(err),
          );
          mergedOverlay = null;
        }
      }

      // Overlay touched text files (preferring 3-way merged text when non-conflicted; else proposal head)
      for (const touchedPath of proposal.files_touched) {
        if (proposedAssetPaths.has(touchedPath)) continue;
        if (mergedOverlay && Object.prototype.hasOwnProperty.call(mergedOverlay, touchedPath)) {
          textFiles[touchedPath] = mergedOverlay[touchedPath];
          continue;
        }
        const proposedContent = await this.kernel.git.readFileAtCommit(
          projectId,
          proposal.head_commit_oid,
          touchedPath,
        );
        if (proposedContent === null) {
          delete textFiles[touchedPath];
        } else {
          textFiles[touchedPath] = proposedContent;
        }
      }

      // Overlay proposal-isolated binary asset hashes (upsert / delete)
      for (const asset of proposal.proposed_assets ?? []) {
        if (asset.action === 'delete') {
          delete binaryHashes[asset.path];
          delete textFiles[asset.path];
        } else {
          binaryHashes[asset.path] = asset.blob_sha256;
        }
      }

      const baseCanonicalReport = this.kernel.sqlite.getLatestCompileReport(projectId, {
        canonicalOnly: true,
      });

      return this.runBuildAndRecord({
        ctx,
        projectId,
        workDir,
        outDir,
        textFiles,
        binaryHashes,
        target: { kind: 'proposal', proposal_id: proposal.id },
        engine,
        baseCanonicalReport,
        options,
      });
    }, projectId);
  }

  async cleanupProposalWorkdir(projectId: string, proposalId: string): Promise<void> {
    try {
      const workDir = resolveContainedPath(
        this.cacheRootDir,
        `${projectId}/proposals/${proposalId}`,
      );
      const outDir = resolveContainedPath(
        this.cacheRootDir,
        `${projectId}/proposals-out/${proposalId}`,
      );
      const propCacheDir = resolveContainedPath(
        this.cacheRootDir,
        `${projectId}/proposals-cache/${proposalId}`,
      );
      await Promise.all([
        fs.rm(workDir, { recursive: true, force: true }).catch(() => {}),
        fs.rm(outDir, { recursive: true, force: true }).catch(() => {}),
        fs.rm(propCacheDir, { recursive: true, force: true }).catch(() => {}),
      ]);
    } catch {
      // ignore invalid path or already-deleted workdir
    }
  }

  private assertBuildVisibleTo(ctx: AuthContext, projectId: string, buildId: string): void {
    const report = this.kernel.sqlite.getCompileReportByBuildId(projectId, buildId);
    if (report && report.target.kind === 'proposal' && report.target.proposal_id) {
      this.kernel.getVisibleProposal(ctx, projectId, report.target.proposal_id);
    }
  }

  createSignedPdfToken(
    projectId: string,
    buildId: string,
    actorPrincipalId: string,
    ttlSeconds = 900,
    sessionId?: string,
  ): { sig: string; expiresAt: string } {
    const safeBuildId = validateBuildId(buildId);
    return this.signedTokens.signPdfDownload(
      projectId,
      safeBuildId,
      actorPrincipalId,
      ttlSeconds,
      sessionId,
    );
  }

  verifySignedPdfToken(
    projectId: string,
    buildId: string,
    sig: string,
  ): { actorPrincipalId: string; sessionId?: string } | null {
    return this.signedTokens.verifyPdfDownload(projectId, buildId, sig);
  }

  private async statBuildPdfFile(
    projectId: string,
    buildId: string,
  ): Promise<{ filePath: string; size: number }> {
    const filePath = this.getBuildPdfFilePath(projectId, buildId);
    try {
      const st = await fs.stat(filePath);
      if (!st.isFile()) {
        throw new AppError(404, 'build_pdf_not_found', `PDF for build '${buildId}' not found`);
      }
      return { filePath, size: st.size };
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(404, 'build_pdf_not_found', `PDF for build '${buildId}' not found`);
    }
  }

  async getBuildPdfFileSigned(
    projectId: string,
    buildId: string,
    sig: string,
  ): Promise<{ filePath: string; size: number }> {
    validateBuildId(buildId);
    const verified = this.verifySignedPdfToken(projectId, buildId, sig);
    if (!verified) {
      throw new AppError(
        401,
        'invalid_pdf_signature',
        'Signed PDF download link is invalid or has expired',
      );
    }
    if (verified.sessionId) {
      const sess = this.kernel.sqlite.getSessionById(verified.sessionId);
      if (!sess || sess.revoked_at) {
        throw new AppError(
          401,
          'token_revoked',
          'Session associated with signed PDF link has been revoked',
        );
      }
    }
    const principal = this.kernel.sqlite.getPrincipalById(verified.actorPrincipalId);
    if (!principal || principal.status !== 'active') {
      throw new AppError(
        401,
        'principal_inactive',
        'Principal associated with signed PDF link is not active',
      );
    }
    const signedCtx: AuthContext = {
      principal,
      adapter: 'rest_api',
      tokenId: verified.sessionId ?? 'signed_pdf_download',
      tokenProjectId: principal.kind === 'agent' ? projectId : null,
    };
    this.kernel.middleware.authorize(signedCtx, projectId, {
      requiredCapability: 'observer',
      action: 'compile.read_pdf_signed',
      targetType: 'compile_build',
      targetId: buildId,
    });
    this.assertBuildVisibleTo(signedCtx, projectId, buildId);
    return this.statBuildPdfFile(projectId, buildId);
  }

  async getBuildPdfFile(
    ctx: AuthContext,
    projectId: string,
    buildId: string,
  ): Promise<{ filePath: string; size: number }> {
    this.kernel.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'compile.read_pdf',
      targetType: 'compile_build',
      targetId: buildId,
    });
    this.assertBuildVisibleTo(ctx, projectId, buildId);
    return this.statBuildPdfFile(projectId, buildId);
  }

  private async loadBuildSyncTeX(
    projectId: string,
    buildId: string,
  ): Promise<ServerSyncTeXIndex> {
    const safeBuildId = validateBuildId(buildId);
    const cacheKey = `${projectId}:${safeBuildId}`;
    const cached = this.synctexCache.get(cacheKey);
    if (cached) {
      // Refresh LRU order on cache hit
      this.synctexCache.delete(cacheKey);
      this.synctexCache.set(cacheKey, cached);
      return cached;
    }

    // Singleflight dedup: concurrent SyncTeX clicks on the same build gunzip/parse once
    const existingInFlight = this.synctexInFlight.get(cacheKey);
    if (existingInFlight) {
      return existingInFlight;
    }

    const loader = (async () => {
      const synctexPath = this.getBuildSynctexFilePath(projectId, safeBuildId);
      if (!(await pathExists(synctexPath))) {
        throw new AppError(
          404,
          'synctex_not_found',
          `SyncTeX data for build '${safeBuildId}' is not available`,
        );
      }

      const projectCacheDir = resolveContainedPath(this.cacheRootDir, projectId);
      const index = await loadSyncTeXFile(synctexPath, {
        rootDir: projectCacheDir,
        fileIdByPath: this.buildFileIdByPath(projectId),
      });

      this.synctexCache.delete(cacheKey);
      if (this.synctexCache.size >= 16) {
        const oldestKey = this.synctexCache.keys().next().value;
        if (oldestKey) this.synctexCache.delete(oldestKey);
      }
      this.synctexCache.set(cacheKey, index);
      return index;
    })();

    this.synctexInFlight.set(cacheKey, loader);
    try {
      return await loader;
    } finally {
      if (this.synctexInFlight.get(cacheKey) === loader) {
        this.synctexInFlight.delete(cacheKey);
      }
    }
  }

  async synctexForward(
    ctx: AuthContext,
    projectId: string,
    buildId: string,
    file: string,
    line: number,
    col?: number,
  ): Promise<SyncTeXForwardResult> {
    this.kernel.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'compile.synctex_forward',
      targetType: 'compile_build',
      targetId: buildId,
    });
    this.assertBuildVisibleTo(ctx, projectId, buildId);
    const index = await this.loadBuildSyncTeX(projectId, buildId);
    const result = index.forward(file, line, col);
    if (!result) {
      throw new AppError(
        404,
        'synctex_no_match',
        `No SyncTeX PDF location found for ${file}:${line}`,
      );
    }
    return result;
  }

  async synctexInverse(
    ctx: AuthContext,
    projectId: string,
    buildId: string,
    page: number,
    x: number,
    y: number,
  ): Promise<SyncTeXInverseResult> {
    this.kernel.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'compile.synctex_inverse',
      targetType: 'compile_build',
      targetId: buildId,
    });
    this.assertBuildVisibleTo(ctx, projectId, buildId);
    const index = await this.loadBuildSyncTeX(projectId, buildId);
    const result = index.inverse(page, x, y);
    if (!result) {
      throw new AppError(
        404,
        'synctex_no_match',
        `No SyncTeX source location found at page ${page} (${x}, ${y})`,
      );
    }
    return result;
  }
}
