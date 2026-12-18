import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_COMPILE_TIMEOUT_MS,
  DEFAULT_MAX_CONCURRENT_COMPILES,
  DEFAULT_MAX_CONCURRENT_COMPILES_PER_PROJECT,
  KeyedBuildQueue,
  createServer,
  parseCliArgs,
  purgeTransientTexAuxFiles,
  resolveDefaultCompileCacheDir,
  type ColatexServerInstance,
  type ServerCompileRunner,
} from '../src/index.js';

const MINIMAL_PDF_BYTES = Buffer.from(
  '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n',
  'utf8',
);

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 10));
}

function createMockPdfRunner(
  onStart?: (input: Parameters<ServerCompileRunner>[0]) => Promise<void>,
): ServerCompileRunner {
  return async (input) => {
    await fs.mkdir(input.outDir, { recursive: true });
    if (onStart) {
      await onStart(input);
    }
    const pdfPath = path.join(input.outDir, 'main.pdf');
    const logPath = path.join(input.outDir, 'main.log');
    await fs.writeFile(pdfPath, MINIMAL_PDF_BYTES);
    await fs.writeFile(logPath, 'Output written on main.pdf (1 page, 200 bytes).\n', 'utf8');
    return {
      exitCode: 0,
      timedOut: false,
      stdout: 'Output written on main.pdf (1 page, 200 bytes).\n',
      stderr: '',
      pdfPath,
      logPath,
      blgPath: null,
      synctexPath: null,
    };
  };
}

