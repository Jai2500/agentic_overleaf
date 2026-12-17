import { describe, expect, it } from 'vitest';
import type { DiscussionMessage, DiscussionThread, Principal, Proposal } from '@colatex/shared';
import {
  applyMarkDiscussionReadToThreads,
  countTotalUnreadDiscussionMentions,
  extractInlineMentions,
  formatUnreadMentionBadge,
  isDiscussionMessageUnreadMention,
  sortDiscussionsWithUnreadMentionsFirst,
} from '../src/features/discussionMentions';
import {
  parseLinkedMessageSegments,
  splitMentionSegments,
} from '../src/components/LinkedMessageText';

function makeMessage(
  overrides: Partial<DiscussionMessage> = {},
): Pick<
  DiscussionMessage,
  'author_principal_id' | 'blind_round_hidden' | 'created_at' | 'mentions' | 'body_md'
> {
  return {
    author_principal_id: 'usr_bob',
    blind_round_hidden: false,
    created_at: '2026-12-17T02:00:00.000Z',
    mentions: [],
    body_md: 'Hello everyone.',
    ...overrides,
  };
}

function makeThread(
  overrides: Partial<DiscussionThread> & { id: string },
): Pick<DiscussionThread, 'id' | 'unread_mention_count' | 'last_mentioned_at' | 'updated_at'> {
  return {
    unread_mention_count: 0,
    last_mentioned_at: null,
    updated_at: '2026-12-17T01:00:00.000Z',
    ...overrides,
  };
}

function makeProposal(overrides: Partial<Proposal> & { id: string }): Proposal {
  return {
    project_id: 'prj_1',
    author_principal_id: 'usr_bob',
    owner_user_id: 'usr_bob',
    title: 'Tighten intro framing',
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
    created_at: '2026-12-17T00:00:00.000Z',
    updated_at: '2026-12-17T00:00:00.000Z',
    ...overrides,
  };
}

const alice: Pick<Principal, 'id' | 'handle'> = {
  id: 'usr_alice_01',
  handle: 'alice.chen',
};

describe('countTotalUnreadDiscussionMentions', () => {
  it('sums unread mention counts across open and closed threads while ignoring missing/zero counts', () => {
    const threads = [
      makeThread({ id: 'd1', unread_mention_count: 2 }),
      makeThread({ id: 'd2', unread_mention_count: 0 }),
      makeThread({ id: 'd3', unread_mention_count: undefined }),
      makeThread({ id: 'd4', unread_mention_count: 3 }),
    ];
    expect(countTotalUnreadDiscussionMentions(threads)).toBe(5);
    expect(countTotalUnreadDiscussionMentions([])).toBe(0);
  });
});

describe('formatUnreadMentionBadge', () => {
  it('formats 1 as @you, small counts as @N, and >99 as @99+', () => {
    expect(formatUnreadMentionBadge(1)).toBe('@you');
    expect(formatUnreadMentionBadge(4)).toBe('@4');
    expect(formatUnreadMentionBadge(99)).toBe('@99');
    expect(formatUnreadMentionBadge(120)).toBe('@99+');
  });
});

