import { mkdtempSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BareGitStore } from '../src/adapters/git.js';
import {
  getPeakActiveScryptOpsForTest,
  hashPassphrase,
  resetPeakActiveScryptOpsForTest,
} from '../src/middleware/auth.js';
import { apiJson, startTestServer, type TestHarness } from './helpers.js';

const SAMPLE_SYNCTEX = [
  'SyncTeX Version:1',
  'Input:1:main.tex',
  'Output:pdf',
  'Magnification:1000',
  'Unit:1',
  'X Offset:0',
  'Y Offset:0',
  'Content:',
  '{1',
  '[1,5:7200000,14400000:28800000,720000,0',
  'h1,5:7200000,14400000:28800000,720000,0',
  ']',
  '}1',
  'Postamble:',
  'Count:2',
  'Post scriptum:',
  '',
].join('\n');

describe('Performance Wave 2 (H1 Git batch/LRU + snapshotToGit fast-path + M1 SyncTeX singleflight)', () => {
  const activeHarnesses: TestHarness[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (activeHarnesses.length > 0) {
      const h = activeHarnesses.pop()!;
      await h.cleanup();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('BareGitStore.readAllTextFilesAtCommit uses batch cat-file, handles UTF-8, skips binaries, and isolates commit LRU caches across projects', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'colatex-git-wave2-'));
    tempDirs.push(tmpDir);
    const git = new BareGitStore(tmpDir);

    const projA = 'prj_wave2_alpha';
    const projB = 'prj_wave2_beta';
    await git.initBareRepo(projA);
    await git.initBareRepo(projB);

    // Write identical tree structure into two distinct projects (plus a binary figure)
    const treeA = await git.writeTreeFromFiles(projA, {
      'main.tex': '\\section{Intro}\nUTF-8 café — α + β = γ\n',
      'sections/methods.tex': '\\section{Methods}\nDetails here.\n',
      'refs.bib': '@article{a2026, title={Alpha}}\n',
      'figures/plot.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
    });
    const commitA = await git.commitTree(projA, {
      treeOid: treeA,
      parents: [],
      message: 'Initial A',
      authorName: 'Alice',
      authorEmail: 'alice@colatex.local',
    });

    const treeB = await git.writeTreeFromFiles(projB, {
      'main.tex': '\\section{Project B Secret}\nStrictly isolated!\n',
    });
    const commitB = await git.commitTree(projB, {
      treeOid: treeB,
      parents: [],
      message: 'Initial B',
      authorName: 'Bob',
      authorEmail: 'bob@colatex.local',
    });

    // First read populates Project A's commit LRU via batch cat-file (skipping figures/plot.png)
    const filesA1 = await git.readAllTextFilesAtCommit(projA, commitA);
    expect(Object.keys(filesA1).sort()).toEqual(['main.tex', 'refs.bib', 'sections/methods.tex']);
    expect(filesA1['main.tex']).toContain('UTF-8 café — α + β = γ');
    expect(filesA1['figures/plot.png']).toBeUndefined();

    // Mutating returned object MUST NOT corrupt the internal cache
    filesA1['main.tex'] = 'MUTATED';
    const listSpy = vi.spyOn(git, 'listTreeEntriesWithMeta');
    const filesA2 = await git.readAllTextFilesAtCommit(projA, commitA);
    expect(listSpy).not.toHaveBeenCalled();
    expect(filesA2['main.tex']).toContain('UTF-8 café — α + β = γ');

    // readFileAtCommit on cached text file also hits commit LRU without spawning git show
    const singleFile = await git.readFileAtCommit(projA, commitA, 'sections/methods.tex');
    expect(singleFile).toBe('\\section{Methods}\nDetails here.\n');

    // Cross-project cache isolation: Project B reading commitA MUST NOT see Project A's cached files
    const crossRead = await git.readAllTextFilesAtCommit(projB, commitA);
    expect(crossRead).toEqual({});

    // Project B reads its own commit cleanly
    const filesB = await git.readAllTextFilesAtCommit(projB, commitB);
    expect(filesB['main.tex']).toContain('Project B Secret');

    // Clearing Project A's caches evicts A without affecting Project B
    git.clearProjectCaches(projA);
    listSpy.mockClear();
    await git.readAllTextFilesAtCommit(projB, commitB);
    expect(listSpy).not.toHaveBeenCalled();
    await git.readAllTextFilesAtCommit(projA, commitA);
    expect(listSpy).toHaveBeenCalledTimes(1);
  });

  it('CrdtManager.snapshotToGit takes clean fast-path with zero git writes and invalidates immediately on CRDT edits', async () => {
    const harness = await startTestServer({});
    activeHarnesses.push(harness);

    const alice = await apiJson<{ principal: { id: string; handle: string; display_name: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice_w2', display_name: 'Alice W2' } },
    );
    expect(alice.status).toBe(200);
    const proj = await apiJson<{ project: { id: string; head_revision_id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'Wave 2 Snapshot Fast-Path' } },
    );
    expect(proj.status).toBe(201);
    const pid = proj.data.project.id;
    const author = harness.server.sqlite.getPrincipalById(alice.data.principal.id)!;

    // Project was just snapshotted during seed -> repeat auto snapshot MUST hit clean fast-path (0 git writeTree calls)
    const writeTreeSpy = vi.spyOn(harness.server.git, 'writeTreeFromResolvedEntries');
    const snap1 = await harness.server.crdt.snapshotToGit(pid, {
      kind: 'auto',
      summary: 'Clean fast-path check',
      authorPrincipal: author,
    });
    expect(snap1.id).toBe(proj.data.project.head_revision_id);
    expect(writeTreeSpy).not.toHaveBeenCalled();

    // Mutate CRDT text -> MUST mark canonical state dirty so next snapshotToGit materializes new commit!
    const mainFile = harness.server.sqlite.getActiveDocumentFileByPath(pid, 'main.tex')!;
    harness.server.crdt.setInitialFileText(
      pid,
      mainFile.id,
      '\\documentclass{article}\n\\begin{document}\nUpdated live text!\n\\end{document}\n',
    );
    expect(harness.server.crdt.isProjectCleanAtRevision(pid, snap1.id)).toBe(false);

    const snap2 = await harness.server.crdt.snapshotToGit(pid, {
      kind: 'auto',
      summary: 'After CRDT edit',
      authorPrincipal: author,
    });
    expect(writeTreeSpy).toHaveBeenCalledTimes(1);
    expect(snap2.id).not.toBe(snap1.id);
    expect(snap2.git_commit_oid).not.toBe(snap1.git_commit_oid);

    // Subsequent snapshot is clean again -> zero git writes!
    writeTreeSpy.mockClear();
    const snap3 = await harness.server.crdt.snapshotToGit(pid, {
      kind: 'auto',
      summary: 'Clean again after snap2',
      authorPrincipal: author,
    });
    expect(snap3.id).toBe(snap2.id);
    expect(writeTreeSpy).not.toHaveBeenCalled();
  });

  it('ServerCompiler SyncTeX singleflight deduplicates concurrent loads and caches in LRU order', async () => {
    const harness = await startTestServer({
      compileRunner: async ({ outDir }) => {
        await fs.mkdir(outDir, { recursive: true });
        const pdfPath = path.join(outDir, 'main.pdf');
        const synctexPath = path.join(outDir, 'main.synctex.gz');
        await fs.writeFile(
          pdfPath,
          '%PDF-1.4\n1 0 obj\n<< /Type /Pages /Count 2 >>\nendobj\n%%EOF\n',
        );
        await fs.writeFile(synctexPath, zlib.gzipSync(Buffer.from(SAMPLE_SYNCTEX, 'utf8')));
        return {
          exitCode: 0,
          timedOut: false,
          stdout: 'Output written on main.pdf (2 pages, 1234 bytes).',
          stderr: '',
          pdfPath,
          logPath: null,
          blgPath: null,
          synctexPath,
        };
      },
    });
    activeHarnesses.push(harness);

    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice_sync_w2', display_name: 'Alice Sync' } },
    );
    const proj = await apiJson<{ project: { id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'SyncTeX Singleflight Paper' } },
    );
    const pid = proj.data.project.id;

    const compileRes = await apiJson<{ build_id: string; report: { page_count: number | null } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile`,
      { method: 'POST', token: alice.data.token, body: {} },
    );
    expect(compileRes.status).toBe(200);
    expect(compileRes.data.report.page_count).toBe(2);
    const buildId = compileRes.data.build_id;

    const authCtx = harness.server.auth.authenticateToken(alice.data.token, 'rest_api');
    const origReadFile = fs.readFile.bind(fs);
    let synctexReadCalls = 0;
    vi.spyOn(fs, 'readFile').mockImplementation(((p: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
      if (typeof p === 'string' && p.endsWith('.synctex.gz')) {
        synctexReadCalls += 1;
      }
      return (origReadFile as (...args: unknown[]) => ReturnType<typeof fs.readFile>)(p, ...rest);
    }) as typeof fs.readFile);

    // Fire 6 concurrent SyncTeX forward lookups on the same uncached build -> singleflight MUST read disk ONCE!
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        harness.server.serverCompiler.synctexForward(authCtx, pid, buildId, 'main.tex', 5),
      ),
    );
    for (const r of results) {
      expect(r.page).toBe(1);
    }
    expect(synctexReadCalls).toBe(1);

    // Subsequent lookup hits LRU cache (zero additional disk reads)
    const cachedLookup = await harness.server.serverCompiler.synctexForward(
      authCtx,
      pid,
      buildId,
      'main.tex',
      5,
    );
    expect(cachedLookup.page).toBe(1);
    expect(synctexReadCalls).toBe(1);
  });

  it('Round 2 Perf Polish (#680): B1 touched-only/byte-capped evalMemoCache, B2 omittedPaths fallback, B3 scrypt semaphore <= 4, B4 ranged read skips 304, and B5a BREACH non-compression on invite routes', async () => {
    // B3: 10 concurrent hashPassphrase calls MUST never exceed 4 active scrypt ops
    resetPeakActiveScryptOpsForTest();
    const hashes = await Promise.all(
      Array.from({ length: 10 }, (_, i) => hashPassphrase(`concurrent-pass-${i}`)),
    );
    expect(hashes.length).toBe(10);
    expect(getPeakActiveScryptOpsForTest()).toBeLessThanOrEqual(4);
    expect(getPeakActiveScryptOpsForTest()).toBeGreaterThanOrEqual(1);

    // B2: omittedPaths fallback on readFileAtCommit when readAllTextFilesAtCommit omits an oversized blob
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'colatex-git-b2-'));
    tempDirs.push(tmpDir);
    const git = new BareGitStore(tmpDir);
    const b2Proj = 'prj_wave2_b2';
    await git.initBareRepo(b2Proj);
    const bigContent = 'A'.repeat(2048);
    const treeB2 = await git.writeTreeFromFiles(b2Proj, {
      'small.tex': 'small content\n',
      'big.tex': bigContent,
    });
    const commitB2 = await git.commitTree(b2Proj, {
      treeOid: treeB2,
      parents: [],
      message: 'B2 test',
      authorName: 'Alice',
      authorEmail: 'alice@colatex.local',
    });
    const partial = await git.readAllTextFilesAtCommit(b2Proj, commitB2, undefined, {
      maxBlobBytes: 512,
    });
    expect(partial['small.tex']).toBe('small content\n');
    expect(partial['big.tex']).toBeUndefined();
    // readFileAtCommit MUST fall back to `git show` for omitted `big.tex` instead of returning null!
    const fallbackBig = await git.readFileAtCommit(b2Proj, commitB2, 'big.tex');
    expect(fallbackBig).toBe(bigContent);

    // Start server for B1, B4, and B5a
    const harness = await startTestServer({});
    activeHarnesses.push(harness);
    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice_b145', display_name: 'Alice B145' } },
    );
    const proj = await apiJson<{ project: { id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'Polish B1 B4 B5 Paper' } },
    );
    const pid = proj.data.project.id;

    // Create a large untouched sibling file (60 KB) + multi-line main.tex
    const hugeUntouched = `% ${'x'.repeat(60_000)}\n`;
    await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/files`, {
      method: 'POST',
      token: alice.data.token,
      body: { path: 'appendix_huge.tex', kind: 'text', initial_content: hugeUntouched },
    });
    const mainFile = harness.server.sqlite.getActiveDocumentFileByPath(pid, 'main.tex')!;
    harness.server.crdt.setInitialFileText(
      pid,
      mainFile.id,
      'line 1\nline 2\nline 3\nline 4\nline 5\n',
    );

    const agent = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'b1_bot', display_name: 'B1 Bot', capability: 'proposer' },
      },
    );
    const headRevId = harness.server.sqlite.getProjectById(pid)!.head_revision_id!;
    const prop = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agent.data.agent_token,
        body: {
          title: 'Tiny main.tex edit',
          rationale: 'Update line 2 only',
          base_revision_id: headRevId,
          edits: [{ path: 'main.tex', new_content: 'line 1\nline 2 updated\nline 3\nline 4\nline 5\n' }],
        },
      },
    );
    expect(prop.status).toBe(201);

    // B1: Evaluating proposal MUST only cache touched paths (appendix_huge.tex 60KB is NOT retained in evalMemoCache!)
    const evalRes = await harness.server.mergeEngine.evaluateProposal(pid, prop.data.proposal.id);
    expect(Object.keys(evalRes.baseFiles)).toEqual(['main.tex']);
    expect(evalRes.baseFiles['appendix_huge.tex']).toBeUndefined();
    const memoStats = harness.server.mergeEngine.getEvalMemoCacheStats();
    expect(memoStats.entries).toBeGreaterThanOrEqual(1);
    expect(memoStats.bytes).toBeLessThan(4096);

    harness.server.mergeEngine.clearProjectCaches(pid);
    expect(harness.server.mergeEngine.getEvalMemoCacheStats()).toEqual({ entries: 0, bytes: 0 });
    expect(harness.server.mergeEngine.getLastEvaluationSummary(prop.data.proposal.id)).toBeNull();

    // B4: GET /files/* with start_line/end_line MUST NOT falsely return 304 when full-file ETag matches
    const fullRead = await fetch(`${harness.baseUrl}/api/v1/projects/${pid}/files/main.tex`, {
      headers: { Authorization: `Bearer ${alice.data.token}` },
    });
    expect(fullRead.status).toBe(200);
    const etag = fullRead.headers.get('etag')!;
    expect(etag).toBeTruthy();

    const fullRead304 = await fetch(`${harness.baseUrl}/api/v1/projects/${pid}/files/main.tex`, {
      headers: { Authorization: `Bearer ${alice.data.token}`, 'If-None-Match': etag },
    });
    expect(fullRead304.status).toBe(304);

    const slicedRead = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pid}/files/main.tex?start_line=2&end_line=3`,
      {
        headers: { Authorization: `Bearer ${alice.data.token}`, 'If-None-Match': etag },
      },
    );
    expect(slicedRead.status).toBe(200);
    const slicedJson = (await slicedRead.json()) as { content: string };
    expect(slicedJson.content).toBe('line 2\nline 3');

    // B5a: Invite-bearing routes (/projects, /manifest, /members) MUST NOT be compressed (BREACH defense)
    // Pad project name/extra projects so payload > 1024-byte compression threshold
    for (let i = 0; i < 6; i++) {
      await apiJson(harness.baseUrl, '/api/v1/projects', {
        method: 'POST',
        token: alice.data.token,
        body: { name: `BREACH Padding Project ${i} ${'z'.repeat(120)}` },
      });
    }
    const projectsRes = await fetch(`${harness.baseUrl}/api/v1/projects`, {
      headers: { Authorization: `Bearer ${alice.data.token}`, 'Accept-Encoding': 'gzip' },
    });
    expect(projectsRes.status).toBe(200);
    expect(projectsRes.headers.get('content-encoding')).toBeNull();

    const manifestRes = await fetch(`${harness.baseUrl}/api/v1/projects/${pid}/manifest`, {
      headers: { Authorization: `Bearer ${alice.data.token}`, 'Accept-Encoding': 'gzip' },
    });
    expect(manifestRes.status).toBe(200);
    expect(manifestRes.headers.get('content-encoding')).toBeNull();

    const membersRes = await fetch(`${harness.baseUrl}/api/v1/projects/${pid}/members`, {
      headers: { Authorization: `Bearer ${alice.data.token}`, 'Accept-Encoding': 'gzip' },
    });
    expect(membersRes.status).toBe(200);
    expect(membersRes.headers.get('content-encoding')).toBeNull();
  });
});
