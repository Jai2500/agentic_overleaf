import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  COMPILE_DEBOUNCE_MS,
  type CompileDiagnostic,
  type CompileEngine,
  type CompileReport,
  type CompileStatus,
  type CompileTarget,
  createPrefixedId,
} from '@colatex/shared';
import { hashDiagnosticId, parseCompileLogs } from '@colatex/tex-log-parser';
import { isForbiddenProjectFilePath, resolveSafeProjectPath } from '../daemon/sync.js';
import { checkEnvironment, type EnvironmentStatus } from './env.js';
import { loadSyncTeXFile, type SyncTeXIndex } from './synctex.js';

export type LocalEngineChoice =
  | 'auto'
  | 'latexmk'
  | 'pdflatex'
  | 'xelatex'
  | 'lualatex'
  | 'tectonic';

/** Non-dot wrapper filename so TeX `openin_any=p` allows reading it cleanly. */
export const FAST_DRAFT_ENTRY_FILE = '_colatex_draft_entry.tex';
export const DEFAULT_COMPILE_TIMEOUT_MS = 120_000;
export const MAX_TEX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface CompilerRunInput {
  workDir: string;
  outDir: string;
  rootTex: string;
  engine: LocalEngineChoice;
  shellEscape: boolean;
  fastDraft?: boolean;
  isProposalPreview?: boolean;
  signal: AbortSignal;
}

export interface CompilerRunOutput {
  exitCode: number | null;
  cancelled: boolean;
  resolvedEngine: CompileEngine;
  command: string;
  args: string[];
  stdout: string;
  stderr: string;
  pdfPath: string | null;
  logPath: string | null;
  blgPath: string | null;
  synctexPath: string | null;
  flsPath: string | null;
  engineMissing?: boolean;
  engineMissingMessage?: string;
}

export interface CompilerDriver {
  run(input: CompilerRunInput): Promise<CompilerRunOutput>;
}

export interface StoredBuildRecord {
  buildId: string;
  report: CompileReport;
  pdfPath: string | null;
  synctex: SyncTeXIndex | null;
  outDir: string;
  workDir: string;
  inputHash?: string;
  fastDraft?: boolean;
  createdAtMs: number;
}

export type LocalCompileReport = CompileReport & { cached: boolean };

export interface BuildLifecycleEvent {
  type: 'building' | 'succeeded' | 'failed' | 'cancelled';
  projectId: string;
  target: CompileTarget;
  buildId?: string;
  report?: CompileReport;
  timestamp: string;
}

export interface CompilerRunnerOptions {
  projectId: string;
  workDir: string;
  canonicalOutDir: string;
  rootTex?: string;
  engine?: LocalEngineChoice;
  shellEscape?: boolean;
  debounceMs?: number;
  compiledByPrincipalId?: string;
  driver?: CompilerDriver;
  fileIdByPath?: () => Record<string, string>;
  onReport?: (report: CompileReport) => Promise<void> | void;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function extractMaxPagesCount(text: string): number {
  let maxCount = 0;
  // Match `/Type /Pages ... /Count N` AND `/Count N ... /Type /Pages`
  const forwardMatches = text.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,400}?\/Count\s+(\d+)/g);
  for (const m of forwardMatches) {
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n) && n > maxCount) {
      maxCount = n;
    }
  }
  const reverseMatches = text.matchAll(/\/Count\s+(\d+)[\s\S]{0,400}?\/Type\s*\/Pages\b/g);
  for (const m of reverseMatches) {
    const n = Number.parseInt(m[1], 10);
    if (Number.isFinite(n) && n > maxCount) {
      maxCount = n;
    }
  }
  return maxCount;
}

function countLeafPageObjects(text: string): number {
  const pageMatches = text.match(/\/Type\s*\/Page\b(?!s)/g);
  return pageMatches ? pageMatches.length : 0;
}

const MAX_OBJSTM_INFLATE_BYTES = 16 * 1024 * 1024;
const MAX_TOTAL_OBJSTM_INFLATE_BYTES = 32 * 1024 * 1024;

function inflateObjStmStreams(pdfBuffer: Buffer): string[] {
  const inflatedTexts: string[] = [];
  let totalInflatedBytes = 0;
  const streamToken = Buffer.from('stream');
  const endstreamToken = Buffer.from('endstream');
  let searchOffset = 0;

  while (searchOffset < pdfBuffer.length && totalInflatedBytes < MAX_TOTAL_OBJSTM_INFLATE_BYTES) {
    const streamIdx = pdfBuffer.indexOf(streamToken, searchOffset);
    if (streamIdx === -1) break;

    // Ensure `stream` is not part of `endstream` or another identifier
    const prevByte = streamIdx > 0 ? pdfBuffer[streamIdx - 1] : 0x20;
    const afterKeyword = streamIdx + streamToken.length;
    const nextByte = afterKeyword < pdfBuffer.length ? pdfBuffer[afterKeyword] : -1;
    const isLineBreakAfter =
      nextByte === 0x0a || (nextByte === 0x0d && pdfBuffer[afterKeyword + 1] === 0x0a);

    if (
      !isLineBreakAfter ||
      (prevByte !== 0x20 &&
        prevByte !== 0x0a &&
        prevByte !== 0x0d &&
        prevByte !== 0x09 &&
        prevByte !== 0x3e)
    ) {
      searchOffset = afterKeyword;
      continue;
    }

    const dataStart = nextByte === 0x0d ? afterKeyword + 2 : afterKeyword + 1;
    const endIdx = pdfBuffer.indexOf(endstreamToken, dataStart);
    if (endIdx === -1) break;

    // Check preceding dictionary (up to 512 bytes before `stream`) for `/ObjStm`
    const dictStart = Math.max(0, streamIdx - 512);
    const dictText = pdfBuffer.subarray(dictStart, streamIdx).toString('latin1');
    if (/\/Type\s*\/ObjStm\b|\/ObjStm\b/.test(dictText)) {
      // Trim trailing EOL right before `endstream`
      let dataEnd = endIdx;
      if (dataEnd > dataStart && pdfBuffer[dataEnd - 1] === 0x0a) dataEnd -= 1;
      if (dataEnd > dataStart && pdfBuffer[dataEnd - 1] === 0x0d) dataEnd -= 1;

      const rawSlice = pdfBuffer.subarray(dataStart, dataEnd);
      const remainingBudget = Math.min(
        MAX_OBJSTM_INFLATE_BYTES,
        MAX_TOTAL_OBJSTM_INFLATE_BYTES - totalInflatedBytes,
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
          // Non-zlib, oversized, or unreadable stream; ignore cleanly
        }
      }
    }

    searchOffset = endIdx + endstreamToken.length;
  }

  return inflatedTexts;
}

/**
 * Count pages in a PDF buffer without external dependencies.
 * Checks uncompressed `/Type /Pages ... /Count N` first, then inflates PDF 1.5
 * FlateDecode `/ObjStm` streams (used by Tectonic/XeTeX/xdvipdfmx), and finally
 * falls back to counting `/Type /Page` leaf objects.
 */
export function countPdfPages(pdfBuffer: Buffer): number | null {
  if (!pdfBuffer || pdfBuffer.length < 8) return null;
  const text = pdfBuffer.toString('latin1');
  if (!text.startsWith('%PDF-')) return null;

  // 1. Uncompressed `/Type /Pages ... /Count N`
  let maxPagesCount = extractMaxPagesCount(text);
  if (maxPagesCount > 0) return maxPagesCount;

  // 2. Inflate PDF 1.5 compressed `/ObjStm` streams (Tectonic / xdvipdfmx)
  const objStmTexts = inflateObjStmStreams(pdfBuffer);
  let inflatedLeafPages = 0;
  for (const stmText of objStmTexts) {
    const count = extractMaxPagesCount(stmText);
    if (count > maxPagesCount) maxPagesCount = count;
    inflatedLeafPages += countLeafPageObjects(stmText);
  }
  if (maxPagesCount > 0) return maxPagesCount;

  // 3. Fallback: count leaf `/Type /Page` objects across uncompressed + inflated streams
  const totalLeafPages = countLeafPageObjects(text) + inflatedLeafPages;
  return totalLeafPages > 0 ? totalLeafPages : null;
}

