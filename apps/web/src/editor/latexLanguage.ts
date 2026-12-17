import {
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
  type StringStream,
} from '@codemirror/language';
import { EditorView, keymap } from '@codemirror/view';
import { Prec, type Extension } from '@codemirror/state';
import { tags } from '@lezer/highlight';
import {
  closeBrackets,
  closeBracketsKeymap,
  snippet,
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
import type { DocumentFile } from '@colatex/shared';
import { THEME_PRESETS, clampEditorFontSize, type ThemeDefinition } from '../stores/themes';

interface LatexParserState {
  inMath: boolean;
  mathDelim: '$' | '$$' | null;
}

/**
 * Lightweight, zero-dependency LaTeX/BibTeX StreamLanguage tokenizer
 * for immediate Day-1 syntax highlighting (works offline & in any browser).
 */
export const latexStreamLanguage = StreamLanguage.define<LatexParserState>({
  startState: () => ({ inMath: false, mathDelim: null }),
  token(stream: StringStream, state: LatexParserState): string | null {
    if (stream.eatSpace()) return null;

    // Comment `% ...`
    if (stream.peek() === '%') {
      stream.skipToEnd();
      return 'comment';
    }

    // Escaped characters
    if (stream.match(/^\\[^A-Za-z@]/)) {
      return 'escape';
    }

    // Math delimiters
    if (stream.match('$$')) {
      if (state.inMath && state.mathDelim === '$$') {
        state.inMath = false;
        state.mathDelim = null;
      } else if (!state.inMath) {
        state.inMath = true;
        state.mathDelim = '$$';
      }
      return 'meta';
    }
    if (stream.eat('$')) {
      if (state.inMath && state.mathDelim === '$') {
        state.inMath = false;
        state.mathDelim = null;
      } else if (!state.inMath) {
        state.inMath = true;
        state.mathDelim = '$';
      }
      return 'meta';
    }

    // Sectioning & structural commands
    if (
      stream.match(
        /^\\(?:documentclass|usepackage|part|chapter|section|subsection|subsubsection|paragraph|begin|end|title|author|date|maketitle|bibliography|bibliographystyle|input|include)\*?/,
      )
    ) {
      return 'keyword';
    }

    // Citations and references
    if (
      stream.match(
        /^\\(?:cite[a-z]*|parencite|textcite|autocite|nocite|ref|eqref|autoref|cref|Cref|pageref|label)\*?/,
      )
    ) {
      return 'link';
    }

    // General LaTeX command
    if (stream.match(/^\\[A-Za-z@]+\*?/)) {
      return state.inMath ? 'variableName' : 'tagName';
    }

    // BibTeX entry header (@article, @inproceedings, etc.)
    if (stream.sol() && stream.match(/^@[A-Za-z]+/)) {
      return 'keyword';
    }

    // Braces and brackets
    if (stream.match(/^[{}[\]]/)) {
      return 'bracket';
    }

    // Numbers
    if (stream.match(/^\d+(?:\.\d+)?/)) {
      return 'number';
    }

    // Math content
    if (state.inMath) {
      stream.next();
      return 'string';
    }

    stream.next();
    return null;
  },
  languageData: {
    closeBrackets: { brackets: ['(', '[', '{'] },
    commentTokens: { line: '%' },
  },
});

export function createLatexThemeExtensions(
  theme: ThemeDefinition,
  editorFontSize: number,
): Extension {
  const safeFont = clampEditorFontSize(editorFontSize);
  const cmTheme = EditorView.theme(
    {
      '&': {
        backgroundColor: theme.colors.editorBg,
        color: theme.colors.editorFg,
        fontSize: `${safeFont}px`,
      },
      '.cm-content': {
        caretColor: theme.colors.accent,
      },
      '.cm-cursor, .cm-dropCursor': {
        borderLeftColor: theme.colors.accent,
      },
      '.cm-gutters': {
        backgroundColor: theme.colors.editorGutter,
        color: theme.colors.textMuted,
        borderRight: `1px solid ${theme.colors.border}`,
      },
      '.cm-activeLine': {
        backgroundColor: theme.colors.editorActiveLine,
      },
      '.cm-activeLineGutter': {
        backgroundColor: theme.colors.editorActiveLine,
        color: theme.colors.accent,
      },
      '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground':
        {
          backgroundColor:
            theme.appearance === 'dark'
              ? 'rgba(99, 102, 241, 0.30)'
              : 'rgba(79, 70, 229, 0.18)',
        },
      '.cm-line::selection, .cm-line > span::selection': {
        backgroundColor: 'transparent !important',
      },
      '.cm-tooltip': {
        backgroundColor: theme.colors.surface,
        color: theme.colors.text,
        border: `1px solid ${theme.colors.borderStrong}`,
      },
    },
    { dark: theme.appearance === 'dark' },
  );

  const highlight = HighlightStyle.define([
    { tag: tags.keyword, color: theme.syntax.section, fontWeight: '600' },
    { tag: tags.tagName, color: theme.syntax.command },
    { tag: tags.link, color: theme.syntax.link, fontWeight: '500' },
    { tag: tags.comment, color: theme.syntax.comment, fontStyle: 'italic' },
    { tag: tags.string, color: theme.syntax.string },
    { tag: tags.meta, color: theme.syntax.math, fontWeight: '600' },
    { tag: tags.variableName, color: theme.syntax.math },
    { tag: tags.bracket, color: theme.syntax.brace },
    { tag: tags.number, color: theme.syntax.number },
    { tag: tags.escape, color: theme.syntax.escape },
  ]);

  return [cmTheme, syntaxHighlighting(highlight)];
}

export const academicHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: THEME_PRESETS.light.syntax.section, fontWeight: '600' },
  { tag: tags.tagName, color: THEME_PRESETS.light.syntax.command },
  { tag: tags.link, color: THEME_PRESETS.light.syntax.link, fontWeight: '500' },
  { tag: tags.comment, color: THEME_PRESETS.light.syntax.comment, fontStyle: 'italic' },
  { tag: tags.string, color: THEME_PRESETS.light.syntax.string },
  { tag: tags.meta, color: THEME_PRESETS.light.syntax.math, fontWeight: '600' },
  { tag: tags.variableName, color: THEME_PRESETS.light.syntax.math },
  { tag: tags.bracket, color: THEME_PRESETS.light.syntax.brace },
  { tag: tags.number, color: THEME_PRESETS.light.syntax.number },
  { tag: tags.escape, color: THEME_PRESETS.light.syntax.escape },
]);

