import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pako from 'pako';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import {
  CompilerRunner,
  type CompilerDriver,
  type CompilerRunInput,
  type CompilerRunOutput,
} from '../src/compiler/runner.js';
import { DaemonServer, isAllowedOrigin } from '../src/daemon/server.js';
import {
  HubClient,
  ProjectMirror,
  atomicWriteFile,
  createSerializedYjsDiskWriter,
} from '../src/daemon/sync.js';

function createPdf(pageCount: number): Buffer {
  const kids = Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(' ');
  const pages = Array.from(
    { length: pageCount },
    (_, i) => `${i + 3} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj`,
  ).join('\n');
  return Buffer.from(
    `%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [${kids}] /Count ${pageCount} >> endobj\n${pages}\n%%EOF`,
    'latin1',
  );
}

describe('DaemonServer loopback, PNA CORS, PDF/SyncTeX serving, WS events & ProjectMirror', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it('refuses binding to non-loopback hosts like 0.0.0.0', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-bind-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const compiler = new CompilerRunner({
      projectId: 'prj_bind',
      workDir: tmp,
      canonicalOutDir: path.join(tmp, 'out'),
    });

    expect(
      () =>
        new DaemonServer({
          host: '0.0.0.0',
          port: 0,
          projectId: 'prj_bind',
          compiler,
        }),
    ).toThrow(/loopback/i);
  });

  it('handles Day-1 PNA CORS preflight, pairing auth, PDF serving, SyncTeX, proposal previews & WS /ws/events', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-daemon-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const figureBytes = Buffer.from('FAKE_PNG_BINARY_FIGURE_PAYLOAD');
    const figureSha = crypto.createHash('sha256').update(figureBytes).digest('hex');
    const postedDiagnostics: Array<Record<string, unknown>> = [];

    // Mock Hub server
    const hubServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/v1/projects/prj_demo/manifest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            project: {
              id: 'prj_demo',
              name: 'Demo Paper',
              root_tex_file_id: 'fil_main',
              default_engine: 'pdflatex',
              git_repo_path: 'repos/prj_demo.git',
              head_revision_id: 'rev_1',
              policy: {},
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
            files: [
              {
                id: 'fil_main',
                project_id: 'prj_demo',
                path: 'main.tex',
                kind: 'text',
                mime_type: 'text/x-tex',
                yjs_doc_key: 'prj_demo:file:fil_main',
                blob_sha256: null,
                size_bytes: 50,
                deleted_at: null,
                updated_at: new Date().toISOString(),
              },
              {
                id: 'fil_fig',
                project_id: 'prj_demo',
                path: 'figures/arch.png',
                kind: 'binary',
                mime_type: 'image/png',
                yjs_doc_key: null,
                blob_sha256: figureSha,
                size_bytes: figureBytes.length,
                deleted_at: null,
                updated_at: new Date().toISOString(),
              },
            ],
            principals: [],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/projects/prj_demo/files/main.tex') {
        const isProp = url.searchParams.get('proposal_id') === 'prp_99';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            path: 'main.tex',
            content: isProp ? '\\documentclass{article}\n% Proposal edit\n' : '\\documentclass{article}\n% Canonical\n',
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === `/api/v1/projects/prj_demo/blobs/${figureSha}`) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(figureBytes);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/projects/prj_demo/proposals/prp_99') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'prp_99',
            project_id: 'prj_demo',
            title: 'Expand abstract',
            rationale: 'Adds details',
            git_ref: 'refs/proposals/prp_99',
            files_touched: ['main.tex'],
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/projects/prj_demo/diagnostics') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        postedDiagnostics.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => hubServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => hubServer.close(() => resolve())));
    const hubPort = (hubServer.address() as AddressInfo).port;

    const hubClient = new HubClient({
      hubUrl: `http://127.0.0.1:${hubPort}`,
      projectId: 'prj_demo',
      token: 'colatex_pat_test',
    });

    const mirror = new ProjectMirror({
      hub: hubClient,
      cacheRoot: path.join(tmp, 'cache'),
      connectYjs: false,
      localOnly: false,
    });
    await mirror.start();

    // Verify binary blob hardlink into work/figures/arch.png
    const blobStat = await fs.stat(path.join(mirror.paths.blobsDir, figureSha));
    const workFigStat = await fs.stat(path.join(mirror.paths.workDir, 'figures/arch.png'));
    expect(workFigStat.ino).toBe(blobStat.ino);

    const mockDriver: CompilerDriver = {
      async run(input: CompilerRunInput): Promise<CompilerRunOutput> {
        await fs.mkdir(input.outDir, { recursive: true });
        const tex = await fs.readFile(path.join(input.workDir, 'main.tex'), 'utf8');
        const pages = tex.includes('Proposal edit') ? 4 : 3;
        const pdfPath = path.join(input.outDir, 'main.pdf');
        const synctexPath = path.join(input.outDir, 'main.synctex.gz');
        await fs.writeFile(pdfPath, createPdf(pages));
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
              'h1,5:4736286,7893811:19734528,657818,131564',
              '}1',
              'Postamble:',
            ].join('\n'),
          ),
        );
        return {
          exitCode: 0,
          cancelled: false,
          resolvedEngine: 'pdflatex',
          command: 'mock-latexmk',
          args: [],
          stdout: '',
          stderr: '',
          pdfPath,
          logPath: null,
          blgPath: null,
          synctexPath,
          flsPath: null,
        };
      },
    };

    const compiler = new CompilerRunner({
      projectId: 'prj_demo',
      workDir: mirror.paths.workDir,
      canonicalOutDir: mirror.paths.canonicalBuildDir,
      driver: mockDriver,
      fileIdByPath: () => mirror.getFileIdByPath(),
      onReport: async (report) => {
        await mirror.publishDiagnosticsIfEnabled(report);
      },
    });

    const pairingToken = 'clp_secret_pair_123';
    let observedAutoCompile = false;
    const daemon = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId: 'prj_demo',
      compiler,
      pairingToken,
      allowedOrigins: ['https://papers.lab.org'],
      onAutoCompileChange: (enabled) => {
        observedAutoCompile = enabled;
      },
      materializeProposal: (proposalId, inlineFiles) =>
        mirror.materializeProposal(proposalId, inlineFiles),
    });

    const started = await daemon.start();
    cleanups.push(async () => {
      compiler.dispose();
      mirror.stop();
      await daemon.stop();
    });

    // 1. PNA CORS preflight from WAN HTTPS origin
    const preflight = await fetch(`${started.url}/builds/trigger`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://papers.lab.org',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Private-Network': 'true',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://papers.lab.org');
    expect(preflight.headers.get('access-control-allow-private-network')).toBe('true');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('X-Colatex-Pairing');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('Range');
    expect(preflight.headers.get('access-control-expose-headers')).toContain('Content-Length');
    expect(preflight.headers.get('access-control-expose-headers')).toContain('Content-Range');
    expect(preflight.headers.get('access-control-expose-headers')).toContain('Accept-Ranges');

    // 2. /health reports pairing status & default auto_compile=false; protected routes enforce pairing token
    const healthUnpaired = await fetch(`${started.url}/health`);
    expect(healthUnpaired.status).toBe(200);
    const healthJson = (await healthUnpaired.json()) as Record<string, unknown>;
    expect(healthJson.pairing_required).toBe(true);
    expect(healthJson.paired).toBe(false);
    expect(healthJson.auto_compile).toBe(false);

    const unauthorized = await fetch(`${started.url}/builds/trigger`, { method: 'POST' });
    expect(unauthorized.status).toBe(401);

    // 3. Connect WS /ws/events with pairing token
    const wsEvents: Array<Record<string, unknown>> = [];
    const ws = new WebSocket(`ws://127.0.0.1:${started.port}/ws/events?pairing=${pairingToken}`);
    ws.on('message', (data) => {
      wsEvents.push(JSON.parse(data.toString('utf8')));
    });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    cleanups.push(async () => {
      ws.close();
    });
    await new Promise((r) => setTimeout(r, 30));
    const connectedEvent = wsEvents.find((e) => e.type === 'connected');
    expect(connectedEvent).toBeDefined();
    expect(connectedEvent?.auto_compile).toBe(false);

    // 3b. Toggle auto_compile live via POST /config and verify /health + callback + validation
    const badConfigRes = await fetch(`${started.url}/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Colatex-Pairing': pairingToken,
      },
      body: JSON.stringify({ auto_compile: 'yes' }),
    });
    expect(badConfigRes.status).toBe(400);

    const configRes = await fetch(`${started.url}/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Colatex-Pairing': pairingToken,
      },
      body: JSON.stringify({ auto_compile: true }),
    });
    expect(configRes.status).toBe(200);
    expect(await configRes.json()).toEqual({
      project_id: 'prj_demo',
      auto_compile: true,
    });
    expect(observedAutoCompile).toBe(true);

    const healthAfterConfig = (await (await fetch(`${started.url}/health`)).json()) as Record<
      string,
      unknown
    >;
    expect(healthAfterConfig.auto_compile).toBe(true);

    // 4. Trigger canonical build
    const buildRes = await fetch(`${started.url}/builds/trigger`, {
      method: 'POST',
      headers: { 'X-Colatex-Pairing': pairingToken },
    });
    expect(buildRes.status).toBe(200);
    const report = (await buildRes.json()) as { build_id: string; page_count: number; status: string };
    expect(report.status).toBe('success');
    expect(report.page_count).toBe(3);

    // Verify WS streamed building + succeeded + compile.report
    await new Promise((r) => setTimeout(r, 40));
    expect(wsEvents.some((e) => e.type === 'build.status' && e.status === 'building')).toBe(true);
    expect(wsEvents.some((e) => e.type === 'build.status' && e.status === 'succeeded')).toBe(true);
    expect(wsEvents.some((e) => e.type === 'compile.report')).toBe(true);

    // Verify metadata-only report posted to Hub (without localhost pdf_url)
    expect(postedDiagnostics).toHaveLength(1);
    expect(postedDiagnostics[0].pdf_url).toBeUndefined();
    expect(postedDiagnostics[0].build_id).toBe(report.build_id);

    // 5. Fetch compiled PDF directly from daemon
    const pdfRes = await fetch(`${started.url}/builds/${report.build_id}/output.pdf`, {
      headers: { 'X-Colatex-Pairing': pairingToken },
    });
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-type')).toBe('application/pdf');
    expect(pdfRes.headers.get('accept-ranges')).toBe('none');
    const pdfBytes = Buffer.from(await pdfRes.arrayBuffer());
    expect(pdfBytes.toString('latin1').startsWith('%PDF-1.4')).toBe(true);

    // 6. Forward & inverse SyncTeX endpoints
    const fwdRes = await fetch(
      `${started.url}/builds/${report.build_id}/synctex/forward?file=main.tex&line=5`,
      { headers: { 'X-Colatex-Pairing': pairingToken } },
    );
    expect(fwdRes.status).toBe(200);
    const fwdJson = (await fwdRes.json()) as { page: number; rects: Array<{ x: number; y: number }> };
    expect(fwdJson.page).toBe(1);
    expect(fwdJson.rects.length).toBeGreaterThan(0);

    const invRes = await fetch(
      `${started.url}/builds/${report.build_id}/synctex/inverse?page=1&x=${fwdJson.rects[0].x + 5}&y=${fwdJson.rects[0].y + 2}`,
      { headers: { 'X-Colatex-Pairing': pairingToken } },
    );
    expect(invRes.status).toBe(200);
    const invJson = (await invRes.json()) as { file_id: string | null; path: string; line: number };
    expect(invJson.path).toBe('main.tex');
    expect(invJson.file_id).toBe('fil_main');
    expect(invJson.line).toBe(5);

    // 7. Proposal preview build + PDF serving + page_count_delta
    const propBuildRes = await fetch(`${started.url}/builds/proposal/prp_99`, {
      method: 'POST',
      headers: { 'X-Colatex-Pairing': pairingToken },
    });
    expect(propBuildRes.status).toBe(200);
    const propReport = (await propBuildRes.json()) as {
      base_build_id: string;
      page_count: number;
      page_count_delta: number;
      pdf_url: string;
    };
    expect(propReport.base_build_id).toBe(report.build_id);
    expect(propReport.page_count).toBe(4);
    expect(propReport.page_count_delta).toBe(1);
    expect(propReport.pdf_url).toBe('/builds/proposal/prp_99/output.pdf');

    const propPdfRes = await fetch(`${started.url}/builds/proposal/prp_99/output.pdf`, {
      headers: { 'X-Colatex-Pairing': pairingToken },
    });
    expect(propPdfRes.status).toBe(200);
    expect(propPdfRes.headers.get('content-type')).toBe('application/pdf');
  });

  it('respects --local-only flag by skipping Hub diagnostics publication', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-localonly-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    let postCount = 0;
    const hubClient = new HubClient({
      hubUrl: 'http://127.0.0.1:1',
      projectId: 'prj_local',
      fetchImpl: (async () => {
        postCount += 1;
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });

    const mirror = new ProjectMirror({
      hub: hubClient,
      cacheRoot: tmp,
      localOnly: true,
      connectYjs: false,
    });

    const published = await mirror.publishDiagnosticsIfEnabled({
      build_id: 'bld_1',
      project_id: 'prj_local',
      target: { kind: 'canonical' },
      engine: 'pdflatex',
      status: 'success',
      duration_ms: 100,
      page_count: 1,
      diagnostics: [],
      compiled_by_principal_id: 'local',
      created_at: new Date().toISOString(),
    });

    expect(published).toBe(false);
    expect(postCount).toBe(0);
  });

  it('materializes proposals when Hub returns files as { base, proposed, current } objects', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-prop-shape-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const hubClient = new HubClient({
      hubUrl: 'http://127.0.0.1:1',
      projectId: 'prj_shape',
      fetchImpl: (async (input: string | URL | Request) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (urlStr.endsWith('/manifest')) {
          return new Response(
            JSON.stringify({
              project: {
                id: 'prj_shape',
                name: 'Shape Test',
                root_tex_file_id: 'fil_1',
                default_engine: 'pdflatex',
                git_repo_path: 'repos/prj_shape.git',
                head_revision_id: 'rev_1',
                policy: {},
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
              files: [
                {
                  id: 'fil_1',
                  project_id: 'prj_shape',
                  path: 'main.tex',
                  kind: 'text',
                  mime_type: 'text/x-tex',
                  yjs_doc_key: 'prj_shape:file:fil_1',
                  blob_sha256: null,
                  size_bytes: 20,
                  deleted_at: null,
                  updated_at: new Date().toISOString(),
                },
              ],
              principals: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (urlStr.includes('/files/main.tex')) {
          return new Response(JSON.stringify({ path: 'main.tex', content: '% base canonical\n' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (urlStr.endsWith('/proposals/prp_obj')) {
          return new Response(
            JSON.stringify({
              id: 'prp_obj',
              project_id: 'prj_shape',
              title: 'Structured files response',
              rationale: 'Matches apps/server GET /proposals/:id shape',
              git_ref: 'refs/proposals/prp_obj',
              files_touched: ['main.tex', 'sections/new.tex'],
              files: {
                'main.tex': {
                  base: '% base canonical\n',
                  proposed: '% proposed main content\n',
                  current: '% base canonical\n',
                },
                'sections/new.tex': '% direct string entry\n',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    const mirror = new ProjectMirror({
      hub: hubClient,
      cacheRoot: tmp,
      connectYjs: false,
    });
    await mirror.start();

    const { previewWorkDir } = await mirror.materializeProposal('prp_obj');
    const mainText = await fs.readFile(path.join(previewWorkDir, 'main.tex'), 'utf8');
    const newSecText = await fs.readFile(path.join(previewWorkDir, 'sections/new.tex'), 'utf8');

    expect(mainText).toBe('% proposed main content\n');
    expect(newSecText).toBe('% direct string entry\n');
  });

  it('allows cluster/university HTTP hostnames matching --hub and explicit --allowed-origin entries', () => {
    // Rejects arbitrary external HTTP hostnames by default
    expect(isAllowedOrigin('http://node04.uni.edu:8443')).toBe(false);
    // Allows HTTP origin whose hostname matches --hub automatically
    expect(
      isAllowedOrigin('http://node04.uni.edu:8443', {
        allowedHostnames: ['node04.uni.edu'],
      }),
    ).toBe(true);
    // Allows explicit --allowed-origin while keeping localhost & https permitted
    expect(
      isAllowedOrigin('http://cluster-login.lab.org:8443', {
        allowedOrigins: ['http://cluster-login.lab.org:8443'],
        allowedHostnames: ['node04.uni.edu'],
      }),
    ).toBe(true);
    // When explicit allowedOrigins are configured, arbitrary loopback ports are NOT wildcard-allowed
    expect(
      isAllowedOrigin('http://localhost:8443', {
        allowedOrigins: ['http://cluster-login.lab.org:8443'],
      }),
    ).toBe(false);
    expect(
      isAllowedOrigin('http://localhost:8443', {
        allowedOrigins: ['http://cluster-login.lab.org:8443', 'http://localhost:8443'],
      }),
    ).toBe(true);
  });

  it('refreshes newly uploaded/updated binary figures in materializeProposal() and beforeCanonicalBuild', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-late-fig-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const figV1 = Buffer.from('PNG_CURVE_V1_BYTES');
    const figV1Sha = crypto.createHash('sha256').update(figV1).digest('hex');
    const figV2 = Buffer.from('PNG_CURVE_V2_UPDATED_BYTES');
    const figV2Sha = crypto.createHash('sha256').update(figV2).digest('hex');

    let manifestStage: 0 | 1 | 2 = 0;

    const hubClient = new HubClient({
      hubUrl: 'http://127.0.0.1:1',
      projectId: 'prj_late',
      fetchImpl: (async (input: string | URL | Request) => {
        const u =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (u.endsWith('/manifest')) {
          const files: Array<Record<string, unknown>> = [
            {
              id: 'fil_main',
              project_id: 'prj_late',
              path: 'main.tex',
              kind: 'text',
              mime_type: 'text/x-tex',
              yjs_doc_key: 'prj_late:file:fil_main',
              blob_sha256: null,
              size_bytes: 30,
              deleted_at: null,
              updated_at: new Date().toISOString(),
            },
          ];
          if (manifestStage >= 1) {
            files.push({
              id: 'fil_curve',
              project_id: 'prj_late',
              path: 'figures/test_curve.png',
              kind: 'binary',
              mime_type: 'image/png',
              yjs_doc_key: null,
              blob_sha256: manifestStage === 1 ? figV1Sha : figV2Sha,
              size_bytes: manifestStage === 1 ? figV1.length : figV2.length,
              deleted_at: null,
              updated_at: new Date().toISOString(),
            });
          }
          return new Response(
            JSON.stringify({
              project: {
                id: 'prj_late',
                name: 'Late Figure Paper',
                root_tex_file_id: 'fil_main',
                default_engine: 'pdflatex',
                git_repo_path: 'repos/prj_late.git',
                head_revision_id: 'rev_1',
                policy: {},
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
              files,
              principals: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (u.includes('/files/main.tex')) {
          return new Response(JSON.stringify({ path: 'main.tex', content: '% canonical\n' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (u.endsWith(`/blobs/${figV1Sha}`)) {
          return new Response(figV1, { status: 200 });
        }
        if (u.endsWith(`/blobs/${figV2Sha}`)) {
          return new Response(figV2, { status: 200 });
        }
        if (u.endsWith('/proposals/prp_late_fig')) {
          return new Response(
            JSON.stringify({
              id: 'prp_late_fig',
              project_id: 'prj_late',
              title: 'Include test curve',
              rationale: 'Adds figure',
              git_ref: 'refs/proposals/prp_late_fig',
              files_touched: ['main.tex'],
              files: {
                'main.tex': {
                  base: '% canonical\n',
                  proposed: '\\includegraphics{figures/test_curve.png}\n',
                  current: '% canonical\n',
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    const mirror = new ProjectMirror({
      hub: hubClient,
      cacheRoot: path.join(tmp, 'cache'),
      connectYjs: false,
    });
    await mirror.start();

    // Initially figures/test_curve.png does NOT exist
    await expect(
      fs.access(path.join(mirror.paths.workDir, 'figures/test_curve.png')),
    ).rejects.toThrow();

    // Now an agent uploads figures/test_curve.png (v1) after daemon started!
    manifestStage = 1;
    const { previewWorkDir } = await mirror.materializeProposal('prp_late_fig');
    expect(await fs.readFile(path.join(previewWorkDir, 'figures/test_curve.png'))).toEqual(figV1);
    expect(await fs.readFile(path.join(mirror.paths.workDir, 'figures/test_curve.png'))).toEqual(
      figV1,
    );

    // Now the figure is updated to v2; trigger POST /builds/trigger with beforeCanonicalBuild wired
    manifestStage = 2;
    let bytesSeenDuringCanonicalCompile: Buffer | null = null;
    const compiler = new CompilerRunner({
      projectId: 'prj_late',
      workDir: mirror.paths.workDir,
      canonicalOutDir: mirror.paths.canonicalBuildDir,
      driver: {
        async run(input: CompilerRunInput): Promise<CompilerRunOutput> {
          await fs.mkdir(input.outDir, { recursive: true });
          bytesSeenDuringCanonicalCompile = await fs.readFile(
            path.join(input.workDir, 'figures/test_curve.png'),
          );
          const pdfPath = path.join(input.outDir, 'main.pdf');
          await fs.writeFile(pdfPath, createPdf(2));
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
      },
    });

    const daemon = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId: 'prj_late',
      compiler,
      beforeCanonicalBuild: async () => {
        await mirror.refreshManifestAssets();
      },
    });
    const started = await daemon.start();
    cleanups.push(async () => {
      compiler.dispose();
      await daemon.stop();
    });

    const res = await fetch(`${started.url}/builds/trigger`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(bytesSeenDuringCanonicalCompile).toEqual(figV2);
  });

  it('serializes concurrent POST /builds/proposal/:id requests for the same proposal without previewWorkDir races', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-prop-race-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const hubClient = new HubClient({
      hubUrl: 'http://127.0.0.1:1',
      projectId: 'prj_race',
      fetchImpl: (async (input: string | URL | Request) => {
        const u =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (u.endsWith('/manifest')) {
          return new Response(
            JSON.stringify({
              project: {
                id: 'prj_race',
                name: 'Race Paper',
                root_tex_file_id: 'fil_main',
                default_engine: 'pdflatex',
                git_repo_path: 'repos/prj_race.git',
                head_revision_id: 'rev_1',
                policy: {},
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
              files: [
                {
                  id: 'fil_main',
                  project_id: 'prj_race',
                  path: 'main.tex',
                  kind: 'text',
                  mime_type: 'text/x-tex',
                  yjs_doc_key: 'prj_race:file:fil_main',
                  blob_sha256: null,
                  size_bytes: 20,
                  deleted_at: null,
                  updated_at: new Date().toISOString(),
                },
              ],
              principals: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (u.includes('/files/main.tex')) {
          return new Response(JSON.stringify({ path: 'main.tex', content: '% base\n' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (u.endsWith('/proposals/prp_race')) {
          return new Response(
            JSON.stringify({
              id: 'prp_race',
              project_id: 'prj_race',
              title: 'Concurrent preview',
              rationale: 'Verify serialization',
              git_ref: 'refs/proposals/prp_race',
              files_touched: ['main.tex'],
              files: {
                'main.tex': {
                  base: '% base\n',
                  proposed: '\\documentclass{article}\n% concurrent safe\n',
                  current: '% base\n',
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    const mirror = new ProjectMirror({
      hub: hubClient,
      cacheRoot: path.join(tmp, 'cache'),
      connectYjs: false,
    });
    await mirror.start();

    let activeCompiles = 0;
    let maxConcurrentCompiles = 0;

    const compiler = new CompilerRunner({
      projectId: 'prj_race',
      workDir: mirror.paths.workDir,
      canonicalOutDir: mirror.paths.canonicalBuildDir,
      driver: {
        async run(input: CompilerRunInput): Promise<CompilerRunOutput> {
          activeCompiles += 1;
          maxConcurrentCompiles = Math.max(maxConcurrentCompiles, activeCompiles);
          try {
            await fs.mkdir(input.outDir, { recursive: true });
            // Simulate realistic compile time during which an unserialized second request would rm previewWorkDir
            await new Promise((r) => setTimeout(r, 40));
            const tex = await fs.readFile(path.join(input.workDir, 'main.tex'), 'utf8');
            expect(tex).toContain('concurrent safe');
            const pdfPath = path.join(input.outDir, 'main.pdf');
            await fs.writeFile(pdfPath, createPdf(2));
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
          } finally {
            activeCompiles -= 1;
          }
        },
      },
    });

    const daemon = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId: 'prj_race',
      compiler,
      materializeProposal: (proposalId, inlineFiles) =>
        mirror.materializeProposal(proposalId, inlineFiles),
    });
    const started = await daemon.start();
    cleanups.push(async () => {
      compiler.dispose();
      await daemon.stop();
    });

    // Fire 2 concurrent POST /builds/proposal/prp_race requests simultaneously
    const [res1, res2] = await Promise.all([
      fetch(`${started.url}/builds/proposal/prp_race`, { method: 'POST' }),
      fetch(`${started.url}/builds/proposal/prp_race`, { method: 'POST' }),
    ]);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    const body1 = (await res1.json()) as { status: string; page_count: number };
    const body2 = (await res2.json()) as { status: string; page_count: number };
    expect(body1.status).toBe('success');
    expect(body2.status).toBe('success');
    expect(body1.page_count).toBe(2);
    expect(body2.page_count).toBe(2);
    expect(maxConcurrentCompiles).toBe(1);
  });

  it('materializes isolated proposal.proposed_assets (upsert & delete) into previewWorkDir without them being on main', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-prop-assets-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const obsoleteBytes = Buffer.from('OLD_CANONICAL_PNG');
    const obsoleteSha = crypto.createHash('sha256').update(obsoleteBytes).digest('hex');
    const proposedFigBytes = Buffer.from('ISOLATED_PROPOSED_PNG_NOT_ON_MAIN');
    const proposedFigSha = crypto.createHash('sha256').update(proposedFigBytes).digest('hex');

    const hubClient = new HubClient({
      hubUrl: 'http://127.0.0.1:1',
      projectId: 'prj_iso',
      fetchImpl: (async (input: string | URL | Request) => {
        const u =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (u.includes('/manifest')) {
          return new Response(
            JSON.stringify({
              project: {
                id: 'prj_iso',
                name: 'Isolated Assets Paper',
                root_tex_file_id: 'fil_main',
                default_engine: 'pdflatex',
                git_repo_path: 'repos/prj_iso.git',
                head_revision_id: 'rev_1',
                policy: {},
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
              files: [
                {
                  id: 'fil_main',
                  project_id: 'prj_iso',
                  path: 'main.tex',
                  kind: 'text',
                  mime_type: 'text/x-tex',
                  yjs_doc_key: 'prj_iso:file:fil_main',
                  blob_sha256: null,
                  size_bytes: 20,
                  deleted_at: null,
                  updated_at: new Date().toISOString(),
                },
                {
                  id: 'fil_old',
                  project_id: 'prj_iso',
                  path: 'figures/obsolete.png',
                  kind: 'binary',
                  mime_type: 'image/png',
                  yjs_doc_key: null,
                  blob_sha256: obsoleteSha,
                  size_bytes: obsoleteBytes.length,
                  deleted_at: null,
                  updated_at: new Date().toISOString(),
                },
              ],
              principals: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (u.includes('/files/main.tex')) {
          return new Response(JSON.stringify({ path: 'main.tex', content: '% base main\n' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (u.endsWith(`/blobs/${obsoleteSha}`)) {
          return new Response(obsoleteBytes, { status: 200 });
        }
        if (u.endsWith(`/blobs/${proposedFigSha}`)) {
          return new Response(proposedFigBytes, { status: 200 });
        }
        if (u.endsWith('/proposals/prp_iso_1')) {
          return new Response(
            JSON.stringify({
              id: 'prp_iso_1',
              project_id: 'prj_iso',
              title: 'Add isolated proposed figure',
              rationale: 'Tests proposed_assets preview materialization',
              git_ref: 'refs/proposals/prp_iso_1',
              files_touched: ['main.tex', 'figures/proposed.png', 'figures/obsolete.png'],
              files: {
                'main.tex': {
                  base: '% base main\n',
                  proposed: '\\includegraphics{figures/proposed.png}\n',
                  current: '% base main\n',
                },
              },
              proposed_assets: [
                {
                  path: 'figures/proposed.png',
                  blob_sha256: proposedFigSha,
                  mime_type: 'image/png',
                  size_bytes: proposedFigBytes.length,
                  action: 'upsert',
                },
                {
                  path: 'figures/obsolete.png',
                  blob_sha256: obsoleteSha,
                  mime_type: 'image/png',
                  size_bytes: obsoleteBytes.length,
                  action: 'delete',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      }) as typeof fetch,
    });

    const mirror = new ProjectMirror({
      hub: hubClient,
      cacheRoot: path.join(tmp, 'cache'),
      connectYjs: false,
    });
    await mirror.start();

    const { previewWorkDir } = await mirror.materializeProposal('prp_iso_1');

    // Proposed figure IS materialized & hardlinked into previewWorkDir, while NOT polluting canonical workDir!
    expect(await fs.readFile(path.join(previewWorkDir, 'figures/proposed.png'))).toEqual(
      proposedFigBytes,
    );
    await expect(
      fs.access(path.join(mirror.paths.workDir, 'figures/proposed.png')),
    ).rejects.toThrow();

    // Deleted proposed asset is removed from previewWorkDir while canonical workDir retains it!
    await expect(fs.access(path.join(previewWorkDir, 'figures/obsolete.png'))).rejects.toThrow();
    expect(await fs.readFile(path.join(mirror.paths.workDir, 'figures/obsolete.png'))).toEqual(
      obsoleteBytes,
    );
  });

  it('emits unconditional PNA header and streams connected + build.status + compile.report + config.updated over GET /events/sse', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-sse-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const compiler = new CompilerRunner({
      projectId: 'prj_sse',
      workDir: tmp,
      canonicalOutDir: path.join(tmp, 'out'),
      driver: {
        async run(input: CompilerRunInput): Promise<CompilerRunOutput> {
          await fs.mkdir(input.outDir, { recursive: true });
          const pdfPath = path.join(input.outDir, 'main.pdf');
          await fs.writeFile(pdfPath, createPdf(2));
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
      },
    });

    const pairingToken = 'clp_sse_secret';
    const tunnelOrigin = 'https://example.trycloudflare.com';
    const daemon = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId: 'prj_sse',
      compiler,
      pairingToken,
      allowedOrigins: [tunnelOrigin],
    });
    const started = await daemon.start();
    cleanups.push(async () => {
      compiler.dispose();
      await daemon.stop();
    });

    // 1. Unconditional PNA header on regular GET /health (not just OPTIONS)
    const healthRes = await fetch(`${started.url}/health`, {
      headers: { Origin: tunnelOrigin },
    });
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get('access-control-allow-origin')).toBe(tunnelOrigin);
    expect(healthRes.headers.get('access-control-allow-private-network')).toBe('true');

    // 2. GET /events/sse enforces pairing token
    const unauthSse = await fetch(`${started.url}/events/sse`, {
      headers: { Origin: tunnelOrigin },
    });
    expect(unauthSse.status).toBe(401);

    // 3. Connect GET /events/sse with ?pairing= and tunnel Origin
    const abortCtrl = new AbortController();
    cleanups.push(async () => abortCtrl.abort());

    const sseRes = await fetch(`${started.url}/events/sse?pairing=${pairingToken}`, {
      headers: { Origin: tunnelOrigin },
      signal: abortCtrl.signal,
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    expect(sseRes.headers.get('access-control-allow-origin')).toBe(tunnelOrigin);
    expect(sseRes.headers.get('access-control-allow-private-network')).toBe('true');

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const receivedEvents: Array<Record<string, unknown>> = [];
    let buffer = '';

    const readUntil = async (predicate: () => boolean, timeoutMs = 4000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (!predicate() && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sepIdx: number;
        while ((sepIdx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith('data: ')) {
              receivedEvents.push(JSON.parse(line.slice(6)) as Record<string, unknown>);
            }
          }
        }
      }
    };

    // Wait for initial `connected` event
    await readUntil(() => receivedEvents.some((e) => e.type === 'connected'));
    expect(receivedEvents[0]).toMatchObject({
      type: 'connected',
      project_id: 'prj_sse',
      auto_compile: false,
      terminal_enabled: false,
    });

    // Trigger config update + canonical build -> verify SSE receives all live events
    const cfgRes = await fetch(`${started.url}/config`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Colatex-Pairing': pairingToken,
      },
      body: JSON.stringify({ auto_compile: true }),
    });
    expect(cfgRes.status).toBe(200);

    const buildRes = await fetch(`${started.url}/builds/trigger`, {
      method: 'POST',
      headers: { 'X-Colatex-Pairing': pairingToken },
    });
    expect(buildRes.status).toBe(200);

    await readUntil(() => receivedEvents.some((e) => e.type === 'compile.report'));

    expect(receivedEvents.some((e) => e.type === 'config.updated' && e.auto_compile === true)).toBe(
      true,
    );
    expect(
      receivedEvents.some((e) => e.type === 'build.status' && e.status === 'building'),
    ).toBe(true);
    expect(
      receivedEvents.some((e) => e.type === 'build.status' && e.status === 'succeeded'),
    ).toBe(true);
    expect(receivedEvents.some((e) => e.type === 'compile.report')).toBe(true);

    abortCtrl.abort();
  });

  it('supports POST /build, POST /builds/trigger, and POST /builds/proposal/:id with force & fast_draft options and cached response flag', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-daemon-cache-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const workDir = path.join(tmp, 'work');
    const outDir = path.join(tmp, 'build', 'canonical');
    const propWorkDir = path.join(tmp, 'previews', 'prp_fast');
    const propOutDir = path.join(tmp, 'build', 'previews', 'prp_fast');
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(propWorkDir, { recursive: true });
    await fs.writeFile(path.join(workDir, 'main.tex'), '\\documentclass{article}\n\\begin{document}Hi\\end{document}\n');
    await fs.writeFile(path.join(propWorkDir, 'main.tex'), '\\documentclass{article}\n\\begin{document}Prop\\end{document}\n');

    const observedRuns: Array<{ fastDraft: boolean; outDir: string }> = [];
    const mockDriver: CompilerDriver = {
      async run(input: CompilerRunInput): Promise<CompilerRunOutput> {
        observedRuns.push({ fastDraft: Boolean(input.fastDraft), outDir: input.outDir });
        await fs.mkdir(input.outDir, { recursive: true });
        const pdfPath = path.join(input.outDir, input.fastDraft ? '.colatex-draft-entry.pdf' : 'main.pdf');
        await fs.writeFile(pdfPath, createPdf(2));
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

    const compiler = new CompilerRunner({
      projectId: 'prj_fast',
      workDir,
      canonicalOutDir: outDir,
      engine: 'pdflatex',
      driver: mockDriver,
    });

    const daemon = new DaemonServer({
      host: '127.0.0.1',
      port: 0,
      projectId: 'prj_fast',
      compiler,
      materializeProposal: async () => ({
        previewWorkDir: propWorkDir,
        previewOutDir: propOutDir,
      }),
    });
    const started = await daemon.start();
    cleanups.push(async () => {
      compiler.dispose();
      await daemon.stop();
    });

    // 1. Cold POST /build
    const r1 = (await (
      await fetch(`${started.url}/build`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as { build_id: string; cached: boolean; report: { build_id: string } };
    expect(r1.cached).toBe(false);
    expect(r1.report.build_id).toBe(r1.build_id);
    expect(observedRuns).toHaveLength(1);
    expect(observedRuns[0].fastDraft).toBe(false);

    // 2. Cached POST /builds/trigger (unchanged inputs)
    const r2 = (await (
      await fetch(`${started.url}/builds/trigger`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    ).json()) as { build_id: string; cached: boolean };
    expect(r2.cached).toBe(true);
    expect(r2.build_id).toBe(r1.build_id);
    expect(observedRuns).toHaveLength(1);

    // 3. POST /build with force: true bypasses cache
    const r3 = (await (
      await fetch(`${started.url}/build`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      })
    ).json()) as { build_id: string; cached: boolean };
    expect(r3.cached).toBe(false);
    expect(observedRuns).toHaveLength(2);

    // 4. POST /build with fast_draft: true runs fastDraft and caches on repeat
    const r4 = (await (
      await fetch(`${started.url}/build`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fast_draft: true }),
      })
    ).json()) as { build_id: string; cached: boolean };
    expect(r4.cached).toBe(false);
    expect(observedRuns).toHaveLength(3);
    expect(observedRuns[2].fastDraft).toBe(true);

    const r5 = (await (
      await fetch(`${started.url}/build`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fast_draft: true }),
      })
    ).json()) as { build_id: string; cached: boolean };
    expect(r5.cached).toBe(true);
    expect(r5.build_id).toBe(r4.build_id);
    expect(observedRuns).toHaveLength(3);

    // 5. POST /builds/proposal/:id forwards fast_draft & caches on repeat
    const p1 = (await (
      await fetch(`${started.url}/builds/proposal/prp_fast`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fast_draft: true }),
      })
    ).json()) as { build_id: string; cached: boolean; report: { build_id: string } };
    expect(p1.cached).toBe(false);
    expect(p1.report.build_id).toBe(p1.build_id);
    expect(observedRuns).toHaveLength(4);
    expect(observedRuns[3].fastDraft).toBe(true);

    const p2 = (await (
      await fetch(`${started.url}/builds/proposal/prp_fast`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fast_draft: true }),
      })
    ).json()) as { build_id: string; cached: boolean };
    expect(p2.cached).toBe(true);
    expect(p2.build_id).toBe(p1.build_id);
    expect(observedRuns).toHaveLength(4);
  });

  it('ProjectMirror.materializeProposal compiles files[path].merged when non-conflicted and falls back to proposed when conflicted or absent', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-merged-preview-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    const proposalsById: Record<string, Record<string, unknown>> = {
      prp_rebased: {
        id: 'prp_rebased',
        project_id: 'prj_preview',
        author_principal_id: 'agt_1',
        title: 'Auto-rebased proposal',
        rationale: 'Clean semantic merge with human drift',
        description_md: '',
        status: 'open',
        visibility: 'shared',
        mergeability: 'auto_rebased',
        base_revision_id: 'rev_1',
        evaluated_against_head_oid: null,
        supersedes_proposal_ids: [],
        superseded_by_proposal_id: null,
        merged_revision_id: null,
        merged_by_principal_id: null,
        files_touched: ['main.tex'],
        files: {
          'main.tex': {
            base: '\\documentclass{article}\n\\begin{document}\nBase A. Base B.\n\\end{document}\n',
            proposed: '\\documentclass{article}\n\\begin{document}\nBase A. Agent B.\n\\end{document}\n',
            current: '\\documentclass{article}\n\\begin{document}\nHuman A. Base B.\n\\end{document}\n',
            merged: '\\documentclass{article}\n\\begin{document}\nHuman A. Agent B.\n\\end{document}\n',
            merged_hash: 'a'.repeat(64),
            has_drift: true,
            no_op_merge: false,
          },
        },
        created_at: '2026-12-14T00:00:00.000Z',
        updated_at: '2026-12-14T00:01:00.000Z',
      },
      prp_conflicted: {
        id: 'prp_conflicted',
        project_id: 'prj_preview',
        author_principal_id: 'agt_1',
        title: 'Conflicted proposal',
        rationale: 'Overlapping edit',
        description_md: '',
        status: 'open',
        visibility: 'shared',
        mergeability: 'conflicted',
        base_revision_id: 'rev_1',
        evaluated_against_head_oid: null,
        supersedes_proposal_ids: [],
        superseded_by_proposal_id: null,
        merged_revision_id: null,
        merged_by_principal_id: null,
        files_touched: ['main.tex'],
        files: {
          'main.tex': {
            base: '\\documentclass{article}\n\\begin{document}\nBase A.\n\\end{document}\n',
            proposed: '\\documentclass{article}\n\\begin{document}\nAgent A.\n\\end{document}\n',
            current: '\\documentclass{article}\n\\begin{document}\nHuman A.\n\\end{document}\n',
            merged: '\\documentclass{article}\n\\begin{document}\nHuman A.\n\\end{document}\n',
            has_drift: true,
          },
        },
        created_at: '2026-12-14T00:00:00.000Z',
        updated_at: '2026-12-14T00:01:00.000Z',
      },
      prp_legacy: {
        id: 'prp_legacy',
        project_id: 'prj_preview',
        author_principal_id: 'agt_1',
        title: 'Legacy payload without merged',
        rationale: 'Backwards compat fallback',
        description_md: '',
        status: 'open',
        visibility: 'shared',
        mergeability: 'clean',
        base_revision_id: 'rev_1',
        evaluated_against_head_oid: null,
        supersedes_proposal_ids: [],
        superseded_by_proposal_id: null,
        merged_revision_id: null,
        merged_by_principal_id: null,
        files_touched: ['main.tex'],
        files: {
          'main.tex': {
            base: '\\documentclass{article}\n\\begin{document}\nBase A.\n\\end{document}\n',
            proposed: '\\documentclass{article}\n\\begin{document}\nLegacy Proposed A.\n\\end{document}\n',
          },
        },
        created_at: '2026-12-14T00:00:00.000Z',
        updated_at: '2026-12-14T00:01:00.000Z',
      },
    };

    const mockHub = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/v1/projects/prj_preview/manifest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            project: {
              id: 'prj_preview',
              name: 'Merged Preview Paper',
              root_tex_file_id: 'fil_main',
              default_engine: 'pdflatex',
              git_repo_path: 'repos/prj_preview.git',
              head_revision_id: 'rev_2',
              policy: {},
              created_at: '2026-12-14T00:00:00.000Z',
              updated_at: '2026-12-14T00:00:00.000Z',
            },
            files: [
              {
                id: 'fil_main',
                project_id: 'prj_preview',
                path: 'main.tex',
                kind: 'text',
                mime_type: 'text/x-tex',
                yjs_doc_key: 'prj_preview:file:fil_main',
                blob_sha256: null,
                size_bytes: 80,
                deleted_at: null,
                updated_at: '2026-12-14T00:00:00.000Z',
              },
            ],
            principals: [],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/projects/prj_preview/files/main.tex') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            path: 'main.tex',
            content: '\\documentclass{article}\n\\begin{document}\nHuman A. Base B.\n\\end{document}\n',
          }),
        );
        return;
      }

      const propMatch = url.pathname.match(/^\/api\/v1\/projects\/prj_preview\/proposals\/([^/]+)$/);
      if (req.method === 'GET' && propMatch && proposalsById[propMatch[1]]) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(proposalsById[propMatch[1]]));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockHub.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => mockHub.close(() => resolve())));
    const hubUrl = `http://127.0.0.1:${(mockHub.address() as AddressInfo).port}`;

    const hub = new HubClient({ hubUrl, projectId: 'prj_preview' });
    const mirror = new ProjectMirror({
      hub,
      cacheRoot: tmp,
      connectYjs: false,
    });
    await mirror.start();
    cleanups.push(async () => {
      mirror.stop();
    });

    // 1. Non-conflicted proposal with `merged` -> materializes `merged` (exact post-merge PDF preview!)
    const rebased = await mirror.materializeProposal('prp_rebased');
    const rebasedTex = await fs.readFile(path.join(rebased.previewWorkDir, 'main.tex'), 'utf8');
    expect(rebasedTex).toContain('Human A. Agent B.');

    // 2. Conflicted proposal -> falls back to `proposed`
    const conflicted = await mirror.materializeProposal('prp_conflicted');
    const conflictedTex = await fs.readFile(path.join(conflicted.previewWorkDir, 'main.tex'), 'utf8');
    expect(conflictedTex).toContain('Agent A.');
    expect(conflictedTex).not.toContain('Human A.');

    // 3. Legacy payload without `merged` -> falls back to `proposed`
    const legacy = await mirror.materializeProposal('prp_legacy');
    const legacyTex = await fs.readFile(path.join(legacy.previewWorkDir, 'main.tex'), 'utf8');
    expect(legacyTex).toContain('Legacy Proposed A.');
  });

  it('createSerializedYjsDiskWriter serializes rapid Yjs edits per file without out-of-order disk reverts and recovers from write errors', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-yjs-disk-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));
    const dest = path.join(tmp, 'main.tex');

    const doc = new Y.Doc();
    cleanups.push(async () => doc.destroy());
    const ytext = doc.getText('content');

    let inFlightCount = 0;
    let maxInFlight = 0;
    const writtenSnapshots: string[] = [];
    const errors: Error[] = [];
    let releaseFirstWrite: (() => void) | null = null;
    const firstWriteStarted = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    let allowFirstWriteToFinish!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => {
      allowFirstWriteToFinish = resolve;
    });
    let failNextWrite = false;

    const writer = createSerializedYjsDiskWriter({
      readText: () => ytext.toString(),
      writeText: async (text) => {
        inFlightCount += 1;
        if (inFlightCount > maxInFlight) maxInFlight = inFlightCount;
        try {
          if (writtenSnapshots.length === 0) {
            releaseFirstWrite?.();
            await firstWriteGate;
          }
          if (failNextWrite) {
            failNextWrite = false;
            throw new Error('simulated transient disk error');
          }
          await atomicWriteFile(dest, text, { baseDir: tmp });
          writtenSnapshots.push(text);
        } finally {
          inFlightCount -= 1;
        }
      },
      onError: (err) => errors.push(err),
    });

    let lastSchedule: Promise<void> = Promise.resolve();
    ytext.observe(() => {
      lastSchedule = writer.schedule();
    });

    // 1. Trigger v1 (slow disk write held open by firstWriteGate)
    doc.transact(() => {
      ytext.insert(0, 'version-1');
    });
    await firstWriteStarted;

    // 2. While v1 is still in flight, apply rapid v2 and v3 edits
    doc.transact(() => {
      ytext.delete(0, ytext.length);
      ytext.insert(0, 'version-2');
    });
    doc.transact(() => {
      ytext.delete(0, ytext.length);
      ytext.insert(0, 'version-3');
    });

    // Release v1 and wait for the coalesced drain loop to complete
    allowFirstWriteToFinish();
    await lastSchedule;

    // Strictly serialized (never >1 concurrent write), v2 coalesced, and v3 is guaranteed final on disk!
    expect(maxInFlight).toBe(1);
    expect(writtenSnapshots).toEqual(['version-1', 'version-3']);
    expect(await fs.readFile(dest, 'utf8')).toBe('version-3');
    expect(errors).toHaveLength(0);

    // 3. A transient write error reports via onError without wedging subsequent edits
    failNextWrite = true;
    doc.transact(() => {
      ytext.delete(0, ytext.length);
      ytext.insert(0, 'version-4-fails');
    });
    await lastSchedule;
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain('simulated transient disk error');

    doc.transact(() => {
      ytext.delete(0, ytext.length);
      ytext.insert(0, 'version-5-recovers');
    });
    await lastSchedule;
    expect(await fs.readFile(dest, 'utf8')).toBe('version-5-recovers');
  });

  it('ProjectMirror.syncFromHub and refreshManifestAssets bound concurrent Hub HTTP fetches to <=6 (#681)', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-mirror-conc-'));
    cleanups.push(() => fs.rm(tmp, { recursive: true, force: true }));

    let stage: 1 | 2 = 1;
    let inFlight = 0;
    let maxInFlightStage1 = 0;
    let maxInFlightStage2 = 0;

    const stage1Files = Array.from({ length: 14 }, (_, i) => ({
      id: `fil_${i}`,
      project_id: 'prj_mconc',
      path: i === 0 ? 'main.tex' : `sections/s${i}.tex`,
      kind: 'text' as const,
      mime_type: 'text/x-tex',
      yjs_doc_key: `prj_mconc:file:fil_${i}`,
      blob_sha256: null,
      size_bytes: 20,
      deleted_at: null,
      updated_at: '2026-12-17T00:00:00.000Z',
    }));
    const extraStage2Files = Array.from({ length: 12 }, (_, i) => ({
      id: `fil_new_${i}`,
      project_id: 'prj_mconc',
      path: `appendix/a${i}.tex`,
      kind: 'text' as const,
      mime_type: 'text/x-tex',
      yjs_doc_key: `prj_mconc:file:fil_new_${i}`,
      blob_sha256: null,
      size_bytes: 20,
      deleted_at: null,
      updated_at: '2026-12-17T00:01:00.000Z',
    }));

    const mockHub = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/v1/projects/prj_mconc/manifest') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            project: {
              id: 'prj_mconc',
              name: 'Mirror Concurrency Paper',
              root_tex_file_id: 'fil_0',
              default_engine: 'pdflatex',
              git_repo_path: 'repos/prj_mconc.git',
              head_revision_id: stage === 1 ? 'rev_1' : 'rev_2',
              policy: {},
              created_at: '2026-12-17T00:00:00.000Z',
              updated_at: '2026-12-17T00:00:00.000Z',
            },
            files: stage === 1 ? stage1Files : [...stage1Files, ...extraStage2Files],
            principals: [],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname.startsWith('/api/v1/projects/prj_mconc/files/')) {
        inFlight += 1;
        if (stage === 1 && inFlight > maxInFlightStage1) maxInFlightStage1 = inFlight;
        if (stage === 2 && inFlight > maxInFlightStage2) maxInFlightStage2 = inFlight;
        try {
          await new Promise((r) => setTimeout(r, 8));
          const relPath = decodeURIComponent(
            url.pathname.slice('/api/v1/projects/prj_mconc/files/'.length),
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ path: relPath, content: `% ${relPath}\n` }));
        } finally {
          inFlight -= 1;
        }
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => mockHub.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise((resolve) => mockHub.close(() => resolve())));
    const hubUrl = `http://127.0.0.1:${(mockHub.address() as AddressInfo).port}`;

    const hub = new HubClient({ hubUrl, projectId: 'prj_mconc' });
    const mirror = new ProjectMirror({ hub, cacheRoot: tmp, connectYjs: false });
    cleanups.push(async () => mirror.stop());

    await mirror.syncFromHub();
    expect(maxInFlightStage1).toBeGreaterThan(1);
    expect(maxInFlightStage1).toBeLessThanOrEqual(6);
    expect(await fs.readFile(path.join(mirror.paths.workDir, 'sections/s13.tex'), 'utf8')).toBe(
      '% sections/s13.tex\n',
    );

    stage = 2;
    await mirror.refreshManifestAssets();
    expect(maxInFlightStage2).toBeGreaterThan(1);
    expect(maxInFlightStage2).toBeLessThanOrEqual(6);
    expect(await fs.readFile(path.join(mirror.paths.workDir, 'appendix/a11.tex'), 'utf8')).toBe(
      '% appendix/a11.tex\n',
    );
  });
});
