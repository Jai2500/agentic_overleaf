import { describe, expect, it } from 'vitest';
import {
  filterTopLevelActiveProposals,
  resolveSupersededProposal,
} from '../src/features/ProposalsPanel';

describe('Proposal Supersede Nesting & Short-Prefix Resolution', () => {
  const older = {
    id: 'prp_01a27797-aaaa-4444-8888-111111111111',
    supersedes_proposal_ids: [] as string[],
    updated_at: '2026-12-15T10:00:00Z',
  };
  const middle = {
    id: 'prp_02b38808-bbbb-4444-8888-222222222222',
    supersedes_proposal_ids: ['prp_01a27797'], // 12-char short prefix
    updated_at: '2026-12-15T10:05:00Z',
  };
  const latest = {
    id: 'prp_03c49919-cccc-4444-8888-333333333333',
    supersedes_proposal_ids: ['prp_02b38808-bbbb-4444-8888-222222222222'], // exact full ID
    updated_at: '2026-12-15T10:10:00Z',
  };
  const unrelated = {
    id: 'prp_04d50020-dddd-4444-8888-444444444444',
    supersedes_proposal_ids: [] as string[],
    updated_at: '2026-12-15T10:02:00Z',
  };

  it('resolves both exact IDs and unique >=10-char short prefixes cleanly', () => {
    const all = [older, middle, latest, unrelated];
    expect(resolveSupersededProposal(older.id, all)).toBe(older);
    expect(resolveSupersededProposal('prp_01a27797', all)).toBe(older);
    // Too short (<10 chars) must not match
    expect(resolveSupersededProposal('prp_01a', all)).toBeNull();
    // Ambiguous prefix returns null
    const ambiguous = [
      { id: 'prp_abcdef1234_one' },
      { id: 'prp_abcdef1234_two' },
    ];
    expect(resolveSupersededProposal('prp_abcdef1234', ambiguous)).toBeNull();
  });

  it('excludes superseded earlier open proposals from the flat top-level list', () => {
    const { visible, supersededIds } = filterTopLevelActiveProposals([
      older,
      middle,
      latest,
      unrelated,
    ]);
    expect(visible.map((p) => p.id)).toEqual([latest.id, unrelated.id]);
    expect(supersededIds.has(older.id)).toBe(true);
    expect(supersededIds.has(middle.id)).toBe(true);
    expect(supersededIds.has(latest.id)).toBe(false);
  });

  it('guards against mutual-supersede cycles without hiding both proposals', () => {
    const a = {
      id: 'prp_cycle_aaaa1111',
      supersedes_proposal_ids: ['prp_cycle_bbbb2222'],
      updated_at: '2026-12-15T11:00:00Z',
    };
    const b = {
      id: 'prp_cycle_bbbb2222',
      supersedes_proposal_ids: ['prp_cycle_aaaa1111'],
      updated_at: '2026-12-15T11:05:00Z',
    };
    const { visible } = filterTopLevelActiveProposals([a, b]);
    expect(visible.map((p) => p.id)).toEqual([b.id]);
  });
});