export const latexLanguageSupport: Extension = [
  latexStreamLanguage,
  closeBrackets(),
  keymap.of(closeBracketsKeymap),
  EditorView.updateListener.of((update) => {
    if (!update.docChanged) return;
    const isTyped = update.transactions.some((tr) => tr.isUserEvent('input.type'));
    if (!isTyped) return;
    const head = update.state.selection.main.head;
    const line = update.state.doc.lineAt(head);
    const before = line.text.slice(0, head - line.from);
    if (
      /\\(?:cite[a-z]*|parencite|textcite|autocite|nocite)\*?\{(?:[^}]*,)?\s*$/.test(before) ||
      /\\(?:ref|eqref|autoref|cref|Cref|pageref|begin|textcolor|color|colorbox|input|include|bibliography)\{$/.test(
        before,
      ) ||
      /\\includegraphics(?:\[[^\]]*\])?\{$/.test(before)
    ) {
      startCompletion(update.view);
    }
  }),
];

// ---- Smart Math Delimiter Auto-Closing (`$...$` / `$$...$$` / `\$` safety) ----

function isPrecededByUnescapedBackslash(doc: string, pos: number): boolean {
  let count = 0;
  let i = pos - 1;
  while (i >= 0 && doc[i] === '\\') {
    count += 1;
    i -= 1;
  }
  return count % 2 === 1;
}

export interface MathDollarEdit {
  from: number;
  to: number;
  insert: string;
  cursor: number;
}

/**
 * Pure helper computing smart Overleaf-style `$` / `$$` auto-closing, selection wrapping,
 * and closing-delimiter skip-over while safely ignoring escaped `\$`.
 */
export function computeMathDollarEdit(
  doc: string,
  from: number,
  to: number,
): MathDollarEdit | null {
  if (isPrecededByUnescapedBackslash(doc, from)) {
    return null;
  }

  // Wrap active selection in $selection$
  if (from !== to) {
    const selected = doc.slice(from, to);
    const wrapped = `$${selected}$`;
    return {
      from,
      to,
      insert: wrapped,
      cursor: from + wrapped.length,
    };
  }

  const prev1 = from > 0 ? doc[from - 1] : '';
  const next1 = from < doc.length ? doc[from] : '';
  const prev2 = from >= 2 ? doc.slice(from - 2, from) : '';
  const next2 = from + 2 <= doc.length ? doc.slice(from, from + 2) : '';

  // Upgrade empty `$|$` -> display math `$$|$$`
  if (
    prev1 === '$' &&
    next1 === '$' &&
    prev2 !== '$$' &&
    next2 !== '$$' &&
    !isPrecededByUnescapedBackslash(doc, from - 1)
  ) {
    return {
      from,
      to: from,
      insert: '$$',
      cursor: from + 1,
    };
  }

  // Skip over closing `$` when cursor sits right before it (e.g., `$x|$` -> `$x$|`)
  if (next1 === '$') {
    return {
      from,
      to: from,
      insert: '',
      cursor: from + 1,
    };
  }

  // Insert inline math pair `$|$`
  return {
    from,
    to: from,
    insert: '$$',
    cursor: from + 1,
  };
}

export interface MathDollarBackspaceEdit {
  from: number;
  to: number;
  cursor: number;
}

/**
 * Pure helper handling Backspace inside empty `$|$` (deletes both `$`) and `$$|$$`
 * (reverts cleanly to `$|$`).
 */
export function computeMathDollarBackspace(
  doc: string,
  from: number,
  to: number,
): MathDollarBackspaceEdit | null {
  if (from !== to || from < 1 || from >= doc.length) {
    return null;
  }

  // Inside empty `$$|$$` -> delete inner pair (`$|$`)
  if (
    from >= 2 &&
    from + 2 <= doc.length &&
    doc.slice(from - 2, from) === '$$' &&
    doc.slice(from, from + 2) === '$$' &&
    !isPrecededByUnescapedBackslash(doc, from - 2)
  ) {
    return {
      from: from - 1,
      to: from + 1,
      cursor: from - 1,
    };
  }

  // Inside empty `$|$` -> delete both `$`
  if (
    doc[from - 1] === '$' &&
    doc[from] === '$' &&
    !isPrecededByUnescapedBackslash(doc, from - 1)
  ) {
    return {
      from: from - 1,
      to: from + 1,
      cursor: from - 1,
    };
  }

  return null;
}

/**
 * CodeMirror 6 extension providing Overleaf-grade `$` / `$$` smart pairing & Backspace handling.
 * Respects Suggesting mode when `isDisabled` returns true so Track Changes remain intact.
 */
export function createLatexMathPairExtension(isDisabled?: () => boolean): Extension {
  const inputHandler = EditorView.inputHandler.of((view, from, to, text) => {
    if (text !== '$' || view.state.readOnly || isDisabled?.()) return false;
    const docLen = view.state.doc.length;
    const windowStart = Math.max(0, from - 32);
    const windowEnd = Math.min(docLen, to + 8);
    const slice = view.state.sliceDoc(windowStart, windowEnd);
    const edit = computeMathDollarEdit(slice, from - windowStart, to - windowStart);
    if (!edit) return false;
    const absFrom = edit.from + windowStart;
    const absTo = edit.to + windowStart;
    const absCursor = edit.cursor + windowStart;
    if (edit.insert === '' && absFrom === absTo) {
      view.dispatch({
        selection: { anchor: absCursor },
        userEvent: 'input.type',
      });
      return true;
    }
    view.dispatch({
      changes: { from: absFrom, to: absTo, insert: edit.insert },
      selection: { anchor: absCursor },
      userEvent: 'input.type',
    });
    return true;
  });

  const backspaceKeymap = Prec.high(
    keymap.of([
      {
        key: 'Backspace',
        run: (view) => {
          if (view.state.readOnly || isDisabled?.()) return false;
          const main = view.state.selection.main;
          if (main.from !== main.to) return false;
          const docLen = view.state.doc.length;
          const windowStart = Math.max(0, main.from - 32);
          const windowEnd = Math.min(docLen, main.to + 8);
          const slice = view.state.sliceDoc(windowStart, windowEnd);
          const edit = computeMathDollarBackspace(
            slice,
            main.from - windowStart,
            main.to - windowStart,
          );
          if (!edit) return false;
          view.dispatch({
            changes: {
              from: edit.from + windowStart,
              to: edit.to + windowStart,
              insert: '',
            },
            selection: { anchor: edit.cursor + windowStart },
            userEvent: 'delete.backward',
          });
          return true;
        },
      },
    ]),
  );

  return [inputHandler, backspaceKeymap];
}

// ---- Context-Aware Palettes, Environments & Rich Command Dictionary ----

export const XCOLOR_NAMES: readonly string[] = [
  'blue',
  'red',
  'green',
  'orange',
  'purple',
  'violet',
  'teal',
  'cyan',
  'magenta',
  'brown',
  'gray',
  'darkgray',
  'lightgray',
  'black',
  'white',
  'olive',
  'pink',
  'yellow',
  'lime',
];

export const COMMON_ENVIRONMENTS: readonly string[] = [
  'equation',
  'equation*',
  'align',
  'align*',
  'gather',
  'gather*',
  'multline',
  'multline*',
  'flalign',
  'flalign*',
  'cases',
  'pmatrix',
  'bmatrix',
  'vmatrix',
  'matrix',
  'split',
  'figure',
  'figure*',
  'subfigure',
  'minipage',
  'table',
  'table*',
  'tabular',
  'tabularx',
  'longtable',
  'itemize',
  'enumerate',
  'description',
  'abstract',
  'theorem',
  'lemma',
  'proposition',
  'corollary',
  'proof',
  'definition',
  'remark',
  'example',
  'algorithm',
  'algorithmic',
  'verbatim',
  'lstlisting',
  'minted',
  'quote',
  'center',
  'tikzpicture',
  'frame',
];

function applyBracedCommand(
  beforeCursor: string,
  afterCursor = '}',
  triggerNextCompletion = false,
): (view: EditorView, completion: Completion, from: number, to: number) => void {
  return (view, _completion, from, to) => {
    if (view.state.readOnly) return;
    const hasTrailingBrace =
      afterCursor.endsWith('}') && view.state.sliceDoc(to, to + 1) === '}';
    const replaceTo = hasTrailingBrace ? to + 1 : to;
    const insert = `${beforeCursor}${afterCursor}`;
    view.dispatch({
      changes: { from, to: replaceTo, insert },
      selection: { anchor: from + beforeCursor.length },
    });
    if (triggerNextCompletion) {
      startCompletion(view);
    }
  };
}

function applyTabSnippet(
  template: string,
  triggerNextCompletion = false,
): (view: EditorView, completion: Completion, from: number, to: number) => void {
  const runSnippet = snippet(template);
  return (view, completion, from, to) => {
    if (view.state.readOnly) return;
    const hasTrailingBrace =
      template.endsWith('}') && view.state.sliceDoc(to, to + 1) === '}';
    const replaceTo = hasTrailingBrace ? to + 1 : to;
    runSnippet(view, completion, from, replaceTo);
    if (triggerNextCompletion) {
      startCompletion(view);
    }
  };
}

function applySnippet(
  beforeCursor: string,
  afterCursor: string,
): (view: EditorView, completion: Completion, from: number, to: number) => void {
  return (view, _completion, from, to) => {
    if (view.state.readOnly) return;
    const insert = `${beforeCursor}${afterCursor}`;
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: from + beforeCursor.length },
    });
  };
}

