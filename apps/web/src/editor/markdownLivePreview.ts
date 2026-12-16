import type { EditorState, Extension, Range, Text } from '@codemirror/state';
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from '@codemirror/view';

export type FenceLineState = 'none' | 'fence_open' | 'fence_body' | 'fence_close';

export interface FenceLineInfo {
  state: FenceLineState;
  lang?: string;
}

export type MarkdownBlockToken =
  | { kind: 'code_fence_marker'; lang?: string }
  | { kind: 'code_fence_body' }
  | { kind: 'hr'; from: number; to: number }
  | { kind: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; markerFrom: number; markerTo: number }
  | { kind: 'blockquote'; markerFrom: number; markerTo: number }
  | {
      kind: 'task';
      markerFrom: number;
      markerTo: number;
      checkCharOffset: number;
      checked: boolean;
    }
  | { kind: 'bullet'; markerFrom: number; markerTo: number };

export type MarkdownInlineToken =
  | { kind: 'code'; from: number; to: number; contentFrom: number; contentTo: number }
  | { kind: 'bold'; from: number; to: number; contentFrom: number; contentTo: number }
  | { kind: 'italic'; from: number; to: number; contentFrom: number; contentTo: number }
  | { kind: 'strike'; from: number; to: number; contentFrom: number; contentTo: number }
  | {
      kind: 'link';
      from: number;
      to: number;
      labelFrom: number;
      labelTo: number;
      url: string;
    };

export interface ParsedMarkdownLine {
  block: MarkdownBlockToken | null;
  inline: MarkdownInlineToken[];
}

export interface MarkdownLivePreviewOptions {
  editable: boolean;
}

const OPEN_FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/;
const CLOSE_FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/;
const HR_RE = /^[ \t]{0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const HEADING_RE = /^([ \t]{0,3})(#{1,6})([ \t]+)(.*)$/;
const BLOCKQUOTE_RE = /^([ \t]{0,3})((?:>[ \t]?)+)(.*)$/;
const TASK_RE = /^([ \t]*)([-*+])[ \t]+\[([ xX])\]([ \t]+)(.*)$/;
const BULLET_RE = /^([ \t]*)([-*+])([ \t]+)(.*)$/;

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9]/.test(ch));
}

export function isSafeMarkdownLinkUrl(url: string): boolean {
  return /^https?:\/\/[^\s]+$/i.test(url.trim());
}

/**
 * Computes CommonMark fenced code block states (` ``` ` / `~~~`) up to `maxLine`
 * so visible ranges always know whether they lie inside a fenced code block.
 */
export function computeFenceStates(
  lineCount: number,
  getLineText: (lineNumber: number) => string,
  maxLine = lineCount,
): Map<number, FenceLineInfo> {
  const states = new Map<number, FenceLineInfo>();
  const limit = Math.min(lineCount, maxLine);
  let activeFence: { char: '`' | '~'; length: number } | null = null;

  for (let ln = 1; ln <= limit; ln += 1) {
    const text = getLineText(ln);
    if (!activeFence) {
      const openMatch = OPEN_FENCE_RE.exec(text);
      if (openMatch) {
        const marker = openMatch[1];
        const info = openMatch[2] ?? '';
        const char = marker[0] as '`' | '~';
        // CommonMark: backtick fence info strings may not contain backticks
        if (char === '`' && info.includes('`')) {
          states.set(ln, { state: 'none' });
          continue;
        }
        activeFence = { char, length: marker.length };
        const lang = info.trim().split(/\s+/)[0] || undefined;
        states.set(ln, { state: 'fence_open', lang });
      } else {
        states.set(ln, { state: 'none' });
      }
    } else {
      const closeMatch = CLOSE_FENCE_RE.exec(text);
      if (
        closeMatch &&
        closeMatch[1][0] === activeFence.char &&
        closeMatch[1].length >= activeFence.length
      ) {
        states.set(ln, { state: 'fence_close' });
        activeFence = null;
      } else {
        states.set(ln, { state: 'fence_body' });
      }
    }
  }

  return states;
}

