import { describe, expect, it } from 'vitest';
import type { DiscussionThread, Proposal } from '@colatex/shared';
import {
  buildDiscussionAgentPrompt,
  countSynthesisPoints,
  formatMessageTypeBadge,
  isDiscussionClosed,
  resolveDiscussionLinkedProposalId,
} from '../src/features/DiscussionsPanel';
import { useWorkspaceStore } from '../src/stores/workspaceStore';

function makeThread(overrides: Partial<DiscussionThread> = {}): DiscussionThread {
  const now = new Date().toISOString();
  return {
    id: 'dsc_101',
    project_id: 'prj_1',
    title: 'Proposal: Tighten Section 3 proof',
    scope_type: 'project',
    scope_ref: null,
    topics: [],
    stage: 'open_qa',
    status: 'open',
    blind_round_deadline: null,
    max_agent_turns_without_human: 6,
    max_turns_per_agent_per_round: 2,
    agent_turns_since_human: 0,
    synthesis_card: null,
    linked_proposal_ids: [],
    promoted_from_comment_thread_id: null,
    created_by_principal_id: 'usr_1',
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

function makeProposal(overrides: Partial<Proposal> = {}): Proposal {
  const now = new Date().toISOString();
  return {
    id: 'prp_abc123',
    project_id: 'prj_1',
    revision_number: 1,
    title: 'Tighten Section 3 proof',
    rationale: 'Make Lemma 2 concise',
    description_md: '',
    author_principal_id: 'agt_1',
    owner_user_id: 'usr_1',
    visibility: 'team_visible',
    status: 'open',
    mergeability: 'clean',
    base_revision_id: 'rev_1',
    base_commit_oid: 'abcdef1',
    head_commit_oid: '1234567',
    git_ref: 'refs/proposals/prp_abc123',
    evaluated_against_head_oid: 'abcdef1',
    superseded_by_proposal_id: null,
    merged_revision_id: null,
    merged_by_principal_id: null,
    files_touched: ['main.tex'],
    verification_badges: {
      compile_status: 'pass',
      ref_integrity: 'ok',
      novel_claim_flags: [],
      page_delta: 0,
    },
    linked_discussion_id: 'dsc_101',
    supersedes_proposal_ids: [],
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

describe('Proposal ↔ Discussion Linkage & Agent Prompt Builder', () => {
  it('builds a proposal-aware agent prompt when linked via linkedProposal, scope_ref, or linked_proposal_ids', () => {
    const proposalThread = makeThread({
      scope_type: 'proposal',
      scope_ref: 'prp_abc123',
    });
    const proposal = makeProposal();

    expect(resolveDiscussionLinkedProposalId(proposalThread)).toBe('prp_abc123');
    const prompt = buildDiscussionAgentPrompt(proposalThread, proposal);
    expect(prompt).toContain('colatex workspace sync');
    expect(prompt).toContain('`dsc_101`');
    expect(prompt).toContain('("Proposal: Tighten Section 3 proof")');
    expect(prompt).toContain('on proposal `prp_abc123`');
    expect(prompt).toContain('.colatex/discussions.md');
    expect(prompt).toContain('`list_discussions`');
    expect(prompt).toContain('`post_discussion`');
    expect(prompt).toContain('`colatex propose`');

    // Also resolves via linked_proposal_ids when scope_type is project
    const spawnedThread = makeThread({
      id: 'dsc_202',
      title: 'Ablation layout',
      scope_type: 'project',
      scope_ref: null,
      linked_proposal_ids: ['prp_spawned99'],
    });
    expect(resolveDiscussionLinkedProposalId(spawnedThread)).toBe('prp_spawned99');
    expect(buildDiscussionAgentPrompt(spawnedThread)).toContain('on proposal `prp_spawned99`');
  });

  it('builds a clean project-level agent prompt when no proposal is linked', () => {
    const generalThread = makeThread({
      id: 'dsc_303',
      title: 'Paper framing & contributions',
      scope_type: 'project',
      scope_ref: null,
      linked_proposal_ids: [],
    });

    expect(resolveDiscussionLinkedProposalId(generalThread)).toBeNull();
    const prompt = buildDiscussionAgentPrompt(generalThread);
    expect(prompt).toBe(
      'Run `colatex workspace sync`, read discussion `dsc_303` ("Paper framing & contributions") in `.colatex/discussions.md` (or via MCP `list_discussions`), and reply via MCP `post_discussion`.',
    );
    expect(prompt).not.toContain('colatex propose');
  });

  it('navigates between linked discussions and proposals via workspaceStore actions', () => {
    const store = useWorkspaceStore.getState();
    store.closeDrawer();
    store.setSelectedDiscussionId(null);
    store.setInspectedProposalId(null);

    store.openDiscussionThread('dsc_101');
    let state = useWorkspaceStore.getState();
    expect(state.drawerOpen).toBe(true);
    expect(state.activeDrawerTab).toBe('discussions');
    expect(state.selectedDiscussionId).toBe('dsc_101');

    store.openProposalInDrawer('prp_abc123');
    state = useWorkspaceStore.getState();
    expect(state.drawerOpen).toBe(true);
    expect(state.activeDrawerTab).toBe('proposals');
    expect(state.inspectedProposalId).toBe('prp_abc123');

    // Switching projects clears selectedDiscussionId cleanly
    store.setActiveProjectId('prj_other');
    expect(useWorkspaceStore.getState().selectedDiscussionId).toBeNull();
    expect(useWorkspaceStore.getState().inspectedProposalId).toBeNull();
  });

  it('classifies open vs closed discussions consistently via isDiscussionClosed', () => {
    expect(isDiscussionClosed({ status: 'open', stage: 'open_qa' })).toBe(false);
    expect(isDiscussionClosed({ status: 'open', stage: 'framing' })).toBe(false);
    expect(isDiscussionClosed({ status: 'open', stage: 'awaiting_human' })).toBe(false);
    expect(isDiscussionClosed({ status: 'open', stage: 'closed' })).toBe(true);
    expect(isDiscussionClosed({ status: 'resolved', stage: 'open_qa' })).toBe(true);
    expect(isDiscussionClosed({ status: 'resolved', stage: 'closed' })).toBe(true);
  });

  it('hides redundant comment badges and formats human-friendly labels for other message types', () => {
    expect(formatMessageTypeBadge('comment')).toBeNull();
    expect(formatMessageTypeBadge('decision')).toBe('Decision');
    expect(formatMessageTypeBadge('question')).toBe('Question');
    expect(formatMessageTypeBadge('synthesis')).toBe('Summary');
    expect(formatMessageTypeBadge('proposal')).toBe('Proposal');
    expect(formatMessageTypeBadge('critique')).toBe('Critique');
    expect(formatMessageTypeBadge('evidence')).toBe('Evidence');
  });

  it('counts all Thread Summary points including open_human_questions', () => {
    const now = new Date().toISOString();
    expect(
      countSynthesisPoints({
        generated_at: now,
        generated_by_principal_id: null,
        consensus: ['Keep Theorem 1 in main body'],
        unresolved_tradeoffs: ['Table 2 space vs. detail'],
        options: [{ label: 'Option A', summary: 'Move ablation to appendix' }],
        open_human_questions: ['Should we include runtime numbers?', 'Confirm page budget'],
        linked_proposal_ids: [],
      }),
    ).toBe(5);
  });
});
