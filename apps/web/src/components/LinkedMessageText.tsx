import React, { useMemo } from 'react';
import { GitPullRequest } from 'lucide-react';
import type { Proposal } from '@colatex/shared';
import { DISCUSSION_MENTION_RE, normalizeMentionToken } from '../features/discussionMentions';

export type MessageReferenceSegment =
  | { kind: 'text'; value: string }
  | { kind: 'proposal'; rawId: string; proposal: Proposal }
  | { kind: 'unknown_proposal'; rawId: string };

export type TextMentionSegment =
  | { kind: 'text'; value: string }
  | { kind: 'mention'; raw: string; handle: string; isSelf: boolean };

export type LinkedMessageSegment =
  | TextMentionSegment
  | { kind: 'proposal'; rawId: string; proposal: Proposal }
  | { kind: 'unknown_proposal'; rawId: string };

const PROPOSAL_REF_RE =
  /`(prp_[a-zA-Z0-9_-]{6,64})`|(?<![a-zA-Z0-9_-])(prp_[a-zA-Z0-9_-]{6,64})(?![a-zA-Z0-9_-])/g;

function resolveProposalRef(
  rawId: string,
  proposalsById: ReadonlyMap<string, Proposal>,
  proposalList: readonly Proposal[],
): Proposal | null {
  const exact = proposalsById.get(rawId);
  if (exact) return exact;
  if (rawId.length < 8) return null;

  let match: Proposal | null = null;
  for (const prop of proposalList) {
    if (prop.id.startsWith(rawId)) {
      if (match) return null; // ambiguous prefix
      match = prop;
    }
  }
  return match;
}

export function parseProposalReferenceSegments(
  text: string,
  proposals?: readonly Proposal[] | ReadonlyMap<string, Proposal>,
): MessageReferenceSegment[] {
  if (!text) return [];
  if (!text.includes('prp_')) {
    return [{ kind: 'text', value: text }];
  }

  let proposalsById: ReadonlyMap<string, Proposal>;
  let proposalList: readonly Proposal[];
  if (proposals instanceof Map) {
    proposalsById = proposals;
    proposalList = Array.from(proposals.values());
  } else if (Array.isArray(proposals)) {
    proposalList = proposals;
    proposalsById = new Map(proposals.map((p) => [p.id, p]));
  } else {
    proposalsById = new Map();
    proposalList = [];
  }

  const segments: MessageReferenceSegment[] = [];
  let cursor = 0;
  PROPOSAL_REF_RE.lastIndex = 0;

  let m: RegExpExecArray | null;
  while ((m = PROPOSAL_REF_RE.exec(text)) !== null) {
    const matchStart = m.index;
    const matchEnd = matchStart + m[0].length;
    const rawId = m[1] ?? m[2];
    if (!rawId) continue;

    if (matchStart > cursor) {
      segments.push({ kind: 'text', value: text.slice(cursor, matchStart) });
    }

    const resolved = resolveProposalRef(rawId, proposalsById, proposalList);
    if (resolved) {
      segments.push({ kind: 'proposal', rawId, proposal: resolved });
    } else {
      segments.push({ kind: 'unknown_proposal', rawId });
    }
    cursor = matchEnd;
  }

  if (cursor < text.length) {
    segments.push({ kind: 'text', value: text.slice(cursor) });
  }

  return segments;
}

export interface MentionHighlightOptions {
  highlightHandle?: string;
  /** Whether `@all` should render as a self-directed amber highlight (true for human authors, false for agent authors). Defaults to true. */
  highlightAllMention?: boolean;
}

export function splitMentionSegments(
  text: string,
  options?: MentionHighlightOptions,
): TextMentionSegment[] {
  if (!text) return [];
  if (!text.includes('@')) {
    return [{ kind: 'text', value: text }];
  }

  const normalizedTarget = options?.highlightHandle
    ? normalizeMentionToken(options.highlightHandle)
    : '';
  const highlightAll = options?.highlightAllMention ?? true;

  const segments: TextMentionSegment[] = [];
  let cursor = 0;
  DISCUSSION_MENTION_RE.lastIndex = 0;

  let m: RegExpExecArray | null;
  while ((m = DISCUSSION_MENTION_RE.exec(text)) !== null) {
    const rawHandle = m[1] ?? '';
    const trimmedHandle = rawHandle.replace(/\.+$/, '');
    if (!trimmedHandle) continue;

    const matchStart = m.index;
    const mentionEnd = matchStart + 1 + trimmedHandle.length;

    if (matchStart > cursor) {
      segments.push({ kind: 'text', value: text.slice(cursor, matchStart) });
    }

    const handleLower = trimmedHandle.toLowerCase();
    const isSelf =
      (normalizedTarget !== '' && handleLower === normalizedTarget) ||
      (highlightAll && handleLower === 'all');

    segments.push({
      kind: 'mention',
      raw: `@${trimmedHandle}`,
      handle: trimmedHandle,
      isSelf,
    });
    cursor = mentionEnd;
  }

  if (cursor < text.length) {
    segments.push({ kind: 'text', value: text.slice(cursor) });
  }

  return segments;
}