describe('ServerCompiler performance, fairness & secure cache directory', () => {
  const servers: ColatexServerInstance[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) await s.stop();
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop();
      if (d) await fs.rm(d, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function makeTempDir(prefix = 'colatex-compiler-test-'): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('uses 180_000ms default timeout, 4 global concurrency, and 2 per-project concurrency', async () => {
    expect(DEFAULT_COMPILE_TIMEOUT_MS).toBe(180_000);
    expect(DEFAULT_MAX_CONCURRENT_COMPILES).toBe(4);
    expect(DEFAULT_MAX_CONCURRENT_COMPILES_PER_PROJECT).toBe(2);

    const dataDir = await makeTempDir();
    const server = await createServer({
      port: 0,
      dataDir,
      serverCompile: 'auto',
      compileRunner: createMockPdfRunner(),
      logger: false,
    });
    servers.push(server);

    expect(server.serverCompiler.getCompileTimeoutMs()).toBe(180_000);
    expect(server.serverCompiler.queue.getMaxConcurrent()).toBe(4);
    expect(server.serverCompiler.queue.getMaxConcurrentPerGroup()).toBe(2);
  });

  it('KeyedBuildQueue caps Project A at 2 concurrent compiles while letting Project B run in slots 3 & 4 without head-of-line blocking', async () => {
    const queue = new KeyedBuildQueue(4, 2);
    const started: string[] = [];
    const gates: Record<string, Deferred<void>> = {};
    let activeA = 0;
    let activeB = 0;
    let peakA = 0;
    let peakB = 0;
    let peakGlobal = 0;

    const launch = (id: string, group: 'projA' | 'projB') => {
      gates[id] = createDeferred<void>();
      return queue.enqueue(
        `key:${id}`,
        async () => {
          started.push(id);
          if (group === 'projA') {
            activeA += 1;
            peakA = Math.max(peakA, activeA);
          } else {
            activeB += 1;
            peakB = Math.max(peakB, activeB);
          }
          peakGlobal = Math.max(peakGlobal, queue.getActiveCount());
          try {
            await gates[id].promise;
            return id;
          } finally {
            if (group === 'projA') activeA -= 1;
            else activeB -= 1;
          }
        },
        group,
      );
    };

    // Enqueue 4 distinct builds for Project A: only 2 may run concurrently
    const pA1 = launch('A1', 'projA');
    const pA2 = launch('A2', 'projA');
    const pA3 = launch('A3', 'projA');
    const pA4 = launch('A4', 'projA');
    await flushMicrotasks();

    expect(started).toEqual(['A1', 'A2']);
    expect(queue.getActiveCount()).toBe(2);
    expect(queue.getActiveCountForGroup('projA')).toBe(2);

    // Enqueue 3 distinct builds for Project B while A3 & A4 are waiting:
    // B1 & B2 must immediately take global slots 3 & 4
    const pB1 = launch('B1', 'projB');
    const pB2 = launch('B2', 'projB');
    const pB3 = launch('B3', 'projB');
    await flushMicrotasks();

    expect(started).toEqual(['A1', 'A2', 'B1', 'B2']);
    expect(queue.getActiveCount()).toBe(4);
    expect(queue.getActiveCountForGroup('projA')).toBe(2);
    expect(queue.getActiveCountForGroup('projB')).toBe(2);

    // Finish B1: A3 & A4 are ahead of B3 in semaphoreWaiters, but projA is still at cap (2).
    // drain() must skip A3 & A4 and immediately start B3 (zero head-of-line blocking).
    gates.B1.resolve();
    await flushMicrotasks();

    expect(started).toEqual(['A1', 'A2', 'B1', 'B2', 'B3']);
    expect(queue.getActiveCount()).toBe(4);
    expect(queue.getActiveCountForGroup('projA')).toBe(2);
    expect(queue.getActiveCountForGroup('projB')).toBe(2);

    // Finish A1: now projA drops to 1 and A3 starts in FIFO order
    gates.A1.resolve();
    await flushMicrotasks();
    expect(started).toEqual(['A1', 'A2', 'B1', 'B2', 'B3', 'A3']);

    // Finish remaining tasks
    gates.A2.resolve();
    gates.B2.resolve();
    gates.B3.resolve();
    await flushMicrotasks();
    expect(started).toEqual(['A1', 'A2', 'B1', 'B2', 'B3', 'A3', 'A4']);

    gates.A3.resolve();
    gates.A4.resolve();

    const results = await Promise.all([pA1, pA2, pA3, pA4, pB1, pB2, pB3]);
    expect(results).toEqual(['A1', 'A2', 'A3', 'A4', 'B1', 'B2', 'B3']);
    expect(peakA).toBe(2);
    expect(peakB).toBe(2);
    expect(peakGlobal).toBe(4);
    expect(queue.getActiveCount()).toBe(0);
    expect(queue.getQueuedKeyCount()).toBe(0);
  });

  it('KeyedBuildQueue preserves per-key serialization and single trailing coalescing with groupKey', async () => {
    const queue = new KeyedBuildQueue(4, 2);
    const gate = createDeferred<void>();
    const runs: number[] = [];

    const p1 = queue.enqueue(
      'canonical:prj1',
      async () => {
        runs.push(1);
        await gate.promise;
        return 'run-1';
      },
      'prj1',
    );
    const p2 = queue.enqueue(
      'canonical:prj1',
      async () => {
        runs.push(2);
        return 'run-2-stale';
      },
      'prj1',
    );
    const p3 = queue.enqueue(
      'canonical:prj1',
      async () => {
        runs.push(3);
        return 'run-3-fresh';
      },
      'prj1',
    );

    await flushMicrotasks();
    expect(runs).toEqual([1]);

    gate.resolve();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toBe('run-1');
    expect(r2).toBe('run-3-fresh');
    expect(r3).toBe('run-3-fresh');
    expect(runs).toEqual([1, 3]);
  });

  it('enforces 0o700 permissions on custom compileCacheDir', async () => {
    const baseDir = await makeTempDir();
    const dataDir = path.join(baseDir, 'data');
    const customCacheDir = path.join(baseDir, 'custom-compile-cache');
    // Pre-create with overly permissive 0o755 mode to verify tightening to 0o700
    await fs.mkdir(customCacheDir, { recursive: true, mode: 0o755 });
    await fs.chmod(customCacheDir, 0o755);

    const server = await createServer({
      port: 0,
      dataDir,
      compileCacheDir: customCacheDir,
      serverCompile: 'auto',
      compileRunner: createMockPdfRunner(),
      logger: false,
    });
    servers.push(server);

    expect(server.serverCompiler.getCacheRootDir()).toBe(path.resolve(customCacheDir));
    if (process.platform !== 'win32') {
      const st = await fs.lstat(customCacheDir);
      expect(st.isDirectory()).toBe(true);
      expect(st.isSymbolicLink()).toBe(false);
      expect(st.mode & 0o777).toBe(0o700);
    }
  });

  it('refuses a symlinked compileCacheDir and falls back to a safe 0o700 directory without touching the symlink target', async () => {
    const baseDir = await makeTempDir();
    const dataDir = path.join(baseDir, 'data');
    const victimDir = path.join(baseDir, 'victim-target');
    await fs.mkdir(victimDir, { recursive: true, mode: 0o755 });
    await fs.chmod(victimDir, 0o755);

    const symlinkCacheDir = path.join(baseDir, 'symlink-cache');
    await fs.symlink(victimDir, symlinkCacheDir);

    const server = await createServer({
      port: 0,
      dataDir,
      compileCacheDir: symlinkCacheDir,
      serverCompile: 'auto',
      compileRunner: createMockPdfRunner(),
      logger: false,
    });
    servers.push(server);

    const actualCacheDir = server.serverCompiler.getCacheRootDir();
    // Ensure cleanup of the mkdtemp fallback dir
    tempDirs.push(actualCacheDir);

    expect(actualCacheDir).not.toBe(path.resolve(symlinkCacheDir));
    expect(actualCacheDir).not.toBe(path.resolve(victimDir));

    const actualStat = await fs.lstat(actualCacheDir);
    expect(actualStat.isSymbolicLink()).toBe(false);
    expect(actualStat.isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(actualStat.mode & 0o777).toBe(0o700);
      // Symlink target permissions must remain completely untouched
      const victimStat = await fs.lstat(victimDir);
      expect(victimStat.mode & 0o777).toBe(0o755);
    }
  });

  it('refuses a custom compileCacheDir under a symlinked ancestor inside tmpdir', async () => {
    const baseDir = await makeTempDir();
    const dataDir = path.join(baseDir, 'data');
    const victimDir = path.join(baseDir, 'victim-ancestor');
    await fs.mkdir(victimDir, { recursive: true, mode: 0o755 });
    const symlinkAncestor = path.join(baseDir, 'link-parent');
    await fs.symlink(victimDir, symlinkAncestor);
    const nestedCacheDir = path.join(symlinkAncestor, 'sub-cache');

    const server = await createServer({
      port: 0,
      dataDir,
      compileCacheDir: nestedCacheDir,
      serverCompile: 'auto',
      compileRunner: createMockPdfRunner(),
      logger: false,
    });
    servers.push(server);

    const actualCacheDir = server.serverCompiler.getCacheRootDir();
    tempDirs.push(actualCacheDir);

    expect(actualCacheDir).not.toBe(path.resolve(nestedCacheDir));
    // Must never have created 'sub-cache' inside the symlink target
    await expect(fs.lstat(path.join(victimDir, 'sub-cache'))).rejects.toThrow();
    const actualStat = await fs.lstat(actualCacheDir);
    expect(actualStat.isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(actualStat.mode & 0o777).toBe(0o700);
    }
  });

  it('parseCliArgs parses all 4 compiler flags (space and = forms) and env vars cleanly', () => {
    const fromEnv = parseCliArgs([], {
      COLATEX_COMPILE_TIMEOUT_MS: '240000',
      COLATEX_MAX_CONCURRENT_COMPILES: '6',
      COLATEX_MAX_CONCURRENT_COMPILES_PER_PROJECT: '3',
      COLATEX_COMPILE_CACHE_DIR: '/tmp/colatex-env-cache',
    });
    expect(fromEnv.compileTimeoutMs).toBe(240_000);
    expect(fromEnv.maxConcurrentCompiles).toBe(6);
    expect(fromEnv.maxConcurrentCompilesPerProject).toBe(3);
    expect(fromEnv.compileCacheDir).toBe(path.resolve('/tmp/colatex-env-cache'));

    const fromSpaceFlags = parseCliArgs(
      [
        '--compile-timeout',
        '300000',
        '--max-concurrent-compiles',
        '8',
        '--max-concurrent-compiles-per-project',
        '4',
        '--compile-cache-dir',
        '/tmp/colatex-flag-cache',
      ],
      {},
    );
    expect(fromSpaceFlags.compileTimeoutMs).toBe(300_000);
    expect(fromSpaceFlags.maxConcurrentCompiles).toBe(8);
    expect(fromSpaceFlags.maxConcurrentCompilesPerProject).toBe(4);
    expect(fromSpaceFlags.compileCacheDir).toBe(path.resolve('/tmp/colatex-flag-cache'));

    const fromEqualsFlags = parseCliArgs(
      [
        '--compile-timeout=150000',
        '--max-concurrent-compiles=5',
        '--max-concurrent-compiles-per-project=2',
        '--compile-cache-dir=/tmp/colatex-eq-cache',
      ],
      {
        COLATEX_COMPILE_TIMEOUT_MS: '999999',
        COLATEX_MAX_CONCURRENT_COMPILES: '99',
        COLATEX_MAX_CONCURRENT_COMPILES_PER_PROJECT: '99',
        COLATEX_COMPILE_CACHE_DIR: '/tmp/should-be-overridden',
      },
    );
    expect(fromEqualsFlags.compileTimeoutMs).toBe(150_000);
    expect(fromEqualsFlags.maxConcurrentCompiles).toBe(5);
    expect(fromEqualsFlags.maxConcurrentCompilesPerProject).toBe(2);
    expect(fromEqualsFlags.compileCacheDir).toBe(path.resolve('/tmp/colatex-eq-cache'));

    const invalidIgnored = parseCliArgs(
      [
        '--compile-timeout=0',
        '--max-concurrent-compiles=-2',
        '--max-concurrent-compiles-per-project=abc',
      ],
      {},
    );
    expect(invalidIgnored.compileTimeoutMs).toBeUndefined();
    expect(invalidIgnored.maxConcurrentCompiles).toBeUndefined();
    expect(invalidIgnored.maxConcurrentCompilesPerProject).toBeUndefined();
  });

  it('resolveDefaultCompileCacheDir defaults to local /tmp on Linux only when dataDir is outside tmpdir', () => {
    const fakeDataDir = '/mnt/home_lustre/alice/colatex-data';
    const expectedHash = createHash('sha256')
      .update(path.resolve(fakeDataDir), 'utf8')
      .digest('hex')
      .slice(0, 12);

    expect(
      resolveDefaultCompileCacheDir(fakeDataDir, undefined, {
        platform: 'linux',
        tmpDir: '/tmp',
        uid: 1234,
      }),
    ).toBe(path.join('/tmp', `colatex-compile-1234-${expectedHash}`));

    // When dataDir is already inside tmpdir, return undefined (keep <dataDir>/compile-cache)
    expect(
      resolveDefaultCompileCacheDir('/tmp/colatex-test-data', undefined, {
        platform: 'linux',
        tmpDir: '/tmp',
        uid: 1234,
      }),
    ).toBeUndefined();

    // Non-Linux platforms keep default <dataDir>/compile-cache unless explicit
    expect(
      resolveDefaultCompileCacheDir(fakeDataDir, undefined, {
        platform: 'darwin',
        tmpDir: '/tmp',
        uid: 1234,
      }),
    ).toBeUndefined();

    // Explicit override always wins on any platform
    expect(
      resolveDefaultCompileCacheDir(fakeDataDir, '/var/tmp/my-cache', {
        platform: 'darwin',
        tmpDir: '/tmp',
        uid: 1234,
      }),
    ).toBe(path.resolve('/var/tmp/my-cache'));
  });

  it('purges transient TeX aux files after log parsing on timeout and sets an error-preceded hint when a TeX error preceded the timeout', async () => {
    const dataDir = await makeTempDir();
    let capturedOutDir = '';
    let capturedWorkDir = '';
    let emitPriorTexError = true;

    const timeoutRunner: ServerCompileRunner = async (input) => {
      capturedOutDir = input.outDir;
      capturedWorkDir = input.workDir;
      await fs.mkdir(path.join(input.outDir, 'sections'), { recursive: true });
      // Simulate truncated/transient files left behind when pdflatex/latexmk is SIGKILLed mid-run
      await fs.writeFile(
        path.join(input.outDir, 'main.aux'),
        '\\relax\n\\@writefile{toc}{\\contentsline {section}{Truncated',
        'utf8',
      );
      await fs.writeFile(path.join(input.outDir, 'sections', 'chap1.aux'), '\\relax\n', 'utf8');
      await fs.writeFile(path.join(input.outDir, 'main.fdb_latexmk'), 'stale-fdb', 'utf8');
      await fs.writeFile(path.join(input.outDir, 'main.synctex(busy)'), 'partial-synctex', 'utf8');
      await fs.writeFile(path.join(input.outDir, 'main.run.xml'), '<xml/>', 'utf8');

      const logPath = path.join(input.outDir, 'main.log');
      const blgPath = path.join(input.outDir, 'main.blg');
      const logContent = emitPriorTexError
        ? [
            'This is pdfTeX, Version 3.141592653',
            '(./main.tex',
            '(./sections/building.tex',
            './sections/building.tex:169: Extra \\or.',
            'l.169 \\end{tabular}',
            '! Package array Error: Illegal pream-token (X): `c\' used.',
          ].join('\n')
        : 'This is pdfTeX, Version 3.141592653\n(./main.tex\n[1]\n';
      await fs.writeFile(logPath, logContent, 'utf8');
      await fs.writeFile(blgPath, 'Warning--I didn\'t find a database entry for "missing"\n', 'utf8');

      return {
        exitCode: 124,
        timedOut: true,
        stdout: '',
        stderr: 'SIGTERM sent after timeout',
        pdfPath: null,
        logPath,
        blgPath,
        synctexPath: null,
      };
    };

    const server = await createServer({
      port: 0,
      dataDir,
      serverCompile: 'auto',
      compileTimeoutMs: 5_000,
      compileRunner: timeoutRunner,
      logger: false,
    });
    servers.push(server);

    const sessionRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/session',
      payload: { handle: 'revtex-author', display_name: 'RevTeX Author' },
    });
    expect(sessionRes.statusCode).toBe(200);
    const { token } = sessionRes.json<{ token: string }>();

    const projRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { Authorization: `Bearer ${token}` },
      payload: { name: 'RevTeX Array Timeout' },
    });
    expect(projRes.statusCode).toBe(201);
    const { project } = projRes.json<{ project: { id: string } }>();
    const ctx = server.auth.authenticateToken(token, 'web');

    // Case 1: Timeout preceded by a real TeX error in main.log
    const errTimeoutResult = await server.serverCompiler.compileCanonical(ctx, project.id);
    expect(errTimeoutResult.report.status).toBe('failed');
    expect(capturedOutDir).not.toBe('');

    // Transient aux files in outDir must be purged AFTER log parsing
    expect(existsSync(path.join(capturedOutDir, 'main.aux'))).toBe(false);
    expect(existsSync(path.join(capturedOutDir, 'sections', 'chap1.aux'))).toBe(false);
    expect(existsSync(path.join(capturedOutDir, 'main.fdb_latexmk'))).toBe(false);
    expect(existsSync(path.join(capturedOutDir, 'main.synctex(busy)'))).toBe(false);
    expect(existsSync(path.join(capturedOutDir, 'main.run.xml'))).toBe(false);
    expect(existsSync(path.join(capturedOutDir, 'main.blg'))).toBe(false);
    // Source files in workDir must remain untouched
    expect(existsSync(path.join(capturedWorkDir, 'main.tex'))).toBe(true);

    // Timeout diagnostic must be first, carry the error-preceded hint, and keep parsed TeX errors below it
    const [timeoutDiag, ...restDiags] = errTimeoutResult.report.diagnostics;
    expect(timeoutDiag.severity).toBe('error');
    expect(timeoutDiag.message).toContain('Compilation timed out');
    expect(timeoutDiag.hint).toBeDefined();
    expect(timeoutDiag.hint).toContain('revtex4-2');
    expect(timeoutDiag.hint).toContain('array');
    expect(timeoutDiag.hint?.toLowerCase()).toContain('fix the tex error listed below');
    expect(restDiags.some((d) => d.severity === 'error')).toBe(true);

    // Case 2: Timeout with NO prior TeX error gets the concise generic hint
    emitPriorTexError = false;
    const cleanTimeoutResult = await server.serverCompiler.compileCanonical(ctx, project.id);
    expect(cleanTimeoutResult.report.status).toBe('failed');
    const [genericTimeoutDiag] = cleanTimeoutResult.report.diagnostics;
    expect(genericTimeoutDiag.message).toContain('Compilation timed out');
    expect(genericTimeoutDiag.hint).toBeDefined();
    expect(genericTimeoutDiag.hint).not.toContain('revtex4-2');
    expect(genericTimeoutDiag.hint).toContain('Draft mode');
    expect(genericTimeoutDiag.hint).toContain('Force Recompile');
    expect(existsSync(path.join(capturedOutDir, 'main.aux'))).toBe(false);
  });

  it('clears stale outDir aux files BEFORE invoking compileRunner when force: true is passed', async () => {
    const dataDir = await makeTempDir();
    let runnerSawStaleMainAux = true;
    let runnerSawStaleFdb = true;
    let runnerSawStaleNestedAux = true;
    let runnerSawMainTex = false;

    const inspectingRunner: ServerCompileRunner = async (input) => {
      runnerSawStaleMainAux = existsSync(path.join(input.outDir, 'main.aux'));
      runnerSawStaleFdb = existsSync(path.join(input.outDir, 'main.fdb_latexmk'));
      runnerSawStaleNestedAux = existsSync(path.join(input.outDir, 'sections', 'chap1.aux'));
      runnerSawMainTex = existsSync(path.join(input.workDir, 'main.tex'));
      return createMockPdfRunner()(input);
    };

    const server = await createServer({
      port: 0,
      dataDir,
      serverCompile: 'auto',
      compileRunner: inspectingRunner,
      logger: false,
    });
    servers.push(server);

    const sessionRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/session',
      payload: { handle: 'force-author', display_name: 'Force Author' },
    });
    expect(sessionRes.statusCode).toBe(200);
    const { token } = sessionRes.json<{ token: string }>();
    const projRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { Authorization: `Bearer ${token}` },
      payload: { name: 'Force Clean Aux' },
    });
    expect(projRes.statusCode).toBe(201);
    const { project } = projRes.json<{ project: { id: string } }>();
    const ctx = server.auth.authenticateToken(token, 'web');

    // Plant stale corrupt aux files in the project's canonical outDir before a forced recompile
    const canonicalOutDir = path.join(
      server.serverCompiler.getCacheRootDir(),
      project.id,
      'canonical-out',
    );
    await fs.mkdir(path.join(canonicalOutDir, 'sections'), { recursive: true });
    await fs.writeFile(path.join(canonicalOutDir, 'main.aux'), 'CORRUPT_TRUNCATED_AUX', 'utf8');
    await fs.writeFile(path.join(canonicalOutDir, 'main.fdb_latexmk'), 'STALE_FDB', 'utf8');
    await fs.writeFile(
      path.join(canonicalOutDir, 'sections', 'chap1.aux'),
      'CORRUPT_SUB_AUX',
      'utf8',
    );

    const result = await server.serverCompiler.compileCanonical(ctx, project.id, { force: true });
    expect(result.report.status).toBe('success');
    expect(runnerSawStaleMainAux).toBe(false);
    expect(runnerSawStaleFdb).toBe(false);
    expect(runnerSawStaleNestedAux).toBe(false);
    expect(runnerSawMainTex).toBe(true);

    // Direct helper sanity check: ignores symlinks and non-aux files
    const scratch = await makeTempDir('colatex-aux-purge-');
    await fs.writeFile(path.join(scratch, 'keep.pdf'), 'pdf-bytes', 'utf8');
    await fs.writeFile(path.join(scratch, 'main.toc'), 'toc', 'utf8');
    await fs.writeFile(path.join(scratch, 'main.bbl'), 'bbl', 'utf8');
    await purgeTransientTexAuxFiles(scratch);
    expect(existsSync(path.join(scratch, 'keep.pdf'))).toBe(true);
    expect(existsSync(path.join(scratch, 'main.toc'))).toBe(false);
    expect(existsSync(path.join(scratch, 'main.bbl'))).toBe(false);
  });

  it('exposes sanitized latexmk + pdflatex engine_version and driver_version via getCompilerEnvironment and getStatus without leaking host paths', async () => {
    const baseDir = await makeTempDir('colatex-env-meta-');
    const dataDir = path.join(baseDir, 'data');
    const fakeTexBin = path.join(baseDir, 'secret-tex-bin');
    await fs.mkdir(fakeTexBin, { recursive: true });

    const latexmkPath = path.join(fakeTexBin, 'latexmk');
    const pdflatexPath = path.join(fakeTexBin, 'pdflatex');
    await fs.writeFile(
      latexmkPath,
      '#!/bin/sh\necho "Latexmk, John Collins, 15 June 2024. Version 4.85"\n',
      { mode: 0o755 },
    );
    await fs.writeFile(
      pdflatexPath,
      '#!/bin/sh\necho "pdfTeX 3.141592653-2.6-1.40.29 (TeX Live 2026) (/mnt/secret/cluster/bin/pdflatex)"\n',
      { mode: 0o755 },
    );
    await fs.chmod(latexmkPath, 0o755);
    await fs.chmod(pdflatexPath, 0o755);

    const server = await createServer({
      port: 0,
      dataDir,
      serverCompile: 'auto',
      texBinDir: fakeTexBin,
      logger: false,
    });
    servers.push(server);

    const env = server.serverCompiler.getCompilerEnvironment();
    expect(env.enabled).toBe(true);
    expect(env.available).toBe(true);
    expect(env.engine).toBe('latexmk (pdflatex)');
    expect(env.binary).toBe('latexmk');
    expect(env.flavor).toBe('pdflatex');
    expect(env.resolved_engine).toBe('pdflatex');
    expect(env.engine_version).toBe('pdfTeX 3.141592653-2.6-1.40.29 (TeX Live 2026)');
    expect(env.driver_version).toBe('Latexmk, John Collins, 15 June 2024. Version 4.85');
    expect(env.shell_escape).toBe(false);
    expect(env.compile_timeout_ms).toBe(180_000);
    expect(env.available_engines).toEqual(
      expect.arrayContaining([
        { name: 'latexmk', version: 'Latexmk, John Collins, 15 June 2024. Version 4.85' },
        { name: 'pdflatex', version: 'pdfTeX 3.141592653-2.6-1.40.29 (TeX Live 2026)' },
      ]),
    );

    const serialized = JSON.stringify(env);
    expect(serialized).not.toContain(fakeTexBin);
    expect(serialized).not.toContain(dataDir);
    expect(serialized).not.toContain('/mnt/secret/cluster');
    expect(serialized).not.toContain('commandPath');
    expect(serialized).not.toContain('binDir');

    // Also verify getStatus includes engine_version & driver_version
    const sessionRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/session',
      payload: { handle: 'env-author', display_name: 'Env Author' },
    });
    const { token } = sessionRes.json<{ token: string }>();
    const projRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { Authorization: `Bearer ${token}` },
      payload: { name: 'Env Status Paper' },
    });
    const { project } = projRes.json<{ project: { id: string } }>();
    const ctx = server.auth.authenticateToken(token, 'web');

    const status = server.serverCompiler.getStatus(ctx, project.id);
    expect(status.engine).toBe('latexmk (pdflatex)');
    expect(status.engine_version).toBe('pdfTeX 3.141592653-2.6-1.40.29 (TeX Live 2026)');
    expect(status.driver_version).toBe('Latexmk, John Collins, 15 June 2024. Version 4.85');

    // Disabled server compiler returns clean unavailable metadata
    const offDir = await makeTempDir('colatex-env-off-');
    const offServer = await createServer({
      port: 0,
      dataDir: offDir,
      serverCompile: 'off',
      logger: false,
    });
    servers.push(offServer);
    const offEnv = offServer.serverCompiler.getCompilerEnvironment();
    expect(offEnv).toEqual({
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
      compile_timeout_ms: 180_000,
    });
  });

  it('clears stale .fdb_latexmk and .log before spawning compile runner while preserving .aux/.bbl and returns empty pdf_url when no PDF is saved', async () => {
    const baseDir = await makeTempDir('colatex-stale-fdb-');
    const dataDir = path.join(baseDir, 'data');
    let runCount = 0;
    let secondRunObserved: {
      fdbExists: boolean;
      logExists: boolean;
      auxExists: boolean;
      bblExists: boolean;
    } | null = null;

    const server = await createServer({
      port: 0,
      dataDir,
      serverCompile: 'auto',
      logger: false,
      compileRunner: async ({ outDir }) => {
        runCount += 1;
        if (runCount === 1) {
          // Simulate a failed latexmk run that left behind .fdb_latexmk, .log, .aux, and .bbl (no PDF)
          await fs.writeFile(path.join(outDir, 'main.fdb_latexmk'), 'stale latexmk db\n', 'utf8');
          await fs.writeFile(
            path.join(outDir, 'main.log'),
            '! Undefined control sequence.\nl.7 \\pp\nOutput written on main.pdf (73 pages, 12345 bytes).\n',
            'utf8',
          );
          await fs.writeFile(path.join(outDir, 'main.aux'), '\\relax\n', 'utf8');
          await fs.writeFile(path.join(outDir, 'main.bbl'), '\\begin{thebibliography}{1}\\end{thebibliography}\n', 'utf8');
          return {
            exitCode: 1,
            timedOut: false,
            stdout: '',
            stderr: 'Latexmk: errors, so I did not complete making targets',
            pdfPath: null,
            logPath: path.join(outDir, 'main.log'),
            blgPath: null,
            synctexPath: null,
          };
        }

        // On second run, verify stale .fdb_latexmk and .log were cleared while .aux and .bbl stayed intact
        secondRunObserved = {
          fdbExists: existsSync(path.join(outDir, 'main.fdb_latexmk')),
          logExists: existsSync(path.join(outDir, 'main.log')),
          auxExists: existsSync(path.join(outDir, 'main.aux')),
          bblExists: existsSync(path.join(outDir, 'main.bbl')),
        };
        return {
          exitCode: 1,
          timedOut: false,
          stdout: '',
          stderr: 'Fresh TeX failure without PDF',
          pdfPath: null,
          logPath: path.join(outDir, 'main.log'),
          blgPath: null,
          synctexPath: null,
        };
      },
    });
    servers.push(server);

    const sessionRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/auth/session',
      payload: { handle: 'fdb-author', display_name: 'Fdb Author' },
    });
    const { token } = sessionRes.json<{ token: string }>();
    const projRes = await server.app.inject({
      method: 'POST',
      url: '/api/v1/projects',
      headers: { Authorization: `Bearer ${token}` },
      payload: { name: 'Stale FDB Regression' },
    });
    const { project } = projRes.json<{ project: { id: string } }>();
    const ctx = server.auth.authenticateToken(token, 'web');

    const res1 = await server.serverCompiler.compileCanonical(ctx, project.id);
    expect(res1.report.status).toBe('failed');
    expect(res1.pdf_url).toBe('');
    expect(res1.report.pdf_url).toBeUndefined();

    const res2 = await server.serverCompiler.compileCanonical(ctx, project.id);
    expect(runCount).toBe(2);
    expect(secondRunObserved).toEqual({
      fdbExists: false,
      logExists: false,
      auxExists: true,
      bblExists: true,
    });
    expect(res2.report.status).toBe('failed');
    expect(res2.pdf_url).toBe('');
    expect(res2.report.pdf_url).toBeUndefined();
    // Stale 73-page count from Run 1's cleared main.log MUST NOT bleed into Run 2
    expect(res2.report.page_count).toBeNull();
  });
});