/**
 * Fallback page-count extractor from TeX / Tectonic `.log` or `stdout`/`stderr`:
 * matches e.g. `Output written on main.pdf (2 pages).` or `(1 page, 14320 bytes).`.
 */
export function parsePageCountFromTexOutput(
  ...outputs: Array<string | undefined>
): number | null {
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

/**
 * Parse a TeX `-recorder` `.fls` file to extract normalized project-relative `INPUT` paths.
 */
export function parseFlsDependencies(flsContent: string, workDir: string): Set<string> {
  const deps = new Set<string>();
  const resolvedRoot = path.resolve(workDir);

  for (const rawLine of flsContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('INPUT ')) continue;
    const rawPath = trimmed.slice('INPUT '.length).trim();
    if (!rawPath) continue;

    // Ignore system TeX tree inputs outside the workspace
    const candidate = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(resolvedRoot, rawPath);

    if (candidate === resolvedRoot || candidate.startsWith(`${resolvedRoot}${path.sep}`)) {
      const rel = path.relative(resolvedRoot, candidate).replace(/\\/g, '/');
      if (rel && !rel.startsWith('..') && !rel.startsWith('build/')) {
        deps.add(rel);
      }
    }
  }

  return deps;
}

function rootTexStem(rootTex: string): string {
  const parsed = path.posix.parse(rootTex.replace(/\\/g, '/'));
  return parsed.name || 'main';
}

const HASH_IGNORED_DIRS = new Set(['build', '.colatex', '.git', 'node_modules']);
const HASH_IGNORED_EXTENSIONS = new Set([
  '.aux',
  '.log',
  '.fls',
  '.fdb_latexmk',
  '.synctex',
  '.out',
  '.toc',
  '.lof',
  '.lot',
  '.bbl',
  '.blg',
  '.bcf',
  '.nav',
  '.snm',
  '.vrb',
  '.dvi',
  '.xdv',
]);

function isIgnoredBuildInputFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!norm) return true;
  const parts = norm.split('/');
  if (parts.some((p) => HASH_IGNORED_DIRS.has(p))) return true;
  const baseName = parts[parts.length - 1];
  if (
    baseName === FAST_DRAFT_ENTRY_FILE ||
    baseName === '.colatex-draft-entry.tex' ||
    baseName.startsWith('.colatex-tmp-')
  ) {
    return true;
  }
  if (norm.endsWith('.synctex.gz') || norm.endsWith('.run.xml') || baseName.includes('.synctex')) {
    return true;
  }
  const ext = path.posix.extname(baseName).toLowerCase();
  return HASH_IGNORED_EXTENSIONS.has(ext);
}

const MAX_STAT_HASH_CACHE_ENTRIES = 2_000;

interface FileStatDigestEntry {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  sha256: string;
}

const fileStatDigestCache = new Map<string, FileStatDigestEntry>();

export function clearLocalBuildInputHashCache(): void {
  fileStatDigestCache.clear();
}

export function getLocalBuildInputHashCacheSize(): number {
  return fileStatDigestCache.size;
}

/**
 * Compute a deterministic SHA-256 content hash of all compile inputs for a local build
 * (`engine`, `fastDraft`, `rootTex`, and all non-build source/asset files inside `workDir`).
 * Uses a bounded stat-keyed (`size`, `mtimeMs`, `ctimeMs`, `ino`) LRU cache so unchanged
 * large binary figures are not re-read from disk on every save.
 */
export async function computeLocalBuildInputHash(params: {
  engine: string;
  rootTex: string;
  fastDraft?: boolean;
  workDir: string;
}): Promise<string> {
  const rootDir = path.resolve(params.workDir);
  const relFiles: string[] = [];

  const walk = async (dir: string, prefix: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (HASH_IGNORED_DIRS.has(entry.name)) continue;
        await walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        if (isIgnoredBuildInputFile(rel)) continue;
        relFiles.push(rel);
      }
    }
  };

  await walk(rootDir, '');
  relFiles.sort();

  const fileDigests = await Promise.all(
    relFiles.map(async (rel) => {
      const abs = path.resolve(rootDir, ...rel.split('/'));
      try {
        const st = await fs.stat(abs);
        const cached = fileStatDigestCache.get(abs);
        if (
          cached &&
          cached.size === st.size &&
          cached.mtimeMs === st.mtimeMs &&
          cached.ctimeMs === st.ctimeMs &&
          cached.ino === st.ino
        ) {
          fileStatDigestCache.delete(abs);
          fileStatDigestCache.set(abs, cached);
          return `${rel}\0${cached.sha256}`;
        }
        const bytes = await fs.readFile(abs);
        const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
        if (fileStatDigestCache.has(abs)) {
          fileStatDigestCache.delete(abs);
        } else if (fileStatDigestCache.size >= MAX_STAT_HASH_CACHE_ENTRIES) {
          const oldestKey = fileStatDigestCache.keys().next().value;
          if (oldestKey !== undefined) {
            fileStatDigestCache.delete(oldestKey);
          }
        }
        fileStatDigestCache.set(abs, {
          size: st.size,
          mtimeMs: st.mtimeMs,
          ctimeMs: st.ctimeMs,
          ino: st.ino,
          sha256,
        });
        return `${rel}\0${sha256}`;
      } catch {
        fileStatDigestCache.delete(abs);
        return `${rel}\0missing`;
      }
    }),
  );

  const hash = crypto.createHash('sha256');
  hash.update(`engine:${params.engine}\n`);
  hash.update(`rootTex:${params.rootTex.replace(/\\/g, '/').replace(/^\.\//, '')}\n`);
  hash.update(`fastDraft:${params.fastDraft ? '1' : '0'}\n`);
  for (const entry of fileDigests) {
    hash.update(entry);
    hash.update('\n');
  }
  return hash.digest('hex');
}

const UNSAFE_TEX_PATH_CHARS_RE = /[\0\r\n\\{}%#$~^]/;
const SAFE_TEX_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

/**
 * Strictly validate a relative `.tex` entrypoint path (no CLI flag injection via leading `-`,
 * no path traversal `..`, no TeX control characters, no absolute paths, must end with `.tex`).
 */
export function validateRootTexPath(workDir: string, rootTex: string): string {
  if (typeof rootTex !== 'string' || !rootTex.trim()) {
    throw new Error('Invalid rootTex: path must be a non-empty relative .tex file.');
  }
  const trimmed = rootTex.trim();
  if (UNSAFE_TEX_PATH_CHARS_RE.test(trimmed)) {
    throw new Error(`Invalid rootTex "${rootTex}": contains disallowed TeX/control characters.`);
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('-')) {
    throw new Error(`Invalid rootTex "${rootTex}": must be a relative path not starting with "-" or "/".`);
  }
  const cleaned = trimmed.replace(/^(?:\.\/)+/, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.startsWith('-') || cleaned.includes('//')) {
    throw new Error(`Invalid rootTex "${rootTex}": malformed relative path.`);
  }
  if (!cleaned.toLowerCase().endsWith('.tex')) {
    throw new Error(`Invalid rootTex "${rootTex}": must end with ".tex".`);
  }
  const segments = cleaned.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('-') || !SAFE_TEX_SEGMENT_RE.test(seg)) {
      throw new Error(`Invalid rootTex "${rootTex}": disallowed path segment "${seg}".`);
    }
  }
  if (isForbiddenProjectFilePath(cleaned)) {
    throw new Error(`Invalid rootTex "${rootTex}": forbidden filename.`);
  }
  resolveSafeProjectPath(workDir, cleaned);
  return cleaned;
}