export function applyBeginEnvironment(
  env: string,
): (view: EditorView, completion: Completion, from: number, to: number) => void {
  return (view, _completion, applyFrom, applyTo) => {
    if (view.state.readOnly) return;
    const hasClosingBrace = view.state.sliceDoc(applyTo, applyTo + 1) === '}';
    const replaceTo = hasClosingBrace ? applyTo + 1 : applyTo;
    const bodyPrefix =
      env === 'itemize' || env === 'enumerate' || env === 'description' ? '  \\item ' : '  ';
    const beforeCursor = `${env}}\n${bodyPrefix}`;
    const insert = `${beforeCursor}\n\\end{${env}}`;
    view.dispatch({
      changes: { from: applyFrom, to: replaceTo, insert },
      selection: { anchor: applyFrom + beforeCursor.length },
    });
  };
}

function braced(
  label: string,
  detail: string,
  type: Completion['type'] = 'function',
  triggerNextCompletion = false,
): Completion {
  return {
    label,
    type,
    detail,
    apply: applyBracedCommand(`${label}{`, '}', triggerNextCompletion),
  };
}

function symbol(label: string, detail: string, type: Completion['type'] = 'constant'): Completion {
  return { label, type, detail };
}

export const COMMON_COMMANDS: readonly Completion[] = [
  // Colors (xcolor) — triggers color palette completion inside first argument
  {
    label: '\\textcolor',
    type: 'function',
    detail: 'Colored text \\textcolor{color}{text}',
    apply: applyTabSnippet('\\textcolor{${1}}{${2}}', true),
  },
  braced('\\color', 'Set text color', 'function', true),
  {
    label: '\\colorbox',
    type: 'function',
    detail: 'Colored box \\colorbox{color}{text}',
    apply: applyTabSnippet('\\colorbox{${1}}{${2}}', true),
  },
  {
    label: '\\definecolor',
    type: 'keyword',
    detail: 'Define custom color',
    apply: applyTabSnippet('\\definecolor{${1}}{${2:RGB}}{${3}}'),
  },

  // Text formatting
  braced('\\textbf', 'Bold text'),
  braced('\\textit', 'Italic text'),
  braced('\\emph', 'Emphasized text'),
  braced('\\texttt', 'Monospace text'),
  braced('\\textsc', 'Small caps text'),
  braced('\\textrm', 'Roman text'),
  braced('\\textsf', 'Sans-serif text'),
  braced('\\underline', 'Underlined text'),
  braced('\\text', 'Text inside math mode'),
  braced('\\footnote', 'Footnote'),
  braced('\\url', 'Formatted URL'),
  {
    label: '\\href',
    type: 'function',
    detail: 'Hyperlink \\href{url}{text}',
    apply: applyTabSnippet('\\href{${1}}{${2}}'),
  },
  braced('\\sout', 'Strikethrough text (ulem)'),
  braced('\\todo', 'Inline TODO note'),

  // Sectioning & document structure
  braced('\\section', 'Section heading', 'keyword'),
  braced('\\section*', 'Unnumbered section', 'keyword'),
  braced('\\subsection', 'Subsection heading', 'keyword'),
  braced('\\subsection*', 'Unnumbered subsection', 'keyword'),
  braced('\\subsubsection', 'Subsubsection heading', 'keyword'),
  braced('\\paragraph', 'Paragraph heading', 'keyword'),
  symbol('\\appendix', 'Begin appendix section', 'keyword'),
  braced('\\title', 'Document title', 'keyword'),
  braced('\\author', 'Document author(s)', 'keyword'),
  braced('\\date', 'Document date', 'keyword'),
  symbol('\\maketitle', 'Render document title', 'keyword'),
  symbol('\\tableofcontents', 'Insert table of contents', 'keyword'),
  braced('\\documentclass', 'Document class', 'keyword'),
  braced('\\usepackage', 'Load LaTeX package', 'keyword'),
  braced('\\input', 'Include .tex file inline', 'keyword', true),
  braced('\\include', 'Include .tex chapter', 'keyword', true),
  braced('\\bibliography', 'BibTeX bibliography file(s)', 'keyword', true),
  braced('\\bibliographystyle', 'Bibliography style', 'keyword'),
  {
    label: '\\newcommand',
    type: 'keyword',
    detail: 'Define macro \\newcommand{\\cmd}[n]{body}',
    apply: applyTabSnippet('\\newcommand{\\${1}}[${2:1}]{${3}}'),
  },
  {
    label: '\\renewcommand',
    type: 'keyword',
    detail: 'Redefine macro',
    apply: applyTabSnippet('\\renewcommand{\\${1}}[${2:1}]{${3}}'),
  },
  {
    label: '\\DeclareMathOperator',
    type: 'keyword',
    detail: 'Declare math operator',
    apply: applyTabSnippet('\\DeclareMathOperator{\\${1}}{${2}}'),
  },
  braced('\\begin', 'Begin environment', 'keyword', true),

  // Citations, references & labels (chain project-aware completion immediately)
  braced('\\cite', 'Bibliography citation', 'function', true),
  braced('\\citep', 'Parenthetical citation (natbib)', 'function', true),
  braced('\\citet', 'Textual citation (natbib)', 'function', true),
  braced('\\citeauthor', 'Citation author name', 'function', true),
  braced('\\citeyear', 'Citation year', 'function', true),
  braced('\\parencite', 'Parenthetical citation (biblatex)', 'function', true),
  braced('\\textcite', 'Textual citation (biblatex)', 'function', true),
  braced('\\autocite', 'Auto citation (biblatex)', 'function', true),
  braced('\\nocite', 'Include uncited BibTeX key', 'function', true),
  braced('\\ref', 'Cross-reference', 'function', true),
  braced('\\eqref', 'Equation reference', 'function', true),
  braced('\\autoref', 'Auto-labeled reference', 'function', true),
  braced('\\cref', 'Cleveref reference', 'function', true),
  braced('\\Cref', 'Capitalized cleveref reference', 'function', true),
  braced('\\pageref', 'Page reference', 'function', true),
  braced('\\label', 'Anchor label', 'function'),

  // Math fonts & accents
  braced('\\mathrm', 'Math roman font'),
  braced('\\mathbf', 'Math bold font'),
  braced('\\mathcal', 'Math calligraphic font'),
  braced('\\mathbb', 'Blackboard bold font'),
  braced('\\mathfrak', 'Fraktur math font'),
  braced('\\mathscr', 'Script math font'),
  braced('\\mathsf', 'Math sans-serif font'),
  braced('\\mathtt', 'Math typewriter font'),
  braced('\\boldsymbol', 'Bold math symbol'),
  braced('\\bm', 'Bold math symbol (bm)'),
  braced('\\hat', 'Hat accent'),
  braced('\\tilde', 'Tilde accent'),
  braced('\\bar', 'Bar accent'),
  braced('\\vec', 'Vector arrow accent'),
  braced('\\dot', 'Time-derivative dot'),
  braced('\\ddot', 'Double-dot accent'),
  braced('\\overline', 'Overline'),
  braced('\\widehat', 'Wide hat accent'),
  braced('\\widetilde', 'Wide tilde accent'),
  braced('\\overbrace', 'Overbrace'),
  braced('\\underbrace', 'Underbrace'),

  // Math operators & constructs
  {
    label: '\\frac',
    type: 'function',
    detail: 'Fraction \\frac{num}{den}',
    apply: applyTabSnippet('\\frac{${1}}{${2}}'),
  },
  {
    label: '\\dfrac',
    type: 'function',
    detail: 'Display-style fraction',
    apply: applyTabSnippet('\\dfrac{${1}}{${2}}'),
  },
  {
    label: '\\tfrac',
    type: 'function',
    detail: 'Text-style fraction',
    apply: applyTabSnippet('\\tfrac{${1}}{${2}}'),
  },
  braced('\\sqrt', 'Square root'),
  symbol('\\sum', 'Summation'),
  symbol('\\prod', 'Product'),
  symbol('\\int', 'Integral'),
  symbol('\\iint', 'Double integral'),
  symbol('\\oint', 'Contour integral'),
  symbol('\\lim', 'Limit'),
  symbol('\\sup', 'Supremum'),
  symbol('\\inf', 'Infimum'),
  symbol('\\max', 'Maximum'),
  symbol('\\min', 'Minimum'),
  symbol('\\arg', 'Argument'),
  symbol('\\log', 'Logarithm'),
  symbol('\\exp', 'Exponential'),
  symbol('\\sin', 'Sine'),
  symbol('\\cos', 'Cosine'),
  symbol('\\tan', 'Tangent'),
  symbol('\\det', 'Determinant'),
  symbol('\\dim', 'Dimension'),
  symbol('\\ker', 'Kernel'),
  symbol('\\Pr', 'Probability'),
  symbol('\\mathbb{E}', 'Expectation'),
  symbol('\\mathbb{R}', 'Real numbers'),
  symbol('\\mathbb{N}', 'Natural numbers'),
  symbol('\\mathbb{Z}', 'Integers'),
  {
    label: '\\left(',
    type: 'function',
    detail: 'Auto-sized parentheses',
    apply: applySnippet('\\left( ', ' \\right)'),
  },
  {
    label: '\\left[',
    type: 'function',
    detail: 'Auto-sized brackets',
    apply: applySnippet('\\left[ ', ' \\right]'),
  },
  {
    label: '\\left\\{',
    type: 'function',
    detail: 'Auto-sized braces',
    apply: applySnippet('\\left\\{ ', ' \\right\\}'),
  },
  {
    label: '\\left|',
    type: 'function',
    detail: 'Auto-sized vertical bars',
    apply: applySnippet('\\left| ', ' \\right|'),
  },
  {
    label: '\\binom',
    type: 'function',
    detail: 'Binomial coefficient \\binom{n}{k}',
    apply: applyTabSnippet('\\binom{${1}}{${2}}'),
  },
  braced('\\operatorname', 'Inline math operator name'),

  // Relations, arrows & logic
  symbol('\\approx', 'Approximately equal ≈'),
  symbol('\\equiv', 'Equivalent ≡'),
  symbol('\\sim', 'Similar ~'),
  symbol('\\simeq', 'Asymptotically equal ≃'),
  symbol('\\cong', 'Congruent ≅'),
  symbol('\\propto', 'Proportional ∝'),
  symbol('\\neq', 'Not equal ≠'),
  symbol('\\leq', 'Less than or equal ≤'),
  symbol('\\geq', 'Greater than or equal ≥'),
  symbol('\\ll', 'Much less than ≪'),
  symbol('\\gg', 'Much greater than ≫'),
  symbol('\\in', 'Element of ∈'),
  symbol('\\notin', 'Not element of ∉'),
  symbol('\\subset', 'Subset ⊂'),
  symbol('\\subseteq', 'Subset or equal ⊆'),
  symbol('\\supset', 'Superset ⊃'),
  symbol('\\supseteq', 'Superset or equal ⊇'),
  symbol('\\cup', 'Union ∪'),
  symbol('\\cap', 'Intersection ∩'),
  symbol('\\setminus', 'Set difference ∖'),
  symbol('\\emptyset', 'Empty set ∅'),
  symbol('\\times', 'Cross / times ×'),
  symbol('\\cdot', 'Center dot ·'),
  symbol('\\circ', 'Composition ∘'),
  symbol('\\otimes', 'Tensor product ⊗'),
  symbol('\\oplus', 'Direct sum ⊕'),
  symbol('\\pm', 'Plus-minus ±'),
  symbol('\\mp', 'Minus-plus ∓'),
  symbol('\\infty', 'Infinity ∞'),
  symbol('\\nabla', 'Nabla / gradient ∇'),
  symbol('\\partial', 'Partial derivative ∂'),
  symbol('\\forall', 'For all ∀'),
  symbol('\\exists', 'Exists ∃'),
  symbol('\\neg', 'Logical negation ¬'),
  symbol('\\land', 'Logical AND ∧'),
  symbol('\\lor', 'Logical OR ∨'),
  symbol('\\to', 'Right arrow →'),
  symbol('\\rightarrow', 'Right arrow →'),
  symbol('\\leftarrow', 'Left arrow ←'),
  symbol('\\leftrightarrow', 'Left-right arrow ↔'),
  symbol('\\Rightarrow', 'Implies ⇒'),
  symbol('\\Leftarrow', 'Implied by ⇐'),
  symbol('\\Leftrightarrow', 'If and only if ⇔'),
  symbol('\\mapsto', 'Maps to ↦'),
  symbol('\\ldots', 'Lower ellipsis …'),
  symbol('\\cdots', 'Center ellipsis ⋯'),
  symbol('\\vdots', 'Vertical ellipsis ⋮'),
  symbol('\\ddots', 'Diagonal ellipsis ⋱'),
  symbol('\\quad', '1em horizontal space'),
  symbol('\\qquad', '2em horizontal space'),

  // Greek letters (lowercase + variants + uppercase)
  symbol('\\alpha', 'Greek α'),
  symbol('\\beta', 'Greek β'),
  symbol('\\gamma', 'Greek γ'),
  symbol('\\delta', 'Greek δ'),
  symbol('\\epsilon', 'Greek ϵ'),
  symbol('\\varepsilon', 'Greek ε'),
  symbol('\\zeta', 'Greek ζ'),
  symbol('\\eta', 'Greek η'),
  symbol('\\theta', 'Greek θ'),
  symbol('\\vartheta', 'Greek ϑ'),
  symbol('\\iota', 'Greek ι'),
  symbol('\\kappa', 'Greek κ'),
  symbol('\\lambda', 'Greek λ'),
  symbol('\\mu', 'Greek μ'),
  symbol('\\nu', 'Greek ν'),
  symbol('\\xi', 'Greek ξ'),
  symbol('\\pi', 'Greek π'),
  symbol('\\rho', 'Greek ρ'),
  symbol('\\sigma', 'Greek σ'),
  symbol('\\tau', 'Greek τ'),
  symbol('\\upsilon', 'Greek υ'),
  symbol('\\phi', 'Greek ϕ'),
  symbol('\\varphi', 'Greek φ'),
  symbol('\\chi', 'Greek χ'),
  symbol('\\psi', 'Greek ψ'),
  symbol('\\omega', 'Greek ω'),
  symbol('\\Gamma', 'Greek Γ'),
  symbol('\\Delta', 'Greek Δ'),
  symbol('\\Theta', 'Greek Θ'),
  symbol('\\Lambda', 'Greek Λ'),
  symbol('\\Xi', 'Greek Ξ'),
  symbol('\\Pi', 'Greek Π'),
  symbol('\\Sigma', 'Greek Σ'),
  symbol('\\Upsilon', 'Greek Υ'),
  symbol('\\Phi', 'Greek Φ'),
  symbol('\\Psi', 'Greek Ψ'),
  symbol('\\Omega', 'Greek Ω'),

  // Tables, figures & layout
  {
    label: '\\includegraphics',
    type: 'function',
    detail: 'Insert figure',
    apply: applyTabSnippet('\\includegraphics[width=${1:0.8}\\linewidth]{${2}}'),
  },
  braced('\\caption', 'Figure/table caption'),
  symbol('\\centering', 'Center float contents', 'keyword'),
  symbol('\\item', 'List item', 'keyword'),
  symbol('\\hline', 'Horizontal table rule', 'keyword'),
  symbol('\\toprule', 'Booktabs top rule', 'keyword'),
  symbol('\\midrule', 'Booktabs middle rule', 'keyword'),
  symbol('\\bottomrule', 'Booktabs bottom rule', 'keyword'),
  braced('\\cmidrule', 'Booktabs partial rule', 'keyword'),
  {
    label: '\\multicolumn',
    type: 'function',
    detail: 'Span table columns \\multicolumn{cols}{align}{text}',
    apply: applyTabSnippet('\\multicolumn{${1}}{${2}}{${3}}'),
  },
  {
    label: '\\multirow',
    type: 'function',
    detail: 'Span table rows \\multirow{rows}{width}{text}',
    apply: applyTabSnippet('\\multirow{${1}}{${2}}{${3}}'),
  },
  symbol('\\linewidth', 'Current line width'),
  symbol('\\textwidth', 'Document text width'),
  braced('\\hspace', 'Horizontal spacing'),
  braced('\\vspace', 'Vertical spacing'),
  symbol('\\noindent', 'Suppress paragraph indent', 'keyword'),
  symbol('\\newpage', 'Start new page', 'keyword'),
  symbol('\\clearpage', 'Flush floats & start new page', 'keyword'),

  // Direct \-triggered environment snippets
  {
    label: '\\itemize',
    type: 'keyword',
    detail: 'Bulleted list environment',
    apply: applySnippet('\\begin{itemize}\n  \\item ', '\n\\end{itemize}'),
  },
  {
    label: '\\enumerate',
    type: 'keyword',
    detail: 'Numbered list environment',
    apply: applySnippet('\\begin{enumerate}\n  \\item ', '\n\\end{enumerate}'),
  },
  {
    label: '\\figure',
    type: 'keyword',
    detail: 'Figure float environment',
    apply: applyTabSnippet(
      '\\begin{figure}[htbp]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{${1}}\n  \\caption{${2}}\n  \\label{fig:${3}}\n\\end{figure}',
      true,
    ),
  },
  {
    label: '\\table',
    type: 'keyword',
    detail: 'Table float + tabular',
    apply: applyTabSnippet(
      '\\begin{table}[htbp]\n  \\centering\n  \\caption{${1}}\n  \\label{tab:${2}}\n  \\begin{tabular}{lc}\n    \\hline\n    Col 1 & Col 2 \\\\\n    \\hline\n  \\end{tabular}\n\\end{table}',
    ),
  },
  {
    label: '\\tabular',
    type: 'keyword',
    detail: 'Tabular environment',
    apply: applySnippet('\\begin{tabular}{lc}\n  \\hline\n  ', ' \\\\\n  \\hline\n\\end{tabular}'),
  },
  {
    label: '\\equation',
    type: 'keyword',
    detail: 'Numbered equation',
    apply: applySnippet('\\begin{equation}\n  ', '\n\\end{equation}'),
  },
  {
    label: '\\align',
    type: 'keyword',
    detail: 'Aligned equations',
    apply: applySnippet('\\begin{align}\n  ', '\n\\end{align}'),
  },
  {
    label: '\\abstract',
    type: 'keyword',
    detail: 'Abstract environment',
    apply: applySnippet('\\begin{abstract}\n  ', '\n\\end{abstract}'),
  },
  {
    label: '\\theorem',
    type: 'keyword',
    detail: 'Theorem environment',
    apply: applySnippet('\\begin{theorem}\n  ', '\n\\end{theorem}'),
  },
  {
    label: '\\lemma',
    type: 'keyword',
    detail: 'Lemma environment',
    apply: applySnippet('\\begin{lemma}\n  ', '\n\\end{lemma}'),
  },
  {
    label: '\\proof',
    type: 'keyword',
    detail: 'Proof environment',
    apply: applySnippet('\\begin{proof}\n  ', '\n\\end{proof}'),
  },
  {
    label: '\\algorithm',
    type: 'keyword',
    detail: 'Algorithm environment',
    apply: applySnippet('\\begin{algorithm}\n  ', '\n\\end{algorithm}'),
  },
  {
    label: '\\quote',
    type: 'keyword',
    detail: 'Block quote environment',
    apply: applySnippet('\\begin{quote}\n  ', '\n\\end{quote}'),
  },
];

