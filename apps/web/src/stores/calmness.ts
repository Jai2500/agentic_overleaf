import {
  ACTIVE_TYPING_SHIELD_MS,
  BREAKPOINT_IDLE_MS,
  type CalmnessMode,
  type ProjectEventType,
} from '@colatex/shared';

export interface CalmnessCapabilities {
  mode: CalmnessMode;
  label: string;
  shortLabel: string;
  description: string;
  workspaceLayout: 'manuscript' | 'workbench';
  liveStreamBehavior: 'defer_to_digest' | 'update_queue_badge';
  showProposalGutter: boolean;
  showCommentMarks: boolean;
  showActivityRail: boolean;
  showAgentPresence: boolean;
  autoOpenDrawer: boolean;
  allowLiveToasts: boolean;
  quietGutterStyle: boolean;
}

export interface DigestItem {
  id: string;
  eventSeq?: number;
  kind: 'proposal' | 'comment' | 'discussion' | 'compile' | 'clash' | 'agent';
  title: string;
  detail: string;
  targetTab: 'proposals' | 'comments' | 'discussions' | 'history' | 'agents';
  targetId?: string;
  sectionHint?: string;
  createdAt: string;
}

export interface DigestSummary {
  total: number;
  proposals: number;
  clashes: number;
  comments: number;
  discussions: number;
  compile: number;
  headline: string;
}

export const CALMNESS_MODES: Record<CalmnessMode, CalmnessCapabilities> = {
  focus: {
    mode: 'focus',
    label: 'Focus Mode',
    shortLabel: 'Focus',
    description: 'Pure manuscript & PDF. Hides proposal pills, comment underlines, and agent UI.',
    workspaceLayout: 'manuscript',
    liveStreamBehavior: 'defer_to_digest',
    showProposalGutter: false,
    showCommentMarks: false,
    showActivityRail: false,
    showAgentPresence: false,
    autoOpenDrawer: false,
    allowLiveToasts: false,
    quietGutterStyle: true,
  },
  co_writing: {
    mode: 'co_writing',
    label: 'Co-Writing',
    shortLabel: 'Co-Writing',
    description: 'Calm monochrome gutter pills with 15s Active Typing Shield and breakpoint digests.',
    workspaceLayout: 'manuscript',
    liveStreamBehavior: 'defer_to_digest',
    showProposalGutter: true,
    showCommentMarks: true,
    showActivityRail: true,
    showAgentPresence: true,
    autoOpenDrawer: false,
    allowLiveToasts: false,
    quietGutterStyle: true,
  },
  review_orchestration: {
    mode: 'review_orchestration',
    label: 'Review & Orchestration',
    shortLabel: 'Orchestration',
    description: 'Editorial Control Room: triage queue, section outline filter, wide diffs, clash deck, and coupled discussions.',
    workspaceLayout: 'workbench',
    liveStreamBehavior: 'update_queue_badge',
    showProposalGutter: true,
    showCommentMarks: true,
    showActivityRail: false,
    showAgentPresence: true,
    autoOpenDrawer: false,
    allowLiveToasts: true,
    quietGutterStyle: false,
  },
};

export const CALMNESS_MODE_ORDER: readonly CalmnessMode[] = [
  'focus',
  'co_writing',
  'review_orchestration',
];

export function nextCalmnessMode(current: CalmnessMode): CalmnessMode {
  const idx = CALMNESS_MODE_ORDER.indexOf(current);
  return CALMNESS_MODE_ORDER[(idx + 1) % CALMNESS_MODE_ORDER.length];
}

export function getCalmnessCapabilities(mode: CalmnessMode): CalmnessCapabilities {
  return CALMNESS_MODES[mode];
}

/**
 * Returns true if the 15-second Active Typing Shield is engaged.
 * Within 15s of any human keystroke, zero toasts, popovers, or layout shifts may fire.
 */
export function isTypingShieldActive(
  lastKeystrokeAt: number | null,
  now: number = Date.now(),
  shieldDurationMs: number = ACTIVE_TYPING_SHIELD_MS,
): boolean {
  if (lastKeystrokeAt === null || lastKeystrokeAt <= 0) return false;
  const elapsed = now - lastKeystrokeAt;
  return elapsed >= 0 && elapsed < shieldDurationMs;
}

/**
 * Returns milliseconds remaining in the Active Typing Shield (0 when inactive).
 */
