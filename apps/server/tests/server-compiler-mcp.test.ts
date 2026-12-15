import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  KeyedBuildQueue,
  buildSecureTexArgs,
  computeBuildInputHash,
  resolveContainedPath,
  validateBuildId,
  type ServerCompileRunner,
} from '../src/compiler/serverCompiler.js';
import { apiJson, startTestServer, type TestHarness } from './helpers.js';

function makeMinimalPdf(pageCount: number): Buffer {
  const pages = Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(' ');
  const pageObjs = Array.from(
    { length: pageCount },
    (_, i) =>
      `${i + 3} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n`,
  ).join('');
  const raw =
    `%PDF-1.4\n` +
    `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n` +
    `2 0 obj\n<< /Type /Pages /Kids [${pages}] /Count ${pageCount} >>\nendobj\n` +
    pageObjs +
    `%%EOF\n`;
  return Buffer.from(raw, 'latin1');
}

function makeMinimalSynctexGz(workDir: string, rootTex: string): Buffer {
  // 1 pt_PDF ~= 65781.76 sp (with unit=1, magnification=1000)
  // Place a leaf `h` record at line 4, x ~= 72pt (4736287 sp), baseline y ~= 110pt (7235994 sp), W=100pt, H=10pt, D=2pt
  const texAbs = path.join(workDir, rootTex).replace(/\\/g, '/');
  const text = [
    'SyncTeX Version:1',
    `Input:1:${texAbs}`,
    'Output:pdf',
    'Magnification:1000',
    'Unit:1',
    'X Offset:0',
    'Y Offset:0',
    'Content:',
    '{1',
    '[1,1:4736287,7235994:30000000,657818,131564',
    '(1,4:4736287,7235994:10000000,657818,131564',
    'h1,4:4736287,7235994:6578176,657818,131564',
    ')',
    ']',
    '}1',
    'Postamble:',
    '',
  ].join('\n');
  return zlib.gzipSync(Buffer.from(text, 'utf8'));
}