const BUILTIN_COMMAND_LABELS = new Set(COMMON_COMMANDS.map((c) => c.label));

export interface ExtractedBibEntry {
  key: string;
  title?: string;
  author?: string;
  year?: string;
}

function formatShortAuthor(rawAuthor: string): string {
  const cleaned = rawAuthor.replace(/[{}]/g, '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const parts = cleaned.split(/\s+and\s+/i).map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return '';
  const first = parts[0];
  const lastName = first.includes(',')
    ? first.split(',')[0].trim()
    : first.split(/\s+/).slice(-1)[0] ?? first;
  return parts.length > 1 ? `${lastName} et al.` : lastName;
}

function extractBalancedBibField(body: string, fieldName: string): string | undefined {
  const fieldRe = new RegExp(`(?:^|[,\\s])${fieldName}\\s*=\\s*`, 'i');
  const match = fieldRe.exec(body);
  if (!match) return undefined;

  let idx = match.index + match[0].length;
  if (idx >= body.length) return undefined;

  const opener = body[idx];
  let raw = '';

  if (opener === '{') {
    let depth = 0;
    const start = idx + 1;
    while (idx < body.length) {
      const ch = body[idx];
      if (ch === '\\' && idx + 1 < body.length) {
        idx += 2;
        continue;
      }
      if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          raw = body.slice(start, idx);
          break;
        }
      }
      idx += 1;
    }
  } else if (opener === '"') {
    const start = idx + 1;
    idx += 1;
    while (idx < body.length) {
      const ch = body[idx];
      if (ch === '\\' && idx + 1 < body.length) {
        idx += 2;
        continue;
      }
      if (ch === '"') {
        raw = body.slice(start, idx);
        break;
      }
      idx += 1;
    }
  } else {
    const bareMatch = /^([^\s,}]+)/.exec(body.slice(idx));
    raw = bareMatch?.[1] ?? '';
  }

  const cleaned = raw
    .replace(/\{([^{}]*)\}/g, '$1')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || undefined;
}

