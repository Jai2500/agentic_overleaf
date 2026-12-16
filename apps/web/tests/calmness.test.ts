import { describe, expect, it } from 'vitest';
import { ACTIVE_TYPING_SHIELD_MS, BREAKPOINT_IDLE_MS } from '@colatex/shared';
import {
  eventTypeToDigestKind,
  getCalmnessCapabilities,
  isIdleBreakpoint,
  isTypingShieldActive,
  nextCalmnessMode,
  remainingShieldMs,
  shouldDeferEventToDigest,
  summarizeDigestItems,
  type DigestItem,
} from '../src/stores/calmness';

describe('Calmness Modes & 15-second Active Typing Shield', () => {
  it('enforces Focus Mode stripping all proposal, comment, rail, and agent UI', () => {
    const focus = getCalmnessCapabilities('focus');
    expect(focus.showProposalGutter).toBe(false);
    expect(focus.showCommentMarks).toBe(false);
    expect(focus.showActivityRail).toBe(false);
    expect(focus.showAgentPresence).toBe(false);
    expect(focus.allowLiveToasts).toBe(false);
  });

  it('configures Co-Writing (default) with quiet monochrome gutters and batched digests', () => {
    const cowriting = getCalmnessCapabilities('co_writing');
    expect(cowriting.showProposalGutter).toBe(true);
    expect(cowriting.quietGutterStyle).toBe(true);
    expect(cowriting.showCommentMarks).toBe(true);
    expect(cowriting.autoOpenDrawer).toBe(false);
    expect(cowriting.allowLiveToasts).toBe(false);
  });

  it('configures Review & Orchestration as a dedicated workbench with live updates', () => {
    const orch = getCalmnessCapabilities('review_orchestration');
    expect(orch.showProposalGutter).toBe(true);
    expect(orch.quietGutterStyle).toBe(false);
    expect(orch.showActivityRail).toBe(false);
    expect(orch.autoOpenDrawer).toBe(false);
    expect(orch.allowLiveToasts).toBe(true);
  });

  it('cycles calmness modes cleanly', () => {
    expect(nextCalmnessMode('focus')).toBe('co_writing');
    expect(nextCalmnessMode('co_writing')).toBe('review_orchestration');
    expect(nextCalmnessMode('review_orchestration')).toBe('focus');
  });

  it('enforces exact 15-second Active Typing Shield window', () => {
    const t0 = 1_700_000_000_000;
    expect(isTypingShieldActive(null, t0)).toBe(false);
    expect(isTypingShieldActive(t0, t0)).toBe(true);
    expect(isTypingShieldActive(t0, t0 + ACTIVE_TYPING_SHIELD_MS - 1)).toBe(true);
    expect(isTypingShieldActive(t0, t0 + ACTIVE_TYPING_SHIELD_MS)).toBe(false);

    expect(remainingShieldMs(t0, t0 + 5_000)).toBe(10_000);
    expect(remainingShieldMs(t0, t0 + 20_000)).toBe(0);
  });

  it('defers notifications during Active Typing Shield even in Review & Orchestration mode', () => {
    const now = 1_700_000_010_000;
    const recentKeystroke = now - 4_000;
    const oldKeystroke = now - 25_000;

    // Within 15s shield: EVERY mode defers
    expect(shouldDeferEventToDigest('focus', recentKeystroke, now)).toBe(true);
    expect(shouldDeferEventToDigest('co_writing', recentKeystroke, now)).toBe(true);
    expect(shouldDeferEventToDigest('review_orchestration', recentKeystroke, now)).toBe(true);

    // After 15s shield expires: Focus & Co-Writing still batch; Orchestration surfaces live
    expect(shouldDeferEventToDigest('focus', oldKeystroke, now)).toBe(true);
    expect(shouldDeferEventToDigest('co_writing', oldKeystroke, now)).toBe(true);
    expect(shouldDeferEventToDigest('review_orchestration', oldKeystroke, now)).toBe(false);
  });

  it('detects natural idle breakpoints after 90s', () => {
    const t0 = 1_700_000_000_000;
    expect(isIdleBreakpoint(null, t0)).toBe(false);
    expect(isIdleBreakpoint(t0, t0 + BREAKPOINT_IDLE_MS - 1000)).toBe(false);
    expect(isIdleBreakpoint(t0, t0 + BREAKPOINT_IDLE_MS)).toBe(true);
  });

  it('maps project events and summarizes queued Breakpoint Digest items cleanly', () => {
    expect(eventTypeToDigestKind('proposal.created')?.targetTab).toBe('proposals');
    expect(eventTypeToDigestKind('proposal.conflicts_updated')?.kind).toBe('clash');
    expect(eventTypeToDigestKind('comment.created')?.targetTab).toBe('comments');
    expect(eventTypeToDigestKind('discussion.synthesis_pinned')?.targetTab).toBe('discussions');
    expect(eventTypeToDigestKind('file.created')).toBeNull();

    const items: DigestItem[] = [
      {
        id: '1',
        kind: 'proposal',
        title: 'Refine Eq. 1',
        detail: 'Clarity Agent',
        targetTab: 'proposals',
        createdAt: new Date().toISOString(),
      },
      {
        id: '2',
        kind: 'proposal',
        title: 'Add citations',
        detail: 'Citation Bot',
        targetTab: 'proposals',
        createdAt: new Date().toISOString(),
      },
      {
        id: '3',
        kind: 'clash',
        title: 'Clash on method.tex',
        detail: '2 overlapping proposals',
        targetTab: 'proposals',
        createdAt: new Date().toISOString(),
      },
      {
        id: '4',
        kind: 'comment',
        title: 'Check constant alpha',
        detail: 'Bob',
        targetTab: 'comments',
        createdAt: new Date().toISOString(),
      },
    ];

    const summary = summarizeDigestItems(items);
    expect(summary.total).toBe(4);
    expect(summary.proposals).toBe(2);
    expect(summary.clashes).toBe(1);
    expect(summary.comments).toBe(1);
    expect(summary.headline).toBe('2 proposals · 1 clash · 1 comment waiting');
  });
});
