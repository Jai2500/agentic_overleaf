import {
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
  type StringStream,
} from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import type { Extension } from '@codemirror/state';
import { tags } from '@lezer/highlight';
import {
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from '@codemirror/autocomplete';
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
    if (stream.match(/^\\(?:cite[a-z]*|ref|eqref|autoref|cref|pageref|label)\*?/)) {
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

export const latexLanguageSupport = [latexStreamLanguage];

export const COMMON_ENVIRONMENTS: readonly string[] = [
  'equation',
  'equation*',
  'align',
  'align*',
  'figure',
  'figure*',
  'table',
  'table*',
  'tabular',
  'itemize',
  'enumerate',
  'abstract',
  'theorem',
  'lemma',
  'proposition',
  'corollary',
  'proof',
  'definition',
  'algorithm',
  'verbatim',
  'quote',
];

function applyBracedCommand(
  beforeCursor: string,
  afterCursor = '}',
  triggerNextCompletion = false,
): (view: EditorView, completion: Completion, from: number, to: number) => void {
  return (view, _completion, from, to) => {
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

function applySnippet(
  beforeCursor: string,
  afterCursor: string,
): (view: EditorView, completion: Completion, from: number, to: number) => void {
  return (view, _completion, from, to) => {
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
    const hasClosingBrace = view.state.sliceDoc(applyTo, applyTo + 1) === '}';
    const replaceTo = hasClosingBrace ? applyTo + 1 : applyTo;
    const bodyPrefix = env === 'itemize' || env === 'enumerate' ? '  \\item ' : '  ';
    const beforeCursor = `${env}}\n${bodyPrefix}`;
    const insert = `${beforeCursor}\n\\end{${env}}`;
    view.dispatch({
      changes: { from: applyFrom, to: replaceTo, insert },
      selection: { anchor: applyFrom + beforeCursor.length },
    });
  };
}

export const COMMON_COMMANDS: readonly Completion[] = [
  // Sectioning & structural commands (cursor placed inside {|})
  { label: '\\section', type: 'keyword', detail: 'Section heading', apply: applyBracedCommand('\\section{') },
  { label: '\\subsection', type: 'keyword', detail: 'Subsection heading', apply: applyBracedCommand('\\subsection{') },
  { label: '\\subsubsection', type: 'keyword', detail: 'Subsubsection heading', apply: applyBracedCommand('\\subsubsection{') },
  { label: '\\paragraph', type: 'keyword', detail: 'Paragraph heading', apply: applyBracedCommand('\\paragraph{') },
  { label: '\\usepackage', type: 'keyword', detail: 'Load LaTeX package', apply: applyBracedCommand('\\usepackage{') },

  // Citations, references & labels (chain autocomplete immediately inside {|})
  { label: '\\cite', type: 'function', detail: 'Bibliography citation', apply: applyBracedCommand('\\cite{', '}', true) },
  { label: '\\ref', type: 'function', detail: 'Cross-reference', apply: applyBracedCommand('\\ref{', '}', true) },
  { label: '\\eqref', type: 'function', detail: 'Equation reference', apply: applyBracedCommand('\\eqref{', '}', true) },
  { label: '\\autoref', type: 'function', detail: 'Auto-labeled reference', apply: applyBracedCommand('\\autoref{', '}', true) },
  { label: '\\cref', type: 'function', detail: 'Cleveref reference', apply: applyBracedCommand('\\cref{', '}', true) },
  { label: '\\label', type: 'function', detail: 'Anchor label', apply: applyBracedCommand('\\label{') },

  // Formatting & figures (cursor placed inside {|})
  { label: '\\textbf', type: 'function', detail: 'Bold text', apply: applyBracedCommand('\\textbf{') },
  { label: '\\textit', type: 'function', detail: 'Italic text', apply: applyBracedCommand('\\textit{') },
  { label: '\\emph', type: 'function', detail: 'Emphasized text', apply: applyBracedCommand('\\emph{') },
  { label: '\\texttt', type: 'function', detail: 'Monospace text', apply: applyBracedCommand('\\texttt{') },
  { label: '\\includegraphics', type: 'function', detail: 'Insert figure', apply: applyBracedCommand('\\includegraphics[width=\\linewidth]{') },
  { label: '\\caption', type: 'function', detail: 'Figure/table caption', apply: applyBracedCommand('\\caption{') },
  { label: '\\footnote', type: 'function', detail: 'Footnote', apply: applyBracedCommand('\\footnote{') },
  { label: '\\frac', type: 'function', detail: 'Fraction \\frac{a}{b}', apply: applyBracedCommand('\\frac{', '}{}') },
  { label: '\\begin', type: 'keyword', detail: 'Begin environment', apply: applyBracedCommand('\\begin{', '}', true) },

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
    apply: applySnippet(
      '\\begin{figure}[htbp]\n  \\centering\n  \\includegraphics[width=0.8\\linewidth]{',
      '}\n  \\caption{}\n  \\label{fig:}\n\\end{figure}',
    ),
  },
  {
    label: '\\table',
    type: 'keyword',
    detail: 'Table float + tabular',
    apply: applySnippet(
      '\\begin{table}[htbp]\n  \\centering\n  \\caption{',
      '}\n  \\label{tab:}\n  \\begin{tabular}{lc}\n    \\hline\n    Col 1 & Col 2 \\\\\n    \\hline\n  \\end{tabular}\n\\end{table}',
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

export function extractBibKeys(bibTexts: readonly string[]): Array<{ key: string; title?: string }> {
  const seen = new Map<string, { key: string; title?: string }>();
  const entryRe = /@\w+\s*\{\s*([^,\s}]+)\s*,([\s\S]*?)(?=\n\s*@|\s*$)/g;

  for (const bib of bibTexts) {
    entryRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = entryRe.exec(bib)) !== null) {
      const key = m[1].trim();
      if (!key) continue;
      const body = m[2] ?? '';
      const titleMatch = body.match(/title\s*=\s*(?:\{([^}]+)\}|"([^"]+)")/i);
      const title = (titleMatch?.[1] ?? titleMatch?.[2])?.replace(/\s+/g, ' ').trim();
      seen.set(key, { key, title });
    }
  }

  return Array.from(seen.values());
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

export interface LatexCompletionSources {
  getBibTexts: () => string[];
  getTexTexts: () => string[];
}

export function createLatexCompletionSource(sources: LatexCompletionSources) {
  return (context: CompletionContext): CompletionResult | null => {
    // 1. Inside \cite{...} or \citep{...}
    const citeMatch = context.matchBefore(/\\cite[a-z]*\*?\{[^}]*/);
    if (citeMatch) {
      const braceIdx = citeMatch.text.lastIndexOf('{');
      const commaIdx = citeMatch.text.lastIndexOf(',');
      const tokenStart = Math.max(braceIdx, commaIdx) + 1;
      const from = citeMatch.from + tokenStart;
      const entries = extractBibKeys(sources.getBibTexts());
      return {
        from,
        options: entries.map((e) => ({
          label: e.key,
          type: 'constant',
          detail: e.title ? e.title.slice(0, 48) : 'BibTeX entry',
        })),
      };
    }

    // 2. Inside \ref{...}, \eqref{...}, \autoref{...}, \cref{...}
    const refMatch = context.matchBefore(/\\(?:ref|eqref|autoref|cref|pageref)\{[^}]*/);
    if (refMatch) {
      const braceIdx = refMatch.text.lastIndexOf('{');
      const from = refMatch.from + braceIdx + 1;
      const currentDoc = context.state.doc.toString();
      const labels = extractLabels([currentDoc, ...sources.getTexTexts()]);
      return {
        from,
        options: labels.map((lbl) => ({
          label: lbl,
          type: 'variable',
          detail: 'LaTeX label',
        })),
      };
    }

    // 3. Inside \begin{...}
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

    // 4. General \command completion
    const cmdMatch = context.matchBefore(/\\[A-Za-z]+/);
    if (cmdMatch) {
      return {
        from: cmdMatch.from,
        options: [...COMMON_COMMANDS],
      };
    }

    return null;
  };
}
