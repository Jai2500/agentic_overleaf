import React, { useMemo } from 'react';
import { GitPullRequest, MessageSquare, MessagesSquare } from 'lucide-react';
import type { CommentThread, DiscussionThread, Proposal } from '@colatex/shared';
import {
  MAX_INLINE_DEPTH,
  MAX_INLINE_LINE_LEN,
  MAX_MD_BLOCKS,
  MAX_MD_LINES,
  MAX_MD_TOTAL_CHARS,
  parseInlineMarkdown,
  parseLinkedMessageSegments,
  parseMarkdownBlocks,
  parseProposalReferenceSegments,
  sanitizeMarkdownLinkUrl,
  splitMentionSegments,
  type InlineMarkdownNode,
  type LinkedMessageSegment,
  type MarkdownBlock,
  type MarkdownListItem,
  type MentionHighlightOptions,
  type MessageReferenceSegment,
  type TextMentionSegment,
} from './linkedMarkdownParser';

export {
  MAX_INLINE_DEPTH,
  MAX_INLINE_LINE_LEN,
  MAX_MD_BLOCKS,
  MAX_MD_LINES,
  MAX_MD_TOTAL_CHARS,
  parseInlineMarkdown,
  parseLinkedMessageSegments,
  parseMarkdownBlocks,
  parseProposalReferenceSegments,
  sanitizeMarkdownLinkUrl,
  splitMentionSegments,
  type InlineMarkdownNode,
  type LinkedMessageSegment,
  type MarkdownBlock,
  type MarkdownListItem,
  type MentionHighlightOptions,
  type MessageReferenceSegment,
  type TextMentionSegment,
};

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

interface InlineRenderContext {
  onOpenProposal?: (proposalId: string) => void;
  onOpenDiscussion?: (discussionId: string) => void;
  onOpenComment?: (threadId: string, filePath?: string, line?: number) => void;
  insideLink?: boolean;
}

