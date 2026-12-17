import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import pako from 'pako';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkEnvironment, formatEnvironmentReport } from '../src/compiler/env.js';
import {
  buildTexCommand,
  clearLocalBuildInputHashCache,
  CompilerRunner,
  computeLocalBuildInputHash,
  countPdfPages,
  getLocalBuildInputHashCacheSize,
  NativeTexDriver,
  parseFlsDependencies,
  parsePageCountFromTexOutput,
  type CompilerDriver,
  type CompilerRunInput,
  type CompilerRunOutput,
} from '../src/compiler/runner.js';

function createMinimalPdf(pageCount: number): Buffer {
  const kids = Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(' ');
  const pageObjs = Array.from(
    { length: pageCount },
    (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj`,
  ).join('\n');
  const content = [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    `2 0 obj << /Type /Pages /Kids [${kids}] /Count ${pageCount} >> endobj`,
    pageObjs,
    '%%EOF',
  ].join('\n');
  return Buffer.from(content, 'latin1');
}

describe('Environment detection & TeX command builder', () => {
  it('enforces -no-shell-escape by default and enables -shell-escape only when opted in', () => {
    const safeCmd = buildTexCommand({
      selectedBinary: 'latexmk',
      texFlavor: 'pdflatex',
      outDir: '/tmp/out',
      rootTex: 'main.tex',
      shellEscape: false,
    });
    expect(safeCmd.command).toBe('latexmk');
    expect(safeCmd.args).toContain('-pdf');
    expect(safeCmd.args).toContain('-norc');
    expect(safeCmd.args).toContain('-synctex=1');
    expect(safeCmd.args).toContain('-file-line-error');
    expect(safeCmd.args).toContain('-interaction=nonstopmode');
    expect(safeCmd.args).toContain('-no-shell-escape');
    expect(safeCmd.args).toContain('./main.tex');
    expect(safeCmd.args).not.toContain('-shell-escape');

    const optInCmd = buildTexCommand({
      selectedBinary: 'latexmk',
      texFlavor: 'xelatex',
      outDir: '/tmp/out',
      rootTex: 'main.tex',
      shellEscape: true,
    });
    expect(optInCmd.args).toContain('-xelatex');
    expect(optInCmd.args).toContain('-norc');
    expect(optInCmd.args).toContain('-shell-escape');
    expect(optInCmd.resolvedEngine).toBe('xelatex');

    const tectonicCmd = buildTexCommand({
      selectedBinary: 'tectonic',
      outDir: '/tmp/out',
      rootTex: 'paper.tex',
      shellEscape: false,
    });
    expect(tectonicCmd.command).toBe('tectonic');
    expect(tectonicCmd.args).toEqual([
      '-X',
      'compile',
      './paper.tex',
      '--synctex',
      '--keep-logs',
      '--keep-intermediates',
      '--untrusted',
      '--outdir',
      '/tmp/out',
    ]);

    const tectonicFastCmd = buildTexCommand({
      selectedBinary: 'tectonic',
      outDir: '/tmp/out',
      rootTex: '_colatex_draft_entry.tex',
      shellEscape: false,
      fastDraft: true,
    });
    expect(tectonicFastCmd.command).toBe('tectonic');
    expect(tectonicFastCmd.args).toEqual([
      '-X',
      'compile',
      './_colatex_draft_entry.tex',
      '--synctex',
      '--keep-logs',
      '--keep-intermediates',
      '--untrusted',
      '--reruns',
      '0',
      '--outdir',
      '/tmp/out',
    ]);

    const latexmkFastCmd = buildTexCommand({
      selectedBinary: 'latexmk',
      texFlavor: 'xelatex',
      outDir: '/tmp/out',
      rootTex: '_colatex_draft_entry.tex',
      shellEscape: false,
      fastDraft: true,
    });
    expect(latexmkFastCmd.command).toBe('xelatex');
    expect(latexmkFastCmd.resolvedEngine).toBe('xelatex');
    expect(latexmkFastCmd.args).toContain('-output-directory=/tmp/out');
    expect(latexmkFastCmd.args).toContain('-no-shell-escape');
    expect(latexmkFastCmd.args).toContain('./_colatex_draft_entry.tex');
    expect(latexmkFastCmd.args).not.toContain('-xelatex');
  });

  it('detects available tools and reports graceful engine-missing diagnostic when none installed', async () => {
    const mockMissing = await checkEnvironment(async (cmd) => {
      if (cmd === 'git') return { stdout: 'git version 2.43.0\n', stderr: '' };
      const err = new Error('not found') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    });

    expect(mockMissing.canCompile).toBe(false);
    expect(mockMissing.hasGit).toBe(true);
    expect(mockMissing.recommendedEngine).toBe('none');
    expect(formatEnvironmentReport(mockMissing)).toContain('[MISSING] latexmk');
    expect(formatEnvironmentReport(mockMissing)).toContain('[OK]      git');

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-missing-engine-'));
    try {
      const runner = new CompilerRunner({
        projectId: 'prj_test',
        workDir: tmp,
        canonicalOutDir: path.join(tmp, 'build'),
        driver: new NativeTexDriver(async () => mockMissing),
      });

      const report = await runner.triggerCanonicalBuild();
      expect(report.status).toBe('failed');
      expect(report.diagnostics).toHaveLength(1);
      expect(report.diagnostics[0].code).toBe('engine_missing');
      expect(report.diagnostics[0].severity).toBe('error');
      expect(report.diagnostics[0].message).toContain('No local TeX engine found');
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('counts PDF pages (including PDF 1.5 FlateDecode /ObjStm) and parses .fls INPUT dependencies accurately', () => {
    expect(countPdfPages(createMinimalPdf(3))).toBe(3);
    expect(countPdfPages(Buffer.from('not a pdf'))).toBeNull();

    // PDF 1.5 compressed /ObjStm stream (as emitted by Tectonic / xdvipdfmx)
    const objStmPayload =
      '1 0 2 45 << /Type /Catalog /Pages 2 0 R >> << /Count 6 /Kids [3 0 R] /Type /Pages >>';
    const deflated = zlib.deflateSync(Buffer.from(objStmPayload, 'latin1'));
    const compressedPdf = Buffer.concat([
      Buffer.from(
        `%PDF-1.5\n10 0 obj\n<< /Type /ObjStm /N 2 /First 10 /Filter /FlateDecode /Length ${deflated.length} >>\nstream\n`,
        'latin1',
      ),
      deflated,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    expect(countPdfPages(compressedPdf)).toBe(6);

    // Tectonic / TeX log summary fallback parser
    expect(parsePageCountFromTexOutput('Output written on main.pdf (2 pages).')).toBe(2);
    expect(
      parsePageCountFromTexOutput(
        'Output written on build/canonical/main.pdf (1 page, 18432 bytes).',
      ),
    ).toBe(1);

    const fls = [
      'PWD /work/paper',
      'INPUT /usr/share/texlive/texmf/tex/latex/base/article.cls',
      'INPUT ./main.tex',
      'INPUT sections/intro.tex',
      'INPUT /work/paper/refs.bib',
      'OUTPUT build/canonical/main.aux',
    ].join('\n');
    const deps = parseFlsDependencies(fls, '/work/paper');
    expect(deps.has('main.tex')).toBe(true);
    expect(deps.has('sections/intro.tex')).toBe(true);
    expect(deps.has('refs.bib')).toBe(true);
    expect(deps.has('notes.txt')).toBe(false);
  });

  it('falls back to TeX log / stdout page count when PDF page tree is opaque', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-tectonic-pages-'));
    try {
      const workDir = path.join(tmp, 'work');
      const outDir = path.join(tmp, 'out');
      await fs.mkdir(workDir, { recursive: true });

      const opaquePdfDriver: CompilerDriver = {
        async run(input: CompilerRunInput): Promise<CompilerRunOutput> {
          await fs.mkdir(input.outDir, { recursive: true });
          const pdfPath = path.join(input.outDir, 'main.pdf');
          const logPath = path.join(input.outDir, 'main.log');
          await fs.writeFile(pdfPath, Buffer.from('%PDF-1.5\n% opaque binary payload\n%%EOF', 'latin1'));
          await fs.writeFile(logPath, 'Running tectonic...\nOutput written on main.pdf (2 pages).\n');
          return {
            exitCode: 0,
            cancelled: false,
            resolvedEngine: 'tectonic',
            command: 'tectonic',
            args: ['-X', 'compile', 'main.tex'],
            stdout: 'Output written on main.pdf (2 pages).\n',
            stderr: '',
            pdfPath,
            logPath,
            blgPath: null,
            synctexPath: null,
            flsPath: null,
          };
        },
      };

      const runner = new CompilerRunner({
        projectId: 'prj_tectonic',
        workDir,
        canonicalOutDir: outDir,
        engine: 'tectonic',
        driver: opaquePdfDriver,
      });

      const report = await runner.triggerCanonicalBuild();
      expect(report.status).toBe('success');
      expect(report.engine).toBe('tectonic');
      expect(report.page_count).toBe(2);
      runner.dispose();
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('CompilerRunner debouncing, cancellation, log parsing & proposal previews', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
  });

  it('extracts .log and .blg diagnostics into canonical CompileReport and indexes SyncTeX', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-compile-'));
    tempDirs.push(tmp);
    const workDir = path.join(tmp, 'work');
    const outDir = path.join(tmp, 'build', 'canonical');
    await fs.mkdir(workDir, { recursive: true });

    const mockDriver: CompilerDriver = {
      async run(input: CompilerRunInput): Promise<CompilerRunOutput> {
        await fs.mkdir(input.outDir, { recursive: true });
        const pdfPath = path.join(input.outDir, 'main.pdf');
        const logPath = path.join(input.outDir, 'main.log');
        const blgPath = path.join(input.outDir, 'main.blg');
        const flsPath = path.join(input.outDir, 'main.fls');
        const synctexPath = path.join(input.outDir, 'main.synctex.gz');

        await fs.writeFile(pdfPath, createMinimalPdf(4));
        await fs.writeFile(
          logPath,
          [
            '(./main.tex',
            '(./sections/method.tex',
            './sections/method.tex:42: Undefined control sequence.',
            'l.42 \\theta^* = \\argmin',
            'LaTeX Warning: Reference `eq:loss\' on page 2 undefined on input line 50.',
            ')',
            ')',
          ].join('\n'),
        );
        await fs.writeFile(
          blgPath,
          `Warning--I didn't find a database entry for "smith2026"\n`,
        );
        await fs.writeFile(flsPath, 'INPUT ./main.tex\nINPUT sections/method.tex\n');
        await fs.writeFile(
          synctexPath,
          pako.gzip(
            [
              'SyncTeX Version:1',
              'Input:1:main.tex',
              'Magnification:1000',
              'Unit:1',
              'X Offset:0',
              'Y Offset:0',
              'Content:',
              '{1',
              'h1,10:4736286,6578176:13156352,657818,131564',
              '}1',
              'Postamble:',
            ].join('\n'),
          ),
        );

        return {
          exitCode: 1,
          cancelled: false,
          resolvedEngine: 'pdflatex',
          command: 'latexmk',
          args: ['-pdf'],
          stdout: '',
          stderr: '',
          pdfPath,
          logPath,
          blgPath,
          synctexPath,
          flsPath,
        };
      },
    };

    const reports: unknown[] = [];
    const runner = new CompilerRunner({
      projectId: 'prj_01',
      workDir,
      canonicalOutDir: outDir,
      driver: mockDriver,
      fileIdByPath: () => ({ 'sections/method.tex': 'fil_method', 'main.tex': 'fil_main' }),
      onReport: (r) => {
        reports.push(r);
      },
    });

    const report = await runner.triggerCanonicalBuild();
    expect(report.status).toBe('failed');
    expect(report.page_count).toBe(4);
    expect(report.pdf_url).toBe(`/builds/${encodeURIComponent(report.build_id)}/output.pdf`);
    expect(reports).toHaveLength(1);

    const errDiag = report.diagnostics.find((d) => d.severity === 'error');
    expect(errDiag).toBeDefined();
    expect(errDiag?.path).toBe('sections/method.tex');
    expect(errDiag?.file_id).toBe('fil_method');
    expect(errDiag?.line).toBe(42);

    const bibDiag = report.diagnostics.find((d) => d.source === 'bibtex');
    expect(bibDiag).toBeDefined();
    expect(bibDiag?.message).toContain('smith2026');

    // SyncTeX indexed automatically
    const synctex = runner.getSyncTeX(report.build_id);
    expect(synctex?.forward('main.tex', 10)?.page).toBe(1);

    // Unreferenced file skipped due to .fls tracking
    expect(runner.scheduleBuild('scratch/notes.md')).toBe(false);
    runner.dispose();
  });

  it('debounces rapid edits and cancels an in-flight compile when a newer edit arrives', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-cancel-'));
    tempDirs.push(tmp);
    const workDir = path.join(tmp, 'work');
    const outDir = path.join(tmp, 'build', 'canonical');
    await fs.mkdir(workDir, { recursive: true });

    let runCount = 0;
    let cancelledCount = 0;

    const slowDriver: CompilerDriver = {
      async run(input: CompilerRunInput): Promise<CompilerRunOutput> {
        const myRun = ++runCount;
        await fs.mkdir(input.outDir, { recursive: true });

        // First run waits 250ms unless aborted
        if (myRun === 1) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 250);
            input.signal.addEventListener(
              'abort',
              () => {
                clearTimeout(t);
                cancelledCount += 1;
                resolve();
              },
              { once: true },
            );
          });
          if (input.signal.aborted) {
            return {
              exitCode: null,
              cancelled: true,
              resolvedEngine: 'pdflatex',
              command: 'mock',
              args: [],
              stdout: '',
              stderr: '',
              pdfPath: null,
              logPath: null,
              blgPath: null,
              synctexPath: null,
              flsPath: null,
            };
          }
        }

        const pdfPath = path.join(input.outDir, 'main.pdf');
        await fs.writeFile(pdfPath, createMinimalPdf(2));
        return {
          exitCode: 0,
          cancelled: false,
          resolvedEngine: 'pdflatex',
          command: 'mock',
          args: [],
          stdout: '',
          stderr: '',
          pdfPath,
          logPath: null,
          blgPath: null,
          synctexPath: null,
          flsPath: null,
        };
      },
    };

    const runner = new CompilerRunner({
      projectId: 'prj_cancel',
      workDir,
      canonicalOutDir: outDir,
      debounceMs: 40,
      driver: slowDriver,
    });

    const events: string[] = [];
    runner.on('lifecycle', (e) => events.push(e.type));

    // Start slow build #1
    const firstPromise = runner.triggerCanonicalBuild();

    // Wait briefly so run #1 is definitely in-flight, then schedule burst of rapid edits
    await new Promise((r) => setTimeout(r, 30));
    runner.scheduleBuild('main.tex', { force: true });
    runner.scheduleBuild('main.tex', { force: true });
    runner.scheduleBuild('main.tex', { force: true });

    await firstPromise;
    // Wait for debounced rebuild #2 to finish
    await new Promise((r) => setTimeout(r, 120));

    expect(cancelledCount).toBe(1);
    expect(runCount).toBe(2);
    expect(events).toContain('cancelled');
    expect(events).toContain('succeeded');
    expect(runner.getLatestCanonicalBuild()?.report.status).toBe('success');
    runner.dispose();
  });

  it('builds isolated proposal previews reusing .aux/.bbl and computing base_build_id & page_count_delta', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-preview-'));
    tempDirs.push(tmp);
    const workDir = path.join(tmp, 'work');
    const canonicalOutDir = path.join(tmp, 'build', 'canonical');
    const previewWorkDir = path.join(tmp, 'previews', 'prp_42');
    const previewOutDir = path.join(tmp, 'build', 'previews', 'prp_42');
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(previewWorkDir, { recursive: true });

    let sawSeededAux = false;

    const previewDriver: CompilerDriver = {
      async run(input: CompilerRunInput): Promise<CompilerRunOutput> {
        await fs.mkdir(input.outDir, { recursive: true });
        const pdfPath = path.join(input.outDir, 'main.pdf');
        if (input.outDir === canonicalOutDir) {
          await fs.writeFile(path.join(input.outDir, 'main.aux'), '% cached aux\n');
          await fs.writeFile(path.join(input.outDir, 'main.bbl'), '% cached bbl\n');
          await fs.writeFile(pdfPath, createMinimalPdf(5));
        } else {
          // Verify .aux and .bbl were seeded from canonical build
          const aux = await fs.readFile(path.join(input.outDir, 'main.aux'), 'utf8').catch(() => '');
          const bbl = await fs.readFile(path.join(input.outDir, 'main.bbl'), 'utf8').catch(() => '');
          sawSeededAux = aux.includes('cached aux') && bbl.includes('cached bbl');
          await fs.writeFile(pdfPath, createMinimalPdf(7));
        }

        return {
          exitCode: 0,
          cancelled: false,
          resolvedEngine: 'pdflatex',
          command: 'mock',
          args: [],
          stdout: '',
          stderr: '',
          pdfPath,
          logPath: null,
          blgPath: null,
          synctexPath: null,
          flsPath: null,
        };
      },
    };

    const runner = new CompilerRunner({
      projectId: 'prj_preview',
      workDir,
      canonicalOutDir,
      driver: previewDriver,
    });

    const baseReport = await runner.triggerCanonicalBuild();
    expect(baseReport.page_count).toBe(5);

    const previewReport = await runner.compileProposalPreview({
      proposalId: 'prp_42',
      previewWorkDir,
      previewOutDir,
    });

    expect(sawSeededAux).toBe(true);
    expect(previewReport.target).toEqual({ kind: 'proposal', proposal_id: 'prp_42' });
    expect(previewReport.base_build_id).toBe(baseReport.build_id);
    expect(previewReport.page_count).toBe(7);
    expect(previewReport.page_count_delta).toBe(2);
    expect(previewReport.pdf_url).toBe('/builds/proposal/prp_42/output.pdf');
    runner.dispose();
  });

  it('caches builds by SHA-256 input hash, skips redundant TeX spawns, and honors force & fastDraft', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-cache-'));
    tempDirs.push(tmp);
    const workDir = path.join(tmp, 'work');
    const canonicalOutDir = path.join(tmp, 'build', 'canonical');
    const previewWorkDir = path.join(tmp, 'previews', 'prp_cached');
    const previewOutDir = path.join(tmp, 'build', 'previews', 'prp_cached');
    await fs.mkdir(path.join(workDir, 'figures'), { recursive: true });
    await fs.mkdir(path.join(workDir, 'build'), { recursive: true });
    await fs.mkdir(path.join(workDir, '.colatex'), { recursive: true });
    await fs.mkdir(previewWorkDir, { recursive: true });

    await fs.writeFile(path.join(workDir, 'main.tex'), '\\documentclass{article}\n\\begin{document}v1\\end{document}\n');
    await fs.writeFile(path.join(workDir, 'figures', 'plot.pdf'), Buffer.from('%PDF-1.4\nfig1\n%%EOF'));
    await fs.writeFile(path.join(previewWorkDir, 'main.tex'), '\\documentclass{article}\n\\begin{document}prop1\\end{document}\n');

    // Verify ignored artifacts do NOT change the hash
    const hash1 = await computeLocalBuildInputHash({
      engine: 'pdflatex',
      rootTex: 'main.tex',
      fastDraft: false,
      workDir,
    });
    await fs.writeFile(path.join(workDir, 'main.aux'), '% transient aux\n');
    await fs.writeFile(path.join(workDir, 'main.log'), 'transient log\n');
    await fs.writeFile(path.join(workDir, 'main.synctex.gz'), 'gz');
    await fs.writeFile(path.join(workDir, 'build', 'main.pdf'), '%PDF-1.4\nignored\n%%EOF');
    await fs.writeFile(path.join(workDir, '.colatex', 'status.json'), '{}');
    await fs.writeFile(path.join(workDir, '_colatex_draft_entry.tex'), '\\input{main.tex}\n');

    const hash2 = await computeLocalBuildInputHash({
      engine: 'pdflatex',
      rootTex: 'main.tex',
      fastDraft: false,
      workDir,
    });
    expect(hash2).toBe(hash1);

    // Toggling fastDraft produces a distinct hash
    const hashDraft = await computeLocalBuildInputHash({
      engine: 'pdflatex',
      rootTex: 'main.tex',
      fastDraft: true,
      workDir,
    });
    expect(hashDraft).not.toBe(hash1);

    let runCount = 0;
    const seenFastDraftFlags: boolean[] = [];

    const countingDriver: CompilerDriver = {
      async run(input: CompilerRunInput): Promise<CompilerRunOutput> {
        runCount += 1;
        seenFastDraftFlags.push(Boolean(input.fastDraft));
        await fs.mkdir(input.outDir, { recursive: true });
        const pdfName = input.fastDraft ? '.colatex-draft-entry.pdf' : 'main.pdf';
        const pdfPath = path.join(input.outDir, pdfName);
        await fs.writeFile(pdfPath, createMinimalPdf(input.outDir === canonicalOutDir ? 2 : 3));
        return {
          exitCode: 0,
          cancelled: false,
          resolvedEngine: 'pdflatex',
          command: 'pdflatex',
          args: [],
          stdout: '',
          stderr: '',
          pdfPath,
          logPath: null,
          blgPath: null,
          synctexPath: null,
          flsPath: null,
        };
      },
    };

    const runner = new CompilerRunner({
      projectId: 'prj_cache',
      workDir,
      canonicalOutDir,
      engine: 'pdflatex',
      driver: countingDriver,
    });

    // 1. Cold build -> spawns driver
    const first = await runner.triggerCanonicalBuild();
    expect(first.cached).toBe(false);
    expect(runCount).toBe(1);
    expect(seenFastDraftFlags).toEqual([false]);

    // 2. Identical repeat build -> instant cache hit, zero extra TeX spawns
    const second = await runner.triggerCanonicalBuild();
    expect(second.cached).toBe(true);
    expect(second.build_id).toBe(first.build_id);
    expect(runCount).toBe(1);

    // 3. force: true bypasses cache
    const forced = await runner.triggerCanonicalBuild({ force: true });
    expect(forced.cached).toBe(false);
    expect(forced.build_id).not.toBe(first.build_id);
    expect(runCount).toBe(2);

    // 4. fastDraft: true misses full cache, runs driver with fastDraft=true, then hits cache on repeat
    const draft1 = await runner.triggerCanonicalBuild({ fastDraft: true });
    expect(draft1.cached).toBe(false);
    expect(runCount).toBe(3);
    expect(seenFastDraftFlags[2]).toBe(true);

    const draft2 = await runner.triggerCanonicalBuild({ fastDraft: true });
    expect(draft2.cached).toBe(true);
    expect(draft2.build_id).toBe(draft1.build_id);
    expect(runCount).toBe(3);

    // 5. Editing source invalidates cache
    await fs.writeFile(path.join(workDir, 'main.tex'), '\\documentclass{article}\n\\begin{document}v2\\end{document}\n');
    const afterEdit = await runner.triggerCanonicalBuild({ fastDraft: true });
    expect(afterEdit.cached).toBe(false);
    expect(runCount).toBe(4);

    // 6. Proposal preview build caches per proposalId and honors force: true
    const prop1 = await runner.compileProposalPreview({
      proposalId: 'prp_cached',
      previewWorkDir,
      previewOutDir,
    });
    expect(prop1.cached).toBe(false);
    expect(runCount).toBe(5);

    const prop2 = await runner.compileProposalPreview({
      proposalId: 'prp_cached',
      previewWorkDir,
      previewOutDir,
    });
    expect(prop2.cached).toBe(true);
    expect(prop2.build_id).toBe(prop1.build_id);
    expect(runCount).toBe(5);

    const propForced = await runner.compileProposalPreview({
      proposalId: 'prp_cached',
      previewWorkDir,
      previewOutDir,
      force: true,
    });
    expect(propForced.cached).toBe(false);
    expect(runCount).toBe(6);

    runner.dispose();
  });

  it('caches file SHA-256 digests in computeLocalBuildInputHash by stat metadata and invalidates on edits (#671)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-stathash-'));
    tempDirs.push(tmp);
    const mainPath = path.join(tmp, 'main.tex');
    const figPath = path.join(tmp, 'figure.pdf');
    await fs.writeFile(mainPath, '\\documentclass{article}\n\\begin{document}v1\\end{document}\n');
    await fs.writeFile(figPath, Buffer.alloc(64 * 1024, 0x41));

    clearLocalBuildInputHashCache();
    const readSpy = vi.spyOn(fs, 'readFile');
    try {
      const h1 = await computeLocalBuildInputHash({
        engine: 'pdflatex',
        rootTex: 'main.tex',
        workDir: tmp,
      });
      expect(readSpy).toHaveBeenCalledTimes(2);
      expect(getLocalBuildInputHashCacheSize()).toBe(2);

      // Second call with unchanged files hits stat cache -> ZERO fs.readFile calls!
      const h2 = await computeLocalBuildInputHash({
        engine: 'pdflatex',
        rootTex: 'main.tex',
        workDir: tmp,
      });
      expect(h2).toBe(h1);
      expect(readSpy).toHaveBeenCalledTimes(2);

      // Editing main.tex re-reads ONLY main.tex (figure.pdf stays cached!)
      await fs.writeFile(mainPath, '\\documentclass{article}\n\\begin{document}v2-changed\\end{document}\n');
      const h3 = await computeLocalBuildInputHash({
        engine: 'pdflatex',
        rootTex: 'main.tex',
        workDir: tmp,
      });
      expect(h3).not.toBe(h1);
      expect(readSpy).toHaveBeenCalledTimes(3);
    } finally {
      readSpy.mockRestore();
    }
  });
});
