import type { CommentThread, DiscussionThread, Proposal } from '@colatex/shared';
import {
  DISCUSSION_MENTION_RE,
  normalizeMentionToken,
} from '../features/discussionMentions';

export const MAX_MD_LINES = 500;
export const MAX_MD_BLOCKS = 120;
export const MAX_MD_TOTAL_CHARS = 65_536;
export const MAX_INLINE_LINE_LEN = 8_000;
export const MAX_INLINE_DEPTH = 3;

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
  | { kind: 'unknown_proposal'; rawId: string }
  | { kind: 'discussion'; rawId: string; discussion: DiscussionThread }
  | { kind: 'unknown_discussion'; rawId: string }
  | { kind: 'comment'; rawId: string; comment: CommentThread }
  | { kind: 'unknown_comment'; rawId: string };

export interface MentionHighlightOptions {
  highlightHandle?: string;
  /** Whether `@all` should render as a self-directed amber highlight (true for human authors, false for agent authors). Defaults to true. */
  highlightAllMention?: boolean;
  discussions?: readonly DiscussionThread[] | ReadonlyMap<string, DiscussionThread>;
  comments?: readonly CommentThread[] | ReadonlyMap<string, CommentThread>;
}

export type InlineMarkdownNode =
  | { kind: 'text'; value: string }
  | { kind: 'code'; value: string }
  | { kind: 'bold'; children: InlineMarkdownNode[] }
  | { kind: 'italic'; children: InlineMarkdownNode[] }
  | { kind: 'strike'; children: InlineMarkdownNode[] }
  | { kind: 'link'; label: InlineMarkdownNode[]; href: string }
  | { kind: 'mention'; raw: string; handle: string; isSelf: boolean }
  | { kind: 'proposal'; rawId: string; proposal: Proposal }
  | { kind: 'unknown_proposal'; rawId: string }
  | { kind: 'discussion'; rawId: string; discussion: DiscussionThread }
  | { kind: 'unknown_discussion'; rawId: string }
  | { kind: 'comment'; rawId: string; comment: CommentThread }
  | { kind: 'unknown_comment'; rawId: string };

export interface MarkdownListItem {
  text: string;
  children?: {
    ordered: boolean;
    items: string[];
  };
}

export type MarkdownBlock =
  | { kind: 'code_block'; lang: string; code: string }
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { kind: 'list'; ordered: boolean; start: number; items: MarkdownListItem[] }
  | { kind: 'blockquote'; lines: string[] }
  | { kind: 'hr' }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'plain_fallback'; text: string };

const PROPOSAL_REF_RE =
  /`(prp_[a-zA-Z0-9_-]{6,64})`|(?<![a-zA-Z0-9_-])(prp_[a-zA-Z0-9_-]{6,64})(?![a-zA-Z0-9_-])/g;

const ENTITY_REF_RE =
  /`((?:prp|dsc|thr)_[a-zA-Z0-9_-]{6,64})`|(?<![a-zA-Z0-9_-])((?:prp|dsc|thr)_[a-zA-Z0-9_-]{6,64})(?![a-zA-Z0-9_-])/g;

const EXACT_ENTITY_ID_RE = /^(?:prp|dsc|thr)_[a-zA-Z0-9_-]{6,64}$/;
const FENCE_OPEN_RE = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^[ ]{0,3}(#{1,6})[ \t]+(.+)$/;
const BLOCKQUOTE_RE = /^[ ]{0,3}>(?: ?(.*))?$/;
const ORDERED_LIST_PREFIX_RE = /^(\d{1,6})[.)][ \t]+(.*)$/;
const UNORDERED_LIST_PREFIX_RE = /^[-*+][ \t]+(.*)$/;
// eslint-disable-next-line no-control-regex
const CONTROL_OR_SPACE_RE = /[\u0000-\u001f\u007f\s\\]/;

const EMPTY_PROPOSAL_MAP: ReadonlyMap<string, Proposal> = new Map();
const EMPTY_DISCUSSION_MAP: ReadonlyMap<string, DiscussionThread> = new Map();
const EMPTY_COMMENT_MAP: ReadonlyMap<string, CommentThread> = new Map();

interface EntityMaps {
  proposalsById: ReadonlyMap<string, Proposal>;
  discussionsById: ReadonlyMap<string, DiscussionThread>;
  commentsById: ReadonlyMap<string, CommentThread>;
}