export function extractBibKeys(bibTexts: readonly string[]): ExtractedBibEntry[] {
  const seen = new Map<string, ExtractedBibEntry>();
  const entryRe = /@\w+\s*\{\s*([^,\s}]+)\s*,([\s\S]*?)(?=\n\s*@|\s*$)/g;

  for (const bib of bibTexts) {
    entryRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = entryRe.exec(bib)) !== null) {
      const key = m[1].trim();
      if (!key) continue;
      const body = m[2] ?? '';
      const title = extractBalancedBibField(body, 'title');
      const author = extractBalancedBibField(body, 'author');
      const year = extractBalancedBibField(body, 'year');
      seen.set(key, { key, title, author, year });
    }
  }

  return Array.from(seen.values());
}

function formatBibEntryDetail(entry: ExtractedBibEntry): string {
  const shortAuthor = entry.author ? formatShortAuthor(entry.author) : '';
  if (shortAuthor && entry.year) {
    return `${shortAuthor} (${entry.year})`;
  }
  if (shortAuthor) return shortAuthor;
  if (entry.year) return `(${entry.year})`;
  return entry.title ? entry.title.slice(0, 48) : 'BibTeX entry';
}

function scoreBibMatch(entry: ExtractedBibEntry, query: string): number {
  if (!query) return 0;
  const keyLower = entry.key.toLowerCase();
  const authorLower = (entry.author ?? '').toLowerCase();
  const titleLower = (entry.title ?? '').toLowerCase();
  const yearLower = (entry.year ?? '').toLowerCase();
  if (keyLower === query) return 100;
  if (keyLower.startsWith(query)) return 80;
  if (keyLower.includes(query)) return 60;
  if (authorLower.includes(query)) return 50;
  if (yearLower === query) return 45;
  if (titleLower.includes(query)) return 40;
  return 20;
}

