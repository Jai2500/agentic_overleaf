import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { parseGitReceivePackCommands } from '../src/api/gitHttp.js';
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
          base_revision_id: harness.server.sqlite.getProjectById(pid)!.head_revision_id!,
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

    // 3. Observer token cannot access git-receive-pack -> 403
    const authBasic = `Basic ${Buffer.from(`colatex:${readerToken}`).toString('base64')}`;

    const recvRefsRes = await fetch(
      `${harness.baseUrl}/git/${pid}.git/info/refs?service=git-receive-pack`,
      { headers: { Authorization: authBasic } },
    );
    expect(recvRefsRes.status).toBe(403);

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
          base_revision_id: harness.server.sqlite.getProjectById(pid)!.head_revision_id!,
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

  it('mints short-lived signed blob upload URLs (create_asset_upload_url) and signed read-only Git URLs (gitsig_...) with live origin awareness', async () => {
    const harness = await startTestServer();
    harnesses.push(harness);

    const alice = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'alice', display_name: 'Alice Chen' },
    });
    const aliceToken = alice.data.token;

    const proj1 = await apiJson<{ project: { id: string } }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token: aliceToken,
      body: { name: 'Signed Upload & Git Paper' },
    });
    const pid = proj1.data.project.id;

    const proj2 = await apiJson<{ project: { id: string } }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token: aliceToken,
      body: { name: 'Second Project' },
    });
    const otherPid = proj2.data.project.id;

    const propAgent = await apiJson<{ agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: aliceToken,
        body: { handle: 'uploader-bot', display_name: 'Uploader Bot', capability: 'proposer' },
      },
    );
    const proposerToken = propAgent.data.agent_token;

    const obsAgent = await apiJson<{ agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: aliceToken,
        body: { handle: 'viewer-bot', display_name: 'Viewer Bot', capability: 'observer' },
      },
    );
    const observerToken = obsAgent.data.agent_token;

    // 1. Observer cannot mint upload URL (403)
    const obsDenied = await mcpCall(harness.baseUrl, pid, observerToken, 'tools/call', {
      name: 'create_asset_upload_url',
      arguments: { path: 'figures/blocked.png' },
    });
    expect(obsDenied.body.result?.isError).toBe(true);

    // 2. Proposer mints 15-min signed upload URL with live origin awareness
    const mintCall = await mcpCall(harness.baseUrl, pid, proposerToken, 'tools/call', {
      name: 'create_asset_upload_url',
      arguments: { path: 'figures/ablation.png' },
    });
    expect(mintCall.body.result?.isError).toBeFalsy();
    const minted = parseToolJson<{
      path: string;
      mime_type: string;
      upload_path: string;
      upload_url: string;
      expires_at: string;
      curl_command: string;
      next_step: string;
    }>(mintCall.body);
    expect(minted.path).toBe('figures/ablation.png');
    expect(minted.mime_type).toBe('image/png');
    expect(minted.upload_url).toBe(`${harness.baseUrl}${minted.upload_path}`);
    expect(minted.curl_command).toContain(`POST "${minted.upload_url}"`);
    expect(minted.curl_command).toContain('--data-binary @<LOCAL_FILE_PATH>');

    // 3. Raw binary POST using ONLY ?mode=proposal&sig=... (NO Authorization header, NO cookies!)
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 99, 98, 97]);
    const uploadRes = await fetch(minted.upload_url, {
      method: 'POST',
      headers: {
        'Content-Type': 'image/png',
        'X-Filename': encodeURIComponent('figures/ablation.png'),
      },
      body: pngBytes,
    });
    expect(uploadRes.status).toBe(201);
    const uploadBody = (await uploadRes.json()) as {
      sha256: string;
      blob_sha256: string;
      path: string;
      size_bytes: number;
      mime_type: string;
      action: string;
      url: string;
    };
    expect(uploadBody.blob_sha256).toBe(uploadBody.sha256);
    expect(uploadBody.path).toBe('figures/ablation.png');
    expect(uploadBody.size_bytes).toBe(pngBytes.length);
    expect(uploadBody.action).toBe('upsert');

    // Canonical document_files MUST NOT be mutated!
    const canonFiles = await apiJson<{ files: Array<{ path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      { token: aliceToken },
    );
    expect(canonFiles.data.files.some((f) => f.path === 'figures/ablation.png')).toBe(false);

    // Security checks on signed upload URL: mode=direct -> 403; tampered / wrong-project / expired -> 401
    const directModeUrl = minted.upload_url.replace('mode=proposal', 'mode=direct');
    const directRes = await fetch(directModeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: pngBytes,
    });
    expect(directRes.status).toBe(403);

    const tamperedUploadRes = await fetch(`${minted.upload_url}0`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/png' },
      body: pngBytes,
    });
    expect(tamperedUploadRes.status).toBe(401);

    const sigOnly = new URL(minted.upload_url).searchParams.get('sig')!;
    const wrongProjUploadRes = await fetch(
      `${harness.baseUrl}/api/v1/projects/${otherPid}/blobs?mode=proposal&sig=${encodeURIComponent(sigOnly)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: pngBytes,
      },
    );
    expect(wrongProjUploadRes.status).toBe(401);

    const expiredPayloadB64 = Buffer.from(
      JSON.stringify({ p: pid, a: 'usr_x', t: 'figures/ablation.png', e: 1000000000 }),
      'utf8',
    ).toString('base64url');
    const expiredUploadRes = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pid}/blobs?mode=proposal&sig=${expiredPayloadB64}.deadbeef`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: pngBytes,
      },
    );
    expect(expiredUploadRes.status).toBe(401);

    // Attach uploaded blob to an isolated Proposal via MCP create_proposal!
    const createPropCall = await mcpCall(harness.baseUrl, pid, proposerToken, 'tools/call', {
      name: 'create_proposal',
      arguments: {
        title: 'Add signed-upload ablation figure',
        rationale: 'Attach figure uploaded via short-lived signed URL.',
        base_rev_id: harness.server.sqlite.getProjectById(pid)!.head_revision_id!,
        proposed_assets: [
          {
            path: uploadBody.path,
            blob_sha256: uploadBody.blob_sha256,
            mime_type: uploadBody.mime_type,
            size_bytes: uploadBody.size_bytes,
            action: 'upsert',
          },
        ],
      },
    });
    expect(createPropCall.body.result?.isError).toBeFalsy();
    const createdProp = parseToolJson<{ proposal_id: string }>(createPropCall.body);
    expect(createdProp.proposal_id).toMatch(/^prp_/);

    // 4. get_compiled_pdf_link mints short-lived read-only signed Git URL (`gitsig_...`) -> real git clone & git pull!
    const linkCall = await mcpCall(harness.baseUrl, pid, observerToken, 'tools/call', {
      name: 'get_compiled_pdf_link',
      arguments: {},
    });
    expect(linkCall.body.result?.isError).toBeFalsy();
    const linkData = parseToolJson<{
      signed_git_url: string;
      git_clone_command: string;
      git_pull_command: string;
      expires_at: string;
    }>(linkCall.body);
    expect(linkData.signed_git_url).toContain('colatex:gitsig_');
    expect(linkData.git_clone_command).toContain(linkData.signed_git_url);
    expect(linkData.git_pull_command).toContain(linkData.signed_git_url);
    expect(linkData.expires_at).toBeTruthy();

    // `git ls-remote` with gitsig_ hides refs/proposals/*
    const { stdout: lsOut } = await execFileAsync('git', ['ls-remote', linkData.signed_git_url], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    expect(lsOut).toContain('refs/heads/main');
    expect(lsOut).not.toContain('refs/proposals/');

    // Real `git clone` with gitsig_ WITHOUT permanent Bearer token
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-gitsig-clone-'));
    tempDirs.push(tmpRoot);
    const cloneDir = path.join(tmpRoot, 'paper');
    await execFileAsync('git', ['clone', linkData.signed_git_url, cloneDir], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const clonedTex = await fs.readFile(path.join(cloneDir, 'main.tex'), 'utf8');
    expect(clonedTex).toContain('\\title{Signed Upload \\& Git Paper}');

    // Live Yjs edit -> `git pull` with gitsig_ fetches it cleanly!
    const manifest = await apiJson<{ files: Array<{ id: string; path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: aliceToken },
    );
    const mainFile = manifest.data.files.find((f) => f.path === 'main.tex')!;
    harness.server.crdt.applyMinimalDeltaMerge(
      pid,
      mainFile.id,
      `${clonedTex}\n% Synced via gitsig_ pull\n`,
      { kind: 'test_edit' },
    );

    await execFileAsync('git', ['pull', linkData.signed_git_url, 'main'], {
      cwd: cloneDir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    const pulledTex = await fs.readFile(path.join(cloneDir, 'main.tex'), 'utf8');
    expect(pulledTex).toContain('% Synced via gitsig_ pull');

    // Direct push with gitsig_ is STILL blocked (403)
    const gitSigToken = decodeURIComponent(new URL(linkData.signed_git_url).password);
    const pushAttempt = await fetch(
      `${harness.baseUrl}/git/${pid}.git/info/refs?service=git-receive-pack`,
      {
        headers: {
          Authorization: `Basic ${Buffer.from(`colatex:${gitSigToken}`).toString('base64')}`,
        },
      },
    );
    expect(pushAttempt.status).toBe(403);

    // Wrong project with same gitsig_ is rejected (401)
    const wrongProjGit = await fetch(
      `${harness.baseUrl}/git/${otherPid}.git/info/refs?service=git-upload-pack`,
      {
        headers: {
          Authorization: `Basic ${Buffer.from(`colatex:${gitSigToken}`).toString('base64')}`,
        },
      },
    );
    expect(wrongProjGit.status).toBe(401);
  });

  it('supports Gerrit-style git push HEAD:refs/for/proposal[/<id>] creating & updating isolated Proposals (text + binary) while blocking direct pushes to main and gitsig_ pushes', async () => {
    // 1. Unit check for parseGitReceivePackCommands
    const oldOid = '0'.repeat(40);
    const newOid = 'a'.repeat(40);
    const cmdLine = `${oldOid} ${newOid} refs/for/proposal\0report-status\n`;
    const pktLen = (cmdLine.length + 4).toString(16).padStart(4, '0');
    const parsed = parseGitReceivePackCommands(Buffer.from(`${pktLen}${cmdLine}0000`, 'utf8'));
    expect(parsed).toEqual([{ oldOid, newOid, refName: 'refs/for/proposal' }]);

    const harness = await startTestServer();
    harnesses.push(harness);

    const alice = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'alice', display_name: 'Alice Chen' },
    });
    const aliceToken = alice.data.token;

    const proj = await apiJson<{ project: { id: string } }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token: aliceToken,
      body: { name: 'Gerrit Proposal Push Paper' },
    });
    const pid = proj.data.project.id;

    const propAgent = await apiJson<{ agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: aliceToken,
        body: { handle: 'git-proposer', display_name: 'Git Proposer', capability: 'proposer' },
      },
    );
    const proposerToken = propAgent.data.agent_token;

    // 2a. Dedicated MCP get_git_remote returns both signed_git_url (read-only) and signed_git_push_url (gitpush_) for proposers,
    //     while omitting signed_git_push_url for observers.
    const observerAgent = await apiJson<{ agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: aliceToken,
        body: { handle: 'git-observer', display_name: 'Git Observer', capability: 'observer' },
      },
    );
    const observerRemoteCall = await mcpCall(
      harness.baseUrl,
      pid,
      observerAgent.data.agent_token,
      'tools/call',
      {
        name: 'get_git_remote',
        arguments: {},
      },
    );
    expect(observerRemoteCall.body.result?.isError).toBeFalsy();
    const observerRemote = parseToolJson<{
      signed_git_url: string;
      can_push_proposals: boolean;
      signed_git_push_url: string | null;
      git_push_proposal_command: string | null;
    }>(observerRemoteCall.body);
    expect(observerRemote.signed_git_url).toContain('colatex:gitsig_');
    expect(observerRemote.can_push_proposals).toBe(false);
    expect(observerRemote.signed_git_push_url).toBeNull();
    expect(observerRemote.git_push_proposal_command).toBeNull();

    const proposerRemoteCall = await mcpCall(harness.baseUrl, pid, proposerToken, 'tools/call', {
      name: 'get_git_remote',
      arguments: {},
    });
    expect(proposerRemoteCall.body.result?.isError).toBeFalsy();
    const proposerRemote = parseToolJson<{
      signed_git_url: string;
      can_push_proposals: boolean;
      signed_git_push_url: string;
      git_push_proposal_command: string;
      git_update_proposal_command: string;
      proposal_ref: string;
    }>(proposerRemoteCall.body);
    expect(proposerRemote.signed_git_url).toContain('colatex:gitsig_');
    expect(proposerRemote.can_push_proposals).toBe(true);
    expect(proposerRemote.signed_git_push_url).toContain('colatex:gitpush_');
    expect(proposerRemote.git_push_proposal_command).toContain('HEAD:refs/for/proposal');
    expect(proposerRemote.git_update_proposal_command).toContain('HEAD:refs/for/proposal/<PROPOSAL_ID>');
    expect(proposerRemote.proposal_ref).toBe('HEAD:refs/for/proposal');

    // 2b. MCP get_compiled_pdf_link also continues returning signed_git_url & signed_git_push_url for backwards compatibility
    const linkCall = await mcpCall(harness.baseUrl, pid, proposerToken, 'tools/call', {
      name: 'get_compiled_pdf_link',
      arguments: {},
    });
    expect(linkCall.body.result?.isError).toBeFalsy();
    const links = parseToolJson<{
      signed_git_url: string;
      signed_git_push_url: string;
      git_push_proposal_command: string;
      git_update_proposal_command: string;
    }>(linkCall.body);
    expect(links.signed_git_url).toContain('colatex:gitsig_');
    expect(links.signed_git_push_url).toContain('colatex:gitpush_');
    expect(links.git_push_proposal_command).toContain('HEAD:refs/for/proposal');
    expect(links.git_update_proposal_command).toContain('HEAD:refs/for/proposal/<PROPOSAL_ID>');

    // 3. Clone with signed_git_url, edit main.tex + add binary figures/plot.png, commit, and push to HEAD:refs/for/proposal!
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-gerrit-push-'));
    tempDirs.push(tmpRoot);
    const cloneDir = path.join(tmpRoot, 'paper');

    await execFileAsync('git', ['clone', links.signed_git_url, cloneDir], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    await execFileAsync('git', ['config', 'user.email', 'agent@colatex.local'], { cwd: cloneDir });
    await execFileAsync('git', ['config', 'user.name', 'Git Proposer'], { cwd: cloneDir });

    const originalMain = await fs.readFile(path.join(cloneDir, 'main.tex'), 'utf8');
    const updatedMain1 = originalMain.replace(
      'Our formulation balances accuracy and clarity.',
      'Our formulation balances accuracy, speed, and clarity (Figure 1).',
    );
    await fs.writeFile(path.join(cloneDir, 'main.tex'), updatedMain1, 'utf8');

    const plotBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 11, 22, 33, 44]);
    await fs.mkdir(path.join(cloneDir, 'figures'), { recursive: true });
    await fs.writeFile(path.join(cloneDir, 'figures', 'plot.png'), plotBytes);

    await execFileAsync('git', ['add', 'main.tex', 'figures/plot.png'], { cwd: cloneDir });
    await execFileAsync(
      'git',
      ['commit', '-m', 'Add Figure 1 and clarify formulation', '-m', 'Includes newly rendered ablation plot and updated prose.'],
      { cwd: cloneDir },
    );

    // Push to HEAD:refs/for/proposal with signed_git_push_url
    await execFileAsync('git', ['push', links.signed_git_push_url, 'HEAD:refs/for/proposal'], {
      cwd: cloneDir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });

    // Verify new isolated Proposal created with BOTH text edit and binary proposed_asset!
    const propsRes1 = await apiJson<{
      proposals: Array<{
        id: string;
        title: string;
        rationale: string;
        revision_number: number;
        files_touched: string[];
        proposed_assets: Array<{ path: string; size_bytes: number; mime_type: string; action: string }>;
      }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, { token: proposerToken });
    expect(propsRes1.status).toBe(200);
    expect(propsRes1.data.proposals).toHaveLength(1);
    const created = propsRes1.data.proposals[0];
    expect(created.title).toBe('Add Figure 1 and clarify formulation');
    expect(created.rationale).toBe('Includes newly rendered ablation plot and updated prose.');
    expect(created.revision_number).toBe(1);
    expect(created.files_touched).toContain('main.tex');
    expect(created.files_touched).toContain('figures/plot.png');
    expect(created.proposed_assets).toHaveLength(1);
    expect(created.proposed_assets[0]).toMatchObject({
      path: 'figures/plot.png',
      mime_type: 'image/png',
      size_bytes: plotBytes.length,
      action: 'upsert',
    });

    // Verify canonical main.tex and document_files remain COMPLETELY untouched!
    const canonFiles = await apiJson<{ files: Array<{ id: string; path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      { token: aliceToken },
    );
    expect(canonFiles.data.files.some((f) => f.path === 'figures/plot.png')).toBe(false);
    const mainFile = canonFiles.data.files.find((f) => f.path === 'main.tex')!;
    expect(harness.server.crdt.getFileText(pid, mainFile.id)).toContain(
      'Our formulation balances accuracy and clarity.',
    );

    // 4. Commit a 2nd revision and push to HEAD:refs/for/proposal/<prp_id> -> updates SAME proposal to v2!
    const updatedMain2 = updatedMain1.replace('accuracy, speed, and clarity', 'accuracy, throughput, and clarity');
    await fs.writeFile(path.join(cloneDir, 'main.tex'), updatedMain2, 'utf8');
    await execFileAsync('git', ['add', 'main.tex'], { cwd: cloneDir });
    await execFileAsync(
      'git',
      ['commit', '-m', 'Clarify throughput phrasing', '-m', 'Addressed reviewer wording suggestion.'],
      { cwd: cloneDir },
    );

    await execFileAsync(
      'git',
      ['push', links.signed_git_push_url, `HEAD:refs/for/proposal/${created.id}`],
      {
        cwd: cloneDir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
    );

    const detailV2 = await apiJson<{
      proposal: {
        id: string;
        revision_number: number;
        title: string;
        files: Record<string, { proposed: string }>;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${created.id}`, { token: proposerToken });
    expect(detailV2.status).toBe(200);
    expect(detailV2.data.proposal.revision_number).toBe(2);
    expect(detailV2.data.proposal.files['main.tex'].proposed).toContain(
      'accuracy, throughput, and clarity',
    );

    // 4b. Move figures/plot.png -> figures/cn_sections/plot.png via `git mv` and push v3 to the SAME proposal:
    //     Server MUST replace rev 2's proposed_assets/files_touched snapshot cleanly (no ghost figures/plot.png upsert or delete!)
    await fs.mkdir(path.join(cloneDir, 'figures', 'cn_sections'), { recursive: true });
    await execFileAsync('git', ['mv', 'figures/plot.png', 'figures/cn_sections/plot.png'], {
      cwd: cloneDir,
    });
    await execFileAsync(
      'git',
      ['commit', '-m', 'Move plot under figures/cn_sections/'],
      { cwd: cloneDir },
    );
    await execFileAsync(
      'git',
      ['push', links.signed_git_push_url, `HEAD:refs/for/proposal/${created.id}`],
      {
        cwd: cloneDir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      },
    );

    const detailV3 = await apiJson<{
      proposal: {
        id: string;
        revision_number: number;
        head_commit_oid: string;
        files_touched: string[];
        proposed_assets: Array<{ path: string; action: string; blob_sha256: string }>;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${created.id}`, { token: proposerToken });
    expect(detailV3.status).toBe(200);
    expect(detailV3.data.proposal.revision_number).toBe(3);
    expect(detailV3.data.proposal.proposed_assets).toHaveLength(1);
    expect(detailV3.data.proposal.proposed_assets[0].path).toBe('figures/cn_sections/plot.png');
    expect(detailV3.data.proposal.proposed_assets[0].action).toBe('upsert');
    expect(detailV3.data.proposal.files_touched).toContain('figures/cn_sections/plot.png');
    expect(detailV3.data.proposal.files_touched).not.toContain('figures/plot.png');
    const v3TreePaths = await harness.server.git.listTreePaths(
      pid,
      detailV3.data.proposal.head_commit_oid,
    );
    expect(v3TreePaths).toContain('figures/cn_sections/plot.png');
    expect(v3TreePaths).not.toContain('figures/plot.png');

    // 4c. Incremental MCP update_proposal with action:'delete' on an uncommitted proposed binary asset
    //     cleanly withdraws it from proposed_assets & files_touched (no ghost delete entry).
    const withdrawAssetCall = await mcpCall(harness.baseUrl, pid, proposerToken, 'tools/call', {
      name: 'update_proposal',
      arguments: {
        proposal_id: created.id,
        rationale_append: 'Drop uncommitted plot asset cleanly',
        assets: [
          {
            path: 'figures/cn_sections/plot.png',
            blob_sha256: detailV3.data.proposal.proposed_assets[0].blob_sha256,
            mime_type: 'image/png',
            action: 'delete',
          },
        ],
      },
    });
    expect(withdrawAssetCall.body.result?.isError).toBeFalsy();
    const detailV4 = await apiJson<{
      proposal: {
        revision_number: number;
        files_touched: string[];
        proposed_assets: Array<{ path: string; action: string }>;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${created.id}`, { token: proposerToken });
    expect(detailV4.status).toBe(200);
    expect(detailV4.data.proposal.revision_number).toBe(4);
    expect(detailV4.data.proposal.proposed_assets).toEqual([]);
    expect(detailV4.data.proposal.files_touched).not.toContain('figures/cn_sections/plot.png');
    expect(detailV4.data.proposal.files_touched).toContain('main.tex');

    // 5. Direct push to HEAD:refs/heads/main with signed_git_push_url MUST be rejected (403) and main untouched!
    let directMainFailed = false;
    try {
      await execFileAsync('git', ['push', links.signed_git_push_url, 'HEAD:refs/heads/main'], {
        cwd: cloneDir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
    } catch {
      directMainFailed = true;
    }
    expect(directMainFailed).toBe(true);
    expect(harness.server.crdt.getFileText(pid, mainFile.id)).toContain(
      'Our formulation balances accuracy and clarity.',
    );

    // 6. Push using read-only gitsig_ URL MUST be rejected (403)!
    let gitsigPushFailed = false;
    try {
      await execFileAsync('git', ['push', links.signed_git_url, 'HEAD:refs/for/proposal'], {
        cwd: cloneDir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
    } catch {
      gitsigPushFailed = true;
    }
    expect(gitsigPushFailed).toBe(true);
  });
});