function toProposalMap(
  proposals?: readonly Proposal[] | ReadonlyMap<string, Proposal>,
): ReadonlyMap<string, Proposal> {
  if (!proposals) return EMPTY_PROPOSAL_MAP;
  if (Array.isArray(proposals)) {
    return proposals.length === 0
      ? EMPTY_PROPOSAL_MAP
      : new Map(proposals.map((p) => [p.id, p]));
  }
  return proposals as ReadonlyMap<string, Proposal>;
}

function toDiscussionMap(
  discussions?: readonly DiscussionThread[] | ReadonlyMap<string, DiscussionThread>,
): ReadonlyMap<string, DiscussionThread> {
  if (!discussions) return EMPTY_DISCUSSION_MAP;
  if (Array.isArray(discussions)) {
    return discussions.length === 0
      ? EMPTY_DISCUSSION_MAP
      : new Map(discussions.map((d) => [d.id, d]));
  }
  return discussions as ReadonlyMap<string, DiscussionThread>;
}

function toCommentMap(
  comments?: readonly CommentThread[] | ReadonlyMap<string, CommentThread>,
): ReadonlyMap<string, CommentThread> {
  if (!comments) return EMPTY_COMMENT_MAP;
  if (Array.isArray(comments)) {
    return comments.length === 0
      ? EMPTY_COMMENT_MAP
      : new Map(comments.map((c) => [c.thread_id, c]));
  }
  return comments as ReadonlyMap<string, CommentThread>;
}

function toEntityMaps(
  proposals?: readonly Proposal[] | ReadonlyMap<string, Proposal>,
  options?: MentionHighlightOptions,
): EntityMaps {
  return {
    proposalsById: toProposalMap(proposals),
    discussionsById: toDiscussionMap(options?.discussions),
    commentsById: toCommentMap(options?.comments),
  };
}

function resolveEntityByPrefix<T>(rawId: string, byId: ReadonlyMap<string, T>): T | null {
  const exact = byId.get(rawId);
  if (exact) return exact;
  if (rawId.length < 8) return null;

  let match: T | null = null;
  for (const [id, value] of byId.entries()) {
    if (id.startsWith(rawId)) {
      if (match) return null; // ambiguous prefix
      match = value;
    }
  }
  return match;
}

function resolveEntitySegment(
  rawId: string,
  entities: EntityMaps,
):
  | { kind: 'proposal'; rawId: string; proposal: Proposal }
  | { kind: 'unknown_proposal'; rawId: string }
  | { kind: 'discussion'; rawId: string; discussion: DiscussionThread }
  | { kind: 'unknown_discussion'; rawId: string }
  | { kind: 'comment'; rawId: string; comment: CommentThread }
  | { kind: 'unknown_comment'; rawId: string } {
  if (rawId.startsWith('dsc_')) {
    const discussion = resolveEntityByPrefix(rawId, entities.discussionsById);
    return discussion
      ? { kind: 'discussion', rawId, discussion }
      : { kind: 'unknown_discussion', rawId };
  }
  if (rawId.startsWith('thr_')) {
    const comment = resolveEntityByPrefix(rawId, entities.commentsById);
    return comment
      ? { kind: 'comment', rawId, comment }
      : { kind: 'unknown_comment', rawId };
  }
  const proposal = resolveEntityByPrefix(rawId, entities.proposalsById);
  return proposal
    ? { kind: 'proposal', rawId, proposal }
    : { kind: 'unknown_proposal', rawId };
}

function resolveProposalRef(
  rawId: string,
  proposalsById: ReadonlyMap<string, Proposal>,
): Proposal | null {
  return resolveEntityByPrefix(rawId, proposalsById);
}

export function parseProposalReferenceSegments(
  text: string,
  proposals?: readonly Proposal[] | ReadonlyMap<string, Proposal>,
): MessageReferenceSegment[] {
  return parseProposalReferenceSegmentsWithMap(text, toProposalMap(proposals));
}

