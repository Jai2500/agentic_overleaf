import { describe, expect, it } from 'vitest';
import type { Proposal } from '@colatex/shared';
import { parseProposalReferenceSegments } from '../src/components/LinkedMessageText';
import { useWorkspaceStore } from '../src/stores/workspaceStore';

function makeProposal(overrides: Partial<Proposal> & { id: string }): Proposal {
  return {
    project_id: 'prj_1',
    author_principal_id: 'usr_1',
    owner_user_id: 'usr_1',
    title: 'Untitled',
    rationale: 'Because',
    description_md: '',
    status: 'open',
    visibility: 'team_visible',
    mergeability: 'clean',
    base_revision_id: 'rev_1',
    base_commit_oid: '0'.repeat(40),
    head_commit_oid: '1'.repeat(40),
    evaluated_against_head_oid: null,
    git_ref: `refs/proposals/${overrides.id}`,
    revision_number: 1,
    files_touched: ['main.tex'],
    proposed_assets: [],
    supersedes_proposal_ids: [],
    superseded_by_proposal_id: null,
    merged_revision_id: null,
    merged_by_principal_id: null,
    verification_badges: {
      compile_status: 'unchecked',
      ref_integrity: 'ok',
      novel_claim_flags: [],
      page_delta: null,
    },
    created_at: '2026-12-17T00:00:00.000Z',
    updated_at: '2026-12-17T00:00:00.000Z',
    ...overrides,
  };
}

describe('parseProposalReferenceSegments', () => {
  const openProp = makeProposal({
    id: 'prp_01a28252-df0b-7739-82ec-c6184bcd76ea',
    title: 'Move figures under cn_sections',
    status: 'open',
  });
  const mergedProp = makeProposal({
    id: 'prp_01a2777a-1111-2222-3333-444455556666',
    title: 'Rewrite introduction',
    status: 'merged',
  });
  const rejectedProp = makeProposal({
    id: 'prp_99ff0011-aaaa-bbbb-cccc-ddddeeeeffff',
    title: 'Old draft',
    status: 'rejected',
  });

  it('links full, backtick-wrapped, and shortened unique prefix proposal IDs across open and closed statuses', () => {
    const text =
      'Updated `prp_01a28252-df0b-7739-82ec-c6184bcd76ea`, which supersedes prp_01a2777a (merged) and prp_99ff0011-aaaa-bbbb-cccc-ddddeeeeffff.';
    const segments = parseProposalReferenceSegments(text, [openProp, mergedProp, rejectedProp]);

    expect(segments).toEqual([
      { kind: 'text', value: 'Updated ' },
      {
        kind: 'proposal',
        rawId: 'prp_01a28252-df0b-7739-82ec-c6184bcd76ea',
        proposal: openProp,
      },
      { kind: 'text', value: ', which supersedes ' },
      {
        kind: 'proposal',
        rawId: 'prp_01a2777a',
        proposal: mergedProp,
      },
      { kind: 'text', value: ' (merged) and ' },
      {
        kind: 'proposal',
        rawId: 'prp_99ff0011-aaaa-bbbb-cccc-ddddeeeeffff',
        proposal: rejectedProp,
      },
      { kind: 'text', value: '.' },
    ]);
  });

  it('marks unknown or ambiguous proposal IDs as unknown_proposal without throwing', () => {
    const twinA = makeProposal({ id: 'prp_12345678-aaaa' });
    const twinB = makeProposal({ id: 'prp_12345678-bbbb' });
    const segments = parseProposalReferenceSegments(
      'See prp_12345678 and `prp_missing999` for details.',
      [twinA, twinB],
    );

    expect(segments).toEqual([
      { kind: 'text', value: 'See ' },
      { kind: 'unknown_proposal', rawId: 'prp_12345678' },
      { kind: 'text', value: ' and ' },
      { kind: 'unknown_proposal', rawId: 'prp_missing999' },
      { kind: 'text', value: ' for details.' },
    ]);
  });

  it('returns plain text untouched when no prp_ token is present', () => {
    const segments = parseProposalReferenceSegments('No proposal references here.', [openProp]);
    expect(segments).toEqual([{ kind: 'text', value: 'No proposal references here.' }]);
  });
});

describe('workspaceStore.openProposalInDrawer', () => {
  it('opens the proposals drawer and bumps proposalJumpNonce on repeated clicks', () => {
    const store = useWorkspaceStore.getState();
    const initialNonce = store.proposalJumpNonce;

    store.openProposalInDrawer('prp_01a28252-df0b-7739-82ec-c6184bcd76ea');
    let next = useWorkspaceStore.getState();
    expect(next.drawerOpen).toBe(true);
    expect(next.activeDrawerTab).toBe('proposals');
    expect(next.inspectedProposalId).toBe('prp_01a28252-df0b-7739-82ec-c6184bcd76ea');
    expect(next.proposalJumpNonce).toBe(initialNonce + 1);

    next.openProposalInDrawer('prp_01a28252-df0b-7739-82ec-c6184bcd76ea');
    next = useWorkspaceStore.getState();
    expect(next.proposalJumpNonce).toBe(initialNonce + 2);
  });
});
