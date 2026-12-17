import type {
  DiscussionMessage,
  DiscussionThread,
  MarkDiscussionReadResponse,
  Principal,
} from '@colatex/shared';

/**
 * Strictly linear regex for extracting `@username` mentions while avoiding
 * email addresses (e.g. `alice@example.com`) and LaTeX internal macros (`\@foo`).
 */
export const DISCUSSION_MENTION_RE =
  /(?<![a-zA-Z0-9._%+\\-])@([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})(?![a-zA-Z0-9._-])/g;

export function normalizeMentionToken(raw: string): string {
  return raw.trim().replace(/^@+/, '').replace(/\.+$/, '').toLowerCase();
}

export function extractInlineMentions(bodyMd: string): string[] {
  if (!bodyMd || !bodyMd.includes('@')) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  DISCUSSION_MENTION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DISCUSSION_MENTION_RE.exec(bodyMd)) !== null) {
    const cleaned = normalizeMentionToken(m[1] ?? '');
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      results.push(cleaned);
    }
  }
  return results;
}

export function countTotalUnreadDiscussionMentions(
  discussions: readonly Pick<DiscussionThread, 'unread_mention_count'>[],
): number {
  let total = 0;
  for (const thread of discussions) {
    const count = thread.unread_mention_count ?? 0;
    if (count > 0) total += count;
  }
  return total;
}

export function isDiscussionMessageUnreadMention(
  msg: Pick<
    DiscussionMessage,
    'author_principal_id' | 'blind_round_hidden' | 'created_at' | 'mentions' | 'body_md'
  >,
  currentPrincipal: Pick<Principal, 'id' | 'handle'> | null | undefined,
  previousLastReadAt: string | null | undefined,
  authorKind?: Principal['kind'] | null,
): boolean {
  if (!currentPrincipal) return false;
  if (msg.blind_round_hidden) return false;
  if (msg.author_principal_id === currentPrincipal.id) return false;
  if (previousLastReadAt && msg.created_at <= previousLastReadAt) return false;

  const targetHandle = normalizeMentionToken(currentPrincipal.handle);
  const targetId = normalizeMentionToken(currentPrincipal.id);
  const allowAllBroadcast = authorKind !== 'agent';

  const matchesTarget = (rawToken: string): boolean => {
    const token = normalizeMentionToken(rawToken);
    if (!token) return false;
    if (targetHandle && token === targetHandle) return true;
    if (targetId && token === targetId) return true;
    if (allowAllBroadcast && token === 'all') return true;
    return false;
  };

  if (Array.isArray(msg.mentions)) {
    for (const token of msg.mentions) {
      if (matchesTarget(token)) return true;
    }
  }

  for (const token of extractInlineMentions(msg.body_md)) {
    if (matchesTarget(token)) return true;
  }

  return false;
}

function compareIsoDesc(a: string | null | undefined, b: string | null | undefined): number {
  const aVal = a ?? '';
  const bVal = b ?? '';
  if (aVal === bVal) return 0;
  return bVal.localeCompare(aVal);
}

export function sortDiscussionsWithUnreadMentionsFirst<
  T extends Pick<DiscussionThread, 'unread_mention_count' | 'last_mentioned_at' | 'updated_at'>,
>(threads: readonly T[]): T[] {
  return [...threads].sort((a, b) => {
    const aHasUnread = (a.unread_mention_count ?? 0) > 0;
    const bHasUnread = (b.unread_mention_count ?? 0) > 0;
    if (aHasUnread !== bHasUnread) return aHasUnread ? -1 : 1;
    if (aHasUnread && bHasUnread) {
      const mentionCmp = compareIsoDesc(a.last_mentioned_at, b.last_mentioned_at);
      if (mentionCmp !== 0) return mentionCmp;
    }
    return compareIsoDesc(a.updated_at, b.updated_at);
  });
}

export function formatUnreadMentionBadge(count: number): string {
  if (count <= 1) return '@you';
  return `@${count > 99 ? '99+' : count}`;
}

/**
 * Applies a `POST /discussions/:id/read` response monotonically to the cached
 * discussion list: never rewinds `last_read_at`, and only clears
 * `unread_mention_count` when no newer mention arrived after `res.last_read_at`.
 */
export function applyMarkDiscussionReadToThreads<
  T extends Pick<DiscussionThread, 'id' | 'unread_mention_count' | 'last_mentioned_at' | 'last_read_at'>,
>(threads: readonly T[] | undefined, res: MarkDiscussionReadResponse): T[] | undefined {
  if (!threads) return threads;
  return threads.map((t) => {
    if (t.id !== res.thread_id) return t;
    const nextLastReadAt =
      !t.last_read_at || res.last_read_at > t.last_read_at ? res.last_read_at : t.last_read_at;
    const caughtUp = !t.last_mentioned_at || t.last_mentioned_at <= nextLastReadAt;
    return {
      ...t,
      unread_mention_count: caughtUp ? 0 : (t.unread_mention_count ?? 0),
      last_read_at: nextLastReadAt,
    };
  });
}