function parseProposalReferenceSegmentsWithMap(
  text: string,
  proposalsById: ReadonlyMap<string, Proposal>,
): MessageReferenceSegment[] {
  if (!text) return [];
  if (!text.includes('prp_')) {
    return [{ kind: 'text', value: text }];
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

    const resolved = resolveProposalRef(rawId, proposalsById);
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

function parseEntityReferenceSegmentsWithMaps(
  text: string,
  entities: EntityMaps,
): LinkedMessageSegment[] {
  if (!text) return [];
  if (!text.includes('prp_') && !text.includes('dsc_') && !text.includes('thr_')) {
    return [{ kind: 'text', value: text }];
  }

  const segments: LinkedMessageSegment[] = [];
  let cursor = 0;
  ENTITY_REF_RE.lastIndex = 0;

  let m: RegExpExecArray | null;
  while ((m = ENTITY_REF_RE.exec(text)) !== null) {
    const matchStart = m.index;
    const matchEnd = matchStart + m[0].length;
    const rawId = m[1] ?? m[2];
    if (!rawId) continue;

    if (matchStart > cursor) {
      segments.push({ kind: 'text', value: text.slice(cursor, matchStart) });
    }
    segments.push(resolveEntitySegment(rawId, entities));
    cursor = matchEnd;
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
  return parseLinkedMessageSegmentsWithMaps(text, toEntityMaps(proposals, options), options);
}

function parseLinkedMessageSegmentsWithMaps(
  text: string,
  entities: EntityMaps,
  options?: MentionHighlightOptions,
): LinkedMessageSegment[] {
  const refSegments = parseEntityReferenceSegmentsWithMaps(text, entities);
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

/**
 * Validates a Markdown link URL strictly: ONLY `http:` and `https:` URLs
 * without control characters, whitespace, backslashes, or embedded credentials
 * (`username`/`password` authority spoofing) are accepted.
 */
export function sanitizeMarkdownLinkUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (CONTROL_OR_SPACE_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Strictly O(N) backward scan to strip optional CommonMark closing `###`
 * hashes on ATX headings without regex backtracking.
 */
function stripTrailingHeadingHashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && (raw[end - 1] === ' ' || raw[end - 1] === '\t')) {
    end -= 1;
  }
  let hashStart = end;
  while (hashStart > 0 && raw[hashStart - 1] === '#') {
    hashStart -= 1;
  }
  if (
    hashStart < end &&
    hashStart > 0 &&
    (raw[hashStart - 1] === ' ' || raw[hashStart - 1] === '\t')
  ) {
    return raw.slice(0, hashStart).trim();
  }
  return raw.trim();
}

function isHorizontalRule(line: string): boolean {
  let leadingSpaces = 0;
  while (leadingSpaces < line.length && line[leadingSpaces] === ' ') {
    leadingSpaces += 1;
  }
  if (leadingSpaces > 3) return false;
  let marker = '';
  let count = 0;
  for (let i = leadingSpaces; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === ' ' || ch === '\t') continue;
    if (ch !== '-' && ch !== '*' && ch !== '_') return false;
    if (!marker) {
      marker = ch;
    } else if (ch !== marker) {
      return false;
    }
    count += 1;
  }
  return count >= 3;
}

interface ParsedListLine {
  indent: number;
  ordered: boolean;
  start: number;
  text: string;
}

function matchListLine(line: string): ParsedListLine | null {
  let indent = 0;
  let idx = 0;
  while (idx < line.length) {
    if (line[idx] === ' ') {
      indent += 1;
      idx += 1;
    } else if (line[idx] === '\t') {
      indent += 2;
      idx += 1;
    } else {
      break;
    }
  }
  const rest = line.slice(idx);
  const ulMatch = UNORDERED_LIST_PREFIX_RE.exec(rest);
  if (ulMatch) {
    return { indent, ordered: false, start: 1, text: ulMatch[1] ?? '' };
  }
  const olMatch = ORDERED_LIST_PREFIX_RE.exec(rest);
  if (olMatch) {
    const start = Math.max(1, Number.parseInt(olMatch[1] ?? '1', 10) || 1);
    return { indent, ordered: true, start, text: olMatch[2] ?? '' };
  }
  return null;
}

function matchFenceOpen(line: string): { char: '`' | '~'; len: number; lang: string } | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const fence = m[1] ?? '';
  const info = m[2] ?? '';
  const char = fence[0] as '`' | '~';
  // CommonMark rule: backtick fence info strings cannot contain backticks
  if (char === '`' && info.includes('`')) return null;
  const rawLang = info.trim().split(/\s+/)[0] ?? '';
  const lang = rawLang.replace(/[^a-zA-Z0-9._+-]/g, '').slice(0, 24);
  return { char, len: fence.length, lang };
}

function isFenceClose(line: string, char: '`' | '~', minLen: number): boolean {
  let i = 0;
  while (i < line.length && line[i] === ' ' && i < 3) i += 1;
  let count = 0;
  while (i < line.length && line[i] === char) {
    count += 1;
    i += 1;
  }
  if (count < minLen) return false;
  while (i < line.length) {
    if (line[i] !== ' ' && line[i] !== '\t') return false;
    i += 1;
  }
  return true;
}

function startsSpecialBlock(line: string): boolean {
  if (line.trim() === '') return true;
  if (matchFenceOpen(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  const listMatch = matchListLine(line);
  if (listMatch && listMatch.indent <= 3) return true;
  return false;
}

/**
 * Strictly linear-time block Markdown parser with hard DoS caps.
 */
export function parseMarkdownBlocks(text: string): MarkdownBlock[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n?/g, '\n');
  if (normalized.length > MAX_MD_TOTAL_CHARS) {
    return [{ kind: 'plain_fallback', text: normalized }];
  }
  const lines = normalized.split('\n');

  if (lines.length > MAX_MD_LINES) {
    return [{ kind: 'plain_fallback', text: normalized }];
  }

  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim() === '') {
      i += 1;
      continue;
    }

    if (blocks.length >= MAX_MD_BLOCKS) {
      blocks.push({ kind: 'plain_fallback', text: lines.slice(i).join('\n') });
      break;
    }

    // 1. Fenced code block
    const fence = matchFenceOpen(line);
    if (fence) {
      i += 1;
      const codeLines: string[] = [];
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (isFenceClose(cur, fence.char, fence.len)) {
          i += 1;
          break;
        }
        codeLines.push(cur);
        i += 1;
      }
      blocks.push({ kind: 'code_block', lang: fence.lang, code: codeLines.join('\n') });
      continue;
    }

    // 2. ATX Heading
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = Math.min(6, Math.max(1, (headingMatch[1] ?? '#').length)) as
        | 1
        | 2
        | 3
        | 4
        | 5
        | 6;
      const headingText = stripTrailingHeadingHashes(headingMatch[2] ?? '');
      blocks.push({ kind: 'heading', level, text: headingText });
      i += 1;
      continue;
    }

    // 3. Horizontal rule (checked before list so `---` and `***` become <hr>)
    if (isHorizontalRule(line)) {
      blocks.push({ kind: 'hr' });
      i += 1;
      continue;
    }

    // 4. Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const bq = BLOCKQUOTE_RE.exec(lines[i] ?? '');
        if (!bq) break;
        quoteLines.push(bq[1] ?? '');
        i += 1;
      }
      blocks.push({ kind: 'blockquote', lines: quoteLines });
      continue;
    }

    // 5. Unordered or Ordered List (with 1-level indentation nesting)
    const firstList = matchListLine(line);
    if (firstList && firstList.indent <= 3) {
      const baseIndent = firstList.indent;
      const ordered = firstList.ordered;
      const start = firstList.start;
      const items: MarkdownListItem[] = [{ text: firstList.text }];
      i += 1;

      while (i < lines.length) {
        const nextLine = lines[i] ?? '';
        if (nextLine.trim() === '') break;
        const nextItem = matchListLine(nextLine);
        if (!nextItem) break;

        if (nextItem.indent >= baseIndent + 2) {
          const parent = items[items.length - 1];
          if (parent) {
            if (!parent.children) {
              parent.children = { ordered: nextItem.ordered, items: [nextItem.text] };
            } else {
              parent.children.items.push(nextItem.text);
            }
          }
          i += 1;
          continue;
        }

        if (nextItem.ordered === ordered && nextItem.indent <= baseIndent + 1) {
          items.push({ text: nextItem.text });
          i += 1;
          continue;
        }

        break;
      }

      blocks.push({ kind: 'list', ordered, start, items });
      continue;
    }

    // 6. Paragraph
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length) {
      const nextLine = lines[i] ?? '';
      if (startsSpecialBlock(nextLine)) break;
      paraLines.push(nextLine);
      i += 1;
    }
    blocks.push({ kind: 'paragraph', lines: paraLines });
  }

  return blocks;
}

