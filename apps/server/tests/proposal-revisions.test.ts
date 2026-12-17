import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ProposalRevisionDiffResponseSchema,
  ProposalRevisionListResponseSchema,
  type ProposalRevisionDiffResponse,
  type ProposalRevisionListResponse,
} from '@colatex/shared';
import { apiJson, startTestServer, type TestHarness } from './helpers.js';

describe('Proposal revision history & interdiffs API', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await startTestServer();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  async function setupProjectWithCollaborators() {
    const aliceReg = await apiJson<{
      token: string;
      principal: { id: string };
    }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'alice', display_name: 'Alice' },
    });
    expect(aliceReg.status).toBe(200);

    const projectRes = await apiJson<{
      project: { id: string; invite_code: string };
    }>(harness.baseUrl, '/api/v1/projects', {
      method: 'POST',
      token: aliceReg.data.token,
      body: { name: 'Revision History Paper', template: 'article' },
    });
    expect(projectRes.status).toBe(201);
    const pid = projectRes.data.project.id;

    const revsRes = await apiJson<{
      revisions: Array<{ id: string; git_commit_oid: string }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/revisions`, {
      token: aliceReg.data.token,
    });
    expect(revsRes.status).toBe(200);
    const initialRevision = revsRes.data.revisions[0];
    expect(initialRevision).toBeDefined();

    const bobReg = await apiJson<{
      token: string;
      principal: { id: string };
    }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: {
        handle: 'bob',
        display_name: 'Bob',
        invite_code: projectRes.data.project.invite_code,
      },
    });
    expect(bobReg.status).toBe(200);

    const agentARes = await apiJson<{
      principal: { id: string };
      agent_token: string;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/agents`, {
      method: 'POST',
      token: aliceReg.data.token,
      body: {
        display_name: 'Alice-Agent',
        handle: 'alice-agent',
        capability: 'proposer',
        default_visibility: 'team_visible',
      },
    });
    expect(agentARes.status).toBe(201);

    const agentBRes = await apiJson<{
      principal: { id: string };
      agent_token: string;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/agents`, {
      method: 'POST',
      token: bobReg.data.token,
      body: {
        display_name: 'Bob-Agent',
        handle: 'bob-agent',
        capability: 'proposer',
        default_visibility: 'team_visible',
      },
    });
    expect(agentBRes.status).toBe(201);

    return {
      pid,
      initialRevision,
      aliceToken: aliceReg.data.token,
      bobToken: bobReg.data.token,
      agentAToken: agentARes.data.agent_token,
      agentBToken: agentBRes.data.agent_token,
    };
  }

  async function readFileByPath(pid: string, token: string, filePath: string): Promise<string> {
    const manifest = await apiJson<{ files: Array<{ id: string; path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token },
    );
    expect(manifest.status).toBe(200);
    const entry = manifest.data.files.find((f) => f.path === filePath);
    expect(entry).toBeDefined();
    return harness.server.crdt.getFileText(pid, entry!.id);
  }

  it('tracks multi-revision v1 -> v2 -> v3 text edits and binary asset add/modify/move across base and prev interdiffs', async () => {
    const { pid, initialRevision, aliceToken, agentAToken } = await setupProjectWithCollaborators();

    const baseMainText = await readFileByPath(pid, aliceToken, 'main.tex');

    // Upload three distinct PNG blobs of distinct sizes
    const png1 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]); // 11 bytes
    const png2 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 4, 5, 6, 7, 8, 9, 10, 11]); // 16 bytes
    const png3 = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
    ]); // 20 bytes

    const upload1 = await apiJson<{ sha256: string; size_bytes: number }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/blobs`,
      { method: 'POST', token: agentAToken, body: png1, headers: { 'Content-Type': 'image/png' } },
    );
    const upload2 = await apiJson<{ sha256: string; size_bytes: number }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/blobs`,
      { method: 'POST', token: agentAToken, body: png2, headers: { 'Content-Type': 'image/png' } },
    );
    const upload3 = await apiJson<{ sha256: string; size_bytes: number }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/blobs`,
      { method: 'POST', token: agentAToken, body: png3, headers: { 'Content-Type': 'image/png' } },
    );
    expect(upload1.status).toBe(201);
    expect(upload2.status).toBe(201);
    expect(upload3.status).toBe(201);

    // v1: edit main.tex + add figures/a.png
    const v1Text = `${baseMainText}\n% Revision 1 note\n`;
    const createRes = await apiJson<{ proposal: { id: string; revision_number: number } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Multi-revision figures & intro',
          rationale: 'Draft v1 with initial figure',
          base_revision_id: initialRevision.id,
          edits: [{ path: 'main.tex', new_content: v1Text }],
          assets: [
            {
              path: 'figures/a.png',
              blob_sha256: upload1.data.sha256,
              mime_type: 'image/png',
              size_bytes: upload1.data.size_bytes,
              action: 'upsert',
            },
          ],
        },
      },
    );
    expect(createRes.status).toBe(201);
    const proposalId = createRes.data.proposal.id;

    // v2: edit main.tex, add sections/intro.tex, replace figures/a.png
    const v2Text = `${baseMainText}\n% Revision 2 note\n`;
    const introText = '\\section{Introduction}\nHello world.\n';
    const upd2 = await apiJson<{ proposal: { revision_number: number } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}`,
      {
        method: 'PATCH',
        token: agentAToken,
        body: {
          rationale: 'Refine v2 and add intro section',
          edits: [
            { path: 'main.tex', new_content: v2Text },
            { path: 'sections/intro.tex', new_content: introText },
          ],
          assets: [
            {
              path: 'figures/a.png',
              blob_sha256: upload2.data.sha256,
              mime_type: 'image/png',
              size_bytes: upload2.data.size_bytes,
              action: 'upsert',
            },
          ],
        },
      },
    );
    expect(upd2.status).toBe(200);
    expect(upd2.data.proposal.revision_number).toBe(2);

    // v3: edit main.tex + move figures/a.png -> figures/b.png (delete + upsert)
    const v3Text = `${baseMainText}\n% Revision 3 note\n`;
    const upd3 = await apiJson<{ proposal: { revision_number: number } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}`,
      {
        method: 'PATCH',
        token: agentAToken,
        body: {
          rationale: 'Rename figure to b.png in v3',
          edits: [{ path: 'main.tex', new_content: v3Text }],
          assets: [
            {
              path: 'figures/a.png',
              blob_sha256: upload2.data.sha256,
              mime_type: 'image/png',
              size_bytes: upload2.data.size_bytes,
              action: 'delete',
            },
            {
              path: 'figures/b.png',
              blob_sha256: upload3.data.sha256,
              mime_type: 'image/png',
              size_bytes: upload3.data.size_bytes,
              action: 'upsert',
            },
          ],
        },
      },
    );
    expect(upd3.status).toBe(200);
    expect(upd3.data.proposal.revision_number).toBe(3);

    // 1. List revisions
    const listRes = await apiJson<ProposalRevisionListResponse>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions`,
      { token: aliceToken },
    );
    expect(listRes.status).toBe(200);
    const parsedList = ProposalRevisionListResponseSchema.parse(listRes.data);
    expect(parsedList.proposal_id).toBe(proposalId);
    expect(parsedList.current_revision).toBe(3);
    expect(parsedList.truncated).toBe(false);
    expect(parsedList.revisions.map((r) => r.revision_number)).toEqual([1, 2, 3]);
    expect(new Set(parsedList.revisions.map((r) => r.commit_oid)).size).toBe(3);
    expect(parsedList.revisions.every((r) => r.rebased === false)).toBe(true);
    expect(parsedList.revisions.every((r) => r.base_commit_oid === initialRevision.git_commit_oid)).toBe(true);

    // 2. v1 with compare_to=prev falls back cleanly to compare_to=base
    const v1DiffRes = await apiJson<ProposalRevisionDiffResponse>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions/1?compare_to=prev`,
      { token: aliceToken },
    );
    expect(v1DiffRes.status).toBe(200);
    const v1Diff = ProposalRevisionDiffResponseSchema.parse(v1DiffRes.data);
    expect(v1Diff.compare_to).toBe('base');
    expect(v1Diff.compared_from_revision).toBeNull();
    expect(Object.keys(v1Diff.files)).toEqual(['main.tex']);
    expect(v1Diff.files['main.tex']).toEqual({
      before: baseMainText,
      after: v1Text,
      change_kind: 'modified',
    });
    expect(v1Diff.binary_changes).toEqual([
      { path: 'figures/a.png', change_kind: 'added', before_size: null, after_size: 11 },
    ]);

    // 3. v2 interdiff (compare_to=prev -> v1..v2)
    const v2PrevRes = await apiJson<ProposalRevisionDiffResponse>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions/2?compare_to=prev`,
      { token: aliceToken },
    );
    expect(v2PrevRes.status).toBe(200);
    const v2Prev = ProposalRevisionDiffResponseSchema.parse(v2PrevRes.data);
    expect(v2Prev.compare_to).toBe('prev');
    expect(v2Prev.compared_from_revision).toBe(1);
    expect(Object.keys(v2Prev.files)).toEqual(['main.tex', 'sections/intro.tex']);
    expect(v2Prev.files['main.tex']).toEqual({
      before: v1Text,
      after: v2Text,
      change_kind: 'modified',
    });
    expect(v2Prev.files['sections/intro.tex']).toEqual({
      before: '',
      after: introText,
      change_kind: 'added',
    });
    expect(v2Prev.binary_changes).toEqual([
      { path: 'figures/a.png', change_kind: 'modified', before_size: 11, after_size: 16 },
    ]);

    // 4. v3 interdiff (compare_to=prev -> v2..v3): only main.tex + binary move (a deleted, b added)
    const v3PrevRes = await apiJson<ProposalRevisionDiffResponse>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions/3?compare_to=prev`,
      { token: aliceToken },
    );
    expect(v3PrevRes.status).toBe(200);
    const v3Prev = ProposalRevisionDiffResponseSchema.parse(v3PrevRes.data);
    expect(v3Prev.compare_to).toBe('prev');
    expect(v3Prev.compared_from_revision).toBe(2);
    expect(Object.keys(v3Prev.files)).toEqual(['main.tex']);
    expect(v3Prev.files['main.tex']).toEqual({
      before: v2Text,
      after: v3Text,
      change_kind: 'modified',
    });
    expect(v3Prev.binary_changes).toEqual([
      { path: 'figures/a.png', change_kind: 'deleted', before_size: 16, after_size: null },
      { path: 'figures/b.png', change_kind: 'added', before_size: null, after_size: 20 },
    ]);

    // 5. v3 cumulative diff (compare_to=base): main.tex + sections/intro.tex + figures/b.png (no figures/a.png)
    const v3BaseRes = await apiJson<ProposalRevisionDiffResponse>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions/3?compare_to=base`,
      { token: aliceToken },
    );
    expect(v3BaseRes.status).toBe(200);
    const v3Base = ProposalRevisionDiffResponseSchema.parse(v3BaseRes.data);
    expect(v3Base.compare_to).toBe('base');
    expect(v3Base.compared_from_revision).toBeNull();
    expect(Object.keys(v3Base.files)).toEqual(['main.tex', 'sections/intro.tex']);
    expect(v3Base.files['main.tex']).toEqual({
      before: baseMainText,
      after: v3Text,
      change_kind: 'modified',
    });
    expect(v3Base.binary_changes).toEqual([
      { path: 'figures/b.png', change_kind: 'added', before_size: null, after_size: 20 },
    ]);
  });

  it('filters out rebase-only noise from main in compare_to=prev interdiffs while preserving proposal edits', async () => {
    const { pid, aliceToken, agentAToken } = await setupProjectWithCollaborators();

    // Seed other.tex on main and create explicit base checkpoint B0
    const createOther = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/files`, {
      method: 'POST',
      token: aliceToken,
      body: {
        path: 'other.tex',
        content: '\\section{Other}\nOriginal content on main.\n',
      },
    });
    expect(createOther.status).toBe(201);

    const b0Res = await apiJson<{ revision: { id: string; git_commit_oid: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/revisions`,
      {
        method: 'POST',
        token: aliceToken,
        body: { summary: 'Checkpoint B0 with other.tex' },
      },
    );
    expect(b0Res.status).toBe(201);
    const b0 = b0Res.data.revision;

    const baseMain = await readFileByPath(pid, aliceToken, 'main.tex');

    // Proposal v1 edits main.tex against B0
    const v1Main = `${baseMain}\n% Proposal edit v1\n`;
    const propRes = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Proposal that will rebase',
          rationale: 'Initial main.tex edit before main advances',
          base_revision_id: b0.id,
          edits: [{ path: 'main.tex', new_content: v1Main }],
        },
      },
    );
    expect(propRes.status).toBe(201);
    const proposalId = propRes.data.proposal.id;

    // Advance main: modify other.tex AND add a binary asset figures/main_only.png
    const manifestRes = await apiJson<{ files: Array<{ id: string; path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: aliceToken },
    );
    const otherFile = manifestRes.data.files.find((f) => f.path === 'other.tex');
    expect(otherFile).toBeDefined();
    harness.server.crdt.applyMinimalDeltaMerge(
      pid,
      otherFile!.id,
      '\\section{Other}\nUpdated directly on main while proposal was open.\n',
      { kind: 'seed' },
    );

    const mainPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 99, 98, 97, 96]);
    const mainBlob = await apiJson<{ sha256: string; size_bytes: number }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/blobs`,
      { method: 'POST', token: aliceToken, body: mainPng, headers: { 'Content-Type': 'image/png' } },
    );
    expect(mainBlob.status).toBe(201);

    const createMainBin = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/files`, {
      method: 'POST',
      token: aliceToken,
      body: {
        path: 'figures/main_only.png',
        kind: 'binary',
        mime_type: 'image/png',
        blob_sha256: mainBlob.data.sha256,
        size_bytes: mainBlob.data.size_bytes,
      },
    });
    expect(createMainBin.status).toBe(201);

    const b1Res = await apiJson<{ revision: { id: string; git_commit_oid: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/revisions`,
      {
        method: 'POST',
        token: aliceToken,
        body: { summary: 'Checkpoint B1 with other.tex edit + main_only.png' },
      },
    );
    expect(b1Res.status).toBe(201);
    const b1 = b1Res.data.revision;
    expect(b1.git_commit_oid).not.toBe(b0.git_commit_oid);

    // Proposal v2 rebases onto B1 and updates main.tex
    const v2Main = `${baseMain}\n% Proposal edit v2 after rebase\n`;
    const updRebase = await apiJson<{ proposal: { revision_number: number } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}`,
      {
        method: 'PATCH',
        token: agentAToken,
        body: {
          rationale: 'Rebase onto latest main and refine main.tex',
          base_revision_id: b1.id,
          edits: [{ path: 'main.tex', new_content: v2Main }],
        },
      },
    );
    expect(updRebase.status).toBe(200);
    expect(updRebase.data.proposal.revision_number).toBe(2);

    // Proposal v3 makes a normal (non-rebase) update on top of v2
    const v3Main = `${baseMain}\n% Proposal edit v3 after rebase\n`;
    const updV3 = await apiJson<{ proposal: { revision_number: number } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}`,
      {
        method: 'PATCH',
        token: agentAToken,
        body: {
          rationale: 'Follow-up tweak in v3 without moving base',
          edits: [{ path: 'main.tex', new_content: v3Main }],
        },
      },
    );
    expect(updV3.status).toBe(200);

    // Verify revision chain metadata reflects exact rebase boundary
    const listRes = await apiJson<ProposalRevisionListResponse>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions`,
      { token: aliceToken },
    );
    expect(listRes.status).toBe(200);
    expect(listRes.data.revisions.map((r) => ({ rev: r.revision_number, rebased: r.rebased, base: r.base_commit_oid }))).toEqual([
      { rev: 1, rebased: false, base: b0.git_commit_oid },
      { rev: 2, rebased: true, base: b1.git_commit_oid },
      { rev: 3, rebased: false, base: b1.git_commit_oid },
    ]);

    // Verify compare_to=prev on rebased v2 returns rebased=true and ONLY main.tex (other.tex & main_only.png filtered out!)
    const v2PrevRes = await apiJson<ProposalRevisionDiffResponse>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions/2?compare_to=prev`,
      { token: aliceToken },
    );
    expect(v2PrevRes.status).toBe(200);
    expect(v2PrevRes.data.rebased).toBe(true);
    expect(v2PrevRes.data.compare_to).toBe('prev');
    expect(v2PrevRes.data.compared_from_revision).toBe(1);
    expect(Object.keys(v2PrevRes.data.files)).toEqual(['main.tex']);
    expect(v2PrevRes.data.files['main.tex']).toEqual({
      before: v1Main,
      after: v2Main,
      change_kind: 'modified',
    });
    expect(v2PrevRes.data.binary_changes).toEqual([]);

    // Verify v3 interdiff reports rebased=false and only main.tex
    const v3PrevRes = await apiJson<ProposalRevisionDiffResponse>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions/3?compare_to=prev`,
      { token: aliceToken },
    );
    expect(v3PrevRes.status).toBe(200);
    expect(v3PrevRes.data.rebased).toBe(false);
    expect(Object.keys(v3PrevRes.data.files)).toEqual(['main.tex']);
    expect(v3PrevRes.data.files['main.tex'].before).toBe(v2Main);
    expect(v3PrevRes.data.files['main.tex'].after).toBe(v3Main);
  });

  it('enforces owner_staged isolation and rejects invalid/out-of-range revision numbers', async () => {
    const { pid, initialRevision, aliceToken, bobToken, agentAToken, agentBToken } =
      await setupProjectWithCollaborators();

    const baseMain = await readFileByPath(pid, aliceToken, 'main.tex');

    const stagedProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Private staged draft',
          rationale: 'Private owner_staged proposal',
          visibility: 'owner_staged',
          base_revision_id: initialRevision.id,
          edits: [{ path: 'main.tex', new_content: `${baseMain}\n% private\n` }],
        },
      },
    );
    expect(stagedProp.status).toBe(201);
    const proposalId = stagedProp.data.proposal.id;

    // Owner (Alice) & Author (Agent A) can read both endpoints
    const aliceList = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions`,
      { token: aliceToken },
    );
    expect(aliceList.status).toBe(200);

    const agentADiff = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions/1`,
      { token: agentAToken },
    );
    expect(agentADiff.status).toBe(200);

    // Bob (another co-author) & Agent B receive 404 (zero metadata leakage)
    for (const unauthorizedToken of [bobToken, agentBToken]) {
      const listRes = await apiJson(
        harness.baseUrl,
        `/api/v1/projects/${pid}/proposals/${proposalId}/revisions`,
        { token: unauthorizedToken },
      );
      expect(listRes.status).toBe(404);

      const diffRes = await apiJson(
        harness.baseUrl,
        `/api/v1/projects/${pid}/proposals/${proposalId}/revisions/1`,
        { token: unauthorizedToken },
      );
      expect(diffRes.status).toBe(404);
    }

    // Invalid revNum syntax / out-of-range -> 400
    for (const badRev of ['0', '-1', 'abc', '10001', '1.5']) {
      const badRes = await apiJson<{ error: { code: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/proposals/${proposalId}/revisions/${badRev}`,
        { token: aliceToken },
      );
      expect(badRes.status).toBe(400);
      expect(badRes.data.error.code).toBe('invalid_revision_number');
    }

    // Valid integer revNum not in proposal chain -> 404
    const missingRevRes = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions/999`,
      { token: aliceToken },
    );
    expect(missingRevRes.status).toBe(404);
    expect(missingRevRes.data.error.code).toBe('proposal_revision_not_found');

    // Invalid compare_to query -> 400
    const badCompare = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions/1?compare_to=arbitrary`,
      { token: aliceToken },
    );
    expect(badCompare.status).toBe(400);

    // Unauthenticated -> 401
    const unauth = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions`,
    );
    expect(unauth.status).toBe(401);
  });

  it('caps revision chain cleanly with truncated=true and preserves base_commit_oid when exceeding maxRevisions', async () => {
    const { pid, initialRevision, aliceToken, agentAToken } = await setupProjectWithCollaborators();

    const baseMain = await readFileByPath(pid, aliceToken, 'main.tex');

    const createRes = await apiJson<{
      proposal: { id: string; head_commit_oid: string; base_commit_oid: string; revision_number: number };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: agentAToken,
      body: {
        title: 'Truncation check proposal',
        rationale: 'v1',
        base_revision_id: initialRevision.id,
        edits: [{ path: 'main.tex', new_content: `${baseMain}\n% v1\n` }],
      },
    });
    expect(createRes.status).toBe(201);
    const proposalId = createRes.data.proposal.id;

    let latestProposal = createRes.data.proposal;
    for (let rev = 2; rev <= 5; rev++) {
      const upd = await apiJson<{
        proposal: { id: string; head_commit_oid: string; base_commit_oid: string; revision_number: number };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${proposalId}`, {
        method: 'PATCH',
        token: agentAToken,
        body: {
          rationale: `v${rev}`,
          edits: [{ path: 'main.tex', new_content: `${baseMain}\n% v${rev}\n` }],
        },
      });
      expect(upd.status).toBe(200);
      latestProposal = upd.data.proposal;
    }

    const capped = await harness.server.git.readProposalCommitChain(
      pid,
      proposalId,
      latestProposal.head_commit_oid,
      latestProposal.base_commit_oid,
      latestProposal.revision_number,
      3,
    );
    expect(capped.truncated).toBe(true);
    expect(capped.revisions.map((r) => r.revision_number)).toEqual([3, 4, 5]);
    expect(capped.revisions.every((r) => r.base_commit_oid === initialRevision.git_commit_oid)).toBe(true);
  });

  it('blocks \\x1e/\\x1f record injection, ignores spoofed Proposal-Id trailers on main, and emits Cache-Control: private, no-cache', async () => {
    const { pid, initialRevision, aliceToken, bobToken, agentAToken } =
      await setupProjectWithCollaborators();

    const baseMain = await readFileByPath(pid, aliceToken, 'main.tex');

    // Create proposal v1 against initialRevision (B0)
    const propRes = await apiJson<{
      proposal: { id: string; head_commit_oid: string; base_commit_oid: string };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: agentAToken,
      body: {
        title: 'Clean v1 title',
        rationale: 'Initial revision v1',
        base_revision_id: initialRevision.id,
        edits: [{ path: 'main.tex', new_content: `${baseMain}\n% sec v1\n` }],
      },
    });
    expect(propRes.status).toBe(201);
    const proposalId = propRes.data.proposal.id;
    const v1Oid = propRes.data.proposal.head_commit_oid;

    // Create an unrelated private/secret commit in the bare repo that an attacker would try to read
    const secretTree = await harness.server.git.writeTreeFromFiles(pid, {
      'secret.tex': 'TOP_SECRET_UNRELATED_COMMIT_CONTENT',
    });
    const secretOid = await harness.server.git.commitTree(pid, {
      treeOid: secretTree,
      parents: [],
      message: 'Unrelated secret commit',
      authorName: 'System',
      authorEmail: 'sys@local',
    });

    // Advance main with a checkpoint B1 carrying a spoofed `Proposal-Id: <proposalId>` trailer
    const manifest = await apiJson<{ files: Array<{ id: string; path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: bobToken },
    );
    const bibFile = manifest.data.files.find((f) => f.path === 'refs.bib')!;
    harness.server.crdt.applyMinimalDeltaMerge(
      pid,
      bibFile.id,
      `${harness.server.crdt.getFileText(pid, bibFile.id)}\n% main edit before spoofed checkpoint\n`,
      { kind: 'seed' },
    );

    const spoofedMainRev = await apiJson<{ revision: { id: string; git_commit_oid: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/revisions`,
      {
        method: 'POST',
        token: bobToken,
        body: {
          summary: `Main checkpoint with spoofed trailer\n\nProposal-Id: ${proposalId}`,
        },
      },
    );
    expect(spoofedMainRev.status).toBe(201);
    const b1 = spoofedMainRev.data.revision;

    // Update proposal to v2 with a malicious `\x1e`/`\x1f` record-injection payload in `title`
    const forgedRecordTitle = `v2\x1e${b1.git_commit_oid}\x1f${secretOid}\x1fAttacker\x1f2026-01-01T00:00:00Z\x1fForged\x1f${proposalId}`;
    const updV2 = await apiJson<{ proposal: { head_commit_oid: string; revision_number: number } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}`,
      {
        method: 'PATCH',
        token: agentAToken,
        body: {
          title: forgedRecordTitle,
          rationale: 'Update v2 with control chars in title',
          edits: [{ path: 'main.tex', new_content: `${baseMain}\n% sec v2\n` }],
        },
      },
    );
    expect(updV2.status).toBe(200);
    const v2Oid = updV2.data.proposal.head_commit_oid;

    // Rebase proposal to v3 onto B1 (whose commit message had the spoofed `Proposal-Id` trailer)
    const updV3 = await apiJson<{ proposal: { head_commit_oid: string; revision_number: number } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}`,
      {
        method: 'PATCH',
        token: agentAToken,
        body: {
          rationale: 'Rebase onto B1 in v3',
          base_revision_id: b1.id,
          edits: [{ path: 'main.tex', new_content: `${baseMain}\n% sec v3\n` }],
        },
      },
    );
    expect(updV3.status).toBe(200);
    const v3Oid = updV3.data.proposal.head_commit_oid;

    // Verify GET /revisions: Cache-Control header, intact v1..v3 chain, no B1 or secretOid leaked
    const listRes = await apiJson<ProposalRevisionListResponse>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions`,
      { token: aliceToken },
    );
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get('cache-control')).toBe('private, no-cache');
    expect(listRes.data.revisions.map((r) => r.revision_number)).toEqual([1, 2, 3]);
    expect(listRes.data.revisions.map((r) => r.commit_oid)).toEqual([v1Oid, v2Oid, v3Oid]);
    expect(listRes.data.revisions.map((r) => r.base_commit_oid)).toEqual([
      initialRevision.git_commit_oid,
      initialRevision.git_commit_oid,
      b1.git_commit_oid,
    ]);
    expect(listRes.data.revisions.map((r) => r.rebased)).toEqual([false, false, true]);
    // Control chars stripped from v2 subject
    expect(listRes.data.revisions[1].subject).not.toMatch(/[\x00-\x1f\x7f]/);

    // Verify GET /revisions/:revNum: Cache-Control header & zero access to unrelated secret commit
    const v3DiffRes = await apiJson<ProposalRevisionDiffResponse>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${proposalId}/revisions/3?compare_to=base`,
      { token: aliceToken },
    );
    expect(v3DiffRes.status).toBe(200);
    expect(v3DiffRes.headers.get('cache-control')).toBe('private, no-cache');
    expect(v3DiffRes.data.from_commit_oid).toBe(b1.git_commit_oid);
    expect(v3DiffRes.data.to_commit_oid).toBe(v3Oid);
    expect(v3DiffRes.data.files['secret.tex']).toBeUndefined();
    expect(Object.keys(v3DiffRes.data.files)).toEqual(['main.tex']);

    // Verify defensive safeFallbackBase === safeHead returns cleanly without erroring
    const sameOidChain = await harness.server.git.readProposalCommitChain(
      pid,
      proposalId,
      b1.git_commit_oid,
      b1.git_commit_oid,
      1,
    );
    expect(sameOidChain).toEqual({ revisions: [], truncated: false });
  });
});