/**
 * Scans inline Markdown formatting tokens on a single line starting at `startOffset`.
 * Emits strictly non-overlapping, ascending tokens and skips inline code spans so
 * formatting syntax inside `` `...` `` is never misparsed.
 */
export function parseMarkdownInline(text: string, startOffset = 0): MarkdownInlineToken[] {
  const tokens: MarkdownInlineToken[] = [];
  const len = text.length;
  let i = startOffset;

  while (i < len) {
    const ch = text[i];

    // Escaped character: skip next character
    if (ch === '\\' && i + 1 < len) {
      i += 2;
      continue;
    }

    // Inline code span: `...` (supports multi-backtick spans)
    if (ch === '`') {
      let tickEnd = i;
      while (tickEnd < len && text[tickEnd] === '`') tickEnd += 1;
      const tickLen = tickEnd - i;
      const delim = '`'.repeat(tickLen);

      let searchFrom = tickEnd;
      let closeIdx = -1;
      while (searchFrom < len) {
        const candidate = text.indexOf(delim, searchFrom);
        if (candidate === -1) break;
        // Require exact backtick run length
        const beforeOk = candidate === 0 || text[candidate - 1] !== '`';
        const afterOk =
          candidate + tickLen >= len || text[candidate + tickLen] !== '`';
        if (beforeOk && afterOk) {
          closeIdx = candidate;
          break;
        }
        searchFrom = candidate + 1;
      }

      if (closeIdx > tickEnd) {
        tokens.push({
          kind: 'code',
          from: i,
          to: closeIdx + tickLen,
          contentFrom: tickEnd,
          contentTo: closeIdx,
        });
        i = closeIdx + tickLen;
        continue;
      }
      i = tickEnd;
      continue;
    }

    // Inline link: [label](url) (skip image syntax `![alt](src)`)
    if (ch === '[' && (i === 0 || text[i - 1] !== '!')) {
      let closeBracket = -1;
      for (let j = i + 1; j < len; j += 1) {
        if (text[j] === '\\') {
          j += 1;
          continue;
        }
        if (text[j] === '[') break;
        if (text[j] === ']') {
          closeBracket = j;
          break;
        }
      }
      if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        let closeParen = -1;
        let depth = 0;
        for (let j = closeBracket + 2; j < len; j += 1) {
          const c = text[j];
          if (c === '\\') {
            j += 1;
            continue;
          }
          if (c === ' ' || c === '\t') break;
          if (c === '(') {
            depth += 1;
          } else if (c === ')') {
            if (depth === 0) {
              closeParen = j;
              break;
            }
            depth -= 1;
          }
        }
        if (closeParen > closeBracket + 2) {
          const url = text.slice(closeBracket + 2, closeParen).trim();
          if (url.length > 0) {
            tokens.push({
              kind: 'link',
              from: i,
              to: closeParen + 1,
              labelFrom: i + 1,
              labelTo: closeBracket,
              url,
            });
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // Bold: **text** or __text__
    if ((ch === '*' && text[i + 1] === '*') || (ch === '_' && text[i + 1] === '_')) {
      const delim = ch + ch;
      const wordBoundOk = ch === '*' || !isWordChar(text[i - 1]);
      if (wordBoundOk && i + 2 < len && text[i + 2] !== ' ' && text[i + 2] !== '\t') {
        let searchFrom = i + 2;
        let closeIdx = -1;
        while (searchFrom < len) {
          const candidate = text.indexOf(delim, searchFrom);
          if (candidate === -1) break;
          const prevChar = text[candidate - 1];
          const afterChar = text[candidate + 2];
          const escaped = prevChar === '\\';
          const trailingBoundOk = ch === '*' || !isWordChar(afterChar);
          if (
            !escaped &&
            candidate > i + 2 &&
            prevChar !== ' ' &&
            prevChar !== '\t' &&
            trailingBoundOk
          ) {
            closeIdx = candidate;
            break;
          }
          searchFrom = candidate + 1;
        }
        if (closeIdx !== -1) {
          tokens.push({
            kind: 'bold',
            from: i,
            to: closeIdx + 2,
            contentFrom: i + 2,
            contentTo: closeIdx,
          });
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Strikethrough: ~~text~~
    if (ch === '~' && text[i + 1] === '~') {
      if (i + 2 < len && text[i + 2] !== ' ' && text[i + 2] !== '\t') {
        let searchFrom = i + 2;
        let closeIdx = -1;
        while (searchFrom < len) {
          const candidate = text.indexOf('~~', searchFrom);
          if (candidate === -1) break;
          const prevChar = text[candidate - 1];
          if (prevChar !== '\\' && candidate > i + 2 && prevChar !== ' ' && prevChar !== '\t') {
            closeIdx = candidate;
            break;
          }
          searchFrom = candidate + 1;
        }
        if (closeIdx !== -1) {
          tokens.push({
            kind: 'strike',
            from: i,
            to: closeIdx + 2,
            contentFrom: i + 2,
            contentTo: closeIdx,
          });
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // Italic: *text* or _text_
    if ((ch === '*' && text[i + 1] !== '*') || (ch === '_' && text[i + 1] !== '_')) {
      const wordBoundOk = ch === '*' || !isWordChar(text[i - 1]);
      if (wordBoundOk && i + 1 < len && text[i + 1] !== ' ' && text[i + 1] !== '\t') {
        let closeIdx = -1;
        for (let j = i + 1; j < len; j += 1) {
          if (text[j] === '\\') {
            j += 1;
            continue;
          }
          if (text[j] === ch && text[j + 1] !== ch && text[j - 1] !== ch) {
            const prevChar = text[j - 1];
            const afterChar = text[j + 1];
            const trailingBoundOk = ch === '*' || !isWordChar(afterChar);
            if (j > i + 1 && prevChar !== ' ' && prevChar !== '\t' && trailingBoundOk) {
              closeIdx = j;
              break;
            }
          }
        }
        if (closeIdx !== -1) {
          tokens.push({
            kind: 'italic',
            from: i,
            to: closeIdx + 1,
            contentFrom: i + 1,
            contentTo: closeIdx,
          });
          i = closeIdx + 1;
          continue;
        }
      }
    }

    i += 1;
  }

  return tokens;
}

/**
 * Parses a single Markdown line given its precomputed fence state.
 */
export function parseMarkdownLine(
  text: string,
  fenceInfo: FenceLineInfo = { state: 'none' },
): ParsedMarkdownLine {
  if (fenceInfo.state === 'fence_open' || fenceInfo.state === 'fence_close') {
    return {
      block: { kind: 'code_fence_marker', lang: fenceInfo.lang },
      inline: [],
    };
  }
  if (fenceInfo.state === 'fence_body') {
    return {
      block: { kind: 'code_fence_body' },
      inline: [],
    };
  }

  // Horizontal rule (must check before bullets since `---` and `***` start with `-`/`*`)
  if (HR_RE.test(text)) {
    return {
      block: { kind: 'hr', from: 0, to: text.length },
      inline: [],
    };
  }

  // ATX Headings (# .. ######)
  const headingMatch = HEADING_RE.exec(text);
  if (headingMatch) {
    const indentLen = headingMatch[1].length;
    const hashesLen = headingMatch[2].length as 1 | 2 | 3 | 4 | 5 | 6;
    const spaceLen = headingMatch[3].length;
    const markerTo = indentLen + hashesLen + spaceLen;
    return {
      block: {
        kind: 'heading',
        level: hashesLen,
        markerFrom: indentLen,
        markerTo,
      },
      inline: parseMarkdownInline(text, markerTo),
    };
  }

  // Blockquotes (> )
  const quoteMatch = BLOCKQUOTE_RE.exec(text);
  if (quoteMatch) {
    const indentLen = quoteMatch[1].length;
    const markerTo = indentLen + quoteMatch[2].length;
    return {
      block: {
        kind: 'blockquote',
        markerFrom: indentLen,
        markerTo,
      },
      inline: parseMarkdownInline(text, markerTo),
    };
  }

  // Task list checkboxes (- [ ] / - [x])
  const taskMatch = TASK_RE.exec(text);
  if (taskMatch) {
    const indentLen = taskMatch[1].length;
    const bracketOpen = text.indexOf('[', indentLen + 1);
    const checked = taskMatch[3] === 'x' || taskMatch[3] === 'X';
    const markerTo = bracketOpen + 3; // includes `]`
    return {
      block: {
        kind: 'task',
        markerFrom: indentLen,
        markerTo,
        checkCharOffset: bracketOpen + 1,
        checked,
      },
      inline: parseMarkdownInline(text, markerTo + taskMatch[4].length),
    };
  }

  // Unordered bullet (- / * / +)
  const bulletMatch = BULLET_RE.exec(text);
  if (bulletMatch) {
    const indentLen = bulletMatch[1].length;
    const markerTo = indentLen + 1;
    return {
      block: {
        kind: 'bullet',
        markerFrom: indentLen,
        markerTo,
      },
      inline: parseMarkdownInline(text, markerTo + bulletMatch[3].length),
    };
  }

  return {
    block: null,
    inline: parseMarkdownInline(text, 0),
  };
}

/**
 * Returns true if any active selection range overlaps `[lineFrom, lineTo]`.
 */
export function isLineTouchedBySelection(
  lineFrom: number,
  lineTo: number,
  selectionRanges: ReadonlyArray<{ from: number; to: number }>,
): boolean {
  for (const r of selectionRanges) {
    if (r.from <= lineTo && r.to >= lineFrom) {
      return true;
    }
  }
  return false;
}

class HrWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }

  override toDOM(): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'cx-md-hr-wrap';
    const hr = document.createElement('hr');
    hr.className = 'cx-md-hr';
    wrap.appendChild(hr);
    return wrap;
  }
}

class BulletWidget extends WidgetType {
  override eq(): boolean {
    return true;
  }

  override toDOM(): HTMLElement {
    const dot = document.createElement('span');
    dot.className = 'cx-md-bullet';
    dot.setAttribute('aria-hidden', 'true');
    dot.textContent = '•';
    return dot;
  }
}

class CodeFenceLangWidget extends WidgetType {
  constructor(private readonly lang: string) {
    super();
  }

  override eq(other: CodeFenceLangWidget): boolean {
    return this.lang === other.lang;
  }

  override toDOM(): HTMLElement {
    const badge = document.createElement('span');
    badge.className = 'cx-md-code-lang';
    badge.textContent = this.lang;
    return badge;
  }
}

class TaskCheckboxWidget extends WidgetType {
  constructor(
    private readonly checked: boolean,
    private readonly checkCharPos: number,
    private readonly editable: boolean,
  ) {
    super();
  }

  override eq(other: TaskCheckboxWidget): boolean {
    return (
      this.checked === other.checked &&
      this.checkCharPos === other.checkCharPos &&
      this.editable === other.editable
    );
  }

  override toDOM(view: EditorView): HTMLElement {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = this.checked;
    input.disabled = !this.editable;
    input.className = 'cx-md-checkbox';
    input.setAttribute(
      'aria-label',
      this.checked ? 'Mark task incomplete' : 'Mark task complete',
    );
    input.addEventListener('mousedown', (ev) => {
      // Prevent CM6 from placing the cursor on the checkbox line before toggle completes
      ev.preventDefault();
      ev.stopPropagation();
      if (!this.editable) return;
      const pos = this.checkCharPos;
      if (pos < 0 || pos + 1 > view.state.doc.length) return;
      const current = view.state.doc.sliceString(pos, pos + 1);
      if (current !== ' ' && current !== 'x' && current !== 'X') return;
      const next = current === ' ' ? 'x' : ' ';
      view.dispatch({
        changes: { from: pos, to: pos + 1, insert: next },
      });
    });
    return input;
  }

  override ignoreEvent(): boolean {
    return true;
  }
}

function buildDecorationsForVisibleRanges(
  state: EditorState,
  visibleRanges: ReadonlyArray<{ from: number; to: number }>,
  editable: boolean,
): DecorationSet {
  const doc: Text = state.doc;
  if (visibleRanges.length === 0) return Decoration.none;

  let maxVisibleLine = 1;
  for (const r of visibleRanges) {
    const endLn = doc.lineAt(Math.min(r.to, doc.length)).number;
    if (endLn > maxVisibleLine) maxVisibleLine = endLn;
  }

  const fenceStates = computeFenceStates(
    doc.lines,
    (ln) => doc.line(ln).text,
    maxVisibleLine,
  );
  const selectionRanges = state.selection.ranges;
  const decos: Range<Decoration>[] = [];
  const visitedLines = new Set<number>();

  for (const range of visibleRanges) {
    let ln = doc.lineAt(Math.max(0, range.from)).number;
    const endLn = doc.lineAt(Math.min(range.to, doc.length)).number;

    while (ln <= endLn) {
      if (visitedLines.has(ln)) {
        ln += 1;
        continue;
      }
      visitedLines.add(ln);

      const line = doc.line(ln);
      const active = isLineTouchedBySelection(line.from, line.to, selectionRanges);
      const fenceInfo = fenceStates.get(ln) ?? { state: 'none' };
      const parsed = parseMarkdownLine(line.text, fenceInfo);

      if (parsed.block) {
        switch (parsed.block.kind) {
          case 'code_fence_marker': {
            decos.push(
              Decoration.line({
                class: active
                  ? 'cx-md-code-block cx-md-code-fence-active'
                  : 'cx-md-code-block cx-md-code-fence-hidden',
              }).range(line.from),
            );
            if (!active && line.to > line.from) {
              decos.push(
                Decoration.replace(
                  parsed.block.lang
                    ? { widget: new CodeFenceLangWidget(parsed.block.lang) }
                    : {},
                ).range(line.from, line.to),
              );
            }
            break;
          }
          case 'code_fence_body': {
            decos.push(Decoration.line({ class: 'cx-md-code-block' }).range(line.from));
            break;
          }
          case 'hr': {
            if (!active && line.to > line.from) {
              decos.push(
                Decoration.replace({ widget: new HrWidget() }).range(line.from, line.to),
              );
            }
            break;
          }
          case 'heading': {
            decos.push(
              Decoration.line({ class: `cx-md-heading cx-md-h${parsed.block.level}` }).range(
                line.from,
              ),
            );
            if (!active && parsed.block.markerTo > parsed.block.markerFrom) {
              decos.push(
                Decoration.replace({}).range(
                  line.from + parsed.block.markerFrom,
                  line.from + parsed.block.markerTo,
                ),
              );
            }
            break;
          }
          case 'blockquote': {
            decos.push(Decoration.line({ class: 'cx-md-blockquote' }).range(line.from));
            if (!active && parsed.block.markerTo > parsed.block.markerFrom) {
              decos.push(
                Decoration.replace({}).range(
                  line.from + parsed.block.markerFrom,
                  line.from + parsed.block.markerTo,
                ),
              );
            }
            break;
          }
          case 'task': {
            if (parsed.block.checked) {
              decos.push(Decoration.line({ class: 'cx-md-task-done' }).range(line.from));
            }
            if (!active && parsed.block.markerTo > parsed.block.markerFrom) {
              decos.push(
                Decoration.replace({
                  widget: new TaskCheckboxWidget(
                    parsed.block.checked,
                    line.from + parsed.block.checkCharOffset,
                    editable,
                  ),
                }).range(
                  line.from + parsed.block.markerFrom,
                  line.from + parsed.block.markerTo,
                ),
              );
            }
            break;
          }
          case 'bullet': {
            if (!active && parsed.block.markerTo > parsed.block.markerFrom) {
              decos.push(
                Decoration.replace({ widget: new BulletWidget() }).range(
                  line.from + parsed.block.markerFrom,
                  line.from + parsed.block.markerTo,
                ),
              );
            }
            break;
          }
        }
      }

      if (!active && parsed.inline.length > 0) {
        for (const tok of parsed.inline) {
          const absFrom = line.from + tok.from;
          const absTo = line.from + tok.to;
          if (tok.kind === 'link') {
            const absLabelFrom = line.from + tok.labelFrom;
            const absLabelTo = line.from + tok.labelTo;
            decos.push(Decoration.replace({}).range(absFrom, absLabelFrom));
            decos.push(
              Decoration.mark({
                class: 'cx-md-link',
                attributes: {
                  'data-md-href': tok.url,
                  title: isSafeMarkdownLinkUrl(tok.url)
                    ? `${tok.url} (Ctrl/Cmd+Click to open)`
                    : tok.url,
                },
              }).range(absLabelFrom, absLabelTo),
            );
            decos.push(Decoration.replace({}).range(absLabelTo, absTo));
          } else {
            const absContentFrom = line.from + tok.contentFrom;
            const absContentTo = line.from + tok.contentTo;
            const cls =
              tok.kind === 'code'
                ? 'cx-md-inline-code'
                : tok.kind === 'bold'
                  ? 'cx-md-bold'
                  : tok.kind === 'italic'
                    ? 'cx-md-italic'
                    : 'cx-md-strike';
            decos.push(Decoration.replace({}).range(absFrom, absContentFrom));
            decos.push(Decoration.mark({ class: cls }).range(absContentFrom, absContentTo));
            decos.push(Decoration.replace({}).range(absContentTo, absTo));
          }
        }
      }

      ln += 1;
    }
  }

  return Decoration.set(decos, true);
}

/**
 * Zero-dependency Obsidian-style Markdown Live Preview extension for CodeMirror 6.
 * Operates strictly on `view.visibleRanges` and reveals raw Markdown syntax on
 * any line touched by the active selection.
 */
export function buildMarkdownLivePreviewExtension(
  options: MarkdownLivePreviewOptions,
): Extension {
  const { editable } = options;

  const livePreviewPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;

      constructor(view: EditorView) {
        this.decorations = buildDecorationsForVisibleRanges(
          view.state,
          view.visibleRanges,
          editable,
        );
      }

      update(update: ViewUpdate): void {
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          this.decorations = buildDecorationsForVisibleRanges(
            update.state,
            update.view.visibleRanges,
            editable,
          );
        }
      }
    },
    {
      decorations: (plugin) => plugin.decorations,
    },
  );

  const linkClickHandler = EditorView.domEventHandlers({
    click: (event) => {
      if (!event.ctrlKey && !event.metaKey) return false;
      const target = event.target as HTMLElement | null;
      const linkEl = target?.closest('[data-md-href]') as HTMLElement | null;
      const href = linkEl?.getAttribute('data-md-href');
      if (href && isSafeMarkdownLinkUrl(href)) {
        event.preventDefault();
        window.open(href, '_blank', 'noopener,noreferrer');
        return true;
      }
      return false;
    },
  });

  return [
    EditorView.editorAttributes.of({ class: 'cx-md-live-editor' }),
    livePreviewPlugin,
    linkClickHandler,
  ];
}