function renderInlineNodes(
  nodes: readonly InlineMarkdownNode[],
  ctx: InlineRenderContext,
): React.ReactNode {
  return nodes.map((node, idx) => {
    switch (node.kind) {
      case 'text':
        return <React.Fragment key={idx}>{node.value}</React.Fragment>;
      case 'code':
        return (
          <code
            key={idx}
            className="font-mono text-[0.9em] px-1 py-0.25 rounded bg-gray-100 text-gray-800 border border-gray-200/70 whitespace-pre-wrap break-words"
          >
            {node.value}
          </code>
        );
      case 'bold':
        return (
          <strong key={idx} className="font-semibold text-gray-900">
            {renderInlineNodes(node.children, ctx)}
          </strong>
        );
      case 'italic':
        return (
          <em key={idx} className="italic">
            {renderInlineNodes(node.children, ctx)}
          </em>
        );
      case 'strike':
        return (
          <del key={idx} className="line-through opacity-75">
            {renderInlineNodes(node.children, ctx)}
          </del>
        );
      case 'link': {
        if (ctx.insideLink) {
          return (
            <React.Fragment key={idx}>
              {renderInlineNodes(node.label, ctx)}
            </React.Fragment>
          );
        }
        return (
          <a
            key={idx}
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="text-indigo-700 underline underline-offset-2 hover:opacity-80 break-all"
          >
            {renderInlineNodes(node.label, { ...ctx, insideLink: true })}
          </a>
        );
      }
      case 'mention':
        return (
          <span
            key={idx}
            className={
              node.isSelf
                ? 'bg-amber-100/90 text-amber-900 border border-amber-200/80 font-semibold px-1 py-0.25 rounded'
                : 'bg-indigo-50 text-indigo-800 border border-indigo-200/70 font-medium px-1 py-0.25 rounded'
            }
          >
            {node.raw}
          </span>
        );
      case 'unknown_proposal':
      case 'unknown_discussion':
      case 'unknown_comment':
        return (
          <code
            key={idx}
            className="font-mono text-[0.92em] px-1 py-0.25 rounded bg-gray-100 text-gray-700"
          >
            {node.rawId}
          </code>
        );
      case 'discussion': {
        if (!ctx.onOpenDiscussion || ctx.insideLink) {
          return (
            <code
              key={idx}
              className="font-mono text-[0.92em] px-1 py-0.25 rounded bg-gray-100 text-gray-700"
            >
              {node.rawId}
            </code>
          );
        }
        const { discussion } = node;
        const label = discussion.title?.trim() || discussion.id;
        return (
          <button
            key={idx}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              ctx.onOpenDiscussion?.(discussion.id);
            }}
            className="inline-flex items-center gap-1 align-baseline max-w-full px-1.5 py-0.5 mx-0.5 rounded-md border border-indigo-200 bg-indigo-50 text-indigo-800 hover:bg-indigo-100 text-[11px] font-medium leading-tight transition-colors cursor-pointer"
            title={`${label} (${discussion.id}) — Click to open discussion`}
          >
            <MessagesSquare className="w-3 h-3 shrink-0" />
            <span className="truncate max-w-[200px]">{label}</span>
          </button>
        );
      }
      case 'comment': {
        if (!ctx.onOpenComment || ctx.insideLink) {
          return (
            <code
              key={idx}
              className="font-mono text-[0.92em] px-1 py-0.25 rounded bg-gray-100 text-gray-700"
            >
              {node.rawId}
            </code>
          );
        }
        const { comment } = node;
        const shortFile = comment.file_path ? comment.file_path.split('/').pop() || comment.file_path : null;
        const label = shortFile
          ? `${shortFile}${comment.fallback_start_line ? `:L${comment.fallback_start_line}` : ''}`
          : comment.quote_selector.exact?.trim().slice(0, 32) || comment.thread_id;
        return (
          <button
            key={idx}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              ctx.onOpenComment?.(
                comment.thread_id,
                comment.file_path,
                comment.fallback_start_line,
              );
            }}
            className="inline-flex items-center gap-1 align-baseline max-w-full px-1.5 py-0.5 mx-0.5 rounded-md border border-amber-200 bg-amber-50 text-amber-900 hover:bg-amber-100 text-[11px] font-medium leading-tight transition-colors cursor-pointer"
            title={`Comment ${comment.thread_id}${comment.file_path ? ` · ${comment.file_path}` : ''} — Click to jump to comment`}
          >
            <MessageSquare className="w-3 h-3 shrink-0" />
            <span className="truncate max-w-[180px]">{label}</span>
          </button>
        );
      }
      case 'proposal': {
        if (!ctx.onOpenProposal || ctx.insideLink) {
          return (
            <code
              key={idx}
              className="font-mono text-[0.92em] px-1 py-0.25 rounded bg-gray-100 text-gray-700"
            >
              {node.rawId}
            </code>
          );
        }
        const { proposal } = node;
        const label = proposal.title?.trim() || proposal.id;
        return (
          <button
            key={idx}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              ctx.onOpenProposal?.(proposal.id);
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
      }
    }
  });
}

export interface LinkedMessageTextProps {
  text: string;
  proposals?: readonly Proposal[] | ReadonlyMap<string, Proposal>;
  discussions?: readonly DiscussionThread[] | ReadonlyMap<string, DiscussionThread>;
  comments?: readonly CommentThread[] | ReadonlyMap<string, CommentThread>;
  onOpenProposal?: (proposalId: string) => void;
  onOpenDiscussion?: (discussionId: string) => void;
  onOpenComment?: (threadId: string, filePath?: string, line?: number) => void;
  highlightHandle?: string;
  /** Whether `@all` receives the self-directed amber highlight (pass `author?.kind !== 'agent'`). Defaults to true. */
  highlightAllMention?: boolean;
  /** Enables inline Markdown (`**bold**`, `*italic*`, `~~strike~~`, `` `code` ``, safe `[label](url)`) alongside `prp_...`, `dsc_...`, `thr_...`, and `@username` pills. */
  enableInlineMarkdown?: boolean;
}