describe('isDiscussionMessageUnreadMention', () => {
  it('matches direct handle (case-insensitive) in mentions array or body_md', () => {
    const viaArray = makeMessage({ mentions: ['ALICE.CHEN'], body_md: 'Please check Table 2.' });
    const viaBody = makeMessage({
      mentions: [],
      body_md: 'Could @Alice.Chen. confirm the hyperparameter?',
    });

    expect(isDiscussionMessageUnreadMention(viaArray, alice, null, 'human')).toBe(true);
    expect(isDiscussionMessageUnreadMention(viaBody, alice, null, 'agent')).toBe(true);
  });

  it('matches currentPrincipal.id as well as handle', () => {
    const msg = makeMessage({ mentions: ['USR_ALICE_01'], body_md: 'Pinged by principal ID' });
    expect(isDiscussionMessageUnreadMention(msg, alice, null, 'human')).toBe(true);
  });

  it('matches human @all but ignores agent @all', () => {
    const msg = makeMessage({
      author_principal_id: 'agt_reviewer',
      mentions: ['all'],
      body_md: 'Status update for @all.',
    });
    expect(isDiscussionMessageUnreadMention(msg, alice, null, 'human')).toBe(true);
    expect(isDiscussionMessageUnreadMention(msg, alice, null, 'agent')).toBe(false);
  });

  it('ignores self-posts even when mentioning own handle or @all', () => {
    const selfMsg = makeMessage({
      author_principal_id: alice.id,
      mentions: ['alice.chen', 'all'],
      body_md: 'Note to @alice.chen and @all',
    });
    expect(isDiscussionMessageUnreadMention(selfMsg, alice, null, 'human')).toBe(false);
  });

  it('ignores messages at or older than previousLastReadAt and matches strictly newer ones', () => {
    const msg = makeMessage({
      created_at: '2026-12-17T02:00:00.000Z',
      mentions: ['alice.chen'],
      body_md: '@alice.chen please take a look',
    });
    expect(
      isDiscussionMessageUnreadMention(msg, alice, '2026-12-17T02:00:00.000Z', 'human'),
    ).toBe(false);
    expect(
      isDiscussionMessageUnreadMention(msg, alice, '2026-12-17T02:05:00.000Z', 'human'),
    ).toBe(false);
    expect(
      isDiscussionMessageUnreadMention(msg, alice, '2026-12-17T01:59:59.000Z', 'human'),
    ).toBe(true);
  });

  it('ignores blind_round_hidden messages and email addresses', () => {
    const hidden = makeMessage({
      blind_round_hidden: true,
      mentions: ['alice.chen'],
      body_md: '@alice.chen blind proposal',
    });
    const emailOnly = makeMessage({
      mentions: [],
      body_md: 'Send comments to bob@alice.chen or contact alice.chen@example.com.',
    });
    const latexInternal = makeMessage({
      mentions: [],
      body_md: 'Use \\@alice.chen macro carefully.',
    });

    expect(isDiscussionMessageUnreadMention(hidden, alice, null, 'agent')).toBe(false);
    expect(isDiscussionMessageUnreadMention(emailOnly, alice, null, 'human')).toBe(false);
    expect(isDiscussionMessageUnreadMention(latexInternal, alice, null, 'human')).toBe(false);
    expect(extractInlineMentions('alice@example.com and bob+1@test.org')).toEqual([]);
  });

  it('extractInlineMentions strips trailing punctuation, deduplicates, and ignores emails', () => {
    expect(extractInlineMentions('Check Table 2, @alice.')).toEqual(['alice']);
    expect(
      extractInlineMentions('Hey @Alice.Chen., cc @alice.chen and @Bob... (email bob@example.com)'),
    ).toEqual(['alice.chen', 'bob']);
  });
});

describe('applyMarkDiscussionReadToThreads', () => {
  it('clears unread_mention_count when caught up and leaves other threads unchanged', () => {
    const threads = [
      {
        id: 'thr_1',
        unread_mention_count: 2,
        last_mentioned_at: '2026-12-17T02:00:00.000Z',
        last_read_at: '2026-12-17T01:00:00.000Z',
      },
      {
        id: 'thr_2',
        unread_mention_count: 1,
        last_mentioned_at: '2026-12-17T02:30:00.000Z',
        last_read_at: null,
      },
    ];

    const updated = applyMarkDiscussionReadToThreads(threads, {
      thread_id: 'thr_1',
      last_read_at: '2026-12-17T02:05:00.000Z',
    });

    expect(updated).toEqual([
      {
        id: 'thr_1',
        unread_mention_count: 0,
        last_mentioned_at: '2026-12-17T02:00:00.000Z',
        last_read_at: '2026-12-17T02:05:00.000Z',
      },
      threads[1],
    ]);
  });

  it('preserves unread_mention_count when a newer mention arrived after res.last_read_at and never rewinds last_read_at', () => {
    const threads = [
      {
        id: 'thr_race',
        unread_mention_count: 1,
        last_mentioned_at: '2026-12-17T02:10:00.000Z',
        last_read_at: '2026-12-17T02:00:00.000Z',
      },
      {
        id: 'thr_stale_resp',
        unread_mention_count: 0,
        last_mentioned_at: '2026-12-17T02:00:00.000Z',
        last_read_at: '2026-12-17T03:00:00.000Z',
      },
    ];

    const afterRace = applyMarkDiscussionReadToThreads(threads, {
      thread_id: 'thr_race',
      last_read_at: '2026-12-17T02:05:00.000Z',
    });
    expect(afterRace?.[0]).toEqual({
      id: 'thr_race',
      unread_mention_count: 1,
      last_mentioned_at: '2026-12-17T02:10:00.000Z',
      last_read_at: '2026-12-17T02:05:00.000Z',
    });

    const afterStale = applyMarkDiscussionReadToThreads(afterRace, {
      thread_id: 'thr_stale_resp',
      last_read_at: '2026-12-17T02:30:00.000Z',
    });
    expect(afterStale?.[1].last_read_at).toBe('2026-12-17T03:00:00.000Z');
  });
});

