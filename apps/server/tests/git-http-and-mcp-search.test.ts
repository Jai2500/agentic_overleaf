import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import type { ServerCompileRunner } from '../src/compiler/serverCompiler.js';
import { apiJson, startTestServer, type TestHarness } from './helpers.js';

const execFileAsync = promisify(execFile);

function makeMinimalPdf(pageCount: number): Buffer {
  const pages = Array.from({ length: pageCount }, (_, i) => `${i + 3} 0 R`).join(' ');
  const pageObjs = Array.from(
    { length: pageCount },
    (_, i) =>
      `${i + 3} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n`,
  ).join('');
  return Buffer.from(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [${pages}] /Count ${pageCount} >>\nendobj\n${pageObjs}%%EOF\n`,
    'latin1',
  );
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

describe('Read-Only Git Smart HTTP, Signed Canonical PDF Links & MCP Search/PDF Tools', () => {
  const harnesses: TestHarness[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (harnesses.length > 0) {
      await harnesses.pop()!.cleanup();
    }
    while (tempDirs.length > 0) {
      await fs.rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('supports real git clone & git pull with live CRDT auto-snapshot, hides refs/proposals/*, and rejects git push (403) and unauthenticated access (401)', async () => {
    const harness = await startTestServer();
    harnesses.push(harness);

    // 1. Setup owner, project, binary figure, agent, and private staged proposal
    const alice = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'alice', display_name: 'Alice Chen' },
    });
    const aliceToken = alice.data.token;

    const proj = await apiJson<{ project: { id: string } }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token: aliceToken,
      body: { name: 'Git HTTP Clone Paper' },
    });
    const pid = proj.data.project.id;

    // Upload a binary PNG figure and register it in canonical project files
    const figBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 8, 9, 10]);
    const blobRes = await apiJson<{ sha256: string; size_bytes: number }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/blobs`,
      {
        method: 'POST',
        token: aliceToken,
        headers: { 'Content-Type': 'image/png' },
        body: figBytes,
      },
    );
    expect(blobRes.status).toBe(201);

    const fileRes = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/files`, {
      method: 'POST',
      token: aliceToken,
      body: {
        path: 'figures/fig1.png',
        kind: 'binary',
        mime_type: 'image/png',
        blob_sha256: blobRes.data.sha256,
        size_bytes: figBytes.length,
      },
    });
    expect(fileRes.status).toBe(201);

    // Register observer agent and a proposer agent with an owner_staged proposal
    const obsReg = await apiJson<{ agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: aliceToken,
        body: { handle: 'git-reader', display_name: 'Git Reader', capability: 'observer' },
      },
    );
    const readerToken = obsReg.data.agent_token;

    const propRes = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          title: 'Private staged edit',
          rationale: 'Keep hidden from git clone/ls-remote.',
          visibility: 'owner_staged',
          edits: [
            {
              path: 'main.tex',
              new_content: '\\documentclass{article}\n\\begin{document}\nTOP SECRET\n\\end{document}\n',
            },
          ],
        },
      },
    );
    expect(propRes.status).toBe(201);

    // 2. Unauthenticated info/refs -> 401 with WWW-Authenticate: Basic
    const unauthRes = await fetch(
      `${harness.baseUrl}/git/${pid}.git/info/refs?service=git-upload-pack`,
    );
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers.get('www-authenticate')).toContain('Basic');

    // 3. Direct git-receive-pack -> 403
    const basicHeader = `Basic ${Buffer.from(`colatex:${readerToken}`).toString('utf8').toString()}`;
    const authBasic = `Basic ${Buffer.from(`colatex:${readerToken}`).toString('base64')}`;
    expect(basicHeader).toBeTruthy();

    const recvRefsRes = await fetch(
      `${harness.baseUrl}/git/${pid}.git/info/refs?service=git-receive-pack`,
      { headers: { Authorization: authBasic } },
    );
    expect(recvRefsRes.status).toBe(403);
    expect(await recvRefsRes.text()).toContain('Direct git push is disabled');

    const recvPostRes = await fetch(`${harness.baseUrl}/git/${pid}/git-receive-pack`, {
      method: 'POST',
      headers: {
        Authorization: authBasic,
        'Content-Type': 'application/x-git-receive-pack-request',
      },
      body: Buffer.from('0000'),
    });
    expect(recvPostRes.status).toBe(403);

    // 4. Real `git ls-remote` & `git clone` with Basic Auth URL
    const parsedBase = new URL(harness.baseUrl);
    const gitCloneUrl = `${parsedBase.protocol}//colatex:${readerToken}@${parsedBase.host}/git/${pid}.git`;

    const { stdout: lsRemoteOut } = await execFileAsync('git', ['ls-remote', gitCloneUrl], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    expect(lsRemoteOut).toContain('refs/heads/main');
    expect(lsRemoteOut).not.toContain('refs/proposals/');

    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-git-clone-'));
    tempDirs.push(tmpRoot);
    const cloneDir = path.join(tmpRoot, 'paper');

    await execFileAsync('git', ['clone', gitCloneUrl, cloneDir], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });

    const clonedMain = await fs.readFile(path.join(cloneDir, 'main.tex'), 'utf8');
    expect(clonedMain).toContain('\\documentclass[11pt]{article}');
    expect(clonedMain).toContain('\\title{Git HTTP Clone Paper}');
    expect(clonedMain).not.toContain('TOP SECRET');
    const clonedFig = await fs.readFile(path.join(cloneDir, 'figures', 'fig1.png'));
    expect(clonedFig.equals(figBytes)).toBe(true);

    // 5. Make an unsnapshotted live Yjs CRDT edit -> `git pull` auto-snapshots and fetches it!
    const manifest = await apiJson<{ files: Array<{ id: string; path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: aliceToken },
    );
    const mainFile = manifest.data.files.find((f) => f.path === 'main.tex')!;
    const liveUpdatedMain = `${clonedMain}\n% Live CRDT edit synced on git pull\n`;
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFile.id, liveUpdatedMain, {
      kind: 'test_live_edit',
    });

    await execFileAsync('git', ['pull', '--ff-only'], {
      cwd: cloneDir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const pulledMain = await fs.readFile(path.join(cloneDir, 'main.tex'), 'utf8');
    expect(pulledMain).toContain('% Live CRDT edit synced on git pull');

    // 6. Real `git push` is rejected cleanly
    await fs.writeFile(path.join(cloneDir, 'notes.txt'), 'local commit\n', 'utf8');
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: cloneDir });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: cloneDir });
    await execFileAsync('git', ['add', 'notes.txt'], { cwd: cloneDir });
    await execFileAsync('git', ['commit', '-m', 'Attempt direct push'], { cwd: cloneDir });

    let pushFailed = false;
    try {
      await execFileAsync('git', ['push', 'origin', 'HEAD'], {
        cwd: cloneDir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
    } catch {
      pushFailed = true;
    }
    expect(pushFailed).toBe(true);
  });

  it('serves short-lived signed canonical PDF links and executes MCP search_document + get_compiled_pdf_link', async () => {
    const mockRunner: ServerCompileRunner = async (input) => {
      await fs.mkdir(input.outDir, { recursive: true });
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
    harnesses.push(harness);

    const alice = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'alice', display_name: 'Alice Chen' },
    });
    const aliceToken = alice.data.token;

    const proj1 = await apiJson<{ project: { id: string } }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token: aliceToken,
      body: { name: 'Signed PDF & Search Paper' },
    });
    const pid = proj1.data.project.id;

    const proj2 = await apiJson<{ project: { id: string } }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token: aliceToken,
      body: { name: 'Other Project' },
    });
    const otherPid = proj2.data.project.id;

    const agentReg = await apiJson<{ agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: aliceToken,
        body: { handle: 'search-bot', display_name: 'Search Bot', capability: 'proposer' },
      },
    );
    const agentToken = agentReg.data.agent_token;

    // 1. Create a proposal with unique text to test proposal-scoped search
    const propRes = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentToken,
        body: {
          title: 'Add Theorem 42',
          rationale: 'Add convergence bound theorem.',
          edits: [
            {
              path: 'main.tex',
              new_content:
                '\\documentclass{article}\n\\begin{document}\n\\section{Theory}\nTheorem 42 guarantees O(1/T) convergence.\n\\end{document}\n',
            },
          ],
        },
      },
    );
    expect(propRes.status).toBe(201);
    const proposalId = propRes.data.proposal.id;

    // 2. MCP search_document: literal, regex, context_lines, path filter, proposal_id, invalid regex
    const literalRes = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'search_document',
      arguments: {
        query: 'introduction',
        context_lines: 1,
        path: 'main.tex',
      },
    });
    expect(literalRes.body.result?.isError).toBeFalsy();
    const literalData = parseToolJson<{
      total_matches: number;
      truncated: boolean;
      matches: Array<{
        path: string;
        line: number;
        column: number;
        text: string;
        context_before: string[];
        context_after: string[];
      }>;
    }>(literalRes.body);
    expect(literalData.total_matches).toBeGreaterThanOrEqual(1);
    expect(literalData.matches[0].path).toBe('main.tex');
    expect(literalData.matches[0].line).toBeGreaterThan(0);
    expect(literalData.matches[0].column).toBeGreaterThan(0);
    expect(literalData.matches[0].context_before.length).toBeLessThanOrEqual(1);

    const regexRes = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'search_document',
      arguments: {
        query: '\\\\section\\{[^}]+\\}',
        is_regex: true,
        context_lines: 0,
      },
    });
    expect(regexRes.body.result?.isError).toBeFalsy();
    const regexData = parseToolJson<{ total_matches: number; matches: Array<{ text: string }> }>(
      regexRes.body,
    );
    expect(regexData.total_matches).toBeGreaterThanOrEqual(1);
    expect(regexData.matches[0].text).toContain('\\section{');

    const propSearchRes = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'search_document',
      arguments: {
        query: 'Theorem 42',
        proposal_id: proposalId,
      },
    });
    const propSearchData = parseToolJson<{ total_matches: number; matches: Array<{ text: string }> }>(
      propSearchRes.body,
    );
    expect(propSearchData.total_matches).toBe(1);
    expect(propSearchData.matches[0].text).toContain('O(1/T) convergence');

    const badRegexRes = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'search_document',
      arguments: {
        query: '[unclosed',
        is_regex: true,
      },
    });
    expect(badRegexRes.body.result?.isError).toBe(true);
    const badRegexPayload = parseToolJson<{ error: { status: number; code: string } }>(
      badRegexRes.body,
    );
    expect(badRegexPayload.error.status).toBe(400);
    expect(badRegexPayload.error.code).toBe('invalid_regex');

    // 3. MCP get_compiled_pdf_link (before compile -> null build_id; with compile_if_missing: true -> compiles & signs!)
    const beforeLinkCall = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'get_compiled_pdf_link',
      arguments: { compile_if_missing: false },
    });
    const beforeLink = parseToolJson<{
      project_id: string;
      git_clone_path: string;
      build_id: string | null;
      signed_download_path: string | null;
    }>(beforeLinkCall.body);
    expect(beforeLink.git_clone_path).toBe(`/git/${pid}.git`);
    expect(beforeLink.build_id).toBeNull();
    expect(beforeLink.signed_download_path).toBeNull();

    const afterLinkCall = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'get_compiled_pdf_link',
      arguments: { compile_if_missing: true },
    });
    expect(afterLinkCall.body.result?.isError).toBeFalsy();
    const afterLink = parseToolJson<{
      project_id: string;
      git_clone_path: string;
      build_id: string;
      status: string;
      engine: string;
      page_count: number;
      pdf_path: string;
      signed_download_path: string;
      expires_at: string;
    }>(afterLinkCall.body);
    expect(afterLink.build_id).toMatch(/^bld_/);
    expect(afterLink.status).toBe('success');
    expect(afterLink.page_count).toBe(2);
    expect(afterLink.signed_download_path).toContain('?sig=');

    // 4. Download canonical PDF using ONLY ?sig=... (no Authorization header, no cookies!)
    const signedFetch = await fetch(`${harness.baseUrl}${afterLink.signed_download_path}`);
    expect(signedFetch.status).toBe(200);
    expect(signedFetch.headers.get('content-type')).toBe('application/pdf');
    const pdfBytes = Buffer.from(await signedFetch.arrayBuffer());
    expect(pdfBytes.subarray(0, 5).toString('latin1')).toBe('%PDF-');

    // 5. Security checks: tampered sig, wrong projectId, and expired sig -> all rejected with 401!
    const tamperedFetch = await fetch(`${harness.baseUrl}${afterLink.signed_download_path}x`);
    expect(tamperedFetch.status).toBe(401);

    const sigParam = new URL(`${harness.baseUrl}${afterLink.signed_download_path}`).searchParams.get('sig')!;
    const wrongProjFetch = await fetch(
      `${harness.baseUrl}/api/v1/projects/${otherPid}/compile/builds/${afterLink.build_id}/output.pdf?sig=${encodeURIComponent(sigParam)}`,
    );
    expect(wrongProjFetch.status).toBe(401);

    const expiredFetch = await fetch(
      `${harness.baseUrl}${afterLink.pdf_path}?sig=1000000000.invalidexpiredmac`,
    );
    expect(expiredFetch.status).toBe(401);
  });
});
