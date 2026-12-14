import {
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
  type StringStream,
} from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import type { Extension } from '@codemirror/state';
import { tags } from '@lezer/highlight';
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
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
      '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
        backgroundColor:
          theme.appearance === 'dark'
            ? 'rgba(129, 140, 248, 0.28)'
            : 'rgba(79, 70, 229, 0.16)',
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

const COMMON_COMMANDS: readonly Completion[] = [
  { label: '\\section', detail: 'Section heading', apply: '\\section{}' },
  { label: '\\subsection', detail: 'Subsection heading', apply: '\\subsection{}' },
  { label: '\\subsubsection', detail: 'Subsubsection heading', apply: '\\subsubsection{}' },
  { label: '\\cite', detail: 'Bibliography citation', apply: '\\cite{}' },
  { label: '\\ref', detail: 'Cross-reference', apply: '\\ref{}' },
  { label: '\\eqref', detail: 'Equation reference', apply: '\\eqref{}' },
  { label: '\\label', detail: 'Anchor label', apply: '\\label{}' },
  { label: '\\textbf', detail: 'Bold text', apply: '\\textbf{}' },
  { label: '\\emph', detail: 'Italic emphasis', apply: '\\emph{}' },
  { label: '\\includegraphics', detail: 'Insert figure', apply: '\\includegraphics[width=\\linewidth]{}' },
  { label: '\\caption', detail: 'Figure/table caption', apply: '\\caption{}' },
  { label: '\\footnote', detail: 'Footnote', apply: '\\footnote{}' },
  { label: '\\begin', detail: 'Begin environment', apply: '\\begin{}' },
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
          apply: (view, _completion, applyFrom, applyTo) => {
            const insert = `${env}}\n  \n\\end{${env}}`;
            view.dispatch({
              changes: { from: applyFrom, to: applyTo, insert },
              selection: { anchor: applyFrom + env.length + 4 },
            });
          },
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
