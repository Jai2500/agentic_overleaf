import type { CommentThread, DiscussionThread, DocumentFile, Proposal } from '@colatex/shared';

export function resolveLinkedDiscussionsForComment(
  thread: Pick<CommentThread, 'thread_id' | 'promoted_to_discussion_id'>,
  discussions: readonly DiscussionThread[],
): DiscussionThread[] {
  const result: DiscussionThread[] = [];
  const seen = new Set<string>();
  const byId = new Map(discussions.map((d) => [d.id, d]));

  if (thread.promoted_to_discussion_id) {
    const direct = byId.get(thread.promoted_to_discussion_id);
    if (direct && !seen.has(direct.id)) {
      seen.add(direct.id);
      result.push(direct);
    }
  }

  for (const d of discussions) {
    if (d.promoted_from_comment_thread_id === thread.thread_id && !seen.has(d.id)) {
      seen.add(d.id);
      result.push(d);
    }
  }

  return result;
}

export function resolveLinkedProposalsForComment(
  thread: Pick<CommentThread, 'thread_id' | 'proposal_id' | 'linked_proposal_id'>,
  proposals: readonly Proposal[],
): Proposal[] {
  const result: Proposal[] = [];
  const seen = new Set<string>();
  const byId = new Map(proposals.map((p) => [p.id, p]));

  for (const pid of [thread.linked_proposal_id, thread.proposal_id]) {
    if (!pid || seen.has(pid)) continue;
    const found = byId.get(pid);
    if (found) {
      seen.add(found.id);
      result.push(found);
    }
  }

  for (const p of proposals) {
    if (p.linked_comment_id === thread.thread_id && !seen.has(p.id)) {
      seen.add(p.id);
      result.push(p);
    }
  }

  return result;
}

export function resolveLinkedCommentsForDiscussion(
  thread: Pick<DiscussionThread, 'id' | 'promoted_from_comment_thread_id'>,
  comments: readonly CommentThread[],
): CommentThread[] {
  const result: CommentThread[] = [];
  const seen = new Set<string>();
  const byId = new Map(comments.map((c) => [c.thread_id, c]));

  if (thread.promoted_from_comment_thread_id) {
    const direct = byId.get(thread.promoted_from_comment_thread_id);
    if (direct && !seen.has(direct.thread_id)) {
      seen.add(direct.thread_id);
      result.push(direct);
    }
  }

  for (const c of comments) {
    if (c.promoted_to_discussion_id === thread.id && !seen.has(c.thread_id)) {
      seen.add(c.thread_id);
      result.push(c);
    }
  }

  return result;
}

export function resolveLinkedCommentsForProposal(
  proposal: Pick<Proposal, 'id' | 'linked_comment_id'>,
  comments: readonly CommentThread[],
): CommentThread[] {
  const result: CommentThread[] = [];
  const seen = new Set<string>();
  const byId = new Map(comments.map((c) => [c.thread_id, c]));

  if (proposal.linked_comment_id) {
    const direct = byId.get(proposal.linked_comment_id);
    if (direct && !seen.has(direct.thread_id)) {
      seen.add(direct.thread_id);
      result.push(direct);
    }
  }

  for (const c of comments) {
    if (
      (c.linked_proposal_id === proposal.id || c.proposal_id === proposal.id) &&
      !seen.has(c.thread_id)
    ) {
      seen.add(c.thread_id);
      result.push(c);
    }
  }

  return result;
}

export function resolveCommentLocation(
  comment: Pick<CommentThread, 'file_id' | 'file_path' | 'fallback_start_line'>,
  filesById?: ReadonlyMap<string, Pick<DocumentFile, 'id' | 'path'>>,
): { filePath: string; line: number; label: string } {
  const filePath = comment.file_path ?? filesById?.get(comment.file_id)?.path ?? 'main.tex';
  const line = comment.fallback_start_line ?? 1;
  const shortName = filePath.split('/').pop() || filePath;
  return {
    filePath,
    line,
    label: `${shortName}:L${line}`,
  };
}