describe('sortDiscussionsWithUnreadMentionsFirst', () => {
  it('places unread-mention threads first ordered by last_mentioned_at desc, then others by updated_at desc without mutating input', () => {
    const input = [
      makeThread({
        id: 'read-newest',
        unread_mention_count: 0,
        updated_at: '2026-12-17T05:00:00.000Z',
      }),
      makeThread({
        id: 'unread-older',
        unread_mention_count: 1,
        last_mentioned_at: '2026-12-17T02:00:00.000Z',
        updated_at: '2026-12-17T02:00:00.000Z',
      }),
      makeThread({
        id: 'read-older',
        unread_mention_count: 0,
        updated_at: '2026-12-17T03:00:00.000Z',
      }),
      makeThread({
        id: 'unread-newer',
        unread_mention_count: 2,
        last_mentioned_at: '2026-12-17T04:00:00.000Z',
        updated_at: '2026-12-17T04:00:00.000Z',
      }),
    ];

    const snapshotIds = input.map((t) => t.id);
    const sorted = sortDiscussionsWithUnreadMentionsFirst(input);

    expect(sorted.map((t) => t.id)).toEqual([
      'unread-newer',
      'unread-older',
      'read-newest',
      'read-older',
    ]);
    // Verify original array was not mutated
    expect(input.map((t) => t.id)).toEqual(snapshotIds);
  });
});

describe('LinkedMessageText mention & proposal segment parsing', () => {
  it('highlights self-mention, human @all, and other @username mentions while ignoring email addresses', () => {
    const text =
      'Hey @ALICE.CHEN and @claude-reviewer, cc @all — email alice@example.com or bob+1@alice.chen.org.';
    const segments = splitMentionSegments(text, {
      highlightHandle: 'alice.chen',
      highlightAllMention: true,
    });

    expect(segments).toEqual([
      { kind: 'text', value: 'Hey ' },
      { kind: 'mention', raw: '@ALICE.CHEN', handle: 'ALICE.CHEN', isSelf: true },
      { kind: 'text', value: ' and ' },
      { kind: 'mention', raw: '@claude-reviewer', handle: 'claude-reviewer', isSelf: false },
      { kind: 'text', value: ', cc ' },
      { kind: 'mention', raw: '@all', handle: 'all', isSelf: true },
      { kind: 'text', value: ' — email alice@example.com or bob+1@alice.chen.org.' },
    ]);
  });

  it('styles agent @all as other-mention (not self-mention) when highlightAllMention is false', () => {
    const segments = splitMentionSegments('Heads up @all and @alice.chen.', {
      highlightHandle: 'alice.chen',
      highlightAllMention: false,
    });

    expect(segments).toEqual([
      { kind: 'text', value: 'Heads up ' },
      { kind: 'mention', raw: '@all', handle: 'all', isSelf: false },
      { kind: 'text', value: ' and ' },
      { kind: 'mention', raw: '@alice.chen', handle: 'alice.chen', isSelf: true },
      { kind: 'text', value: '.' },
    ]);
  });

  it('combines @handle mentions and prp_... proposal references seamlessly', () => {
    const prop = makeProposal({
      id: 'prp_01a28252-df0b-7739-82ec-c6184bcd76ea',
      title: 'Fix Lemma 2 proof',
    });
    const text =
      '(@alice.chen) @bob_writer revised `prp_01a28252-df0b-7739-82ec-c6184bcd76ea` (see prp_missing999 and foo@bar.edu).';
    const segments = parseLinkedMessageSegments(text, [prop], {
      highlightHandle: 'alice.chen',
    });

    expect(segments).toEqual([
      { kind: 'text', value: '(' },
      { kind: 'mention', raw: '@alice.chen', handle: 'alice.chen', isSelf: true },
      { kind: 'text', value: ') ' },
      { kind: 'mention', raw: '@bob_writer', handle: 'bob_writer', isSelf: false },
      { kind: 'text', value: ' revised ' },
      {
        kind: 'proposal',
        rawId: 'prp_01a28252-df0b-7739-82ec-c6184bcd76ea',
        proposal: prop,
      },
      { kind: 'text', value: ' (see ' },
      { kind: 'unknown_proposal', rawId: 'prp_missing999' },
      { kind: 'text', value: ' and foo@bar.edu).' },
    ]);
  });
});
