import {
  EditorSelection,
  Prec,
  Transaction,
  type EditorState,
  type Extension,
  type Text,
  type TransactionSpec,
} from '@codemirror/state';
import { keymap, type Command, type EditorView } from '@codemirror/view';

export type FormattingMode = 'latex' | 'markdown';

export interface FormattingShortcutSpec {
  key: string;
  prefix: string;
  suffix: string;
}

export const LATEX_FORMATTING_SHORTCUTS: readonly FormattingShortcutSpec[] = [
  { key: 'Mod-b', prefix: '\\textbf{', suffix: '}' },
  { key: 'Mod-i', prefix: '\\textit{', suffix: '}' },
  { key: 'Mod-u', prefix: '\\underline{', suffix: '}' },
  { key: 'Mod-e', prefix: '\\emph{', suffix: '}' },
  { key: 'Mod-Shift-x', prefix: '\\sout{', suffix: '}' },
];

export const MARKDOWN_FORMATTING_SHORTCUTS: readonly FormattingShortcutSpec[] = [
  { key: 'Mod-b', prefix: '**', suffix: '**' },
  { key: 'Mod-i', prefix: '*', suffix: '*' },
  { key: 'Mod-u', prefix: '<u>', suffix: '</u>' },
  { key: 'Mod-e', prefix: '`', suffix: '`' },
  { key: 'Mod-Shift-x', prefix: '~~', suffix: '~~' },
];

function countConsecutiveLeft(doc: Text, pos: number, ch: string): number {
  let count = 0;
  let cursor = pos;
  while (cursor > 0 && doc.sliceString(cursor - 1, cursor) === ch) {
    count += 1;
    cursor -= 1;
  }
  return count;
}

function countConsecutiveRight(doc: Text, pos: number, ch: string): number {
  let count = 0;
  let cursor = pos;
  const len = doc.length;
  while (cursor < len && doc.sliceString(cursor, cursor + 1) === ch) {
    count += 1;
    cursor += 1;
  }
  return count;
}

function countLeadingChars(text: string, ch: string): number {
  let count = 0;
  while (count < text.length && text[count] === ch) {
    count += 1;
  }
  return count;
}

function countTrailingChars(text: string, ch: string): number {
  let count = 0;
  while (count < text.length && text[text.length - 1 - count] === ch) {
    count += 1;
  }
  return count;
}

/**
 * Checks whether `inner` has balanced unescaped `{...}` braces so unwrapping a
 * LaTeX command like `\textbf{a} and \textbf{b}` never strips across two
 * separate commands.
 */