export const LinkedMessageText: React.FC<LinkedMessageTextProps> = React.memo(
  ({
    text,
    proposals,
    discussions,
    comments,
    onOpenProposal,
    onOpenDiscussion,
    onOpenComment,
    highlightHandle,
    highlightAllMention = true,
    enableInlineMarkdown = false,
  }) => {
    const nodes = useMemo<InlineMarkdownNode[]>(() => {
      const options: MentionHighlightOptions = {
        highlightHandle,
        highlightAllMention,
        discussions,
        comments,
      };
      if (enableInlineMarkdown) {
        return parseInlineMarkdown(text, proposals, options);
      }
      return parseLinkedMessageSegments(text, proposals, options);
    }, [
      text,
      proposals,
      discussions,
      comments,
      highlightHandle,
      highlightAllMention,
      enableInlineMarkdown,
    ]);

    if (nodes.length === 0) return null;
    if (nodes.length === 1 && nodes[0].kind === 'text') {
      return <>{nodes[0].value}</>;
    }

    return (
      <>
        {renderInlineNodes(nodes, {
          onOpenProposal,
          onOpenDiscussion,
          onOpenComment,
        })}
      </>
    );
  },
);

LinkedMessageText.displayName = 'LinkedMessageText';

export interface LinkedMarkdownMessageProps {
  text: string;
  proposals?: readonly Proposal[] | ReadonlyMap<string, Proposal>;
  discussions?: readonly DiscussionThread[] | ReadonlyMap<string, DiscussionThread>;
  comments?: readonly CommentThread[] | ReadonlyMap<string, CommentThread>;
  onOpenProposal?: (proposalId: string) => void;
  onOpenDiscussion?: (discussionId: string) => void;
  onOpenComment?: (threadId: string, filePath?: string, line?: number) => void;
  highlightHandle?: string;
  /** Whether `@all` receives the self-directed amber highlight (pass `author?.kind !== 'agent'`). Defaults to true. */
  highlightAllMention?: boolean;
  className?: string;
}

function getHeadingClasses(level: 1 | 2 | 3 | 4 | 5 | 6): string {
  switch (level) {
    case 1:
      return 'text-[13.5px] font-semibold text-gray-900 leading-snug pt-0.5';
    case 2:
      return 'text-[13px] font-semibold text-gray-900 leading-snug pt-0.5';
    default:
      return 'text-xs font-semibold text-gray-900 leading-snug';
  }
}

