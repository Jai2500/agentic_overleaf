import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isEntrypointMainModule } from '../src/index.js';
import { apiJson, startTestServer, type TestHarness } from './helpers.js';

describe('Auth, RBAC, Projects, Files, Blobs, Revisions & Provenance', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await startTestServer();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it('authenticates humans via HttpOnly cookie + bearer token, seeds projects in Yjs & Git, and joins via invite code', async () => {
    // 1. Alice signs in
    const aliceRes = await apiJson<{ principal: { id: string; handle: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: { handle: 'alice', display_name: 'Alice Chen' },
      },
    );
    expect(aliceRes.status).toBe(200);
    expect(aliceRes.data.token).toMatch(/^colatex_ses_/);
    const setCookie = aliceRes.headers.get('set-cookie') ?? '';
    expect(setCookie).toContain('colatex_session=');
    expect(setCookie.toLowerCase()).toContain('httponly');

    // Verify GET /auth/me via cookie
    const cookieHeader = setCookie.split(';')[0];
    const meRes = await apiJson<{ principal: { id: string; handle: string } }>(
      harness.baseUrl,
      '/api/v1/auth/me',
      { cookie: cookieHeader },
    );
    expect(meRes.status).toBe(200);
    expect(meRes.data.principal.handle).toBe('alice');

    // 2. Create project -> auto-seeds main.tex & refs.bib in both Yjs & Bare Git
    const projRes = await apiJson<{ project: { id: string; invite_code: string; head_revision_id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      {
        method: 'POST',
        token: aliceRes.data.token,
        body: { name: 'NeurIPS Paper', template: 'neurips' },
      },
    );
    expect(projRes.status).toBe(201);
    const projectId = projRes.data.project.id;
    expect(projRes.data.project.invite_code).toMatch(/^inv_/);
    expect(projRes.data.project.head_revision_id).toMatch(/^rev_/);

    // Check manifest & files in Yjs and Git
    const manifestRes = await apiJson<{
      files: Array<{ id: string; path: string }>;
      head_commit_oid: string;
    }>(harness.baseUrl, `/api/v1/projects/${projectId}/manifest`, {
      token: aliceRes.data.token,
    });
    expect(manifestRes.status).toBe(200);
    const filePaths = manifestRes.data.files.map((f) => f.path).sort();
    expect(filePaths).toEqual(['main.tex', 'refs.bib']);
    expect(manifestRes.data.head_commit_oid).toMatch(/^[0-9a-f]{40}$/);

    // Verify live Yjs content matches seeded LaTeX
    const mainFile = manifestRes.data.files.find((f) => f.path === 'main.tex')!;
    const yjsText = harness.server.crdt.getFileText(projectId, mainFile.id);
    expect(yjsText).toContain('\\section{Introduction}');
    expect(yjsText).toContain('\\cite{vaswani2017attention}');

    // 3. Bob signs in and joins via invite code
    const bobRes = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: {
          handle: 'bob',
          display_name: 'Bob Smith',
          invite_code: projRes.data.project.invite_code,
        },
      },
    );
    expect(bobRes.status).toBe(200);

    const bobProjects = await apiJson<{ projects: Array<{ id: string }> }>(
      harness.baseUrl,
      '/api/v1/projects',
      { token: bobRes.data.token },
    );
    expect(bobProjects.data.projects.map((p) => p.id)).toContain(projectId);

    // 4. Create, rename, and delete a file
    const createdFile = await apiJson<{ file: { id: string; path: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${projectId}/files`,
      {
        method: 'POST',
        token: bobRes.data.token,
        body: {
          path: 'sections/related.tex',
          initial_content: '\\section{Related Work}\nPrior systems exist.\n',
        },
      },
    );
    expect(createdFile.status).toBe(201);
    const relId = createdFile.data.file.id;

    const renamed = await apiJson<{ file: { path: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${projectId}/files/${relId}`,
      {
        method: 'PATCH',
        token: bobRes.data.token,
        body: { new_path: 'sections/02-related.tex' },
      },
    );
    expect(renamed.status).toBe(200);
    expect(renamed.data.file.path).toBe('sections/02-related.tex');

    // 5. Upload & download content-addressed binary blob with immutable Cache-Control
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const uploadRes = await apiJson<{ sha256: string; size_bytes: number; url: string }>(
      harness.baseUrl,
      `/api/v1/projects/${projectId}/blobs`,
      {
        method: 'POST',
        token: aliceRes.data.token,
        body: pngBytes,
        headers: { 'Content-Type': 'image/png' },
      },
    );
    expect(uploadRes.status).toBe(201);
    expect(uploadRes.data.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(uploadRes.data.size_bytes).toBe(pngBytes.length);

    const blobResp = await fetch(`${harness.baseUrl}${uploadRes.data.url}`, {
      headers: { Authorization: `Bearer ${aliceRes.data.token}` },
    });
    expect(blobResp.status).toBe(200);
    expect(blobResp.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
    const downloaded = Buffer.from(await blobResp.arrayBuffer());
    expect(downloaded.equals(pngBytes)).toBe(true);

    // 6. Create manual checkpoint, diff revisions, and restore
    const rev1 = projRes.data.project.head_revision_id;
    const rev2Res = await apiJson<{ revision: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${projectId}/revisions`,
      {
        method: 'POST',
        token: aliceRes.data.token,
        body: { label: 'Added related work' },
      },
    );
    expect(rev2Res.status).toBe(201);
    const rev2 = rev2Res.data.revision.id;

    const diffRes = await apiJson<{ files: Array<{ path: string; additions: number }> }>(
      harness.baseUrl,
      `/api/v1/projects/${projectId}/revisions/${rev1}...${rev2}`,
      { token: aliceRes.data.token },
    );
    expect(diffRes.status).toBe(200);
    expect(diffRes.data.files.some((f) => f.path === 'sections/02-related.tex')).toBe(true);

    const delRes = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${projectId}/files/${relId}`,
      { method: 'DELETE', token: aliceRes.data.token },
    );
    expect(delRes.status).toBe(204);
  });

  it('enforces RBAC intersection, path deny_paths, human-only gates, pause kill-switch (423), and audit logging', async () => {
    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice', display_name: 'Alice' } },
    );
    const proj = await apiJson<{ project: { id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'RBAC Paper' } },
    );
    const pid = proj.data.project.id;

    // Register observer agent and proposer agent with deny_paths=['refs.bib']
    const obsAgent = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'obs-bot', display_name: 'Observer Bot', capability: 'observer' },
      },
    );
    expect(obsAgent.status).toBe(201);
    expect(obsAgent.data.agent_token).toMatch(/^colatex_agt_/);

    const propAgent = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          handle: 'writer-bot',
          display_name: 'Writer Bot',
          capability: 'proposer',
          harness_hint: 'claude-code',
          scope: { allow_paths: ['**'], deny_paths: ['refs.bib'] },
        },
      },
    );
    expect(propAgent.status).toBe(201);

    // Observer cannot create proposal (403)
    const obsAttempt = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: obsAgent.data.agent_token,
        body: {
          title: 'Unauthorized edit',
          rationale: 'Testing observer RBAC gate',
          edits: [{ path: 'main.tex', new_content: 'hi' }],
        },
      },
    );
    expect(obsAttempt.status).toBe(403);
    expect(obsAttempt.data.error.code).toBe('insufficient_capability');

    // Proposer cannot edit denied path refs.bib (403 path_scope_denied)
    const denyPathAttempt = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: propAgent.data.agent_token,
        body: {
          title: 'Touch denied bib',
          rationale: 'Trying to edit refs.bib',
          edits: [{ path: 'refs.bib', new_content: '@article{x, title={X}}' }],
        },
      },
    );
    expect(denyPathAttempt.status).toBe(403);
    expect(denyPathAttempt.data.error.code).toBe('path_scope_denied');

    // Proposer creates valid proposal on main.tex
    const headRevId = harness.server.sqlite.getProjectById(pid)!.head_revision_id!;
    const validProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: propAgent.data.agent_token,
        body: {
          title: 'Clarify method',
          rationale: 'Improves method clarity for readers',
          base_revision_id: headRevId,
          edits: [{ path: 'main.tex', new_content: '\\section{Method}\nClearer formulation.\n' }],
        },
      },
    );
    expect(validProp.status).toBe(201);

    // Agent CANNOT merge its own proposal (403 human_only_action)
    const agentMergeAttempt = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${validProp.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: propAgent.data.agent_token,
        body: {},
      },
    );
    expect(agentMergeAttempt.status).toBe(403);
    expect(agentMergeAttempt.data.error.code).toBe('human_only_action');

    // Per-agent pause -> 423 Locked on write
    const pauseAgent = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents/${propAgent.data.principal.id}`,
      {
        method: 'PATCH',
        token: alice.data.token,
        body: { status: 'paused' },
      },
    );
    expect(pauseAgent.status).toBe(200);

    const pausedWrite = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: propAgent.data.agent_token,
        body: {
          title: 'Should be locked',
          rationale: 'Agent is paused',
          edits: [{ path: 'main.tex', new_content: 'locked' }],
        },
      },
    );
    expect(pausedWrite.status).toBe(423);
    expect(pausedWrite.data.error.code).toBe('agent_paused');

    // Resume agent, then test global project agents_paused kill-switch -> 423 Locked
    await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents/${propAgent.data.principal.id}`,
      { method: 'PATCH', token: alice.data.token, body: { status: 'active' } },
    );
    await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/policy`, {
      method: 'PATCH',
      token: alice.data.token,
      body: { agents_paused: true },
    });

    const globalPausedWrite = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: propAgent.data.agent_token,
        body: {
          title: 'Globally paused',
          rationale: 'Project paused',
          edits: [{ path: 'main.tex', new_content: 'paused' }],
        },
      },
    );
    expect(globalPausedWrite.status).toBe(423);
    expect(globalPausedWrite.data.error.code).toBe('agents_paused');

    // Verify immutable audit_events recorded allowed and denied events
    const auditRes = await apiJson<{ events: Array<{ action: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/audit`,
      { token: alice.data.token },
    );
    expect(auditRes.status).toBe(200);
    const actions = auditRes.data.events.map((e) => e.action);
    expect(actions).toContain('proposal.create');
    expect(actions).toContain('denied.human_only.proposal.merge');
    expect(actions).toContain('denied.paused.proposal.create');

    // Verify provenance report
    const provRes = await apiJson<{
      summary: { total_revisions: number; agents_involved: Array<{ handle: string }> };
      disclosure_latex: string;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/provenance`, {
      token: alice.data.token,
    });
    expect(provRes.status).toBe(200);
    expect(provRes.data.summary.total_revisions).toBeGreaterThanOrEqual(1);
    expect(provRes.data.disclosure_latex).toContain('\\paragraph{AI Assistance Disclosure.}');
  });

  it('allows proposer agents to upload binary figure blobs and upsert binary files while still blocking direct text file creation/mutation', async () => {
    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice', display_name: 'Alice' } },
    );
    const proj = await apiJson<{ project: { id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'Figures Paper' } },
    );
    const pid = proj.data.project.id;

    const plotAgent = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          handle: 'plot-bot',
          display_name: 'Plot Bot',
          capability: 'proposer',
          scope: { allow_paths: ['**'], deny_paths: ['secret/**'] },
        },
      },
    );
    const revAgent = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          handle: 'rev-bot',
          display_name: 'Reviewer Bot',
          capability: 'reviewer',
        },
      },
    );

    // 1. Reviewer agent cannot upload blobs (403)
    const revUpload = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/blobs`,
      {
        method: 'POST',
        token: revAgent.data.agent_token,
        body: Buffer.from('%PDF-1.4\nplot v1\n'),
        headers: { 'Content-Type': 'application/pdf' },
      },
    );
    expect(revUpload.status).toBe(403);
    expect(revUpload.data.error.code).toBe('insufficient_capability');

    // 2. Proposer agent uploads PDF plot v1 and registers figures/plot.pdf
    const pdfV1 = Buffer.from('%PDF-1.4\nplot v1\n');
    const up1 = await apiJson<{ sha256: string; size_bytes: number }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/blobs`,
      {
        method: 'POST',
        token: plotAgent.data.agent_token,
        body: pdfV1,
        headers: { 'Content-Type': 'application/pdf' },
      },
    );
    expect(up1.status).toBe(201);
    expect(up1.data.sha256).toMatch(/^[0-9a-f]{64}$/);

    const reg1 = await apiJson<{ file: { id: string; path: string; blob_sha256: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      {
        method: 'POST',
        token: plotAgent.data.agent_token,
        body: {
          path: 'figures/plot.pdf',
          kind: 'binary',
          mime_type: 'application/pdf',
          blob_sha256: up1.data.sha256,
          size_bytes: up1.data.size_bytes,
        },
      },
    );
    expect(reg1.status).toBe(201);
    expect(reg1.data.file.path).toBe('figures/plot.pdf');
    expect(reg1.data.file.blob_sha256).toBe(up1.data.sha256);

    // 3. Proposer agent CANNOT overwrite an existing canonical binary figure directly (403 human_only_action),
    // while human co-editor (Alice) CAN update figures/plot.pdf smoothly (same file id, new blob_sha256, BlobStore size).
    const pdfV2 = Buffer.from('%PDF-1.4\nplot v2 regenerated\n');
    const up2 = await apiJson<{ sha256: string; size_bytes: number }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/blobs`,
      {
        method: 'POST',
        token: plotAgent.data.agent_token,
        body: pdfV2,
        headers: { 'Content-Type': 'application/pdf' },
      },
    );
    expect(up2.status).toBe(201);

    const agentOverwrite = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      {
        method: 'POST',
        token: plotAgent.data.agent_token,
        body: {
          path: 'figures/plot.pdf',
          kind: 'binary',
          mime_type: 'application/pdf',
          blob_sha256: up2.data.sha256,
          size_bytes: up2.data.size_bytes,
        },
      },
    );
    expect(agentOverwrite.status).toBe(403);
    expect(agentOverwrite.data.error.code).toBe('human_only_action');

    const reg2 = await apiJson<{ file: { id: string; blob_sha256: string; size_bytes: number } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          path: 'figures/plot.pdf',
          kind: 'binary',
          mime_type: 'application/pdf',
          blob_sha256: up2.data.sha256,
          size_bytes: 999999,
        },
      },
    );
    expect(reg2.status).toBe(201);
    expect(reg2.data.file.id).toBe(reg1.data.file.id);
    expect(reg2.data.file.blob_sha256).toBe(up2.data.sha256);
    expect(reg2.data.file.size_bytes).toBe(pdfV2.length);

    // 4. Denied path scope is still enforced for binary uploads (`403 path_scope_denied`)
    const deniedFig = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      {
        method: 'POST',
        token: plotAgent.data.agent_token,
        body: {
          path: 'secret/plot.pdf',
          kind: 'binary',
          mime_type: 'application/pdf',
          blob_sha256: up2.data.sha256,
          size_bytes: up2.data.size_bytes,
        },
      },
    );
    expect(deniedFig.status).toBe(403);
    expect(deniedFig.data.error.code).toBe('path_scope_denied');

    // 5. Proposer agent is STILL rejected (403 human_only_action) from creating text files directly
    const directTex = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      {
        method: 'POST',
        token: plotAgent.data.agent_token,
        body: {
          path: 'sections/direct.tex',
          kind: 'text',
          initial_content: 'Should never bypass proposals',
        },
      },
    );
    expect(directTex.status).toBe(403);
    expect(directTex.data.error.code).toBe('human_only_action');

    // 6. Proposer agent CANNOT overwrite or register `.tex` file `main.tex` as kind='binary' (403 disallowed_binary_extension)
    const clobberMain = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      {
        method: 'POST',
        token: plotAgent.data.agent_token,
        body: {
          path: 'main.tex',
          kind: 'binary',
          mime_type: 'application/octet-stream',
          blob_sha256: up2.data.sha256,
          size_bytes: up2.data.size_bytes,
        },
      },
    );
    expect(clobberMain.status).toBe(403);
    expect(clobberMain.data.error.code).toBe('disallowed_binary_extension');
  });

  it('supports customizable agent identity (display_name, avatar_color, avatar_url, harness_hint) on register and live PATCH updates with agent.updated broadcast', async () => {
    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice', display_name: 'Alice Chen' } },
    );
    const proj = await apiJson<{ project: { id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'Custom Identity Paper' } },
    );
    const pid = proj.data.project.id;

    // Reject unsafe avatar_url schemes (e.g. javascript:)
    const badAvatar = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          handle: 'unsafe-bot',
          display_name: 'Unsafe Bot',
          avatar_url: 'javascript:alert(1)',
        },
      },
    );
    expect(badAvatar.status).toBe(400);
    expect(badAvatar.data.error.code).toBe('invalid_avatar_url');

    // Register agent with custom avatar_color and emoji avatar_url
    const reg = await apiJson<{
      principal: {
        id: string;
        display_name: string;
        avatar_color: string;
        avatar_url: string | null;
        harness_hint: string | null;
        role_tag: string | null;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/agents`, {
      method: 'POST',
      token: alice.data.token,
      body: {
        handle: 'claude-coauthor',
        display_name: 'Claude Co-Author',
        role_tag: 'co-author',
        capability: 'proposer',
        harness_hint: 'claude-code',
        avatar_color: '#D97757',
        avatar_url: 'emoji:🤖',
      },
    });
    expect(reg.status).toBe(201);
    expect(reg.data.principal.display_name).toBe('Claude Co-Author');
    expect(reg.data.principal.avatar_color).toBe('#D97757');
    expect(reg.data.principal.avatar_url).toBe('emoji:🤖');
    expect(reg.data.principal.harness_hint).toBe('claude-code');
    const agentId = reg.data.principal.id;

    // Subscribe to Event Bus and live-update identity via PATCH /agents/:agentId
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = harness.server.eventBus.subscribe(pid, (ev) => {
      events.push({ type: ev.type, payload: ev.payload });
    });

    try {
      const updated = await apiJson<{
        principal: {
          display_name: string;
          avatar_color: string;
          avatar_url: string | null;
          harness_hint: string | null;
          role_tag: string | null;
        };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/agents/${agentId}`, {
        method: 'PATCH',
        token: alice.data.token,
        body: {
          display_name: 'Claude Methods Specialist',
          avatar_color: '#4F46E5',
          avatar_url: 'https://example.org/claude-avatar.png',
          role_tag: 'reviewer',
          harness_hint: 'antigravity',
        },
      });
      expect(updated.status).toBe(200);
      expect(updated.data.principal.display_name).toBe('Claude Methods Specialist');
      expect(updated.data.principal.avatar_color).toBe('#4F46E5');
      expect(updated.data.principal.avatar_url).toBe('https://example.org/claude-avatar.png');
      expect(updated.data.principal.role_tag).toBe('reviewer');
      expect(updated.data.principal.harness_hint).toBe('antigravity');

      // Verify manifest returns the hydrated updated identity
      const manifest = await apiJson<{
        principals: Array<{ id: string; display_name: string; avatar_color: string; avatar_url?: string | null }>;
      }>(harness.baseUrl, `/api/v1/projects/${pid}/manifest`, { token: alice.data.token });
      const found = manifest.data.principals.find((p) => p.id === agentId);
      expect(found?.display_name).toBe('Claude Methods Specialist');
      expect(found?.avatar_color).toBe('#4F46E5');
      expect(found?.avatar_url).toBe('https://example.org/claude-avatar.png');

      // Verify `agent.updated` was broadcast on the Event Bus
      const ev = events.find((e) => e.type === 'agent.updated' && e.payload.agent_id === agentId);
      expect(ev).toBeDefined();
      expect(ev?.payload.display_name).toBe('Claude Methods Specialist');
      expect(ev?.payload.avatar_url).toBe('https://example.org/claude-avatar.png');
    } finally {
      unsubscribe();
    }
  });

  it('revokes session tokens and clears HttpOnly cookie on POST /auth/logout, and supports external invite joining for new & existing users (including full invite URLs)', async () => {
    // 1. Alice signs in and creates a project
    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice', display_name: 'Alice Chen' } },
    );
    expect(alice.status).toBe(200);
    const aliceCookie = (alice.headers.get('set-cookie') ?? '').split(';')[0];

    const proj = await apiJson<{ project: { id: string; invite_code: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'External Co-Author Paper' } },
    );
    expect(proj.status).toBe(201);
    const pid = proj.data.project.id;
    const inviteCode = proj.data.project.invite_code;
    expect(inviteCode).toMatch(/^inv_/);

    // Verify GET /manifest includes project.invite_code for humans
    const aliceManifest = await apiJson<{ project: { invite_code?: string }; invite_code?: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: alice.data.token },
    );
    expect(aliceManifest.status).toBe(200);
    expect(aliceManifest.data.project.invite_code).toBe(inviteCode);
    expect(aliceManifest.data.invite_code).toBe(inviteCode);

    // 2. Logout revokes session token and clears cookie -> subsequent GET /auth/me returns 401
    const logoutRes = await apiJson<{ ok: boolean }>(
      harness.baseUrl,
      '/api/v1/auth/logout',
      { method: 'POST', token: alice.data.token, cookie: aliceCookie },
    );
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.data.ok).toBe(true);
    const clearedCookie = logoutRes.headers.get('set-cookie') ?? '';
    expect(clearedCookie).toContain('colatex_session=;');

    const meAfterBearer = await apiJson(harness.baseUrl, '/api/v1/auth/me', {
      token: alice.data.token,
    });
    expect(meAfterBearer.status).toBe(401);

    const meAfterCookie = await apiJson(harness.baseUrl, '/api/v1/auth/me', {
      cookie: aliceCookie,
    });
    expect(meAfterCookie.status).toBe(401);

    // Logout while already signed out still succeeds cleanly
    const logoutAgain = await apiJson<{ ok: boolean }>(
      harness.baseUrl,
      '/api/v1/auth/logout',
      { method: 'POST' },
    );
    expect(logoutAgain.status).toBe(200);
    expect(logoutAgain.data.ok).toBe(true);

    // 3. Brand-new external user (Carol) signs in with full invite URL pasted into invite_code
    const fullInviteUrl = `https://paper-lab.trycloudflare.com/?project=${pid}&invite=${inviteCode}`;
    const carol = await apiJson<{
      principal: { id: string };
      token: string;
      joined_project_id?: string;
    }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'carol', display_name: 'Carol Wu', invite_code: fullInviteUrl },
    });
    expect(carol.status).toBe(200);
    expect(carol.data.joined_project_id).toBe(pid);

    const carolManifest = await apiJson<{ project: { id: string; invite_code?: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: carol.data.token },
    );
    expect(carolManifest.status).toBe(200);
    expect(carolManifest.data.project.id).toBe(pid);
    // Invite code is strictly owner-only (redacted to '' for non-owner editors)
    expect(carolManifest.data.project.invite_code).toBe('');

    // 4. Already-existing passphrase-protected user (Dave) signs in first (NOT a member yet), then signs in again with invite_code
    const daveInit = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: { handle: 'dave', display_name: 'Dave Patel', passphrase: 'dave-passphrase-123' },
      },
    );
    expect(daveInit.status).toBe(200);
    const daveDenied = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/manifest`, {
      token: daveInit.data.token,
    });
    expect(daveDenied.status).toBe(404);

    // Dave signs in again with his passphrase and invite_code -> joins existing project cleanly!
    const daveRejoin = await apiJson<{ token: string; joined_project_id?: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: {
          handle: 'dave',
          display_name: 'Dave Patel',
          passphrase: 'dave-passphrase-123',
          invite_code: `  ${inviteCode}  `,
        },
      },
    );
    expect(daveRejoin.status).toBe(200);
    expect(daveRejoin.data.joined_project_id).toBe(pid);

    const daveManifest = await apiJson<{ project: { id: string; invite_code?: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: daveRejoin.data.token },
    );
    expect(daveManifest.status).toBe(200);
    // Invite code is strictly owner-only (redacted to '' for non-owner editors)
    expect(daveManifest.data.project.invite_code).toBe('');

    // 5. External user (Eve) joins via POST /projects/join pasting a full invite URL
    const eve = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'eve', display_name: 'Eve Lin' },
    });
    const eveJoin = await apiJson<{ project: { id: string; invite_code: string } }>(
      harness.baseUrl,
      '/api/v1/projects/join',
      {
        method: 'POST',
        token: eve.data.token,
        body: { invite_code: fullInviteUrl },
      },
    );
    expect(eveJoin.status).toBe(200);
    expect(eveJoin.data.project.id).toBe(pid);
  });

  it('allows reusing an agent @handle after revoking access while preserving revoked provenance and blocking active/paused duplicates', async () => {
    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice', display_name: 'Alice Chen' } },
    );
    expect(alice.status).toBe(200);

    const proj = await apiJson<{ project: { id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'Handle Reuse Paper' } },
    );
    expect(proj.status).toBe(201);
    const pid = proj.data.project.id;

    // 1. Register @claude-co-author
    const first = await apiJson<{
      principal: { id: string; handle: string; display_name: string; status: string };
      agent_token: string;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/agents`, {
      method: 'POST',
      token: alice.data.token,
      body: {
        handle: 'claude-co-author',
        display_name: 'Claude Co-Author v1',
        capability: 'proposer',
        harness_hint: 'claude-code',
      },
    });
    expect(first.status).toBe(201);
    expect(first.data.principal.handle).toBe('claude-co-author');
    expect(first.data.principal.status).toBe('active');

    // 2. Duplicate while active -> 409 handle_already_exists (including case-insensitive)
    const dupActive = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          handle: 'Claude-Co-Author',
          display_name: 'Duplicate Active',
          capability: 'reviewer',
        },
      },
    );
    expect(dupActive.status).toBe(409);
    expect(dupActive.data.error.code).toBe('handle_already_exists');

    // 3. Pause agent -> duplicate while paused MUST still return 409 handle_already_exists
    const paused = await apiJson<{ principal: { status: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents/${first.data.principal.id}`,
      {
        method: 'PATCH',
        token: alice.data.token,
        body: { status: 'paused' },
      },
    );
    expect(paused.status).toBe(200);
    expect(paused.data.principal.status).toBe('paused');

    const dupPaused = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          handle: 'claude-co-author',
          display_name: 'Duplicate Paused',
          capability: 'reviewer',
        },
      },
    );
    expect(dupPaused.status).toBe(409);
    expect(dupPaused.data.error.code).toBe('handle_already_exists');

    // 4. Revoke first agent
    const revoked = await apiJson<{ principal: { status: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents/${first.data.principal.id}`,
      {
        method: 'PATCH',
        token: alice.data.token,
        body: { status: 'revoked' },
      },
    );
    expect(revoked.status).toBe(200);
    expect(revoked.data.principal.status).toBe('revoked');

    // Old token is rejected
    const oldTokenMe = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      '/api/v1/auth/me',
      { token: first.data.agent_token },
    );
    expect(oldTokenMe.status).toBe(401);

    // 5. Re-register @claude-co-author -> succeeds (201) with new principal ID & token
    const second = await apiJson<{
      principal: { id: string; handle: string; display_name: string; status: string };
      agent_token: string;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/agents`, {
      method: 'POST',
      token: alice.data.token,
      body: {
        handle: 'claude-co-author',
        display_name: 'Claude Co-Author v2',
        capability: 'proposer',
        harness_hint: 'claude-code',
      },
    });
    expect(second.status).toBe(201);
    expect(second.data.principal.id).not.toBe(first.data.principal.id);
    expect(second.data.agent_token).not.toBe(first.data.agent_token);
    expect(second.data.principal.handle).toBe('claude-co-author');
    expect(second.data.principal.status).toBe('active');

    // New token authenticates cleanly
    const newTokenMe = await apiJson<{ principal: { id: string; handle: string } }>(
      harness.baseUrl,
      '/api/v1/auth/me',
      { token: second.data.agent_token },
    );
    expect(newTokenMe.status).toBe(200);
    expect(newTokenMe.data.principal.id).toBe(second.data.principal.id);

    // Handle lookup prefers the new active agent; old revoked principal remains queryable by ID for provenance
    const resolvedByHandle = harness.server.sqlite.getAgentByProjectAndHandle(
      pid,
      'claude-co-author',
    );
    expect(resolvedByHandle?.id).toBe(second.data.principal.id);

    const oldRow = harness.server.sqlite.getPrincipalById(first.data.principal.id);
    expect(oldRow).not.toBeNull();
    expect(oldRow?.status).toBe('revoked');
    expect(oldRow?.display_name).toBe('Claude Co-Author v1');

    // Attempting to reactivate the old revoked principal -> 409 agent_revoked_immutable
    const reactivateConflict = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents/${first.data.principal.id}`,
      {
        method: 'PATCH',
        token: alice.data.token,
        body: { status: 'active' },
      },
    );
    expect(reactivateConflict.status).toBe(409);
    expect(reactivateConflict.data.error.code).toBe('agent_revoked_immutable');
  });

  it('enforces role-based sharing invites (editor/commenter/viewer), strict owner-only invite visibility & member management, human RBAC matrix, and Yjs read-only', async () => {
    // 1. Alice (Owner) creates a project -> receives 3 distinct role invite links
    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'rb_alice', display_name: 'Alice Owner' } },
    );
    const proj = await apiJson<{ project: { id: string; invite_code: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'Role Sharing Paper' } },
    );
    const pid = proj.data.project.id;

    const ownerManifest = await apiJson<{
      project: { id: string; invite_code: string };
      current_user_role: string;
      members: Array<{ principal_id: string; role: string; handle: string }>;
      role_invites: { editor: string; commenter: string; viewer: string } | null;
      files: Array<{ id: string; path: string }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/manifest`, { token: alice.data.token });
    expect(ownerManifest.status).toBe(200);
    expect(ownerManifest.data.current_user_role).toBe('owner');
    expect(ownerManifest.data.role_invites).not.toBeNull();
    const invites = ownerManifest.data.role_invites!;
    expect(invites.editor).toMatch(/^inv_/);
    expect(invites.commenter).toMatch(/^inv_/);
    expect(invites.viewer).toMatch(/^inv_/);
    expect(new Set([invites.editor, invites.commenter, invites.viewer]).size).toBe(3);
    expect(ownerManifest.data.project.invite_code).toBe(invites.editor);
    const mainFile = ownerManifest.data.files.find((f) => f.path === 'main.tex')!;

    // 2. Join via viewer, commenter, and editor links
    const viewerUser = await apiJson<{ principal: { id: string }; token: string; joined_project_id: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: { handle: 'rb_viewer', display_name: 'Victor Viewer', invite_code: invites.viewer },
      },
    );
    expect(viewerUser.status).toBe(200);
    expect(viewerUser.data.joined_project_id).toBe(pid);

    const commenterUser = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'rb_commenter', display_name: 'Clara Reviewer' } },
    );
    const joinCommenter = await apiJson<{ project: { id: string; invite_code: string } }>(
      harness.baseUrl,
      '/api/v1/projects/join',
      { method: 'POST', token: commenterUser.data.token, body: { invite_code: invites.commenter } },
    );
    expect(joinCommenter.status).toBe(200);
    expect(joinCommenter.data.project.invite_code).toBe(''); // redacted on join!

    const editorUser = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'rb_editor', display_name: 'Eddie Editor' } },
    );
    const joinEditor = await apiJson<{ project: { id: string; invite_code: string } }>(
      harness.baseUrl,
      '/api/v1/projects/join',
      { method: 'POST', token: editorUser.data.token, body: { invite_code: invites.editor } },
    );
    expect(joinEditor.status).toBe(200);
    expect(joinEditor.data.project.invite_code).toBe(''); // redacted from non-owners!

    // Joining with a lower-role link NEVER downgrades an existing owner or editor!
    await apiJson(harness.baseUrl, '/api/v1/projects/join', {
      method: 'POST',
      token: alice.data.token,
      body: { invite_code: invites.viewer },
    });
    await apiJson(harness.baseUrl, '/api/v1/projects/join', {
      method: 'POST',
      token: editorUser.data.token,
      body: { invite_code: invites.viewer },
    });
    expect(harness.server.sqlite.getProjectMember(pid, alice.data.principal.id)?.role).toBe('owner');
    expect(harness.server.sqlite.getProjectMember(pid, editorUser.data.principal.id)?.role).toBe('editor');

    // Non-owners (even editor!) see redacted invite_code: '' and role_invites: null on manifest, /members, and /projects
    for (const [label, tok, expectedRole] of [
      ['editor', editorUser.data.token, 'editor'],
      ['commenter', commenterUser.data.token, 'commenter'],
      ['viewer', viewerUser.data.token, 'viewer'],
    ] as const) {
      const man = await apiJson<{
        current_user_role: string;
        role_invites: unknown;
        invite_code?: string;
        project: { invite_code: string };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/manifest`, { token: tok });
      expect(man.status, label).toBe(200);
      expect(man.data.current_user_role, label).toBe(expectedRole);
      expect(man.data.role_invites, label).toBeNull();
      expect(man.data.invite_code, label).toBeUndefined();
      expect(man.data.project.invite_code, label).toBe('');

      const listRes = await apiJson<{ projects: Array<{ id: string; invite_code: string }> }>(
        harness.baseUrl,
        '/api/v1/projects',
        { token: tok },
      );
      expect(listRes.data.projects.find((p) => p.id === pid)?.invite_code, label).toBe('');

      const memRes = await apiJson<{ current_user_role: string; role_invites: unknown }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/members`,
        { token: tok },
      );
      expect(memRes.status, label).toBe(200);
      expect(memRes.data.current_user_role, label).toBe(expectedRole);
      expect(memRes.data.role_invites, label).toBeNull();
    }

    // 3. Human RBAC matrix
    const rev0 = harness.server.sqlite.getProjectById(pid)!.head_revision_id!;
    // Editor creates a proposal & registers an agent -> 201
    const edProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: editorUser.data.token,
        body: {
          title: 'Editor Proposal',
          rationale: 'Valid co-author proposal',
          base_revision_id: rev0,
          edits: [{ path: 'ed_note.tex', new_content: 'Hello from editor\n' }],
        },
      },
    );
    expect(edProp.status).toBe(201);

    const edAgent = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: editorUser.data.token,
        body: { handle: 'ed-helper', display_name: 'Ed Helper', capability: 'proposer' },
      },
    );
    expect(edAgent.status).toBe(201);

    // Editor CANNOT rotate invites, change member roles, remove members, or mutate project policy -> 403
    expect(
      (
        await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/invites/rotate`, {
          method: 'POST',
          token: editorUser.data.token,
          body: { role: 'viewer' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(
          harness.baseUrl,
          `/api/v1/projects/${pid}/members/${viewerUser.data.principal.id}`,
          { method: 'PATCH', token: editorUser.data.token, body: { role: 'commenter' } },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/policy`, {
          method: 'PATCH',
          token: editorUser.data.token,
          body: { agents_paused: true },
        })
      ).status,
    ).toBe(403);

    // Viewer gets 403 on comments, discussions, file create, proposals, merge, agent register
    expect(
      (
        await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/comments`, {
          method: 'POST',
          token: viewerUser.data.token,
          body: {
            file_id: mainFile.id,
            quote_selector: { exact: 'documentclass' },
            fallback_start_line: 1,
            fallback_end_line: 1,
            body_md: 'Viewer blocked comment',
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, {
          method: 'POST',
          token: viewerUser.data.token,
          body: { title: 'Viewer blocked discussion' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/files`, {
          method: 'POST',
          token: viewerUser.data.token,
          body: { path: 'v.tex', initial_content: 'no' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
          method: 'POST',
          token: viewerUser.data.token,
          body: {
            title: 'Viewer prop',
            rationale: 'No',
            edits: [{ path: 'v.tex', new_content: 'no' }],
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${edProp.data.proposal.id}/merge`, {
          method: 'POST',
          token: viewerUser.data.token,
          body: {},
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/agents`, {
          method: 'POST',
          token: viewerUser.data.token,
          body: { handle: 'v-bot', display_name: 'V Bot', capability: 'observer' },
        })
      ).status,
    ).toBe(403);

    // Commenter (Reviewer) CAN comment & post discussions, gets 403 on file create, proposals, merge, agent register
    const revComment = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/comments`, {
      method: 'POST',
      token: commenterUser.data.token,
      body: {
        file_id: mainFile.id,
        quote_selector: { exact: 'documentclass' },
        fallback_start_line: 1,
        fallback_end_line: 1,
        body_md: 'Reviewer feedback',
      },
    });
    expect(revComment.status).toBe(201);
    const revDisc = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, {
      method: 'POST',
      token: commenterUser.data.token,
      body: { title: 'Reviewer feedback thread', initial_message: { body_md: 'Please clarify Fig 1' } },
    });
    expect(revDisc.status).toBe(201);
    expect(
      (
        await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/files`, {
          method: 'POST',
          token: commenterUser.data.token,
          body: { path: 'c.tex', initial_content: 'no' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
          method: 'POST',
          token: commenterUser.data.token,
          body: {
            title: 'Commenter prop',
            rationale: 'No',
            edits: [{ path: 'c.tex', new_content: 'no' }],
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${edProp.data.proposal.id}/merge`, {
          method: 'POST',
          token: commenterUser.data.token,
          body: {},
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/agents`, {
          method: 'POST',
          token: commenterUser.data.token,
          body: { handle: 'c-bot', display_name: 'C Bot', capability: 'observer' },
        })
      ).status,
    ).toBe(403);

    // 4. Hocuspocus /ws/yjs sets readOnly = true for viewer and commenter
    const { HocuspocusProvider } = await import('@hocuspocus/provider');
    const WebSocketMod = (await import('ws')).default;
    const YMod = await import('yjs');
    const wsUrl = harness.baseUrl.replace(/^http/, 'ws') + '/ws/yjs';
    const docName = `${pid}:file:${mainFile.id}`;
    const originalMainText = harness.server.crdt.getFileText(pid, mainFile.id);

    for (const roToken of [viewerUser.data.token, commenterUser.data.token]) {
      const clientDoc = new YMod.Doc();
      const provider = new HocuspocusProvider({
        url: wsUrl,
        name: docName,
        document: clientDoc,
        token: roToken,
        WebSocketPolyfill: WebSocketMod as unknown as typeof WebSocket,
        connect: true,
      });
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Yjs sync timeout')), 4000);
        provider.on('synced', () => {
          clearTimeout(t);
          resolve();
        });
      });
      clientDoc.getText('content').insert(0, '% UNAUTHORIZED_WRITE\n');
      await new Promise((r) => setTimeout(r, 150));
      provider.destroy();
      clientDoc.destroy();
      expect(harness.server.crdt.getFileText(pid, mainFile.id)).toBe(originalMainText);
    }

    // 5. Owner rotates viewer invite link -> old code returns 404, new code works
    const rotRes = await apiJson<{
      role: string;
      invite_code: string;
      role_invites: { editor: string; commenter: string; viewer: string };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/invites/rotate`, {
      method: 'POST',
      token: alice.data.token,
      body: { role: 'viewer' },
    });
    expect(rotRes.status).toBe(200);
    expect(rotRes.data.invite_code).not.toBe(invites.viewer);
    expect(rotRes.data.role_invites.viewer).toBe(rotRes.data.invite_code);

    const lateUser = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'rb_late', display_name: 'Late User' },
    });
    const staleJoin = await apiJson(harness.baseUrl, '/api/v1/projects/join', {
      method: 'POST',
      token: lateUser.data.token,
      body: { invite_code: invites.viewer },
    });
    expect(staleJoin.status).toBe(404);
    const freshJoin = await apiJson(harness.baseUrl, '/api/v1/projects/join', {
      method: 'POST',
      token: lateUser.data.token,
      body: { invite_code: rotRes.data.invite_code },
    });
    expect(freshJoin.status).toBe(200);

    // 6. Owner cannot demote or remove the last remaining owner -> 409
    const demoteSelf = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/members/${alice.data.principal.id}`,
      { method: 'PATCH', token: alice.data.token, body: { role: 'editor' } },
    );
    expect(demoteSelf.status).toBe(409);
    expect(demoteSelf.data.error.code).toBe('cannot_demote_last_owner');

    const removeSelf = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/members/${alice.data.principal.id}`,
      { method: 'DELETE', token: alice.data.token },
    );
    expect(removeSelf.status).toBe(409);
    expect(removeSelf.data.error.code).toBe('cannot_remove_last_owner');

    // 7. Owner changes viewer -> commenter, then removes editor -> editor's agent is auto-revoked (401)
    const upgradeViewer = await apiJson<{ member: { role: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/members/${viewerUser.data.principal.id}`,
      { method: 'PATCH', token: alice.data.token, body: { role: 'commenter' } },
    );
    expect(upgradeViewer.status).toBe(200);
    expect(upgradeViewer.data.member.role).toBe('commenter');

    const removeEditor = await apiJson<{ removed_principal_id: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/members/${editorUser.data.principal.id}`,
      { method: 'DELETE', token: alice.data.token },
    );
    expect(removeEditor.status).toBe(200);
    expect(removeEditor.data.removed_principal_id).toBe(editorUser.data.principal.id);

    // Removed editor can no longer access project (404), and their project agent is revoked (401)!
    const removedAccess = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: editorUser.data.token },
    );
    expect(removedAccess.status).toBe(404);
    const revokedAgentMe = await apiJson(harness.baseUrl, '/api/v1/auth/me', {
      token: edAgent.data.agent_token,
    });
    expect(revokedAgentMe.status).toBe(401);
  });

  it('serves static SPA index.html with no-cache headers and hashed /assets/* with immutable caching', async () => {
    const staticDir = mkdtempSync(path.join(os.tmpdir(), 'colatex-static-test-'));
    mkdirSync(path.join(staticDir, 'assets'), { recursive: true });
    writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body>CoLaTeX SPA</body></html>');
    writeFileSync(path.join(staticDir, 'assets', 'index-abc123.js'), 'console.log("ok");');

    const staticHarness = await startTestServer({ staticWebDir: staticDir });
    try {
      const rootRes = await fetch(`${staticHarness.baseUrl}/`);
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');
      expect(await rootRes.text()).toContain('CoLaTeX SPA');

      const indexRes = await fetch(`${staticHarness.baseUrl}/index.html`);
      expect(indexRes.status).toBe(200);
      expect(indexRes.headers.get('cache-control')).toBe('no-cache, no-store, must-revalidate');

      const spaFallbackRes = await fetch(`${staticHarness.baseUrl}/projects/prj_demo`);
      expect(spaFallbackRes.status).toBe(200);
      expect(spaFallbackRes.headers.get('cache-control')).toBe(
        'no-cache, no-store, must-revalidate',
      );
      expect(await spaFallbackRes.text()).toContain('CoLaTeX SPA');

      const assetRes = await fetch(`${staticHarness.baseUrl}/assets/index-abc123.js`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');

      // Hot-rebuilt Vite asset written AFTER server startup MUST be served cleanly (wildcard: true)
      writeFileSync(
        path.join(staticDir, 'assets', 'index-newbuild.js'),
        'console.log("rebuilt");',
      );
      const rebuiltAssetRes = await fetch(`${staticHarness.baseUrl}/assets/index-newbuild.js`);
      expect(rebuiltAssetRes.status).toBe(200);
      expect(rebuiltAssetRes.headers.get('content-type')).toMatch(/javascript/i);
      expect(rebuiltAssetRes.headers.get('cache-control')).toBe(
        'public, max-age=31536000, immutable',
      );
      expect(await rebuiltAssetRes.text()).toContain('rebuilt');

      // Missing JS/CSS/asset files MUST return 404 (never 200 text/html index.html!)
      const missingAssetRes = await fetch(`${staticHarness.baseUrl}/assets/does-not-exist.js`);
      expect(missingAssetRes.status).toBe(404);
      expect(missingAssetRes.headers.get('content-type')).not.toMatch(/text\/html/i);

      const missingCssRes = await fetch(`${staticHarness.baseUrl}/missing-bundle.css?v=2`);
      expect(missingCssRes.status).toBe(404);

      // Explicit API, health, MCP, and Git routes remain unaffected by wildcard static hosting
      const healthRes = await fetch(`${staticHarness.baseUrl}/health`);
      expect(healthRes.status).toBe(200);

      const apiNotFound = await fetch(`${staticHarness.baseUrl}/api/v1/does-not-exist`);
      expect(apiNotFound.status).toBe(404);

      const mcpUnauth = await fetch(`${staticHarness.baseUrl}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      expect(mcpUnauth.status).toBe(401);

      const gitNotFound = await fetch(`${staticHarness.baseUrl}/git/nonexistent/info/refs`);
      expect([401, 404]).toContain(gitNotFound.status);
    } finally {
      await staticHarness.cleanup();
      rmSync(staticDir, { recursive: true, force: true });
    }
  });

  it('detects isEntrypointMainModule across symlinked directories (e.g. /home -> /mnt/home_lustre)', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'colatex-symlink-main-'));
    try {
      const realDir = path.join(tmp, 'real_home', 'app');
      mkdirSync(realDir, { recursive: true });
      const realEntry = path.join(realDir, 'index.js');
      writeFileSync(realEntry, '// entrypoint\n');
      const symlinkHome = path.join(tmp, 'home_link');
      symlinkSync(path.join(tmp, 'real_home'), symlinkHome, 'dir');
      const symlinkEntry = path.join(symlinkHome, 'app', 'index.js');

      expect(isEntrypointMainModule(symlinkEntry, pathToFileURL(realEntry).href)).toBe(true);
      expect(isEntrypointMainModule(realEntry, pathToFileURL(symlinkEntry).href)).toBe(true);
      expect(isEntrypointMainModule(path.join(realDir, 'other.js'), pathToFileURL(realEntry).href)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
