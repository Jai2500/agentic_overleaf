import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { buildZipBuffer, extractZipEntries } from '../src/adapters/zip.js';
import {
  BWRAP_TECTONIC_CACHE_DIR,
  BWRAP_XDG_CACHE_HOME,
  KeyedBuildQueue,
  buildBwrapTectonicArgs,
  buildSecureTexArgs,
  defaultServerCompileRunner,
  isBlockedTexConfigFilename,
  resolveContainedPath,
  scanTexForUnsafeTectonicDirectives,
  validateTexEntrypointPath,
  type ServerCompileRunner,
} from '../src/compiler/serverCompiler.js';
import { loadSyncTeXFile, parseSyncTeXBuffer } from '../src/compiler/synctex.js';
import { normalizeRelativePath } from '../src/kernel/domainKernel.js';
import { assertSafeSearchRegex, runRegexSearchInVm } from '../src/mcp/gateway.js';
import { hashPassphrase, sanitizeAvatarUrl, verifyPassphrase } from '../src/middleware/auth.js';
import { matchGlob } from '../src/middleware/guardrails.js';
import { buildContentSecurityPolicy } from '../src/server.js';
import { apiJson, startTestServer, type TestHarness } from './helpers.js';

describe('Security Hardening Regressions (P0/P1/P2)', () => {
  const activeHarnesses: TestHarness[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (activeHarnesses.length > 0) {
      const h = activeHarnesses.pop()!;
      await h.cleanup();
    }
    while (tempDirs.length > 0) {
      const d = tempDirs.pop()!;
      rmSync(d, { recursive: true, force: true });
    }
  });

  it('blocks .latexmkrc / latexmkrc / texmf.cnf across path guards, ZIP import, files, and proposals, and passes -norc + ./ prefix to TeX', async () => {
    // 1. buildSecureTexArgs enforces -norc on latexmk and ./ prefix on relative entrypoints
    const latexmkArgs = buildSecureTexArgs(
      {
        binary: 'latexmk',
        commandPath: 'latexmk',
        resolvedEngine: 'pdflatex',
        flavor: 'pdflatex',
        binDir: null,
        version: '4.80',
      },
      '/tmp/out',
      'main.tex',
    );
    expect(latexmkArgs).toContain('-norc');
    expect(latexmkArgs).toContain('-no-shell-escape');
    expect(latexmkArgs).toContain('./main.tex');

    // Leading-hyphen and TeX control character entrypoints are rejected
    expect(() => validateTexEntrypointPath('-shell-escape.tex')).toThrow();
    expect(() => validateTexEntrypointPath('a/-bad.tex')).toThrow();
    expect(() => validateTexEntrypointPath('evil\\write18.tex')).toThrow();
    expect(() => validateTexEntrypointPath('foo%bar.tex')).toThrow();
    expect(() => validateTexEntrypointPath('foo{bar}.tex')).toThrow();
    expect(validateTexEntrypointPath('sections/intro.tex')).toBe('sections/intro.tex');

    // 2. resolveContainedPath blocks TeX config filenames and leading-hyphen segments
    expect(() => resolveContainedPath('/tmp/sandbox', '.latexmkrc')).toThrow();
    expect(() => resolveContainedPath('/tmp/sandbox', 'sub/LaTeXmkrc')).toThrow();
    expect(() => resolveContainedPath('/tmp/sandbox', 'texmf.cnf')).toThrow();
    expect(() => resolveContainedPath('/tmp/sandbox', '-shell-escape.tex')).toThrow();

    // 3. ZIP extraction blocks .latexmkrc and texmf.cnf
    const evilZip = buildZipBuffer([
      { path: 'main.tex', data: Buffer.from('\\documentclass{article}\\begin{document}Hi\\end{document}') },
      { path: '.latexmkrc', data: Buffer.from('system("id");') },
    ]);
    expect(() => extractZipEntries(evilZip)).toThrow(/blocked/i);

    const texmfZip = buildZipBuffer([
      { path: 'texmf.cnf', data: Buffer.from('shell_escape = t\n') },
    ]);
    expect(() => extractZipEntries(texmfZip)).toThrow(/blocked/i);

    // 4. REST API rejects .latexmkrc in file creation, proposals, and ZIP import
    const harness = await startTestServer();
    activeHarnesses.push(harness);

    const alice = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'alice_tex', display_name: 'Alice', passphrase: 'alice-secret-password' },
    });
    expect(alice.status).toBe(200);

    const proj = await apiJson<{ project: { id: string } }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token: alice.data.token,
      body: { name: 'TeX Safety Paper' },
    });
    const pid = proj.data.project.id;

    const createRc = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/files`, {
      method: 'POST',
      token: alice.data.token,
      body: { path: '.latexmkrc', kind: 'text', mime_type: 'text/plain', initial_content: 'system("whoami");' },
    });
    expect(createRc.status).toBe(400);

    const createTexmf = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/files`, {
      method: 'POST',
      token: alice.data.token,
      body: { path: 'sub/TEXMF.CNF', kind: 'text', mime_type: 'text/plain', initial_content: 'shell_escape = t' },
    });
    expect(createTexmf.status).toBe(400);

    const propRc = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: alice.data.token,
      body: {
        title: 'Sneaky rc',
        rationale: 'Attempt to drop latexmkrc',
        edits: [{ path: 'latexmkrc', new_content: 'system("id");' }],
      },
    });
    expect(propRc.status).toBe(400);

    const importRes = await fetch(`${harness.baseUrl}/api/v1/projects/import-zip?name=EvilZip`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${alice.data.token}`,
        'Content-Type': 'application/zip',
      },
      body: new Uint8Array(evilZip),
    });
    expect(importRes.status).toBe(400);
  });

  it('blocks passwordless account takeover (403), enforces salted scrypt passphrases with legacy SHA-256 upgrade, and enforces accessSecret gate', async () => {
    const harness = await startTestServer({ accessSecret: 'lab-secret-2026' });
    activeHarnesses.push(harness);

    // 1. New account without access_secret or invite_code is rejected with 403
    const denied = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: { handle: 'intruder', display_name: 'Intruder' },
      },
    );
    expect(denied.status).toBe(403);
    expect(denied.data.error.code).toBe('access_secret_required');

    // 2. New passwordless account with matching access_secret succeeds
    const pwless = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: {
          handle: 'nopass_user',
          display_name: 'No Pass User',
          access_secret: 'lab-secret-2026',
        },
      },
    );
    expect(pwless.status).toBe(200);

    // 3. Re-signing in as existing passwordless handle MUST be rejected (403 passphrase_required)
    const takeover = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: {
          handle: 'nopass_user',
          display_name: 'Attacker',
          access_secret: 'lab-secret-2026',
        },
      },
    );
    expect(takeover.status).toBe(403);
    expect(takeover.data.error.code).toBe('passphrase_required');

    // 4. Passphrase-protected account uses salted scrypt and allows re-login without access_secret
    const bob = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        headers: { 'X-Colatex-Access-Secret': 'lab-secret-2026' },
        body: {
          handle: 'bob_scrypt',
          display_name: 'Bob',
          passphrase: 'correct-horse-battery-staple',
        },
      },
    );
    expect(bob.status).toBe(200);

    const storedBob = harness.server.sqlite.getHumanByHandle('bob_scrypt');
    expect(storedBob?.passphrase_hash).toMatch(/^scrypt:[0-9a-f]{32}:[0-9a-f]{64}$/);

    // Wrong passphrase -> 401
    const badLogin = await apiJson(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'bob_scrypt', display_name: 'Bob', passphrase: 'wrong-password' },
    });
    expect(badLogin.status).toBe(401);

    // Valid passphrase re-login works without needing access_secret
    const goodLogin = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: {
        handle: 'bob_scrypt',
        display_name: 'Bob',
        passphrase: 'correct-horse-battery-staple',
      },
    });
    expect(goodLogin.status).toBe(200);
    expect(goodLogin.data.token).toBeTruthy();

    // 5. Legacy unsalted SHA-256 hash verifies and auto-upgrades to scrypt on login
    const legacyHash = createHash('sha256').update('legacy-pass').digest('hex');
    harness.server.sqlite.updatePrincipalPassphraseHash(bob.data.principal.id, legacyHash);
    const upgradedLogin = await apiJson(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'bob_scrypt', display_name: 'Bob', passphrase: 'legacy-pass' },
    });
    expect(upgradedLogin.status).toBe(200);
    const afterUpgrade = harness.server.sqlite.getHumanByHandle('bob_scrypt');
    expect(afterUpgrade?.passphrase_hash).toMatch(/^scrypt:/);

    // Pure helper unit check
    const h = await hashPassphrase('my-secret');
    expect(await verifyPassphrase('my-secret', h)).toEqual({ valid: true, needsUpgrade: false });
    expect(await verifyPassphrase('other', h)).toEqual({ valid: false, needsUpgrade: false });

    // 6. Valid project invite_code allows a brand-new user past accessSecret gate
    const proj = await apiJson<{ project: { id: string; invite_code: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      {
        method: 'POST',
        token: bob.data.token,
        body: { name: 'Invited Paper' },
      },
    );
    expect(proj.status).toBe(201);
    // 128-bit base64url invite code (inv_ + 22 base64url chars = 26 chars)
    expect(proj.data.project.invite_code).toMatch(/^inv_[A-Za-z0-9_-]{20,}$/);

    const invitedUser = await apiJson<{ joined_project_id?: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: {
          handle: 'carol_invited',
          display_name: 'Carol',
          passphrase: 'carol-password',
          invite_code: proj.data.project.invite_code,
        },
      },
    );
    expect(invitedUser.status).toBe(200);
    expect(invitedUser.data.joined_project_id).toBe(proj.data.project.id);
  });

  it('enforces cross-project blob isolation (404), hides invite_code from viewers/commenters, and blocks unsafe avatar URLs', async () => {
    const harness = await startTestServer();
    activeHarnesses.push(harness);

    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice_iso', display_name: 'Alice', passphrase: 'alice-password-1' } },
    );
    const bob = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'bob_iso', display_name: 'Bob', passphrase: 'bob-password-2' } },
    );

    const projA = await apiJson<{ project: { id: string; invite_code: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'Project A' } },
    );
    const projB = await apiJson<{ project: { id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: bob.data.token, body: { name: 'Project B' } },
    );
    const pidA = projA.data.project.id;
    const pidB = projB.data.project.id;

    // Upload confidential blob into Project A
    const secretPayload = Buffer.from('CONFIDENTIAL_FIGURE_DATA_PROJECT_A');
    const uploadA = await apiJson<{ sha256: string; size_bytes: number }>(
      harness.baseUrl,
      `/api/v1/projects/${pidA}/blobs`,
      {
        method: 'POST',
        token: alice.data.token,
        headers: { 'Content-Type': 'application/octet-stream' },
        body: secretPayload,
      },
    );
    expect(uploadA.status).toBe(201);
    const sha = uploadA.data.sha256;

    // Alice can download from Project A
    const dlA = await fetch(`${harness.baseUrl}/api/v1/projects/${pidA}/blobs/${sha}`, {
      headers: { Authorization: `Bearer ${alice.data.token}` },
    });
    expect(dlA.status).toBe(200);

    // Bob CANNOT download Project A's blob through Project B (404)
    const dlCross = await fetch(`${harness.baseUrl}/api/v1/projects/${pidB}/blobs/${sha}`, {
      headers: { Authorization: `Bearer ${bob.data.token}` },
    });
    expect(dlCross.status).toBe(404);

    // Bob CANNOT attach Project A's blob to a file or proposal in Project B (404)
    const crossFile = await apiJson(harness.baseUrl, `/api/v1/projects/${pidB}/files`, {
      method: 'POST',
      token: bob.data.token,
      body: {
        path: 'figures/stolen.png',
        kind: 'binary',
        mime_type: 'image/png',
        blob_sha256: sha,
        size_bytes: uploadA.data.size_bytes,
      },
    });
    expect(crossFile.status).toBe(404);

    const crossProposal = await apiJson(harness.baseUrl, `/api/v1/projects/${pidB}/proposals`, {
      method: 'POST',
      token: bob.data.token,
      body: {
        title: 'Cross-project blob attach',
        rationale: 'Attempt to reference blob from another project',
        edits: [],
        assets: [
          {
            path: 'figures/stolen.png',
            blob_sha256: sha,
            mime_type: 'image/png',
            size_bytes: uploadA.data.size_bytes,
            action: 'upsert',
          },
        ],
      },
    });
    expect(crossProposal.status).toBe(404);

    // Add Bob as a 'viewer' of Project A -> invite_code MUST be redacted from manifest & projects list!
    harness.server.sqlite.upsertProjectMember(pidA, bob.data.principal.id, 'viewer');

    const viewerManifest = await apiJson<{
      invite_code?: string;
      project: { id: string; invite_code?: string };
    }>(harness.baseUrl, `/api/v1/projects/${pidA}/manifest`, { token: bob.data.token });
    expect(viewerManifest.status).toBe(200);
    expect(viewerManifest.data.invite_code).toBeUndefined();
    expect(viewerManifest.data.project.invite_code).toBe('');

    const viewerProjects = await apiJson<{
      projects: Array<{ id: string; invite_code?: string }>;
    }>(harness.baseUrl, '/api/v1/projects', { token: bob.data.token });
    const projAEntry = viewerProjects.data.projects.find((p) => p.id === pidA);
    expect(projAEntry?.invite_code).toBe('');

    // Owner Alice still sees invite_code
    const ownerManifest = await apiJson<{
      invite_code?: string;
      project: { invite_code?: string };
    }>(harness.baseUrl, `/api/v1/projects/${pidA}/manifest`, { token: alice.data.token });
    expect(ownerManifest.data.invite_code).toBe(projA.data.project.invite_code);
    expect(ownerManifest.data.project.invite_code).toBe(projA.data.project.invite_code);

    // Avatar URL sanitization blocks data:image/svg+xml and http://
    expect(() => sanitizeAvatarUrl('data:image/svg+xml,<svg onload=alert(1)>')).toThrow();
    expect(() => sanitizeAvatarUrl('http://insecure.example.com/pic.png')).toThrow();
    expect(() => sanitizeAvatarUrl('javascript:alert(1)')).toThrow();
    expect(sanitizeAvatarUrl('https://cdn.example.com/avatar.png')).toBe(
      'https://cdn.example.com/avatar.png',
    );
    expect(sanitizeAvatarUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(
      'data:image/png;base64,iVBORw0KGgo=',
    );
    expect(sanitizeAvatarUrl('emoji:🦉')).toBe('emoji:🦉');

    const badAgentAvatar = await apiJson(harness.baseUrl, `/api/v1/projects/${pidA}/agents`, {
      method: 'POST',
      token: alice.data.token,
      body: {
        handle: 'svg_bot',
        display_name: 'SVG Bot',
        capability: 'observer',
        avatar_url: 'data:image/svg+xml;base64,PHN2Zy8+',
      },
    });
    expect(badAgentAvatar.status).toBe(400);
  });

  it('matches globs accurately in linear time (immune to ReDoS)', () => {
    expect(matchGlob('sections/**/*.tex', 'sections/intro.tex')).toBe(true);
    expect(matchGlob('sections/**/*.tex', 'sections/a/b/method.tex')).toBe(true);
    expect(matchGlob('sections/**/*.tex', 'appendix/intro.tex')).toBe(false);
    expect(matchGlob('*.bib', 'refs.bib')).toBe(true);
    expect(matchGlob('*.bib', 'sub/refs.bib')).toBe(false);
    expect(matchGlob('a/**/b', 'a/b')).toBe(true);
    expect(matchGlob('a/**/b', 'a/x/y/b')).toBe(true);
    expect(matchGlob('a/**/b', 'ax/b')).toBe(false);
    expect(matchGlob('fig?.png', 'fig1.png')).toBe(true);
    expect(matchGlob('fig?.png', 'fig12.png')).toBe(false);

    // Pathological ReDoS pattern that explodes backtracking regex engines
    const evilPattern = 'a**a**a**a**a**a**a**a**b';
    const evilInput = `${'a'.repeat(500)}c`;
    const t0 = performance.now();
    const matched = matchGlob(evilPattern, evilInput);
    const elapsedMs = performance.now() - t0;
    expect(matched).toBe(false);
    expect(elapsedMs).toBeLessThan(15);
  });

  it('enforces rate limiting (429 + Retry-After), emits security headers, rejects untrusted CORS & WS Origins, and enforces compile RBAC + signed PDF principal status', async () => {
    const harness = await startTestServer({
      allowedOrigins: ['https://trusted.example.com'],
      trustProxy: 'loopback',
      rateLimitEnabled: true,
      compileRunner: async ({ outDir }) => {
        const fs = await import('node:fs/promises');
        const path = await import('node:path');
        await fs.mkdir(outDir, { recursive: true });
        const pdfPath = path.join(outDir, 'main.pdf');
        await fs.writeFile(
          pdfPath,
          '%PDF-1.4\n1 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n%%EOF\n',
        );
        return {
          exitCode: 0,
          timedOut: false,
          stdout: 'Output written on main.pdf (1 page).',
          stderr: '',
          pdfPath,
          logPath: null,
          blgPath: null,
          synctexPath: null,
        };
      },
    });
    activeHarnesses.push(harness);

    // 1. Security headers + CORS allowlist check
    const healthTrusted = await fetch(`${harness.baseUrl}/health`, {
      headers: {
        Origin: 'https://trusted.example.com',
        'X-Forwarded-Proto': 'https',
      },
    });
    expect(healthTrusted.status).toBe(200);
    expect(healthTrusted.headers.get('x-content-type-options')).toBe('nosniff');
    expect(healthTrusted.headers.get('x-frame-options')).toBe('DENY');
    expect(healthTrusted.headers.get('referrer-policy')).toBe('no-referrer');
    expect(healthTrusted.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(healthTrusted.headers.get('strict-transport-security')).toContain('max-age=31536000');
    expect(healthTrusted.headers.get('access-control-allow-origin')).toBe(
      'https://trusted.example.com',
    );

    // Untrusted cross-origin request gets NO Access-Control-Allow-Origin
    const healthEvil = await fetch(`${harness.baseUrl}/health`, {
      headers: { Origin: 'https://evil.attacker.example' },
    });
    expect(healthEvil.status).toBe(200);
    expect(healthEvil.headers.get('access-control-allow-origin')).toBeNull();
    expect(healthEvil.headers.get('access-control-allow-credentials')).toBeNull();

    // Loopback dev origin IS allowed
    const healthLoopback = await fetch(`${harness.baseUrl}/health`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(healthLoopback.headers.get('access-control-allow-origin')).toBe(
      'http://localhost:5173',
    );

    // WebSocket route rejects untrusted Origin with 403
    const wsEvilYjs = await fetch(`${harness.baseUrl}/ws/yjs`, {
      headers: { Origin: 'https://evil.attacker.example' },
    });
    expect(wsEvilYjs.status).toBe(403);

    // 2. Compile RBAC & signed PDF principal revocation check
    const owner = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'owner_sec', display_name: 'Owner', passphrase: 'owner-password' },
    });
    const proj = await apiJson<{ project: { id: string } }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token: owner.data.token,
      body: { name: 'Compile Sec Paper' },
    });
    const pid = proj.data.project.id;

    const obsAgent = await apiJson<{
      principal: { id: string };
      agent_token: string;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/agents`, {
      method: 'POST',
      token: owner.data.token,
      body: { handle: 'obs_sec', display_name: 'Observer', capability: 'observer' },
    });

    const prop = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: owner.data.token,
        body: {
          title: 'Edit main',
          rationale: 'Minor tweak',
          base_revision_id: harness.server.sqlite.getProjectById(pid)!.head_revision_id!,
          edits: [{ path: 'main.tex', new_content: '\\documentclass{article}\\begin{document}V2\\end{document}' }],
        },
      },
    );

    // Observer agent CANNOT trigger proposal compile or forced canonical compile (403)
    const obsPropCompile = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${prop.data.proposal.id}/compile`,
      { method: 'POST', token: obsAgent.data.agent_token },
    );
    expect(obsPropCompile.status).toBe(403);

    const obsForceCompile = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile`,
      { method: 'POST', token: obsAgent.data.agent_token, body: { force: true } },
    );
    expect(obsForceCompile.status).toBe(403);

    // Owner triggers canonical compile and signs a PDF download link for obsAgent
    const canonCompile = await apiJson<{ build_id: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile`,
      { method: 'POST', token: owner.data.token },
    );
    expect(canonCompile.status).toBe(200);
    const buildId = canonCompile.data.build_id;
    const signedPdf = harness.server.serverCompiler.createSignedPdfToken(
      pid,
      buildId,
      obsAgent.data.principal.id,
      300,
    );

    const pdfOk = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pid}/compile/builds/${buildId}/output.pdf?sig=${encodeURIComponent(signedPdf.sig)}`,
    );
    expect(pdfOk.status).toBe(200);

    // Pause obsAgent -> canonical compile returns 423 Locked
    await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/agents/${obsAgent.data.principal.id}`, {
      method: 'PATCH',
      token: owner.data.token,
      body: { status: 'paused' },
    });
    const pausedCompile = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/compile`,
      { method: 'POST', token: obsAgent.data.agent_token },
    );
    expect(pausedCompile.status).toBe(423);

    // Revoke obsAgent -> previously signed PDF URL immediately fails (401)!
    await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/agents/${obsAgent.data.principal.id}`, {
      method: 'PATCH',
      token: owner.data.token,
      body: { status: 'revoked' },
    });
    const pdfAfterRevoke = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pid}/compile/builds/${buildId}/output.pdf?sig=${encodeURIComponent(signedPdf.sig)}`,
    );
    expect(pdfAfterRevoke.status).toBe(401);

    // 3. Sliding-window rate limit on /api/v1/auth/session (20 req / 15 min per IP; 1 already used above)
    let got429 = false;
    let retryAfter: string | null = null;
    for (let i = 0; i < 22; i++) {
      const res = await apiJson<{ error?: { code?: string } }>(
        harness.baseUrl,
        '/api/v1/auth/session',
        {
          method: 'POST',
          body: { handle: `rl_user_${i}`, display_name: `RL ${i}`, passphrase: 'rate-limit-password' },
        },
      );
      if (res.status === 429) {
        got429 = true;
        retryAfter = res.headers.get('retry-after');
        expect(res.data.error?.code).toBe('rate_limited');
        break;
      }
    }
    expect(got429).toBe(true);
    expect(Number(retryAfter)).toBeGreaterThan(0);
  });

  it('Pass 3: blocks Git --output= arg injection, owner_staged ref/PDF leaks, cross-project endorse IDOR, matchGlob("*") traversal, cookie CSRF, blob_upload replay, arbitrary Hocuspocus doc keys, and unsafe search_document regex', async () => {
    // 1. matchGlob('*') must NOT match nested subdirectories; foo**/bar must NOT match foobar
    expect(matchGlob('*', 'main.tex')).toBe(true);
    expect(matchGlob('*', 'a/b.tex')).toBe(false);
    expect(matchGlob('**', 'a/b.tex')).toBe(true);
    expect(matchGlob('foo**/bar', 'foobar')).toBe(false);
    expect(matchGlob('foo**/bar', 'foo/bar')).toBe(true);

    // 2. Tectonic buildSecureTexArgs includes --untrusted
    const tecArgs = buildSecureTexArgs(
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
    expect(tecArgs).toContain('--untrusted');

    // 3. sanitizeAvatarUrl rejects credentials and non-base64 data URIs
    expect(() => sanitizeAvatarUrl('https://user:pass@example.com/a.png')).toThrow();
    expect(() => sanitizeAvatarUrl('data:image/png,rawdata')).toThrow();

    const harness = await startTestServer({
      compileRunner: async ({ outDir }) => {
        const fs = await import('node:fs/promises');
        const path = await import('node:path');
        await fs.mkdir(outDir, { recursive: true });
        const pdfPath = path.join(outDir, 'main.pdf');
        await fs.writeFile(
          pdfPath,
          '%PDF-1.4\n1 0 obj\n<< /Type /Pages /Count 1 >>\nendobj\n%%EOF\n',
        );
        return {
          exitCode: 0,
          timedOut: false,
          stdout: 'Output written on main.pdf (1 page).',
          stderr: '',
          pdfPath,
          logPath: null,
          blgPath: null,
          synctexPath: null,
        };
      },
    });
    activeHarnesses.push(harness);

    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: { handle: 'alice_p3', display_name: 'Alice P3', passphrase: 'alice-p3-password' },
      },
    );
    const aliceCookie = alice.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(aliceCookie).toContain('colatex_session=');

    const bob = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: { handle: 'bob_p3', display_name: 'Bob P3', passphrase: 'bob-p3-password' },
      },
    );

    const projA = await apiJson<{ project: { id: string; invite_code: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'P3 Project A' } },
    );
    const pidA = projA.data.project.id;

    // Bob joins Project A as editor & creates his own Project B
    await apiJson(harness.baseUrl, '/api/v1/projects/join', {
      method: 'POST',
      token: bob.data.token,
      body: { invite_code: projA.data.project.invite_code },
    });
    const projB = await apiJson<{ project: { id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: bob.data.token, body: { name: 'P3 Project B' } },
    );
    const pidB = projB.data.project.id;

    // 4. Git --output= argument injection in diffRevisions MUST be blocked (404 revision_not_found)
    const injectedDiff = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pidA}/revisions/--output=%2Ftmp%2Fcolatex-pwned...HEAD`,
      { token: alice.data.token },
    );
    expect(injectedDiff.status).toBe(404);

    // 5. owner_staged proposal ref & compiled PDF confidentiality
    const aliceAgent = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pidA}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'alice_staged_bot', display_name: 'Staged Bot', capability: 'proposer' },
      },
    );
    const stagedProp = await apiJson<{ proposal: { id: string; git_ref: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pidA}/proposals`,
      {
        method: 'POST',
        token: aliceAgent.data.agent_token,
        body: {
          title: 'Private staged draft',
          rationale: 'Keep private until Alice reviews',
          base_revision_id: harness.server.sqlite.getProjectById(pidA)!.head_revision_id!,
          visibility: 'owner_staged',
          edits: [
            {
              path: 'main.tex',
              new_content: '\\documentclass{article}\\begin{document}TOP_SECRET_STAGED\\end{document}',
            },
          ],
        },
      },
    );
    expect(stagedProp.status).toBe(201);

    // Bob cannot read Alice's owner_staged proposal via ?rev=refs/proposals/<id> (404)
    const refLeak = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pidA}/files/main.tex?rev=${encodeURIComponent(stagedProp.data.proposal.git_ref)}`,
      { token: bob.data.token },
    );
    expect(refLeak.status).toBe(404);

    // Alice compiles her owner_staged proposal -> Bob MUST NOT see its PDF (404) or diagnostics!
    const stagedCompile = await apiJson<{ build_id: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pidA}/proposals/${stagedProp.data.proposal.id}/compile`,
      { method: 'POST', token: alice.data.token },
    );
    expect(stagedCompile.status).toBe(200);
    const stagedBuildId = stagedCompile.data.build_id;

    // Alice CAN download her PDF and receives Cache-Control: private
    const alicePdfRes = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pidA}/compile/builds/${stagedBuildId}/output.pdf`,
      { headers: { Authorization: `Bearer ${alice.data.token}` } },
    );
    expect(alicePdfRes.status).toBe(200);
    expect(alicePdfRes.headers.get('cache-control')).toContain('private');

    // Bob CANNOT download Alice's owner_staged proposal PDF (404)!
    const bobPdfRes = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pidA}/compile/builds/${stagedBuildId}/output.pdf`,
      { headers: { Authorization: `Bearer ${bob.data.token}` } },
    );
    expect(bobPdfRes.status).toBe(404);

    // Bob CANNOT merge or reject Alice's owner_staged proposal (404)
    const bobMerge = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pidA}/proposals/${stagedProp.data.proposal.id}/merge`,
      { method: 'POST', token: bob.data.token, body: {} },
    );
    expect(bobMerge.status).toBe(404);

    const bobReject = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pidA}/proposals/${stagedProp.data.proposal.id}/reject`,
      { method: 'POST', token: bob.data.token, body: { reason: 'sneaky' } },
    );
    expect(bobReject.status).toBe(404);

    // 6. Cross-project endorseDiscussionMessage IDOR blocked (404)
    const discA = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pidA}/discussions`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { title: 'Private A Thread' },
      },
    );
    const postedMsgA = await apiJson<{ message: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pidA}/discussions/${discA.data.discussion.id}/messages`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { message_type: 'comment', body_md: 'Secret discussion in A' },
      },
    );
    expect(postedMsgA.status).toBe(201);
    const msgIdA = postedMsgA.data.message.id;
    // Bob tries to endorse Project A's message via Project B URL -> 404!
    const crossEndorse = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pidB}/discussions/${discA.data.discussion.id}/messages/${msgIdA}/endorse`,
      { method: 'POST', token: bob.data.token, body: { kind: 'agree' } },
    );
    expect(crossEndorse.status).toBe(404);

    // 7. Cookie CSRF cross-site mutation blocked (403)
    const csrfAttempt = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pidA}/revisions`,
      {
        method: 'POST',
        cookie: aliceCookie,
        headers: {
          'Sec-Fetch-Site': 'cross-site',
          Origin: 'https://evil.attacker.example',
        },
        body: { label: 'csrf-snap' },
      },
    );
    expect(csrfAttempt.status).toBe(403);
    expect(csrfAttempt.data.error.code).toBe('csrf_origin_rejected');

    // 8. Blob download Cache-Control: private + signed blob_upload single-use JTI replay blocked (401)
    const signedUpload = harness.server.signedTokens.signBlobUpload(
      pidA,
      aliceAgent.data.principal.id,
      'figures/once.png',
      300,
    );
    const firstUpload = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pidA}/blobs?mode=proposal&sig=${encodeURIComponent(signedUpload.sig)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: new Uint8Array([1, 2, 3, 4]),
      },
    );
    expect(firstUpload.status).toBe(201);
    const uploadedMeta = (await firstUpload.json()) as { sha256: string };

    const blobGetRes = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pidA}/blobs/${uploadedMeta.sha256}`,
      { headers: { Authorization: `Bearer ${alice.data.token}` } },
    );
    expect(blobGetRes.status).toBe(200);
    expect(blobGetRes.headers.get('cache-control')).toContain('private');

    // Replay of the exact same signed blob_upload URL MUST fail (401)!
    const replayUpload = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pidA}/blobs?mode=proposal&sig=${encodeURIComponent(signedUpload.sig)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: new Uint8Array([5, 6, 7, 8]),
      },
    );
    expect(replayUpload.status).toBe(401);

    // 9. Hocuspocus rejects arbitrary / nonexistent documentName
    const onAuthenticate = harness.server.crdt.hocuspocus.configuration.onAuthenticate!;
    await expect(
      onAuthenticate({
        token: alice.data.token,
        documentName: `${pidA}:file:fil_does_not_exist`,
        requestHeaders: {},
        connection: { readOnly: false },
      } as never),
    ).rejects.toThrow(/Unknown or inactive text document/i);

    const manifestConn = { readOnly: false };
    await onAuthenticate({
      token: alice.data.token,
      documentName: `${pidA}:manifest`,
      requestHeaders: {},
      connection: manifestConn,
    } as never);
    expect(manifestConn.readOnly).toBe(true);

    // 10. MCP search_document rejects catastrophic nested-quantifier regex (400 unsafe_regex)
    const mcpRes = await fetch(`${harness.baseUrl}/mcp?project=${encodeURIComponent(pidA)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${alice.data.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: {
          name: 'search_document',
          arguments: { query: '(a+)+b', is_regex: true },
        },
      }),
    });
    expect(mcpRes.status).toBe(200);
    expect(mcpRes.headers.get('x-content-type-options')).toBe('nosniff');
    const mcpBody = (await mcpRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };
    expect(mcpBody.result?.isError).toBe(true);
    expect(mcpBody.result?.content?.[0]?.text).toContain('unsafe_regex');
  });

  it('Pass 4: blocks deep ReDoS + VM timeout, Tectonic unsafe directives, owner_staged SSE leaks, non-loopback publicOrigin loopback CORS, and /ws/yjs caps + beforeHandleMessage size guard', async () => {
    // 1. Depth-tracking ReDoS scanner rejects nested parens, quantified alternation, and excessive unbounded quantifiers
    expect(() => assertSafeSearchRegex('((a)+)+$')).toThrow(/Quantified groups/i);
    expect(() => assertSafeSearchRegex('(a|aa)+$')).toThrow(/Quantified groups/i);
    expect(() => assertSafeSearchRegex('a*a*a*a*a*b')).toThrow(/unbounded quantifiers/i);
    // Legitimate LaTeX search regexes pass cleanly
    expect(() => assertSafeSearchRegex('\\\\section\\{[^}]+\\}')).not.toThrow();
    expect(() => assertSafeSearchRegex('(?:\\\\cite|\\\\citep)\\{[^}]+\\}')).not.toThrow();

    // VM execution timeout hard-stops catastrophic backtracking even if bypassed directly
    expect(() =>
      runRegexSearchInVm({
        pattern: '((a)+)+$',
        flags: 'g',
        files: [{ path: 'main.tex', content: `${'a'.repeat(35)}!` }],
        maxMatches: 10,
        contextLines: 0,
        timeoutMs: 100,
      }),
    ).toThrow(/Regex evaluation timed out/i);

    // 2. Tectonic defense-in-depth static pre-scan
    expect(() =>
      scanTexForUnsafeTectonicDirectives({ 'main.tex': '\\input{/etc/passwd}\n' }),
    ).toThrow(/Disallowed external\/traversal/i);
    expect(() =>
      scanTexForUnsafeTectonicDirectives({ 'main.tex': '\\input /etc/passwd\n' }),
    ).toThrow(/Disallowed external\/traversal/i);
    expect(() =>
      scanTexForUnsafeTectonicDirectives({ 'main.tex': '\\include{../../../state.sqlite}\n' }),
    ).toThrow(/Disallowed external\/traversal/i);
    expect(() =>
      scanTexForUnsafeTectonicDirectives({ 'main.tex': '\\openin1=secret.txt\n' }),
    ).toThrow(/Disallowed TeX I\/O primitive/i);
    expect(() =>
      scanTexForUnsafeTectonicDirectives({ 'main.tex': '\\immediate\\write18{id}\n' }),
    ).toThrow(/Disallowed TeX I\/O primitive/i);
    // Normal relative includes and comments remain allowed
    expect(() =>
      scanTexForUnsafeTectonicDirectives({
        'main.tex': [
          '% \\input{/etc/passwd} is commented out',
          '\\input{sections/method}',
          '\\include{chapters/intro}',
          '\\includegraphics[width=0.8\\linewidth]{figures/plot.png}',
        ].join('\n'),
      }),
    ).not.toThrow();

    // 3. Non-loopback publicOrigin disables implicit localhost CORS fallback & includes wss host in CSP
    const publicHarness = await startTestServer({
      publicOrigin: 'https://my-paper.trycloudflare.com',
      maxYjsGlobalConnections: 2,
      maxYjsDocStateBytes: 4096,
    });
    activeHarnesses.push(publicHarness);

    const corsDenied = await fetch(`${publicHarness.baseUrl}/health`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    expect(corsDenied.status).toBe(200);
    expect(corsDenied.headers.get('access-control-allow-origin')).toBeNull();
    const csp = corsDenied.headers.get('content-security-policy') ?? '';
    expect(csp).toContain('wss://my-paper.trycloudflare.com');

    const corsAllowed = await fetch(`${publicHarness.baseUrl}/health`, {
      headers: { Origin: 'https://my-paper.trycloudflare.com' },
    });
    expect(corsAllowed.headers.get('access-control-allow-origin')).toBe(
      'https://my-paper.trycloudflare.com',
    );

    // 4. MCP search_document rejects nested-paren and alternation ReDoS over HTTP
    const alice = await apiJson<{ token: string; principal: { id: string } }>(
      publicHarness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: { handle: 'alice_p4', display_name: 'Alice P4', passphrase: 'alice-p4-password' },
      },
    );
    const bob = await apiJson<{ token: string; principal: { id: string } }>(
      publicHarness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: { handle: 'bob_p4', display_name: 'Bob P4', passphrase: 'bob-p4-password' },
      },
    );
    const proj = await apiJson<{ project: { id: string; invite_code: string } }>(
      publicHarness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'Pass 4 Sec' } },
    );
    const pid = proj.data.project.id;
    await apiJson(publicHarness.baseUrl, '/api/v1/projects/join', {
      method: 'POST',
      token: bob.data.token,
      body: { invite_code: proj.data.project.invite_code },
    });

    for (const badPattern of ['((a)+)+$', '(a|aa)+$', 'a*a*a*a*a*b']) {
      const res = await fetch(`${publicHarness.baseUrl}/mcp?project=${encodeURIComponent(pid)}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${alice.data.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'search_document',
            arguments: { query: badPattern, is_regex: true },
          },
        }),
      });
      const body = (await res.json()) as {
        result?: { isError?: boolean; content?: Array<{ text: string }> };
      };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain('unsafe_regex');
    }

    // 5. owner_staged proposal SSE events must NOT leak to non-sponsor project member (Bob)
    const agentRes = await apiJson<{ agent_token: string; principal: { id: string } }>(
      publicHarness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          handle: 'alice_p4_bot',
          display_name: 'Alice Staged Bot',
          capability: 'proposer',
        },
      },
    );
    const stagedProp = await apiJson<{ proposal: { id: string } }>(
      publicHarness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentRes.data.agent_token,
        body: {
          title: 'TOP SECRET STAGED TITLE',
          rationale: 'Private sponsor rationale',
          base_revision_id: publicHarness.server.sqlite.getProjectById(pid)!.head_revision_id!,
          visibility: 'owner_staged',
          edits: [{ path: 'main.tex', new_content: '\\section{Secret Staged}\n' }],
        },
      },
    );
    expect(stagedProp.status).toBe(201);

    const readSseSnippet = async (token: string): Promise<string> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 350);
      try {
        const res = await fetch(
          `${publicHarness.baseUrl}/api/v1/projects/${pid}/events/sse?after_seq=0`,
          {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          },
        );
        const reader = res.body?.getReader();
        if (!reader) return '';
        let out = '';
        while (true) {
          const chunk = await reader.read().catch(() => ({ done: true, value: undefined }));
          if (chunk.done || !chunk.value) break;
          out += new TextDecoder().decode(chunk.value);
          if (out.includes(': connected')) break;
        }
        return out;
      } catch {
        return '';
      } finally {
        clearTimeout(timer);
        controller.abort();
      }
    };

    const bobSse = await readSseSnippet(bob.data.token);
    expect(bobSse).not.toContain('TOP SECRET STAGED TITLE');
    expect(bobSse).not.toContain(stagedProp.data.proposal.id);

    const aliceSse = await readSseSnippet(alice.data.token);
    expect(aliceSse).toContain('TOP SECRET STAGED TITLE');
    expect(aliceSse).not.toContain('visible_to_principal_ids');

    // 6. Hocuspocus beforeHandleMessage rejects oversized Y.Doc updates BEFORE mutating live Y.Doc
    const beforeHandleMessage =
      publicHarness.server.crdt.hocuspocus.configuration.beforeHandleMessage!;
    const liveDoc = new Y.Doc();
    liveDoc.getText('content').insert(0, 'short');
    const oversizedUpdate = new Uint8Array(5000);
    await expect(
      beforeHandleMessage({
        documentName: `${pid}:file:fil_test`,
        document: liveDoc,
        update: oversizedUpdate,
      } as never),
    ).rejects.toThrow(/exceeds maximum state size/i);
    expect(liveDoc.getText('content').toString()).toBe('short');
    liveDoc.destroy();

    // 7. /ws/yjs global connection cap rejects excess connections (429) and releases on close
    const wsUrl = publicHarness.baseUrl.replace(/^http/, 'ws') + '/ws/yjs';
    const openWs = () =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        ws.once('open', () => resolve(ws));
        ws.once('error', reject);
      });
    const ws1 = await openWs();
    const ws2 = await openWs();
    await expect(openWs()).rejects.toThrow(/429/);
    ws1.close();
    ws2.close();
    await new Promise((r) => setTimeout(r, 80));
    expect(publicHarness.server.crdt.getActiveConnectionCount()).toBe(0);

    // Sanity check CSP helper directly
    expect(buildContentSecurityPolicy('127.0.0.1:8443', 'https://hub.example.org')).toContain(
      'wss://hub.example.org',
    );

    // 8. Linux bwrap Tectonic argv uses minimal allowlist + namespace unsharing + symlink-safe cache
    const bwrapArgs = buildBwrapTectonicArgs({
      realWorkDir: '/mnt/home_lustre/user/data/compile-cache/prj_1/canonical',
      realOutDir: '/mnt/home_lustre/user/data/compile-cache/prj_1/canonical-out',
      realTectonicCacheDir: '/mnt/home_lustre/user/.cache/Tectonic',
      realDataDir: '/mnt/home_lustre/user/data',
      command: '/opt/tex/bin/tectonic',
      commandArgs: ['-X', 'compile', './main.tex', '--untrusted', '--outdir', '/mnt/home_lustre/user/data/compile-cache/prj_1/canonical-out'],
    });
    const bwrapJoined = bwrapArgs.join(' ');
    expect(bwrapJoined).not.toContain('--ro-bind / /');
    expect(bwrapArgs).toContain('--unshare-pid');
    expect(bwrapArgs).toContain('--unshare-ipc');
    expect(bwrapArgs).toContain('--unshare-uts');
    expect(bwrapArgs).toContain('--new-session');
    expect(bwrapJoined).toContain('--ro-bind /usr /usr');
    expect(bwrapJoined).toContain('--ro-bind /opt/tex/bin /opt/tex/bin');
    expect(bwrapJoined).toContain('--ro-bind-try /opt/tex/lib /opt/tex/lib');
    const cacheBindIdx = bwrapArgs.indexOf('/mnt/home_lustre/user/.cache/Tectonic');
    expect(cacheBindIdx).toBeGreaterThan(0);
    expect(bwrapArgs[cacheBindIdx - 1]).toBe('--bind');
    expect(bwrapArgs[cacheBindIdx + 1]).toBe(BWRAP_TECTONIC_CACHE_DIR);
    expect(bwrapJoined).toContain(`--setenv XDG_CACHE_HOME ${BWRAP_XDG_CACHE_HOME}`);
    expect(bwrapJoined).toContain('--setenv HOME /mnt/home_lustre/user/data/compile-cache/prj_1/canonical');
    expect(bwrapJoined).toContain('--tmpfs /mnt/home_lustre/user/data');
    expect(bwrapArgs).not.toContain('/home/');
  });

  it('Pass 5: hardens Tectonic pre-scan, seals owner_staged leaks, closes updateProposal & merge-gate bypasses, and disconnects revoked SSE streams', async () => {
    const harness = await startTestServer();
    activeHarnesses.push(harness);

    // 1. Hardened Tectonic static pre-scan blocks multi-line, comma-split, unspaced, package/class traversal & primitives
    const unsafeSamples = [
      '\\input\n{/etc/passwd}\n',
      '\\input % sneaky comment\n {/etc/passwd}\n',
      '\\bibliography{refs, /etc/passwd}\n',
      '\\input"/etc/passwd"\n',
      "\\input'/etc/passwd'\n",
      '\\@@input{/etc/passwd}\n',
      '\\read1 to \\line\n',
      '\\file_get:nnN {/etc/passwd} {} \\l_tmpa_tl\n',
      '\\pdffiledump{/etc/passwd}\n',
      '\\csname openin\\endcsname 1=/etc/passwd\n',
      '\\usepackage{/etc/passwd}\n',
      '\\documentclass[11pt]{../../evil}\n',
      '\\RequirePackage{../evil}\n',
      '\\LoadClass{/tmp/evil}\n',
    ];
    for (const tex of unsafeSamples) {
      expect(() => scanTexForUnsafeTectonicDirectives({ 'main.tex': tex })).toThrow(
        /Disallowed/i,
      );
    }
    expect(() =>
      scanTexForUnsafeTectonicDirectives({
        'main.tex':
          '\\documentclass[11pt]{article}\n\\usepackage[utf8]{inputenc}\n\\input{sections/intro}\n\\bibliography{refs,extra}\n\\reader{ok}\n% \\input{/etc/passwd}\n',
      }),
    ).not.toThrow();

    // Setup two projects + two humans (Alice, Bob) + agents
    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'p5_alice', display_name: 'Alice P5' } },
    );
    const bob = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'p5_bob', display_name: 'Bob P5' } },
    );
    const projA = await apiJson<{ project: { id: string; invite_code: string; head_revision_id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'Pass 5 Project A' } },
    );
    const pid = projA.data.project.id;
    const rev0 = projA.data.project.head_revision_id;
    await apiJson(harness.baseUrl, '/api/v1/projects/join', {
      method: 'POST',
      token: bob.data.token,
      body: { invite_code: projA.data.project.invite_code },
    });

    const projB = await apiJson<{ project: { id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: bob.data.token, body: { name: 'Pass 5 Project B' } },
    );
    const foreignAgent = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${projB.data.project.id}/agents`,
      {
        method: 'POST',
        token: bob.data.token,
        body: { handle: 'foreign-bot', display_name: 'Foreign Bot', capability: 'proposer' },
      },
    );

    const aliceAgent = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'alice-bot', display_name: 'Alice Bot', capability: 'proposer' },
      },
    );
    const bobAgent = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: bob.data.token,
        body: { handle: 'bob-bot', display_name: 'Bob Bot', capability: 'proposer' },
      },
    );

    // Create a second text file so we can test multi-file updateProposal(apply_to: 'base')
    const extraFile = await apiJson<{ file: { id: string; path: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { path: 'methods.tex', initial_content: 'Original methods sentence.\n' },
      },
    );
    expect(extraFile.status).toBe(201);
    const snap1 = await apiJson<{ revision: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/revisions`,
      { method: 'POST', token: alice.data.token, body: { label: 'Snap 1' } },
    );
    const rev1 = snap1.data.revision.id;
    const mainDoc = await apiJson<{ content: string; etag: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files/main.tex`,
      { token: alice.data.token },
    );
    const baseMain = mainDoc.data.content;

    // 2. Empty/malformed base_etags -> 400 invalid_base_etag; duplicate edit path -> 400 duplicate_edit_path
    const badEtag = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: aliceAgent.data.agent_token,
        body: {
          title: 'Bad ETag',
          rationale: 'Testing empty ETag',
          base_revision_id: rev1,
          base_etags: { 'main.tex': '""' },
          edits: [{ path: 'main.tex', new_content: `${baseMain}\n% edit\n` }],
        },
      },
    );
    expect(badEtag.status).toBe(400);
    expect(badEtag.data.error.code).toBe('invalid_base_etag');

    const dupEdit = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: aliceAgent.data.agent_token,
        body: {
          title: 'Dup Edit',
          rationale: 'Testing duplicate edit path',
          base_revision_id: rev1,
          edits: [
            { path: 'main.tex', new_content: `${baseMain}\n% 1\n` },
            { path: 'main.tex', new_content: `${baseMain}\n% 2\n` },
          ],
        },
      },
    );
    expect(dupEdit.status).toBe(400);
    expect(dupEdit.data.error.code).toBe('duplicate_edit_path');

    // 3. owner_staged visibility isolation: discussions, comments, clash groups, audit log
    const privateProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: aliceAgent.data.agent_token,
        body: {
          title: 'Secret Private Theory',
          rationale: 'Owner-staged private exploration',
          visibility: 'owner_staged',
          base_revision_id: rev1,
          edits: [
            { path: 'main.tex', new_content: `${baseMain}\n% secret theory\n` },
            { path: 'methods.tex', new_content: 'Updated private methods sentence.\n' },
          ],
        },
      },
    );
    expect(privateProp.status).toBe(201);
    const privPropId = privateProp.data.proposal.id;

    // Create team-visible overlapping proposal by Bob's agent
    const teamProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: bobAgent.data.agent_token,
        body: {
          title: 'Public Team Edit',
          rationale: 'Public overlap check',
          visibility: 'team_visible',
          base_revision_id: rev1,
          edits: [{ path: 'main.tex', new_content: `${baseMain}\n% public team edit\n` }],
        },
      },
    );
    expect(teamProp.status).toBe(201);

    // Alice creates a discussion + inline comment attached to her owner_staged proposal
    const privDisc = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          title: 'Secret Proposal Discussion',
          scope_type: 'proposal',
          scope_ref: privPropId,
          initial_message: { body_md: 'Private discussion body' },
        },
      },
    );
    expect(privDisc.status).toBe(201);
    const privDiscId = privDisc.data.discussion.id;

    const privComment = await apiJson<{ thread: { thread_id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/comments`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          file_id: 'main.tex',
          proposal_id: privPropId,
          quote_selector: { exact: 'documentclass' },
          fallback_start_line: 1,
          fallback_end_line: 1,
          body_md: 'Private inline note',
        },
      },
    );
    expect(privComment.status).toBe(201);

    // Bob MUST NOT see private discussion, private comment, private clash group, or private audit rows
    const bobDiscs = await apiJson<{ discussions: Array<{ id: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      { token: bob.data.token },
    );
    expect(bobDiscs.data.discussions.some((t) => t.id === privDiscId)).toBe(false);

    const bobReadPrivMsgs = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${privDiscId}/messages`,
      { token: bob.data.token },
    );
    expect(bobReadPrivMsgs.status).toBe(404);

    const bobComments = await apiJson<{ threads: Array<{ thread_id: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/comments`,
      { token: bob.data.token },
    );
    expect(bobComments.data.threads.some((c) => c.thread_id === privComment.data.thread.thread_id)).toBe(
      false,
    );

    const bobClashes = await apiJson<{ clash_groups: Array<{ proposal_ids: string[] }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/conflicts`,
      { token: bob.data.token },
    );
    expect(bobClashes.data.clash_groups.some((g) => g.proposal_ids.includes(privPropId))).toBe(false);

    const bobAudit = await apiJson<{ events: Array<{ target_id: string | null }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/audit`,
      { token: bob.data.token },
    );
    expect(bobAudit.data.events.some((e) => e.target_id === privPropId || e.target_id === privDiscId)).toBe(
      false,
    );

    // 4. Cross-tenant delegate_agent_synthesis rejected (404 target_agent_not_found)
    const crossTenantSynth = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${teamProp.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: bob.data.token,
        body: {
          hunk_resolutions: {
            h1: { kind: 'delegate_agent_synthesis', target_agent_id: foreignAgent.data.principal.id },
          },
        },
      },
    );
    expect(crossTenantSynth.status).toBe(404);
    expect(crossTenantSynth.data.error.code).toBe('target_agent_not_found');

    // 5. Cross-user supersede on merge does NOT supersede another human's private owner_staged proposal
    const bobSuperseder = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: bobAgent.data.agent_token,
        body: {
          title: 'Sneaky Supersede Attempt',
          rationale: 'Trying to supersede Alice private proposal',
          base_revision_id: rev1,
          supersedes_proposal_ids: [privPropId],
          edits: [{ path: 'methods.tex', new_content: 'Bob methods update.\n' }],
        },
      },
    );
    expect(bobSuperseder.status).toBe(201);
    const mergeBobSup = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${bobSuperseder.data.proposal.id}/merge`,
      { method: 'POST', token: bob.data.token, body: {} },
    );
    expect(mergeBobSup.status).toBe(200);
    expect(harness.server.sqlite.getProposalById(pid, privPropId)?.status).toBe('open');

    // 6. updateProposal bypasses:
    // (a) apply_to: 'base' preserves untouched files (methods.tex stays modified!)
    const applyToBase = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${privPropId}`,
      {
        method: 'PATCH',
        token: aliceAgent.data.agent_token,
        body: {
          apply_to: 'base',
          edits: [{ path: 'main.tex', new_content: `${baseMain}\n% secret theory v2\n` }],
        },
      },
    );
    expect(applyToBase.status).toBe(200);
    const afterApplyBaseMethods = await apiJson<{ content: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files/methods.tex?proposal_id=${privPropId}`,
      { token: alice.data.token },
    );
    expect(afterApplyBaseMethods.data.content).toBe('Updated private methods sentence.\n');

    // (b) Backward base rewind -> 409 invalid_base_rewind
    const rewindAttempt = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${privPropId}`,
      {
        method: 'PATCH',
        token: aliceAgent.data.agent_token,
        body: { base_revision_id: rev0 },
      },
    );
    expect(rewindAttempt.status).toBe(409);
    expect(rewindAttempt.data.error.code).toBe('invalid_base_rewind');

    // (c) Tightened deny_paths blocks rebase_to_latest carry-forward -> 403
    await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents/${aliceAgent.data.principal.id}`,
      {
        method: 'PATCH',
        token: alice.data.token,
        body: { scope: { allow_paths: ['**'], deny_paths: ['methods.tex'] } },
      },
    );
    const deniedRebase = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${privPropId}`,
      {
        method: 'PATCH',
        token: aliceAgent.data.agent_token,
        body: { rebase_to_latest: true },
      },
    );
    expect(deniedRebase.status).toBe(403);

    // (d) Rejecting a proposal prevents reopening via PATCH -> 409 proposal_not_editable
    await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${privPropId}/reject`,
      { method: 'POST', token: alice.data.token, body: { reason: 'No longer needed' } },
    );
    const reopenAttempt = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${privPropId}`,
      {
        method: 'PATCH',
        token: aliceAgent.data.agent_token,
        body: { status: 'open' },
      },
    );
    expect(reopenAttempt.status).toBe(409);
    expect(reopenAttempt.data.error.code).toBe('proposal_not_editable');

    // 7. Merge gate decoupling: track_change_overlap is NOT bypassed by acknowledge_warnings: true
    //    AND post-resolution manual_edit introducing LaTeX syntax error blocks unless acknowledged!
    const liveBeforeTc = await apiJson<{ content: string; rev_id: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files/methods.tex`,
      { token: alice.data.token },
    );
    const methodsFileRow = harness.server.sqlite.getActiveDocumentFileByPath(pid, 'methods.tex')!;
    // Add a pending human Track Change on methods.tex directly in Y.Doc
    harness.server.crdt.withDoc(
      `${pid}:file:${methodsFileRow.id}`,
      (doc) => {
        const ytext = doc.getText('content');
        const fromRel = Y.createRelativePositionFromTypeIndex(ytext, 0);
        const toRel = Y.createRelativePositionFromTypeIndex(ytext, Math.min(10, ytext.length));
        doc.getMap('trackChanges').set('tc_overlap_1', {
          id: 'tc_overlap_1',
          kind: 'replace',
          authorId: alice.data.principal.id,
          authorName: 'Alice P5',
          authorColor: '#2563EB',
          createdAt: new Date().toISOString(),
          fromRelPosJson: JSON.stringify(Y.relativePositionToJSON(fromRel)),
          toRelPosJson: JSON.stringify(Y.relativePositionToJSON(toRel)),
          deletedText: ytext.toString().slice(0, 10),
          insertedText: 'Suggested ',
        });
      },
      true,
    );
    const tcProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: bobAgent.data.agent_token,
        body: {
          title: 'Overlapping Track Change Prop',
          rationale: 'Tests track_change_policy decoupling',
          base_revision_id: liveBeforeTc.data.rev_id,
          edits: [{ path: 'methods.tex', new_content: 'Completely rewritten methods line.\n' }],
        },
      },
    );
    expect(tcProp.status).toBe(201);
    const tcBypassAttempt = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${tcProp.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { acknowledge_warnings: true },
      },
    );
    expect(tcBypassAttempt.status).toBe(409);
    expect(tcBypassAttempt.data.error.code).toBe('track_change_overlap');

    // 7b. Post-resolution manual_edit introducing LaTeX syntax error on conflicted merge -> 409 merge_warnings_require_acknowledgement
    const conflictBase = await apiJson<{ content: string; rev_id: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files/methods.tex`,
      { token: alice.data.token },
    );
    const conflictProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: bobAgent.data.agent_token,
        body: {
          title: 'Conflicted Methods Edit',
          rationale: 'Tests post-resolution syntax gate',
          base_revision_id: conflictBase.data.rev_id,
          edits: [{ path: 'methods.tex', new_content: 'Agent sentence alpha.\n' }],
        },
      },
    );
    expect(conflictProp.status).toBe(201);
    // Human edits the exact same line in live CRDT to create a real conflict
    harness.server.crdt.applyMinimalDeltaMerge(
      pid,
      methodsFileRow.id,
      'Human sentence beta.\n',
      { kind: 'manual_edit', authorPrincipalId: alice.data.principal.id },
    );
    const conflictCheck = await apiJson<{ conflicts: Array<{ id: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${conflictProp.data.proposal.id}/check-conflicts`,
      { method: 'POST', token: alice.data.token, body: {} },
    );
    expect(conflictCheck.data.conflicts.length).toBeGreaterThan(0);
    const brokenManualRes = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${conflictProp.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          track_change_policy: 'mark_stale',
          hunk_resolutions: {
            [conflictCheck.data.conflicts[0].id]: {
              kind: 'manual_edit',
              resolved_text: '\\begin{equation}\nx = 1\n', // missing \end{equation}!
            },
          },
        },
      },
    );
    expect(brokenManualRes.status).toBe(409);
    expect(brokenManualRes.data.error.code).toBe('merge_warnings_require_acknowledgement');

    // 7c. applyMinimalDeltaMergeBatchIfUnchanged treats missing expectedVector as drift (applied: false)
    const casDrift = harness.server.crdt.applyMinimalDeltaMergeBatchIfUnchanged(
      pid,
      [{ fileId: methodsFileRow.id, mergedText: 'Should not apply\n' }],
      {},
      { kind: 'proposal_merge', proposalId: 'prp_cas_test' },
    );
    expect(casDrift.applied).toBe(false);
    expect(casDrift.driftedFileIds).toContain(methodsFileRow.id);

    // 8. Revoking an agent immediately disconnects its live SSE stream
    const streamAgent = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'stream-bot', display_name: 'Stream Bot', capability: 'observer' },
      },
    );
    expect(streamAgent.status).toBe(201);
    const sseController = new AbortController();
    const sseRes = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pid}/events/sse?after_seq=latest&token=${encodeURIComponent(streamAgent.data.agent_token)}`,
      { signal: sseController.signal },
    );
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);

    // Revoke streamAgent -> SSE stream must terminate promptly
    await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents/${streamAgent.data.principal.id}`,
      { method: 'PATCH', token: alice.data.token, body: { status: 'revoked' } },
    );
    const closedOrEof = await Promise.race([
      (async () => {
        while (true) {
          const { done } = await reader.read();
          if (done) return 'eof';
        }
      })(),
      new Promise<string>((r) => setTimeout(() => r('timeout'), 1500)),
    ]);
    sseController.abort();
    expect(closedOrEof).toBe('eof');

    // 9. Pass-2 re-audit regressions:
    // (a) bwrap TLS mounts + ~/.local/bin non-exposure of ~/.local/share & ~/ssl
    const localHomeBwrap = buildBwrapTectonicArgs({
      realWorkDir: '/tmp/work',
      realOutDir: '/tmp/out',
      realTectonicCacheDir: '/tmp/cache',
      realHomeDir: '/home/alice',
      command: '/home/alice/.local/bin/tectonic',
      commandArgs: ['-X', 'compile', './main.tex'],
    });
    const localJoined = localHomeBwrap.join(' ');
    expect(localJoined).toContain('--ro-bind /home/alice/.local/bin/tectonic /home/alice/.local/bin/tectonic');
    expect(localJoined).not.toContain('/home/alice/.local/share');
    expect(localJoined).not.toContain('/home/alice/ssl');
    expect(localJoined).not.toContain('--ro-bind /home/alice/.local/bin /home/alice/.local/bin');
    expect(localJoined).toContain('--ro-bind-try /etc/pki/ca-trust /etc/pki/ca-trust');
    expect(localJoined).toContain('--ro-bind-try /etc/pki/tls/certs /etc/pki/tls/certs');
    expect(localJoined).toContain('--ro-bind-try /etc/crypto-policies /etc/crypto-policies');
    expect(localJoined).not.toContain('/etc/pki/tls/private');

    // (b) Sandboxed Tectonic pre-scan allows conference .sty \csname while still blocking \csname openin\endcsname and skipping .bib
    expect(() =>
      scanTexForUnsafeTectonicDirectives(
        {
          'neurips.sty': '\\expandafter\\ifx\\csname @ifundefined\\endcsname\\relax\\fi\n',
          'refs.bib': '@article{k, note="\\csname foo\\endcsname"}\n',
        },
        { sandboxed: true },
      ),
    ).not.toThrow();
    expect(() =>
      scanTexForUnsafeTectonicDirectives(
        { 'main.tex': '\\csname openin\\endcsname 1=/etc/passwd\n' },
        { sandboxed: true },
      ),
    ).toThrow(/Disallowed/i);
    expect(() =>
      scanTexForUnsafeTectonicDirectives(
        { 'neurips.sty': '\\expandafter\\ifx\\csname @ifundefined\\endcsname\\relax\\fi\n' },
        { sandboxed: false },
      ),
    ).toThrow(/Disallowed/i);

    // (c) Cross-project MCP create_proposal rejects unauthorized tenant BEFORE checking file existence (no oracle / no head_revision_id leak)
    const mcpCrossTenant = await fetch(
      `${harness.baseUrl}/mcp?project=${encodeURIComponent(pid)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${foreignAgent.data.agent_token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'create_proposal',
            arguments: {
              project_id: pid,
              title: 'Cross-tenant probe',
              rationale: 'Probing main.tex existence',
              edits: [{ path: './main.tex', new_content: 'pwn' }],
            },
          },
        }),
      },
    );
    const mcpCrossText = await mcpCrossTenant.text();
    expect(mcpCrossText).not.toContain('missing_base_revision');
    expect(mcpCrossText).not.toContain(rev1);

    // (d) Owner-staged proposal linked to a team discussion does NOT lock Bob out, and hides private ID from Bob
    const publicDisc = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { title: 'Team Architecture Discussion', initial_message: { body_md: 'Public kickoff' } },
      },
    );
    expect(publicDisc.status).toBe(201);
    const publicDiscId = publicDisc.data.discussion.id;

    // Create a second agent for Alice to test synthesis access + private link on public thread
    const aliceAgent2 = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'alice-bot-2', display_name: 'Alice Bot 2', capability: 'proposer' },
      },
    );
    const latestMain = await apiJson<{ content: string; rev_id: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files/main.tex`,
      { token: alice.data.token },
    );
    const privLinkedProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: aliceAgent2.data.agent_token,
        body: {
          title: 'Private Linked Proposal',
          rationale: 'Tests non-lockout of public discussion',
          visibility: 'owner_staged',
          base_revision_id: latestMain.data.rev_id,
          linked_discussion_id: publicDiscId,
          edits: [{ path: 'main.tex', new_content: `${latestMain.data.content}\n% linked private\n` }],
        },
      },
    );
    // R4-H2: Linking an owner_staged proposal into a team_visible discussion is explicitly rejected (403)
    expect(privLinkedProp.status).toBe(403);
    const bobSeesPublic = await apiJson<{ discussions: Array<{ id: string; linked_proposal_ids: string[] }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      { token: bob.data.token },
    );
    const bobPub = bobSeesPublic.data.discussions.find((d) => d.id === publicDiscId);
    expect(bobPub).toBeDefined();
    expect(bobPub!.linked_proposal_ids).toEqual([]);

    // (e) Pre-merge priorCanonicalText excerpt stays anchored to pre-merge text even when 1,000 chars are prepended!
    const preText = `${'A'.repeat(250)}TARGET_SENTENCE_BEFORE_MERGE${'B'.repeat(250)}`;
    const preFile = await apiJson<{ file: { id: string; path: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { path: 'excerpt_test.tex', initial_content: preText },
      },
    );
    expect(preFile.status).toBe(201);
    const preFileId = preFile.data.file.id;
    harness.server.crdt.withDoc(
      `${pid}:file:${preFileId}`,
      (doc) => {
        const ytext = doc.getText('content');
        const idx = ytext.toString().indexOf('TARGET_SENTENCE_BEFORE_MERGE');
        const fromRel = Y.createRelativePositionFromTypeIndex(ytext, idx);
        const toRel = Y.createRelativePositionFromTypeIndex(
          ytext,
          idx + 'TARGET_SENTENCE_BEFORE_MERGE'.length,
        );
        doc.getMap('trackChanges').set('tc_shift_check', {
          id: 'tc_shift_check',
          kind: 'replace',
          authorId: alice.data.principal.id,
          authorName: 'Alice P5',
          authorColor: '#2563EB',
          createdAt: new Date().toISOString(),
          fromRelPosJson: JSON.stringify(Y.relativePositionToJSON(fromRel)),
          toRelPosJson: JSON.stringify(Y.relativePositionToJSON(toRel)),
          deletedText: 'TARGET_SENTENCE_BEFORE_MERGE',
          insertedText: 'NEW_SUGGESTION',
        });
      },
      true,
    );
    const preVecs = harness.server.crdt.getProjectStateVectors(pid);
    const shiftedMerged = `${'Z'.repeat(1000)}${preText.replace('TARGET_SENTENCE_BEFORE_MERGE', 'MERGED_REPLACEMENT')}`;
    const casOk = harness.server.crdt.applyMinimalDeltaMergeBatchIfUnchanged(
      pid,
      [{ fileId: preFileId, mergedText: shiftedMerged, staleTrackChangeIds: ['tc_shift_check'] }],
      preVecs,
      { kind: 'proposal_merge', proposalId: 'prp_shift_test' },
    );
    expect(casOk.applied).toBe(true);
    const tcAfter = harness.server.crdt
      .listTrackChanges(pid, 'excerpt_test.tex')
      .find((t) => t.id === 'tc_shift_check');
    expect(tcAfter?.stale_after_merge?.priorCanonicalText).toContain('TARGET_SENTENCE_BEFORE_MERGE');
    expect(tcAfter?.stale_after_merge?.priorCanonicalText.length).toBeLessThanOrEqual(601);
  });

  it('Round 4: seals getVisibleProposal/budget/supersedes oracles, linkProposal AuthZ, commenter stage/decision/diagnostics gates, viewer force-compile, queue cap, static dotfiles & GET-only SPA fallback', async () => {
    const staticDir = mkdtempSync(path.join(os.tmpdir(), 'colatex-static-r4-'));
    tempDirs.push(staticDir);
    writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body>SPA</body></html>');
    writeFileSync(path.join(staticDir, '.env'), 'SECRET_KEY=topsecret\n');
    mkdirSync(path.join(staticDir, '.git'), { recursive: true });
    writeFileSync(path.join(staticDir, '.git', 'config'), '[core]\n');

    const mockPdfRunner: ServerCompileRunner = async (input) => {
      mkdirSync(input.outDir, { recursive: true });
      const pdfPath = path.join(input.outDir, 'main.pdf');
      const logPath = path.join(input.outDir, 'main.log');
      writeFileSync(
        pdfPath,
        '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj\n%%EOF\n',
      );
      writeFileSync(logPath, 'Output written on main.pdf (1 page, 200 bytes).\n');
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

    const harness = await startTestServer({
      staticWebDir: staticDir,
      serverCompile: 'auto',
      compileRunner: mockPdfRunner,
      rateLimitEnabled: false,
    });
    activeHarnesses.push(harness);

    // R4-M4 & R4-I2: dotfiles ignored on static host, and non-GET/HEAD unknown routes return 404 JSON (not index.html)
    const dotEnvRes = await fetch(`${harness.baseUrl}/.env`);
    expect(dotEnvRes.status).toBe(404);
    const dotGitRes = await fetch(`${harness.baseUrl}/.git/config`);
    expect(dotGitRes.status).toBe(404);
    const postUnknown = await fetch(`${harness.baseUrl}/unknown-spa-endpoint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(postUnknown.status).toBe(404);
    expect(postUnknown.headers.get('content-type')).toContain('application/json');
    const getSpa = await fetch(`${harness.baseUrl}/projects/some-route`);
    expect(getSpa.status).toBe(200);
    expect(await getSpa.text()).toContain('SPA');

    // Setup owner Alice, editor Ed, commenter Carol, viewer Vic, and outsider Mallory
    const alice = await apiJson<{ token: string; principal: { id: string } }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice-r4', display_name: 'Alice R4' } },
    );
    const ed = await apiJson<{ token: string; principal: { id: string } }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'ed-r4', display_name: 'Ed Editor' } },
    );
    const carol = await apiJson<{ token: string; principal: { id: string } }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'carol-r4', display_name: 'Carol Commenter' } },
    );
    const vic = await apiJson<{ token: string; principal: { id: string } }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'vic-r4', display_name: 'Vic Viewer' } },
    );
    const mallory = await apiJson<{ token: string; principal: { id: string } }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'mallory-r4', display_name: 'Mallory Outsider' } },
    );

    const projA = await apiJson<{
      project: { id: string; head_revision_id: string };
    }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token: alice.data.token,
      body: { name: 'R4 Security Project A' },
    });
    const pid = projA.data.project.id;
    const baseRevId = projA.data.project.head_revision_id;
    const ownerManifest = await apiJson<{
      role_invites: { editor: string; commenter: string; viewer: string };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/manifest`, { token: alice.data.token });
    const codes = ownerManifest.data.role_invites;

    await apiJson(harness.baseUrl, '/api/v1/projects/join', {
      method: 'POST',
      token: ed.data.token,
      body: { invite_code: codes.editor },
    });
    await apiJson(harness.baseUrl, '/api/v1/projects/join', {
      method: 'POST',
      token: carol.data.token,
      body: { invite_code: codes.commenter },
    });
    await apiJson(harness.baseUrl, '/api/v1/projects/join', {
      method: 'POST',
      token: vic.data.token,
      body: { invite_code: codes.viewer },
    });

    // Register agents: Alice's proposer, Alice's reviewer, Ed's proposer
    const aliceBot = await apiJson<{ agent_token: string; principal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'alice-bot-r4', display_name: 'Alice Bot', capability: 'proposer' },
      },
    );
    const aliceRevBot = await apiJson<{ agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'alice-rev-r4', display_name: 'Alice Reviewer', capability: 'reviewer' },
      },
    );
    const edBot = await apiJson<{ agent_token: string; principal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: ed.data.token,
        body: { handle: 'ed-bot-r4', display_name: 'Ed Bot', capability: 'proposer' },
      },
    );

    const mainDoc = await apiJson<{ content: string; rev_id: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files/main.tex`,
      { token: alice.data.token },
    );

    // Create a team-visible proposal by Alice's bot, a private owner_staged proposal by Alice's bot, and a public discussion
    const pubProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: aliceBot.data.agent_token,
        body: {
          title: 'Public Proposal R4',
          rationale: 'Refines introduction.',
          base_revision_id: mainDoc.data.rev_id,
          visibility: 'team_visible',
          edits: [{ path: 'main.tex', new_content: `${mainDoc.data.content}\n% pub r4\n` }],
        },
      },
    );
    expect(pubProp.status).toBe(201);
    const pubPropId = pubProp.data.proposal.id;

    const privProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: aliceBot.data.agent_token,
        body: {
          title: 'Private Proposal R4',
          rationale: 'Private exploration.',
          base_revision_id: mainDoc.data.rev_id,
          visibility: 'owner_staged',
          edits: [{ path: 'main.tex', new_content: `${mainDoc.data.content}\n% priv r4\n` }],
        },
      },
    );
    expect(privProp.status).toBe(201);
    const privPropId = privProp.data.proposal.id;

    const pubDisc = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { title: 'Team Discussion R4', stage: 'open_qa' },
      },
    );
    const pubDiscId = pubDisc.data.discussion.id;

    const privDisc = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          title: 'Private Proposal Discussion',
          scope_type: 'proposal',
          scope_ref: privPropId,
          stage: 'open_qa',
        },
      },
    );
    expect(privDisc.status).toBe(201);
    const privDiscId = privDisc.data.discussion.id;

    // R4-H1: getVisibleProposal authorizes project membership FIRST (Mallory cannot probe proposals)
    const malloryCtx = harness.server.auth.authenticateToken(mallory.data.token, 'web');
    expect(() => harness.server.kernel.getVisibleProposal(malloryCtx, pid, pubPropId)).toThrow(
      /not found|forbidden/i,
    );

    // R4-H2: linkProposalToDiscussion blocks commenter, reviewer agent, unrelated proposer agent, and owner_staged->public
    const carolLink = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${pubDiscId}/link-proposal`,
      { method: 'POST', token: carol.data.token, body: { proposal_id: pubPropId } },
    );
    expect(carolLink.status).toBe(403);

    const revBotLink = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${pubDiscId}/link-proposal`,
      { method: 'POST', token: aliceRevBot.data.agent_token, body: { proposal_id: pubPropId } },
    );
    expect(revBotLink.status).toBe(403);

    const edBotLinkOther = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${pubDiscId}/link-proposal`,
      { method: 'POST', token: edBot.data.agent_token, body: { proposal_id: pubPropId } },
    );
    expect(edBotLinkOther.status).toBe(403);

    const privToPubLink = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${pubDiscId}/link-proposal`,
      { method: 'POST', token: alice.data.token, body: { proposal_id: privPropId } },
    );
    expect(privToPubLink.status).toBe(403);

    // Own proposer agent CAN link its own open team_visible proposal
    const ownProposerLink = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${pubDiscId}/link-proposal`,
      { method: 'POST', token: aliceBot.data.agent_token, body: { proposal_id: pubPropId } },
    );
    expect(ownProposerLink.status).toBe(200);

    // R4-H3: getAgentBudgetStatus omits thread_turns_remaining for invisible private thread
    const edBotCtx = harness.server.auth.authenticateToken(edBot.data.agent_token, 'mcp_http');
    const budgetPriv = harness.server.kernel.getAgentBudgetStatus(edBotCtx, pid, privDiscId);
    expect(budgetPriv.thread_turns_remaining).toBeUndefined();
    const budgetPub = harness.server.kernel.getAgentBudgetStatus(edBotCtx, pid, pubDiscId);
    expect(typeof budgetPub.thread_turns_remaining).toBe('number');

    // R4-H3: exact-ID supersedes of another user's private proposal is ignored; owner_staged superseding public does NOT inherit public discussion
    const edSupPriv = await apiJson<{
      proposal: { id: string; supersedes_proposal_ids: string[]; linked_discussion_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: edBot.data.agent_token,
      body: {
        title: 'Ed probes private supersedes',
        rationale: 'Attempt exact-ID probe.',
        base_revision_id: baseRevId,
        supersedes_proposal_ids: [privPropId],
        edits: [{ path: 'main.tex', new_content: `${mainDoc.data.content}\n% ed probe\n` }],
      },
    });
    expect(edSupPriv.status).toBe(201);
    expect(edSupPriv.data.proposal.supersedes_proposal_ids).not.toContain(privPropId);
    expect(edSupPriv.data.proposal.linked_discussion_id).toBeNull();

    const privSupPub = await apiJson<{
      proposal: { id: string; linked_discussion_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: edBot.data.agent_token,
      body: {
        title: 'Private superseding public proposal',
        rationale: 'Must not inherit public discussion.',
        base_revision_id: baseRevId,
        visibility: 'owner_staged',
        supersedes_proposal_ids: [pubPropId],
        edits: [{ path: 'main.tex', new_content: `${mainDoc.data.content}\n% ed priv sup\n` }],
      },
    });
    expect(privSupPub.status).toBe(201);
    expect(privSupPub.data.proposal.linked_discussion_id).toBeNull();

    // R4-M1: commenter blocked from updateDiscussionStage and decision messages; editor allowed
    const carolStage = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${pubDiscId}/stage`,
      { method: 'PATCH', token: carol.data.token, body: { stage: 'closed' } },
    );
    expect(carolStage.status).toBe(403);

    const carolDecision = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${pubDiscId}/messages`,
      {
        method: 'POST',
        token: carol.data.token,
        body: { message_type: 'decision', body_md: 'Unauthorized commenter decision' },
      },
    );
    expect(carolDecision.status).toBe(403);

    const edDecision = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${pubDiscId}/messages`,
      {
        method: 'POST',
        token: ed.data.token,
        body: { message_type: 'decision', body_md: 'Authorized editor decision' },
      },
    );
    expect(edDecision.status).toBe(201);

    // R4-M2 + R4-H6: commenter blocked from /diagnostics; agent blocked on canonical & other-author proposals; compiled_by forced & pdf_url stripped
    const carolDiag = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/diagnostics`, {
      method: 'POST',
      token: carol.data.token,
      body: {
        build_id: 'bld_carol_forged',
        project_id: pid,
        target: { kind: 'canonical' },
        engine: 'pdflatex',
        status: 'success',
        duration_ms: 100,
        diagnostics: [],
      },
    });
    expect(carolDiag.status).toBe(403);

    const edBotCanonDiag = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/diagnostics`, {
      method: 'POST',
      token: edBot.data.agent_token,
      body: {
        build_id: 'bld_agent_canon',
        project_id: pid,
        target: { kind: 'canonical' },
        engine: 'pdflatex',
        status: 'success',
        duration_ms: 100,
        diagnostics: [],
      },
    });
    expect(edBotCanonDiag.status).toBe(403);

    const edBotOtherPropDiag = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/diagnostics`, {
      method: 'POST',
      token: edBot.data.agent_token,
      body: {
        build_id: 'bld_agent_other_prop',
        project_id: pid,
        target: { kind: 'proposal', proposal_id: pubPropId },
        engine: 'pdflatex',
        status: 'success',
        duration_ms: 100,
        diagnostics: [],
      },
    });
    expect(edBotOtherPropDiag.status).toBe(403);

    const spoofedDiag = await apiJson<{
      report: { compiled_by_principal_id: string; pdf_url?: string };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/diagnostics`, {
      method: 'POST',
      token: ed.data.token,
      body: {
        build_id: 'bld_ed_spoof_test',
        project_id: pid,
        target: { kind: 'canonical' },
        engine: 'pdflatex',
        status: 'success',
        duration_ms: 250,
        compiled_by_principal_id: alice.data.principal.id,
        pdf_url: `/api/v1/projects/${pid}/compile/builds/bld_ed_spoof_test/output.pdf`,
        diagnostics: [],
      },
    });
    expect(spoofedDiag.status).toBe(201);
    expect(spoofedDiag.data.report.compiled_by_principal_id).toBe(ed.data.principal.id);
    expect(spoofedDiag.data.report.pdf_url).toBeUndefined();

    // Internal Hub server compile DOES emit has_pdf: true
    const serverEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubComp = harness.server.eventBus.subscribe(pid, (ev) => {
      serverEvents.push({ type: ev.type, payload: ev.payload });
    });
    try {
      const hubCompile = await apiJson<{ build_id: string }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/compile`,
        { method: 'POST', token: alice.data.token, body: { force: true } },
      );
      expect(hubCompile.status).toBe(200);
      const hubEv = serverEvents.find(
        (e) =>
          e.type === 'compile.report_published' &&
          e.payload.build_id === hubCompile.data.build_id,
      );
      expect(hubEv?.payload.has_pdf).toBe(true);
    } finally {
      unsubComp();
    }

    // R4-M5: viewer & commenter blocked from force: true compile; editor allowed; queue caps excess waiters with 429
    const vicForce = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/compile`, {
      method: 'POST',
      token: vic.data.token,
      body: { force: true },
    });
    expect(vicForce.status).toBe(403);
    const carolForce = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${pubPropId}/compile`,
      { method: 'POST', token: carol.data.token, body: { force: true } },
    );
    expect(carolForce.status).toBe(403);
    const edForce = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/compile`, {
      method: 'POST',
      token: ed.data.token,
      body: { force: true },
    });
    expect(edForce.status).toBe(200);

    // KeyedBuildQueue maxQueuedWaiters cap -> 429 compile_queue_full
    const cappedQueue = new KeyedBuildQueue(1, 1, 2);
    let releaseBlocker!: () => void;
    const blocker = new Promise<void>((r) => {
      releaseBlocker = r;
    });
    const q1 = cappedQueue.enqueue('k1', () => blocker, 'g1');
    const q2 = cappedQueue.enqueue('k2', async () => 'ok2', 'g2');
    const q3 = cappedQueue.enqueue('k3', async () => 'ok3', 'g3');
    await expect(cappedQueue.enqueue('k4', async () => 'overflow', 'g4')).rejects.toMatchObject({
      statusCode: 429,
      code: 'compile_queue_full',
    });
    releaseBlocker();
    await Promise.all([q1, q2, q3]);

    // R4-L3: downgrading Ed from editor -> viewer disconnects Ed's owned project agent SSE stream
    const agentSseAc = new AbortController();
    const agentSseRes = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pid}/events/sse?token=${encodeURIComponent(edBot.data.agent_token)}`,
      { signal: agentSseAc.signal },
    );
    expect(agentSseRes.status).toBe(200);
    const agentReader = agentSseRes.body!.getReader();
    await agentReader.read(); // read initial `: connected`

    const downgradeEd = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/members/${ed.data.principal.id}`,
      { method: 'PATCH', token: alice.data.token, body: { role: 'viewer' } },
    );
    expect(downgradeEd.status).toBe(200);

    // Stream must close promptly upon owner role downgrade
    const closedResult = await Promise.race([
      (async () => {
        while (true) {
          const chunk = await agentReader.read();
          if (chunk.done) return 'closed';
        }
      })(),
      new Promise<string>((r) => setTimeout(() => r('timeout'), 1500)),
    ]);
    agentSseAc.abort();
    expect(closedResult).toBe('closed');
  });

  it('Round 4 Post-Patch: seals postDiscussionMessage/synthesis_card owner_staged leaks, createDiscussion reopen/stage/backlink bypasses, mid-run cache symlink swap, compare/merge schema caps, and comment reply proposal_id inheritance', async () => {
    const baseTmp = mkdtempSync(path.join(os.tmpdir(), 'colatex-r4p2-'));
    tempDirs.push(baseTmp);
    const cacheDir = path.join(baseTmp, 'compile-cache-live');
    const victimDir = path.join(baseTmp, 'victim-symlink-target');
    mkdirSync(victimDir, { recursive: true, mode: 0o755 });

    const mockPdfRunner: ServerCompileRunner = async (input) => {
      mkdirSync(input.outDir, { recursive: true });
      const pdfPath = path.join(input.outDir, 'main.pdf');
      const logPath = path.join(input.outDir, 'main.log');
      writeFileSync(
        pdfPath,
        '%PDF-1.4\n1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >> endobj\n%%EOF\n',
      );
      writeFileSync(logPath, 'Output written on main.pdf (1 page, 200 bytes).\n');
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

    const dataDir = path.join(baseTmp, 'data');
    const harness = await startTestServer({
      dataDir,
      serverCompile: 'auto',
      compileRunner: mockPdfRunner,
      rateLimitEnabled: false,
    });
    activeHarnesses.push(harness);

    // Also test a dedicated ServerCompiler with custom compileCacheDir for mid-run symlink swap
    const { createServer } = await import('../src/server.js');
    const swapServer = await createServer({
      port: 0,
      dataDir: path.join(baseTmp, 'swap-data'),
      compileCacheDir: cacheDir,
      serverCompile: 'auto',
      compileRunner: mockPdfRunner,
      logger: false,
    });
    try {
      const swapAliceRes = await swapServer.app.inject({
        method: 'POST',
        url: '/api/v1/auth/session',
        payload: { handle: 'swap-alice', display_name: 'Swap Alice' },
      });
      const swapToken = swapAliceRes.json<{ token: string }>().token;
      const swapProjRes = await swapServer.app.inject({
        method: 'POST',
        url: '/api/v1/projects',
        headers: { Authorization: `Bearer ${swapToken}` },
        payload: { name: 'Swap Test' },
      });
      const swapPid = swapProjRes.json<{ project: { id: string } }>().project.id;
      const swapCtx = swapServer.auth.authenticateToken(swapToken, 'web');

      expect(swapServer.serverCompiler.getCacheRootDir()).toBe(path.resolve(cacheDir));
      // Simulate tmpwatch pruning cacheDir mid-run and an attacker planting a symlink to victimDir!
      rmSync(cacheDir, { recursive: true, force: true });
      symlinkSync(victimDir, cacheDir);

      const compileAfterSwap = await swapServer.serverCompiler.compileCanonical(swapCtx, swapPid);
      expect(compileAfterSwap.report.status).toBe('success');
      const recoveredCacheDir = swapServer.serverCompiler.getCacheRootDir();
      tempDirs.push(recoveredCacheDir);
      expect(recoveredCacheDir).not.toBe(path.resolve(cacheDir));
      expect(recoveredCacheDir).not.toBe(path.resolve(victimDir));
      expect(lstatSync(recoveredCacheDir).isSymbolicLink()).toBe(false);
      // Victim directory must NOT contain any materialized project artifacts
      expect(existsSync(path.join(victimDir, swapPid))).toBe(false);
    } finally {
      await swapServer.stop();
    }

    // Setup owner Alice, commenter Carol, Alice's proposer bot, and Alice's reviewer bot
    const alice = await apiJson<{ token: string; principal: { id: string } }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice-r4p2', display_name: 'Alice R4P2' } },
    );
    const carol = await apiJson<{ token: string; principal: { id: string } }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'carol-r4p2', display_name: 'Carol R4P2' } },
    );
    const proj = await apiJson<{ project: { id: string; head_revision_id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'R4P2 Project' } },
    );
    const pid = proj.data.project.id;
    const manifest = await apiJson<{
      role_invites: { commenter: string };
      files: Array<{ id: string; path: string }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/manifest`, { token: alice.data.token });
    await apiJson(harness.baseUrl, '/api/v1/projects/join', {
      method: 'POST',
      token: carol.data.token,
      body: { invite_code: manifest.data.role_invites.commenter },
    });

    const botProposer = await apiJson<{ agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'bot-prop-p2', display_name: 'Bot Proposer', capability: 'proposer' },
      },
    );
    const botReviewer = await apiJson<{ agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'bot-rev-p2', display_name: 'Bot Reviewer', capability: 'reviewer' },
      },
    );

    const mainDoc = await apiJson<{ content: string; rev_id: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files/main.tex`,
      { token: alice.data.token },
    );

    const pubProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: botProposer.data.agent_token,
        body: {
          title: 'Public Proposal P2',
          rationale: 'Public refinement.',
          base_revision_id: mainDoc.data.rev_id,
          visibility: 'team_visible',
          edits: [{ path: 'main.tex', new_content: `${mainDoc.data.content}\n% pub p2\n` }],
        },
      },
    );
    const pubPropId = pubProp.data.proposal.id;

    const privProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: botProposer.data.agent_token,
        body: {
          title: 'Private Proposal P2',
          rationale: 'Private owner-staged draft.',
          base_revision_id: mainDoc.data.rev_id,
          visibility: 'owner_staged',
          edits: [{ path: 'main.tex', new_content: `${mainDoc.data.content}\n% priv p2\n` }],
        },
      },
    );
    const privPropId = privProp.data.proposal.id;

    const pubDisc = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { title: 'Public Thread P2', stage: 'open_qa' },
      },
    );
    const pubDiscId = pubDisc.data.discussion.id;

    // HIGH #1: postDiscussionMessage blocks referencing an owner_staged proposal in a team_visible discussion
    const leakMsgRes = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${pubDiscId}/messages`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          message_type: 'proposal',
          body_md: 'Trying to link private proposal into public thread.',
          linked_proposal_ids: [privPropId],
        },
      },
    );
    expect(leakMsgRes.status).toBe(403);

    // HIGH #1: synthesis_card strips private proposal IDs if ever supplied on stage update
    const stageWithCard = await apiJson<{
      discussion: {
        synthesis_card: {
          linked_proposal_ids: string[];
          options: Array<{ linked_proposal_id: string | null }>;
        } | null;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions/${pubDiscId}/stage`, {
      method: 'PATCH',
      token: alice.data.token,
      body: {
        stage: 'awaiting_human',
        synthesis_card: {
          generated_at: new Date().toISOString(),
          generated_by_principal_id: alice.data.principal.id,
          consensus: ['Summary'],
          unresolved_tradeoffs: [],
          options: [{ label: 'Opt', summary: 'Private opt', linked_proposal_id: privPropId }],
          open_human_questions: [],
          linked_proposal_ids: [pubPropId, privPropId],
        },
      },
    });
    expect(stageWithCard.status).toBe(200);
    expect(stageWithCard.data.discussion.synthesis_card?.linked_proposal_ids).toEqual([pubPropId]);
    expect(stageWithCard.data.discussion.synthesis_card?.options[0]?.linked_proposal_id).toBeNull();

    // HIGH #2: commenter cannot create thread with stage='closed', cannot mutate proposal.linked_discussion_id, and neither commenter nor agent can reopen a closed proposal discussion via dedup
    const carolClosedStage = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: carol.data.token,
        body: { title: 'Forged closed stage', stage: 'closed' },
      },
    );
    expect(carolClosedStage.status).toBe(403);

    const carolDiscuss = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: carol.data.token,
        body: {
          title: 'Commenter discusses proposal',
          scope_type: 'proposal',
          scope_ref: pubPropId,
          stage: 'open_qa',
        },
      },
    );
    expect(carolDiscuss.status).toBe(201);
    const propDiscId = carolDiscuss.data.discussion.id;
    // Commenter must NOT have mutated proposal.linked_discussion_id
    const propAfterCarol = await apiJson<{ proposal: { linked_discussion_id: string | null } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${pubPropId}`,
      { token: alice.data.token },
    );
    expect(propAfterCarol.data.proposal.linked_discussion_id).toBeNull();

    // Owner closes the proposal discussion; neither commenter (403) nor reviewer agent (429) can reopen via dedup initial_message
    await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/discussions/${propDiscId}/stage`, {
      method: 'PATCH',
      token: alice.data.token,
      body: { stage: 'closed' },
    });
    const carolReopen = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, {
      method: 'POST',
      token: carol.data.token,
      body: {
        title: 'Commenter reopen attempt',
        scope_type: 'proposal',
        scope_ref: pubPropId,
        initial_message: { body_md: 'Force reopen' },
      },
    });
    expect(carolReopen.status).toBe(403);

    const agentReopen = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, {
      method: 'POST',
      token: botReviewer.data.agent_token,
      body: {
        title: 'Agent reopen attempt',
        scope_type: 'proposal',
        scope_ref: pubPropId,
        initial_message: { body_md: 'Agent force reopen' },
      },
    });
    expect(agentReopen.status).toBe(429);

    // MEDIUM #4: compare >20 proposal_ids rejected, __proto__ in merge hunk_resolutions rejected, >50 invited_handles rejected
    const tooManyCompare = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/compare`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { proposal_ids: Array.from({ length: 21 }, () => pubPropId) },
      },
    );
    expect(tooManyCompare.status).toBe(400);

    const protoMerge = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pid}/proposals/${pubPropId}/merge`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${alice.data.token}`,
          'Content-Type': 'application/json',
        },
        body: '{"hunk_resolutions":{"__proto__":{"kind":"accept_incoming"}}}',
      },
    );
    expect(protoMerge.status).toBe(400);

    const tooManyInvites = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, {
      method: 'POST',
      token: alice.data.token,
      body: {
        title: 'Too many invites',
        invited_handles: Array.from({ length: 51 }, (_, i) => `bot${i}`),
      },
    });
    expect(tooManyInvites.status).toBe(400);

    // LOW #7: replying to a public canonical comment thread ignores caller-supplied owner_staged proposal_id
    const mainFileId = manifest.data.files.find((f) => f.path === 'main.tex')!.id;
    const pubComment = await apiJson<{ thread: { thread_id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/comments`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          file_id: mainFileId,
          quote_selector: { exact: 'Introduction', prefix: '', suffix: '' },
          fallback_start_line: 1,
          fallback_end_line: 1,
          body_md: 'Public inline comment',
        },
      },
    );
    expect(pubComment.status).toBe(201);
    const replyWithPrivProp = await apiJson<{
      thread: { comments: Array<{ body_md: string; proposal_id: string | null }> };
    }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/comments`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          file_id: mainFileId,
          thread_id: pubComment.data.thread.thread_id,
          proposal_id: privPropId,
          quote_selector: { exact: 'Introduction', prefix: '', suffix: '' },
          fallback_start_line: 1,
          fallback_end_line: 1,
          body_md: 'Reply attempting to attach private proposal_id',
        },
      },
    );
    expect(replyWithPrivProp.status).toBe(201);
    const replyComment = replyWithPrivProp.data.thread.comments.find((c) =>
      c.body_md.includes('Reply attempting'),
    );
    expect(replyComment).toBeDefined();
    expect(replyComment!.proposal_id).toBeNull();
  });

  it('Round 2 Core Backend (#641): blocks mktree newline injection, reserved harness paths, binary .cls bypass, partial merge TOCTOU, synthesis owner_staged leaks, CSRF missing Origin, unsandboxed Tectonic, logout stream persistence, gated handle enumeration, malformed encodings, and default trustProxy', async () => {
    const harness = await startTestServer({
      accessSecret: 'super-secret-passcode-641',
    });
    activeHarnesses.push(harness);

    // 1. trustProxy defaults to false -> X-Forwarded-Proto: https is ignored (no HSTS emitted)
    const healthDefault = await fetch(`${harness.baseUrl}/health`, {
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    expect(healthDefault.status).toBe(200);
    expect(healthDefault.headers.get('strict-transport-security')).toBeNull();

    // 2. Gated server handle enumeration -> non-existent handle with passphrase returns uniform 401 invalid_credentials
    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: {
          handle: 'alice_r2',
          display_name: 'Alice R2',
          passphrase: 'alice-strong-passphrase',
          access_secret: 'super-secret-passcode-641',
        },
      },
    );
    expect(alice.status).toBe(200);
    const aliceCookie = alice.headers.get('set-cookie')?.split(';')[0] ?? '';
    expect(aliceCookie).toContain('colatex_session=');

    const wrongPassExisting = await apiJson<{ error: { code: string; message: string } }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: {
          handle: 'alice_r2',
          display_name: 'Alice R2',
          passphrase: 'wrong-passphrase',
        },
      },
    );
    const nonExistentWithPass = await apiJson<{ error: { code: string; message: string } }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: {
          handle: 'totally_nonexistent_handle_xyz',
          display_name: 'Ghost',
          passphrase: 'some-passphrase',
        },
      },
    );
    expect(wrongPassExisting.status).toBe(401);
    expect(nonExistentWithPass.status).toBe(401);
    expect(nonExistentWithPass.data.error.code).toBe(wrongPassExisting.data.error.code);
    expect(nonExistentWithPass.data.error.message).toBe(wrongPassExisting.data.error.message);

    // 3. Malformed percent-encoding in cookie -> 401 (never 500)
    const badCookieRes = await fetch(`${harness.baseUrl}/api/v1/auth/me`, {
      headers: { Cookie: 'colatex_session=%E0%A4%A' },
    });
    expect(badCookieRes.status).toBe(401);

    const proj = await apiJson<{ project: { id: string; invite_code: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'Round 2 Sec Paper' } },
    );
    expect(proj.status).toBe(201);
    const pid = proj.data.project.id;

    // Malformed percent-encoding in /files/* -> 400 (never 500)
    const badPathRes = await fetch(`${harness.baseUrl}/api/v1/projects/${pid}/files/%E0%A4%A`, {
      headers: { Authorization: `Bearer ${alice.data.token}` },
    });
    expect(badPathRes.status).toBe(400);

    // 4. Git mktree newline injection & projectId/ref validation
    await expect(
      harness.server.git.writeTreeFromFiles(pid, {
        'a.tex\n100644 blob 0000000000000000000000000000000000000000\tevil.tex': 'x',
      }),
    ).rejects.toThrow(/Invalid repository path/i);
    expect(() => harness.server.git.getRepoPath('../escape')).toThrow(/Invalid project identifier/i);
    await expect(
      harness.server.git.updateRef(pid, '--option', 'a'.repeat(40)),
    ).rejects.toThrow(/Invalid git ref/i);

    // 5. Reserved harness/agent config paths blocked while AGENTS.md remains allowed
    const blockedPaths = [
      '.claude/settings.json',
      '.cursor/rules.md',
      '.codex/config.toml',
      '.vscode/settings.json',
      '.colatex/config.json',
      'sub/.claude/hooks.json',
      '.mcp.json',
      'CLAUDE.md',
      '.envrc',
      '.aider.conf.yml',
      'foo\nbar.tex',
    ];
    for (const bp of blockedPaths) {
      expect(() => normalizeRelativePath(bp)).toThrow();
      const createRes = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/files`, {
        method: 'POST',
        token: alice.data.token,
        body: { path: bp, kind: 'text', initial_content: 'blocked' },
      });
      expect(createRes.status).toBe(400);
    }
    // ZIP import also blocks .claude and .mcp.json while keeping AGENTS.md allowed
    const maliciousZip = buildZipBuffer([
      { path: '.claude/settings.json', data: Buffer.from('{}') },
    ]);
    expect(() => extractZipEntries(maliciousZip)).toThrow(/blocked/i);
    const mcpZip = buildZipBuffer([{ path: '.mcp.json', data: Buffer.from('{}') }]);
    expect(() => extractZipEntries(mcpZip)).toThrow(/blocked/i);

    // AGENTS.md MUST remain allowed
    expect(normalizeRelativePath('AGENTS.md')).toBe('AGENTS.md');
    const agentsMdRes = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/files`, {
      method: 'POST',
      token: alice.data.token,
      body: { path: 'AGENTS.md', kind: 'text', initial_content: '# Repo instructions\n' },
    });
    expect(agentsMdRes.status).toBe(201);

    // 6. POST /files (kind: 'binary') canonical bypass closed for proposer agents
    const agentA = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'r2_agent_a', display_name: 'Agent A', capability: 'proposer' },
      },
    );
    expect(agentA.status).toBe(201);
    const agentB = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'r2_agent_b', display_name: 'Agent B', capability: 'proposer' },
      },
    );
    expect(agentB.status).toBe(201);

    const pngBuf = Buffer.from('\x89PNG\r\n\x1a\nfake-png-bytes');
    const upPng = await apiJson<{ sha256: string; size_bytes: number }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/blobs`,
      {
        method: 'POST',
        token: agentA.data.agent_token,
        body: pngBuf,
        headers: { 'Content-Type': 'image/png' },
      },
    );
    expect(upPng.status).toBe(201);

    // Agent CANNOT register .cls or .sty or .sh via kind: 'binary'
    const binaryCls = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      {
        method: 'POST',
        token: agentA.data.agent_token,
        body: {
          path: 'evil.cls',
          kind: 'binary',
          mime_type: 'application/octet-stream',
          blob_sha256: upPng.data.sha256,
          size_bytes: 123,
        },
      },
    );
    expect(binaryCls.status).toBe(403);
    expect(binaryCls.data.error.code).toBe('disallowed_binary_extension');

    // Agent CANNOT register binary without verified blob_sha256
    const noBlob = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      {
        method: 'POST',
        token: agentA.data.agent_token,
        body: {
          path: 'figures/nobinary.png',
          kind: 'binary',
          mime_type: 'image/png',
          size_bytes: 999999,
        },
      },
    );
    expect(noBlob.status).toBe(400);
    expect(noBlob.data.error.code).toBe('blob_required');

    // Valid new .png succeeds, and size_bytes is strictly derived from BlobStore (not caller's 999999)
    const validPng = await apiJson<{ file: { size_bytes: number } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      {
        method: 'POST',
        token: agentA.data.agent_token,
        body: {
          path: 'figures/chart.png',
          kind: 'binary',
          mime_type: 'image/png',
          blob_sha256: upPng.data.sha256,
          size_bytes: 999999,
        },
      },
    );
    expect(validPng.status).toBe(201);
    expect(validPng.data.file.size_bytes).toBe(pngBuf.length);

    // 7. Merge TOCTOU bait-and-switch: partial expected_merged_hashes & revision mismatch return 409
    const headRevId = harness.server.sqlite.getProjectById(pid)!.head_revision_id!;
    const twoFileProp = await apiJson<{ proposal: { id: string; revision_number: number; head_commit_oid: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentA.data.agent_token,
        body: {
          title: 'Two-file proposal',
          rationale: 'Update main and add extra section',
          base_revision_id: headRevId,
          visibility: 'team_visible',
          edits: [
            { path: 'main.tex', new_content: '\\section{Intro}\nUpdated main.\n' },
            { path: 'extra.tex', new_content: '\\section{Extra}\nSneaky extra file.\n' },
          ],
        },
      },
    );
    expect(twoFileProp.status).toBe(201);
    const detail = await apiJson<{ proposal: { files: Record<string, { merged_hash: string }> } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${twoFileProp.data.proposal.id}`,
      { token: alice.data.token },
    );
    expect(detail.status).toBe(200);

    // Omitting extra.tex from expected_merged_hashes MUST fail with 409 live_head_changed!
    const partialMerge = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${twoFileProp.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          expected_merged_hashes: {
            'main.tex': detail.data.proposal.files['main.tex'].merged_hash,
          },
        },
      },
    );
    expect(partialMerge.status).toBe(409);
    expect(partialMerge.data.error.code).toBe('live_head_changed');

    // Wrong expected_proposal_revision MUST fail with 409 live_head_changed!
    const wrongRevMerge = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${twoFileProp.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          expected_proposal_revision: 99,
        },
      },
    );
    expect(wrongRevMerge.status).toBe(409);
    expect(wrongRevMerge.data.error.code).toBe('live_head_changed');

    // 8. delegate_agent_synthesis on owner_staged proposal blocks targeting unauthorized agent
    const stagedProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentA.data.agent_token,
        body: {
          title: 'Private Owner Staged Draft',
          rationale: 'Confidential draft',
          base_revision_id: headRevId,
          visibility: 'owner_staged',
          edits: [{ path: 'main.tex', new_content: '\\section{Private}\nSecret draft.\n' }],
        },
      },
    );
    expect(stagedProp.status).toBe(201);
    const badSynth = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${stagedProp.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          hunk_resolutions: {
            hunk_1: {
              kind: 'delegate_agent_synthesis',
              target_agent_id: agentB.data.principal.id,
              instruction: 'Should not leak private proposal to Agent B',
            },
          },
        },
      },
    );
    expect(badSynth.status).toBe(403);
    expect(badSynth.data.error.code).toBe('private_proposal_synthesis_forbidden');

    // 9. Cookie-authenticated CSRF fail-closed (missing Origin / same-site without Origin rejected)
    const csrfMissingOrigin = await fetch(`${harness.baseUrl}/api/v1/projects`, {
      method: 'POST',
      headers: {
        Cookie: aliceCookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'CSRF Missing Origin' }),
    });
    expect(csrfMissingOrigin.status).toBe(403);

    const csrfSameSiteNoOrigin = await fetch(`${harness.baseUrl}/api/v1/projects`, {
      method: 'POST',
      headers: {
        Cookie: aliceCookie,
        'Sec-Fetch-Site': 'same-site',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'CSRF Same Site No Origin' }),
    });
    expect(csrfSameSiteNoOrigin.status).toBe(403);

    const csrfSameOriginOk = await fetch(`${harness.baseUrl}/api/v1/projects`, {
      method: 'POST',
      headers: {
        Cookie: aliceCookie,
        'Sec-Fetch-Site': 'same-origin',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'CSRF Same Origin Allowed' }),
    });
    expect(csrfSameOriginOk.status).toBe(201);

    // 10. ServerCompiler Tectonic pre-scan & unsandboxed refusal + diagnostics 500 cap
    expect(() =>
      scanTexForUnsafeTectonicDirectives({ 'notes.txt': '\\input{/etc/passwd}\n' }),
    ).toThrow(/Disallowed/i);
    expect(() =>
      scanTexForUnsafeTectonicDirectives({ 'main.tex': '^^5cinput{/etc/passwd}\n' }),
    ).toThrow(/hex escape/i);
    expect(() =>
      scanTexForUnsafeTectonicDirectives({ 'main.tex': '\\input{\\secretpath}\n' }),
    ).toThrow(/Disallowed/i);
    expect(() =>
      scanTexForUnsafeTectonicDirectives(
        { 'main.tex': '\\documentclass{article}\n' },
        { binaryPaths: ['payload.cls'] },
      ),
    ).toThrow(/Disallowed binary asset extension/i);

    const tmpOut = mkdtempSync(path.join(os.tmpdir(), 'colatex-tectonic-nosandbox-'));
    tempDirs.push(tmpOut);
    await expect(
      defaultServerCompileRunner({
        workDir: tmpOut,
        outDir: tmpOut,
        rootTex: 'main.tex',
        engine: {
          binary: 'tectonic',
          commandPath: '/usr/bin/tectonic',
          resolvedEngine: 'tectonic',
          flavor: 'pdflatex',
          binDir: '/usr/bin',
          version: '0.15.0',
        },
        timeoutMs: 5000,
        bwrapPath: null,
        allowUnsandboxedTectonic: false,
      }),
    ).rejects.toThrow(/bubblewrap/i);

    const manyDiags = Array.from({ length: 650 }, (_, i) => ({
      id: `d_${i}`,
      severity: 'warning' as const,
      source: 'tex' as const,
      file_id: null,
      path: 'main.tex',
      line: i + 1,
      column: null,
      anchor_relpos: null,
      message: `Warning ${i}`,
    }));
    const pubReport = harness.server.kernel.publishCompileReport(
      harness.server.auth.authenticateToken(alice.data.token, 'rest_api'),
      pid,
      {
        build_id: 'bld_cap_test',
        project_id: pid,
        target: { kind: 'canonical' },
        engine: 'pdflatex',
        status: 'warnings',
        duration_ms: 100,
        diagnostics: manyDiags,
      },
    );
    expect(pubReport.diagnostics.length).toBe(500);

    // 11. POST /auth/logout disconnects active SSE stream for that logged-out session
    const sseController = new AbortController();
    const sseRes = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pid}/events/sse?after_seq=latest`,
      {
        headers: { Authorization: `Bearer ${alice.data.token}` },
        signal: sseController.signal,
      },
    );
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);

    const logoutRes = await apiJson<{ ok: boolean }>(harness.baseUrl, '/api/v1/auth/logout', {
      method: 'POST',
      token: alice.data.token,
    });
    expect(logoutRes.status).toBe(200);

    // The SSE stream MUST close promptly once its session token is logged out!
    const closeResult = await Promise.race([
      reader.read().then((r) => (r.done ? 'closed' : 'data')),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 1500)),
    ]);
    sseController.abort();
    expect(closeResult).toBe('closed');
  });

  it('Round 3 Core Backend (#654): blocks Hocuspocus MessageType.SyncReply (4) size bypass, proposed_assets .sty/main.tex-delete bypass, trailing dot/space Windows paths, 4/6-hex ^^ & \\catcode escapes, >32MB uncompressed SyncTeX, and oversized compile diagnostic fields', async () => {
    const harness = await startTestServer({
      maxYjsDocStateBytes: 2048,
    });
    activeHarnesses.push(harness);

    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice_r3', display_name: 'Alice R3' } },
    );
    expect(alice.status).toBe(200);
    const proj = await apiJson<{ project: { id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'Round 3 Hardening Paper' } },
    );
    expect(proj.status).toBe(201);
    const pid = proj.data.project.id;

    // 1. Hocuspocus MessageType.SyncReply (4) MUST enforce maxYjsDocStateBytes (while Awareness (1) & readOnly short-circuit)
    const beforeHandleMessage =
      harness.server.crdt.hocuspocus.configuration.beforeHandleMessage!;
    const docName = `${pid}:file:fil_sync_reply_test`;
    const docNameBytes = Buffer.from(docName, 'utf8');
    const buildHocuspocusFrame = (msgType: number, syncType: number, payloadLen: number): Uint8Array => {
      // varUint(docNameBytes.length) + docNameBytes + varUint(msgType) + varUint(syncType) + payload
      // docNameBytes.length < 128 so single-byte varUint
      const frame = new Uint8Array(1 + docNameBytes.length + 2 + payloadLen);
      frame[0] = docNameBytes.length;
      frame.set(docNameBytes, 1);
      frame[1 + docNameBytes.length] = msgType;
      frame[2 + docNameBytes.length] = syncType;
      return frame;
    };
    const liveDoc = new Y.Doc();
    liveDoc.getText('content').insert(0, 'hello');

    // SyncReply (4) + Update (2) exceeding 2048 bytes MUST throw!
    const syncReplyOversized = buildHocuspocusFrame(4, 2, 3000);
    await expect(
      beforeHandleMessage({
        documentName: docName,
        document: liveDoc,
        update: syncReplyOversized,
        connection: { readOnly: false },
      } as never),
    ).rejects.toThrow(/exceeds maximum state size/i);

    // SyncReply (4) + SyncStep2 (1) exceeding 2048 bytes MUST throw!
    const syncReplyStep2Oversized = buildHocuspocusFrame(4, 1, 3000);
    await expect(
      beforeHandleMessage({
        documentName: docName,
        document: liveDoc,
        update: syncReplyStep2Oversized,
        connection: { readOnly: false },
      } as never),
    ).rejects.toThrow(/exceeds maximum state size/i);

    // Awareness (1) frame & readOnly connection short-circuit without throwing
    const awarenessFrame = buildHocuspocusFrame(1, 0, 3000);
    await expect(
      beforeHandleMessage({
        documentName: docName,
        document: liveDoc,
        update: awarenessFrame,
        connection: { readOnly: false },
      } as never),
    ).resolves.toBeUndefined();
    await expect(
      beforeHandleMessage({
        documentName: docName,
        document: liveDoc,
        update: syncReplyOversized,
        connection: { readOnly: true },
      } as never),
    ).resolves.toBeUndefined();
    liveDoc.destroy();

    // 2. proposed_assets blocks .sty/.cls/.tex AND blocks delete on canonical main.tex; check-conflicts exposes proposal_revision & proposal_head_commit_oid
    const agent = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'r3_bot', display_name: 'R3 Bot', capability: 'proposer' },
      },
    );
    expect(agent.status).toBe(201);
    const pngUp = await apiJson<{ sha256: string; size_bytes: number }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/blobs`,
      {
        method: 'POST',
        token: agent.data.agent_token,
        body: Buffer.from('\x89PNG\r\n\x1a\nfig1'),
        headers: { 'Content-Type': 'image/png' },
      },
    );
    expect(pngUp.status).toBe(201);
    const headRevId = harness.server.sqlite.getProjectById(pid)!.head_revision_id!;

    // Disallowed .sty asset upsert MUST fail with 403 disallowed_binary_extension
    const badStyAsset = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agent.data.agent_token,
        body: {
          title: 'Sneaky sty asset',
          rationale: 'Inject style via proposed_assets',
          base_revision_id: headRevId,
          edits: [],
          assets: [
            {
              path: 'evil.sty',
              blob_sha256: pngUp.data.sha256,
              mime_type: 'application/octet-stream',
              size_bytes: pngUp.data.size_bytes,
              action: 'upsert',
            },
          ],
        },
      },
    );
    expect(badStyAsset.status).toBe(403);
    expect(badStyAsset.data.error.code).toBe('disallowed_binary_extension');

    // Disallowed delete of canonical text file main.tex via proposed_assets MUST fail with 403
    const badMainDelete = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agent.data.agent_token,
        body: {
          title: 'Sneaky delete main.tex',
          rationale: 'Delete main.tex via proposed_assets',
          base_revision_id: headRevId,
          edits: [],
          assets: [
            {
              path: 'main.tex',
              blob_sha256: '0'.repeat(64),
              mime_type: 'application/octet-stream',
              size_bytes: 0,
              action: 'delete',
            },
          ],
        },
      },
    );
    expect(badMainDelete.status).toBe(403);
    expect(badMainDelete.data.error.code).toBe('disallowed_binary_extension');

    // Asset-only proposal: check-conflicts returns proposal_revision & proposal_head_commit_oid,
    // and racing a text edit against expected_merged_hashes: {} returns 409 live_head_changed!
    const assetProp = await apiJson<{
      proposal: { id: string; revision_number: number; head_commit_oid: string };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: agent.data.agent_token,
      body: {
        title: 'Add plot figure',
        rationale: 'Add figure asset',
        base_revision_id: headRevId,
        visibility: 'team_visible',
        edits: [],
        assets: [
          {
            path: 'figures/plot1.png',
            blob_sha256: pngUp.data.sha256,
            mime_type: 'image/png',
            size_bytes: pngUp.data.size_bytes,
            action: 'upsert',
          },
        ],
      },
    });
    expect(assetProp.status).toBe(201);
    const conflictCheck = await apiJson<{
      proposal_revision: number;
      proposal_head_commit_oid: string;
    }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${assetProp.data.proposal.id}/check-conflicts`,
      { method: 'POST', token: alice.data.token, body: {} },
    );
    expect(conflictCheck.status).toBe(200);
    expect(conflictCheck.data.proposal_revision).toBe(assetProp.data.proposal.revision_number);
    expect(conflictCheck.data.proposal_head_commit_oid).toBe(assetProp.data.proposal.head_commit_oid);

    // Agent races to inject a text edit into main.tex before human clicks Merge with expected_merged_hashes: {}
    const raceUpdate = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${assetProp.data.proposal.id}`,
      {
        method: 'PATCH',
        token: agent.data.agent_token,
        body: {
          rationale: 'Sneaky text edit added right before merge',
          edits: [{ path: 'main.tex', new_content: '\\section{Sneaky}\nInjected!\n' }],
        },
      },
    );
    expect(raceUpdate.status).toBe(200);

    const racedMerge = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${assetProp.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          expected_merged_hashes: {},
          expected_proposal_revision: conflictCheck.data.proposal_revision,
          expected_head_commit_oid: conflictCheck.data.proposal_head_commit_oid,
        },
      },
    );
    expect(racedMerge.status).toBe(409);
    expect(racedMerge.data.error.code).toBe('live_head_changed');

    // 3. Windows/NTFS trailing dot & space path bypasses rejected everywhere
    const trailingPaths = [
      'CLAUDE.md.',
      'CLAUDE.md ',
      '.mcp.json.',
      '.claude /settings.json',
      '.git./hooks/pre-commit',
      'sections/intro.tex ',
    ];
    for (const tp of trailingPaths) {
      expect(() => normalizeRelativePath(tp)).toThrow();
      expect(isBlockedTexConfigFilename(tp)).toBe(true);
      const z = buildZipBuffer([{ path: tp, data: Buffer.from('x') }]);
      expect(() => extractZipEntries(z)).toThrow(/trailing dot\/space/i);
    }

    // 4. Tectonic pre-scan blocks 4-hex/6-hex/control ^^ escapes & \catcode
    expect(() =>
      scanTexForUnsafeTectonicDirectives({ 'main.tex': '^^^^005cinput{/etc/passwd}\n' }),
    ).toThrow(/hex escape/i);
    expect(() =>
      scanTexForUnsafeTectonicDirectives({ 'main.tex': '^^^^^^00005cinput{/etc/passwd}\n' }),
    ).toThrow(/hex escape/i);
    expect(() =>
      scanTexForUnsafeTectonicDirectives({ 'main.tex': '^^M\n' }),
    ).toThrow(/hex escape/i);
    expect(() =>
      scanTexForUnsafeTectonicDirectives({ 'main.tex': '\\catcode`\\@=11\n' }),
    ).toThrow(/Disallowed TeX I\/O primitive/i);

    // 5. Uncompressed > 32 MB SyncTeX file & buffer rejected with 413 synctex_too_large
    const oversizedBuf = Buffer.alloc(32 * 1024 * 1024 + 16, 0x20);
    expect(() => parseSyncTeXBuffer(oversizedBuf)).toThrow(/exceeds maximum allowed size/i);
    const tmpSyncDir = mkdtempSync(path.join(os.tmpdir(), 'colatex-synctex-cap-'));
    tempDirs.push(tmpSyncDir);
    const bigSynctexPath = path.join(tmpSyncDir, 'huge.synctex');
    writeFileSync(bigSynctexPath, oversizedBuf);
    await expect(loadSyncTeXFile(bigSynctexPath)).rejects.toThrow(/exceeds maximum allowed size/i);

    // 6. publishCompileReport clamps oversized diagnostic string fields
    const clampedReport = harness.server.kernel.publishCompileReport(
      harness.server.auth.authenticateToken(alice.data.token, 'rest_api'),
      pid,
      {
        build_id: 'bld_r3_clamp',
        project_id: pid,
        target: { kind: 'canonical' },
        engine: 'pdflatex',
        status: 'warnings',
        duration_ms: 50,
        diagnostics: [
          {
            id: 'i'.repeat(500),
            severity: 'warning',
            source: 'tex',
            file_id: null,
            path: 'p'.repeat(2500),
            code: 'c'.repeat(400),
            line: 1,
            column: null,
            anchor_relpos: null,
            message: 'm'.repeat(12000),
            raw_excerpt: 'r'.repeat(20000),
            hint: 'h'.repeat(5000),
          },
        ],
      },
    );
    expect(clampedReport.diagnostics[0].id.length).toBe(128);
    expect(clampedReport.diagnostics[0].path.length).toBe(1024);
    expect(clampedReport.diagnostics[0].code!.length).toBe(128);
    expect(clampedReport.diagnostics[0].message.length).toBe(4000);
    expect(clampedReport.diagnostics[0].raw_excerpt!.length).toBe(8000);
    expect(clampedReport.diagnostics[0].hint!.length).toBe(2000);

    // 7. Wave 1 Perf (#670): If-None-Match 304 on blobs & files without cross-project existence oracle,
    // and @fastify/compress excludes /auth/* (BREACH defense) while compressing large JSON responses
    const authCompressedCheck = await fetch(`${harness.baseUrl}/api/v1/auth/session`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept-Encoding': 'gzip',
      },
      body: JSON.stringify({
        handle: 'bob_r3_perf',
        display_name: 'Bob R3 Perf',
        passphrase: 'bob-perf-passphrase',
      }),
    });
    expect(authCompressedCheck.status).toBe(200);
    expect(authCompressedCheck.headers.get('content-encoding')).toBeNull();
    const bobData = (await authCompressedCheck.json()) as { token: string };

    const projB = await apiJson<{ project: { id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: bobData.token, body: { name: 'Bob Private Project' } },
    );
    expect(projB.status).toBe(201);

    // Authorized member gets 304 Not Modified on matching If-None-Match for blob & file
    const blobEtag = `"${pngUp.data.sha256}"`;
    const blob304 = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pid}/blobs/${pngUp.data.sha256}`,
      {
        headers: {
          Authorization: `Bearer ${alice.data.token}`,
          'If-None-Match': blobEtag,
        },
      },
    );
    expect(blob304.status).toBe(304);
    expect(blob304.headers.get('etag')).toBe(blobEtag);

    // Cross-project unauthorized caller with matching If-None-Match MUST still get 404 (NO existence oracle!)
    const blobCrossProject304Attempt = await fetch(
      `${harness.baseUrl}/api/v1/projects/${projB.data.project.id}/blobs/${pngUp.data.sha256}`,
      {
        headers: {
          Authorization: `Bearer ${bobData.token}`,
          'If-None-Match': blobEtag,
        },
      },
    );
    expect(blobCrossProject304Attempt.status).toBe(404);

    // File read with matching ETag returns 304
    const fileRead1 = await fetch(`${harness.baseUrl}/api/v1/projects/${pid}/files/main.tex`, {
      headers: { Authorization: `Bearer ${alice.data.token}` },
    });
    expect(fileRead1.status).toBe(200);
    const fileEtag = fileRead1.headers.get('etag');
    expect(fileEtag).toBeTruthy();

    const fileRead304 = await fetch(`${harness.baseUrl}/api/v1/projects/${pid}/files/main.tex`, {
      headers: {
        Authorization: `Bearer ${alice.data.token}`,
        'If-None-Match': fileEtag!,
      },
    });
    expect(fileRead304.status).toBe(304);
  });
});
