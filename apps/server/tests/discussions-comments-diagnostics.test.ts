import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractReferencedDiscussionIds } from '../src/kernel/domainKernel.js';
import { truncateAtWordBoundary } from '../src/middleware/guardrails.js';
import { apiJson, startTestServer, type TestHarness } from './helpers.js';

describe('Inline Comments, Discussion Board SOP, Anti-Chaos Guardrails, Diagnostics & SSE', () => {
  let harness: TestHarness;

  beforeEach(async () => {
    harness = await startTestServer({ diagnosticStormDelayMs: 60 });
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  async function setupDeliberationEnv() {
    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      { method: 'POST', body: { handle: 'alice', display_name: 'Alice Chen' } },
    );
    const proj = await apiJson<{ project: { id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      { method: 'POST', token: alice.data.token, body: { name: 'Deliberation Paper' } },
    );
    const pid = proj.data.project.id;

    const manifest = await apiJson<{ files: Array<{ id: string; path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: alice.data.token },
    );
    const mainFileId = manifest.data.files.find((f) => f.path === 'main.tex')!.id;

    const mkAgent = async (handle: string) => {
      const res = await apiJson<{ principal: { id: string }; agent_token: string }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/agents`,
        {
          method: 'POST',
          token: alice.data.token,
          body: { handle, display_name: handle, capability: 'proposer' },
        },
      );
      return { id: res.data.principal.id, token: res.data.agent_token, handle };
    };

    const agentA = await mkAgent('agent-a');
    const agentB = await mkAgent('agent-b');
    const agentC = await mkAgent('agent-c');
    const agentD = await mkAgent('agent-d');

    return {
      pid,
      mainFileId,
      aliceToken: alice.data.token,
      aliceId: alice.data.principal.id,
      agentA,
      agentB,
      agentC,
      agentD,
    };
  }

  it('supports anchored inline comments, inline 2-turn cap, resolve/reopen, and 1-click Promote to Board', async () => {
    const { pid, mainFileId, aliceToken, agentA, agentB } = await setupDeliberationEnv();

    // Agent A creates an inline comment (server auto-computes Y.RelativePosition anchor!)
    const c1 = await apiJson<{
      thread: { thread_id: string; anchor_start_relpos: string; comments: Array<{ id: string }> };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/comments`, {
      method: 'POST',
      token: agentA.token,
      body: {
        file_id: mainFileId,
        quote_selector: { exact: 'Our formulation balances accuracy and clarity.' },
        body_md: 'Should we specify the exact tradeoff metric here?',
        category: 'question',
      },
    });
    expect(c1.status).toBe(201);
    expect(c1.data.thread.anchor_start_relpos.length).toBeGreaterThan(0);
    const threadId = c1.data.thread.thread_id;

    // Agent B posts 2nd agent turn on inline comment -> allowed
    const c2 = await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/comments`, {
      method: 'POST',
      token: agentB.token,
      body: {
        file_id: mainFileId,
        thread_id: threadId,
        quote_selector: { exact: 'Our formulation balances accuracy and clarity.' },
        body_md: 'Agree, adding a FLOPs vs F1 note would help.',
      },
    });
    expect(c2.status).toBe(201);

    // 3rd agent turn without human -> 429 inline_turn_budget_reached
    const c3 = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/comments`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          file_id: mainFileId,
          thread_id: threadId,
          quote_selector: { exact: 'Our formulation balances accuracy and clarity.' },
          body_md: 'One more thought on metrics.',
        },
      },
    );
    expect(c3.status).toBe(429);
    expect(c3.data.error.code).toBe('inline_turn_budget_reached');

    // 1-click Promote to Board
    const promoted = await apiJson<{
      discussion: { id: string; promoted_from_comment_thread_id: string; stage: string };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/comments/${threadId}/promote`, {
      method: 'POST',
      token: aliceToken,
      body: {
        title: 'Decide accuracy vs compute tradeoff framing',
        topics: ['#methodology'],
        initial_stage: 'blind_propose',
        invited_handles: ['agent-a', 'agent-b'],
      },
    });
    expect(promoted.status).toBe(201);
    expect(promoted.data.discussion.promoted_from_comment_thread_id).toBe(threadId);
    expect(promoted.data.discussion.stage).toBe('blind_propose');

    // Resolve and reopen inline comment
    const resolved = await apiJson<{ thread: { status: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/comments/${threadId}`,
      { method: 'PATCH', token: aliceToken, body: { status: 'resolved' } },
    );
    expect(resolved.status).toBe(200);
    expect(resolved.data.thread.status).toBe('resolved');
  });

  it('enforces Blind Round-1 peer-hiding until all invited agents submit, @all ban, empty +1 suppression, and non-turn endorsements', async () => {
    const { pid, aliceToken, agentA, agentB } = await setupDeliberationEnv();

    // Human starts a blind_propose thread inviting agent-a and agent-b
    const disc = await apiJson<{ discussion: { id: string; stage: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          title: 'Blind Review of Section 2',
          stage: 'blind_propose',
          invited_handles: ['agent-a', 'agent-b'],
          initial_message: {
            message_type: 'question',
            body_md: 'Please independently critique Section 2 before seeing peer reviews.',
          },
        },
      },
    );
    expect(disc.status).toBe(201);
    const tid = disc.data.discussion.id;

    // Agent A submits Round-1 critique -> hidden from Agent B!
    const postA = await apiJson<{ message: { id: string; blind_round_hidden: boolean }; thread: { stage: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${tid}/messages`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          message_type: 'critique',
          body_md: 'Independent Review A: Theorem 1 needs explicit Lipschitz assumption.',
        },
      },
    );
    expect(postA.status).toBe(201);
    expect(postA.data.message.blind_round_hidden).toBe(true);
    expect(postA.data.thread.stage).toBe('blind_propose');

    // Agent B reads thread -> MUST NOT see Agent A's blind post yet!
    const bViewBefore = await apiJson<{ messages: Array<{ body_md: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${tid}/messages`,
      { token: agentB.token },
    );
    expect(bViewBefore.data.messages.some((m) => m.body_md.includes('Independent Review A'))).toBe(false);

    // Agent A CAN still see its own submission
    const aViewBefore = await apiJson<{ messages: Array<{ body_md: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${tid}/messages`,
      { token: agentA.token },
    );
    expect(aViewBefore.data.messages.some((m) => m.body_md.includes('Independent Review A'))).toBe(true);

    // Agent B submits Round-1 critique -> all invited posted -> auto-reveals & advances to 'critique'!
    const postB = await apiJson<{ thread: { stage: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${tid}/messages`,
      {
        method: 'POST',
        token: agentB.token,
        body: {
          message_type: 'critique',
          body_md: 'Independent Review B: Notation in Equation 1 conflicts with Section 1.',
        },
      },
    );
    expect(postB.status).toBe(201);
    expect(postB.data.thread.stage).toBe('critique');

    // Now Agent B sees BOTH reviews!
    const bViewAfter = await apiJson<{ messages: Array<{ body_md: string; blind_round_hidden: boolean }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${tid}/messages`,
      { token: agentB.token },
    );
    expect(bViewAfter.data.messages.some((m) => m.body_md.includes('Independent Review A'))).toBe(true);
    expect(bViewAfter.data.messages.some((m) => m.body_md.includes('Independent Review B'))).toBe(true);
    expect(bViewAfter.data.messages.every((m) => m.blind_round_hidden === false)).toBe(true);

    // Agent @all ban -> 403 agent_broadcast_forbidden
    const broadcastAttempt = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${tid}/messages`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          message_type: 'comment',
          body_md: 'Hey @all please look at this immediately!',
        },
      },
    );
    expect(broadcastAttempt.status).toBe(403);
    expect(broadcastAttempt.data.error.code).toBe('agent_broadcast_forbidden');

    // Agent decision act -> 403 human_only_action
    const decisionAttempt = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${tid}/messages`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          message_type: 'decision',
          body_md: 'Closing this thread unilaterally.',
        },
      },
    );
    expect(decisionAttempt.status).toBe(403);
    expect(decisionAttempt.data.error.code).toBe('human_only_action');

    // Empty "+1" agreement post -> 422 use_endorse_message_instead
    const emptyPlusOne = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${tid}/messages`,
      {
        method: 'POST',
        token: agentB.token,
        body: {
          message_type: 'comment',
          body_md: 'Great point, +1!',
        },
      },
    );
    expect(emptyPlusOne.status).toBe(422);
    expect(emptyPlusOne.data.error.code).toBe('use_endorse_message_instead');

    // Non-turn +1 endorsement succeeds and does NOT increment agent_turns_since_human
    const endorseRes = await apiJson<{ message: { endorsements: Array<{ kind: string }> } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${tid}/messages/${postA.data.message.id}/endorse`,
      {
        method: 'POST',
        token: agentB.token,
        body: { kind: 'verified' },
      },
    );
    expect(endorseRes.status).toBe(200);
    expect(endorseRes.data.message.endorsements).toHaveLength(1);
    expect(endorseRes.data.message.endorsements[0].kind).toBe('verified');
  });

  it('triggers ping-pong loop breaker (impasse_detected), per-agent turn cap (2), total turn cap (6), and Human Priority Interception', async () => {
    const { pid, aliceToken, agentA, agentB, agentC, agentD } = await setupDeliberationEnv();

    // 1) Ping-Pong Loop Breaker: A -> B -> A -> B (4 consecutive alternating turns with no new diff hash)
    const loopDisc = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: { title: 'Style debate', stage: 'critique' },
      },
    );
    const loopTid = loopDisc.data.discussion.id;

    await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/discussions/${loopTid}/messages`, {
      method: 'POST',
      token: agentA.token,
      body: { message_type: 'critique', body_md: 'Prefer active voice throughout Section 2.' },
    });
    await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/discussions/${loopTid}/messages`, {
      method: 'POST',
      token: agentB.token,
      body: { message_type: 'critique', body_md: 'Prefer passive voice for formal theorem proofs.' },
    });
    await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/discussions/${loopTid}/messages`, {
      method: 'POST',
      token: agentA.token,
      body: { message_type: 'critique', body_md: 'Active voice still reads better for NeurIPS reviewers.' },
    });
    const fourth = await apiJson<{
      thread: { stage: string; impasse_detected: boolean; synthesis_card: { open_human_questions: string[] } | null };
      synthesis_card_pinned: boolean;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions/${loopTid}/messages`, {
      method: 'POST',
      token: agentB.token,
      body: { message_type: 'critique', body_md: 'Passive voice remains standard in mathematical proofs.' },
    });
    expect(fourth.status).toBe(201);
    expect(fourth.data.thread.impasse_detected).toBe(true);
    expect(fourth.data.thread.stage).toBe('awaiting_human');
    expect(fourth.data.synthesis_card_pinned).toBe(true);
    expect(fourth.data.thread.synthesis_card).not.toBeNull();

    // Further agent posts are blocked (`429 thread_human_gate_reached`)
    const blocked = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${loopTid}/messages`,
      {
        method: 'POST',
        token: agentC.token,
        body: { message_type: 'comment', body_md: 'Trying to keep debating after impasse.' },
      },
    );
    expect(blocked.status).toBe(429);
    expect(blocked.data.error.code).toBe('thread_human_gate_reached');

    // Human Priority Interception: schedule a pending wakeup, then human posts -> cancels wakeup & resets impasse/turns!
    let wakeupFired = false;
    harness.server.eventBus.scheduleThreadWakeup(loopTid, 5000, () => {
      wakeupFired = true;
    });
    expect(harness.server.eventBus.getPendingThreadWakeupCount(loopTid)).toBe(1);

    const humanReply = await apiJson<{
      thread: { stage: string; impasse_detected: boolean; agent_turns_since_human: number };
      cancelled_pending_wakeups: number;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions/${loopTid}/messages`, {
      method: 'POST',
      token: aliceToken,
      body: {
        message_type: 'comment',
        body_md: 'Use active voice in Intro, passive voice in Proofs.',
      },
    });
    expect(humanReply.status).toBe(201);
    expect(humanReply.data.cancelled_pending_wakeups).toBe(1);
    expect(humanReply.data.thread.impasse_detected).toBe(false);
    expect(humanReply.data.thread.agent_turns_since_human).toBe(0);
    expect(wakeupFired).toBe(false);

    // 2) Per-agent turn cap (2) & Total thread turn cap (6) across 4 agents
    const capDisc = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: { title: 'Multi-agent budget test', stage: 'open_qa' },
      },
    );
    const capTid = capDisc.data.discussion.id;

    // Agent A posts 2 turns -> 3rd turn hits agent_round_turn_cap_reached (429)
    await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/discussions/${capTid}/messages`, {
      method: 'POST',
      token: agentA.token,
      body: { message_type: 'evidence', body_md: 'Agent A turn 1: benchmark table verified.' },
    });
    await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/discussions/${capTid}/messages`, {
      method: 'POST',
      token: agentA.token,
      body: { message_type: 'evidence', body_md: 'Agent A turn 2: appendix numbers verified.' },
    });
    const aTurn3 = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${capTid}/messages`,
      {
        method: 'POST',
        token: agentA.token,
        body: { message_type: 'evidence', body_md: 'Agent A turn 3 should be blocked.' },
      },
    );
    expect(aTurn3.status).toBe(429);
    expect(aTurn3.data.error.code).toBe('agent_round_turn_cap_reached');

    // Agents B, C, D bring total to 6 turns -> automatically pauses in awaiting_human with pinned Synthesis Card
    for (const [ag, label] of [
      [agentB, 'B1'],
      [agentC, 'C1'],
      [agentD, 'D1'],
      [agentB, 'B2'],
    ] as const) {
      const r = await apiJson<{ thread: { stage: string; agent_turns_since_human: number } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/discussions/${capTid}/messages`,
        {
          method: 'POST',
          token: ag.token,
          body: { message_type: 'evidence', body_md: `Contribution ${label} with full context.` },
        },
      );
      expect(r.status).toBe(201);
      if (label === 'B2') {
        expect(r.data.thread.agent_turns_since_human).toBe(6);
        expect(r.data.thread.stage).toBe('awaiting_human');
      }
    }
  });

  it('ingests compile diagnostics with storm gate and streams events over SSE with Last-Event-ID replay', async () => {
    const { pid, aliceToken } = await setupDeliberationEnv();

    const diagRes = await apiJson<{ report: { build_id: string; status: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/diagnostics?auto_notify=true`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          build_id: 'bld_019test001',
          project_id: pid,
          target: { kind: 'canonical' },
          engine: 'pdflatex',
          status: 'failed',
          duration_ms: 420,
          page_count: null,
          diagnostics: [
            {
              id: 'dig_err1',
              severity: 'error',
              source: 'tex',
              path: 'main.tex',
              line: 14,
              column: 5,
              message: 'Undefined control sequence \\argmin',
              raw_excerpt: '! Undefined control sequence. l.14 \\argmin',
            },
          ],
        },
      },
    );
    expect(diagRes.status).toBe(201);

    // Wait >60ms for storm gate to emit compile.diagnostics_actionable
    await new Promise((r) => setTimeout(r, 120));

    const latest = await apiJson<{ report: { build_id: string; diagnostics: Array<{ message: string }> } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/diagnostics/latest`,
      { token: aliceToken },
    );
    expect(latest.status).toBe(200);
    expect(latest.data.report.diagnostics[0].message).toContain('\\argmin');

    // Connect to SSE with after_seq=0 and read replayed events including compile.diagnostics_actionable
    const controller = new AbortController();
    const sseResp = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pid}/events/sse?after_seq=0&token=${encodeURIComponent(aliceToken)}`,
      { signal: controller.signal },
    );
    expect(sseResp.status).toBe(200);
    expect(sseResp.headers.get('content-type')).toContain('text/event-stream');

    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    let collected = '';
    while (!collected.includes(': connected')) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
    }
    controller.abort();

    expect(collected).toContain('compile.report_published');
    expect(collected).toContain('compile.diagnostics_actionable');
  });

  it('updates proposal verification_badges.compile_status (success->pass, warnings->warn, failed->fail) and broadcasts proposal.updated on proposal CompileReport', async () => {
    const { pid, aliceToken, agentA } = await setupDeliberationEnv();

    const baseRevId = harness.server.sqlite.getProjectById(pid)!.head_revision_id!;
    const propRes = await apiJson<{
      proposal: { id: string; verification_badges: { compile_status: string } };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: agentA.token,
      body: {
        title: 'Add ablation subsection',
        rationale: 'Documents ablation settings clearly',
        base_revision_id: baseRevId,
        edits: [
          {
            path: 'main.tex',
            new_content:
              '\\documentclass{article}\n\\begin{document}\n\\section{Ablations}\nClean build test.\n\\end{document}\n',
          },
        ],
      },
    });
    expect(propRes.status).toBe(201);
    const proposalId = propRes.data.proposal.id;
    expect(propRes.data.proposal.verification_badges.compile_status).toBe('unchecked');

    const receivedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = harness.server.eventBus.subscribe(pid, (ev) => {
      receivedEvents.push({ type: ev.type, payload: ev.payload });
    });

    try {
      const cases = [
        { buildId: 'bld_prop_pass', status: 'success' as const, expectedBadge: 'pass', delta: 1 },
        { buildId: 'bld_prop_warn', status: 'warnings' as const, expectedBadge: 'warn', delta: 0 },
        { buildId: 'bld_prop_fail', status: 'failed' as const, expectedBadge: 'fail', delta: null },
      ];

      for (const tc of cases) {
        const postRes = await apiJson(
          harness.baseUrl,
          `/api/v1/projects/${pid}/diagnostics`,
          {
            method: 'POST',
            token: aliceToken,
            body: {
              build_id: tc.buildId,
              project_id: pid,
              target: { kind: 'proposal', proposal_id: proposalId },
              engine: 'tectonic',
              status: tc.status,
              duration_ms: 210,
              page_count: tc.status === 'failed' ? null : 3,
              page_count_delta: tc.delta,
              diagnostics: [],
            },
          },
        );
        expect(postRes.status).toBe(201);

        const detailRes = await apiJson<{
          proposal: {
            verification_badges: { compile_status: string; page_delta?: number | null };
          };
        }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${proposalId}`, {
          token: aliceToken,
        });
        expect(detailRes.status).toBe(200);
        expect(detailRes.data.proposal.verification_badges.compile_status).toBe(tc.expectedBadge);
        expect(detailRes.data.proposal.verification_badges.page_delta).toBe(tc.delta);
      }

      const proposalUpdatedEvents = receivedEvents.filter(
        (e) => e.type === 'proposal.updated' && e.payload.proposal_id === proposalId,
      );
      expect(proposalUpdatedEvents).toHaveLength(3);
      expect(
        proposalUpdatedEvents.map(
          (e) => (e.payload.verification_badges as { compile_status: string }).compile_status,
        ),
      ).toEqual(['pass', 'warn', 'fail']);
    } finally {
      unsubscribe();
    }
  });

  it('auto-links proposals and discussions bidirectionally and broadcasts proposal.updated', async () => {
    const { pid, aliceToken, agentA } = await setupDeliberationEnv();

    // Join a second human collaborator (Bob) via invite code
    const manifestRes = await apiJson<{ invite_code: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: aliceToken },
    );
    expect(manifestRes.status).toBe(200);
    const bobRes = await apiJson<{ token: string }>(harness.baseUrl, '/api/v1/auth/session', {
      method: 'POST',
      body: {
        handle: 'bob',
        display_name: 'Bob Rivera',
        invite_code: manifestRes.data.invite_code,
      },
    });
    expect(bobRes.status).toBe(200);
    const bobToken = bobRes.data.token;
    const agentToken = agentA.token;

    // 1. Create a team-visible proposal
    const baseRevId = harness.server.sqlite.getProjectById(pid)!.head_revision_id!;
    const prop1Res = await apiJson<{
      proposal: { id: string; linked_discussion_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: aliceToken,
      body: {
        title: 'Refine introduction framing',
        rationale: 'Tighten the problem statement before review.',
        base_revision_id: baseRevId,
        visibility: 'team_visible',
        edits: [
          {
            path: 'main.tex',
            new_content:
              '\\documentclass{article}\n\\begin{document}\n\\section{Introduction}\nRefined framing.\n\\end{document}\n',
          },
        ],
      },
    });
    expect(prop1Res.status).toBe(201);
    const prop1Id = prop1Res.data.proposal.id;
    expect(prop1Res.data.proposal.linked_discussion_id).toBeNull();

    // 2. Create an owner_staged proposal by Alice's agent -> Bob cannot link a discussion to it
    const stagedPropRes = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentToken,
        body: {
          title: 'Private staged draft',
          rationale: 'Staged for Alice before sharing.',
          base_revision_id: baseRevId,
          visibility: 'owner_staged',
          edits: [
            {
              path: 'main.tex',
              new_content:
                '\\documentclass{article}\n\\begin{document}\n\\section{Draft}\nPrivate.\n\\end{document}\n',
            },
          ],
        },
      },
    );
    expect(stagedPropRes.status).toBe(201);
    const bobBlocked = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: bobToken,
        body: {
          title: 'Sneak peek discussion',
          scope_type: 'proposal',
          scope_ref: stagedPropRes.data.proposal.id,
          stage: 'open_qa',
        },
      },
    );
    expect(bobBlocked.status).toBe(404);

    // 3. Subscribe to eventBus and create a proposal-scoped discussion on prop1
    const receivedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = harness.server.eventBus.subscribe(pid, (ev) => {
      receivedEvents.push({ type: ev.type, payload: ev.payload });
    });

    let discussionId: string;
    try {
      const discRes = await apiJson<{
        discussion: {
          id: string;
          scope_type: string;
          scope_ref: string | null;
          linked_proposal_ids: string[];
        };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, {
        method: 'POST',
        token: bobToken,
        body: {
          title: 'Proposal: Refine introduction framing',
          scope_type: 'proposal',
          scope_ref: prop1Id,
          stage: 'open_qa',
          topics: ['proposal-review'],
        },
      });
      expect(discRes.status).toBe(201);
      discussionId = discRes.data.discussion.id;
      expect(discRes.data.discussion.scope_type).toBe('proposal');
      expect(discRes.data.discussion.scope_ref).toBe(prop1Id);
      expect(discRes.data.discussion.linked_proposal_ids).toEqual([prop1Id]);

      // Proposal's linked_discussion_id is automatically populated
      const prop1After = await apiJson<{
        proposal: { id: string; linked_discussion_id: string | null };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${prop1Id}`, {
        token: aliceToken,
      });
      expect(prop1After.status).toBe(200);
      expect(prop1After.data.proposal.linked_discussion_id).toBe(discussionId);

      // proposal.updated event broadcast with linked_discussion_id
      const linkEvents = receivedEvents.filter(
        (e) =>
          e.type === 'proposal.updated' &&
          e.payload.proposal_id === prop1Id &&
          e.payload.linked_discussion_id === discussionId,
      );
      expect(linkEvents).toHaveLength(1);

      // A second discussion on prop1 does NOT overwrite prop1's original linked_discussion_id
      const disc2Res = await apiJson<{
        discussion: { id: string; linked_proposal_ids: string[] };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, {
        method: 'POST',
        token: aliceToken,
        body: {
          title: 'Secondary follow-up thread',
          scope_type: 'proposal',
          scope_ref: prop1Id,
          stage: 'open_qa',
        },
      });
      expect(disc2Res.status).toBe(201);
      expect(disc2Res.data.discussion.linked_proposal_ids).toEqual([prop1Id]);

      const prop1StillOriginal = await apiJson<{
        proposal: { linked_discussion_id: string | null };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${prop1Id}`, {
        token: aliceToken,
      });
      expect(prop1StillOriginal.data.proposal.linked_discussion_id).toBe(discussionId);
    } finally {
      unsubscribe();
    }

    // 4. Spawning a new proposal with linked_discussion_id appends to discussion.linked_proposal_ids
    const prop2Res = await apiJson<{
      proposal: { id: string; linked_discussion_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: aliceToken,
      body: {
        title: 'Revised introduction after discussion',
        rationale: 'Incorporate reviewer feedback from linked thread.',
        base_revision_id: baseRevId,
        linked_discussion_id: discussionId,
        edits: [
          {
            path: 'main.tex',
            new_content:
              '\\documentclass{article}\n\\begin{document}\n\\section{Introduction}\nRevised framing per discussion.\n\\end{document}\n',
          },
        ],
      },
    });
    expect(prop2Res.status).toBe(201);
    const prop2Id = prop2Res.data.proposal.id;
    expect(prop2Res.data.proposal.linked_discussion_id).toBe(discussionId);

    const discussionsRes = await apiJson<{
      discussions: Array<{ id: string; linked_proposal_ids: string[] }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, {
      token: aliceToken,
    });
    expect(discussionsRes.status).toBe(200);
    const linkedThread = discussionsRes.data.discussions.find((d) => d.id === discussionId);
    expect(linkedThread).toBeDefined();
    expect(linkedThread!.linked_proposal_ids).toEqual([prop1Id, prop2Id]);
  });

  it('skips historical replay on SSE ?after_seq=latest, delivers live events, and cleans up cleanly on disconnect', async () => {
    const { pid, aliceToken } = await setupDeliberationEnv();

    // Publish a historical event BEFORE opening the SSE connection
    const historicalRes = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: { title: 'Historical Pre-Connect Thread', stage: 'open_qa' },
      },
    );
    expect(historicalRes.status).toBe(201);

    const ac = new AbortController();
    const sseRes = await fetch(
      `${harness.baseUrl}/api/v1/projects/${pid}/events/sse?after_seq=latest&token=${encodeURIComponent(aliceToken)}`,
      { signal: ac.signal },
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.body).toBeTruthy();

    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    // First chunk must be `: connected` with NO historical thread replayed
    const firstChunk = await reader.read();
    const firstText = decoder.decode(firstChunk.value ?? new Uint8Array());
    expect(firstText).toContain(': connected');
    expect(firstText).not.toContain('Historical Pre-Connect Thread');

    // Now publish a live event and confirm it arrives on the stream
    const liveRes = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: { title: 'Live Post-Connect Thread', stage: 'open_qa' },
      },
    );
    expect(liveRes.status).toBe(201);

    let accumulated = '';
    while (!accumulated.includes('Live Post-Connect Thread')) {
      const next = await reader.read();
      if (next.done) break;
      accumulated += decoder.decode(next.value ?? new Uint8Array());
    }
    expect(accumulated).toContain('Live Post-Connect Thread');

    // Disconnect client abruptly and publish another event -> must clean up without throwing
    ac.abort();
    await reader.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, 30));

    const afterDisconnect = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: { title: 'Post-Disconnect Thread', stage: 'open_qa' },
      },
    );
    expect(afterDisconnect.status).toBe(201);
  });

  it('auto-closes proposal-scoped discussions on merge/reject (not on request_revision or project-scoped threads) and supports reopening', async () => {
    const { pid, aliceToken, agentA } = await setupDeliberationEnv();

    // 1. Create a project-scoped discussion that spawns Proposal 1
    const projDiscRes = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          title: 'Overall Paper Structure',
          scope_type: 'project',
          stage: 'open_qa',
        },
      },
    );
    expect(projDiscRes.status).toBe(201);
    const projectThreadId = projDiscRes.data.discussion.id;

    const baseRevId = harness.server.sqlite.getProjectById(pid)!.head_revision_id!;
    const prop1Res = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          title: 'Mergeable intro refinement',
          rationale: 'Polish opening sentence.',
          base_revision_id: baseRevId,
          linked_discussion_id: projectThreadId,
          edits: [
            {
              path: 'main.tex',
              new_content:
                '\\documentclass{article}\n\\begin{document}\n\\section{Introduction}\nPolished opening.\n\\end{document}\n',
            },
          ],
        },
      },
    );
    expect(prop1Res.status).toBe(201);
    const prop1Id = prop1Res.data.proposal.id;

    // Also attach a proposal-scoped discussion on Proposal 1
    const prop1DiscRes = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          title: 'Proposal: Mergeable intro refinement',
          scope_type: 'proposal',
          scope_ref: prop1Id,
          stage: 'open_qa',
        },
      },
    );
    expect(prop1DiscRes.status).toBe(201);
    const prop1ThreadId = prop1DiscRes.data.discussion.id;

    // Subscribe to capture discussion.stage_changed events
    const stageEvents: Array<Record<string, unknown>> = [];
    const unsubscribe = harness.server.eventBus.subscribe(pid, (ev) => {
      if (ev.type === 'discussion.stage_changed') {
        stageEvents.push(ev.payload);
      }
    });

    try {
      // Merge Proposal 1 -> proposal-scoped thread auto-closes, project-scoped thread stays open!
      const mergeRes = await apiJson(
        harness.baseUrl,
        `/api/v1/projects/${pid}/proposals/${prop1Id}/merge`,
        {
          method: 'POST',
          token: aliceToken,
          body: {},
        },
      );
      expect(mergeRes.status).toBe(200);

      const discAfterMerge = await apiJson<{
        discussions: Array<{ id: string; stage: string; status: string }>;
      }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
      const prop1Thread = discAfterMerge.data.discussions.find((d) => d.id === prop1ThreadId)!;
      const projThread = discAfterMerge.data.discussions.find((d) => d.id === projectThreadId)!;
      expect(prop1Thread.stage).toBe('closed');
      expect(prop1Thread.status).toBe('resolved');
      expect(projThread.stage).toBe('open_qa');
      expect(projThread.status).toBe('open');

      expect(
        stageEvents.some(
          (e) =>
            e.thread_id === prop1ThreadId &&
            e.stage === 'closed' &&
            e.status === 'resolved' &&
            e.reason === 'proposal_merged' &&
            e.proposal_id === prop1Id,
        ),
      ).toBe(true);

      // Reopen the closed thread via stage: 'open_qa' -> restores status: 'open'
      const reopenRes = await apiJson<{
        discussion: { id: string; stage: string; status: string; agent_turns_since_human: number };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions/${prop1ThreadId}/stage`, {
        method: 'PATCH',
        token: aliceToken,
        body: { stage: 'open_qa' },
      });
      expect(reopenRes.status).toBe(200);
      expect(reopenRes.data.discussion.stage).toBe('open_qa');
      expect(reopenRes.data.discussion.status).toBe('open');
      expect(reopenRes.data.discussion.agent_turns_since_human).toBe(0);

      // 2. Create Proposal 2 + proposal-scoped discussion -> test request_revision vs full reject
      const latestRevId = harness.server.sqlite.getProjectById(pid)!.head_revision_id!;
      const prop2Res = await apiJson<{ proposal: { id: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/proposals`,
        {
          method: 'POST',
          token: agentA.token,
          body: {
            title: 'Speculative appendix claim',
            rationale: 'Add preliminary claim.',
            base_revision_id: latestRevId,
            edits: [
              {
                path: 'main.tex',
                new_content:
                  '\\documentclass{article}\n\\begin{document}\n\\section{Introduction}\nSpeculative claim.\n\\end{document}\n',
              },
            ],
          },
        },
      );
      expect(prop2Res.status).toBe(201);
      const prop2Id = prop2Res.data.proposal.id;

      const prop2DiscRes = await apiJson<{ discussion: { id: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/discussions`,
        {
          method: 'POST',
          token: aliceToken,
          body: {
            title: 'Proposal: Speculative appendix claim',
            scope_type: 'proposal',
            scope_ref: prop2Id,
            stage: 'open_qa',
          },
        },
      );
      expect(prop2DiscRes.status).toBe(201);
      const prop2ThreadId = prop2DiscRes.data.discussion.id;

      // Reject with request_revision: true -> discussion STAYS OPEN!
      const reqRevRes = await apiJson(
        harness.baseUrl,
        `/api/v1/projects/${pid}/proposals/${prop2Id}/reject`,
        {
          method: 'POST',
          token: aliceToken,
          body: { reason: 'Please add ablation evidence', request_revision: true },
        },
      );
      expect(reqRevRes.status).toBe(200);

      const discAfterReqRev = await apiJson<{
        discussions: Array<{ id: string; stage: string; status: string }>;
      }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
      const prop2ThreadOpen = discAfterReqRev.data.discussions.find((d) => d.id === prop2ThreadId)!;
      expect(prop2ThreadOpen.stage).toBe('open_qa');
      expect(prop2ThreadOpen.status).toBe('open');

      // Full reject (request_revision: false) -> discussion AUTO-CLOSES!
      const fullRejectRes = await apiJson(
        harness.baseUrl,
        `/api/v1/projects/${pid}/proposals/${prop2Id}/reject`,
        {
          method: 'POST',
          token: aliceToken,
          body: { reason: 'Out of scope', request_revision: false },
        },
      );
      expect(fullRejectRes.status).toBe(200);

      const discAfterReject = await apiJson<{
        discussions: Array<{ id: string; stage: string; status: string }>;
      }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
      const prop2ThreadClosed = discAfterReject.data.discussions.find(
        (d) => d.id === prop2ThreadId,
      )!;
      expect(prop2ThreadClosed.stage).toBe('closed');
      expect(prop2ThreadClosed.status).toBe('resolved');

      expect(
        stageEvents.some(
          (e) =>
            e.thread_id === prop2ThreadId &&
            e.stage === 'closed' &&
            e.status === 'resolved' &&
            e.reason === 'proposal_rejected' &&
            e.proposal_id === prop2Id,
        ),
      ).toBe(true);
    } finally {
      unsubscribe();
    }
  });

  it('builds readable Synthesis Cards up to 600 chars and truncates longer messages at clean word boundaries with ellipsis', async () => {
    // Direct helper verification
    const mediumText =
      'We evaluated all three baselines on the held-out benchmark and confirmed that the sparse attention variant reduces peak GPU memory by 38% while matching full-attention perplexity across every tested sequence length from 2k to 32k tokens.';
    expect(mediumText.length).toBeGreaterThan(160);
    expect(mediumText.length).toBeLessThan(600);
    expect(truncateAtWordBoundary(mediumText)).toBe(mediumText);

    const longWords = Array.from({ length: 120 }, (_, i) => `experiment${i}`).join(' ');
    expect(longWords.length).toBeGreaterThan(600);
    const truncated = truncateAtWordBoundary(longWords, 600);
    expect(truncated.length).toBeLessThanOrEqual(600);
    expect(truncated.endsWith('…')).toBe(true);
    // Must not chop mid-word: the word before '…' is a complete `experiment<N>` token from longWords
    const withoutEllipsis = truncated.slice(0, -1);
    const lastToken = withoutEllipsis.split(' ').pop()!;
    expect(longWords.split(' ')).toContain(lastToken);

    // End-to-end verification via buildSynthesisCard through human stage transition to awaiting_human
    const { pid, aliceToken, agentA } = await setupDeliberationEnv();
    const disc = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: { title: 'Long Summary Readability', stage: 'open_qa' },
      },
    );
    const tid = disc.data.discussion.id;

    // Post a ~240-char evidence message (previously chopped mid-word at 160 chars) + >600-char question
    await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/discussions/${tid}/messages`, {
      method: 'POST',
      token: agentA.token,
      body: { message_type: 'evidence', body_md: mediumText },
    });
    await apiJson(harness.baseUrl, `/api/v1/projects/${pid}/discussions/${tid}/messages`, {
      method: 'POST',
      token: agentA.token,
      body: { message_type: 'question', body_md: longWords },
    });

    const stageRes = await apiJson<{
      discussion: {
        synthesis_card: {
          consensus: string[];
          open_human_questions: string[];
        } | null;
      };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions/${tid}/stage`, {
      method: 'PATCH',
      token: aliceToken,
      body: { stage: 'awaiting_human' },
    });
    expect(stageRes.status).toBe(200);
    const card = stageRes.data.discussion.synthesis_card!;
    expect(card).not.toBeNull();
    // Medium message (>160 chars, <600 chars) is preserved in full without truncation
    expect(card.consensus[0]).toContain(mediumText);
    expect(card.consensus[0].endsWith('…')).toBe(false);
    // Long message (>600 chars) is truncated cleanly at a word boundary with '…'
    const qItem = card.open_human_questions.find((q) => q.includes('experiment0'))!;
    expect(qItem).toBeDefined();
    expect(qItem.endsWith('…')).toBe(true);
    const qBody = qItem.slice(qItem.indexOf(': ') + 2, -1);
    expect(qBody.length).toBeLessThan(600);
    expect(longWords.split(' ')).toContain(qBody.split(' ').pop()!);
  });

  it('atomically deduplicates concurrent/duplicate proposal discussions, links follow-up proposals via POST link-proposal, and enriches compile.report_published SSE events', async () => {
    const { pid, aliceToken, agentA } = await setupDeliberationEnv();
    const manifest = await apiJson<{ project: { head_revision_id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: aliceToken },
    );
    const baseRevId = manifest.data.project.head_revision_id;

    // 1. Create a proposal and fire 3 concurrent createDiscussion calls for the same proposal
    const prop1Res = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          title: 'Initial theorem refinement',
          rationale: 'Tighten convergence proof.',
          base_revision_id: baseRevId,
          edits: [
            {
              path: 'main.tex',
              new_content:
                '\\documentclass{article}\n\\begin{document}\n\\section{Theorem}\nTighter proof.\n\\end{document}\n',
            },
          ],
        },
      },
    );
    expect(prop1Res.status).toBe(201);
    const prop1Id = prop1Res.data.proposal.id;

    const [d1, d2, d3] = await Promise.all([
      apiJson<{ discussion: { id: string; linked_proposal_ids: string[] } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/discussions`,
        {
          method: 'POST',
          token: aliceToken,
          body: {
            title: `Discuss: ${prop1Id}`,
            scope_type: 'proposal',
            scope_ref: prop1Id,
            stage: 'open_qa',
          },
        },
      ),
      apiJson<{ discussion: { id: string; linked_proposal_ids: string[] } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/discussions`,
        {
          method: 'POST',
          token: agentA.token,
          body: {
            title: `Concurrent Discuss: ${prop1Id}`,
            scope_type: 'proposal',
            scope_ref: prop1Id,
            stage: 'open_qa',
          },
        },
      ),
      apiJson<{ discussion: { id: string; linked_proposal_ids: string[] } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/discussions`,
        {
          method: 'POST',
          token: aliceToken,
          body: {
            title: `Third Discuss: ${prop1Id}`,
            scope_type: 'proposal',
            scope_ref: prop1Id,
            stage: 'open_qa',
          },
        },
      ),
    ]);

    expect(d1.status).toBe(201);
    expect(d2.status).toBe(201);
    expect(d3.status).toBe(201);
    const threadId = d1.data.discussion.id;
    expect(d2.data.discussion.id).toBe(threadId);
    expect(d3.data.discussion.id).toBe(threadId);

    const listRes = await apiJson<{ discussions: Array<{ id: string; scope_ref: string | null }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      { token: aliceToken },
    );
    const threadsForProp1 = listRes.data.discussions.filter((t) => t.scope_ref === prop1Id);
    expect(threadsForProp1).toHaveLength(1);

    // 2. Close the discussion, then reopen + post via deduplicated createDiscussion with initial_message
    const closeRes = await apiJson<{ discussion: { status: string; stage: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${threadId}/stage`,
      {
        method: 'PATCH',
        token: aliceToken,
        body: { stage: 'closed' },
      },
    );
    expect(closeRes.status).toBe(200);
    expect(closeRes.data.discussion.stage).toBe('closed');
    expect(closeRes.data.discussion.status).toBe('resolved');

    const reopenViaDedup = await apiJson<{
      discussion: { id: string; status: string; stage: string };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, {
      method: 'POST',
      token: aliceToken,
      body: {
        title: 'Reopen proposal discussion',
        scope_type: 'proposal',
        scope_ref: prop1Id,
        stage: 'open_qa',
        initial_message: { body_md: 'Reopening for follow-up revision.' },
      },
    });
    expect(reopenViaDedup.status).toBe(201);
    expect(reopenViaDedup.data.discussion.id).toBe(threadId);
    expect(reopenViaDedup.data.discussion.status).toBe('open');

    // 3. Create an unlinked follow-up proposal and link it bidirectionally via POST .../link-proposal
    const prop2Res = await apiJson<{ proposal: { id: string; linked_discussion_id: string | null } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          title: 'Follow-up proof polish',
          rationale: 'Address reopened discussion feedback.',
          base_revision_id: baseRevId,
          edits: [
            {
              path: 'main.tex',
              new_content:
                '\\documentclass{article}\n\\begin{document}\n\\section{Theorem}\nPolished proof v2.\n\\end{document}\n',
            },
          ],
        },
      },
    );
    expect(prop2Res.status).toBe(201);
    const prop2Id = prop2Res.data.proposal.id;
    expect(prop2Res.data.proposal.linked_discussion_id).toBeNull();

    const receivedEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = harness.server.eventBus.subscribe(pid, (ev) => {
      receivedEvents.push({ type: ev.type, payload: ev.payload });
    });

    try {
      const linkRes = await apiJson<{
        discussion: { id: string; linked_proposal_ids: string[] };
        proposal: { id: string; linked_discussion_id: string | null };
      }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/discussions/${threadId}/link-proposal`,
        {
          method: 'POST',
          token: aliceToken,
          body: { proposal_id: prop2Id },
        },
      );
      expect(linkRes.status).toBe(200);
      expect(linkRes.data.proposal.linked_discussion_id).toBe(threadId);
      expect(linkRes.data.discussion.linked_proposal_ids).toEqual([prop1Id, prop2Id]);

      expect(
        receivedEvents.some(
          (e) =>
            e.type === 'proposal.updated' &&
            e.payload.proposal_id === prop2Id &&
            e.payload.linked_discussion_id === threadId,
        ),
      ).toBe(true);
      expect(
        receivedEvents.some(
          (e) =>
            e.type === 'discussion.updated' &&
            e.payload.thread_id === threadId &&
            e.payload.linked_proposal_id === prop2Id,
        ),
      ).toBe(true);

      // 4. compile.report_published SSE event includes has_pdf (false for external diagnostics), duration_ms, and engine
      const diagWithPdf = await apiJson<{ report: { build_id: string; pdf_url?: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/diagnostics`,
        {
          method: 'POST',
          token: aliceToken,
          body: {
            build_id: 'bld_sync_pdf_1',
            project_id: pid,
            target: { kind: 'canonical' },
            engine: 'pdflatex',
            status: 'success',
            duration_ms: 1420,
            page_count: 6,
            pdf_url: `/api/v1/projects/${pid}/compile/builds/bld_sync_pdf_1/output.pdf`,
            diagnostics: [],
          },
        },
      );
      expect(diagWithPdf.status).toBe(201);
      // R4-H6: External /diagnostics ignores caller-supplied pdf_url and emits has_pdf: false
      expect(diagWithPdf.data.report.pdf_url).toBeUndefined();

      const diagNoPdf = await apiJson<{ report: { build_id: string } }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/diagnostics`,
        {
          method: 'POST',
          token: aliceToken,
          body: {
            build_id: 'bld_sync_nopdf_2',
            project_id: pid,
            target: { kind: 'canonical' },
            engine: 'tectonic',
            status: 'failed',
            duration_ms: 850,
            page_count: null,
            diagnostics: [],
          },
        },
      );
      expect(diagNoPdf.status).toBe(201);

      const evWithPdf = receivedEvents.find(
        (e) =>
          e.type === 'compile.report_published' && e.payload.build_id === 'bld_sync_pdf_1',
      );
      expect(evWithPdf).toBeDefined();
      expect(evWithPdf!.payload.has_pdf).toBe(false);
      expect(evWithPdf!.payload.duration_ms).toBe(1420);
      expect(evWithPdf!.payload.engine).toBe('pdflatex');

      const evNoPdf = receivedEvents.find(
        (e) =>
          e.type === 'compile.report_published' && e.payload.build_id === 'bld_sync_nopdf_2',
      );
      expect(evNoPdf).toBeDefined();
      expect(evNoPdf!.payload.has_pdf).toBe(false);
      expect(evNoPdf!.payload.duration_ms).toBe(850);
      expect(evNoPdf!.payload.engine).toBe('tectonic');
    } finally {
      unsubscribe();
    }
  });

  it('auto-links GitHub-style dsc_... discussion references (full ID & >=10-char prefix) and prevents owner_staged leakage into team-visible discussions', async () => {
    // 1. Unit test extractReferencedDiscussionIds
    expect(
      extractReferencedDiscussionIds(
        'Addresses dsc_alpha12345678, (`dsc_beta98765432`.), duplicate dsc_alpha12345678! Trailing hyphen dsc_gamma11223344- and short dsc_1234 ignored.',
      ),
    ).toEqual(['dsc_alpha12345678', 'dsc_beta98765432', 'dsc_gamma11223344']);

    const { pid, aliceToken, agentA } = await setupDeliberationEnv();
    const manifest = await apiJson<{ project: { head_revision_id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: aliceToken },
    );
    const baseRevId = manifest.data.project.head_revision_id;

    // Create two team-visible discussions: one closed, one reopened
    const closedDiscRes = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: { title: 'Archived framing discussion', stage: 'open_qa' },
      },
    );
    const closedDiscId = closedDiscRes.data.discussion.id;
    await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${closedDiscId}/stage`,
      { method: 'PATCH', token: aliceToken, body: { stage: 'closed' } },
    );

    const reopenedDiscRes = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: { title: 'Reopened methodology discussion', stage: 'open_qa' },
      },
    );
    const reopenedDiscId = reopenedDiscRes.data.discussion.id;
    await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${reopenedDiscId}/stage`,
      { method: 'PATCH', token: aliceToken, body: { stage: 'closed' } },
    );
    await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${reopenedDiscId}/stage`,
      { method: 'PATCH', token: aliceToken, body: { stage: 'open_qa' } },
    );

    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = harness.server.eventBus.subscribe(pid, (ev) => {
      events.push({ type: ev.type, payload: ev.payload });
    });

    try {
      // 2. Rationale mentioning both closed and reopened full IDs prefers the OPEN thread
      const pFullRes = await apiJson<{
        proposal: { id: string; linked_discussion_id: string | null };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
        method: 'POST',
        token: agentA.token,
        body: {
          title: 'Auto-linked via full dsc_ reference',
          rationale: `See archived ${closedDiscId}; addresses reopened ${reopenedDiscId}.`,
          base_revision_id: baseRevId,
          edits: [
            {
              path: 'main.tex',
              new_content:
                '\\documentclass{article}\n\\begin{document}\n\\section{Method}\nUpdated via full ref.\n\\end{document}\n',
            },
          ],
        },
      });
      expect(pFullRes.status).toBe(201);
      const pFullId = pFullRes.data.proposal.id;
      expect(pFullRes.data.proposal.linked_discussion_id).toBe(reopenedDiscId);
      expect(
        events.some(
          (e) =>
            e.type === 'discussion.updated' &&
            e.payload.thread_id === reopenedDiscId &&
            e.payload.linked_proposal_id === pFullId,
        ),
      ).toBe(true);

      // 3. Description mentioning a unique >=12-char prefix (dsc_ + 8 chars) auto-links cleanly
      const shortPrefix = reopenedDiscId.slice(0, 12);
      const pPrefixRes = await apiJson<{
        proposal: { id: string; linked_discussion_id: string | null };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
        method: 'POST',
        token: agentA.token,
        body: {
          title: 'Auto-linked via short prefix',
          rationale: 'Polish notation consistency.',
          description_md: `Follow-up addressing \`${shortPrefix}\`.`,
          base_revision_id: baseRevId,
          edits: [
            {
              path: 'main.tex',
              new_content:
                '\\documentclass{article}\n\\begin{document}\n\\section{Method}\nUpdated via prefix.\n\\end{document}\n',
            },
          ],
        },
      });
      expect(pPrefixRes.status).toBe(201);
      const pPrefixId = pPrefixRes.data.proposal.id;
      expect(pPrefixRes.data.proposal.linked_discussion_id).toBe(reopenedDiscId);

      // 4. Private owner_staged proposal mentioning team-visible discussion MUST NOT leak into its linked_proposal_ids
      const pPrivateRes = await apiJson<{
        proposal: { id: string; linked_discussion_id: string | null; visibility: string };
      }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
        method: 'POST',
        token: agentA.token,
        body: {
          title: 'Private draft referencing team discussion',
          rationale: `Private exploration for ${reopenedDiscId}.`,
          visibility: 'owner_staged',
          base_revision_id: baseRevId,
          edits: [
            {
              path: 'main.tex',
              new_content:
                '\\documentclass{article}\n\\begin{document}\n\\section{Method}\nPrivate draft.\n\\end{document}\n',
            },
          ],
        },
      });
      expect(pPrivateRes.status).toBe(201);
      const pPrivateId = pPrivateRes.data.proposal.id;
      expect(pPrivateRes.data.proposal.visibility).toBe('owner_staged');
      expect(pPrivateRes.data.proposal.linked_discussion_id).toBeNull();

      // Verify reopened discussion contains pFullId & pPrefixId, and NEVER contains pPrivateId
      const discList = await apiJson<{
        discussions: Array<{ id: string; linked_proposal_ids: string[] }>;
      }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
      const reopenedThread = discList.data.discussions.find((d) => d.id === reopenedDiscId)!;
      expect(reopenedThread.linked_proposal_ids).toEqual([pFullId, pPrefixId]);
      expect(reopenedThread.linked_proposal_ids).not.toContain(pPrivateId);

      // Also verify raw DB row does not store the private proposal ID on the team-visible thread
      const rawThread = harness.server.sqlite.getDiscussionThreadById(pid, reopenedDiscId)!;
      expect(rawThread.linked_proposal_ids).not.toContain(pPrivateId);
    } finally {
      unsubscribe();
    }
  });

  it('tracks per-user discussion read cursors and unread @mention metadata with blind-round and owner_staged isolation', async () => {
    const { pid, aliceToken, agentA, agentB } = await setupDeliberationEnv();

    // Get editor and viewer invite codes so Bob joins as co-editor and Vera joins as viewer
    const viewerInviteRes = await apiJson<{
      invite_code: string;
      role_invites: { editor: string; commenter: string; viewer: string };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/invites/rotate`, {
      method: 'POST',
      token: aliceToken,
      body: { role: 'viewer' },
    });
    expect(viewerInviteRes.status).toBe(200);

    const bob = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: {
          handle: 'bob',
          display_name: 'Bob Lee',
          invite_code: viewerInviteRes.data.role_invites.editor,
        },
      },
    );
    expect(bob.status).toBe(200);

    const vera = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: {
          handle: 'vera',
          display_name: 'Vera Viewer',
          invite_code: viewerInviteRes.data.invite_code,
        },
      },
    );
    expect(vera.status).toBe(200);

    // 1. Agent A creates a discussion with an initial message tagging @alice
    const discRes = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          title: 'Ablation table structure',
          stage: 'open_qa',
          initial_message: {
            message_type: 'question',
            body_md: '@alice should we merge Table 2 and Table 3 for space?',
          },
        },
      },
    );
    expect(discRes.status).toBe(201);
    const threadId = discRes.data.discussion.id;

    // Alice sees unread_mention_count: 1, last_mentioned_at set, last_read_at: null + Cache-Control header
    const aliceList1 = await apiJson<{
      discussions: Array<{
        id: string;
        unread_mention_count?: number;
        last_mentioned_at?: string | null;
        last_read_at?: string | null;
      }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
    expect(aliceList1.status).toBe(200);
    expect(aliceList1.headers.get('cache-control')).toBe('private, no-cache');
    const aliceThread1 = aliceList1.data.discussions.find((d) => d.id === threadId)!;
    expect(aliceThread1.unread_mention_count).toBe(1);
    expect(typeof aliceThread1.last_mentioned_at).toBe('string');
    expect(aliceThread1.last_read_at).toBeNull();

    // Bob was NOT mentioned -> sees unread_mention_count: 0, last_mentioned_at: null, last_read_at: null
    const bobList1 = await apiJson<{
      discussions: Array<{
        id: string;
        unread_mention_count?: number;
        last_mentioned_at?: string | null;
        last_read_at?: string | null;
      }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: bob.data.token });
    expect(bobList1.status).toBe(200);
    const bobThread1 = bobList1.data.discussions.find((d) => d.id === threadId)!;
    expect(bobThread1.unread_mention_count).toBe(0);
    expect(bobThread1.last_mentioned_at).toBeNull();
    expect(bobThread1.last_read_at).toBeNull();

    // 2. Alice calls POST /discussions/:id/read -> unread_mention_count becomes 0 and last_read_at is set
    const aliceRead = await apiJson<{ thread_id: string; last_read_at: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${threadId}/read`,
      { method: 'POST', token: aliceToken },
    );
    expect(aliceRead.status).toBe(200);
    expect(aliceRead.data.thread_id).toBe(threadId);
    expect(typeof aliceRead.data.last_read_at).toBe('string');

    const aliceList2 = await apiJson<{
      discussions: Array<{
        id: string;
        unread_mention_count?: number;
        last_read_at?: string | null;
      }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
    const aliceThread2 = aliceList2.data.discussions.find((d) => d.id === threadId)!;
    expect(aliceThread2.unread_mention_count).toBe(0);
    expect(aliceThread2.last_read_at).toBe(aliceRead.data.last_read_at);

    // 3. Human Bob posts @all -> Vera (viewer role!) sees unread_mention_count: 1 and CAN call /read
    const bobBroadcast = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${threadId}/messages`,
      {
        method: 'POST',
        token: bob.data.token,
        body: {
          message_type: 'comment',
          body_md: '@all please review the updated ablation metrics.',
        },
      },
    );
    expect(bobBroadcast.status).toBe(201);

    const veraList1 = await apiJson<{
      discussions: Array<{ id: string; unread_mention_count?: number }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: vera.data.token });
    expect(veraList1.status).toBe(200);
    expect(veraList1.data.discussions.find((d) => d.id === threadId)!.unread_mention_count).toBe(1);

    const veraRead = await apiJson<{ thread_id: string; last_read_at: string }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${threadId}/read`,
      { method: 'POST', token: vera.data.token },
    );
    expect(veraRead.status).toBe(200);
    expect(veraRead.data.thread_id).toBe(threadId);

    const veraList2 = await apiJson<{
      discussions: Array<{ id: string; unread_mention_count?: number; last_read_at?: string | null }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: vera.data.token });
    const veraThread2 = veraList2.data.discussions.find((d) => d.id === threadId)!;
    expect(veraThread2.unread_mention_count).toBe(0);
    expect(veraThread2.last_read_at).toBe(veraRead.data.last_read_at);

    // 4. Second @alice message from Agent B bumps Alice's unread count (Bob @all + Agent B @alice = 2),
    //    then Alice replying automatically clears her unread_mention_count back to 0!
    const agentBMsg = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${threadId}/messages`,
      {
        method: 'POST',
        token: agentB.token,
        body: {
          message_type: 'evidence',
          body_md: '@alice Table 2+3 merged saves 0.4 pages without losing precision.',
        },
      },
    );
    expect(agentBMsg.status).toBe(201);

    const aliceList3 = await apiJson<{
      discussions: Array<{ id: string; unread_mention_count?: number }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
    expect(aliceList3.data.discussions.find((d) => d.id === threadId)!.unread_mention_count).toBe(2);

    const aliceReply = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${threadId}/messages`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          message_type: 'comment',
          body_md: 'Sounds great, let us merge Table 2 and Table 3.',
        },
      },
    );
    expect(aliceReply.status).toBe(201);

    const aliceList4 = await apiJson<{
      discussions: Array<{ id: string; unread_mention_count?: number; last_read_at?: string | null }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
    const aliceThread4 = aliceList4.data.discussions.find((d) => d.id === threadId)!;
    expect(aliceThread4.unread_mention_count).toBe(0);
    expect(typeof aliceThread4.last_read_at).toBe('string');

    // 5. Blind-round hidden agent message tagging @alice MUST NOT leak into unread_mention_count while hidden
    const blindDisc = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          title: 'Blind round mention isolation',
          stage: 'blind_propose',
          invited_handles: [agentA.handle, agentB.handle],
          blind_round_deadline: new Date(Date.now() + 60_000).toISOString(),
        },
      },
    );
    expect(blindDisc.status).toBe(201);
    const blindThreadId = blindDisc.data.discussion.id;

    // Agent A submits hidden blind proposal mentioning @alice (Agent B hasn't submitted yet)
    const blindMsgA = await apiJson<{ message: { blind_round_hidden: boolean } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${blindThreadId}/messages`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          message_type: 'proposal',
          body_md: '@alice hidden blind round proposal A.',
        },
      },
    );
    expect(blindMsgA.status).toBe(201);
    expect(blindMsgA.data.message.blind_round_hidden).toBe(true);

    // While hidden, Alice MUST see unread_mention_count: 0
    const aliceBlindBefore = await apiJson<{
      discussions: Array<{ id: string; unread_mention_count?: number; last_mentioned_at?: string | null }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
    const blindBefore = aliceBlindBefore.data.discussions.find((d) => d.id === blindThreadId)!;
    expect(blindBefore.unread_mention_count).toBe(0);
    expect(blindBefore.last_mentioned_at).toBeNull();

    // Once Agent B submits and blind round reveals, Alice sees the revealed @alice mention!
    const blindMsgB = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${blindThreadId}/messages`,
      {
        method: 'POST',
        token: agentB.token,
        body: {
          message_type: 'proposal',
          body_md: 'Independent proposal B without tagging.',
        },
      },
    );
    expect(blindMsgB.status).toBe(201);

    const aliceBlindAfter = await apiJson<{
      discussions: Array<{ id: string; unread_mention_count?: number; last_mentioned_at?: string | null }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
    const blindAfter = aliceBlindAfter.data.discussions.find((d) => d.id === blindThreadId)!;
    expect(blindAfter.unread_mention_count).toBe(1);
    expect(typeof blindAfter.last_mentioned_at).toBe('string');

    // 6. Unauthorized user (Bob) gets 404 calling POST /discussions/:id/read on an owner_staged proposal's discussion
    const revs = await apiJson<{ revisions: Array<{ id: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/revisions`,
      { token: aliceToken },
    );
    const stagedProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          title: 'Private staged proposal for discussion isolation',
          rationale: 'Private staging work',
          visibility: 'owner_staged',
          base_revision_id: revs.data.revisions[0].id,
          edits: [
            {
              path: 'main.tex',
              new_content: '\\documentclass{article}\n\\begin{document}\nStaged.\n\\end{document}\n',
            },
          ],
        },
      },
    );
    expect(stagedProp.status).toBe(201);

    const privateDisc = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          title: 'Private staged discussion',
          scope_type: 'proposal',
          scope_ref: stagedProp.data.proposal.id,
          stage: 'open_qa',
          initial_message: {
            message_type: 'question',
            body_md: '@alice private staged question.',
          },
        },
      },
    );
    expect(privateDisc.status).toBe(201);
    const privateThreadId = privateDisc.data.discussion.id;

    // Bob MUST receive 404 on POST /read for the private owner_staged discussion
    const bobReadPrivate = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${privateThreadId}/read`,
      { method: 'POST', token: bob.data.token },
    );
    expect(bobReadPrivate.status).toBe(404);

    // Owner Alice CAN mark it read -> 200
    const aliceReadPrivate = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${privateThreadId}/read`,
      { method: 'POST', token: aliceToken },
    );
    expect(aliceReadPrivate.status).toBe(200);

    // 7. Trailing-period regression: sentence-ending "@alice." counts as unread mention,
    //    and agent "Hey @all." is blocked with 403 agent_broadcast_forbidden!
    const agentAllDot = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${threadId}/messages`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          message_type: 'comment',
          body_md: 'Hey @all. Please review the updated appendix.',
        },
      },
    );
    expect(agentAllDot.status).toBe(403);
    expect(agentAllDot.data.error.code).toBe('agent_broadcast_forbidden');

    const trailingDotTag = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions/${threadId}/messages`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          message_type: 'question',
          body_md: 'Please check Table 2, @alice.',
        },
      },
    );
    expect(trailingDotTag.status).toBe(201);

    const aliceAfterDot = await apiJson<{
      discussions: Array<{ id: string; unread_mention_count?: number }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
    expect(aliceAfterDot.data.discussions.find((d) => d.id === threadId)!.unread_mention_count).toBe(1);
  });

  it('supports bidirectional comment-to-discussion and comment-to-proposal linking, createProposal auto-backlink, and owner_staged isolation', async () => {
    const { pid, mainFileId, aliceToken, agentA, agentB } = await setupDeliberationEnv();

    // Add Bob as co-editor to test unauthorized 404 isolation
    const inviteRes = await apiJson<{
      role_invites: { editor: string };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/invites/rotate`, {
      method: 'POST',
      token: aliceToken,
      body: { role: 'viewer' },
    });
    expect(inviteRes.status).toBe(200);

    const bob = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: {
          handle: 'bob-link',
          display_name: 'Bob Link',
          invite_code: inviteRes.data.role_invites.editor,
        },
      },
    );
    expect(bob.status).toBe(200);

    const revs = await apiJson<{ revisions: Array<{ id: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/revisions`,
      { token: aliceToken },
    );
    const baseRevId = revs.data.revisions[0].id;

    // Create a canonical inline comment thread, a team-visible discussion, and a team-visible proposal
    const cRes = await apiJson<{
      thread: { thread_id: string; promoted_to_discussion_id: string | null; linked_proposal_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/comments`, {
      method: 'POST',
      token: aliceToken,
      body: {
        file_id: mainFileId,
        quote_selector: { exact: 'Our formulation balances accuracy and clarity.' },
        body_md: 'Let us link this comment to a discussion and a proposal.',
        category: 'suggestion',
      },
    });
    expect(cRes.status).toBe(201);
    const commentThreadId = cRes.data.thread.thread_id;

    const dRes = await apiJson<{ discussion: { id: string; promoted_from_comment_thread_id: string | null } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: aliceToken,
        body: {
          title: 'Formulation clarity discussion',
          stage: 'open_qa',
        },
      },
    );
    expect(dRes.status).toBe(201);
    const discId = dRes.data.discussion.id;

    const pRes = await apiJson<{ proposal: { id: string; linked_comment_id: string | null } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          title: 'Clarify formulation sentence',
          rationale: 'Tighten wording in main.tex',
          base_revision_id: baseRevId,
          edits: [
            {
              path: 'main.tex',
              new_content:
                '\\documentclass{article}\n\\begin{document}\n\\section{Method}\nOur formulation balances precision and clarity.\n\\end{document}\n',
            },
          ],
        },
      },
    );
    expect(pRes.status).toBe(201);
    const propId = pRes.data.proposal.id;

    // 1. Empty payload rejected with 400
    const emptyLink = await apiJson(
      harness.baseUrl,
      `/api/v1/projects/${pid}/comments/${commentThreadId}/link`,
      { method: 'POST', token: aliceToken, body: {} },
    );
    expect(emptyLink.status).toBe(400);

    // 2. Link comment -> existing discussion (verifies bidirectional promoted_to / promoted_from)
    const linkDisc = await apiJson<{
      thread: { thread_id: string; promoted_to_discussion_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/comments/${commentThreadId}/link`, {
      method: 'POST',
      token: aliceToken,
      body: { discussion_id: discId },
    });
    expect(linkDisc.status).toBe(200);
    expect(linkDisc.data.thread.promoted_to_discussion_id).toBe(discId);

    const discAfterLink = await apiJson<{
      discussions: Array<{ id: string; promoted_from_comment_thread_id: string | null }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
    expect(
      discAfterLink.data.discussions.find((d) => d.id === discId)!.promoted_from_comment_thread_id,
    ).toBe(commentThreadId);

    // Unlink discussion -> clears both sides cleanly
    const unlinkDisc = await apiJson<{
      thread: { promoted_to_discussion_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/comments/${commentThreadId}/link`, {
      method: 'POST',
      token: aliceToken,
      body: { discussion_id: null },
    });
    expect(unlinkDisc.status).toBe(200);
    expect(unlinkDisc.data.thread.promoted_to_discussion_id).toBeNull();

    const discAfterUnlink = await apiJson<{
      discussions: Array<{ id: string; promoted_from_comment_thread_id: string | null }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/discussions`, { token: aliceToken });
    expect(
      discAfterUnlink.data.discussions.find((d) => d.id === discId)!.promoted_from_comment_thread_id,
    ).toBeNull();

    // 3. Link comment -> existing proposal (verifies bidirectional linked_proposal_id / linked_comment_id)
    const linkProp = await apiJson<{
      thread: { linked_proposal_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/comments/${commentThreadId}/link`, {
      method: 'POST',
      token: aliceToken,
      body: { proposal_id: propId },
    });
    expect(linkProp.status).toBe(200);
    expect(linkProp.data.thread.linked_proposal_id).toBe(propId);

    const propAfterLink = await apiJson<{
      proposal: { id: string; linked_comment_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${propId}`, { token: aliceToken });
    expect(propAfterLink.status).toBe(200);
    expect(propAfterLink.data.proposal.linked_comment_id).toBe(commentThreadId);

    // Unlink proposal -> clears linked_proposal_id on canonical comment and linked_comment_id on proposal
    const unlinkProp = await apiJson<{
      thread: { linked_proposal_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/comments/${commentThreadId}/link`, {
      method: 'POST',
      token: aliceToken,
      body: { proposal_id: null },
    });
    expect(unlinkProp.status).toBe(200);
    expect(unlinkProp.data.thread.linked_proposal_id).toBeNull();

    const propAfterUnlink = await apiJson<{
      proposal: { linked_comment_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals/${propId}`, { token: aliceToken });
    expect(propAfterUnlink.data.proposal.linked_comment_id).toBeNull();

    // 4. Auto-backlink from createProposal({ linked_comment_id })
    const missingCommentProp = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          title: 'Invalid linked_comment_id test',
          rationale: 'Should fail 404 for unknown comment thread',
          linked_comment_id: 'thr_nonexistent_1234',
          base_revision_id: baseRevId,
          edits: [
            {
              path: 'main.tex',
              new_content: '\\documentclass{article}\n\\begin{document}\nNope.\n\\end{document}\n',
            },
          ],
        },
      },
    );
    expect(missingCommentProp.status).toBe(404);
    expect(missingCommentProp.data.error.code).toBe('comment_thread_not_found');

    const autoBacklinkProp = await apiJson<{
      proposal: { id: string; linked_comment_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/proposals`, {
      method: 'POST',
      token: agentA.token,
      body: {
        title: 'Proposal addressing inline comment',
        rationale: 'Directly addresses inline comment feedback',
        linked_comment_id: commentThreadId,
        base_revision_id: baseRevId,
        edits: [
          {
            path: 'main.tex',
            new_content:
              '\\documentclass{article}\n\\begin{document}\n\\section{Method}\nUpdated for comment.\n\\end{document}\n',
          },
        ],
      },
    });
    expect(autoBacklinkProp.status).toBe(201);
    expect(autoBacklinkProp.data.proposal.linked_comment_id).toBe(commentThreadId);

    const commentsAfterAuto = await apiJson<{
      threads: Array<{ thread_id: string; linked_proposal_id: string | null }>;
    }>(harness.baseUrl, `/api/v1/projects/${pid}/comments`, { token: aliceToken });
    expect(
      commentsAfterAuto.data.threads.find((t) => t.thread_id === commentThreadId)!.linked_proposal_id,
    ).toBe(autoBacklinkProp.data.proposal.id);

    // 5. owner_staged isolation: private proposal & private discussion cannot leak across team boundaries
    const stagedProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          title: 'Private staged draft for comment link isolation',
          rationale: 'Private exploration',
          visibility: 'owner_staged',
          base_revision_id: baseRevId,
          edits: [
            {
              path: 'main.tex',
              new_content: '\\documentclass{article}\n\\begin{document}\nPrivate.\n\\end{document}\n',
            },
          ],
        },
      },
    );
    expect(stagedProp.status).toBe(201);
    const stagedPropId = stagedProp.data.proposal.id;

    const stagedDisc = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: agentA.token,
        body: {
          title: 'Private staged discussion',
          scope_type: 'proposal',
          scope_ref: stagedPropId,
          stage: 'open_qa',
        },
      },
    );
    expect(stagedDisc.status).toBe(201);
    const stagedDiscId = stagedDisc.data.discussion.id;

    // Linking a private owner_staged proposal onto a team-visible comment -> 403
    const linkPrivateToPublic = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/comments/${commentThreadId}/link`,
      {
        method: 'POST',
        token: aliceToken,
        body: { proposal_id: stagedPropId },
      },
    );
    expect(linkPrivateToPublic.status).toBe(403);
    expect(linkPrivateToPublic.data.error.code).toBe('private_proposal_link_forbidden');

    // Linking a team-visible comment onto a private owner_staged discussion -> 403
    const linkPublicCommentToPrivateDisc = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/comments/${commentThreadId}/link`,
      {
        method: 'POST',
        token: aliceToken,
        body: { discussion_id: stagedDiscId },
      },
    );
    expect(linkPublicCommentToPrivateDisc.status).toBe(403);
    expect(linkPublicCommentToPrivateDisc.data.error.code).toBe('private_proposal_link_forbidden');

    // Comment created on the private owner_staged proposal itself
    const privateCommentRes = await apiJson<{
      thread: { thread_id: string; proposal_id: string | null; linked_proposal_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/comments`, {
      method: 'POST',
      token: aliceToken,
      body: {
        file_id: mainFileId,
        proposal_id: stagedPropId,
        quote_selector: { exact: 'Our formulation balances accuracy and clarity.' },
        body_md: 'Private review note on staged proposal.',
        category: 'question',
      },
    });
    expect(privateCommentRes.status).toBe(201);
    const privateCommentId = privateCommentRes.data.thread.thread_id;

    // Unauthorized Bob gets 404 trying to link on private comment thread
    const bobLinkPrivate = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/comments/${privateCommentId}/link`,
      {
        method: 'POST',
        token: bob.data.token,
        body: { discussion_id: discId },
      },
    );
    expect(bobLinkPrivate.status).toBe(404);

    // Owner Alice cannot link private comment onto team-visible discussion -> 403
    const privateCommentToPublicDisc = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/comments/${privateCommentId}/link`,
      {
        method: 'POST',
        token: aliceToken,
        body: { discussion_id: discId },
      },
    );
    expect(privateCommentToPublicDisc.status).toBe(403);
    expect(privateCommentToPublicDisc.data.error.code).toBe('private_proposal_link_forbidden');

    // Owner Alice CAN link private comment onto the same-owner private staged discussion -> 200
    const privateToPrivate = await apiJson<{
      thread: { promoted_to_discussion_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/comments/${privateCommentId}/link`, {
      method: 'POST',
      token: aliceToken,
      body: { discussion_id: stagedDiscId },
    });
    expect(privateToPrivate.status).toBe(200);
    expect(privateToPrivate.data.thread.promoted_to_discussion_id).toBe(stagedDiscId);

    // Unlinking proposal_id: null on a proposal-anchored comment preserves thread.proposal_id
    const unlinkAnchored = await apiJson<{
      thread: { proposal_id: string | null; linked_proposal_id: string | null };
    }>(harness.baseUrl, `/api/v1/projects/${pid}/comments/${privateCommentId}/link`, {
      method: 'POST',
      token: aliceToken,
      body: { proposal_id: null },
    });
    expect(unlinkAnchored.status).toBe(200);
    expect(unlinkAnchored.data.thread.proposal_id).toBe(stagedPropId);
    expect(unlinkAnchored.data.thread.linked_proposal_id).toBe(stagedPropId);

    // 6. Cross-agent owner_staged isolation under the SAME human owner (Alice):
    //    Agent B's private proposal/discussion ([Alice, Agent B]) MUST NOT cross-link with
    //    Agent A's private comment ([Alice, Agent A]) -> 403 private_proposal_link_forbidden!
    const agentBStagedProp = await apiJson<{ proposal: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/proposals`,
      {
        method: 'POST',
        token: agentB.token,
        body: {
          title: 'Agent B private staged draft',
          rationale: 'Private agent B staging',
          visibility: 'owner_staged',
          base_revision_id: baseRevId,
          edits: [
            {
              path: 'main.tex',
              new_content: '\\documentclass{article}\n\\begin{document}\nAgent B Private.\n\\end{document}\n',
            },
          ],
        },
      },
    );
    expect(agentBStagedProp.status).toBe(201);
    const agentBStagedPropId = agentBStagedProp.data.proposal.id;

    const agentBStagedDisc = await apiJson<{ discussion: { id: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/discussions`,
      {
        method: 'POST',
        token: agentB.token,
        body: {
          title: 'Agent B private discussion',
          scope_type: 'proposal',
          scope_ref: agentBStagedPropId,
          stage: 'open_qa',
        },
      },
    );
    expect(agentBStagedDisc.status).toBe(201);

    const crossAgentPropLink = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/comments/${privateCommentId}/link`,
      {
        method: 'POST',
        token: aliceToken,
        body: { proposal_id: agentBStagedPropId },
      },
    );
    expect(crossAgentPropLink.status).toBe(403);
    expect(crossAgentPropLink.data.error.code).toBe('private_proposal_link_forbidden');

    const crossAgentDiscLink = await apiJson<{ error: { code: string } }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/comments/${privateCommentId}/link`,
      {
        method: 'POST',
        token: aliceToken,
        body: { discussion_id: agentBStagedDisc.data.discussion.id },
      },
    );
    expect(crossAgentDiscLink.status).toBe(403);
    expect(crossAgentDiscLink.data.error.code).toBe('private_proposal_link_forbidden');
  });
});
