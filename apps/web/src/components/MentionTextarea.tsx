import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Principal } from '@colatex/shared';
import { PrincipalBadge } from './PrincipalBadge';

export interface ActiveMentionMatch {
  start: number;
  end: number;
  query: string;
}

/**
 * Detects an active `@query` token ending at `selectionStart` when `@` is preceded
 * by start-of-string, whitespace, or opening punctuation (so emails like `a@b.com` do not trigger).
 */
export function findActiveMentionQuery(
  value: string,
  selectionStart: number,
): ActiveMentionMatch | null {
  const pos = Math.max(0, Math.min(value.length, Math.floor(selectionStart)));
  const before = value.slice(0, pos);
  const match = /(?:^|[\s([{\-:,;!?])@([a-zA-Z0-9._-]*)$/.exec(before);
  if (!match) return null;
  const query = match[1] ?? '';
  const atIndex = pos - query.length - 1;
  if (atIndex < 0 || value[atIndex] !== '@') return null;
  return {
    start: atIndex,
    end: pos,
    query,
  };
}

/**
 * Filters and ranks project principals (humans + agents) for `@`-mention autocomplete:
 * - Matches case-insensitively on `handle`, `display_name`, and `role_tag`.
 * - Active principals always appear before `revoked` agents.
 */
export function filterMentionCandidates(
  principals: Iterable<Principal>,
  query: string,
): Principal[] {
  const q = query.trim().toLowerCase();
  const list = Array.from(principals).filter((p) => {
    if (!q) return true;
    const handle = p.handle.toLowerCase();
    const name = p.display_name.toLowerCase();
    const role = (p.role_tag ?? '').toLowerCase();
    return handle.includes(q) || name.includes(q) || role.includes(q);
  });

  list.sort((a, b) => {
    const aRevoked = a.status === 'revoked' ? 1 : 0;
    const bRevoked = b.status === 'revoked' ? 1 : 0;
    if (aRevoked !== bRevoked) return aRevoked - bRevoked;

    if (q) {
      const aPrefix = a.handle.toLowerCase().startsWith(q) ? 0 : 1;
      const bPrefix = b.handle.toLowerCase().startsWith(q) ? 0 : 1;
      if (aPrefix !== bPrefix) return aPrefix - bPrefix;
    }

    return a.display_name.localeCompare(b.display_name);
  });

  return list;
}

/**
 * Replaces the active `@query` span with `@<handle> ` and returns the updated text and caret offset.
 */
export function applyMentionSelection(
  value: string,
  match: Pick<ActiveMentionMatch, 'start' | 'end'>,
  handle: string,
): { nextValue: string; nextCaret: number } {
  const insertion = `@${handle} `;
  const nextValue = value.slice(0, match.start) + insertion + value.slice(match.end);
  const nextCaret = match.start + insertion.length;
  return { nextValue, nextCaret };
}

export interface MentionTextareaProps {
  value: string;
  onChange: (value: string) => void;
  principalsById: Map<string, Principal>;
  popupPlacement?: 'top' | 'bottom';
  rows?: number;
  /** When set, auto-expands vertically up to `autoGrowMaxRows` lines and then scrolls vertically. */
  autoGrowMaxRows?: number;
  placeholder?: string;
  className?: string;
  style?: React.CSSProperties;
  autoFocus?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  onKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
}

export const MentionTextarea: React.FC<MentionTextareaProps> = ({
  value,
  onChange,
  principalsById,
  popupPlacement = 'top',
  rows = 2,
  autoGrowMaxRows,
  placeholder,
  className = '',
  style,
  autoFocus = false,
  disabled = false,
  ariaLabel,
  onKeyDown,
}) => {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [caretPos, setCaretPos] = useState<number>(value.length);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [highlightedIndex, setHighlightedIndex] = useState<number>(0);

  const activeMatch = useMemo(() => {
    const m = findActiveMentionQuery(value, caretPos);
    if (!m) return null;
    if (dismissedAt !== null && dismissedAt === m.start) return null;
    return m;
  }, [value, caretPos, dismissedAt]);

  const candidates = useMemo(() => {
    if (!activeMatch) return [];
    return filterMentionCandidates(principalsById.values(), activeMatch.query);
  }, [activeMatch, principalsById]);

  const menuOpen = Boolean(activeMatch && candidates.length > 0);

  useEffect(() => {
    setHighlightedIndex(0);
  }, [activeMatch?.start, activeMatch?.query]);

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || !autoGrowMaxRows || autoGrowMaxRows < 1) return;
    const computed =
      typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
        ? window.getComputedStyle(el)
        : null;
    const fontSize = computed ? Number.parseFloat(computed.fontSize) || 12 : 12;
    const lineHeight = computed
      ? Number.parseFloat(computed.lineHeight) || fontSize * 1.4
      : fontSize * 1.4;
    const padY = computed
      ? (Number.parseFloat(computed.paddingTop) || 0) +
        (Number.parseFloat(computed.paddingBottom) || 0)
      : 0;
    const borderY = computed
      ? (Number.parseFloat(computed.borderTopWidth) || 0) +
        (Number.parseFloat(computed.borderBottomWidth) || 0)
      : 0;
    const isBorderBox = !computed || computed.boxSizing === 'border-box';
    const maxHeight = Math.ceil(lineHeight * autoGrowMaxRows + padY + (isBorderBox ? borderY : 0));

    el.style.height = 'auto';
    const contentHeight = el.scrollHeight + (isBorderBox ? borderY : 0);
    const nextHeight = Math.min(contentHeight, maxHeight);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = contentHeight > maxHeight + 1 ? 'auto' : 'hidden';
  }, [value, autoGrowMaxRows, rows]);

  const selectCandidate = (principal: Principal) => {
    if (!activeMatch) return;
    const { nextValue, nextCaret } = applyMentionSelection(
      value,
      activeMatch,
      principal.handle,
    );
    onChange(nextValue);
    setCaretPos(nextCaret);
    setDismissedAt(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const syncCaret = () => {
    const el = textareaRef.current;
    if (!el) return;
    const pos = el.selectionStart ?? el.value.length;
    setCaretPos(pos);
    const m = findActiveMentionQuery(el.value, pos);
    if (!m || (dismissedAt !== null && m.start !== dismissedAt)) {
      setDismissedAt(null);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (menuOpen) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setHighlightedIndex((prev) => (prev + 1) % candidates.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setHighlightedIndex((prev) => (prev - 1 + candidates.length) % candidates.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        const chosen = candidates[highlightedIndex] ?? candidates[0];
        if (chosen) {
          e.preventDefault();
          selectCandidate(chosen);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        if (activeMatch) setDismissedAt(activeMatch.start);
        return;
      }
    }
    onKeyDown?.(e);
  };

  return (
    <div className="relative flex-1 min-w-0">
      {menuOpen && (
        <div
          role="listbox"
          aria-label="Mention collaborator or agent"
          style={{
            backgroundColor: 'var(--cx-surface)',
            borderColor: 'var(--cx-border-strong)',
            color: 'var(--cx-text)',
          }}
          className={`absolute left-0 right-0 z-50 rounded-xl border shadow-xl max-h-52 overflow-y-auto py-1 ${
            popupPlacement === 'bottom' ? 'top-full mt-1.5' : 'bottom-full mb-1.5'
          }`}
        >
          <div
            style={{
              borderColor: 'var(--cx-border)',
              color: 'var(--cx-text-muted)',
            }}
            className="px-2.5 py-1 text-[10px] font-medium border-b flex items-center justify-between"
          >
            <span>Mention collaborator or agent</span>
            <span className="font-mono text-[9px]">↑↓ · Enter/Tab</span>
          </div>
          {candidates.map((p, idx) => {
            const isHighlighted = idx === highlightedIndex;
            const isRevoked = p.status === 'revoked';
            return (
              <button
                key={p.id}
                type="button"
                role="option"
                aria-selected={isHighlighted}
                onMouseEnter={() => setHighlightedIndex(idx)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  selectCandidate(p);
                }}
                style={
                  isHighlighted
                    ? { backgroundColor: 'var(--cx-surface-subtle)', color: 'var(--cx-text)' }
                    : { color: 'var(--cx-text)' }
                }
                className={`w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-left text-xs transition-colors ${
                  isRevoked ? 'opacity-65' : ''
                }`}
              >
                <div className="min-w-0 flex items-center gap-2">
                  <PrincipalBadge
                    principal={p}
                    principalsById={principalsById}
                    size="xs"
                  />
                  <span
                    style={{ color: 'var(--cx-text-muted)' }}
                    className="font-mono text-[10.5px] truncate"
                  >
                    @{p.handle}
                  </span>
                </div>
                <span
                  className={`shrink-0 text-[9px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded border ${
                    isRevoked
                      ? 'bg-gray-100 text-gray-500 border-gray-200'
                      : p.kind === 'agent'
                        ? 'bg-indigo-50 text-indigo-800 border-indigo-200'
                        : 'bg-emerald-50 text-emerald-800 border-emerald-200'
                  }`}
                >
                  {isRevoked ? 'Revoked' : p.kind === 'agent' ? 'Agent' : 'Human'}
                </span>
              </button>
            );
          })}
        </div>
      )}

      <textarea
        ref={textareaRef}
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setCaretPos(e.target.selectionStart ?? e.target.value.length);
          setDismissedAt(null);
        }}
        onClick={syncCaret}
        onKeyUp={syncCaret}
        onKeyDown={handleKeyDown}
        rows={rows}
        placeholder={placeholder}
        autoFocus={autoFocus}
        disabled={disabled}
        aria-label={ariaLabel}
        style={style}
        className={className}
      />
    </div>
  );
};