export function parseLinkedMessageSegments(
  text: string,
  proposals?: readonly Proposal[] | ReadonlyMap<string, Proposal>,
  options?: MentionHighlightOptions,
): LinkedMessageSegment[] {
  const refSegments = parseProposalReferenceSegments(text, proposals);
  if (refSegments.length === 0) return [];
  if (!text.includes('@')) return refSegments;

  const combined: LinkedMessageSegment[] = [];
  for (const seg of refSegments) {
    if (seg.kind !== 'text') {
      combined.push(seg);
      continue;
    }
    for (const part of splitMentionSegments(seg.value, options)) {
      combined.push(part);
    }
  }
  return combined;
}

function getProposalPillClasses(status: Proposal['status']): string {
  switch (status) {
    case 'open':
    case 'draft':
      return 'border-indigo-200 bg-indigo-50 text-indigo-800 hover:bg-indigo-100';
    case 'merged':
      return 'border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100';
    case 'rejected':
    case 'withdrawn':
    case 'superseded':
    default:
      return 'border-gray-200 bg-gray-100 text-gray-700 hover:bg-gray-200/80';
  }
}

export interface LinkedMessageTextProps {
  text: string;
  proposals?: readonly Proposal[] | ReadonlyMap<string, Proposal>;
  onOpenProposal?: (proposalId: string) => void;
  highlightHandle?: string;
  /** Whether `@all` receives the self-directed amber highlight (pass `author?.kind !== 'agent'`). Defaults to true. */
  highlightAllMention?: boolean;
}

export const LinkedMessageText: React.FC<LinkedMessageTextProps> = React.memo(
  ({ text, proposals, onOpenProposal, highlightHandle, highlightAllMention = true }) => {
    const segments = useMemo(
      () =>
        parseLinkedMessageSegments(text, proposals, {
          highlightHandle,
          highlightAllMention,
        }),
      [text, proposals, highlightHandle, highlightAllMention],
    );

    if (segments.length === 0) return null;
    if (segments.length === 1 && segments[0].kind === 'text') {
      return <>{segments[0].value}</>;
    }

    return (
      <>
        {segments.map((seg, idx) => {
          if (seg.kind === 'text') {
            return <React.Fragment key={idx}>{seg.value}</React.Fragment>;
          }
          if (seg.kind === 'mention') {
            return (
              <span
                key={idx}
                className={
                  seg.isSelf
                    ? 'bg-amber-100/90 text-amber-900 border border-amber-200/80 font-semibold px-1 py-0.25 rounded'
                    : 'bg-indigo-50 text-indigo-800 border border-indigo-200/70 font-medium px-1 py-0.25 rounded'
                }
              >
                {seg.raw}
              </span>
            );
          }
          if (seg.kind === 'unknown_proposal' || !onOpenProposal) {
            return (
              <code
                key={idx}
                className="font-mono text-[0.92em] px-1 py-0.25 rounded bg-gray-100 text-gray-700"
              >
                {seg.rawId}
              </code>
            );
          }

          const { proposal } = seg;
          const label = proposal.title?.trim() || proposal.id;
          return (
            <button
              key={idx}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onOpenProposal(proposal.id);
              }}
              className={`inline-flex items-center gap-1 align-baseline max-w-full px-1.5 py-0.5 mx-0.5 rounded-md border text-[11px] font-medium leading-tight transition-colors cursor-pointer ${getProposalPillClasses(proposal.status)}`}
              title={`${label} (${proposal.id} · ${proposal.status} · v${proposal.revision_number}) — Click to view proposal`}
            >
              <GitPullRequest className="w-3 h-3 shrink-0" />
              <span className="truncate max-w-[200px]">{label}</span>
              <span className="text-[9.5px] uppercase tracking-wide opacity-75 shrink-0">
                · {proposal.status}
              </span>
            </button>
          );
        })}
      </>
    );
  },
);

LinkedMessageText.displayName = 'LinkedMessageText';
