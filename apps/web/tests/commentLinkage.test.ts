import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CommentThread, DiscussionThread, Proposal } from '@colatex/shared';
import {
  LinkedMarkdownMessage,
  parseInlineMarkdown,
  parseLinkedMessageSegments,
} from '../src/components/LinkedMessageText';
import {
  resolveCommentLocation,
  resolveLinkedCommentsForDiscussion,
  resolveLinkedCommentsForProposal,
  resolveLinkedDiscussionsForComment,
  resolveLinkedProposalsForComment,
} from '../src/features/commentLinkage';
import { useWorkspaceStore } from '../src/stores/workspaceStore';

function makeProposal(overrides: Partial<Proposal> & { id: string }): Proposal {
  return {
    project_id: 'prj_1',
    author_principal_id: 'usr_1',
    owner_user_id: 'usr_1',
    title: 'Fix Theorem 2',
    rationale: 'Clarity',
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
    created_at: '2026-12-18T00:00:00.000Z',
    updated_at: '2026-12-18T00:00:00.000Z',
    ...overrides,
  };
}

function makeDiscussion(overrides: Partial<DiscussionThread> & { id: string }): DiscussionThread {
  return {
    project_id: 'prj_1',
    scope_type: 'project',
    scope_ref: null,
    title: 'Notation choice for Section 3',
    topics: [],
    status: 'open',
    stage: 'open_qa',
    blind_round_deadline: null,
    synthesis_card: null,
    promoted_from_comment_thread_id: null,
    max_agent_turns_without_human: 6,
    max_turns_per_agent_per_round: 2,
    agent_turns_since_human: 0,
    linked_proposal_ids: [],
    created_by_principal_id: 'usr_1',
    created_at: '2026-12-18T00:00:00.000Z',
    updated_at: '2026-12-18T00:00:00.000Z',
    ...overrides,
  };
}

function makeComment(overrides: Partial<CommentThread> & { thread_id: string }): CommentThread {
  return {
    project_id: 'prj_1',
    file_id: 'fil_1',
    file_path: 'sections/methods.tex',
    proposal_id: null,
    anchor_start_relpos: '',
    anchor_end_relpos: '',
    quote_selector: { exact: 'Theorem 2 states that...', prefix: '', suffix: '' },
    fallback_start_line: 42,
    status: 'open',
    promoted_to_discussion_id: null,
    linked_proposal_id: null,
    comments: [],
    created_at: '2026-12-18T00:00:00.000Z',
    updated_at: '2026-12-18T00:00:00.000Z',
    ...overrides,
  };
}

describe('inline dsc_... and thr_... reference parsing alongside prp_...', () => {
  const prop = makeProposal({ id: 'prp_01a28252-df0b-7739-82ec-c6184bcd76ea' });
  const disc = makeDiscussion({ id: 'dsc_01b39363-aaaa-bbbb-cccc-111122223333' });
  const cmt = makeComment({ thread_id: 'thr_01c40474-dddd-eeee-ffff-444455556666' });

  it('resolves full, backtick-wrapped, and unique prefix prp_, dsc_, and thr_ IDs and marks unknown IDs cleanly', () => {
    const text =
      'Linked `prp_01a28252` with dsc_01b39363-aaaa-bbbb-cccc-111122223333 and `thr_01c40474` (missing dsc_unknown99 and thr_unknown99).';

    const segments = parseLinkedMessageSegments(text, [prop], {
      discussions: [disc],
      comments: [cmt],
    });
    expect(segments).toEqual([
      { kind: 'text', value: 'Linked ' },
      { kind: 'proposal', rawId: 'prp_01a28252', proposal: prop },
      { kind: 'text', value: ' with ' },
      { kind: 'discussion', rawId: 'dsc_01b39363-aaaa-bbbb-cccc-111122223333', discussion: disc },
      { kind: 'text', value: ' and ' },
      { kind: 'comment', rawId: 'thr_01c40474', comment: cmt },
      { kind: 'text', value: ' (missing ' },
      { kind: 'unknown_discussion', rawId: 'dsc_unknown99' },
      { kind: 'text', value: ' and ' },
      { kind: 'unknown_comment', rawId: 'thr_unknown99' },
      { kind: 'text', value: ').' },
    ]);

    const inlineNodes = parseInlineMarkdown(
      '**See** `dsc_01b39363` and `thr_01c40474` and `plain_code`.',
      [prop],
      { discussions: [disc], comments: [cmt] },
    );
    expect(inlineNodes).toEqual([
      { kind: 'bold', children: [{ kind: 'text', value: 'See' }] },
      { kind: 'text', value: ' ' },
      { kind: 'discussion', rawId: 'dsc_01b39363', discussion: disc },
      { kind: 'text', value: ' and ' },
      { kind: 'comment', rawId: 'thr_01c40474', comment: cmt },
      { kind: 'text', value: ' and ' },
      { kind: 'code', value: 'plain_code' },
      { kind: 'text', value: '.' },
    ]);
  });

  it('renders clickable buttons for dsc_ and thr_ pills in LinkedMarkdownMessage and avoids buttons inside <a> links', () => {
    const html = renderToStaticMarkup(
      React.createElement(LinkedMarkdownMessage, {
        text: 'Check `dsc_01b39363`, thr_01c40474, and [link with dsc_01b39363](https://example.com).',
        proposals: [prop],
        discussions: [disc],
        comments: [cmt],
        onOpenProposal: () => {},
        onOpenDiscussion: () => {},
        onOpenComment: () => {},
      }),
    );

    expect(html).toContain('Notation choice for Section 3');
    expect(html).toContain('methods.tex:L42');
    expect(html).toContain('<button');
    // Inside <a>, dsc_01b39363 must render as <code> (never a nested <button> inside <a>)
    expect(html).toMatch(/<a[^>]*>link with <code[^>]*>dsc_01b39363<\/code><\/a>/);
  });
});