async function mcpCall(
  baseUrl: string,
  projectId: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  id = 1,
) {
  const res = await fetch(`${baseUrl}/mcp?project=${encodeURIComponent(projectId)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const body = (await res.json()) as {
    result?: {
      isError?: boolean;
      content?: Array<{ type: string; text: string }>;
    };
    error?: { code: number; message: string };
  };
  return { status: res.status, body };
}

function parseToolJson<T = Record<string, unknown>>(body: {
  result?: { content?: Array<{ text: string }> };
}): T {
  const txt = body.result?.content?.[0]?.text ?? '{}';
  return JSON.parse(txt) as T;
}

describe('Hub Server Fallback Compiler & MCP Full Parity', () => {
  const activeHarnesses: TestHarness[] = [];

  afterEach(async () => {
    while (activeHarnesses.length > 0) {
      const h = activeHarnesses.pop()!;
      await h.cleanup();
    }
  });

  it('KeyedBuildQueue serializes same-key runs, coalesces N concurrent requests into at most 2 runs, and enforces the global semaphore', async () => {
    const queue = new KeyedBuildQueue(2);

    // 1. Same-key serialization + trailing coalescing: 3 concurrent canonical calls -> at most 2 runs, zero overlap
    let canonicalStarts = 0;
    let canonicalActive = 0;
    let canonicalMaxOverlap = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    const p1 = queue.enqueue('canonical:prj_1', async () => {
      canonicalStarts += 1;
      canonicalActive += 1;
      canonicalMaxOverlap = Math.max(canonicalMaxOverlap, canonicalActive);
      await firstGate;
      canonicalActive -= 1;
      return 'run-1';
    });

    const p2 = queue.enqueue('canonical:prj_1', async () => {
      canonicalStarts += 1;
      canonicalActive += 1;
      canonicalMaxOverlap = Math.max(canonicalMaxOverlap, canonicalActive);
      await new Promise((r) => setTimeout(r, 15));
      canonicalActive -= 1;
      return 'run-2-stale';
    });

    const p3 = queue.enqueue('canonical:prj_1', async () => {
      canonicalStarts += 1;
      canonicalActive += 1;
      canonicalMaxOverlap = Math.max(canonicalMaxOverlap, canonicalActive);
      await new Promise((r) => setTimeout(r, 15));
      canonicalActive -= 1;
      return 'run-2-latest';
    });

    // Release first run and await all three
    releaseFirst();
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toBe('run-1');
    // p2 and p3 coalesced into the single trailing run executing the freshest task (p3)!
    expect(r2).toBe('run-2-latest');
    expect(r3).toBe('run-2-latest');
    expect(canonicalStarts).toBe(2);
    expect(canonicalMaxOverlap).toBe(1);

    // 2. Global semaphore (maxConcurrent = 2) across 4 distinct keys
    let globalActive = 0;
    let globalPeak = 0;
    const distinctJobs = ['proposal:p1:a', 'proposal:p1:b', 'proposal:p1:c', 'proposal:p1:d'].map(
      (k) =>
        queue.enqueue(k, async () => {
          globalActive += 1;
          globalPeak = Math.max(globalPeak, globalActive);
          await new Promise((r) => setTimeout(r, 25));
          globalActive -= 1;
          return k;
        }),
    );
    const distinctResults = await Promise.all(distinctJobs);
    expect(distinctResults).toHaveLength(4);
    expect(globalPeak).toBe(2);
    expect(queue.getActiveCount()).toBe(0);
    expect(queue.getQueuedKeyCount()).toBe(0);
  });

  it('enforces -no-shell-escape and strict path/buildId containment guards', () => {
    const engines = [
      { binary: 'latexmk' as const, resolvedEngine: 'pdflatex' as const, flavor: 'pdflatex' as const },
      { binary: 'pdflatex' as const, resolvedEngine: 'pdflatex' as const, flavor: 'pdflatex' as const },
      { binary: 'xelatex' as const, resolvedEngine: 'xelatex' as const, flavor: 'xelatex' as const },
      { binary: 'lualatex' as const, resolvedEngine: 'lualatex' as const, flavor: 'lualatex' as const },
    ];
    for (const e of engines) {
      const args = buildSecureTexArgs(
        { ...e, commandPath: e.binary, binDir: null, version: 'test' },
        '/tmp/out',
        'main.tex',
      );
      expect(args).toContain('-no-shell-escape');
      expect(args).not.toContain('-shell-escape');
    }

    expect(() => resolveContainedPath('/tmp/sandbox', '../etc/passwd')).toThrow();
    expect(() => resolveContainedPath('/tmp/sandbox', '/etc/passwd')).toThrow();
    expect(() => resolveContainedPath('/tmp/sandbox', 'a/../../escape.tex')).toThrow();
    expect(() => resolveContainedPath('/tmp/sandbox', 'foo\0bar.tex')).toThrow();
    expect(resolveContainedPath('/tmp/sandbox', 'sections/intro.tex')).toBe(
      path.resolve('/tmp/sandbox', 'sections/intro.tex'),
    );

    expect(() => validateBuildId('../secret')).toThrow();
    expect(() => validateBuildId('bld/123')).toThrow();
    expect(validateBuildId('bld_abc123')).toBe('bld_abc123');
  });

  it('returns 503 server_compile_unavailable when server compiling is disabled', async () => {
    const harness = await startTestServer({ serverCompile: 'off' });
    activeHarnesses.push(harness);

    const alice = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'alice', display_name: 'Alice Chen' },
    });
    const proj = await apiJson<{ project: { id: string } }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token: alice.data.token,
      body: { name: 'Disabled Compile Paper' },
    });
    const pid = proj.data.project.id;

    const statusRes = await apiJson<{ enabled: boolean; available: boolean; engine: string | null }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile/status`,
      { token: alice.data.token },
    );
    expect(statusRes.status).toBe(200);
    expect(statusRes.data).toMatchObject({
      enabled: false,
      available: false,
      engine: null,
      active_build_id: null,
      latest_report: null,
      active_jobs: 0,
    });

    const compileRes = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile`,
      { method: 'POST', token: alice.data.token },
    );
    expect(compileRes.status).toBe(503);
    expect(compileRes.data.error.code).toBe('server_compile_unavailable');
  });

  it('executes REST canonical & proposal compiles, streams immutable PDFs with Range support, serves SyncTeX forward/inverse, and provides full MCP parity (upload_proposed_asset, proposed_assets, compile_proposal)', async () => {
    const observedRuns: Array<{
      workDir: string;
      rootTex: string;
      hasPlotPng: boolean;
      mainContent: string;
    }> = [];

    const mockRunner: ServerCompileRunner = async (input) => {
      await fs.mkdir(input.outDir, { recursive: true });
      const mainContent = await fs.readFile(path.join(input.workDir, input.rootTex), 'utf8');
      const hasPlotPng = existsSync(path.join(input.workDir, 'figures', 'plot.png'));
      observedRuns.push({
        workDir: input.workDir,
        rootTex: input.rootTex,
        hasPlotPng,
        mainContent,
      });

      const stem = path.posix.parse(input.rootTex).name;
      const pdfPath = path.join(input.outDir, `${stem}.pdf`);
      const logPath = path.join(input.outDir, `${stem}.log`);
      const synctexPath = path.join(input.outDir, `${stem}.synctex.gz`);

      // Proposal builds with the new figure produce 3 pages vs 2 pages for canonical
      const pageCount = hasPlotPng ? 3 : 2;
      await fs.writeFile(pdfPath, makeMinimalPdf(pageCount));
      await fs.writeFile(
        logPath,
        `This is Tectonic\n(./${input.rootTex}\nOutput written on ${stem}.pdf (${pageCount} pages).\n`,
        'utf8',
      );
      await fs.writeFile(synctexPath, makeMinimalSynctexGz(input.workDir, input.rootTex));

      return {
        exitCode: 0,
        timedOut: false,
        stdout: `Output written on ${stem}.pdf (${pageCount} pages).`,
        stderr: '',
        pdfPath,
        logPath,
        blgPath: null,
        synctexPath,
      };
    };

    const harness = await startTestServer({
      serverCompile: 'auto',
      compileRunner: mockRunner,
      maxConcurrentCompiles: 2,
    });
    activeHarnesses.push(harness);

    // 1. Create human owner, project, and proposer agent
    const alice = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'alice', display_name: 'Alice Chen' },
    });
    const proj = await apiJson<{ project: { id: string } }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token: alice.data.token,
      body: { name: 'Hub Compile & MCP Parity Paper' },
    });
    const pid = proj.data.project.id;

    const agentReg = await apiJson<{ agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          handle: 'mcp-proposer',
          display_name: 'MCP Proposer',
          capability: 'proposer',
        },
      },
    );
    const agentToken = agentReg.data.agent_token;

    // 2. Check compile/status before first build
    const initialStatus = await apiJson<{
      enabled: boolean;
      available: boolean;
      engine: string | null;
      active_build_id: string | null;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/compile/status`, {
      token: alice.data.token,
    });
    expect(initialStatus.status).toBe(200);
    expect(initialStatus.data.enabled).toBe(true);
    expect(initialStatus.data.available).toBe(true);
    expect(initialStatus.data.engine).toBe('tectonic');
    expect(initialStatus.data.active_build_id).toBeNull();

    // 3. Trigger canonical compile via REST
    const canonCompile = await apiJson<{
      build_id: string;
      pdf_url: string;
      report: {
        status: string;
        engine: string;
        page_count: number;
        pdf_url?: string;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/compile`, {
      method: 'POST',
      token: alice.data.token,
    });
    expect(canonCompile.status).toBe(200);
    const canonBuildId = canonCompile.data.build_id;
    expect(canonBuildId).toMatch(/^bld_/);
    expect(canonCompile.data.report.status).toBe('success');
    expect(canonCompile.data.report.page_count).toBe(2);
    expect(canonCompile.data.pdf_url).toBe(
      `/api/v1/projects/${pid}/compile/builds/${canonBuildId}/output.pdf`,
    );

    // compile/status now exposes active_build_id + latest_report
    const statusAfter = await apiJson<{
      active_build_id: string | null;
      latest_report: { build_id: string; page_count: number } | null;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/compile/status`, {
      token: alice.data.token,
    });
    expect(statusAfter.data.active_build_id).toBe(canonBuildId);
    expect(statusAfter.data.latest_report?.page_count).toBe(2);

    // 4. Stream immutable PDF (Bearer + ?token= + HTTP Range)
    const pdfRes = await fetch(`${harness.baseUrl}${canonCompile.data.pdf_url}`, {
      headers: { Authorization: `Bearer ${alice.data.token}` },
    });
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-type')).toBe('application/pdf');
    expect(pdfRes.headers.get('accept-ranges')).toBe('bytes');
    expect(pdfRes.headers.get('cache-control')).toBe('private, max-age=3600, immutable');
    const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
    expect(pdfBytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');

    const pdfQueryAuth = await fetch(
      `${harness.baseUrl}${canonCompile.data.pdf_url}?token=${encodeURIComponent(alice.data.token)}`,
      { headers: { Range: 'bytes=0-7' } },
    );
    expect(pdfQueryAuth.status).toBe(206);
    expect(pdfQueryAuth.headers.get('content-range')).toMatch(/^bytes 0-7\/\d+$/);
    expect((await pdfQueryAuth.text()).startsWith('%PDF-1.4')).toBe(true);

    // Invalid buildId rejected with 400
    const badBuildRes = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile/builds/..bad/output.pdf`,
      { token: alice.data.token },
    );
    expect(badBuildRes.status).toBe(400);

    // 5. SyncTeX forward & inverse on canonical build
    const fwdRes = await apiJson<{ page: number; rects: Array<{ x: number; y: number }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile/builds/${canonBuildId}/synctex/forward?file=main.tex&line=4`,
      { token: alice.data.token },
    );
    expect(fwdRes.status).toBe(200);
    expect(fwdRes.data.page).toBe(1);
    expect(fwdRes.data.rects.length).toBeGreaterThan(0);

    const invRes = await apiJson<{
      file_id: string | null;
      path: string;
      line: number;
      column: number;
    }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile/builds/${canonBuildId}/synctex/inverse?page=1&x=80&y=105`,
      { token: alice.data.token },
    );
    expect(invRes.status).toBe(200);
    expect(invRes.data.path).toBe('main.tex');
    expect(invRes.data.line).toBe(4);
    expect(invRes.data.file_id).toBeTruthy();

    // 6. MCP Full Parity: upload_proposed_asset (isolated from canonical document_files!)
    const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const badAssetCall = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'upload_proposed_asset',
      arguments: {
        path: '../escape.png',
        content_base64: fakePng.toString('base64'),
      },
    });
    expect(badAssetCall.body.result?.isError).toBe(true);

    const uploadCall = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'upload_proposed_asset',
      arguments: {
        path: 'figures/plot.png',
        content_base64: fakePng.toString('base64'),
      },
    });
    expect(uploadCall.body.result?.isError).toBeFalsy();
    const uploadedAsset = parseToolJson<{
      path: string;
      blob_sha256: string;
      mime_type: string;
      size_bytes: number;
      action: string;
    }>(uploadCall.body);
    expect(uploadedAsset.path).toBe('figures/plot.png');
    expect(uploadedAsset.mime_type).toBe('image/png');
    expect(uploadedAsset.size_bytes).toBe(fakePng.length);
    expect(uploadedAsset.action).toBe('upsert');

    // Canonical files MUST remain untouched
    const filesAfterUpload = await apiJson<{ files: Array<{ path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      { token: alice.data.token },
    );
    expect(filesAfterUpload.data.files.some((f) => f.path === 'figures/plot.png')).toBe(false);

    // 7. MCP create_proposal with `proposed_assets`
    const createPropCall = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'create_proposal',
      arguments: {
        title: 'Add ablation plot figure',
        rationale: 'Include ablation plot PNG in results section.',
        base_rev_id: harness.server.sqlite.getProjectById(pid)!.head_revision_id!,
        edits: [
          {
            path: 'main.tex',
            new_content:
              '\\documentclass{article}\n\\begin{document}\n\\section{Results}\nSee figures/plot.png.\n\\end{document}\n',
          },
        ],
        proposed_assets: [
          {
            path: uploadedAsset.path,
            blob_sha256: uploadedAsset.blob_sha256,
          },
        ],
      },
    });
    expect(createPropCall.body.result?.isError).toBeFalsy();
    const createdProp = parseToolJson<{
      proposal_id: string;
      proposal: {
        proposed_assets: Array<{ path: string; blob_sha256: string; mime_type: string }>;
      };
    }>(createPropCall.body);
    const proposalId = createdProp.proposal_id;
    expect(createdProp.proposal.proposed_assets).toHaveLength(1);
    expect(createdProp.proposal.proposed_assets[0]).toMatchObject({
      path: 'figures/plot.png',
      blob_sha256: uploadedAsset.blob_sha256,
      mime_type: 'image/png',
    });

    // 8. MCP compile_proposal -> compiles isolated proposal workspace with figures/plot.png & updates verification_badges!
    const receivedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = harness.server.eventBus.subscribe(pid, (ev) => {
      receivedEvents.push({ type: ev.type, payload: ev.payload });
    });

    try {
      const mcpCompileCall = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
        name: 'compile_proposal',
        arguments: { proposal_id: proposalId },
      });
      expect(mcpCompileCall.body.result?.isError).toBeFalsy();
      const compileOut = parseToolJson<{
        build_id: string;
        status: string;
        engine: string;
        page_count: number;
        page_count_delta: number;
        pdf_url: string;
      }>(mcpCompileCall.body);
      expect(compileOut.build_id).toMatch(/^bld_/);
      expect(compileOut.status).toBe('success');
      expect(compileOut.engine).toBe('tectonic');
      expect(compileOut.page_count).toBe(3);
      expect(compileOut.page_count_delta).toBe(1);
      expect(compileOut.pdf_url).toBe(
        `/api/v1/projects/${pid}/compile/builds/${compileOut.build_id}/output.pdf`,
      );

      // Verify isolation: canonical run had NO plot.png, proposal run DID have plot.png in isolated dir!
      expect(observedRuns).toHaveLength(2);
      expect(observedRuns[0].hasPlotPng).toBe(false);
      expect(observedRuns[1].hasPlotPng).toBe(true);
      expect(observedRuns[1].workDir).toContain(path.join('proposals', proposalId));
      expect(observedRuns[0].workDir).toContain('canonical');

      // Verify proposal verification_badges updated and proposal.updated event broadcast
      const propDetail = await apiJson<{
        proposal: {
          verification_badges: { compile_status: string; page_delta?: number | null };
        };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${proposalId}`, {
        token: alice.data.token,
      });
      expect(propDetail.data.proposal.verification_badges.compile_status).toBe('pass');
      expect(propDetail.data.proposal.verification_badges.page_delta).toBe(1);

      const propUpdatedEvents = receivedEvents.filter(
        (e) => e.type === 'proposal.updated' && e.payload.proposal_id === proposalId,
      );
      expect(propUpdatedEvents.length).toBeGreaterThanOrEqual(1);

      // REST proposal compile endpoint also works directly
      const restPropCompile = await apiJson<{
        build_id: string;
        report: { page_count: number; page_count_delta: number };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${proposalId}/compile`, {
        method: 'POST',
        token: alice.data.token,
      });
      expect(restPropCompile.status).toBe(200);
      expect(restPropCompile.data.report.page_count).toBe(3);
      expect(restPropCompile.data.report.page_count_delta).toBe(1);
    } finally {
      unsubscribe();
    }

    // 9. MCP update_proposal with `proposed_assets`
    const updatedPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
    const upload2 = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'upload_proposed_asset',
      arguments: {
        path: 'figures/plot2.png',
        content_base64: updatedPng.toString('base64'),
      },
    });
    const asset2 = parseToolJson<{ path: string; blob_sha256: string }>(upload2.body);

    const updatePropCall = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'update_proposal',
      arguments: {
        proposal_id: proposalId,
        rationale_append: 'Added second figure.',
        proposed_assets: [
          { path: uploadedAsset.path, blob_sha256: uploadedAsset.blob_sha256 },
          { path: asset2.path, blob_sha256: asset2.blob_sha256 },
        ],
      },
    });
    expect(updatePropCall.body.result?.isError).toBeFalsy();
    const updatedProp = parseToolJson<{
      revision_number: number;
      proposal: { proposed_assets: Array<{ path: string }> };
    }>(updatePropCall.body);
    expect(updatedProp.revision_number).toBe(2);
    expect(updatedProp.proposal.proposed_assets.map((a) => a.path).sort()).toEqual([
      'figures/plot.png',
      'figures/plot2.png',
    ]);
  });

  it('caches unchanged builds by SHA-256 inputHash, bypasses on force/edit/fast_draft, preserves unchanged binary mtime with zero blob re-reads, and sets Tectonic/latexmk fastDraft args', async () => {
    // 1. Verify buildSecureTexArgs flags for Tectonic & latexmk (normal vs fastDraft)
    const tectonicNormal = buildSecureTexArgs(
      {
        binary: 'tectonic',
        commandPath: 'tectonic',
        resolvedEngine: 'tectonic',
        flavor: 'pdflatex',
        binDir: null,
        version: '0.15',
      },
      '/tmp/out',
      'main.tex',
    );
    expect(tectonicNormal).toContain('--keep-intermediates');
    expect(tectonicNormal).not.toContain('--reruns');

    const tectonicFast = buildSecureTexArgs(
      {
        binary: 'tectonic',
        commandPath: 'tectonic',
        resolvedEngine: 'tectonic',
        flavor: 'pdflatex',
        binDir: null,
        version: '0.15',
      },
      '/tmp/out',
      '_colatex_draft_entry.tex',
      { fastDraft: true },
    );
    expect(tectonicFast).toContain('--keep-intermediates');
    expect(tectonicFast).toContain('--reruns');
    expect(tectonicFast).toContain('0');

    const latexmkFast = buildSecureTexArgs(
      {
        binary: 'latexmk',
        commandPath: 'latexmk',
        resolvedEngine: 'pdflatex',
        flavor: 'pdflatex',
        binDir: null,
        version: '4.80',
      },
      '/tmp/out',
      '_colatex_draft_entry.tex',
      { fastDraft: true },
    );
    expect(latexmkFast).toContain('-no-shell-escape');
    expect(latexmkFast).toContain('-output-directory=/tmp/out');
    expect(latexmkFast).not.toContain('-pdf');

    // 2. Pure computeBuildInputHash sensitivity
    const baseHash = computeBuildInputHash({
      engine: 'tectonic:tectonic:pdflatex',
      rootTex: 'main.tex',
      fastDraft: false,
      textFiles: { 'main.tex': 'hello' },
      binaryHashes: { 'fig.png': 'aaaa' },
    });
    expect(
      computeBuildInputHash({
        engine: 'tectonic:tectonic:pdflatex',
        rootTex: 'main.tex',
        fastDraft: true,
        textFiles: { 'main.tex': 'hello' },
        binaryHashes: { 'fig.png': 'aaaa' },
      }),
    ).not.toBe(baseHash);
    expect(
      computeBuildInputHash({
        engine: 'tectonic:tectonic:pdflatex',
        rootTex: 'main.tex',
        fastDraft: false,
        textFiles: { 'main.tex': 'hellO' },
        binaryHashes: { 'fig.png': 'aaaa' },
      }),
    ).not.toBe(baseHash);

    // 3. End-to-end cache hit, force bypass, fast_draft wrapper, and zero-I/O binary mtime preservation
    let runnerCalls = 0;
    let sawDraftWrapperContent: string | null = null;
    let lastWorkDir = '';

    const mockRunner: ServerCompileRunner = async (input) => {
      runnerCalls += 1;
      lastWorkDir = input.workDir;
      await fs.mkdir(input.outDir, { recursive: true });
      if (input.fastDraft && input.entryTex) {
        sawDraftWrapperContent = await fs.readFile(path.join(input.workDir, input.entryTex), 'utf8');
      }
      const stem = path.posix.parse(input.entryTex ?? input.rootTex).name;
      const pdfPath = path.join(input.outDir, `${stem}.pdf`);
      const logPath = path.join(input.outDir, `${stem}.log`);
      await fs.writeFile(pdfPath, makeMinimalPdf(2));
      await fs.writeFile(logPath, `Output written on ${stem}.pdf (2 pages).\n`, 'utf8');
      return {
        exitCode: 0,
        timedOut: false,
        stdout: `Output written on ${stem}.pdf (2 pages).`,
        stderr: '',
        pdfPath,
        logPath,
        blgPath: null,
        synctexPath: null,
      };
    };

    const harness = await startTestServer({
      serverCompile: 'auto',
      compileRunner: mockRunner,
    });
    activeHarnesses.push(harness);

    const alice = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'alice', display_name: 'Alice Chen' },
    });
    const token = alice.data.token;

    const proj = await apiJson<{ project: { id: string } }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token,
      body: { name: 'Cache & Draft Paper' },
    });
    const pid = proj.data.project.id;

    // Upload a binary figure into canonical project files
    const figBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8]);
    const uploadRes = await apiJson<{ sha256: string; size_bytes: number }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/blobs`,
      {
        method: 'POST',
        token,
        headers: { 'Content-Type': 'image/png' },
        body: figBytes,
      },
    );
    expect(uploadRes.status).toBe(201);
    const figSha = uploadRes.data.sha256;

    const createFigRes = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/files`, {
      method: 'POST',
      token,
      body: {
        path: 'figures/heavy.png',
        kind: 'binary',
        mime_type: 'image/png',
        blob_sha256: figSha,
        size_bytes: figBytes.length,
      },
    });
    expect(createFigRes.status).toBe(201);

    // Spy on blobs.get to verify unchanged binaries are NOT re-read after initial materialization
    let blobGetCallsForFig = 0;
    const origBlobGet = harness.server.blobs.get.bind(harness.server.blobs);
    harness.server.blobs.get = async (sha: string) => {
      if (sha.toLowerCase() === figSha.toLowerCase()) {
        blobGetCallsForFig += 1;
      }
      return origBlobGet(sha);
    };

    // Compile #1 -> cache miss, runs compileRunner once, materializes figures/heavy.png once
    const c1 = await apiJson<{ build_id: string; cached: boolean }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile`,
      { method: 'POST', token },
    );
    expect(c1.status).toBe(200);
    expect(c1.data.cached).toBe(false);
    expect(runnerCalls).toBe(1);
    expect(blobGetCallsForFig).toBe(1);

    const materializedFigPath = path.join(lastWorkDir, 'figures', 'heavy.png');
    const figStat1 = await fs.stat(materializedFigPath);

    // Compile #2 (unchanged inputs) -> cache hit! Zero runner invocation, zero blob read!
    const c2 = await apiJson<{ build_id: string; cached: boolean; report: { duration_ms: number } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile`,
      { method: 'POST', token },
    );
    expect(c2.status).toBe(200);
    expect(c2.data.cached).toBe(true);
    expect(c2.data.build_id).toBe(c1.data.build_id);
    expect(c2.data.report.duration_ms).toBe(0);
    expect(runnerCalls).toBe(1);
    expect(blobGetCallsForFig).toBe(1);

    // Compile #3 with force: true -> bypasses cache and runs compileRunner again, still zero blob re-read!
    const c3 = await apiJson<{ build_id: string; cached: boolean }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile`,
      { method: 'POST', token, body: { force: true } },
    );
    expect(c3.status).toBe(200);
    expect(c3.data.cached).toBe(false);
    expect(c3.data.build_id).not.toBe(c1.data.build_id);
    expect(runnerCalls).toBe(2);
    expect(blobGetCallsForFig).toBe(1);

    // Compile #4 with fast_draft: true -> distinct inputHash -> invokes runner with temporary draft wrapper and cleans it up!
    const c4 = await apiJson<{ build_id: string; cached: boolean }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile`,
      { method: 'POST', token, body: { fast_draft: true } },
    );
    expect(c4.status).toBe(200);
    expect(c4.data.cached).toBe(false);
    expect(runnerCalls).toBe(3);
    expect(sawDraftWrapperContent).toContain('\\PassOptionsToPackage{draft}{graphicx}');
    expect(sawDraftWrapperContent).toContain('\\input{main.tex}');
    expect(existsSync(path.join(lastWorkDir, '_colatex_draft_entry.tex'))).toBe(false);

    // Repeating fast_draft: true hits the fast_draft cache!
    const c4Cached = await apiJson<{ build_id: string; cached: boolean }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile`,
      { method: 'POST', token, body: { fast_draft: true } },
    );
    expect(c4Cached.data.cached).toBe(true);
    expect(c4Cached.data.build_id).toBe(c4.data.build_id);
    expect(runnerCalls).toBe(3);

    // Wait briefly, edit 1 byte in main.tex -> cache miss, runs compile #5, preserves figures/heavy.png mtime with 0 blob re-reads!
    await new Promise((r) => setTimeout(r, 20));
    const manifest = await apiJson<{ files: Array<{ id: string; path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token },
    );
    const mainFile = manifest.data.files.find((f) => f.path === 'main.tex')!;
    const currentMain = harness.server.crdt.getFileText(pid, mainFile.id);
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFile.id, `${currentMain}% 1-byte edit\n`, {
      kind: 'test_edit',
    });

    const c5 = await apiJson<{ build_id: string; cached: boolean }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile`,
      { method: 'POST', token },
    );
    expect(c5.status).toBe(200);
    expect(c5.data.cached).toBe(false);
    expect(runnerCalls).toBe(4);
    expect(blobGetCallsForFig).toBe(1);

    const figStat2 = await fs.stat(materializedFigPath);
    expect(figStat2.mtimeMs).toBe(figStat1.mtimeMs);
  });

  it('exposes Hub compiler metadata via MCP handshake instructions, get_compiler_info, colatex://project/compiler, read_compile_diagnostics, and compile_proposal with project auth', async () => {
    const mockRunner: ServerCompileRunner = async (input) => {
      await fs.mkdir(input.outDir, { recursive: true });
      const pdfPath = path.join(input.outDir, 'main.pdf');
      const logPath = path.join(input.outDir, 'main.log');
      await fs.writeFile(pdfPath, makeMinimalPdf(2));
      await fs.writeFile(logPath, 'Output written on main.pdf (2 pages, 400 bytes).\n', 'utf8');
      return {
        exitCode: 0,
        timedOut: false,
        stdout: 'Output written on main.pdf (2 pages, 400 bytes).\n',
        stderr: '',
        pdfPath,
        logPath,
        blgPath: null,
        synctexPath: null,
      };
    };

    const harness = await startTestServer({
      serverCompile: 'auto',
      compileRunner: mockRunner,
    });
    activeHarnesses.push(harness);

    const alice = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'alice-mcp-compiler', display_name: 'Alice Compiler' },
    });
    const token = alice.data.token;

    const projA = await apiJson<{ project: { id: string } }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token,
      body: { name: 'Project A Compiler Info' },
    });
    const pidA = projA.data.project.id;

    const projB = await apiJson<{ project: { id: string } }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token,
      body: { name: 'Project B Isolated' },
    });
    const pidB = projB.data.project.id;

    const agentA = await apiJson<{ agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pidA}/agents`,
      {
        method: 'POST',
        token,
        body: {
          handle: 'compiler-proposer',
          display_name: 'Compiler Proposer',
          capability: 'proposer',
        },
      },
    );
    const agentTokenA = agentA.data.agent_token;

    // 1. Handshake initialize includes compiler summary line
    const initRes = await fetch(`${harness.baseUrl}/mcp?project=${encodeURIComponent(pidA)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentTokenA}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'compiler-info-test', version: '1.0.0' },
        },
      }),
    });
    expect(initRes.status).toBe(200);
    const initBody = (await initRes.json()) as { result?: { instructions?: string } };
    expect(initBody.result?.instructions).toContain(
      'Hub LaTeX compiler: tectonic (mock-runner), shell_escape disabled. Call get_compiler_info for full details.',
    );

    // 2. get_compiler_info tool returns compiler metadata + root_tex_path with no host paths leaked
    const infoRes = await mcpCall(harness.baseUrl, pidA, agentTokenA, 'tools/call', {
      name: 'get_compiler_info',
      arguments: {},
    });
    expect(infoRes.status).toBe(200);
    expect(infoRes.body.result?.isError).not.toBe(true);
    const info = parseToolJson<{
      project_id: string;
      root_tex_path: string | null;
      compiler: {
        enabled: boolean;
        available: boolean;
        engine: string | null;
        binary: string | null;
        flavor: string | null;
        resolved_engine: string | null;
        engine_version: string | null;
        driver_version: string | null;
        available_engines: Array<{ name: string; version: string | null }>;
        shell_escape: boolean;
        compile_timeout_ms: number;
      };
    }>(infoRes.body);
    expect(info.project_id).toBe(pidA);
    expect(info.root_tex_path).toBe('main.tex');
    expect(info.compiler.enabled).toBe(true);
    expect(info.compiler.available).toBe(true);
    expect(info.compiler.engine).toBe('tectonic');
    expect(info.compiler.binary).toBe('tectonic');
    expect(info.compiler.engine_version).toBe('mock-runner');
    expect(info.compiler.driver_version).toBeNull();
    expect(info.compiler.shell_escape).toBe(false);
    expect(info.compiler.compile_timeout_ms).toBe(180_000);
    expect(JSON.stringify(info)).not.toContain(harness.dataDir);

    // 3. colatex://project/compiler resource returns matching JSON metadata
    const resRead = await fetch(`${harness.baseUrl}/mcp?project=${encodeURIComponent(pidA)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentTokenA}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'resources/read',
        params: { uri: 'colatex://project/compiler' },
      }),
    });
    expect(resRead.status).toBe(200);
    const resBody = (await resRead.json()) as {
      result?: { contents?: Array<{ uri: string; mimeType?: string; text: string }> };
    };
    const compilerResource = JSON.parse(resBody.result?.contents?.[0]?.text ?? '{}') as typeof info;
    expect(resBody.result?.contents?.[0]?.mimeType).toBe('application/json');
    expect(compilerResource).toEqual(info);

    // 4. read_compile_diagnostics includes compiler metadata alongside report
    const diagRes = await mcpCall(harness.baseUrl, pidA, agentTokenA, 'tools/call', {
      name: 'read_compile_diagnostics',
      arguments: {},
    });
    expect(diagRes.status).toBe(200);
    const diagPayload = parseToolJson<{ report: unknown; compiler: typeof info.compiler | null }>(
      diagRes.body,
    );
    expect(diagPayload.compiler).toEqual(info.compiler);

    // 5. compile_proposal includes compiler metadata alongside build fields
    const readRes = await mcpCall(harness.baseUrl, pidA, agentTokenA, 'tools/call', {
      name: 'read_document',
      arguments: { path: 'main.tex' },
    });
    const mainDoc = parseToolJson<{ content: string; rev_id: string }>(readRes.body);
    const propRes = await mcpCall(harness.baseUrl, pidA, agentTokenA, 'tools/call', {
      name: 'create_proposal',
      arguments: {
        title: 'Test Compiler Metadata Proposal',
        rationale: 'Verify compile_proposal returns compiler environment metadata.',
        base_rev_id: mainDoc.rev_id,
        edits: [
          {
            path: 'main.tex',
            new_content: `${mainDoc.content}\n% compiler info test\n`,
          },
        ],
      },
    });
    expect(propRes.body.result?.isError).toBeFalsy();
    const createdProp = parseToolJson<{ proposal_id: string }>(propRes.body);

    const compilePropRes = await mcpCall(harness.baseUrl, pidA, agentTokenA, 'tools/call', {
      name: 'compile_proposal',
      arguments: { proposal_id: createdProp.proposal_id },
    });
    expect(compilePropRes.status).toBe(200);
    expect(compilePropRes.body.result?.isError).not.toBe(true);
    const compiledProp = parseToolJson<{
      build_id: string;
      status: string;
      compiler: typeof info.compiler;
    }>(compilePropRes.body);
    expect(compiledProp.status).toBe('success');
    expect(compiledProp.compiler).toEqual(info.compiler);

    // 6. Authorization: cross-project agent token rejected for both get_compiler_info and colatex://project/compiler
    const crossToolRes = await mcpCall(harness.baseUrl, pidA, agentTokenA, 'tools/call', {
      name: 'get_compiler_info',
      arguments: { project_id: pidB },
    });
    expect(crossToolRes.body.result?.isError).toBe(true);

    const crossResourceRes = await fetch(
      `${harness.baseUrl}/mcp?project=${encodeURIComponent(pidB)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${agentTokenA}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'resources/read',
          params: { uri: 'colatex://project/compiler' },
        }),
      },
    );
    expect(crossResourceRes.status).toBe(403);

    // Unauthorized (no bearer token) rejected with 401
    const unauthRes = await fetch(`${harness.baseUrl}/mcp?project=${encodeURIComponent(pidA)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'get_compiler_info', arguments: {} },
      }),
    });
    expect(unauthRes.status).toBe(401);
  });
});
