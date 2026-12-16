import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { apiJson, startTestServer, type TestHarness } from './helpers.js';

describe('Proposals, Minimal-Delta CRDT Merge, Two-Stage LaTeX/BibTeX Merge & Conflict Resolution', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await startTestServer();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  async function setupProjectWithAgents() {
    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice', display_name: 'Alice Chen' } },
    );
    const proj = await apiJson<{ project: { id: string; invite_code: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      {
        method: 'POST',
        token: alice.data.token,
        body: { name: 'Merge Test Paper', template: 'article' },
      },
    );
    const pid = proj.data.project.id;

    const bob = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: {
          handle: 'bob',
          display_name: 'Bob Lee',
          invite_code: proj.data.project.invite_code,
        },
      },
    );

    const agentA = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: alice.data.token,
        body: {
          handle: 'clarity-bot',
          display_name: 'Clarity Bot',
          capability: 'proposer',
          harness_hint: 'antigravity',
          model_hint: 'gemini-2.5-pro',
        },
      },
    );
    const agentB = await apiJson<{ principal: { id: string }; agent_token: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/agents`,
      {
        method: 'POST',
        token: bob.data.token,
        body: {
          handle: 'bib-bot',
          display_name: 'Citation Bot',
          capability: 'proposer',
          harness_hint: 'claude-code',
        },
      },
    );

    const manifest = await apiJson<{ files: Array<{ id: string; path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: alice.data.token },
    );
    const mainFileId = manifest.data.files.find((f) => f.path === 'main.tex')!.id;
    const bibFileId = manifest.data.files.find((f) => f.path === 'refs.bib')!.id;

    return {
      pid,
      mainFileId,
      bibFileId,
      aliceToken: alice.data.token,
      bobToken: bob.data.token,
      agentAToken: agentA.data.agent_token,
      agentAId: agentA.data.principal.id,
      agentBToken: agentB.data.agent_token,
      agentBId: agentB.data.principal.id,
    };
  }

  it('enforces mandatory rationale (422), max_open_proposals=5 (429), owner_staged visibility, and InkSync verification badges', async () => {
    const { pid, aliceToken, bobToken, agentAToken } = await setupProjectWithAgents();

    // Missing/empty rationale -> 422
    const badRationale = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'No rationale',
          rationale: '   ',
          edits: [{ path: 'main.tex', new_content: 'updated' }],
        },
      },
    );
    expect(badRationale.status).toBe(422);
    expect(badRationale.data.error.code).toBe('missing_rationale');

    // Create owner_staged proposal with missing \cite{nonexistent2025} -> badges catch missing_cite
    const initialRevId = harness.server.sqlite.getProjectById(pid)!.head_revision_id!;
    const staged = await apiJson<{
      proposal: {
        id: string;
        visibility: string;
        verification_badges: { ref_integrity: string; missing_cites?: string[] };
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: agentAToken,
      body: {
        title: 'Staged draft with broken cite',
        rationale: 'Drafting introduction citations',
        base_revision_id: initialRevId,
        visibility: 'owner_staged',
        edits: [
          {
            path: 'main.tex',
            new_content: '\\documentclass{article}\n\\begin{document}\nSee \\cite{nonexistent2025}.\n\\end{document}\n',
          },
        ],
      },
    });
    expect(staged.status).toBe(201);
    expect(staged.data.proposal.visibility).toBe('owner_staged');
    expect(staged.data.proposal.verification_badges.ref_integrity).toBe('missing_cite');
    expect(staged.data.proposal.verification_badges.missing_cites).toContain('nonexistent2025');

    // Bob (not sponsor) cannot see Alice's agent's owner_staged proposal
    const bobList1 = await apiJson<{ proposals: Array<{ id: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      { token: bobToken },
    );
    expect(bobList1.data.proposals.map((p) => p.id)).not.toContain(staged.data.proposal.id);

    // Alice promotes owner_staged -> team_visible (Sponsor-to-Share)
    const shareRes = await apiJson<{ proposal: { visibility: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${staged.data.proposal.id}/visibility`,
      { method: 'PATCH', token: aliceToken, body: { visibility: 'team_visible' } },
    );
    expect(shareRes.status).toBe(200);
    expect(shareRes.data.proposal.visibility).toBe('team_visible');

    const bobList2 = await apiJson<{ proposals: Array<{ id: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      { token: bobToken },
    );
    expect(bobList2.data.proposals.map((p) => p.id)).toContain(staged.data.proposal.id);

    // Create 4 more proposals (total 5 open) -> 6th hits max_open_proposals=5 (429)
    for (let i = 2; i <= 5; i++) {
      const r = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
        method: 'POST',
        token: agentAToken,
        body: {
          title: `Draft ${i}`,
          rationale: `Testing open proposal cap #${i}`,
          base_revision_id: initialRevId,
          edits: [{ path: 'main.tex', new_content: `\\documentclass{article}\n\\begin{document}\nDraft ${i}\n\\end{document}\n` }],
        },
      });
      expect(r.status).toBe(201);
    }

    const sixth = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Sixth proposal',
          rationale: 'Should exceed cap',
          base_revision_id: initialRevId,
          edits: [{ path: 'main.tex', new_content: 'sixth' }],
        },
      },
    );
    expect(sixth.status).toBe(429);
    expect(sixth.data.error.code).toBe('max_open_proposals_reached');
  });

  it('merges proposals via minimal-delta CRDT injection preserving live Y.RelativePosition anchors and writing 2-parent Git commit with dual attribution trailers', async () => {
    const { pid, mainFileId, aliceToken, agentAToken } = await setupProjectWithAgents();

    const originalText = harness.server.crdt.getFileText(pid, mainFileId);
    const anchorTarget = 'Our formulation balances accuracy and clarity.';
    const startIdx = originalText.indexOf(anchorTarget);
    expect(startIdx).toBeGreaterThan(0);

    // Capture a live Y.RelativePosition anchor on the Method sentence BEFORE proposal merge
    const relAnchor = harness.server.crdt.computeRelativeAnchor(
      pid,
      mainFileId,
      startIdx,
      startIdx + anchorTarget.length,
    );

    // Agent proposes an edit EARLIER in the file (shifting character offsets!)
    const updatedText = originalText.replace(
      'Attention mechanisms~\\cite{vaswani2017attention} reshaped sequence modeling.',
      'Transformer attention mechanisms~\\cite{vaswani2017attention} fundamentally reshaped sequence modeling across scientific tasks.',
    );

    const propRes = await apiJson<{ proposal: { id: string; head_commit_oid: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Expand introduction opening sentence',
          rationale: 'Clarifies scientific scope of attention mechanisms',
          base_revision_id: harness.server.sqlite.getProjectById(pid)!.head_revision_id!,
          edits: [{ path: 'main.tex', new_content: updatedText }],
        },
      },
    );
    expect(propRes.status).toBe(201);

    // Human Alice accepts & merges proposal
    const mergeRes = await apiJson<{
      proposal: { status: string; merged_revision_id: string };
      revision: { id: string; git_commit_oid: string; parent_commit_oids: string[] };
    }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${propRes.data.proposal.id}/merge`,
      { method: 'POST', token: aliceToken, body: {} },
    );
    expect(mergeRes.status).toBe(200);
    expect(mergeRes.data.proposal.status).toBe('merged');
    // 2-parent merge commit: [pre_merge_main_oid, proposal_head_oid]
    expect(mergeRes.data.revision.parent_commit_oids).toHaveLength(2);
    expect(mergeRes.data.revision.parent_commit_oids[1]).toBe(propRes.data.proposal.head_commit_oid);

    // Check dual attribution trailers in actual bare Git commit!
    const commitInfo = await harness.server.git.getCommitInfo(
      pid,
      mergeRes.data.revision.git_commit_oid,
    );
    expect(commitInfo?.trailers['Approved-by']?.[0]).toContain('Alice Chen');
    expect(commitInfo?.trailers['Proposed-by-Agent']?.[0]).toContain('Clarity Bot');
    expect(commitInfo?.trailers['Agent-Owner']?.[0]).toContain('Alice Chen');
    expect(commitInfo?.trailers['Agent-Harness']?.[0]).toBe('antigravity');
    expect(commitInfo?.trailers['Proposal-Id']?.[0]).toBe(propRes.data.proposal.id);

    // Verify Y.RelativePosition anchor STILL resolves to the exact shifted Method sentence!
    const postMergeText = harness.server.crdt.getFileText(pid, mainFileId);
    expect(postMergeText).toBe(updatedText);

    const resolved = harness.server.crdt.resolveRelativeAnchor(
      pid,
      mainFileId,
      relAnchor.startRelPos,
      relAnchor.endRelPos,
    );
    expect(resolved).not.toBeNull();
    const anchoredSlice = postMergeText.slice(resolved!.startIndex, resolved!.endIndex);
    expect(anchoredSlice).toBe(anchorTarget);
    // Offset genuinely shifted forward because the earlier sentence grew longer!
    expect(resolved!.startIndex).toBeGreaterThan(startIdx);

    // Check Provenance Report reflects agent-assisted merge
    const prov = await apiJson<{
      summary: { agent_assisted_merges: number };
      entries: Array<{ proposal_id: string | null; harness_hint: string | null }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/provenance`, { token: aliceToken });
    expect(prov.data.summary.agent_assisted_merges).toBe(1);
    expect(prov.data.entries.some((e) => e.proposal_id === propRes.data.proposal.id)).toBe(true);
  });

  it('performs Stage-2 LaTeX sentence & BibTeX auto-merge cleanly and resolves true clashes via all resolution actions', async () => {
    const { pid, mainFileId, bibFileId, aliceToken, agentAToken, agentBToken, agentAId } =
      await setupProjectWithAgents();

    // Seed single-line multi-sentence paragraph in main.tex
    const singleLinePara =
      '\\documentclass{article}\n\\begin{document}\nFirst sentence introduces the task. Second sentence explains the baseline. Third sentence reports accuracy.\n\\end{document}\n';
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, singleLinePara, { kind: 'seed' });

    const baseRevRes = await apiJson<{ revision: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/revisions`,
      { method: 'POST', token: aliceToken, body: { label: 'Single-line paragraph base' } },
    );
    const baseRevId = baseRevRes.data.revision.id;
    const baseBib = harness.server.crdt.getFileText(pid, bibFileId);

    // Agent A edits sentence 1 AND appends @article{alpha2025,...} to refs.bib
    const propA = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Edit sentence 1 & add alpha2025',
          rationale: 'Refines opening sentence and adds alpha citation',
          base_revision_id: baseRevId,
          edits: [
            {
              path: 'main.tex',
              new_content: singleLinePara.replace(
                'First sentence introduces the task.',
                'First sentence introduces the collaborative task.',
              ),
            },
            {
              path: 'refs.bib',
              new_content: `${baseBib}\n@article{alpha2025,\n  title={Alpha},\n  author={A. Author},\n  year={2025}\n}\n`,
            },
          ],
        },
      },
    );
    expect(propA.status).toBe(201);

    // Agent B concurrently edits sentence 3 on the SAME line AND appends @article{beta2025,...} to refs.bib
    const propB = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentBToken,
        body: {
          title: 'Edit sentence 3 & add beta2025',
          rationale: 'Refines third sentence and adds beta citation',
          base_revision_id: baseRevId,
          edits: [
            {
              path: 'main.tex',
              new_content: singleLinePara.replace(
                'Third sentence reports accuracy.',
                'Third sentence reports 94.2\\% accuracy.',
              ),
            },
            {
              path: 'refs.bib',
              new_content: `${baseBib}\n@article{beta2025,\n  title={Beta},\n  author={B. Author},\n  year={2025}\n}\n`,
            },
          ],
        },
      },
    );
    expect(propB.status).toBe(201);

    // Both touch the same line -> ClashGroup detected proactively before merge!
    const clashes = await apiJson<{ clash_groups: Array<{ file_path: string; proposal_ids: string[] }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/conflicts`,
      { token: aliceToken },
    );
    expect(clashes.status).toBe(200);
    expect(clashes.data.clash_groups.some((g) => g.file_path === 'main.tex')).toBe(true);

    // Merge Proposal A first
    const mergeA = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${propA.data.proposal.id}/merge`,
      { method: 'POST', token: aliceToken, body: {} },
    );
    expect(mergeA.status).toBe(200);

    // Stage 1 git merge-tree would conflict on single-line paragraph + EOF refs.bib,
    // BUT Stage-2 LaTeX sentence + BibTeX entry merger resolves Proposal B cleanly (`auto_rebased`, 0 conflicts)!
    const checkB = await apiJson<{ mergeability: string; conflicts: unknown[]; clean_auto_rebase: boolean }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${propB.data.proposal.id}/check-conflicts`,
      { method: 'POST', token: aliceToken, body: {} },
    );
    expect(checkB.status).toBe(200);
    expect(checkB.data.clean_auto_rebase).toBe(true);
    expect(checkB.data.mergeability).toBe('auto_rebased');
    expect(checkB.data.conflicts).toHaveLength(0);

    const mergeB = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${propB.data.proposal.id}/merge`,
      { method: 'POST', token: aliceToken, body: {} },
    );
    expect(mergeB.status).toBe(200);

    const finalMain = harness.server.crdt.getFileText(pid, mainFileId);
    const finalBib = harness.server.crdt.getFileText(pid, bibFileId);
    expect(finalMain).toContain('First sentence introduces the collaborative task.');
    expect(finalMain).toContain('Third sentence reports 94.2\\% accuracy.');
    expect(finalBib).toContain('alpha2025');
    expect(finalBib).toContain('beta2025');

    // Now test a TRUE conflict on the exact same sentence -> ConflictHunk[] + request_synthesis + manual_edit
    const revBeforeClash = await apiJson<{ revision: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/revisions`,
      { method: 'POST', token: aliceToken, body: { label: 'Before true clash' } },
    );
    const clashBaseId = revBeforeClash.data.revision.id;
    const currentMain = harness.server.crdt.getFileText(pid, mainFileId);

    // Agent A rewrites sentence 2
    const clashProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Rewrite baseline sentence',
          rationale: 'Agent A version of baseline description',
          base_revision_id: clashBaseId,
          edits: [
            {
              path: 'main.tex',
              new_content: currentMain.replace(
                'Second sentence explains the baseline.',
                'Second sentence details the neural baseline.',
              ),
            },
          ],
        },
      },
    );

    // Meanwhile human edits the EXACT same sentence live on main!
    harness.server.crdt.applyMinimalDeltaMerge(
      pid,
      mainFileId,
      currentMain.replace(
        'Second sentence explains the baseline.',
        'Second sentence summarizes the classical baseline.',
      ),
      { kind: 'seed' },
    );

    const conflictCheck = await apiJson<{
      mergeability: string;
      conflicts: Array<{ id: string; ours_text: string; theirs_text: string }>;
      live_head_vector: Record<string, string>;
    }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${clashProp.data.proposal.id}/check-conflicts`,
      { method: 'POST', token: aliceToken, body: {} },
    );
    expect(conflictCheck.status).toBe(200);
    expect(conflictCheck.data.mergeability).toBe('conflicted');
    expect(conflictCheck.data.conflicts).toHaveLength(1);
    const hunkId = conflictCheck.data.conflicts[0].id;

    // 1) Test delegate_agent_synthesis -> creates/links persistent Discussion thread & structured message without mutating main
    const synthRes = await apiJson<{
      delegated_synthesis: boolean;
      synthesis_event_id: string;
      discussion_id: string;
      proposal: { id: string; linked_discussion_id: string | null };
    }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${clashProp.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          hunk_resolutions: {
            [hunkId]: {
              kind: 'delegate_agent_synthesis',
              target_agent_id: agentAId,
              instruction: 'Combine neural and classical baseline mentions',
            },
          },
        },
      },
    );
    expect(synthRes.status).toBe(200);
    expect(synthRes.data.delegated_synthesis).toBe(true);
    expect(synthRes.data.discussion_id).toMatch(/^dsc_/);
    expect(synthRes.data.proposal.linked_discussion_id).toBe(synthRes.data.discussion_id);
    expect(harness.server.crdt.getFileText(pid, mainFileId)).toContain('classical baseline');

    // Verify persistent Discussion thread + structured conflict message are visible via REST & MCP
    const discussionsList = await apiJson<{
      discussions: Array<{
        id: string;
        title: string;
        stage: string;
        scope_type: string;
        scope_ref: string | null;
        linked_proposal_ids: string[];
      }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: agentAToken });
    expect(discussionsList.status).toBe(200);
    const synthThread = discussionsList.data.discussions.find(
      (t) => t.id === synthRes.data.discussion_id,
    );
    expect(synthThread).toBeDefined();
    expect(synthThread!.stage).toBe('synthesize');
    expect(synthThread!.scope_type).toBe('proposal');
    expect(synthThread!.scope_ref).toBe(clashProp.data.proposal.id);
    expect(synthThread!.linked_proposal_ids).toContain(clashProp.data.proposal.id);

    const synthMsgs = await apiJson<{
      messages: Array<{
        message_type: string;
        body_md: string;
        mentions: string[];
        linked_proposal_ids: string[];
      }>;
    }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${synthRes.data.discussion_id}/messages`,
      { token: agentAToken },
    );
    expect(synthMsgs.status).toBe(200);
    expect(synthMsgs.data.messages).toHaveLength(1);
    const firstMsg = synthMsgs.data.messages[0];
    expect(firstMsg.message_type).toBe('question');
    expect(firstMsg.mentions).toContain('clarity-bot');
    expect(firstMsg.body_md).toContain('@clarity-bot');
    expect(firstMsg.body_md).toContain('Combine neural and classical baseline mentions');
    expect(firstMsg.body_md).toContain('main.tex');
    expect(firstMsg.body_md).toContain('classical baseline');
    expect(firstMsg.body_md).toContain('neural baseline');
    expect(firstMsg.body_md).toContain('update_proposal');

    // Verify MCP list_discussions exposes the synthesis thread directly to the agent
    const mcpListRes = await fetch(
      `${harness.baseUrl}/mcp?project=${encodeURIComponent(pid)}`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${agentAToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 42,
          method: 'tools/call',
          params: { name: 'list_discussions', arguments: {} },
        }),
      },
    );
    expect(mcpListRes.status).toBe(200);
    const mcpListBody = (await mcpListRes.json()) as {
      result?: { content?: Array<{ text: string }> };
    };
    expect(mcpListBody.result?.content?.[0]?.text).toContain(synthRes.data.discussion_id);
    expect(mcpListBody.result?.content?.[0]?.text).toContain('Synthesis Request:');

    // Re-invoking request_synthesis reuses the same linked open thread without creating duplicates
    const synthRes2 = await apiJson<{
      delegated_synthesis: boolean;
      discussion_id: string;
    }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${clashProp.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          hunk_resolutions: {
            [hunkId]: {
              kind: 'request_synthesis',
              target_agent_id: agentAId,
              instruction: 'Keep both metrics concise',
            },
          },
        },
      },
    );
    expect(synthRes2.status).toBe(200);
    expect(synthRes2.data.discussion_id).toBe(synthRes.data.discussion_id);
    const synthMsgsAfter = await apiJson<{ messages: Array<{ body_md: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${synthRes.data.discussion_id}/messages`,
      { token: agentAToken },
    );
    expect(synthMsgsAfter.data.messages).toHaveLength(2);
    expect(synthMsgsAfter.data.messages[1].body_md).toContain('Keep both metrics concise');

    // 2) Test optimistic head vector guard: stale vector returns 409
    const staleRes = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${clashProp.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          expected_live_head_vector: { [mainFileId]: 'STALE_VECTOR_BASE64' },
          hunk_resolutions: {
            [hunkId]: { kind: 'accept_incoming' },
          },
        },
      },
    );
    expect(staleRes.status).toBe(409);
    expect(staleRes.data.error.code).toBe('live_head_changed');

    // 3) Resolve with manual_edit using fresh live_head_vector -> succeeds cleanly!
    const manualRes = await apiJson<{ proposal: { status: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${clashProp.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          expected_live_head_vector: conflictCheck.data.live_head_vector,
          hunk_resolutions: {
            [hunkId]: {
              kind: 'manual_edit',
              resolved_text: 'Second sentence compares classical and neural baselines. ',
            },
          },
        },
      },
    );
    expect(manualRes.status).toBe(200);
    expect(manualRes.data.proposal.status).toBe('merged');
    expect(harness.server.crdt.getFileText(pid, mainFileId)).toContain(
      'Second sentence compares classical and neural baselines.',
    );

    // 3b) Also verify keep_canonical and accept_both conflict resolutions
    const baseRev2 = await apiJson<{ revision: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/revisions`,
      { method: 'POST', token: aliceToken, body: { label: 'Base for keep_canonical & accept_both' } },
    );
    const snapText = harness.server.crdt.getFileText(pid, mainFileId);
    const propKeep = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Incoming rewrite to test keep_canonical',
          rationale: 'Alternate wording for first sentence',
          base_revision_id: baseRev2.data.revision.id,
          edits: [
            {
              path: 'main.tex',
              new_content: snapText.replace(
                'First sentence introduces the collaborative task.',
                'First sentence proposes an agentic rewrite.',
              ),
            },
          ],
        },
      },
    );
    const propBoth = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentBToken,
        body: {
          title: 'Incoming rewrite to test accept_both',
          rationale: 'Additional note for first sentence',
          base_revision_id: baseRev2.data.revision.id,
          edits: [
            {
              path: 'main.tex',
              new_content: snapText.replace(
                'First sentence introduces the collaborative task.',
                'Additional motivation sentence.',
              ),
            },
          ],
        },
      },
    );
    // Live edit on same sentence creates conflict for both proposals
    harness.server.crdt.applyMinimalDeltaMerge(
      pid,
      mainFileId,
      snapText.replace(
        'First sentence introduces the collaborative task.',
        'Canonical human opening sentence.',
      ),
      { kind: 'seed' },
    );

    const checkKeep = await apiJson<{ conflicts: Array<{ id: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${propKeep.data.proposal.id}/check-conflicts`,
      { method: 'POST', token: aliceToken, body: {} },
    );
    expect(checkKeep.data.conflicts).toHaveLength(1);
    const mergedKeep = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${propKeep.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: aliceToken,
        body: { hunk_resolutions: { [checkKeep.data.conflicts[0].id]: { kind: 'keep_canonical' } } },
      },
    );
    expect(mergedKeep.status).toBe(200);
    expect(harness.server.crdt.getFileText(pid, mainFileId)).toContain(
      'Canonical human opening sentence.',
    );

    const checkBoth = await apiJson<{ conflicts: Array<{ id: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${propBoth.data.proposal.id}/check-conflicts`,
      { method: 'POST', token: aliceToken, body: {} },
    );
    expect(checkBoth.data.conflicts).toHaveLength(1);
    const mergedBoth = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${propBoth.data.proposal.id}/merge`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          hunk_resolutions: {
            [checkBoth.data.conflicts[0].id]: {
              kind: 'accept_both',
              order: 'canonical_first',
              separator: ' ',
            },
          },
        },
      },
    );
    expect(mergedBoth.status).toBe(200);
    const afterBoth = harness.server.crdt.getFileText(pid, mainFileId);
    expect(afterBoth).toContain('Canonical human opening sentence.');
    expect(afterBoth).toContain('Additional motivation sentence.');

    // 4) Test diff oscillation detector: reject a proposal, then agent re-submitting identical content -> 409
    const oscBaseRevId = harness.server.sqlite.getProjectById(pid)!.head_revision_id!;
    const toReject = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Bad rewrite',
          rationale: 'Proposing something to reject',
          base_revision_id: oscBaseRevId,
          edits: [{ path: 'main.tex', new_content: '\\section{Rejected Content}\n' }],
        },
      },
    );
    await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${toReject.data.proposal.id}/reject`,
      { method: 'POST', token: aliceToken, body: { reason: 'Do not replace full file' } },
    );

    const oscillate = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Re-submit rejected rewrite',
          rationale: 'Trying again',
          base_revision_id: oscBaseRevId,
          edits: [{ path: 'main.tex', new_content: '\\section{Rejected Content}\n' }],
        },
      },
    );
    expect(oscillate.status).toBe(409);
    expect(oscillate.data.error.code).toBe('edit_oscillation_detected');
  });

  it('splits multi-location edits at line 3 and line 25 into 2 minimal LCS hunks (via hunks and via new_content) and ignores CRLF vs LF differences', async () => {
    const { pid, mainFileId, aliceToken, agentAToken, agentBToken } = await setupProjectWithAgents();

    // Seed a 30-line LaTeX file
    const lines = [
      '\\documentclass{article}', // 1
      '\\usepackage{amsmath}', // 2
      '\\usepackage{hyperref}', // 3  <-- will edit line 3
      '', // 4
      '\\title{Multi Hunk Test}', // 5
      '\\begin{document}', // 6
      '\\maketitle', // 7
      ...Array.from({ length: 16 }, (_, idx) => `Unchanged body line ${idx + 8}.`), // 8..23
      '\\section{Results}', // 24
      'Original result line 25.', // 25  <-- will edit line 25
      'Trailing line 26.', // 26
      'Trailing line 27.', // 27
      'Trailing line 28.', // 28
      '\\end{document}', // 29
      '', // 30
    ];
    const baseText = lines.join('\n');
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, baseText, { kind: 'seed' });

    const baseRev = await apiJson<{ revision: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/revisions`,
      { method: 'POST', token: aliceToken, body: { label: '30-line base' } },
    );
    const baseRevId = baseRev.data.revision.id;

    // 1) Create proposal via multi-hunk `edits[].hunks` (supplied in ascending order to verify descending application!)
    const propViaHunks = await apiJson<{
      proposal: {
        id: string;
        hunks: Array<{ start_line: number; end_line: number; base_text: string; proposed_text: string }>;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: agentAToken,
      body: {
        title: 'Add graphicx and update Results via hunks',
        rationale: 'Adds graphicx package on line 3 and updates results on line 25.',
        base_revision_id: baseRevId,
        edits: [
          {
            path: 'main.tex',
            hunks: [
              {
                start_line: 3,
                end_line: 3,
                expected_text: '\\usepackage{hyperref}',
                replacement_text: '\\usepackage{graphicx}\n\\usepackage{hyperref}',
              },
              {
                start_line: 25,
                end_line: 25,
                expected_text: 'Original result line 25.',
                replacement_text: 'Updated result line 25 with figure.',
              },
            ],
          },
        ],
      },
    });
    expect(propViaHunks.status).toBe(201);
    expect(propViaHunks.data.proposal.hunks).toHaveLength(2);
    expect(propViaHunks.data.proposal.hunks[0].start_line).toBe(3);
    expect(propViaHunks.data.proposal.hunks[0].proposed_text).toBe('\\usepackage{graphicx}');
    expect(propViaHunks.data.proposal.hunks[0].base_text).not.toContain('Unchanged body line');
    expect(propViaHunks.data.proposal.hunks[1].start_line).toBe(25);
    expect(propViaHunks.data.proposal.hunks[1].base_text).toBe('Original result line 25.');
    expect(propViaHunks.data.proposal.hunks[1].proposed_text).toBe(
      'Updated result line 25 with figure.',
    );

    // 2) Create proposal via full `new_content` (with CRLF line endings!) editing the exact same 2 lines
    const modifiedLines = [...lines];
    modifiedLines[2] = '\\usepackage{graphicx}\n\\usepackage{hyperref}';
    modifiedLines[24] = 'Updated result line 25 via full content.';
    const crlfModified = modifiedLines.join('\r\n');

    const propViaContent = await apiJson<{
      proposal: {
        id: string;
        hunks: Array<{ start_line: number; end_line: number; base_text: string; proposed_text: string }>;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: agentBToken,
      body: {
        title: 'Add graphicx and update Results via content',
        rationale: 'Same two edits submitted via full CRLF new_content.',
        base_revision_id: baseRevId,
        edits: [{ path: 'main.tex', new_content: crlfModified }],
      },
    });
    expect(propViaContent.status).toBe(201);
    expect(propViaContent.data.proposal.hunks).toHaveLength(2);
    expect(propViaContent.data.proposal.hunks[0].start_line).toBe(3);
    expect(propViaContent.data.proposal.hunks[0].base_text).not.toContain('Unchanged body line');
    expect(propViaContent.data.proposal.hunks[1].start_line).toBe(25);
    expect(propViaContent.data.proposal.hunks[1].proposed_text).toBe(
      'Updated result line 25 via full content.',
    );

    // 3) Pure CRLF vs LF submission with identical text produces 0 hunks
    const propCrlfOnly = await apiJson<{
      proposal: { id: string; hunks: unknown[] };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: agentBToken,
      body: {
        title: 'CRLF-only submission',
        rationale: 'Verifies CRLF vs LF produces zero spurious hunks.',
        base_revision_id: baseRevId,
        edits: [{ path: 'main.tex', new_content: baseText.replace(/\n/g, '\r\n') }],
      },
    });
    expect(propCrlfOnly.status).toBe(201);
    expect(propCrlfOnly.data.proposal.hunks).toHaveLength(0);
  });

  it('auto-snapshots unsaved live Yjs edits on manifest?ensure_snapshot=true and read_document so proposals never diff against stale pre-edit commits', async () => {
    const { pid, mainFileId, aliceToken, agentAToken, agentBToken } = await setupProjectWithAgents();

    // Seed initial document with \usepackage[utf8]{inputenc} on line 2 and commit to Git
    const seededText = [
      '\\documentclass[11pt]{article}',
      '\\usepackage[utf8]{inputenc}',
      '\\usepackage{amsmath,amssymb}',
      '\\usepackage{hyperref}',
      '',
      '\\title{Original Title}',
      '\\begin{document}',
      '\\maketitle',
      'Body text.',
      '\\end{document}',
      '',
    ].join('\n');
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, seededText, { kind: 'seed' });
    const initRev = await apiJson<{ revision: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/revisions`,
      { method: 'POST', token: aliceToken, body: { label: 'Initial commit with inputenc' } },
    );
    const staleRevId = initRev.data.revision.id;

    // Human edits main.tex LIVE in Yjs (removing line 2 inputenc + editing title) WITHOUT creating a Git checkpoint!
    const liveEditedText = [
      '\\documentclass[11pt]{article}',
      '\\usepackage{amsmath,amssymb}',
      '\\usepackage{hyperref}',
      '',
      '\\title{Human Live Edited Title}',
      '\\begin{document}',
      '\\maketitle',
      'Body text.',
      '\\end{document}',
      '',
    ].join('\n');
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, liveEditedText, { kind: 'seed' });

    // Path A: Agent A opens workspace using GET /manifest?ensure_snapshot=true -> gets fresh revision matching live Yjs!
    const manifestFresh = await apiJson<{
      project: { head_revision_id: string };
      latest_revision_id: string;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/manifest?ensure_snapshot=true`, {
      token: agentAToken,
    });
    expect(manifestFresh.status).toBe(200);
    expect(manifestFresh.data.project.head_revision_id).not.toBe(staleRevId);
    expect(manifestFresh.data.latest_revision_id).toBe(manifestFresh.data.project.head_revision_id);

    // Agent A proposes adding ONLY 1 line (`\usepackage{graphicx}`) on top of liveEditedText
    const withGraphicx = liveEditedText.replace(
      '\\usepackage{hyperref}',
      '\\usepackage{graphicx}\n\\usepackage{hyperref}',
    );
    const propA = await apiJson<{
      proposal: {
        id: string;
        hunks: Array<{ start_line: number; base_text: string; proposed_text: string }>;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: agentAToken,
      body: {
        title: 'Add graphicx package',
        rationale: 'Needed for figure inclusion.',
        base_revision_id: manifestFresh.data.project.head_revision_id,
        edits: [{ path: 'main.tex', new_content: withGraphicx }],
      },
    });
    expect(propA.status).toBe(201);
    expect(propA.data.proposal.hunks).toHaveLength(1);
    expect(propA.data.proposal.hunks[0].base_text).toBe('');
    expect(propA.data.proposal.hunks[0].proposed_text).toBe('\\usepackage{graphicx}');

    // Path B: Human makes ANOTHER unsaved live Yjs edit, then Agent B calls GET /files/main.tex (read_document)
    const liveEditedText2 = liveEditedText.replace('Body text.', 'Updated human body text.');
    harness.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, liveEditedText2, { kind: 'seed' });

    const readLive = await apiJson<{ rev_id: string; content: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files/main.tex`,
      { token: agentBToken },
    );
    expect(readLive.status).toBe(200);
    expect(readLive.data.content).toBe(liveEditedText2);
    expect(readLive.data.rev_id).not.toBe(manifestFresh.data.project.head_revision_id);

    // Agent B adds ONLY `\usepackage{graphicx}` using `base_revision_id: readLive.data.rev_id`
    const propB = await apiJson<{
      proposal: {
        id: string;
        hunks: Array<{ start_line: number; base_text: string; proposed_text: string }>;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: agentBToken,
      body: {
        title: 'Add graphicx via read_document rev_id',
        rationale: 'Adds graphicx cleanly without human edits leaking into diff.',
        base_revision_id: readLive.data.rev_id,
        edits: [
          {
            path: 'main.tex',
            new_content: readLive.data.content.replace(
              '\\usepackage{hyperref}',
              '\\usepackage{graphicx}\n\\usepackage{hyperref}',
            ),
          },
        ],
      },
    });
    expect(propB.status).toBe(201);
    expect(propB.data.proposal.hunks).toHaveLength(1);
    expect(propB.data.proposal.hunks[0].base_text).toBe('');
    expect(propB.data.proposal.hunks[0].proposed_text).toBe('\\usepackage{graphicx}');
  });

  it('emits file.created on the Event Bus when merging a proposal that introduces a brand-new .tex file', async () => {
    const { pid, aliceToken, agentAToken } = await setupProjectWithAgents();

    const propRes = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Add standalone method.tex section file',
          rationale: 'Splits methodology into a dedicated included file for modularity.',
          edits: [
            {
              path: 'method.tex',
              new_content: '\\section{Method}\n\\label{sec:new-method}\nDetailed derivation.\n',
            },
          ],
        },
      },
    );
    expect(propRes.status).toBe(201);
    const proposalId = propRes.data.proposal.id;

    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = harness.server.eventBus.subscribe(pid, (ev) => {
      events.push({ type: ev.type, payload: ev.payload });
    });

    try {
      const mergeRes = await apiJson<{ proposal: { status: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/proposals/${proposalId}/merge`,
        { method: 'POST', token: aliceToken, body: {} },
      );
      expect(mergeRes.status).toBe(200);
      expect(mergeRes.data.proposal.status).toBe('merged');

      const fileCreatedEv = events.find(
        (e) => e.type === 'file.created' && e.payload.path === 'method.tex',
      );
      expect(fileCreatedEv).toBeDefined();
      expect(fileCreatedEv?.payload.kind).toBe('text');
      expect(fileCreatedEv?.payload.proposal_id).toBe(proposalId);
      expect(typeof fileCreatedEv?.payload.file_id).toBe('string');

      // Verify manifest & live Yjs doc contain method.tex
      const manifestRes = await apiJson<{ files: Array<{ id: string; path: string }> }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/manifest`,
        { token: aliceToken },
      );
      const methodFile = manifestRes.data.files.find((f) => f.path === 'method.tex');
      expect(methodFile).toBeDefined();
      expect(harness.server.crdt.getFileText(pid, methodFile!.id)).toContain('Detailed derivation.');
    } finally {
      unsubscribe();
    }
  });

  it('isolates proposed binary assets on refs/proposals/<id> until merge, leaves main clean on reject, and promotes/deletes on merge', async () => {
    const { pid, aliceToken, agentAToken, agentBToken } = await setupProjectWithAgents();

    // 1. Proposer uploads a PNG blob
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 42, 43, 44]);
    const uploadRes = await apiJson<{ sha256: string; size_bytes: number }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/blobs`,
      {
        method: 'POST',
        token: agentAToken,
        body: pngBytes,
        headers: { 'Content-Type': 'image/png' },
      },
    );
    expect(uploadRes.status).toBe(201);

    // 2. Missing blob SHA-256 is rejected with 404 blob_not_found
    const missingBlobProp = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Missing blob test',
          rationale: 'Should fail because blob does not exist',
          assets: [
            {
              path: 'figures/missing.png',
              blob_sha256: '0'.repeat(64),
              mime_type: 'image/png',
              size_bytes: 12,
              action: 'upsert',
            },
          ],
        },
      },
    );
    expect(missingBlobProp.status).toBe(404);
    expect(missingBlobProp.data.error.code).toBe('blob_not_found');

    // 3. Create an asset-only proposal to test REJECT leaves manifest completely clean
    const propToReject = await apiJson<{
      proposal: { id: string; files_touched: string[]; proposed_assets: Array<{ path: string }> };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: agentBToken,
      body: {
        title: 'Add proposed figure (to be rejected)',
        rationale: 'Attaching draft plot as isolated proposed asset',
        assets: [
          {
            path: 'figures/rejected.png',
            blob_sha256: uploadRes.data.sha256,
            mime_type: 'image/png',
            size_bytes: uploadRes.data.size_bytes,
            action: 'upsert',
          },
        ],
      },
    });
    expect(propToReject.status).toBe(201);
    expect(propToReject.data.proposal.files_touched).toContain('figures/rejected.png');
    expect(propToReject.data.proposal.proposed_assets).toHaveLength(1);

    // Verify canonical manifest does NOT list figures/rejected.png
    const manifestBeforeReject = await apiJson<{ files: Array<{ path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: aliceToken },
    );
    expect(manifestBeforeReject.data.files.map((f) => f.path)).not.toContain('figures/rejected.png');

    await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/${propToReject.data.proposal.id}/reject`,
      { method: 'POST', token: aliceToken, body: { reason: 'Not needed' } },
    );
    const manifestAfterReject = await apiJson<{ files: Array<{ path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: aliceToken },
    );
    expect(manifestAfterReject.data.files.map((f) => f.path)).not.toContain('figures/rejected.png');

    // 4. Create proposal with proposed_assets `figures/proposed.png` + verify isolation before merge
    const propMerge = await apiJson<{
      proposal: {
        id: string;
        head_commit_oid: string;
        files_touched: string[];
        proposed_assets: Array<{ path: string; blob_sha256: string; action: string }>;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: agentAToken,
      body: {
        title: 'Add proposed curve figure',
        rationale: 'Adds loss curve plot isolated inside proposal until human acceptance',
        assets: [
          {
            path: 'figures/proposed.png',
            blob_sha256: uploadRes.data.sha256,
            mime_type: 'image/png',
            size_bytes: uploadRes.data.size_bytes,
            action: 'upsert',
          },
        ],
      },
    });
    expect(propMerge.status).toBe(201);
    const propId = propMerge.data.proposal.id;

    // Canonical manifest still does NOT contain figures/proposed.png
    const manifestBeforeMerge = await apiJson<{ files: Array<{ path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: aliceToken },
    );
    expect(manifestBeforeMerge.data.files.map((f) => f.path)).not.toContain('figures/proposed.png');

    // Proposal detail DOES list proposed_assets and files_touched, and proposal Git commit contains the asset
    const detail = await apiJson<{
      proposal: {
        files_touched: string[];
        proposed_assets: Array<{ path: string; blob_sha256: string }>;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${propId}`, { token: aliceToken });
    expect(detail.status).toBe(200);
    expect(detail.data.proposal.files_touched).toContain('figures/proposed.png');
    expect(detail.data.proposal.proposed_assets).toHaveLength(1);
    expect(detail.data.proposal.proposed_assets[0].blob_sha256).toBe(uploadRes.data.sha256);

    const proposalTreePaths = await harness.server.git.listTreePaths(
      pid,
      propMerge.data.proposal.head_commit_oid,
    );
    expect(proposalTreePaths).toContain('figures/proposed.png');

    // 5. Merge proposal -> promotes figures/proposed.png into manifest, emits file.created, and writes into main Git commit!
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = harness.server.eventBus.subscribe(pid, (ev) => {
      events.push({ type: ev.type, payload: ev.payload });
    });

    try {
      const merged = await apiJson<{
        proposal: { status: string };
        revision: { git_commit_oid: string };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${propId}/merge`, {
        method: 'POST',
        token: aliceToken,
        body: {},
      });
      expect(merged.status).toBe(200);
      expect(merged.data.proposal.status).toBe('merged');

      const manifestAfterMerge = await apiJson<{
        files: Array<{ path: string; kind: string; blob_sha256: string | null }>;
      }>(harness.baseUrl, `/api/v1/projects/${pid}/manifest`, { token: aliceToken });
      const promotedFile = manifestAfterMerge.data.files.find(
        (f) => f.path === 'figures/proposed.png',
      );
      expect(promotedFile).toBeDefined();
      expect(promotedFile?.kind).toBe('binary');
      expect(promotedFile?.blob_sha256).toBe(uploadRes.data.sha256);

      const fileCreatedEv = events.find(
        (e) => e.type === 'file.created' && e.payload.path === 'figures/proposed.png',
      );
      expect(fileCreatedEv).toBeDefined();
      expect(fileCreatedEv?.payload.proposal_id).toBe(propId);

      const mainTreePaths = await harness.server.git.listTreePaths(
        pid,
        merged.data.revision.git_commit_oid,
      );
      expect(mainTreePaths).toContain('figures/proposed.png');

      // 6. Propose deleting figures/proposed.png -> stays on main until merged, then soft-deleted + emits file.deleted
      const delProp = await apiJson<{ proposal: { id: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/proposals`,
        {
          method: 'POST',
          token: agentAToken,
          body: {
            title: 'Remove obsolete plot',
            rationale: 'Superseded by table',
            assets: [
              {
                path: 'figures/proposed.png',
                blob_sha256: uploadRes.data.sha256,
                mime_type: 'image/png',
                size_bytes: uploadRes.data.size_bytes,
                action: 'delete',
              },
            ],
          },
        },
      );
      expect(delProp.status).toBe(201);

      const delMerged = await apiJson<{ revision: { git_commit_oid: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/proposals/${delProp.data.proposal.id}/merge`,
        { method: 'POST', token: aliceToken, body: {} },
      );
      expect(delMerged.status).toBe(200);

      const manifestAfterDel = await apiJson<{ files: Array<{ path: string }> }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/manifest`,
        { token: aliceToken },
      );
      expect(manifestAfterDel.data.files.map((f) => f.path)).not.toContain('figures/proposed.png');
      expect(
        events.some((e) => e.type === 'file.deleted' && e.payload.path === 'figures/proposed.png'),
      ).toBe(true);
      const mainTreeAfterDel = await harness.server.git.listTreePaths(
        pid,
        delMerged.data.revision.git_commit_oid,
      );
      expect(mainTreeAfterDel).not.toContain('figures/proposed.png');
    } finally {
      unsubscribe();
    }
  });

  it('inherits linked_discussion_id when superseding a proposal, emits discussion.updated, and batch-loads hunks in listProposals', async () => {
    const { pid, aliceToken, agentAToken } = await setupProjectWithAgents();

    const manifest = await apiJson<{ project: { head_revision_id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: aliceToken },
    );
    const baseRevId = manifest.data.project.head_revision_id;
    const readMain = await apiJson<{ content: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files/main.tex`,
      { token: aliceToken },
    );

    // 1. Create Proposal 1 and start a linked discussion on it
    const p1Res = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'First draft of ablation section',
          rationale: 'Initial ablation table draft.',
          base_revision_id: baseRevId,
          edits: [
            {
              path: 'main.tex',
              new_content: `${readMain.data.content}\n% Ablation v1\n`,
            },
          ],
        },
      },
    );
    expect(p1Res.status).toBe(201);
    const p1Id = p1Res.data.proposal.id;

    const discRes = await apiJson<{ discussion: { id: string; linked_proposal_ids: string[] } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          title: 'Discuss ablation draft',
          scope_type: 'proposal',
          scope_ref: p1Id,
          stage: 'open_qa',
        },
      },
    );
    expect(discRes.status).toBe(201);
    const discId = discRes.data.discussion.id;

    // 2. Create Proposal 2 superseding Proposal 1 WITHOUT passing linked_discussion_id
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = harness.server.eventBus.subscribe(pid, (ev) => {
      events.push({ type: ev.type, payload: ev.payload });
    });

    try {
      const p2Res = await apiJson<{
        proposal: { id: string; linked_discussion_id: string | null; hunks: unknown[] };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Revised ablation section v2',
          rationale: 'Supersedes v1 with requested variance column.',
          base_revision_id: baseRevId,
          supersedes_proposal_ids: [p1Id],
          edits: [
            {
              path: 'main.tex',
              new_content: `${readMain.data.content}\n% Ablation v2 with variance\n`,
            },
          ],
        },
      });
      expect(p2Res.status).toBe(201);
      const p2Id = p2Res.data.proposal.id;
      expect(p2Res.data.proposal.linked_discussion_id).toBe(discId);

      // Discussion's linked_proposal_ids includes both p1 and p2
      const discAfter = await apiJson<{
        discussions: Array<{ id: string; linked_proposal_ids: string[] }>;
      }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
      const thread = discAfter.data.discussions.find((d) => d.id === discId)!;
      expect(thread.linked_proposal_ids).toEqual([p1Id, p2Id]);

      // discussion.updated SSE event was emitted for the inherited link
      expect(
        events.some(
          (e) =>
            e.type === 'discussion.updated' &&
            e.payload.thread_id === discId &&
            e.payload.linked_proposal_id === p2Id,
        ),
      ).toBe(true);

      // 3. Batch-loaded hunks in GET /proposals accurately populate hunks for all proposals
      const listRes = await apiJson<{
        proposals: Array<{ id: string; hunks: Array<{ proposed_text: string }> }>;
      }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, { token: aliceToken });
      expect(listRes.status).toBe(200);
      const listedP1 = listRes.data.proposals.find((p) => p.id === p1Id)!;
      const listedP2 = listRes.data.proposals.find((p) => p.id === p2Id)!;
      expect(listedP1.hunks.length).toBeGreaterThan(0);
      expect(listedP1.hunks[0].proposed_text).toContain('Ablation v1');
      expect(listedP2.hunks.length).toBeGreaterThan(0);
      expect(listedP2.hunks[0].proposed_text).toContain('Ablation v2');
    } finally {
      unsubscribe();
    }
  });

  it('supports GET /leases with RBAC, attaches cached blocking_warning_count on GET /proposals, and isolates owner_staged proposals across sections, conflicts, compare, and audit', async () => {
    const { pid, aliceToken, agentAToken } = await setupProjectWithAgents();

    // Invite Bob as an editor collaborator and create Charlie (outsider non-member)
    const projInfo = await apiJson<{ project: { invite_code: string; head_revision_id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: aliceToken },
    );
    const inviteCode = projInfo.data.project.invite_code;
    const baseRevId = projInfo.data.project.head_revision_id;

    const bob = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'bob-orch', display_name: 'Bob Orchestrator' },
    });
    const bobToken = bob.data.token;
    const joinRes = await apiJson(harness.baseUrl, '/api/v1/projects/join', {
      method: 'POST',
      token: bobToken,
      body: { invite_code: inviteCode },
    });
    expect(joinRes.status).toBe(200);

    const charlie = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: { handle: 'charlie-outsider', display_name: 'Charlie Outsider' },
    });
    const charlieToken = charlie.data.token;

    // 1. GET /leases: acquire lease, verify owner & collaborator can read, outsider gets 403, release removes it
    const leaseAcquire = await apiJson<{ lease: { lease_id: string; path: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/leases`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          path: 'main.tex',
          section_id: 'sec:intro',
          intent: 'Refining methodology equations',
          ttl_seconds: 120,
        },
      },
    );
    expect(leaseAcquire.status).toBe(201);
    const leaseId = leaseAcquire.data.lease.lease_id;

    const bobLeases = await apiJson<{
      leases: Array<{ lease_id: string; path: string; section_id: string | null }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/leases`, { token: bobToken });
    expect(bobLeases.status).toBe(200);
    expect(bobLeases.data.leases.some((l) => l.lease_id === leaseId)).toBe(true);

    const filteredLeases = await apiJson<{ leases: Array<{ lease_id: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/leases?path=refs.bib`,
      { token: bobToken },
    );
    expect(filteredLeases.status).toBe(200);
    expect(filteredLeases.data.leases).toHaveLength(0);

    const outsiderLeases = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/leases`, {
      token: charlieToken,
    });
    expect(outsiderLeases.status).toBe(404);

    const relRes = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/leases/${leaseId}`, {
      method: 'DELETE',
      token: agentAToken,
    });
    expect(relRes.status).toBe(204);
    const leasesAfterRel = await apiJson<{ leases: Array<{ lease_id: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/leases`,
      { token: bobToken },
    );
    expect(leasesAfterRel.data.leases).toHaveLength(0);

    // 2. Create one team_visible proposal with a blocking post_merge_syntax_error warning + one owner_staged proposal in same section
    const readMain = await apiJson<{ content: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/files/main.tex`,
      { token: aliceToken },
    );
    const mainFile = harness.server.sqlite
      .listDocumentFiles(pid, false)
      .find((f) => f.path === 'main.tex')!;
    // Advance canonical main in a disjoint region so 3-way merge runs and caches post_merge_syntax_error
    harness.server.crdt.applyMinimalDeltaMerge(
      pid,
      mainFile.id,
      readMain.data.content.replace('\\end{document}', '% Disjoint human note\n\\end{document}'),
      { kind: 'human_edit' },
    );
    const publicBrokenContent = readMain.data.content.replace(
      '\\section{Introduction}',
      '\\section{Introduction}\nUnclosed brace here: \\textbf{broken',
    );
    const publicPropRes = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Public proposal with syntax warning',
          rationale: 'Test blocking warning count propagation.',
          base_revision_id: baseRevId,
          visibility: 'team_visible',
          edits: [{ path: 'main.tex', new_content: publicBrokenContent }],
        },
      },
    );
    expect(publicPropRes.status).toBe(201);
    const publicPropId = publicPropRes.data.proposal.id;

    const privateContent = readMain.data.content.replace(
      '\\section{Introduction}',
      '\\section{Introduction}\nPrivate owner-staged experiment.',
    );
    const privatePropRes = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentAToken,
        body: {
          title: 'Private owner_staged proposal',
          rationale: 'Must stay isolated from other collaborators.',
          base_revision_id: baseRevId,
          visibility: 'owner_staged',
          edits: [{ path: 'main.tex', new_content: privateContent }],
        },
      },
    );
    expect(privatePropRes.status).toBe(201);
    const privatePropId = privatePropRes.data.proposal.id;

    // GET /proposals exposes cached blocking_warning_count & merge_warning_count on open proposals
    const aliceProposals = await apiJson<{
      proposals: Array<{
        id: string;
        blocking_warning_count?: number;
        merge_warning_count?: number;
      }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, { token: aliceToken });
    expect(aliceProposals.status).toBe(200);
    const listedPublic = aliceProposals.data.proposals.find((p) => p.id === publicPropId)!;
    const listedPrivate = aliceProposals.data.proposals.find((p) => p.id === privatePropId)!;
    expect(listedPublic.blocking_warning_count).toBeGreaterThanOrEqual(1);
    expect(listedPublic.merge_warning_count).toBeGreaterThanOrEqual(1);
    expect(listedPrivate.blocking_warning_count).toBe(0);

    // 3. owner_staged isolation across GET /sections, GET /proposals/conflicts, POST /proposals/compare, and GET /audit
    const aliceSections = await apiJson<{
      sections: Array<{ title: string; open_proposals: number }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/sections`, { token: aliceToken });
    const bobSections = await apiJson<{
      sections: Array<{ title: string; open_proposals: number }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/sections`, { token: bobToken });
    expect(aliceSections.status).toBe(200);
    expect(bobSections.status).toBe(200);
    const aliceIntro = aliceSections.data.sections.find((s) => s.title === 'Introduction')!;
    const bobIntro = bobSections.data.sections.find((s) => s.title === 'Introduction')!;
    expect(aliceIntro.open_proposals).toBe(2);
    expect(bobIntro.open_proposals).toBe(1);

    const bobConflicts = await apiJson<{
      clash_groups: Array<{ proposal_ids: string[] }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/conflicts`, { token: bobToken });
    expect(bobConflicts.status).toBe(200);
    for (const grp of bobConflicts.data.clash_groups) {
      expect(grp.proposal_ids).not.toContain(privatePropId);
    }

    const aliceCompare = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals/compare`,
      {
        method: 'POST',
        token: aliceToken,
        body: { proposal_ids: [publicPropId, privatePropId] },
      },
    );
    expect(aliceCompare.status).toBe(200);

    const bobCompare = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/proposals/compare`, {
      method: 'POST',
      token: bobToken,
      body: { proposal_ids: [publicPropId, privatePropId] },
    });
    expect(bobCompare.status).toBe(404);

    const aliceAudit = await apiJson<{
      events: Array<{ target_id?: string | null; metadata?: Record<string, unknown> }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/audit`, { token: aliceToken });
    const bobAudit = await apiJson<{
      events: Array<{ target_id?: string | null; metadata?: Record<string, unknown> }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/audit`, { token: bobToken });
    expect(aliceAudit.status).toBe(200);
    expect(bobAudit.status).toBe(200);
    expect(aliceAudit.data.events.some((e) => e.target_id === privatePropId)).toBe(true);
    expect(
      bobAudit.data.events.some(
        (e) =>
          e.target_id === privatePropId ||
          e.metadata?.proposal_id === privatePropId ||
          e.metadata?.linked_proposal_id === privatePropId,
      ),
    ).toBe(false);
  });
});