describe('workspaceStore.openCommentThreadInDrawer', () => {
  it('activates comments drawer, increments commentJumpNonce, and sets pendingEditorJump when filePath is given', () => {
    const store = useWorkspaceStore.getState();
    store.setViewMode('pdf_only');
    const prevNonce = store.commentJumpNonce;

    store.openCommentThreadInDrawer('thr_abc', 'sections/intro.tex', 27);
    const after = useWorkspaceStore.getState();

    expect(after.activeCommentThreadId).toBe('thr_abc');
    expect(after.activeDrawerTab).toBe('comments');
    expect(after.drawerOpen).toBe(true);
    expect(after.commentJumpNonce).toBe(prevNonce + 1);
    expect(after.viewMode).toBe('split');
    expect(after.pendingEditorJump).toMatchObject({
      filePath: 'sections/intro.tex',
      line: 27,
      column: 1,
    });

    const prevEditorNonce = after.pendingEditorJump?.nonce ?? 0;
    after.openCommentThreadInDrawer('thr_def', 'main.tex', 5);
    expect(useWorkspaceStore.getState().commentJumpNonce).toBe(prevNonce + 2);
    expect(useWorkspaceStore.getState().pendingEditorJump?.nonce).toBe(prevEditorNonce + 1);
  });
});

describe('bidirectional comment <-> discussion/proposal resolution helpers', () => {
  const propA = makeProposal({ id: 'prp_a', linked_comment_id: 'thr_1' });
  const propB = makeProposal({ id: 'prp_b' });
  const propC = makeProposal({ id: 'prp_c' });
  const disc1 = makeDiscussion({ id: 'dsc_1', promoted_from_comment_thread_id: 'thr_1' });
  const disc2 = makeDiscussion({ id: 'dsc_2' });
  const cmt1 = makeComment({
    thread_id: 'thr_1',
    promoted_to_discussion_id: 'dsc_2',
    linked_proposal_id: 'prp_b',
    proposal_id: 'prp_c',
  });

  it('deduplicates and resolves bidirectional comment <-> discussion links', () => {
    expect(resolveLinkedDiscussionsForComment(cmt1, [disc1, disc2]).map((d) => d.id)).toEqual([
      'dsc_2',
      'dsc_1',
    ]);
    expect(resolveLinkedCommentsForDiscussion(disc1, [cmt1]).map((c) => c.thread_id)).toEqual([
      'thr_1',
    ]);
    expect(resolveLinkedCommentsForDiscussion(disc2, [cmt1]).map((c) => c.thread_id)).toEqual([
      'thr_1',
    ]);
  });

  it('deduplicates and resolves bidirectional comment <-> proposal links and location labels', () => {
    expect(
      resolveLinkedProposalsForComment(cmt1, [propA, propB, propC]).map((p) => p.id),
    ).toEqual(['prp_b', 'prp_c', 'prp_a']);
    expect(resolveLinkedCommentsForProposal(propA, [cmt1]).map((c) => c.thread_id)).toEqual([
      'thr_1',
    ]);
    expect(resolveLinkedCommentsForProposal(propB, [cmt1]).map((c) => c.thread_id)).toEqual([
      'thr_1',
    ]);
    expect(resolveLinkedCommentsForProposal(propC, [cmt1]).map((c) => c.thread_id)).toEqual([
      'thr_1',
    ]);

    expect(resolveCommentLocation(cmt1)).toEqual({
      filePath: 'sections/methods.tex',
      line: 42,
      label: 'methods.tex:L42',
    });
  });
});
