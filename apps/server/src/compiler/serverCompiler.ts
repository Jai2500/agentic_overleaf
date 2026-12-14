import { execFile, spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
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
import { loadSyncTeXFile, type ServerSyncTeXIndex } from './synctex.js';

const execFileAsync = promisify(execFile);

export type ServerCompileMode = 'auto' | 'on' | 'off';
export type TexEngineBinary = 'latexmk' | 'pdflatex' | 'xelatex' | 'lualatex' | 'tectonic';

export interface DiscoveredTexEngine {
  binary: TexEngineBinary;
  commandPath: string;
  resolvedEngine: CompileEngine;
  flavor: 'pdflatex' | 'xelatex' | 'lualatex';
  binDir: string | null;
  version: string | null;
}

export interface ServerCompileRunnerInput {
  workDir: string;
  outDir: string;
  rootTex: string;
  entryTex?: string;
  fastDraft?: boolean;
  engine: DiscoveredTexEngine;
  timeoutMs: number;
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
  compileTimeoutMs?: number;
  compileRunner?: ServerCompileRunner;
  pdfSigningSecret?: string;
}

export interface ServerCompileStatus {
  enabled: boolean;
  available: boolean;
  engine: string | null;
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
const DEFAULT_MAX_CONCURRENT_COMPILES = 2;
const DEFAULT_COMPILE_TIMEOUT_MS = 60_000;
const BUILD_ID_RE = /^[a-zA-Z0-9_-]{3,80}$/;
const MANIFEST_FILENAME = '.colatex-manifest.json';
const LEGACY_MANIFEST_FILENAME = '.colatex-materialized.json';
const CACHE_INDEX_FILENAME = 'cache-index.json';
const DRAFT_ENTRY_FILENAME = '.colatex-draft-entry.tex';
const MATERIALIZE_CONCURRENCY = 8;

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
}

/**
 * Concurrency-safe build queue with:
 * 1. Per-key mutual exclusion (never runs two builds for the same target simultaneously)
 * 2. Trailing coalescing (N concurrent requests arriving while a build is active share a single
 *    coalesced follow-up run executing the freshest task — at most 1 trailing run)
 * 3. Global semaphore bounding total concurrent TeX subprocesses across the Hub
 */
export class KeyedBuildQueue {
  private readonly maxConcurrent: number;
  private activeGlobal = 0;
  private readonly semaphoreWaiters: Array<() => void> = [];
  private readonly keys = new Map<string, KeyState>();

  constructor(maxConcurrent = DEFAULT_MAX_CONCURRENT_COMPILES) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
  }

  getActiveCount(): number {
    return this.activeGlobal;
  }

  getQueuedKeyCount(): number {
    return this.keys.size;
  }

  private acquireSemaphore(): Promise<void> {
    if (this.activeGlobal < this.maxConcurrent) {
      this.activeGlobal += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.semaphoreWaiters.push(() => {
        this.activeGlobal += 1;
        resolve();
      });
    });
  }

  private releaseSemaphore(): void {
    this.activeGlobal = Math.max(0, this.activeGlobal - 1);
    const next = this.semaphoreWaiters.shift();
    if (next) {
      next();
    }
  }

  private async runWithSemaphore<T>(task: () => Promise<T>): Promise<T> {
    await this.acquireSemaphore();
    try {
      return await task();
    } finally {
      this.releaseSemaphore();
    }
  }

  private drainTrailing(key: string, state: KeyState): void {
    const slot = state.pending;
    if (!slot) {
      this.keys.delete(key);
      return;
    }
    state.pending = null;
    this.runWithSemaphore(slot.task).then(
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

  enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.keys.get(key);
    if (!existing) {
      const state: KeyState = { pending: null };
      this.keys.set(key, state);
      return new Promise<T>((resolve, reject) => {
        this.runWithSemaphore(task).then(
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
  if (
    normalized.startsWith('/') ||
    /^[a-zA-Z]:/.test(normalized) ||
    normalized.split('/').some((seg) => seg === '..')
  ) {
    throw new AppError(400, 'invalid_path', `Unsafe file path '${relPath}'`);
  }
  const cleanRel = normalized.replace(/^\.\/+/, '').replace(/\/+/g, '/');
  if (!cleanRel || cleanRel === '.') {
    throw new AppError(400, 'invalid_path', `Invalid empty file path '${relPath}'`);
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
  const streamToken = Buffer.from('stream');
  const endstreamToken = Buffer.from('endstream');
  let searchOffset = 0;

  while (searchOffset < pdfBuffer.length) {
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
      try {
        inflatedTexts.push(zlib.inflateSync(rawSlice).toString('latin1'));
      } catch {
        try {
          inflatedTexts.push(zlib.inflateRawSync(rawSlice).toString('latin1'));
        } catch {
          // ignore unreadable streams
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

  const binaries: TexEngineBinary[] = ['latexmk', 'pdflatex', 'xelatex', 'lualatex', 'tectonic'];
  const results = await Promise.all(binaries.map((b) => probeTexBinary(b, dirs)));
  const byName = Object.fromEntries(binaries.map((b, i) => [b, results[i]])) as Record<
    TexEngineBinary,
    Awaited<ReturnType<typeof probeTexBinary>>
  >;

  if (byName.latexmk.available && byName.pdflatex.available) {
    return {
      binary: 'latexmk',
      commandPath: byName.latexmk.commandPath,
      resolvedEngine: 'pdflatex',
      flavor: 'pdflatex',
      binDir: byName.latexmk.binDir ?? byName.pdflatex.binDir,
      version: byName.latexmk.version,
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
    };
  }
  if (byName.latexmk.available && byName.lualatex.available) {
    return {
      binary: 'latexmk',
      commandPath: byName.latexmk.commandPath,
      resolvedEngine: 'lualatex',
      flavor: 'lualatex',
      binDir: byName.latexmk.binDir ?? byName.lualatex.binDir,
      version: byName.latexmk.version,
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
    };
  }
  if (byName.lualatex.available) {
    return {
      binary: 'lualatex',
      commandPath: byName.lualatex.commandPath,
      resolvedEngine: 'lualatex',
      flavor: 'lualatex',
      binDir: byName.lualatex.binDir,
      version: byName.lualatex.version,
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

  if (engine.binary === 'latexmk') {
    if (fastDraft) {
      return [
        '-synctex=1',
        '-file-line-error',
        '-interaction=nonstopmode',
        '-no-shell-escape',
        `-output-directory=${outDir}`,
        rootTex,
      ];
    }
    const modeFlag =
      engine.flavor === 'xelatex'
        ? '-xelatex'
        : engine.flavor === 'lualatex'
          ? '-lualatex'
          : '-pdf';
    return [
      modeFlag,
      '-synctex=1',
      '-file-line-error',
      '-interaction=nonstopmode',
      '-recorder',
      '-no-shell-escape',
      `-outdir=${outDir}`,
      rootTex,
    ];
  }

  if (engine.binary === 'tectonic') {
    const args = [
      '-X',
      'compile',
      rootTex,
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
    rootTex,
  ];
}

function rootTexStem(rootTex: string): string {
  const parsed = path.posix.parse(rootTex.replace(/\\/g, '/'));
  return parsed.name || 'main';
}

function resolveDirectFlavorCommand(engine: DiscoveredTexEngine): string {
  if (engine.binDir) {
    const candidate = path.join(engine.binDir, engine.flavor);
    if (existsSync(candidate)) return candidate;
  }
  return engine.flavor;
}

export const defaultServerCompileRunner: ServerCompileRunner = async (input) => {
  const { workDir, outDir, rootTex, entryTex = rootTex, fastDraft = false, engine, timeoutMs } =
    input;
  await fs.mkdir(outDir, { recursive: true });

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (engine.binDir) {
    const currentPath = childEnv.PATH ?? '';
    const entries = currentPath.split(path.delimiter).filter(Boolean);
    if (!entries.includes(engine.binDir)) {
      childEnv.PATH = currentPath ? `${engine.binDir}${path.delimiter}${currentPath}` : engine.binDir;
    }
  }

  const spawnTex = (command: string, args: string[]) =>
    new Promise<{ exitCode: number; timedOut: boolean; stdout: string; stderr: string; enoent: boolean }>(
      (resolve) => {
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        let enoent = false;

        const child = spawn(command, args, {
          cwd: workDir,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        const maxCapture = 512 * 1024;
        child.stdout.on('data', (chunk: Buffer) => {
          if (stdout.length < maxCapture) stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk: Buffer) => {
          if (stderr.length < maxCapture) stderr += chunk.toString('utf8');
        });

        let killEscalation: NodeJS.Timeout | null = null;
        const timeoutTimer = setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
          killEscalation = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // already exited
            }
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
    runCommand = resolveDirectFlavorCommand(engine);
  }

  let procResult = await spawnTex(runCommand, runArgs);
  if (procResult.enoent && engine.binary === 'latexmk' && fastDraft) {
    // Fallback cleanly to latexmk if the direct flavor binary was unavailable
    runCommand = engine.commandPath;
    runArgs = buildSecureTexArgs(engine, outDir, entryTex, { fastDraft: false });
    procResult = await spawnTex(runCommand, runArgs);
  }

  const { exitCode, timedOut, stdout, stderr } = procResult;

  const stem = rootTexStem(entryTex);
  const candidatePdf = path.join(outDir, `${stem}.pdf`);
  const candidateLog = path.join(outDir, `${stem}.log`);
  const candidateBlg = path.join(outDir, `${stem}.blg`);
  const candidateSynctexGz = path.join(outDir, `${stem}.synctex.gz`);
  const candidateSynctexRaw = path.join(outDir, `${stem}.synctex`);

  return {
    exitCode,
    timedOut,
    stdout,
    stderr,
    pdfPath: existsSync(candidatePdf) ? candidatePdf : null,
    logPath: existsSync(candidateLog) ? candidateLog : null,
    blgPath: existsSync(candidateBlg) ? candidateBlg : null,
    synctexPath: existsSync(candidateSynctexGz)
      ? candidateSynctexGz
      : existsSync(candidateSynctexRaw)
        ? candidateSynctexRaw
        : null,
  };
};

// ============================================================================
// ServerCompiler Orchestrator
// ============================================================================

export class ServerCompiler {
  private readonly kernel: DomainKernel;
  private readonly cacheRootDir: string;
  private readonly mode: ServerCompileMode;
  private readonly texBinDir?: string;
  private readonly compileTimeoutMs: number;
  private readonly compileRunner: ServerCompileRunner;
  private readonly hasCustomRunner: boolean;
  private readonly pdfSigningSecret: Buffer;
  readonly queue: KeyedBuildQueue;

  private discoveredEngine: DiscoveredTexEngine | null = null;
  private initialized = false;
  private readonly activeCanonicalBuildByProject = new Map<string, string>();
  private readonly synctexCache = new Map<string, ServerSyncTeXIndex>();
  private readonly buildCacheByProject = new Map<string, Map<string, CachedBuildEntry>>();

  constructor(kernel: DomainKernel, config: ServerCompilerConfig) {
    this.kernel = kernel;
    this.cacheRootDir = path.join(path.resolve(config.dataDir), 'compile-cache');
    this.mode = config.mode ?? 'auto';
    this.texBinDir = config.texBinDir;
    this.compileTimeoutMs = config.compileTimeoutMs ?? DEFAULT_COMPILE_TIMEOUT_MS;
    this.hasCustomRunner = Boolean(config.compileRunner);
    this.compileRunner = config.compileRunner ?? defaultServerCompileRunner;
    this.pdfSigningSecret = config.pdfSigningSecret
      ? Buffer.from(config.pdfSigningSecret, 'utf8')
      : randomBytes(32);
    this.queue = new KeyedBuildQueue(config.maxConcurrentCompiles ?? DEFAULT_MAX_CONCURRENT_COMPILES);
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    if (this.mode === 'off') {
      this.discoveredEngine = null;
      return;
    }

    if (this.hasCustomRunner) {
      this.discoveredEngine = {
        binary: 'tectonic',
        commandPath: 'tectonic',
        resolvedEngine: 'tectonic',
        flavor: 'pdflatex',
        binDir: null,
        version: 'mock-runner',
      };
      return;
    }

    this.discoveredEngine = await discoverServerTexEngine({ texBinDir: this.texBinDir });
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

  getStartupSummary(): string {
    if (!this.isEnabled()) return 'disabled';
    if (!this.discoveredEngine) return 'unavailable (no TeX engine found)';
    return `enabled (${this.getEngineName()})`;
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

  private async getProjectBuildCache(projectId: string): Promise<Map<string, CachedBuildEntry>> {
    let cache = this.buildCacheByProject.get(projectId);
    if (cache) return cache;

    cache = new Map<string, CachedBuildEntry>();
    const indexPath = this.getProjectCacheIndexPath(projectId);
    try {
      const raw = await fs.readFile(indexPath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, CachedBuildEntry>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [hash, entry] of Object.entries(parsed)) {
          if (entry && typeof entry.build_id === 'string' && typeof entry.pdf_url === 'string') {
            cache.set(hash, entry);
          }
        }
      }
    } catch {
      // Cache index does not exist yet
    }
    this.buildCacheByProject.set(projectId, cache);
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

    return {
      enabled: this.isEnabled(),
      available: this.isAvailable(),
      engine: this.getEngineName(),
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
    textFiles: Record<string, string>,
    binaryHashes: Record<string, string>,
  ): Promise<void> {
    await fs.mkdir(workDir, { recursive: true });
    const outDir = path.join(workDir, 'build');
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
      const target = resolveContainedPath(workDir, relPath);
      const hash = sha256Text(text);
      desiredHashes[relPath] = hash;
      if (prevHashes[relPath] === hash && existsSync(target)) {
        // Zero-I/O skip: unchanged text file preserves mtime for incremental TeX builds
        continue;
      }
      pendingWrites.push({ relPath, target, kind: 'text', text });
    }

    for (const [relPath, blobSha] of Object.entries(binaryHashes)) {
      const target = resolveContainedPath(workDir, relPath);
      const normalizedSha = blobSha.toLowerCase();
      desiredHashes[relPath] = normalizedSha;
      if (prevHashes[relPath] === normalizedSha && existsSync(target)) {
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
    if (existsSync(legacyManifestPath)) {
      await fs.rm(legacyManifestPath, { force: true }).catch(() => {});
    }
  }

  private async persistImmutableArtifacts(
    projectId: string,
    buildId: string,
    pdfPath: string | null,
    synctexPath: string | null,
  ): Promise<{ pdfSaved: boolean; pdfBuffer: Buffer | null; synctexSaved: boolean }> {
    const buildsDir = this.getProjectBuildsDir(projectId);
    await fs.mkdir(buildsDir, { recursive: true });

    let pdfSaved = false;
    let pdfBuffer: Buffer | null = null;
    if (pdfPath && existsSync(pdfPath)) {
      pdfBuffer = await fs.readFile(pdfPath);
      const finalPdf = this.getBuildPdfFilePath(projectId, buildId);
      const tmpPdf = `${finalPdf}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmpPdf, pdfBuffer);
      await fs.rename(tmpPdf, finalPdf);
      pdfSaved = true;
    }

    let synctexSaved = false;
    if (synctexPath && existsSync(synctexPath)) {
      const rawSynctex = await fs.readFile(synctexPath);
      const isGzip = rawSynctex.length >= 2 && rawSynctex[0] === 0x1f && rawSynctex[1] === 0x8b;
      const gzBuffer = isGzip ? rawSynctex : zlib.gzipSync(rawSynctex);
      const finalSynctex = this.getBuildSynctexFilePath(projectId, buildId);
      const tmpSynctex = `${finalSynctex}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmpSynctex, gzBuffer);
      await fs.rename(tmpSynctex, finalSynctex);
      synctexSaved = true;
    }

    if (pdfSaved) {
      await this.pruneOldBuildArtifacts(projectId);
    }

    return { pdfSaved, pdfBuffer, synctexSaved };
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
      textFiles,
      binaryHashes,
      target,
      engine,
      baseCanonicalReport,
      options,
    } = params;

    const fastDraft = Boolean(options?.fastDraft);
    const force = Boolean(options?.force);

    const rootTex = this.resolveRootTexPath(projectId, textFiles);
    resolveContainedPath(workDir, rootTex);

    const engineKey = `${engine.binary}:${engine.resolvedEngine}:${engine.flavor}`;
    const inputHash = computeBuildInputHash({
      engine: engineKey,
      rootTex,
      fastDraft,
      textFiles,
      binaryHashes,
    });

    // O(1) Content-addressable build cache lookup (zero disk materialization, zero TeX spawn!)
    const projectCache = await this.getProjectBuildCache(projectId);
    if (!force) {
      const cachedEntry = projectCache.get(inputHash);
      if (cachedEntry && existsSync(this.getBuildPdfFilePath(projectId, cachedEntry.build_id))) {
        if (target.kind === 'canonical') {
          this.activeCanonicalBuildByProject.set(projectId, cachedEntry.build_id);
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

    await this.materializeWorkspace(workDir, textFiles, binaryHashes);
    const outDir = path.join(workDir, 'build');
    const buildId = createPrefixedId('bld');
    const startedAt = Date.now();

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
    } else if (existsSync(draftEntryPath)) {
      await fs.rm(draftEntryPath, { force: true }).catch(() => {});
    }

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
      });
    } finally {
      if (fastDraft) {
        await fs.rm(draftEntryPath, { force: true }).catch(() => {});
      }
    }
    const durationMs = Math.max(0, Date.now() - startedAt);

    const { pdfSaved, pdfBuffer } = await this.persistImmutableArtifacts(
      projectId,
      buildId,
      runResult.pdfPath,
      runResult.synctexPath,
    );

    const texLog =
      runResult.logPath && existsSync(runResult.logPath)
        ? await fs.readFile(runResult.logPath, 'utf8').catch(() => '')
        : '';
    const blgLog =
      runResult.blgPath && existsSync(runResult.blgPath)
        ? await fs.readFile(runResult.blgPath, 'utf8').catch(() => '')
        : '';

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
      (pdfBuffer ? countPdfPages(pdfBuffer) : null) ??
      parsePageCountFromTexOutput(texLog, runResult.stdout, runResult.stderr);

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

    if (pdfSaved && status !== 'failed') {
      projectCache.set(inputHash, {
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
      pdf_url: pdfUrl,
      cached: false,
    };
  }

  async compileCanonical(
    ctx: AuthContext,
    projectId: string,
    options?: ServerCompileOptions,
  ): Promise<ServerCompileResult> {
    this.kernel.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'compile.canonical',
    });
    const engine = this.assertAvailable();

    return this.queue.enqueue(`canonical:${projectId}`, async () => {
      const workDir = resolveContainedPath(this.cacheRootDir, `${projectId}/canonical`);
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
        textFiles,
        binaryHashes,
        target: {
          kind: 'canonical',
          ...(headRev?.git_commit_oid ? { revision_oid: headRev.git_commit_oid } : {}),
        },
        engine,
        options,
      });
    });
  }

  async compileProposal(
    ctx: AuthContext,
    projectId: string,
    proposalId: string,
    options?: ServerCompileOptions,
  ): Promise<ServerCompileResult> {
    this.kernel.middleware.authorize(ctx, projectId, {
      requiredCapability: 'observer',
      action: 'compile.proposal',
      targetType: 'proposal',
      targetId: proposalId,
    });
    const engine = this.assertAvailable();
    // Validate proposal existence & visibility before enqueueing
    this.kernel.getVisibleProposal(ctx, projectId, proposalId);

    return this.queue.enqueue(`proposal:${projectId}:${proposalId}`, async () => {
      const proposal = this.kernel.getVisibleProposal(ctx, projectId, proposalId);
      const workDir = resolveContainedPath(
        this.cacheRootDir,
        `${projectId}/proposals/${proposal.id}`,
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

      // Overlay touched text files from proposal's Git head commit
      for (const touchedPath of proposal.files_touched) {
        if (proposedAssetPaths.has(touchedPath)) continue;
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
        textFiles,
        binaryHashes,
        target: { kind: 'proposal', proposal_id: proposal.id },
        engine,
        baseCanonicalReport,
        options,
      });
    });
  }

  createSignedPdfToken(
    projectId: string,
    buildId: string,
    ttlSeconds = 900,
  ): { sig: string; expiresAt: string } {
    const safeBuildId = validateBuildId(buildId);
    const exp = Math.floor(Date.now() / 1000) + Math.max(1, Math.floor(ttlSeconds));
    const mac = createHmac('sha256', this.pdfSigningSecret)
      .update(`${projectId}\0${safeBuildId}\0${exp}`)
      .digest('base64url');
    return {
      sig: `${exp}.${mac}`,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  verifySignedPdfToken(projectId: string, buildId: string, sig: string): boolean {
    if (!sig || typeof sig !== 'string' || !BUILD_ID_RE.test(buildId)) return false;
    const parts = sig.split('.');
    if (parts.length !== 2) return false;
    const [expStr, providedMac] = parts;
    if (!/^\d+$/.test(expStr) || !providedMac) return false;

    const exp = Number.parseInt(expStr, 10);
    if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
      return false;
    }

    const expectedMac = createHmac('sha256', this.pdfSigningSecret)
      .update(`${projectId}\0${buildId}\0${exp}`)
      .digest('base64url');

    const a = Buffer.from(providedMac, 'utf8');
    const b = Buffer.from(expectedMac, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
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
    if (!this.verifySignedPdfToken(projectId, buildId, sig)) {
      throw new AppError(
        401,
        'invalid_pdf_signature',
        'Signed PDF download link is invalid or has expired',
      );
    }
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
    return this.statBuildPdfFile(projectId, buildId);
  }

  private async loadBuildSyncTeX(
    projectId: string,
    buildId: string,
  ): Promise<ServerSyncTeXIndex> {
    const safeBuildId = validateBuildId(buildId);
    const cacheKey = `${projectId}:${safeBuildId}`;
    const cached = this.synctexCache.get(cacheKey);
    if (cached) return cached;

    const synctexPath = this.getBuildSynctexFilePath(projectId, safeBuildId);
    if (!existsSync(synctexPath)) {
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

    if (this.synctexCache.size >= 16) {
      const oldestKey = this.synctexCache.keys().next().value;
      if (oldestKey) this.synctexCache.delete(oldestKey);
    }
    this.synctexCache.set(cacheKey, index);
    return index;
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