function hasBalancedLatexBraces(inner: string): boolean {
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '\\') {
      if (i + 1 >= inner.length) {
        // Trailing unescaped backslash escapes the closing `}` of `\cmd{...}`
        return false;
      }
      i += 1;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

/**
 * Checks whether `inner` has balanced `<u>...</u>` tags.
 */
function hasBalancedUnderlineTags(inner: string): boolean {
  let depth = 0;
  let i = 0;
  while (i < inner.length) {
    if (inner.startsWith('<u>', i)) {
      depth += 1;
      i += 3;
    } else if (inner.startsWith('</u>', i)) {
      depth -= 1;
      if (depth < 0) return false;
      i += 4;
    } else {
      i += 1;
    }
  }
  return depth === 0;
}

/**
 * Checks whether `inner` contains any odd-length run of `*` (i.e. an italic `*`
 * delimiter) rather than only even `**` bold delimiters.
 */
function hasOddStarRun(inner: string): boolean {
  let i = 0;
  while (i < inner.length) {
    if (inner[i] !== '*') {
      i += 1;
      continue;
    }
    let run = 0;
    while (i + run < inner.length && inner[i + run] === '*') {
      run += 1;
    }
    if (run % 2 === 1) return true;
    i += run;
  }
  return false;
}

/**
 * Validates that `inner` can safely be unwrapped without crossing two separate
 * formatting spans (e.g., `\textbf{a} and \textbf{b}` or `**a** and **b**`).
 */
function isSafeUnwrapInner(inner: string, prefix: string, suffix: string): boolean {
  if (prefix.endsWith('{') && suffix === '}') {
    return hasBalancedLatexBraces(inner);
  }
  if (prefix === '<u>' && suffix === '</u>') {
    return hasBalancedUnderlineTags(inner);
  }
  if (prefix === '*' && suffix === '*') {
    return !hasOddStarRun(inner);
  }
  if (prefix === '**' && suffix === '**') {
    return !inner.includes('**');
  }
  if (prefix === '~~' && suffix === '~~') {
    return !inner.includes('~~');
  }
  if (prefix === '`' && suffix === '`') {
    return !inner.includes('`');
  }
  return true;
}

function matchesSurroundingWrapper(
  doc: Text,
  from: number,
  to: number,
  prefix: string,
  suffix: string,
): boolean {
  if (from < prefix.length || to + suffix.length > doc.length) {
    return false;
  }
  if (
    doc.sliceString(from - prefix.length, from) !== prefix ||
    doc.sliceString(to, to + suffix.length) !== suffix
  ) {
    return false;
  }
  if (prefix === '*' && suffix === '*') {
    // Distinguish `*italic*` (odd run: 1, 3, ...) from `**bold**` (even run: 2, 4, ...)
    const leftStars = countConsecutiveLeft(doc, from, '*');
    const rightStars = countConsecutiveRight(doc, to, '*');
    if (leftStars % 2 === 0 || rightStars % 2 === 0) {
      return false;
    }
  } else if (prefix === '`' && suffix === '`') {
    // Do not strip single backtick from multi-backtick spans (e.g. ```code```)
    if (
      countConsecutiveLeft(doc, from, '`') !== 1 ||
      countConsecutiveRight(doc, to, '`') !== 1
    ) {
      return false;
    }
  }
  const inner = doc.sliceString(from, to);
  return isSafeUnwrapInner(inner, prefix, suffix);
}

function matchesInclusiveWrapper(
  doc: Text,
  from: number,
  to: number,
  selected: string,
  prefix: string,
  suffix: string,
): boolean {
  if (selected.length < prefix.length + suffix.length) {
    return false;
  }
  if (!selected.startsWith(prefix) || !selected.endsWith(suffix)) {
    return false;
  }
  if (prefix === '*' && suffix === '*') {
    // Avoid mistaking `**bold**` (even leading/trailing `*`) for `*italic*`
    const leadingStars = countLeadingChars(selected, '*');
    const trailingStars = countTrailingChars(selected, '*');
    // If all characters in selection are `*`, do not unwrap
    if (leadingStars === selected.length) {
      return false;
    }
    const totalLeftStars = countConsecutiveLeft(doc, from, '*') + leadingStars;
    const totalRightStars = trailingStars + countConsecutiveRight(doc, to, '*');
    if (totalLeftStars % 2 === 0 || totalRightStars % 2 === 0) {
      return false;
    }
  } else if (prefix === '`' && suffix === '`') {
    if (
      countConsecutiveLeft(doc, from, '`') > 0 ||
      countConsecutiveRight(doc, to, '`') > 0
    ) {
      return false;
    }
  }
  const inner = selected.slice(prefix.length, selected.length - suffix.length);
  return isSafeUnwrapInner(inner, prefix, suffix);
}

/**
 * Pure CodeMirror 6 transaction builder for toggling an inline wrapper
 * (`prefix` … `suffix`) across all active selection ranges.
 *
 * Returns `null` immediately when `state.readOnly` is `true`.
 */
export function toggleInlineWrap(
  state: EditorState,
  prefix: string,
  suffix: string,
): TransactionSpec | null {
  if (state.readOnly) return null;

  const doc = state.doc;
  const result = state.changeByRange((range) => {
    const isReversed = range.anchor > range.head;
    const makeRange = (from: number, to: number) =>
      isReversed ? EditorSelection.range(to, from) : EditorSelection.range(from, to);

    if (range.empty) {
      // Empty cursor: undo an empty wrapper if cursor sits directly between prefix & suffix
      if (matchesSurroundingWrapper(doc, range.from, range.to, prefix, suffix)) {
        const nextPos = range.from - prefix.length;
        return {
          changes: {
            from: nextPos,
            to: range.to + suffix.length,
            insert: '',
          },
          range: EditorSelection.cursor(nextPos),
        };
      }
      // Otherwise insert empty wrapper and place cursor between prefix and suffix
      return {
        changes: {
          from: range.from,
          to: range.to,
          insert: prefix + suffix,
        },
        range: EditorSelection.cursor(range.from + prefix.length),
      };
    }

    // 1. Immediately surrounded by prefix & suffix -> unwrap and keep inner text selected
    if (matchesSurroundingWrapper(doc, range.from, range.to, prefix, suffix)) {
      return {
        changes: [
          { from: range.from - prefix.length, to: range.from, insert: '' },
          { from: range.to, to: range.to + suffix.length, insert: '' },
        ],
        range: makeRange(range.from - prefix.length, range.to - prefix.length),
      };
    }

    // 2. Selection itself includes prefix & suffix (and inner is balanced) -> unwrap
    const selected = doc.sliceString(range.from, range.to);
    if (matchesInclusiveWrapper(doc, range.from, range.to, selected, prefix, suffix)) {
      return {
        changes: [
          { from: range.from, to: range.from + prefix.length, insert: '' },
          { from: range.to - suffix.length, to: range.to, insert: '' },
        ],
        range: makeRange(range.from, range.to - prefix.length - suffix.length),
      };
    }

    // 3. Otherwise wrap selection and keep inner text selected (for clean double-toggle)
    return {
      changes: [
        { from: range.from, to: range.from, insert: prefix },
        { from: range.to, to: range.to, insert: suffix },
      ],
      range: makeRange(range.from + prefix.length, range.to + prefix.length),
    };
  });

  return {
    ...result,
    scrollIntoView: true,
    annotations: Transaction.userEvent.of('input.format'),
  };
}

/**
 * Creates a CodeMirror 6 command that toggles `prefix` … `suffix` wrapping on
 * all active cursors/selections. Strictly no-ops (`false`) in read-only editors.
 */
export function createToggleWrapCommand(prefix: string, suffix: string): Command {
  return (view: EditorView): boolean => {
    if (view.state.readOnly) return false;
    const spec = toggleInlineWrap(view.state, prefix, suffix);
    if (!spec) return false;
    view.dispatch(spec);
    return true;
  };
}

/**
 * High-precedence CodeMirror 6 keymap extension for Overleaf-style inline
 * formatting shortcuts (`Mod-b`, `Mod-i`, `Mod-u`, `Mod-e`, `Mod-Shift-x`).
 */
export function createFormattingShortcutsExtension(mode: FormattingMode): Extension {
  const shortcuts =
    mode === 'markdown' ? MARKDOWN_FORMATTING_SHORTCUTS : LATEX_FORMATTING_SHORTCUTS;
  return Prec.high(
    keymap.of(
      shortcuts.map((spec) => ({
        key: spec.key,
        run: createToggleWrapCommand(spec.prefix, spec.suffix),
      })),
    ),
  );
}