export function extractLabels(texTexts: readonly string[]): string[] {
  const labels = new Set<string>();
  const labelRe = /\\label\{([^}]+)\}/g;
  for (const tex of texTexts) {
    labelRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = labelRe.exec(tex)) !== null) {
      const label = m[1].trim();
      if (label) labels.add(label);
    }
  }
  return Array.from(labels);
}

export interface ExtractedCustomMacro {
  command: string;
  argCount: number;
}

/**
 * Scans project `.tex` sources for `\newcommand`, `\renewcommand`, `\providecommand`,
 * and `\DeclareMathOperator` definitions so custom paper macros appear in `\` autocomplete.
 */
export function extractCustomMacros(texTexts: readonly string[]): ExtractedCustomMacro[] {
  const seen = new Map<string, ExtractedCustomMacro>();
  const newCmdRe =
    /\\(?:newcommand|renewcommand|providecommand)\*?\s*\{\s*(\\[A-Za-z@]+)\s*\}(?:\s*\[\s*(\d+)\s*\])?/g;
  const mathOpRe = /\\DeclareMathOperator\*?\s*\{\s*(\\[A-Za-z@]+)\s*\}/g;

  for (const tex of texTexts) {
    newCmdRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = newCmdRe.exec(tex)) !== null) {
      const cmd = m[1].trim();
      const argCount = m[2] ? Math.max(0, Math.min(9, parseInt(m[2], 10) || 0)) : 0;
      if (cmd) {
        seen.set(cmd, { command: cmd, argCount });
      }
    }

    mathOpRe.lastIndex = 0;
    while ((m = mathOpRe.exec(tex)) !== null) {
      const cmd = m[1].trim();
      if (cmd && !seen.has(cmd)) {
        seen.set(cmd, { command: cmd, argCount: 0 });
      }
    }
  }

  return Array.from(seen.values());
}