export const LinkedMarkdownMessage: React.FC<LinkedMarkdownMessageProps> = React.memo(
  ({
    text,
    proposals,
    discussions,
    comments,
    onOpenProposal,
    onOpenDiscussion,
    onOpenComment,
    highlightHandle,
    highlightAllMention = true,
    className = '',
  }) => {
    const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);
    const proposalLookupMap = useMemo<ReadonlyMap<string, Proposal> | undefined>(() => {
      if (!proposals) return undefined;
      if (Array.isArray(proposals)) {
        return new Map(proposals.map((p) => [p.id, p]));
      }
      return proposals as ReadonlyMap<string, Proposal>;
    }, [proposals]);
    const discussionLookupMap = useMemo<ReadonlyMap<string, DiscussionThread> | undefined>(() => {
      if (!discussions) return undefined;
      if (Array.isArray(discussions)) {
        return new Map(discussions.map((d) => [d.id, d]));
      }
      return discussions as ReadonlyMap<string, DiscussionThread>;
    }, [discussions]);
    const commentLookupMap = useMemo<ReadonlyMap<string, CommentThread> | undefined>(() => {
      if (!comments) return undefined;
      if (Array.isArray(comments)) {
        return new Map(comments.map((c) => [c.thread_id, c]));
      }
      return comments as ReadonlyMap<string, CommentThread>;
    }, [comments]);
    const mentionOptions = useMemo<MentionHighlightOptions>(
      () => ({
        highlightHandle,
        highlightAllMention,
        discussions: discussionLookupMap,
        comments: commentLookupMap,
      }),
      [highlightHandle, highlightAllMention, discussionLookupMap, commentLookupMap],
    );
    const renderCtx = useMemo<InlineRenderContext>(
      () => ({ onOpenProposal, onOpenDiscussion, onOpenComment }),
      [onOpenProposal, onOpenDiscussion, onOpenComment],
    );

    if (blocks.length === 0) return null;

    const renderInline = (line: string): React.ReactNode => {
      const nodes = parseInlineMarkdown(line, proposalLookupMap, mentionOptions);
      if (nodes.length === 0) return null;
      if (nodes.length === 1 && nodes[0].kind === 'text') {
        return nodes[0].value;
      }
      return renderInlineNodes(nodes, renderCtx);
    };

    const renderLinesWithBreaks = (lines: readonly string[]): React.ReactNode =>
      lines.map((line, lineIdx) => (
        <React.Fragment key={lineIdx}>
          {lineIdx > 0 && <br />}
          {renderInline(line)}
        </React.Fragment>
      ));

    return (
      <div className={`space-y-1.5 break-words leading-relaxed ${className}`.trim()}>
        {blocks.map((block, idx) => {
          switch (block.kind) {
            case 'plain_fallback':
              return (
                <div key={idx} className="whitespace-pre-wrap break-words">
                  {block.text}
                </div>
              );
            case 'code_block':
              return (
                <div
                  key={idx}
                  className="rounded-md border border-gray-200 bg-gray-50 overflow-hidden"
                >
                  {block.lang && (
                    <div className="px-2 py-0.5 border-b border-gray-200 text-[9.5px] font-mono uppercase tracking-wide text-gray-500">
                      {block.lang}
                    </div>
                  )}
                  <pre className="p-2 max-h-64 overflow-y-auto overflow-x-hidden text-[11px] font-mono leading-relaxed text-gray-800 whitespace-pre-wrap break-words">
                    <code>{block.code}</code>
                  </pre>
                </div>
              );
            case 'heading': {
              const cls = getHeadingClasses(block.level);
              const content = renderInline(block.text);
              if (block.level === 1) return <h1 key={idx} className={cls}>{content}</h1>;
              if (block.level === 2) return <h2 key={idx} className={cls}>{content}</h2>;
              if (block.level === 3) return <h3 key={idx} className={cls}>{content}</h3>;
              if (block.level === 4) return <h4 key={idx} className={cls}>{content}</h4>;
              if (block.level === 5) return <h5 key={idx} className={cls}>{content}</h5>;
              return <h6 key={idx} className={cls}>{content}</h6>;
            }
            case 'hr':
              return <hr key={idx} className="border-0 border-t border-gray-200 my-1.5" />;
            case 'blockquote':
              return (
                <blockquote
                  key={idx}
                  className="border-l-2 border-gray-300 bg-gray-50/60 pl-2.5 pr-2 py-1 rounded-r text-gray-700 whitespace-pre-wrap break-words"
                >
                  {renderLinesWithBreaks(block.lines)}
                </blockquote>
              );
            case 'list': {
              const ListTag = block.ordered ? 'ol' : 'ul';
              return (
                <ListTag
                  key={idx}
                  start={block.ordered && block.start !== 1 ? block.start : undefined}
                  className={`${block.ordered ? 'list-decimal' : 'list-disc'} pl-4 space-y-0.5`}
                >
                  {block.items.map((item, itemIdx) => {
                    const SubListTag = item.children?.ordered ? 'ol' : 'ul';
                    return (
                      <li key={itemIdx} className="break-words">
                        {renderInline(item.text)}
                        {item.children && item.children.items.length > 0 && (
                          <SubListTag
                            className={`${
                              item.children.ordered ? 'list-decimal' : 'list-disc'
                            } pl-4 mt-0.5 space-y-0.5`}
                          >
                            {item.children.items.map((sub, subIdx) => (
                              <li key={subIdx} className="break-words">
                                {renderInline(sub)}
                              </li>
                            ))}
                          </SubListTag>
                        )}
                      </li>
                    );
                  })}
                </ListTag>
              );
            }
            case 'paragraph':
              return (
                <p key={idx} className="whitespace-pre-wrap break-words">
                  {renderLinesWithBreaks(block.lines)}
                </p>
              );
          }
        })}
      </div>
    );
  },
);

LinkedMarkdownMessage.displayName = 'LinkedMarkdownMessage';