function formatSafeTexEntryArg(rootTex: string): string {
  if (typeof rootTex !== 'string' || !rootTex.trim()) {
    throw new Error('Invalid rootTex: empty entrypoint.');
  }
  const trimmed = rootTex.trim();
  if (UNSAFE_TEX_PATH_CHARS_RE.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('-')) {
    throw new Error(`Invalid rootTex "${rootTex}": disallowed path.`);
  }
  const cleaned = trimmed.replace(/^(?:\.\/)+/, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.startsWith('-') || cleaned.includes('//')) {
    throw new Error(`Invalid rootTex "${rootTex}": malformed relative path.`);
  }
  for (const seg of cleaned.split('/')) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('-') || !SAFE_TEX_SEGMENT_RE.test(seg)) {
      throw new Error(`Invalid rootTex "${rootTex}": disallowed path segment "${seg}".`);
    }
  }
  return `./${cleaned}`;
}

/**
 * Build exact CLI command & arguments for a local TeX engine.
 * Enforces `-no-shell-escape` by default; enables `-shell-escape` only when `shellEscape === true`.
 * - Always passes `-norc` to `latexmk` so project `.latexmkrc` files cannot execute Perl code.
 * - Prefixes relative `rootTex` with `./` to prevent CLI flag injection.
 * - For `tectonic`, always passes `--keep-intermediates` so `.aux`/`.bbl` persist across builds,
 *   and passes `--reruns 0` in `fastDraft` mode.
 * - For `latexmk` in `fastDraft` mode, runs a single direct pass (`pdflatex`/`xelatex`/`lualatex`).
 */
export function buildTexCommand(params: {
  selectedBinary: 'latexmk' | 'pdflatex' | 'xelatex' | 'lualatex' | 'tectonic';
  texFlavor?: 'pdflatex' | 'xelatex' | 'lualatex';
  outDir: string;
  rootTex: string;
  shellEscape: boolean;
  fastDraft?: boolean;
}): { command: string; args: string[]; resolvedEngine: CompileEngine } {
  const {
    selectedBinary,
    texFlavor = 'pdflatex',
    outDir,
    rootTex,
    shellEscape,
    fastDraft = false,
  } = params;
  const entryArg = formatSafeTexEntryArg(rootTex);

  if (selectedBinary === 'latexmk') {
    if (fastDraft) {
      return {
        command: texFlavor,
        args: [
          '-synctex=1',
          '-file-line-error',
          '-interaction=nonstopmode',
          '-recorder',
          shellEscape ? '-shell-escape' : '-no-shell-escape',
          `-output-directory=${outDir}`,
          entryArg,
        ],
        resolvedEngine: texFlavor,
      };
    }

    const modeFlag =
      texFlavor === 'xelatex'
        ? '-xelatex'
        : texFlavor === 'lualatex'
          ? '-lualatex'
          : '-pdf';
    const args = [
      modeFlag,
      '-norc',
      '-synctex=1',
      '-file-line-error',
      '-interaction=nonstopmode',
      '-recorder',
      shellEscape ? '-shell-escape' : '-no-shell-escape',
      `-outdir=${outDir}`,
      entryArg,
    ];
    return {
      command: 'latexmk',
      args,
      resolvedEngine: texFlavor,
    };
  }

  if (selectedBinary === 'tectonic') {
    const args = [
      '-X',
      'compile',
      entryArg,
      '--synctex',
      '--keep-logs',
      '--keep-intermediates',
      ...(!shellEscape ? ['--untrusted'] : []),
      ...(fastDraft ? ['--reruns', '0'] : []),
      '--outdir',
      outDir,
    ];
    return {
      command: 'tectonic',
      args,
      resolvedEngine: 'tectonic',
    };
  }

  // Direct pdflatex / xelatex / lualatex invocation
  const args = [
    '-synctex=1',
    '-file-line-error',
    '-interaction=nonstopmode',
    '-recorder',
    shellEscape ? '-shell-escape' : '-no-shell-escape',
    `-output-directory=${outDir}`,
    entryArg,
  ];
  return {
    command: selectedBinary,
    args,
    resolvedEngine: selectedBinary,
  };
}

export const BWRAP_XDG_CACHE_HOME = '/tmp/xdg-cache';
export const BWRAP_TECTONIC_CACHE_DIR = `${BWRAP_XDG_CACHE_HOME}/Tectonic`;

const BWRAP_SYSTEM_RO_PREFIXES = ['/usr', '/lib', '/lib64', '/bin'];

let cachedBwrapProbe: Promise<string | null> | null = null;
let warnedUnsandboxedTectonic = false;

function warnUnsandboxedTectonicOnce(): void {
  if (warnedUnsandboxedTectonic) return;
  warnedUnsandboxedTectonic = true;
  process.stderr.write(
    '[colatex] Security warning: running explicitly requested engine "tectonic" without Linux bubblewrap (bwrap) confinement. Avoid compiling untrusted proposals with Tectonic unless confined.\n',
  );
}

function isUserHomePrefixDir(prefixDir: string, extraHomeDir?: string | null): boolean {
  const normalized = prefixDir.replace(/\/+$/, '');
  const homeCandidates = new Set<string>();
  const rawHome = os.homedir().replace(/\/+$/, '');
  if (rawHome) homeCandidates.add(rawHome);
  if (extraHomeDir) homeCandidates.add(extraHomeDir.replace(/\/+$/, ''));
  for (const h of homeCandidates) {
    if (
      normalized === h ||
      normalized === `${h}/.local` ||
      normalized === `${h}/.cargo` ||
      normalized === `${h}/bin` ||
      normalized === `${h}/.local/bin` ||
      normalized === `${h}/.cargo/bin`
    ) {
      return true;
    }
  }
  return (
    /^\/(?:home|Users)\/[^/]+(?:\/(?:\.local|\.cargo))?(?:\/bin)?$/.test(normalized) ||
    /^\/root(?:\/(?:\.local|\.cargo))?(?:\/bin)?$/.test(normalized) ||
    /^\/mnt\/[^/]+\/[^/]+(?:\/(?:\.local|\.cargo))?(?:\/bin)?$/.test(normalized) ||
    normalized.endsWith('/.local') ||
    normalized.endsWith('/.local/bin') ||
    normalized.endsWith('/.cargo') ||
    normalized.endsWith('/.cargo/bin')
  );
}

