import { describe, expect, it } from 'vitest';
import type { Principal } from '@colatex/shared';
import {
  applyMentionSelection,
  filterMentionCandidates,
  findActiveMentionQuery,
} from '../src/components/MentionTextarea';

function makePrincipal(overrides: Partial<Principal>): Principal {
  return {
    id: 'usr_1',
    kind: 'human',
    handle: 'alice',
    display_name: 'Alice Chen',
    avatar_color: '#4F46E5',
    owner_user_id: null,
    role_tag: null,
    capability: null,
    status: 'active',
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

describe('@-Mention Autocomplete Pure Helpers', () => {
  it('findActiveMentionQuery detects active @query at start, after whitespace, or punctuation, and ignores emails', () => {
    expect(findActiveMentionQuery('@', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(findActiveMentionQuery('@clau', 5)).toEqual({ start: 0, end: 5, query: 'clau' });
    expect(findActiveMentionQuery('Hey @methods-rev please check', 16)).toEqual({
      start: 4,
      end: 16,
      query: 'methods-rev',
    });
    expect(findActiveMentionQuery('(@alice_1)', 9)).toEqual({
      start: 1,
      end: 9,
      query: 'alice_1',
    });

    // Email address should NOT trigger mention picker
    expect(findActiveMentionQuery('contact alice@stanford.edu', 22)).toBeNull();
    // Space after mention closes the query
    expect(findActiveMentionQuery('Hi @alice ', 10)).toBeNull();
  });

  it('filterMentionCandidates matches handle, display_name, and role_tag case-insensitively and puts revoked agents last', () => {
    const principals: Principal[] = [
      makePrincipal({
        id: 'agt_old',
        kind: 'agent',
        handle: 'claude-old',
        display_name: 'Claude Legacy',
        role_tag: 'reviewer',
        capability: 'proposer',
        status: 'revoked',
      }),
      makePrincipal({
        id: 'usr_alice',
        kind: 'human',
        handle: 'alice',
        display_name: 'Alice Chen',
      }),
      makePrincipal({
        id: 'agt_claude',
        kind: 'agent',
        handle: 'claude-co-author',
        display_name: 'Claude Opus',
        role_tag: 'methods-reviewer',
        capability: 'proposer',
        status: 'active',
      }),
      makePrincipal({
        id: 'usr_bob',
        kind: 'human',
        handle: 'bob',
        display_name: 'Bob Patel',
      }),
    ];

    // Empty query returns all with active principals first and revoked agent at bottom
    const all = filterMentionCandidates(principals, '');
    expect(all.map((p) => p.id)).toEqual(['usr_alice', 'usr_bob', 'agt_claude', 'agt_old']);

    // Case-insensitive match on handle/display_name puts active Claude ahead of revoked Claude
    const claudeMatches = filterMentionCandidates(principals, 'CLAU');
    expect(claudeMatches.map((p) => p.id)).toEqual(['agt_claude', 'agt_old']);

    // Matches on role_tag
    const roleMatches = filterMentionCandidates(principals, 'methods');
    expect(roleMatches.map((p) => p.id)).toEqual(['agt_claude']);
  });

  it('applyMentionSelection inserts @handle with trailing space and returns exact caret offset', () => {
    const text = 'Please check @clau on Section 3.';
    const match = findActiveMentionQuery(text, 18)!;
    expect(match).toEqual({ start: 13, end: 18, query: 'clau' });

    const { nextValue, nextCaret } = applyMentionSelection(text, match, 'claude-co-author');
    expect(nextValue).toBe('Please check @claude-co-author  on Section 3.');
    expect(nextCaret).toBe(13 + '@claude-co-author '.length);
    expect(nextValue.slice(match.start, nextCaret)).toBe('@claude-co-author ');
  });
});
