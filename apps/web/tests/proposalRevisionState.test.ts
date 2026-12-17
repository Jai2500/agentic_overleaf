import { describe, expect, it, vi } from 'vitest';
import type { QueryClient } from '@tanstack/react-query';
import type { ProjectEvent, ProposalRevisionSummary } from '@colatex/shared';
import { handleProjectEvent } from '../src/api/sse';
import { queryKeys } from '../src/api/queries';
import {
  buildRevisionOptions,
  createDefaultRevisionSelection,
  formatBinaryChangeBadge,
  isHistoricalRevisionSelection,
  normalizeRevisionSelection,
  shouldFetchProposalRevisionDiff,
} from '../src/features/proposalRevisionState';

describe('Proposal revision switcher & interdiff state helpers', () => {
  it('defaults to latest vs Base when opened via Diff and to Since v(N-1) when opened via vN pill', () => {
    const viaDiff = createDefaultRevisionSelection(3);
    expect(viaDiff).toEqual({ revNum: 3, compareTo: 'base' });
    expect(shouldFetchProposalRevisionDiff(viaDiff, 3)).toBe(false);
    expect(isHistoricalRevisionSelection(viaDiff, 3)).toBe(false);

    const viaBadge = createDefaultRevisionSelection(3, 'prev');
    expect(viaBadge).toEqual({ revNum: 3, compareTo: 'prev' });
    expect(shouldFetchProposalRevisionDiff(viaBadge, 3)).toBe(true);
    expect(isHistoricalRevisionSelection(viaBadge, 3)).toBe(false);

    // Single-revision proposal always clamps to base and never fetches revision diff API
    const v1ViaBadge = createDefaultRevisionSelection(1, 'prev');
    expect(v1ViaBadge).toEqual({ revNum: 1, compareTo: 'base' });
    expect(shouldFetchProposalRevisionDiff(v1ViaBadge, 1)).toBe(false);
  });

  it('normalizes historical selection, clamps v1 to base, and resets cleanly when switching proposals', () => {
    const historicalPrev = normalizeRevisionSelection({ revNum: 2, compareTo: 'prev' }, 4);
    expect(historicalPrev).toEqual({ revNum: 2, compareTo: 'prev' });
    expect(shouldFetchProposalRevisionDiff(historicalPrev, 4)).toBe(true);
    expect(isHistoricalRevisionSelection(historicalPrev, 4)).toBe(true);

    // Selecting v1 forces compareTo = 'base' (no v0)
    const v1 = normalizeRevisionSelection({ revNum: 1, compareTo: 'prev' }, 4);
    expect(v1).toEqual({ revNum: 1, compareTo: 'base' });
    expect(shouldFetchProposalRevisionDiff(v1, 4)).toBe(true);
    expect(isHistoricalRevisionSelection(v1, 4)).toBe(true);

    // Switching to another proposal with fewer revisions clamps cleanly
    const switched = normalizeRevisionSelection({ revNum: 5, compareTo: 'prev' }, 2);
    expect(switched).toEqual({ revNum: 2, compareTo: 'prev' });
  });

  it('builds descending version options with latest label and commit metadata tooltips', () => {
    const fallback = buildRevisionOptions(3);
    expect(fallback.map((o) => o.label)).toEqual(['v3 (latest)', 'v2', 'v1']);

    const summaries: ProposalRevisionSummary[] = [
      {
        revision_number: 1,
        commit_oid: '1111111',
        base_commit_oid: 'aaaaaaa',
        author_name: 'Agent',
        created_at: '2026-12-17T01:00:00Z',
        subject: 'Initial draft',
        rebased: false,
      },
      {
        revision_number: 2,
        commit_oid: '2222222',
        base_commit_oid: 'bbbbbbb',
        author_name: 'Agent',
        created_at: '2026-12-17T02:00:00Z',
        subject: 'Address reviewer comments',
        rebased: true,
      },
    ];
    const enriched = buildRevisionOptions(2, summaries);
    expect(enriched.map((o) => o.label)).toEqual(['v2 (latest)', 'v1']);
    expect(enriched[0].rebased).toBe(true);
    expect(enriched[0].title).toContain('Address reviewer comments');
    expect(enriched[0].title).toContain('rebased');
    expect(enriched[1].title).toContain('Initial draft');
  });

  it('formats binary asset change badges cleanly for added, modified, and deleted figures', () => {
    const added = formatBinaryChangeBadge({
      path: 'figures/plot.pdf',
      change_kind: 'added',
      before_size: null,
      after_size: 2048,
    });
    expect(added.tag).toBe('NEW FIG');
    expect(added.sizeText).toBe('2.0 KB');

    const modified = formatBinaryChangeBadge({
      path: 'figures/plot.png',
      change_kind: 'modified',
      before_size: 1024,
      after_size: 2048,
    });
    expect(modified.tag).toBe('MOD FIG');
    expect(modified.sizeText).toBe('1.0 KB → 2.0 KB');

    const deleted = formatBinaryChangeBadge({
      path: 'figures/old.png',
      change_kind: 'deleted',
      before_size: 512,
      after_size: null,
    });
    expect(deleted.tag).toBe('DEL FIG');
    expect(deleted.sizeText).toBe('512 B');
  });

  it('invalidates proposal detail, revision list, and revision diff caches on SSE proposal.updated', () => {
    const invalidateQueries = vi.fn().mockResolvedValue(undefined);
    const qc = { invalidateQueries } as unknown as QueryClient;
    const event: ProjectEvent = {
      id: 'evt_prp_upd',
      seq: 42,
      project_id: 'prj_1',
      type: 'proposal.updated',
      actor_principal_id: 'agt_1',
      mentions: [],
      payload: { proposal_id: 'prp_77', revision_number: 4 },
      created_at: new Date().toISOString(),
    };

    handleProjectEvent('prj_1', event, qc, 'usr_me');

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: queryKeys.proposals('prj_1'),
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: queryKeys.proposal('prj_1', 'prp_77'),
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: queryKeys.proposalRevisions('prj_1', 'prp_77'),
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ['project', 'prj_1', 'proposal-revision-diff', 'prp_77'],
    });
  });
});