export interface VersionedSourceText {
  id: string;
  version: string;
  text: string;
}

export interface LatexCompletionSources {
  getBibTexts?: () => string[];
  getTexTexts?: () => string[];
  getBibEntries?: () => VersionedSourceText[];
  getTexEntries?: () => VersionedSourceText[];
  getProjectFiles?: () => ReadonlyArray<Pick<DocumentFile, 'path' | 'kind' | 'deleted_at'>>;
}

const FIGURE_EXT_RE = /\.(?:png|jpe?g|pdf|eps|svg|webp)$/i;
const MAX_COMPLETION_FILE_CACHE_ENTRIES = 64;

/**
 * Lightweight non-cryptographic 64-bit fingerprint (two FNV-1a 32-bit lanes) + length
 * so completion caches never retain multi-MB raw file strings as Map keys in heap.
 */
export function computeFastTextVersion(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

function setBoundedFileCache<V>(cache: Map<string, V>, fileId: string, value: V): void {
  if (!cache.has(fileId) && cache.size >= MAX_COMPLETION_FILE_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(fileId, value);
}

function pruneFileCache<V>(cache: Map<string, V>, activeIds: Set<string>): void {
  if (cache.size <= activeIds.size) return;
  for (const key of Array.from(cache.keys())) {
    if (!activeIds.has(key)) {
      cache.delete(key);
    }
  }
}

function buildCustomMacroCompletions(macros: readonly ExtractedCustomMacro[]): Completion[] {
  return macros
    .filter((m) => !BUILTIN_COMMAND_LABELS.has(m.command))
    .map<Completion>((m) => {
      if (m.argCount === 0) {
        return {
          label: m.command,
          type: 'function',
          detail: 'Project macro',
        };
      }
      if (m.argCount === 1) {
        return {
          label: m.command,
          type: 'function',
          detail: 'Project macro (1 arg)',
          apply: applyBracedCommand(`${m.command}{`),
        };
      }
      const placeholders = Array.from(
        { length: m.argCount },
        (_, idx) => `{\${${idx + 1}}}`,
      ).join('');
      return {
        label: m.command,
        type: 'function',
        detail: `Project macro (${m.argCount} args)`,
        apply: applyTabSnippet(`${m.command}${placeholders}`),
      };
    });
}

export function createLatexCompletionSource(sources: LatexCompletionSources) {
  // Per-editor-instance caches keyed strictly by fileId -> { version, parsed }
  // (never retaining raw multi-MB file strings in Map keys, never shared across projects/principals)
  const bibByFile = new Map<string, { version: string; parsed: ExtractedBibEntry[] }>();
  let lastBibVersionSig: string | null = null;
  let lastBibMerged: ExtractedBibEntry[] = [];

  const labelsByFile = new Map<string, { version: string; parsed: string[] }>();
  const macrosByFile = new Map<string, { version: string; parsed: ExtractedCustomMacro[] }>();
  let lastTexVersionSig: string | null = null;
  let lastTexLabels: string[] = [];
  let lastTexMacros: ExtractedCustomMacro[] = [];

  let lastDocObj: unknown = null;
  let lastDocText = '';
  let lastDocLabels: string[] | null = null;
  let lastDocMacros: ExtractedCustomMacro[] | null = null;

  const getCurrentDocText = (doc: { toString(): string }): string => {
    if (doc !== lastDocObj) {
      lastDocObj = doc;
      lastDocText = doc.toString();
      lastDocLabels = null;
      lastDocMacros = null;
    }
    return lastDocText;
  };

  const resolveBibEntries = (): VersionedSourceText[] => {
    if (sources.getBibEntries) return sources.getBibEntries();
    const texts = sources.getBibTexts ? sources.getBibTexts() : [];
    return texts.map((text, idx) => ({
      id: `bib:${idx}`,
      version: computeFastTextVersion(text),
      text,
    }));
  };

  const resolveTexEntries = (): VersionedSourceText[] => {
    if (sources.getTexEntries) return sources.getTexEntries();
    const texts = sources.getTexTexts ? sources.getTexTexts() : [];
    return texts.map((text, idx) => ({
      id: `tex:${idx}`,
      version: computeFastTextVersion(text),
      text,
    }));
  };

  const getCachedBibEntries = (): ExtractedBibEntry[] => {
    const entries = resolveBibEntries();
    const versionSig = entries.map((e) => `${e.id}@${e.version}`).join('|');
    if (lastBibVersionSig === versionSig) {
      return lastBibMerged;
    }
    const activeIds = new Set<string>();
    const merged = new Map<string, ExtractedBibEntry>();
    for (const entry of entries) {
      activeIds.add(entry.id);
      const cached = bibByFile.get(entry.id);
      let parsed: ExtractedBibEntry[];
      if (cached && cached.version === entry.version) {
        parsed = cached.parsed;
      } else {
        parsed = extractBibKeys([entry.text]);
        setBoundedFileCache(bibByFile, entry.id, { version: entry.version, parsed });
      }
      for (const item of parsed) {
        merged.set(item.key, item);
      }
    }
    pruneFileCache(bibByFile, activeIds);
    lastBibVersionSig = versionSig;
    lastBibMerged = Array.from(merged.values());
    return lastBibMerged;
  };

  const getCachedProjectTexSymbols = (): {
    labels: string[];
    macros: ExtractedCustomMacro[];
  } => {
    const entries = resolveTexEntries();
    const versionSig = entries.map((e) => `${e.id}@${e.version}`).join('|');
    if (lastTexVersionSig === versionSig) {
      return { labels: lastTexLabels, macros: lastTexMacros };
    }
    const activeIds = new Set<string>();
    const labelSet = new Set<string>();
    const macroMap = new Map<string, ExtractedCustomMacro>();
    for (const entry of entries) {
      activeIds.add(entry.id);
      const cachedLabels = labelsByFile.get(entry.id);
      let parsedLabels: string[];
      if (cachedLabels && cachedLabels.version === entry.version) {
        parsedLabels = cachedLabels.parsed;
      } else {
        parsedLabels = extractLabels([entry.text]);
        setBoundedFileCache(labelsByFile, entry.id, {
          version: entry.version,
          parsed: parsedLabels,
        });
      }
      for (const lbl of parsedLabels) labelSet.add(lbl);

      const cachedMacros = macrosByFile.get(entry.id);
      let parsedMacros: ExtractedCustomMacro[];
      if (cachedMacros && cachedMacros.version === entry.version) {
        parsedMacros = cachedMacros.parsed;
      } else {
        parsedMacros = extractCustomMacros([entry.text]);
        setBoundedFileCache(macrosByFile, entry.id, {
          version: entry.version,
          parsed: parsedMacros,
        });
      }
      for (const macro of parsedMacros) macroMap.set(macro.command, macro);
    }
    pruneFileCache(labelsByFile, activeIds);
    pruneFileCache(macrosByFile, activeIds);
    lastTexVersionSig = versionSig;
    lastTexLabels = Array.from(labelSet);
    lastTexMacros = Array.from(macroMap.values());
    return { labels: lastTexLabels, macros: lastTexMacros };
  };

  return (context: CompletionContext): CompletionResult | null => {
    // 1. Inside \textcolor{...}, \color{...}, \colorbox{...} (first argument: color name)
    const colorMatch = context.matchBefore(/\\(?:textcolor|color|colorbox)\{[A-Za-z]*/);
    if (colorMatch) {
      const braceIdx = colorMatch.text.lastIndexOf('{');
      const from = colorMatch.from + braceIdx + 1;
      return {
        from,
        options: XCOLOR_NAMES.map((color) => ({
          label: color,
          type: 'constant',
          detail: 'xcolor',
        })),
      };
    }

    // 2. Inside \includegraphics[...]{...} -> project figure/image/PDF files
    const figMatch = context.matchBefore(/\\includegraphics(?:\[[^\]]*\])?\{[^}]*/);
    if (figMatch && sources.getProjectFiles) {
      const braceIdx = figMatch.text.lastIndexOf('{');
      const from = figMatch.from + braceIdx + 1;
      const figureFiles = sources
        .getProjectFiles()
        .filter((f) => !f.deleted_at && (f.kind === 'binary' || FIGURE_EXT_RE.test(f.path)));
      if (figureFiles.length > 0) {
        return {
          from,
          options: figureFiles.map((f) => ({
            label: f.path,
            type: 'constant',
            detail: 'Project figure',
          })),
        };
      }
    }

    // 3. Inside \input{...} or \include{...} -> project .tex files
    const inputMatch = context.matchBefore(/\\(?:input|include)\{[^}]*/);
    if (inputMatch && sources.getProjectFiles) {
      const braceIdx = inputMatch.text.lastIndexOf('{');
      const from = inputMatch.from + braceIdx + 1;
      const texFiles = sources
        .getProjectFiles()
        .filter((f) => !f.deleted_at && f.path.toLowerCase().endsWith('.tex'));
      if (texFiles.length > 0) {
        return {
          from,
          options: texFiles.map((f) => ({
            label: f.path,
            type: 'constant',
            detail: 'Project .tex file',
          })),
        };
      }
    }

    // 4. Inside \bibliography{...} -> project .bib stems
    const bibFileMatch = context.matchBefore(/\\bibliography\{[^}]*/);
    if (bibFileMatch && sources.getProjectFiles) {
      const braceIdx = bibFileMatch.text.lastIndexOf('{');
      const commaIdx = bibFileMatch.text.lastIndexOf(',');
      const tokenStart = Math.max(braceIdx, commaIdx) + 1;
      const from = bibFileMatch.from + tokenStart;
      const bibFiles = sources
        .getProjectFiles()
        .filter((f) => !f.deleted_at && f.path.toLowerCase().endsWith('.bib'));
      if (bibFiles.length > 0) {
        return {
          from,
          options: bibFiles.map((f) => ({
            label: f.path.replace(/\.bib$/i, ''),
            type: 'constant',
            detail: f.path,
          })),
        };
      }
    }

    // 5. Inside \cite{...}, \citep{...}, \citet{...}, \parencite{...}, \textcite{...}, \autocite{...}, \nocite{...}
    const citeMatch = context.matchBefore(
      /\\(?:cite[a-z]*|parencite|textcite|autocite|nocite)\*?\{[^}]*/,
    );
    if (citeMatch) {
      const braceIdx = citeMatch.text.lastIndexOf('{');
      const commaIdx = citeMatch.text.lastIndexOf(',');
      const tokenStart = Math.max(braceIdx, commaIdx) + 1;
      const rawToken = citeMatch.text.slice(tokenStart);
      const leadingWs = rawToken.length - rawToken.trimStart().length;
      const from = citeMatch.from + tokenStart + leadingWs;
      const query = rawToken.trim().toLowerCase();
      const terms = query ? query.split(/\s+/).filter(Boolean) : [];

      const entries = getCachedBibEntries();
      const matched = entries
        .filter((e) => {
          if (terms.length === 0) return true;
          const haystack = `${e.key} ${e.author ?? ''} ${e.title ?? ''} ${e.year ?? ''}`.toLowerCase();
          return terms.every((t) => haystack.includes(t));
        })
        .sort((a, b) => scoreBibMatch(b, query) - scoreBibMatch(a, query));

      return {
        from,
        filter: false,
        options: matched.map((e) => ({
          label: e.key,
          type: 'constant',
          detail: formatBibEntryDetail(e),
          ...(e.title ? { info: e.title } : {}),
        })),
      };
    }

    // 6. Inside \ref{...}, \eqref{...}, \autoref{...}, \cref{...}, \Cref{...}, \pageref{...}
    const refMatch = context.matchBefore(/\\(?:ref|eqref|autoref|cref|Cref|pageref)\{[^}]*/);
    if (refMatch) {
      const braceIdx = refMatch.text.lastIndexOf('{');
      const from = refMatch.from + braceIdx + 1;
      const currentDoc = getCurrentDocText(context.state.doc);
      if (lastDocLabels === null) {
        lastDocLabels = extractLabels([currentDoc]);
      }
      const { labels: projectLabels } = getCachedProjectTexSymbols();
      const mergedLabels = Array.from(new Set([...lastDocLabels, ...projectLabels]));
      return {
        from,
        options: mergedLabels.map((lbl) => ({
          label: lbl,
          type: 'variable',
          detail: 'LaTeX label',
        })),
      };
    }

    // 7. Inside \begin{...}
    const envMatch = context.matchBefore(/\\begin\{[A-Za-z*]*/);
    if (envMatch) {
      const braceIdx = envMatch.text.lastIndexOf('{');
      const from = envMatch.from + braceIdx + 1;
      return {
        from,
        options: COMMON_ENVIRONMENTS.map((env) => ({
          label: env,
          type: 'keyword',
          detail: 'Environment',
          apply: applyBeginEnvironment(env),
        })),
      };
    }

    // 8. General \command completion + deduplicated project custom macros
    const cmdMatch = context.matchBefore(/\\[A-Za-z]+/);
    if (cmdMatch) {
      const currentDoc = getCurrentDocText(context.state.doc);
      if (lastDocMacros === null) {
        lastDocMacros = extractCustomMacros([currentDoc]);
      }
      const { macros: projectMacros } = getCachedProjectTexSymbols();
      const mergedMacros = new Map<string, ExtractedCustomMacro>();
      for (const m of lastDocMacros) mergedMacros.set(m.command, m);
      for (const m of projectMacros) mergedMacros.set(m.command, m);
      const customMacros = buildCustomMacroCompletions(Array.from(mergedMacros.values()));

      return {
        from: cmdMatch.from,
        options: [...COMMON_COMMANDS, ...customMacros],
      };
    }

    return null;
  };
}