/**
 * Finds the next single `*` closing delimiter (not part of `**`) starting at `from`.
 * Returns `-1` if none exists in the remainder of `text`.
 */
function findClosingSingleStar(text: string, from: number): number {
  let idx = from;
  while (idx < text.length) {
    const next = text.indexOf('*', idx);
    if (next === -1) return -1;
    // Skip `**` runs when hunting for a closing single `*`
    if (text[next + 1] === '*') {
      idx = next + 2;
      continue;
    }
    const prevCh = next > 0 ? text[next - 1] : '';
    if (prevCh !== ' ' && prevCh !== '\t' && prevCh !== '*') {
      return next;
    }
    idx = next + 1;
  }
  return -1;
}

function parseInlineMarkdownInternal(
  text: string,
  entities: EntityMaps,
  options: MentionHighlightOptions | undefined,
  depth: number,
): InlineMarkdownNode[] {
  if (!text) return [];
  if (text.length > MAX_INLINE_LINE_LEN) {
    return [{ kind: 'text', value: text }];
  }
  if (depth >= MAX_INLINE_DEPTH) {
    return parseLinkedMessageSegmentsWithMaps(text, entities, options);
  }

  const nodes: InlineMarkdownNode[] = [];
  let plainBuf = '';
  let pos = 0;

  // High-water marks ensure strict O(N) worst-case even on adversarial unmatched delimiters
  let noMoreBacktick = false;
  let noMoreDoubleBacktick = false;
  let noMoreBold = false;
  let noMoreStrike = false;
  let noMoreItalic = false;
  let noMoreCloseBracket = false;
  let noMoreCloseParen = false;
  let cachedCloseBracket = -1;
  let cachedLastOpenBeforeClose = -1;

  const flushPlain = () => {
    if (!plainBuf) return;
    const linked = parseLinkedMessageSegmentsWithMaps(plainBuf, entities, options);
    for (const seg of linked) {
      nodes.push(seg);
    }
    plainBuf = '';
  };

  while (pos < text.length) {
    const ch = text[pos];

    // 1. Inline code (`...` or ``...``) — preserving `prp_...`, `dsc_...`, `thr_...` pills!
    if (ch === '`') {
      const isDouble = text[pos + 1] === '`' && text[pos + 2] !== '`';
      const delim = isDouble ? '``' : '`';
      const delimLen = delim.length;
      const missingFlag = isDouble ? noMoreDoubleBacktick : noMoreBacktick;
      if (!missingFlag) {
        const closeIdx = text.indexOf(delim, pos + delimLen);
        if (closeIdx === -1) {
          if (isDouble) noMoreDoubleBacktick = true;
          else noMoreBacktick = true;
        } else if (closeIdx > pos + delimLen) {
          const inner = text.slice(pos + delimLen, closeIdx);
          flushPlain();
          if (delimLen === 1 && EXACT_ENTITY_ID_RE.test(inner)) {
            nodes.push(resolveEntitySegment(inner, entities));
          } else {
            nodes.push({ kind: 'code', value: inner });
          }
          pos = closeIdx + delimLen;
          continue;
        }
      }
      plainBuf += ch;
      pos += 1;
      continue;
    }

    // 2. Safe Markdown Link: [label](url) — strictly O(N) via cached bracket bounds
    if (ch === '[' && !noMoreCloseBracket && !noMoreCloseParen) {
      if (pos >= cachedCloseBracket) {
        const nextClose = text.indexOf(']', pos + 1);
        if (nextClose === -1) {
          noMoreCloseBracket = true;
        } else {
          cachedCloseBracket = nextClose;
          cachedLastOpenBeforeClose = text.lastIndexOf('[', nextClose - 1);
        }
      }
      if (!noMoreCloseBracket && pos === cachedLastOpenBeforeClose) {
        const closeBracket = cachedCloseBracket;
        if (closeBracket > pos + 1 && text[closeBracket + 1] === '(') {
          let closeParen = text.indexOf(')', closeBracket + 2);
          if (closeParen === -1) {
            noMoreCloseParen = true;
          } else {
            // Support 1-level balanced parens in URLs like Wikipedia links
            let rawUrl = text.slice(closeBracket + 2, closeParen);
            if (rawUrl.includes('(') && text[closeParen + 1] === ')') {
              closeParen += 1;
              rawUrl = text.slice(closeBracket + 2, closeParen);
            }
            const safeHref = sanitizeMarkdownLinkUrl(rawUrl);
            if (safeHref) {
              const labelText = text.slice(pos + 1, closeBracket);
              flushPlain();
              nodes.push({
                kind: 'link',
                label: parseInlineMarkdownInternal(labelText, entities, options, depth + 1),
                href: safeHref,
              });
            } else {
              // Unsafe or non-http(s) URL -> render literally as plain text (zero XSS)
              plainBuf += text.slice(pos, closeParen + 1);
            }
            pos = closeParen + 1;
            continue;
          }
        }
      }
      plainBuf += ch;
      pos += 1;
      continue;
    }

    // 3. Bold (**...**)
    if (ch === '*' && text[pos + 1] === '*' && !noMoreBold) {
      const afterOpen = text[pos + 2] ?? '';
      if (afterOpen && afterOpen !== ' ' && afterOpen !== '\t' && afterOpen !== '*') {
        const closeIdx = text.indexOf('**', pos + 2);
        if (closeIdx === -1) {
          noMoreBold = true;
        } else if (
          closeIdx > pos + 2 &&
          text[closeIdx - 1] !== ' ' &&
          text[closeIdx - 1] !== '\t'
        ) {
          flushPlain();
          const inner = text.slice(pos + 2, closeIdx);
          nodes.push({
            kind: 'bold',
            children: parseInlineMarkdownInternal(inner, entities, options, depth + 1),
          });
          pos = closeIdx + 2;
          continue;
        }
      }
      plainBuf += ch;
      pos += 1;
      continue;
    }

    // 4. Strikethrough (~~...~~)
    if (ch === '~' && text[pos + 1] === '~' && !noMoreStrike) {
      const afterOpen = text[pos + 2] ?? '';
      if (afterOpen && afterOpen !== ' ' && afterOpen !== '\t' && afterOpen !== '~') {
        const closeIdx = text.indexOf('~~', pos + 2);
        if (closeIdx === -1) {
          noMoreStrike = true;
        } else if (
          closeIdx > pos + 2 &&
          text[closeIdx - 1] !== ' ' &&
          text[closeIdx - 1] !== '\t'
        ) {
          flushPlain();
          const inner = text.slice(pos + 2, closeIdx);
          nodes.push({
            kind: 'strike',
            children: parseInlineMarkdownInternal(inner, entities, options, depth + 1),
          });
          pos = closeIdx + 2;
          continue;
        }
      }
      plainBuf += ch;
      pos += 1;
      continue;
    }

    // 5. Italic (*...*) — avoid mangling starred LaTeX commands (\begin{align*}, \section*{A})
    if (ch === '*' && text[pos + 1] !== '*' && !noMoreItalic) {
      const prevCh = pos > 0 ? text[pos - 1] : '';
      const afterOpen = text[pos + 1] ?? '';
      const precededByAlnum = prevCh !== '' && /[a-zA-Z0-9]/.test(prevCh);
      if (!precededByAlnum && afterOpen && afterOpen !== ' ' && afterOpen !== '\t') {
        const closeIdx = findClosingSingleStar(text, pos + 1);
        if (closeIdx === -1) {
          noMoreItalic = true;
        } else if (closeIdx > pos + 1) {
          flushPlain();
          const inner = text.slice(pos + 1, closeIdx);
          nodes.push({
            kind: 'italic',
            children: parseInlineMarkdownInternal(inner, entities, options, depth + 1),
          });
          pos = closeIdx + 1;
          continue;
        }
      }
      plainBuf += ch;
      pos += 1;
      continue;
    }

    plainBuf += ch;
    pos += 1;
  }

  flushPlain();
  return nodes;
}

export function parseInlineMarkdown(
  text: string,
  proposals?: readonly Proposal[] | ReadonlyMap<string, Proposal>,
  options?: MentionHighlightOptions,
): InlineMarkdownNode[] {
  return parseInlineMarkdownInternal(text, toEntityMaps(proposals, options), options, 0);
}
