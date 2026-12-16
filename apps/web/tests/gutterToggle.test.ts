import { describe, expect, it } from 'vitest';
import { resolveProposalGutterClickAction } from '../src/editor/LatexEditor';

describe('resolveProposalGutterClickAction (toggle-to-close left-gutter dot)', () => {
  it('opens a proposal and the proposals drawer when clicking an uninspected proposal dot', () => {
    const action = resolveProposalGutterClickAction(
      { hasClash: false, proposalIds: ['prp_1'] },
      {
        canEdit: true,
        clashResolverProposalId: null,
        inspectedProposalId: null,
        drawerOpen: false,
        activeDrawerTab: 'proposals',
      },
    );
    expect(action).toEqual({
      type: 'open_proposal',
      proposalId: 'prp_1',
      openDrawer: true,
    });
  });

  it('toggles OFF the inspected proposal and closes the proposals drawer on second click', () => {
    const action = resolveProposalGutterClickAction(
      { hasClash: false, proposalIds: ['prp_1'] },
      {
        canEdit: true,
        clashResolverProposalId: null,
        inspectedProposalId: 'prp_1',
        drawerOpen: true,
        activeDrawerTab: 'proposals',
      },
    );
    expect(action).toEqual({
      type: 'close_proposal',
      closeDrawer: true,
    });
  });

  it('toggles OFF inspected proposal without closing an unrelated open drawer tab', () => {
    const action = resolveProposalGutterClickAction(
      { hasClash: false, proposalIds: ['prp_1', 'prp_2'] },
      {
        canEdit: true,
        clashResolverProposalId: null,
        inspectedProposalId: 'prp_2',
        drawerOpen: true,
        activeDrawerTab: 'discussions',
      },
    );
    expect(action).toEqual({
      type: 'close_proposal',
      closeDrawer: false,
    });
  });

  it('switches cleanly to another proposal without re-toggling the already-open proposals drawer', () => {
    const action = resolveProposalGutterClickAction(
      { hasClash: false, proposalIds: ['prp_2'] },
      {
        canEdit: true,
        clashResolverProposalId: null,
        inspectedProposalId: 'prp_1',
        drawerOpen: true,
        activeDrawerTab: 'proposals',
      },
    );
    expect(action).toEqual({
      type: 'open_proposal',
      proposalId: 'prp_2',
      openDrawer: false,
    });
  });

  it('toggles clash resolver open/closed when canEdit is true, and falls back to proposal inspection for read-only users', () => {
    expect(
      resolveProposalGutterClickAction(
        { hasClash: true, proposalIds: ['prp_clash'] },
        {
          canEdit: true,
          clashResolverProposalId: null,
          inspectedProposalId: null,
          drawerOpen: false,
          activeDrawerTab: 'proposals',
        },
      ),
    ).toEqual({ type: 'open_clash', proposalId: 'prp_clash' });

    expect(
      resolveProposalGutterClickAction(
        { hasClash: true, proposalIds: ['prp_clash'] },
        {
          canEdit: true,
          clashResolverProposalId: 'prp_clash',
          inspectedProposalId: null,
          drawerOpen: false,
          activeDrawerTab: 'proposals',
        },
      ),
    ).toEqual({ type: 'close_clash' });

    // Read-only / commenter cannot open Clash Resolver — opens read-only proposal inspection instead
    expect(
      resolveProposalGutterClickAction(
        { hasClash: true, proposalIds: ['prp_clash'] },
        {
          canEdit: false,
          clashResolverProposalId: null,
          inspectedProposalId: null,
          drawerOpen: false,
          activeDrawerTab: 'proposals',
        },
      ),
    ).toEqual({
      type: 'open_proposal',
      proposalId: 'prp_clash',
      openDrawer: true,
    });
  });
});
