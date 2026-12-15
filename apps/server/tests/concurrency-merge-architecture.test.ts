import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { YJS_TEXT_FIELD, YJS_TRACK_CHANGES_FIELD } from '../src/crdt/hocuspocus.js';
import { applyResolutionsToMergedText } from '../src/vcs/merge.js';
import { apiJson, startTestServer, type TestHarness } from './helpers.js';

const execFileAsync = promisify(execFile);

async function mcpCall(
  baseUrl: string,
  projectId: string,
  token: string,
  method: string,
  params?: Record<string, unknown>,
) {
  const res = await fetch(`${baseUrl}/mcp?project=${encodeURIComponent(projectId)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as {
    result?: { isError?: boolean; content?: Array<{ text: string }> };
    error?: { code: number; message: string };
  };
  return { status: res.status, body };
}

function parseMcpJson<T>(body: { result?: { content?: Array<{ text: string }> } }): T {
  const txt = body.result?.content?.[0]?.text ?? '{}';
  return JSON.parse(txt) as T;
}

describe('Concurrency & Merge Architecture (P0 + P1 + P2 — S1 to S8)', () => {
  const activeHarnesses: TestHarness[] = [];
  const tmpDirs: string[] = [];

  afterEach(async () => {
    while (activeHarnesses.length > 0) {
      await activeHarnesses.pop()!.cleanup();
    }
    while (tmpDirs.length > 0) {
      await fs.rm(tmpDirs.pop()!, { recursive: true, force: true }).catch(() => {});
    }
  });

  async function setupProject(opts?: Parameters<typeof startTestServer>[0]) {
    const harness = await startTestServer(opts);
    activeHarnesses.push(harness);

    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice_cm', display_name: 'Alice CM' } },
    );
    const proj = await apiJson<{ project: { id: string; invite_code: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      {
        method: 'POST',
        token: alice.data.token,
        body: { name: 'Concurrency Paper', template: 'article' },
      },
    );
    const pid = proj.data.project.id;

    const agent = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: { handle: 'claude_cm', display_name: 'Claude CM', capability: 'proposer' },
      },
    );

    const files = harness.server.sqlite.listDocumentFiles(pid, false);
    const mainFile = files.find((f) => f.path === 'main.tex')!;

    return {
      harness,
      pid,
      mainFileId: mainFile.id,
      aliceId: alice.data.principal.id,
      aliceToken: alice.data.token,
      agentId: agent.data.principal.id,
      agentToken: agent.data.agent_token,
    };
  }

  it('S1 + S5: prevents silent human overwrite (\\textcolor{blue} scenario), enforces missing_base_revision (422) & stale_base_conflict (409), and returns Two-Lens merged preview', async () => {
    const { harness, pid, aliceToken, agentToken } = await setupProject();

    // Create introduction.tex with 3 paragraphs
    const introV0 = [
      '\\section{Introduction}',
      'First paragraph motivates the problem clearly.',
      '',
      'Second paragraph summarizes prior literature.',
      '',
      'Final paragraph states our contributions.',
      '',
    ].join('\n');

    const createFileRes = await apiJson<{ file: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      {
        method: 'POST',
        token: aliceToken,
        body: { path: 'introduction.tex', kind: 'text', initial_content: introV0 },
      },
    );
    expect(createFileRes.status).toBe(201);
    const introFileId = createFileRes.data.file.id;

    // 1. Agent reads introduction.tex at t0 via MCP read_document
    const readRes = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'read_document',
      arguments: { path: 'introduction.tex' },
    });
    expect(readRes.body.result?.isError).toBeFalsy();
    const readDoc = parseMcpJson<{
      rev_id: string;
      etag: string;
      content: string;
      pending_track_changes_count: number;
    }>(readRes.body);
    expect(readDoc.rev_id).toMatch(/^rev_/);
    expect(readDoc.pending_track_changes_count).toBe(0);

    // 2. Missing base_revision_id on REST full-file new_content for existing file -> 422 missing_base_revision
    const missingBaseRes = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentToken,
        body: {
          title: 'Unanchored rewrite',
          rationale: 'Missing base revision should be blocked',
          edits: [{ path: 'introduction.tex', new_content: introV0.replace('motivates', 'frames') }],
        },
      },
    );
    expect(missingBaseRes.status).toBe(422);
    expect(missingBaseRes.data.error.code).toBe('missing_base_revision');

    // Mutually exclusive new_content + hunks -> 400 invalid_proposal_edit
    const bothSpecRes = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentToken,
        body: {
          title: 'Ambiguous edit',
          rationale: 'Both new_content and hunks',
          base_revision_id: readDoc.rev_id,
          edits: [
            {
              path: 'introduction.tex',
              new_content: introV0,
              hunks: [
                {
                  start_line: 2,
                  end_line: 2,
                  expected_text: 'First paragraph motivates the problem clearly.',
                  replacement_text: 'First paragraph frames the problem clearly.',
                },
              ],
            },
          ],
        },
      },
    );
    expect(bothSpecRes.status).toBe(400);
    expect(bothSpecRes.data.error.code).toBe('invalid_proposal_edit');

    // Bad base_etags -> 409 base_etag_mismatch
    const badEtagRes = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentToken,
        body: {
          title: 'Bad ETag',
          rationale: 'Testing ETag verification',
          base_revision_id: readDoc.rev_id,
          base_etags: { 'introduction.tex': '"0000000000000000000000000000000000000000000000000000000000000000"' },
          edits: [{ path: 'introduction.tex', new_content: introV0 }],
        },
      },
    );
    expect(badEtagRes.status).toBe(409);
    expect(badEtagRes.data.error.code).toBe('base_etag_mismatch');

    // 3. Human edits final paragraph at t1 (the exact reported \textcolor{blue} scenario!)
    const humanAddition =
      '\\textcolor{blue}{Now I changed this after what the agent proposed.}';
    const introV1 = introV0.replace(
      'Final paragraph states our contributions.',
      `Final paragraph states our contributions. ${humanAddition}`,
    );
    harness.server.crdt.applyMinimalDeltaMerge(pid, introFileId, introV1, { kind: 'seed' });

    // 4a. Agent submits DISJOINT first-paragraph edit anchored at t0 -> succeeds as auto_rebased!
    const agentDisjoint = introV0.replace(
      'First paragraph motivates the problem clearly.',
      'First paragraph motivates the collaborative writing problem clearly.',
    );
    const disjointCall = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'create_proposal',
      arguments: {
        title: 'Refine opening sentence',
        rationale: 'Clarifies collaborative writing scope',
        base_rev_id: readDoc.rev_id,
        base_etags: { 'introduction.tex': readDoc.etag },
        edits: [{ path: 'introduction.tex', new_content: agentDisjoint }],
      },
    });
    expect(disjointCall.body.result?.isError).toBeFalsy();
    const disjointData = parseMcpJson<{
      proposal_id: string;
      mergeability: string;
      auto_rebased: boolean;
      drift_notice: string | null;
    }>(disjointCall.body);
    expect(disjointData.mergeability).toBe('auto_rebased');
    expect(disjointData.auto_rebased).toBe(true);
    expect(disjointData.drift_notice).toBeTruthy();

    // Two-Lens getProposalDetail returns merged preview preserving BOTH edits!
    const detailRes = await apiJson<{
      proposal: {
        files: Record<
          string,
          {
            base: string;
            proposed: string;
            current: string;
            merged: string;
            merged_hash: string;
            has_drift: boolean;
            no_op_merge: boolean;
          }
        >;
        live_head_vector: Record<string, string>;
        merge_warnings: unknown[];
        track_change_overlaps: unknown[];
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${disjointData.proposal_id}`, {
      token: aliceToken,
    });
    expect(detailRes.status).toBe(200);
    const fileDetail = detailRes.data.proposal.files['introduction.tex'];
    expect(fileDetail.has_drift).toBe(true);
    expect(fileDetail.no_op_merge).toBe(false);
    expect(fileDetail.merged).toContain('collaborative writing problem clearly.');
    expect(fileDetail.merged).toContain(humanAddition);
    expect(fileDetail.merged_hash).toMatch(/^[a-f0-9]{64}$/);

    // 4b. Agent submits OVERLAPPING final-paragraph edit anchored at t0 via MCP (default reject_on_conflict) -> 409 stale_base_conflict!
    const agentClashing = introV0.replace(
      'Final paragraph states our contributions.',
      'Final paragraph enumerates our three core contributions.',
    );
    const clashCall = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'create_proposal',
      arguments: {
        title: 'Rewrite final paragraph',
        rationale: 'Enumerate contributions',
        base_rev_id: readDoc.rev_id,
        edits: [{ path: 'introduction.tex', new_content: agentClashing }],
      },
    });
    expect(clashCall.body.result?.isError).toBe(true);
    const clashErr = parseMcpJson<{
      error: {
        code: string;
        details: {
          base_rev_id: string;
          current_rev_id: string;
          escalation_reasons: string[];
          conflicts: Array<{ ours_text: string; theirs_text: string }>;
        };
      };
    }>(clashCall.body);
    expect(clashErr.error.code).toBe('stale_base_conflict');
    expect(clashErr.error.details.base_rev_id).toBe(readDoc.rev_id);
    expect(clashErr.error.details.current_rev_id).not.toBe(readDoc.rev_id);
    expect(clashErr.error.details.conflicts.length).toBeGreaterThan(0);

    // Same clashing edit with conflict_policy: 'stage_with_conflicts' stages cleanly as conflicted!
    const stagedClashCall = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'create_proposal',
      arguments: {
        title: 'Rewrite final paragraph (staged)',
        rationale: 'Stage conflict for human review',
        base_rev_id: readDoc.rev_id,
        conflict_policy: 'stage_with_conflicts',
        edits: [{ path: 'introduction.tex', new_content: agentClashing }],
      },
    });
    expect(stagedClashCall.body.result?.isError).toBeFalsy();
    const stagedClashData = parseMcpJson<{ proposal_id: string; mergeability: string }>(
      stagedClashCall.body,
    );
    expect(stagedClashData.mergeability).toBe('conflicted');

    // Regression (#437): conflicted proposal where threeWayTextMerge keeps `ours` in `merged` MUST NOT report no_op_merge: true!
    const stagedClashCheck = await apiJson<{ mergeability: string; no_op_merge: boolean }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${stagedClashData.proposal_id}/check-conflicts`,
      { method: 'POST', token: aliceToken, body: {} },
    );
    expect(stagedClashCheck.status).toBe(200);
    expect(stagedClashCheck.data.mergeability).toBe('conflicted');
    expect(stagedClashCheck.data.no_op_merge).toBe(false);

    const stagedClashDetail = await apiJson<{
      proposal: {
        files: Record<string, { merged: string; current: string; no_op_merge: boolean }>;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${stagedClashData.proposal_id}`, {
      token: aliceToken,
    });
    expect(stagedClashDetail.status).toBe(200);
    expect(stagedClashDetail.data.proposal.files['introduction.tex'].merged).toBe(
      stagedClashDetail.data.proposal.files['introduction.tex'].current,
    );
    expect(stagedClashDetail.data.proposal.files['introduction.tex'].no_op_merge).toBe(false);

    // Merge the disjoint auto-rebased proposal with OCC tokens -> preserves Human's \textcolor{blue}{...}!
    const mergeOk = await apiJson<{ proposal: { status: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${disjointData.proposal_id}/merge`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          expected_live_head_vector: detailRes.data.proposal.live_head_vector,
          expected_merged_hashes: { 'introduction.tex': fileDetail.merged_hash },
        },
      },
    );
    expect(mergeOk.status).toBe(200);
    const mergedLive = harness.server.crdt.getFileText(pid, introFileId);
    expect(mergedLive).toContain('collaborative writing problem clearly.');
    expect(mergedLive).toContain(humanAddition);
  });

  it('segment-based applyResolutionsToMergedText accurately resolves duplicate substrings and pure delete-vs-modify without indexOf corruption', () => {
    // Case A: duplicate sentence where only the SECOND occurrence conflicts
    const base = 'Repeated sentence.\n\nMiddle untouched.\n\nRepeated sentence.\n';
    const ours = 'Repeated sentence.\n\nMiddle untouched.\n\nRepeated sentence (ours).\n';
    const theirs = 'Repeated sentence.\n\nMiddle untouched.\n\nRepeated sentence (theirs).\n';

    const resolved = applyResolutionsToMergedText(
      base,
      ours,
      theirs,
      [
        {
          id: 'hnk_dup',
          file_id: null,
          file_path: 'main.tex',
          section_path: null,
          unit_kind: 'sentence',
          start_line: 5,
          end_line: 5,
          base_text: 'Repeated sentence.\n',
          ours_text: 'Repeated sentence (ours).\n',
          theirs_text: 'Repeated sentence (theirs).\n',
          syntax_risk: 'none',
        },
      ],
      { hnk_dup: { kind: 'accept_incoming' } },
      'main.tex',
    );
    expect(resolved).toBe('Repeated sentence.\n\nMiddle untouched.\n\nRepeated sentence (theirs).\n');

    // Case B: pure deletion on ours vs modification on theirs (ours_text === '')
    const baseDel = 'Intro line.\n\nRemovable sentence.\n\nOutro line.\n';
    const oursDel = 'Intro line.\n\n\n\nOutro line.\n';
    const theirsDel = 'Intro line.\n\nUpdated removable sentence.\n\nOutro line.\n';
    const resolvedDel = applyResolutionsToMergedText(
      baseDel,
      oursDel,
      theirsDel,
      [
        {
          id: 'hnk_del',
          file_id: null,
          file_path: 'main.tex',
          section_path: null,
          unit_kind: 'sentence',
          start_line: 3,
          end_line: 3,
          base_text: 'Removable sentence.',
          ours_text: '',
          theirs_text: 'Updated removable sentence.',
          syntax_risk: 'none',
        },
      ],
      { hnk_del: { kind: 'accept_incoming' } },
      'main.tex',
    );
    expect(resolvedDel).toContain('Intro line.');
    expect(resolvedDel).toContain('Updated removable sentence.');
    expect(resolvedDel).toContain('Outro line.');
    // Ensure it was placed in the middle, NOT appended after Outro line
    expect(resolvedDel.indexOf('Updated removable sentence.')).toBeLessThan(
      resolvedDel.indexOf('Outro line.'),
    );
  });

  it('S3: enforces unconditional OCC on clean proposals (expected_live_head_vector + expected_merged_hashes) and synchronous CRDT CAS', async () => {
    const { harness, pid, mainFileId, aliceToken, agentId, agentToken } = await setupProject();
    const baseText = 'Paragraph A original.\n\nParagraph B original.\n';
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, baseText, { kind: 'seed' });

    const rev0 = (
      await apiJson<{ revision: { id: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/revisions`,
        { method: 'POST', token: aliceToken, body: { label: 'Base rev' } },
      )
    ).data.revision.id;

    // Agent edits Paragraph A cleanly
    const prop = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentToken,
        body: {
          title: 'Edit Paragraph A',
          rationale: 'Polish A',
          base_revision_id: rev0,
          edits: [
            { path: 'main.tex', new_content: 'Paragraph A improved.\n\nParagraph B original.\n' },
          ],
        },
      },
    );
    expect(prop.status).toBe(201);

    const detail = await apiJson<{
      proposal: {
        live_head_vector: Record<string, string>;
        files: Record<string, { merged_hash: string }>;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${prop.data.proposal.id}`, {
      token: aliceToken,
    });
    const staleVectors = detail.data.proposal.live_head_vector;
    const staleHash = detail.data.proposal.files['main.tex'].merged_hash;

    // Collaborator edits Paragraph B BEFORE Alice clicks Accept (no conflict, but merged_hash changed!)
    harness.server.crdt.applyMinimalDeltaMerge(
      pid,
      mainFileId,
      'Paragraph A original.\n\nParagraph B edited by Bob.\n',
      { kind: 'seed' },
    );

    // Unconditional OCC rejects stale expected_live_head_vector + expected_merged_hashes with 409!
    const occReject = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${prop.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          expected_live_head_vector: staleVectors,
          expected_merged_hashes: { 'main.tex': staleHash },
        },
      },
    );
    expect(occReject.status).toBe(409);
    expect(occReject.data.error.code).toBe('live_head_changed');

    // Direct synchronous CRDT CAS test: stale preVectors aborts with ZERO mutations
    const casFail = harness.server.crdt.applyMinimalDeltaMergeBatchIfUnchanged(
      pid,
      [{ fileId: mainFileId, mergedText: 'SHOULD NOT APPLY' }],
      staleVectors,
      { kind: 'proposal_merge', proposalId: prop.data.proposal.id },
    );
    expect(casFail.applied).toBe(false);
    expect(casFail.driftedFileIds).toEqual([mainFileId]);
    expect(harness.server.crdt.getFileText(pid, mainFileId)).toContain('Paragraph B edited by Bob.');
  });

  it('S8: Stage-2 escalates atomic equation co-edits and cross-file ref_integrity_regression', async () => {
    const { harness, pid, mainFileId, aliceToken, agentId, agentToken } = await setupProject();

    // 1. Atomic equation environment co-edit on DIFFERENT lines must NOT silently auto-merge
    const eqBase = [
      '\\documentclass{article}',
      '\\begin{document}',
      '\\section{Math}\\label{sec:math}',
      '\\begin{equation}',
      '  a = b + c \\\\',
      '  d = e + f',
      '\\end{equation}',
      '\\end{document}',
      '',
    ].join('\n');
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, eqBase, { kind: 'seed' });
    const eqRev = (
      await apiJson<{ revision: { id: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/revisions`,
        { method: 'POST', token: aliceToken, body: { label: 'Eq base' } },
      )
    ).data.revision.id;

    // Human edits line 1 inside equation; Agent edits line 2 inside equation
    const eqHuman = eqBase.replace('a = b + c', 'a = 2b + c');
    const eqAgent = eqBase.replace('d = e + f', 'd = e + 2f');
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, eqHuman, { kind: 'seed' });

    const eqProp = await apiJson<{ proposal: { id: string; mergeability: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentToken,
        body: {
          title: 'Update second equation line',
          rationale: 'Scale f by 2',
          base_revision_id: eqRev,
          conflict_policy: 'stage_with_conflicts',
          edits: [{ path: 'main.tex', new_content: eqAgent }],
        },
      },
    );
    expect(eqProp.status).toBe(201);
    expect(eqProp.data.proposal.mergeability).toBe('conflicted');

    // 2. Cross-file / cross-section ref_integrity_regression: Human deletes \label{sec:math}, Agent adds \ref{sec:math}
    const refBase = [
      '\\documentclass{article}',
      '\\begin{document}',
      '\\section{Math}\\label{sec:math}',
      'Math body.',
      '',
      '\\section{Results}',
      'Results body.',
      '\\end{document}',
      '',
    ].join('\n');
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, refBase, { kind: 'seed' });
    const refRev = (
      await apiJson<{ revision: { id: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/revisions`,
        { method: 'POST', token: aliceToken, body: { label: 'Ref base' } },
      )
    ).data.revision.id;

    // Human renames label to sec:analysis
    harness.server.crdt.applyMinimalDeltaMerge(
      pid,
      mainFileId,
      refBase.replace('\\label{sec:math}', '\\label{sec:analysis}'),
      { kind: 'seed' },
    );

    // Agent references \ref{sec:math} in Results (disjoint paragraph, but breaks ref integrity on merge!)
    const refProp = await apiJson<{ proposal: { id: string; mergeability: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentToken,
        body: {
          title: 'Reference Math section',
          rationale: 'Link results to math section',
          base_revision_id: refRev,
          conflict_policy: 'stage_with_conflicts',
          edits: [
            {
              path: 'main.tex',
              new_content: refBase.replace('Results body.', 'Results body (see Section~\\ref{sec:math}).'),
            },
          ],
        },
      },
    );
    expect(refProp.status).toBe(201);
    expect(refProp.data.proposal.mergeability).toBe('conflicted');

    const checkRef = await apiJson<{
      merge_warnings: Array<{ kind: string; severity: string }>;
    }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${refProp.data.proposal.id}/check-conflicts`,
      { method: 'POST', token: aliceToken, body: {} },
    );
    expect(
      checkRef.data.merge_warnings.some(
        (w) => w.kind === 'ref_integrity_regression' && w.severity === 'blocking',
      ),
    ).toBe(true);

    // Unacknowledged merge is blocked with 409 merge_warnings_require_acknowledgement
    const blockedMerge = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${refProp.data.proposal.id}/merge`,
      { method: 'POST', token: aliceToken, body: {} },
    );
    expect(blockedMerge.status).toBe(409);
    expect(blockedMerge.data.error.code).toBe('merge_warnings_require_acknowledgement');
  });

  it('S6: multi-file updateProposal with explicit base_revision_id carries forward untouched files via 3-way merge and writes 2-parent rebase commit', async () => {
    const { harness, pid, mainFileId, aliceToken, agentId, agentToken } = await setupProject();

    const mainV0 = 'Main intro v0.\n\nMain body v0.\n';
    const appV0 = 'Appendix A v0.\n\nAppendix B v0.\n';
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, mainV0, { kind: 'seed' });
    const appCreate = await apiJson<{ file: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files`,
      { method: 'POST', token: aliceToken, body: { path: 'appendix.tex', kind: 'text', initial_content: appV0 } },
    );
    const appFileId = appCreate.data.file.id;
    const rev0 = (
      await apiJson<{ revision: { id: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/revisions`,
        { method: 'POST', token: aliceToken, body: { label: 'Multi-file v0' } },
      )
    ).data.revision.id;

    // Agent creates 2-file proposal touching main.tex AND appendix.tex
    const propRes = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentToken,
        body: {
          title: 'Update main and appendix',
          rationale: 'Sync both files',
          base_revision_id: rev0,
          edits: [
            { path: 'main.tex', new_content: 'Main intro agent.\n\nMain body v0.\n' },
            { path: 'appendix.tex', new_content: 'Appendix A agent.\n\nAppendix B v0.\n' },
          ],
        },
      },
    );
    expect(propRes.status).toBe(201);
    const propId = propRes.data.proposal.id;

    // Human edits main.tex intro (clashing!) AND appendix.tex B (disjoint!)
    harness.server.crdt.applyMinimalDeltaMerge(
      pid,
      mainFileId,
      'Main intro human.\n\nMain body v0.\n',
      { kind: 'seed' },
    );
    harness.server.crdt.applyMinimalDeltaMerge(
      pid,
      appFileId,
      'Appendix A v0.\n\nAppendix B human.\n',
      { kind: 'seed' },
    );
    const rev1 = (
      await apiJson<{ revision: { id: string; git_commit_oid: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/revisions`,
        { method: 'POST', token: aliceToken, body: { label: 'Human edits v1' } },
      )
    ).data.revision;

    // Reject rebase_to_latest + edits without base_revision_id (400)
    const badRebase = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${propId}`,
      {
        method: 'PATCH',
        token: agentToken,
        body: {
          rebase_to_latest: true,
          edits: [{ path: 'main.tex', new_content: 'Main intro reconciled.\n\nMain body v0.\n' }],
        },
      },
    );
    expect(badRebase.status).toBe(400);
    expect(badRebase.data.error.code).toBe('invalid_rebase_with_edits');

    // Agent calls updateProposal with base_revision_id = rev1 editing ONLY main.tex -> appendix.tex is carried forward cleanly!
    const updRes = await apiJson<{
      proposal: { id: string; base_revision_id: string; head_commit_oid: string; mergeability: string };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${propId}`, {
      method: 'PATCH',
      token: agentToken,
      body: {
        base_revision_id: rev1.id,
        rationale_append: 'Reconciled main intro with human edit',
        edits: [
          { path: 'main.tex', new_content: 'Main intro human + agent.\n\nMain body v0.\n' },
        ],
      },
    });
    expect(updRes.status).toBe(200);
    expect(updRes.data.proposal.base_revision_id).toBe(rev1.id);
    expect(updRes.data.proposal.mergeability).toBe('clean');

    // Verify 2-parent rebase commit AND carried-forward appendix.tex containing BOTH Agent A and Human B!
    const commitInfo = await harness.server.git.getCommitInfo(pid, updRes.data.proposal.head_commit_oid);
    expect(commitInfo?.parents).toHaveLength(2);
    expect(commitInfo?.parents[0]).toBe(rev1.git_commit_oid);

    const carriedApp = await harness.server.git.readFileAtCommit(
      pid,
      updRes.data.proposal.head_commit_oid,
      'appendix.tex',
    );
    expect(carriedApp).toContain('Appendix A agent.');
    expect(carriedApp).toContain('Appendix B human.');
  });

  it('S7: detects Track-Change overlaps (409 track_change_overlap), marks overlapping CRDT marks staleAfterMerge with track_change_policy=mark_stale, and compiles merged PDF preview', async () => {
    let compiledMainText = '';
    const { harness, pid, mainFileId, aliceId, aliceToken, agentToken } = await setupProject({
      compileRunner: async ({ workDir, outDir }) => {
        compiledMainText = await fs.readFile(path.join(workDir, 'main.tex'), 'utf8');
        const pdfPath = path.join(outDir, 'main.pdf');
        await fs.mkdir(outDir, { recursive: true });
        await fs.writeFile(pdfPath, '%PDF-1.4\n1 0 obj<</Type/Pages/Count 1>>endobj\n%%EOF\n');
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

    const baseText = 'First paragraph alpha.\n\nSecond paragraph beta.\n';
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, baseText, { kind: 'seed' });
    const rev0 = (
      await apiJson<{ revision: { id: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/revisions`,
        { method: 'POST', token: aliceToken, body: { label: 'TC Base' } },
      )
    ).data.revision.id;

    // Insert a pending Track Change on "First paragraph alpha."
    const docKey = `${pid}:file:${mainFileId}`;
    harness.server.crdt.withDoc(
      docKey,
      (doc) => {
        const ytext = doc.getText(YJS_TEXT_FIELD);
        const fromRel = Y.createRelativePositionFromTypeIndex(ytext, 0);
        const toRel = Y.createRelativePositionFromTypeIndex(ytext, 22);
        doc.getMap(YJS_TRACK_CHANGES_FIELD).set('tc_overlap_1', {
          id: 'tc_overlap_1',
          kind: 'replace',
          fileId: mainFileId,
          filePath: 'main.tex',
          fromRelPosJson: JSON.stringify(Y.relativePositionToJSON(fromRel)),
          toRelPosJson: JSON.stringify(Y.relativePositionToJSON(toRel)),
          deletedText: 'First paragraph alpha.',
          insertedText: 'First paragraph gamma.',
          authorPrincipalId: aliceId,
          authorName: 'Alice CM',
          authorColor: '#2563eb',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      },
      true,
    );

    // MCP read_document reports pending_track_changes_count === 1
    const readRes = await mcpCall(harness.baseUrl, pid, agentToken, 'tools/call', {
      name: 'read_document',
      arguments: { path: 'main.tex' },
    });
    const readDoc = parseMcpJson<{ pending_track_changes_count: number }>(readRes.body);
    expect(readDoc.pending_track_changes_count).toBe(1);

    // Human edits Second paragraph (disjoint from Agent's First paragraph edit)
    harness.server.crdt.applyMinimalDeltaMerge(
      pid,
      mainFileId,
      'First paragraph alpha.\n\nSecond paragraph live-human-edit.\n',
      { kind: 'seed' },
    );

    // Agent creates proposal modifying First paragraph (anchored at rev0)
    const prop = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentToken,
        body: {
          title: 'Refine first paragraph',
          rationale: 'Polishes alpha sentence',
          base_revision_id: rev0,
          edits: [
            {
              path: 'main.tex',
              new_content: 'First paragraph polished.\n\nSecond paragraph beta.\n',
            },
          ],
        },
      },
    );
    expect(prop.status).toBe(201);
    const propId = prop.data.proposal.id;

    // Proposal PDF Preview compiles the 3-way MERGED tree (containing BOTH agent's polished first paragraph AND human's live second paragraph!)
    const compileRes = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${propId}/compile`,
      { method: 'POST', token: aliceToken, body: {} },
    );
    expect(compileRes.status).toBe(200);
    expect(compiledMainText).toContain('First paragraph polished.');
    expect(compiledMainText).toContain('Second paragraph live-human-edit.');

    // Default merge blocks on pending Track-Change overlap (409 track_change_overlap)
    const tcBlocked = await apiJson<{
      error: { code: string; details: { track_change_overlaps: Array<{ change_id: string }> } };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${propId}/merge`, {
      method: 'POST',
      token: aliceToken,
      body: {},
    });
    expect(tcBlocked.status).toBe(409);
    expect(tcBlocked.data.error.code).toBe('track_change_overlap');
    expect(tcBlocked.data.error.details.track_change_overlaps[0].change_id).toBe('tc_overlap_1');

    // Merge with track_change_policy: 'mark_stale' succeeds AND marks tc_overlap_1 staleAfterMerge atomically!
    const tcMerged = await apiJson<{ proposal: { status: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${propId}/merge`,
      {
        method: 'POST',
        token: aliceToken,
        body: { track_change_policy: 'mark_stale' },
      },
    );
    expect(tcMerged.status).toBe(200);

    const tcAfter = harness.server.crdt.listTrackChanges(pid, 'main.tex');
    const marked = tcAfter.find((c) => c.id === 'tc_overlap_1');
    expect(marked?.stale_after_merge?.proposalId).toBe(propId);
  });

  it('Git HTTP push anchors base_commit_oid to merge-base (preserving human drift) and auto-snapshot re-evaluates open proposals via SSE', async () => {
    const { harness, pid, mainFileId, aliceToken, agentToken } = await setupProject({
      autoSnapshotIdleMs: 60,
    });

    const baseText = 'Section 1 base.\n\nSection 2 base.\n';
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, baseText, { kind: 'seed' });
    await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/revisions`, {
      method: 'POST',
      token: aliceToken,
      body: { label: 'Git push base' },
    });

    // Clone repo at t0
    const cloneDir = await fs.mkdtemp(path.join(os.tmpdir(), 'colatex-git-anchor-'));
    tmpDirs.push(cloneDir);
    const gitUrl = `${harness.baseUrl.replace('http://', `http://colatex:${encodeURIComponent(agentToken)}@`)}/git/${pid}.git`;
    await execFileAsync('git', ['clone', gitUrl, cloneDir]);
    await execFileAsync('git', ['-C', cloneDir, 'config', 'user.name', 'Claude CM']);
    await execFileAsync('git', ['-C', cloneDir, 'config', 'user.email', 'claude@colatex.local']);

    // Human edits Section 2 on live CRDT at t1 (after agent cloned!)
    harness.server.crdt.applyMinimalDeltaMerge(
      pid,
      mainFileId,
      'Section 1 base.\n\nSection 2 human live addition.\n',
      { kind: 'seed' },
    );

    // Agent commits edit to Section 1 based on t0 and pushes HEAD:refs/for/proposal
    await fs.writeFile(
      path.join(cloneDir, 'main.tex'),
      'Section 1 git-pushed edit.\n\nSection 2 base.\n',
      'utf8',
    );
    await execFileAsync('git', ['-C', cloneDir, 'add', 'main.tex']);
    await execFileAsync('git', ['-C', cloneDir, 'commit', '-m', 'Update Section 1 via git push']);
    await execFileAsync('git', ['-C', cloneDir, 'push', 'origin', 'HEAD:refs/for/proposal']);

    const listRes = await apiJson<{ proposals: Array<{ id: string; mergeability: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      { token: aliceToken },
    );
    expect(listRes.data.proposals).toHaveLength(1);
    const gitProp = listRes.data.proposals[0];
    expect(gitProp.mergeability).toBe('auto_rebased');

    // Subscribe to eventBus and edit Section 1 live -> auto-snapshot re-evaluates gitProp to 'conflicted' and broadcasts proposal.updated!
    const updatedEvents: Array<{ proposal_id?: string; mergeability?: string }> = [];
    const unsub = harness.server.eventBus.subscribe(pid, (ev) => {
      if (ev.type === 'proposal.updated') {
        updatedEvents.push(ev.payload as { proposal_id?: string; mergeability?: string });
      }
    });
    try {
      harness.server.crdt.applyMinimalDeltaMerge(
        pid,
        mainFileId,
        'Section 1 conflicting human edit.\n\nSection 2 human live addition.\n',
        { kind: 'seed' },
      );
      harness.server.crdt.recordHumanEdit(pid);
      await new Promise((r) => setTimeout(r, 320));
      expect(
        updatedEvents.some(
          (e) => e.proposal_id === gitProp.id && e.mergeability === 'conflicted',
        ),
      ).toBe(true);
    } finally {
      unsub();
    }
  });

  it('immediately supersedes same-author open proposals on createProposal(supersedes_proposal_ids) and emits proposal.updated while leaving other authors open until merge', async () => {
    const { harness, pid, mainFileId, aliceToken, agentId, agentToken } = await setupProject();

    // Register a second competing agent
    const agent2 = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: aliceToken,
        body: { handle: 'rival_bot', display_name: 'Rival Bot', capability: 'proposer' },
      },
    );
    const baseText = harness.server.crdt.getFileText(pid, mainFileId);
    const rev0 = harness.server.sqlite.getProjectById(pid)!.head_revision_id!;

    // Agent 1 creates its v1 proposal; Agent 2 creates a rival open proposal
    const ownOld = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentToken,
        body: {
          title: 'Agent 1 draft v1',
          rationale: 'Initial pass',
          base_revision_id: rev0,
          edits: [{ path: 'main.tex', new_content: `${baseText}\n% v1\n` }],
        },
      },
    );
    expect(ownOld.status).toBe(201);

    const rivalProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agent2.data.agent_token,
        body: {
          title: 'Rival agent draft',
          rationale: 'Alternative framing',
          base_revision_id: rev0,
          edits: [{ path: 'main.tex', new_content: `${baseText}\n% rival\n` }],
        },
      },
    );
    expect(rivalProp.status).toBe(201);

    const updatedEvents: Array<{
      proposal_id?: string;
      status?: string;
      superseded_by_proposal_id?: string;
    }> = [];
    const unsub = harness.server.eventBus.subscribe(pid, (ev) => {
      if (ev.type === 'proposal.updated') {
        updatedEvents.push(
          ev.payload as {
            proposal_id?: string;
            status?: string;
            superseded_by_proposal_id?: string;
          },
        );
      }
    });

    try {
      // Agent 1 creates v2 superseding BOTH its own v1 AND the rival's proposal
      const ownNew = await apiJson<{ proposal: { id: string; supersedes_proposal_ids: string[] } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/proposals`,
        {
          method: 'POST',
          token: agentToken,
          body: {
            title: 'Agent 1 draft v2',
            rationale: 'Improved replacement draft',
            base_revision_id: rev0,
            supersedes_proposal_ids: [ownOld.data.proposal.id, rivalProp.data.proposal.id],
            edits: [{ path: 'main.tex', new_content: `${baseText}\n% v2\n` }],
          },
        },
      );
      expect(ownNew.status).toBe(201);

      // Own v1 is IMMEDIATELY marked superseded with superseded_by_proposal_id === ownNew.id
      const oldAfter = harness.server.sqlite.getProposalById(pid, ownOld.data.proposal.id)!;
      expect(oldAfter.status).toBe('superseded');
      expect(oldAfter.superseded_by_proposal_id).toBe(ownNew.data.proposal.id);

      // proposal.updated event emitted for own v1
      expect(
        updatedEvents.some(
          (e) =>
            e.proposal_id === ownOld.data.proposal.id &&
            e.status === 'superseded' &&
            e.superseded_by_proposal_id === ownNew.data.proposal.id,
        ),
      ).toBe(true);

      // Rival agent's proposal remains OPEN until merge (not silently closed by another agent!)
      const rivalAfter = harness.server.sqlite.getProposalById(pid, rivalProp.data.proposal.id)!;
      expect(rivalAfter.status).toBe('open');
      expect(rivalAfter.superseded_by_proposal_id).toBeNull();

      // Revoke agent1, register a replacement agent for the same owner (reusing handle), and
      // pass a shortened >=10-char prefix of ownNew.id -> normalizes to full ID and immediately supersedes!
      await apiJson(
        harness.baseUrl,
        `/api/v1/projects/${pid}/agents/${agentId}`,
        { method: 'PATCH', token: aliceToken, body: { status: 'revoked' } },
      );
      const replacedAgent = await apiJson<{ principal: { id: string }; agent_token: string }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/agents`,
        {
          method: 'POST',
          token: aliceToken,
          body: { handle: 'claude_cm', display_name: 'Claude CM v2', capability: 'proposer' },
        },
      );
      expect(replacedAgent.status).toBe(201);

      // Use a unique shortened prefix (past the shared UUIDv7 millisecond timestamp)
      const shortPrefix = ownNew.data.proposal.id.slice(0, 17);
      const replacementProp = await apiJson<{
        proposal: { id: string; supersedes_proposal_ids: string[] };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
        method: 'POST',
        token: replacedAgent.data.agent_token,
        body: {
          title: 'Replacement agent v3',
          rationale: 'Superseding revoked predecessor draft via short prefix',
          base_revision_id: rev0,
          supersedes_proposal_ids: [shortPrefix],
          edits: [{ path: 'main.tex', new_content: `${baseText}\n% v3\n` }],
        },
      });
      expect(replacementProp.status).toBe(201);
      // Short prefix was normalized to full canonical proposal ID
      expect(replacementProp.data.proposal.supersedes_proposal_ids).toEqual([
        ownNew.data.proposal.id,
      ]);
      // Revoked predecessor's open proposal owned by the same human was immediately superseded!
      const v2After = harness.server.sqlite.getProposalById(pid, ownNew.data.proposal.id)!;
      expect(v2After.status).toBe('superseded');
      expect(v2After.superseded_by_proposal_id).toBe(replacementProp.data.proposal.id);
    } finally {
      unsub();
    }
  });
});