export function remainingShieldMs(
  lastKeystrokeAt: number | null,
  now: number = Date.now(),
  shieldDurationMs: number = ACTIVE_TYPING_SHIELD_MS,
): number {
  if (lastKeystrokeAt === null || lastKeystrokeAt <= 0) return 0;
  const remaining = shieldDurationMs - (now - lastKeystrokeAt);
  return remaining > 0 ? remaining : 0;
}

/**
 * Returns true when the user has reached a natural idle breakpoint (>90s since last keystroke).
 */
export function isIdleBreakpoint(
  lastKeystrokeAt: number | null,
  now: number = Date.now(),
  idleThresholdMs: number = BREAKPOINT_IDLE_MS,
): boolean {
  if (lastKeystrokeAt === null) return false;
  return now - lastKeystrokeAt >= idleThresholdMs;
}

/**
 * Determines whether an incoming collaboration notification should be queued
 * into the Breakpoint-Batched Digest instead of surfacing immediately.
 */
export function shouldDeferEventToDigest(
  mode: CalmnessMode,
  lastKeystrokeAt: number | null,
  now: number = Date.now(),
): boolean {
  // Hard invariant: 15-second Active Typing Shield applies in EVERY mode
  if (isTypingShieldActive(lastKeystrokeAt, now)) {
    return true;
  }
  // Focus mode silently queues all collaboration events
  if (mode === 'focus') {
    return true;
  }
  // Co-Writing batches non-critical updates until natural breakpoints
  if (mode === 'co_writing') {
    return true;
  }
  // Review & Orchestration surfaces live when the user is not actively typing
  return false;
}

export function eventTypeToDigestKind(eventType: ProjectEventType): {
  kind: DigestItem['kind'];
  targetTab: DigestItem['targetTab'];
  label: string;
} | null {
  switch (eventType) {
    case 'proposal.created':
    case 'proposal.updated':
    case 'proposal.visibility_changed':
    case 'proposal.merged':
      return { kind: 'proposal', targetTab: 'proposals', label: 'Proposal update' };
    case 'proposal.conflicts_updated':
      return { kind: 'clash', targetTab: 'proposals', label: 'Merge clash detected' };
    case 'comment.created':
    case 'comment.promoted':
      return { kind: 'comment', targetTab: 'comments', label: 'Inline comment' };
    case 'discussion.created':
    case 'discussion.message_posted':
    case 'discussion.synthesis_pinned':
    case 'discussion.impasse_detected':
    case 'discussion.stage_changed':
      return { kind: 'discussion', targetTab: 'discussions', label: 'Discussion update' };
    case 'compile.diagnostics_actionable':
      return { kind: 'compile', targetTab: 'proposals', label: 'Compile diagnostic' };
    case 'agent.registered':
    case 'agent.status_changed':
    case 'synthesis.requested':
      return { kind: 'agent', targetTab: 'agents', label: 'Agent update' };
    default:
      return null;
  }
}

export function summarizeDigestItems(items: readonly DigestItem[]): DigestSummary {
  let proposals = 0;
  let clashes = 0;
  let comments = 0;
  let discussions = 0;
  let compile = 0;

  for (const item of items) {
    if (item.kind === 'proposal') proposals += 1;
    else if (item.kind === 'clash') clashes += 1;
    else if (item.kind === 'comment') comments += 1;
    else if (item.kind === 'discussion') discussions += 1;
    else if (item.kind === 'compile') compile += 1;
  }

  const parts: string[] = [];
  if (proposals > 0) parts.push(`${proposals} proposal${proposals === 1 ? '' : 's'}`);
  if (clashes > 0) parts.push(`${clashes} clash${clashes === 1 ? '' : 'es'}`);
  if (comments > 0) parts.push(`${comments} comment${comments === 1 ? '' : 's'}`);
  if (discussions > 0) parts.push(`${discussions} discussion${discussions === 1 ? '' : 's'}`);
  if (compile > 0) parts.push(`${compile} diagnostic${compile === 1 ? '' : 's'}`);

  const headline =
    parts.length > 0
      ? `${parts.join(' · ')} waiting`
      : items.length > 0
        ? `${items.length} update${items.length === 1 ? '' : 's'} waiting`
        : 'All caught up';

  return {
    total: items.length,
    proposals,
    clashes,
    comments,
    discussions,
    compile,
    headline,
  };
}