async function detectUsableLinuxBwrap(): Promise<string | null> {
  if (process.platform !== 'linux') return null;
  if (!cachedBwrapProbe) {
    cachedBwrapProbe = (async () => {
      const candidates = ['/usr/bin/bwrap', '/bin/bwrap'];
      let bwrapBin: string | null = null;
      for (const candidate of candidates) {
        if (await fileExists(candidate)) {
          bwrapBin = candidate;
          break;
        }
      }
      if (!bwrapBin) return null;
      return new Promise<string | null>((resolve) => {
        const probe = spawn(
          bwrapBin,
          [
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
            '--unshare-pid',
            '--die-with-parent',
            '--',
            '/bin/true',
          ],
          { stdio: 'ignore' },
        );
        const timer = setTimeout(() => {
          try {
            probe.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve(null);
        }, 2000);
        probe.once('error', () => {
          clearTimeout(timer);
          resolve(null);
        });
        probe.once('close', (code) => {
          clearTimeout(timer);
          resolve(code === 0 ? bwrapBin : null);
        });
      });
    })();
  }
  return cachedBwrapProbe;
}

/**
 * Build Linux bubblewrap (`bwrap`) argv confining Tectonic to a minimal read-only OS allowlist
 * plus `realWorkDir`, `realOutDir`, and an isolated `realTectonicCacheDir` mounted at
 * `/tmp/xdg-cache/Tectonic`. Never exposes real `$HOME`, `~/.ssh`, `~/.aws`, or shared caches,
 * and mounts ONLY the exact binary file when Tectonic resides under a user-home prefix
 * (`~/bin`, `~/.local/bin`, `~/.cargo/bin`, etc.).
 */
export function buildBwrapTectonicArgs(params: {
  realWorkDir: string;
  realOutDir: string;
  realTectonicCacheDir: string;
  realHomeDir?: string | null;
  command: string;
  commandArgs: string[];
}): string[] {
  const { realWorkDir, realOutDir, realTectonicCacheDir, realHomeDir, command, commandArgs } =
    params;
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

  if (path.posix.isAbsolute(command)) {
    const cmdDir = path.posix.dirname(command);
    const coveredBySystem = BWRAP_SYSTEM_RO_PREFIXES.some(
      (prefix) => cmdDir === prefix || cmdDir.startsWith(`${prefix}/`),
    );
    if (!coveredBySystem && cmdDir !== '/') {
      const isBinDir = path.posix.basename(cmdDir) === 'bin';
      const prefixDir = isBinDir ? path.posix.dirname(cmdDir) : cmdDir;
      if (
        isUserHomePrefixDir(prefixDir, realHomeDir) ||
        isUserHomePrefixDir(cmdDir, realHomeDir)
      ) {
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

/**
 * Real TeX child-process driver supporting `latexmk`, `pdflatex`, `xelatex`, `lualatex`,
 * and `tectonic` with graceful engine-missing diagnostics, hardened TeX sandbox env
 * (`openin_any=p`, `openout_any=p`, `shell_escape=f`), compile timeout, output caps,
 * and AbortSignal cancellation.
 */
export class NativeTexDriver implements CompilerDriver {
  private cachedEnv: EnvironmentStatus | null = null;
  private readonly envChecker: () => Promise<EnvironmentStatus>;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly allowUnsandboxedTectonic: boolean;
  private readonly bwrapDetector: () => Promise<string | null>;

  constructor(
    envChecker: () => Promise<EnvironmentStatus> = () => checkEnvironment(),
    opts?: {
      timeoutMs?: number;
      maxOutputBytes?: number;
      allowUnsandboxedTectonic?: boolean;
      bwrapDetector?: () => Promise<string | null>;
    },
  ) {
    this.envChecker = envChecker;
    this.timeoutMs = opts?.timeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS;
    this.maxOutputBytes = opts?.maxOutputBytes ?? MAX_TEX_OUTPUT_BYTES;
    this.allowUnsandboxedTectonic = opts?.allowUnsandboxedTectonic ?? false;
    this.bwrapDetector = opts?.bwrapDetector ?? detectUsableLinuxBwrap;
  }

  private async getEnv(): Promise<EnvironmentStatus> {
    if (!this.cachedEnv) {
      this.cachedEnv = await this.envChecker();
    }
    return this.cachedEnv;
  }

  private resolveBinary(
    requested: LocalEngineChoice,
    env: EnvironmentStatus,
  ):
    | {
        ok: true;
        selectedBinary: 'latexmk' | 'pdflatex' | 'xelatex' | 'lualatex' | 'tectonic';
        texFlavor: 'pdflatex' | 'xelatex' | 'lualatex';
      }
    | { ok: false; message: string; fallbackEngine: CompileEngine } {
    if (requested === 'auto') {
      if (env.tools.latexmk.available && env.tools.pdflatex.available) {
        return { ok: true, selectedBinary: 'latexmk', texFlavor: 'pdflatex' };
      }
      if (env.tools.latexmk.available && env.tools.xelatex.available) {
        return { ok: true, selectedBinary: 'latexmk', texFlavor: 'xelatex' };
      }
      if (env.tools.pdflatex.available) {
        return { ok: true, selectedBinary: 'pdflatex', texFlavor: 'pdflatex' };
      }
      if (env.tools.xelatex.available) {
        return { ok: true, selectedBinary: 'xelatex', texFlavor: 'xelatex' };
      }
      // Never auto-select tectonic (no kpathsea openin_any=p enforcement without OS confinement)
      // or lualatex (Lua io.open/os.getenv can bypass kpathsea openin_any=p); require explicit opt-in.
      return {
        ok: false,
        fallbackEngine: 'pdflatex',
        message:
          'No local TeX engine found in PATH (checked latexmk, pdflatex, xelatex). Install TeX Live or MiKTeX — or pass `--engine tectonic` / `--engine lualatex` explicitly — to enable local PDF compilation.',
      };
    }

    if (requested === 'latexmk') {
      if (!env.tools.latexmk.available) {
        return {
          ok: false,
          fallbackEngine: 'pdflatex',
          message:
            'Requested engine "latexmk" is not installed or not in PATH. Install TeX Live / MiKTeX or run `colatex check-env`.',
        };
      }
      return { ok: true, selectedBinary: 'latexmk', texFlavor: 'pdflatex' };
    }

    if (requested === 'tectonic') {
      if (!env.tools.tectonic.available) {
        return {
          ok: false,
          fallbackEngine: 'tectonic',
          message:
            'Requested engine "tectonic" is not installed or not in PATH. Install Tectonic or switch to `--engine auto`.',
        };
      }
      return { ok: true, selectedBinary: 'tectonic', texFlavor: 'pdflatex' };
    }

    // pdflatex / xelatex / lualatex: prefer latexmk wrapper if latexmk is also installed
    if (!env.tools[requested].available) {
      return {
        ok: false,
        fallbackEngine: requested,
        message: `Requested engine "${requested}" is not installed or not in PATH. Run \`colatex check-env\` to inspect available engines.`,
      };
    }
    if (env.tools.latexmk.available) {
      return { ok: true, selectedBinary: 'latexmk', texFlavor: requested };
    }
    return { ok: true, selectedBinary: requested, texFlavor: requested };
  }

  async run(input: CompilerRunInput): Promise<CompilerRunOutput> {
    await fs.mkdir(input.outDir, { recursive: true });
    const env = await this.getEnv();
    const resolved = this.resolveBinary(input.engine, env);

    if (!resolved.ok) {
      return {
        exitCode: 127,
        cancelled: false,
        resolvedEngine: resolved.fallbackEngine,
        command: input.engine,
        args: [],
        stdout: '',
        stderr: resolved.message,
        pdfPath: null,
        logPath: null,
        blgPath: null,
        synctexPath: null,
        flsPath: null,
        engineMissing: true,
        engineMissingMessage: resolved.message,
      };
    }

    const validatedRootTex = validateRootTexPath(input.workDir, input.rootTex);
    const useFastDraft = Boolean(input.fastDraft);
    const canSinglePassFlavor =
      resolved.selectedBinary !== 'latexmk' || env.tools[resolved.texFlavor]?.available;

    let entryTex = validatedRootTex;
    let draftEntryPath: string | null = null;
    if (useFastDraft) {
      draftEntryPath = path.join(input.workDir, FAST_DRAFT_ENTRY_FILE);
      await fs.writeFile(
        draftEntryPath,
        `\\PassOptionsToPackage{draft}{graphicx}\n\\input{${validatedRootTex}}\n`,
        'utf8',
      );
      entryTex = FAST_DRAFT_ENTRY_FILE;

      // Seed draft .aux/.bbl from full build if missing so single-pass draft resolves refs/cites
      const origStem = rootTexStem(validatedRootTex);
      const draftStem = rootTexStem(entryTex);
      for (const ext of ['.aux', '.bbl'] as const) {
        const src = path.join(input.outDir, `${origStem}${ext}`);
        const dst = path.join(input.outDir, `${draftStem}${ext}`);
        if ((await fileExists(src)) && !(await fileExists(dst))) {
          await fs.copyFile(src, dst).catch(() => undefined);
        }
      }
    }

    const { command, args, resolvedEngine } = buildTexCommand({
      selectedBinary: resolved.selectedBinary,
      texFlavor: resolved.texFlavor,
      outDir: input.outDir,
      rootTex: entryTex,
      shellEscape: input.shellEscape,
      fastDraft: useFastDraft && canSinglePassFlavor,
    });

    const executableToolKey = command as keyof EnvironmentStatus['tools'];
    const resolvedExecutable =
      env.tools[executableToolKey]?.path || env.tools[resolved.selectedBinary]?.path || command;
    const extraPathDirs: string[] = [];
    if (env.tools[executableToolKey]?.path) {
      extraPathDirs.push(path.dirname(env.tools[executableToolKey].path!));
    }
    if (env.tools[resolved.selectedBinary]?.path) {
      const d = path.dirname(env.tools[resolved.selectedBinary].path!);
      if (!extraPathDirs.includes(d)) extraPathDirs.push(d);
    }
    for (const helper of ['pdflatex', 'xelatex', 'lualatex', 'biber', 'bibtex', 'tectonic'] as const) {
      const p = env.tools[helper]?.path;
      if (p) {
        const d = path.dirname(p);
        if (!extraPathDirs.includes(d)) extraPathDirs.push(d);
      }
    }
    const basePath =
      extraPathDirs.length > 0
        ? `${extraPathDirs.join(path.delimiter)}${process.env.PATH ? `${path.delimiter}${process.env.PATH}` : ''}`
        : process.env.PATH;

    // Scrub TeX subprocess env to a minimal safe allowlist so secrets (COLATEX_TOKEN,
    // COLATEX_AGENT_TOKEN, COLATEX_DAEMON_PAIRING, cloud keys, etc.) are never exposed to TeX.
    // Preserves XDG_CACHE_HOME for Tectonic's downloaded bundle cache and enforces kpathsea + Tectonic sandboxing.
    const childEnv: NodeJS.ProcessEnv = {};
    const ALLOWED_ENV_KEYS = new Set([
      'HOME',
      'USER',
      'LOGNAME',
      'LANG',
      'TMPDIR',
      'TMP',
      'TEMP',
      'XDG_CACHE_HOME',
      'SYSTEMROOT',
      'COMSPEC',
      'PATHEXT',
      'USERPROFILE',
      'LOCALAPPDATA',
    ]);
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (ALLOWED_ENV_KEYS.has(key) || key.startsWith('LC_') || key.startsWith('TEXMF')) {
        childEnv[key] = value;
      }
    }
    if (basePath !== undefined) {
      childEnv.PATH = basePath;
    }
    if (!childEnv.LANG) {
      childEnv.LANG = 'C.UTF-8';
    }
    if (!childEnv.XDG_CACHE_HOME) {
      childEnv.XDG_CACHE_HOME = path.join(os.homedir(), '.cache');
    }
    childEnv.openin_any = 'p';
    childEnv.openout_any = 'p';
    if (!input.shellEscape) {
      childEnv.shell_escape = 'f';
      childEnv.TECTONIC_UNTRUSTED_MODE = '1';
    }

    let spawnCommand = resolvedExecutable;
    let spawnArgs = args;
    if (resolved.selectedBinary === 'tectonic') {
      const bwrapPath = !input.shellEscape ? await this.bwrapDetector() : null;
      if (bwrapPath) {
        const realWorkDir = await fs.realpath(input.workDir).catch(() => path.resolve(input.workDir));
        const realOutDir = await fs.realpath(input.outDir).catch(() => path.resolve(input.outDir));
        const rawCacheDir = path.join(realOutDir, '.tectonic-cache');
        await fs.mkdir(rawCacheDir, { recursive: true, mode: 0o700 }).catch(() => undefined);
        const realTectonicCacheDir = await fs.realpath(rawCacheDir).catch(() => rawCacheDir);
        const realHomeDir = await fs.realpath(os.homedir()).catch(() => os.homedir());
        const realBin = path.isAbsolute(resolvedExecutable)
          ? await fs.realpath(resolvedExecutable).catch(() => path.resolve(resolvedExecutable))
          : resolvedExecutable;

        childEnv.HOME = realWorkDir;
        childEnv.XDG_CACHE_HOME = BWRAP_XDG_CACHE_HOME;
        childEnv.TEXMFVAR = realOutDir;
        childEnv.TEXMFCONFIG = realOutDir;

        const realArgs = buildTexCommand({
          selectedBinary: resolved.selectedBinary,
          texFlavor: resolved.texFlavor,
          outDir: realOutDir,
          rootTex: entryTex,
          shellEscape: input.shellEscape,
          fastDraft: useFastDraft && canSinglePassFlavor,
        }).args;

        spawnCommand = bwrapPath;
        spawnArgs = buildBwrapTectonicArgs({
          realWorkDir,
          realOutDir,
          realTectonicCacheDir,
          realHomeDir,
          command: realBin,
          commandArgs: realArgs,
        });
      } else if (input.isProposalPreview && !this.allowUnsandboxedTectonic) {
        const msg =
          'Refused to compile untrusted proposal preview with unsandboxed "tectonic" because Linux bubblewrap (bwrap) confinement is unavailable. Install bwrap, switch to pdflatex/latexmk, or opt in explicitly with `--allow-unsandboxed-tectonic`.';
        return {
          exitCode: 126,
          cancelled: false,
          resolvedEngine: 'tectonic',
          command: resolvedExecutable,
          args: [],
          stdout: '',
          stderr: msg,
          pdfPath: null,
          logPath: null,
          blgPath: null,
          synctexPath: null,
          flsPath: null,
          engineMissing: true,
          engineMissingMessage: msg,
        };
      } else {
        warnUnsandboxedTectonicOnce();
      }
    }

    try {
      if (input.signal.aborted) {
        return {
          exitCode: null,
          cancelled: true,
          resolvedEngine,
          command: spawnCommand,
          args: spawnArgs,
          stdout: '',
          stderr: '',
          pdfPath: null,
          logPath: null,
          blgPath: null,
          synctexPath: null,
          flsPath: null,
        };
      }

      const { exitCode, cancelled, timedOut, stdout, stderr, spawnError } = await new Promise<{
        exitCode: number | null;
        cancelled: boolean;
        timedOut: boolean;
        stdout: string;
        stderr: string;
        spawnError?: NodeJS.ErrnoException;
      }>((resolve) => {
        const child = spawn(spawnCommand, spawnArgs, {
          cwd: input.workDir,
          env: childEnv,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let outBuf = '';
        let errBuf = '';
        let outBytes = 0;
        let errBytes = 0;
        let outTruncated = false;
        let errTruncated = false;
        let wasCancelled = false;
        let didTimeout = false;
        let killTimer: NodeJS.Timeout | null = null;
        let compileTimer: NodeJS.Timeout | null = null;

        child.stdout?.on('data', (chunk: Buffer) => {
          if (outTruncated) return;
          if (outBytes + chunk.length > this.maxOutputBytes) {
            const remaining = Math.max(0, this.maxOutputBytes - outBytes);
            if (remaining > 0) {
              outBuf += chunk.subarray(0, remaining).toString('utf8');
            }
            outBuf += '\n[colatex: stdout truncated after output cap]\n';
            outBytes = this.maxOutputBytes;
            outTruncated = true;
            return;
          }
          outBytes += chunk.length;
          outBuf += chunk.toString('utf8');
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          if (errTruncated) return;
          if (errBytes + chunk.length > this.maxOutputBytes) {
            const remaining = Math.max(0, this.maxOutputBytes - errBytes);
            if (remaining > 0) {
              errBuf += chunk.subarray(0, remaining).toString('utf8');
            }
            errBuf += '\n[colatex: stderr truncated after output cap]\n';
            errBytes = this.maxOutputBytes;
            errTruncated = true;
            return;
          }
          errBytes += chunk.length;
          errBuf += chunk.toString('utf8');
        });

        const killChildGroup = () => {
          try {
            if (process.platform !== 'win32' && child.pid) {
              process.kill(-child.pid, 'SIGTERM');
            } else {
              child.kill('SIGTERM');
            }
          } catch {
            try {
              child.kill('SIGTERM');
            } catch {
              // already exited
            }
          }
          if (!killTimer) {
            killTimer = setTimeout(() => {
              try {
                if (process.platform !== 'win32' && child.pid) {
                  process.kill(-child.pid, 'SIGKILL');
                } else {
                  child.kill('SIGKILL');
                }
              } catch {
                // already exited
              }
            }, 1500);
            killTimer.unref();
          }
        };

        const terminateChild = () => {
          wasCancelled = true;
          killChildGroup();
        };

        input.signal.addEventListener('abort', terminateChild, { once: true });

        if (this.timeoutMs > 0) {
          compileTimer = setTimeout(() => {
            didTimeout = true;
            killChildGroup();
          }, this.timeoutMs);
          compileTimer.unref();
        }

        const clearTimers = () => {
          input.signal.removeEventListener('abort', terminateChild);
          if (killTimer) {
            clearTimeout(killTimer);
            killTimer = null;
          }
          if (compileTimer) {
            clearTimeout(compileTimer);
            compileTimer = null;
          }
        };

        child.on('error', (err: NodeJS.ErrnoException) => {
          clearTimers();
          resolve({
            exitCode: 127,
            cancelled: wasCancelled,
            timedOut: didTimeout,
            stdout: outBuf,
            stderr: errBuf || err.message,
            spawnError: err,
          });
        });

        child.on('close', (code) => {
          clearTimers();
          resolve({
            exitCode: didTimeout ? 124 : code,
            cancelled: wasCancelled && !didTimeout,
            timedOut: didTimeout,
            stdout: outBuf,
            stderr: didTimeout
              ? `${errBuf}${errBuf ? '\n' : ''}TeX compilation timed out after ${Math.round(this.timeoutMs / 1000)}s.`
              : errBuf,
          });
        });
      });

      if (spawnError?.code === 'ENOENT') {
        const msg = `TeX command "${command}" could not be executed (ENOENT). Ensure it is installed and on PATH.`;
        return {
          exitCode: 127,
          cancelled: false,
          resolvedEngine,
          command,
          args,
          stdout,
          stderr: msg,
          pdfPath: null,
          logPath: null,
          blgPath: null,
          synctexPath: null,
          flsPath: null,
          engineMissing: true,
          engineMissingMessage: msg,
        };
      }

      if (timedOut) {
        return {
          exitCode: 124,
          cancelled: false,
          resolvedEngine,
          command,
          args,
          stdout,
          stderr,
          pdfPath: null,
          logPath: null,
          blgPath: null,
          synctexPath: null,
          flsPath: null,
        };
      }

      const stem = rootTexStem(entryTex);
      const pdfCandidate = path.join(input.outDir, `${stem}.pdf`);
      const logCandidate = path.join(input.outDir, `${stem}.log`);
      const blgCandidate = path.join(input.outDir, `${stem}.blg`);
      const synctexGzCandidate = path.join(input.outDir, `${stem}.synctex.gz`);
      const synctexRawCandidate = path.join(input.outDir, `${stem}.synctex`);
      const flsCandidate = path.join(input.outDir, `${stem}.fls`);

      const [hasPdf, hasLog, hasBlg, hasSynctexGz, hasSynctexRaw, hasFls] = await Promise.all([
        fileExists(pdfCandidate),
        fileExists(logCandidate),
        fileExists(blgCandidate),
        fileExists(synctexGzCandidate),
        fileExists(synctexRawCandidate),
        fileExists(flsCandidate),
      ]);

      return {
        exitCode,
        cancelled,
        resolvedEngine,
        command,
        args,
        stdout,
        stderr,
        pdfPath: hasPdf ? pdfCandidate : null,
        logPath: hasLog ? logCandidate : null,
        blgPath: hasBlg ? blgCandidate : null,
        synctexPath: hasSynctexGz ? synctexGzCandidate : hasSynctexRaw ? synctexRawCandidate : null,
        flsPath: hasFls ? flsCandidate : null,
      };
    } finally {
      if (draftEntryPath) {
        await fs.rm(draftEntryPath, { force: true }).catch(() => undefined);
      }
    }
  }
}

/**
 * Copy cached `.aux` and `.bbl` artifacts from the canonical build directory into a proposal
 * preview build directory so incremental preview compiles stay fast.
 */
export async function seedPreviewBuildCache(
  canonicalOutDir: string,
  previewOutDir: string,
): Promise<string[]> {
  await fs.mkdir(previewOutDir, { recursive: true });
  const copied: string[] = [];
  try {
    const entries = await fs.readdir(canonicalOutDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.endsWith('.aux') || entry.name.endsWith('.bbl')) {
        const src = path.join(canonicalOutDir, entry.name);
        const dst = path.join(previewOutDir, entry.name);
        await fs.copyFile(src, dst);
        copied.push(entry.name);
      }
    }
  } catch {
    // canonicalOutDir might not exist yet on first run
  }
  return copied;
}

/**
 * Orchestrates debounced canonical builds with mid-compile cancellation, `.fls` tracking,
 * `.log`/`.blg` diagnostic parsing, SyncTeX indexing, and isolated proposal preview builds.
 */
export class CompilerRunner extends EventEmitter {
  readonly projectId: string;
  readonly workDir: string;
  readonly canonicalOutDir: string;
  rootTex: string;
  engine: LocalEngineChoice;
  shellEscape: boolean;
  readonly debounceMs: number;
  readonly compiledByPrincipalId: string;

  private readonly driver: CompilerDriver;
  private readonly fileIdByPath: () => Record<string, string>;
  private readonly onReport?: (report: CompileReport) => Promise<void> | void;

  private debounceTimer: NodeJS.Timeout | null = null;
  private activeAbort: AbortController | null = null;
  private activeCanonicalPromise: Promise<CompileReport | null> | null = null;
  private canonicalGeneration = 0;

  private flsDependencies: Set<string> | null = null;
  private latestCanonicalBuildId: string | null = null;
  private readonly buildsById = new Map<string, StoredBuildRecord>();
  private readonly proposalBuildsById = new Map<string, StoredBuildRecord>();
  private readonly buildCacheByTarget = new Map<
    string,
    { inputHash: string; record: StoredBuildRecord }
  >();

  constructor(options: CompilerRunnerOptions) {
    super();
    this.projectId = options.projectId;
    this.workDir = path.resolve(options.workDir);
    this.canonicalOutDir = path.resolve(options.canonicalOutDir);
    this.rootTex = validateRootTexPath(this.workDir, options.rootTex ?? 'main.tex');
    this.engine = options.engine ?? 'auto';
    this.shellEscape = options.shellEscape ?? false;
    this.debounceMs = options.debounceMs ?? COMPILE_DEBOUNCE_MS;
    this.compiledByPrincipalId = options.compiledByPrincipalId ?? 'local-daemon';
    this.driver = options.driver ?? new NativeTexDriver();
    this.fileIdByPath = options.fileIdByPath ?? (() => ({}));
    this.onReport = options.onReport;
  }

  getLatestCanonicalBuild(): StoredBuildRecord | null {
    if (!this.latestCanonicalBuildId) return null;
    return this.buildsById.get(this.latestCanonicalBuildId) ?? null;
  }

  getBuild(buildId: string): StoredBuildRecord | null {
    if (buildId === 'latest') {
      return this.getLatestCanonicalBuild();
    }
    return this.buildsById.get(buildId) ?? null;
  }

  getProposalBuild(proposalId: string): StoredBuildRecord | null {
    return this.proposalBuildsById.get(proposalId) ?? null;
  }

  getSyncTeX(buildIdOrKey: string): SyncTeXIndex | null {
    if (buildIdOrKey.startsWith('proposal:')) {
      const propId = buildIdOrKey.slice('proposal:'.length);
      return this.proposalBuildsById.get(propId)?.synctex ?? null;
    }
    return this.getBuild(buildIdOrKey)?.synctex ?? null;
  }

  getFlsDependencies(): ReadonlySet<string> | null {
    return this.flsDependencies;
  }

  /**
   * Schedule a debounced canonical rebuild.
   * - Skips files outside `.fls` inputs once `.fls` is known (unless `force === true` or rootTex changed).
   * - Cancels any in-flight canonical build immediately when a newer edit arrives!
   */
  scheduleBuild(changedRelativePath?: string, opts: { force?: boolean } = {}): boolean {
    if (!opts.force && changedRelativePath && this.flsDependencies && this.flsDependencies.size > 0) {
      const normalized = changedRelativePath.replace(/\\/g, '/').replace(/^\.\//, '');
      const rootNorm = this.rootTex.replace(/\\/g, '/').replace(/^\.\//, '');
      if (normalized !== rootNorm && !this.flsDependencies.has(normalized)) {
        return false;
      }
    }

    // Cancel active in-flight compile immediately when a newer edit arrives
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.triggerCanonicalBuild();
    }, this.debounceMs);

    return true;
  }

  /**
   * Immediately run a canonical build (cancelling any pending debounce or in-flight canonical build).
   * Returns a cached result immediately (`cached: true`) when `force !== true` and inputs + PDF match.
   */
  async triggerCanonicalBuild(opts?: {
    rootTex?: string;
    revisionOid?: string;
    force?: boolean;
    fastDraft?: boolean;
  }): Promise<LocalCompileReport> {
    if (opts?.rootTex) {
      this.rootTex = validateRootTexPath(this.workDir, opts.rootTex);
    } else {
      this.rootTex = validateRootTexPath(this.workDir, this.rootTex);
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    const fastDraft = Boolean(opts?.fastDraft);
    const inputHash = await computeLocalBuildInputHash({
      engine: this.engine,
      rootTex: this.rootTex,
      fastDraft,
      workDir: this.workDir,
    });

    if (!opts?.force && !this.activeAbort) {
      const cachedEntry = this.buildCacheByTarget.get('canonical');
      if (
        cachedEntry &&
        cachedEntry.inputHash === inputHash &&
        cachedEntry.record.pdfPath &&
        (await fileExists(cachedEntry.record.pdfPath))
      ) {
        this.latestCanonicalBuildId = cachedEntry.record.buildId;
        this.buildsById.set(cachedEntry.record.buildId, cachedEntry.record);
        return { ...cachedEntry.record.report, cached: true };
      }
    }

    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }

    const generation = ++this.canonicalGeneration;
    const abortController = new AbortController();
    this.activeAbort = abortController;

    const target: CompileTarget = {
      kind: 'canonical',
      ...(opts?.revisionOid ? { revision_oid: opts.revisionOid } : {}),
    };

    const runPromise = this.executeBuild({
      workDir: this.workDir,
      outDir: this.canonicalOutDir,
      rootTex: this.rootTex,
      target,
      signal: abortController.signal,
      isCanonical: true,
      generation,
      fastDraft,
      inputHash,
    });

    this.activeCanonicalPromise = runPromise;

    const report = await runPromise;
    if (this.activeAbort === abortController) {
      this.activeAbort = null;
    }

    if (report) {
      return { ...report, cached: false };
    }

    // If cancelled, wait for the newer canonical build if one superseded us, or return a cancelled failure report
    if (this.activeCanonicalPromise && this.activeCanonicalPromise !== runPromise) {
      const next = await this.activeCanonicalPromise;
      if (next) return { ...next, cached: false };
    }

    return {
      build_id: createPrefixedId('bld'),
      project_id: this.projectId,
      target,
      engine: this.engine === 'tectonic' ? 'tectonic' : 'pdflatex',
      status: 'failed',
      duration_ms: 0,
      page_count: null,
      diagnostics: [
        {
          id: hashDiagnosticId('latexmk', this.rootTex, null, 'build_cancelled', 'Build cancelled'),
          severity: 'info',
          source: 'latexmk',
          file_id: this.fileIdByPath()[this.rootTex] ?? null,
          path: this.rootTex,
          line: null,
          column: null,
          code: 'build_cancelled',
          anchor_relpos: null,
          message: 'Build cancelled due to newer edit.',
          raw_excerpt: '',
        },
      ],
      compiled_by_principal_id: this.compiledByPrincipalId,
      created_at: new Date().toISOString(),
      cached: false,
    };
  }

  /**
   * Build an isolated proposal preview in `previewOutDir`, reusing `.aux`/`.bbl` from
   * `canonicalOutDir`, and compute `base_build_id` + `page_count_delta`.
   * Returns a cached result immediately (`cached: true`) when `force !== true` and inputs + PDF match.
   */
  async compileProposalPreview(params: {
    proposalId: string;
    previewWorkDir: string;
    previewOutDir: string;
    rootTex?: string;
    force?: boolean;
    fastDraft?: boolean;
    signal?: AbortSignal;
  }): Promise<LocalCompileReport> {
    const resolvedWorkDir = path.resolve(params.previewWorkDir);
    const resolvedOutDir = path.resolve(params.previewOutDir);
    const rootTex = validateRootTexPath(resolvedWorkDir, params.rootTex ?? this.rootTex);
    const fastDraft = Boolean(params.fastDraft);
    const cacheKey = `proposal:${params.proposalId}`;

    const inputHash = await computeLocalBuildInputHash({
      engine: this.engine,
      rootTex,
      fastDraft,
      workDir: resolvedWorkDir,
    });

    if (!params.force) {
      const cachedEntry = this.buildCacheByTarget.get(cacheKey);
      if (
        cachedEntry &&
        cachedEntry.inputHash === inputHash &&
        cachedEntry.record.pdfPath &&
        (await fileExists(cachedEntry.record.pdfPath))
      ) {
        const baseBuild = this.getLatestCanonicalBuild();
        const baseBuildId = baseBuild?.buildId ?? null;
        const pageCount = cachedEntry.record.report.page_count;
        const pageCountDelta =
          pageCount !== null &&
          baseBuild?.report.page_count !== null &&
          baseBuild?.report.page_count !== undefined
            ? pageCount - baseBuild.report.page_count
            : null;
        const report: CompileReport = {
          ...cachedEntry.record.report,
          base_build_id: baseBuildId,
          page_count_delta: pageCountDelta,
        };
        this.proposalBuildsById.set(params.proposalId, {
          ...cachedEntry.record,
          report,
        });
        return { ...report, cached: true };
      }
    }

    await seedPreviewBuildCache(this.canonicalOutDir, resolvedOutDir);

    const abortController = new AbortController();
    const onExternalAbort = () => abortController.abort();
    params.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const target: CompileTarget = {
        kind: 'proposal',
        proposal_id: params.proposalId,
      };
      const report = await this.executeBuild({
        workDir: resolvedWorkDir,
        outDir: resolvedOutDir,
        rootTex,
        target,
        signal: abortController.signal,
        isCanonical: false,
        fastDraft,
        inputHash,
      });

      if (!report) {
        throw new Error(`Proposal preview build for ${params.proposalId} was cancelled`);
      }
      return { ...report, cached: false };
    } finally {
      params.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /**
   * Cancel any pending timer or active build cleanly on shutdown.
   */
  dispose(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
  }

  private async executeBuild(params: {
    workDir: string;
    outDir: string;
    rootTex: string;
    target: CompileTarget;
    signal: AbortSignal;
    isCanonical: boolean;
    generation?: number;
    fastDraft?: boolean;
    inputHash?: string;
  }): Promise<CompileReport | null> {
    const buildId = createPrefixedId('bld');
    const startedAt = Date.now();

    this.emitLifecycle({
      type: 'building',
      projectId: this.projectId,
      target: params.target,
      buildId,
      timestamp: new Date().toISOString(),
    });

    const runResult = await this.driver.run({
      workDir: params.workDir,
      outDir: params.outDir,
      rootTex: params.rootTex,
      engine: this.engine,
      shellEscape: this.shellEscape,
      fastDraft: Boolean(params.fastDraft),
      isProposalPreview: !params.isCanonical,
      signal: params.signal,
    });

    if (
      runResult.cancelled ||
      params.signal.aborted ||
      (params.isCanonical && params.generation !== undefined && params.generation !== this.canonicalGeneration)
    ) {
      this.emitLifecycle({
        type: 'cancelled',
        projectId: this.projectId,
        target: params.target,
        buildId,
        timestamp: new Date().toISOString(),
      });
      return null;
    }

    const durationMs = Math.max(0, Date.now() - startedAt);
    const fileIdMap = this.fileIdByPath();

    let diagnostics: CompileDiagnostic[] = [];
    let texLog: string | undefined;

    if (runResult.engineMissing) {
      const msg =
        runResult.engineMissingMessage ??
        'No local TeX engine available. Install TeX Live, MiKTeX, or Tectonic.';
      diagnostics = [
        {
          id: hashDiagnosticId('latexmk', params.rootTex, null, 'engine_missing', msg),
          severity: 'error',
          source: 'latexmk',
          file_id: fileIdMap[params.rootTex] ?? null,
          path: params.rootTex,
          line: null,
          column: null,
          code: 'engine_missing',
          anchor_relpos: null,
          message: msg,
          raw_excerpt: runResult.stderr || msg,
          hint: 'Run `colatex check-env` to see detected TeX binaries and installation instructions.',
        },
      ];
    } else {
      const [loadedTexLog, blgLog] = await Promise.all([
        runResult.logPath ? fs.readFile(runResult.logPath, 'utf8').catch(() => undefined) : Promise.resolve(undefined),
        runResult.blgPath ? fs.readFile(runResult.blgPath, 'utf8').catch(() => undefined) : Promise.resolve(undefined),
      ]);
      texLog = loadedTexLog;

      diagnostics = parseCompileLogs({
        texLog,
        blgLog,
        texOptions: {
          rootDir: params.workDir,
          fileIdByPath: fileIdMap,
          defaultPath: params.rootTex,
        },
        blgOptions: {
          fileIdByPath: fileIdMap,
        },
      });

      if (runResult.exitCode !== 0 && !diagnostics.some((d) => d.severity === 'error')) {
        const fallbackMsg =
          runResult.stderr.trim() ||
          `TeX engine "${runResult.command}" exited with status ${String(runResult.exitCode)}`;
        diagnostics.unshift({
          id: hashDiagnosticId('latexmk', params.rootTex, null, 'compile_failed', fallbackMsg),
          severity: 'error',
          source: 'latexmk',
          file_id: fileIdMap[params.rootTex] ?? null,
          path: params.rootTex,
          line: null,
          column: null,
          code: 'compile_failed',
          anchor_relpos: null,
          message: fallbackMsg,
          raw_excerpt: runResult.stderr.trim().slice(0, 1000),
        });
      }
    }

    // Parse `.fls` dependencies for canonical builds
    if (params.isCanonical && runResult.flsPath) {
      const flsText = await fs.readFile(runResult.flsPath, 'utf8').catch(() => '');
      if (flsText) {
        this.flsDependencies = parseFlsDependencies(flsText, params.workDir);
      }
    }

    // Count PDF pages if PDF produced (falling back to TeX log/stdout summary line)
    let pageCount: number | null = null;
    if (runResult.pdfPath) {
      const pdfBuf = await fs.readFile(runResult.pdfPath).catch(() => null);
      if (pdfBuf) {
        pageCount = countPdfPages(pdfBuf);
      }
    }
    if (pageCount === null && runResult.pdfPath) {
      pageCount = parsePageCountFromTexOutput(texLog, runResult.stdout, runResult.stderr);
    }

    // Index SyncTeX if generated
    let synctex: SyncTeXIndex | null = null;
    if (runResult.synctexPath) {
      synctex = await loadSyncTeXFile(runResult.synctexPath, {
        rootDir: params.workDir,
        fileIdByPath: fileIdMap,
      }).catch(() => null);
    }

    const hasError =
      runResult.engineMissing ||
      runResult.exitCode !== 0 ||
      diagnostics.some((d) => d.severity === 'error');
    const hasWarning = diagnostics.some((d) => d.severity === 'warning');
    const status: CompileStatus = hasError ? 'failed' : hasWarning ? 'warnings' : 'success';

    let baseBuildId: string | null | undefined;
    let pageCountDelta: number | null | undefined;
    let pdfUrl: string | undefined;

    if (params.target.kind === 'proposal') {
      const baseBuild = this.getLatestCanonicalBuild();
      baseBuildId = baseBuild?.buildId ?? null;
      if (pageCount !== null && baseBuild?.report.page_count !== null && baseBuild?.report.page_count !== undefined) {
        pageCountDelta = pageCount - baseBuild.report.page_count;
      } else {
        pageCountDelta = null;
      }
      if (runResult.pdfPath) {
        pdfUrl = `/builds/proposal/${encodeURIComponent(params.target.proposal_id)}/output.pdf`;
      }
    } else if (runResult.pdfPath) {
      pdfUrl = `/builds/${encodeURIComponent(buildId)}/output.pdf`;
    }

    const report: CompileReport = {
      build_id: buildId,
      project_id: this.projectId,
      target: params.target,
      engine: runResult.resolvedEngine,
      status,
      duration_ms: durationMs,
      page_count: pageCount,
      ...(baseBuildId !== undefined ? { base_build_id: baseBuildId } : {}),
      ...(pageCountDelta !== undefined ? { page_count_delta: pageCountDelta } : {}),
      ...(pdfUrl ? { pdf_url: pdfUrl } : {}),
      diagnostics,
      compiled_by_principal_id: this.compiledByPrincipalId,
      created_at: new Date().toISOString(),
    };

    const record: StoredBuildRecord = {
      buildId,
      report,
      pdfPath: runResult.pdfPath,
      synctex,
      outDir: params.outDir,
      workDir: params.workDir,
      inputHash: params.inputHash,
      fastDraft: Boolean(params.fastDraft),
      createdAtMs: Date.now(),
    };

    this.buildsById.set(buildId, record);
    if (params.isCanonical) {
      this.latestCanonicalBuildId = buildId;
      if (params.inputHash && status !== 'failed' && runResult.pdfPath) {
        this.buildCacheByTarget.set('canonical', { inputHash: params.inputHash, record });
      }
    } else if (params.target.kind === 'proposal') {
      this.proposalBuildsById.set(params.target.proposal_id, record);
      if (params.inputHash && status !== 'failed' && runResult.pdfPath) {
        this.buildCacheByTarget.set(`proposal:${params.target.proposal_id}`, {
          inputHash: params.inputHash,
          record,
        });
      }
    }

    // Keep memory bounded to last 30 builds
    if (this.buildsById.size > 30) {
      const oldestKey = this.buildsById.keys().next().value;
      if (oldestKey && oldestKey !== this.latestCanonicalBuildId) {
        this.buildsById.delete(oldestKey);
      }
    }

    this.emitLifecycle({
      type: status === 'failed' ? 'failed' : 'succeeded',
      projectId: this.projectId,
      target: params.target,
      buildId,
      report,
      timestamp: report.created_at,
    });

    if (this.onReport) {
      try {
        await this.onReport(report);
      } catch {
        // Hub publish failures should never crash local compilation
      }
    }

    return report;
  }

  private emitLifecycle(event: BuildLifecycleEvent): void {
    this.emit('lifecycle', event);
    this.emit(event.type, event);
  }
}
