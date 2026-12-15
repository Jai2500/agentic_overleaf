import { describe, expect, it } from 'vitest';
import { EditorState, Transaction, type TransactionSpec } from '@codemirror/state';
import { indentWithTab } from '@codemirror/commands';
import {
  CompletionContext,
  acceptCompletion,
  nextSnippetField,
  type Completion,
} from '@codemirror/autocomplete';
import type { EditorView } from '@codemirror/view';
import {
  COMMON_COMMANDS,
  COMMON_ENVIRONMENTS,
  computeMathDollarBackspace,
  computeMathDollarEdit,
  createLatexCompletionSource,
  extractBibKeys,
  extractCustomMacros,
} from '../src/editor/latexLanguage';
import { useWorkspaceStore } from '../src/stores/workspaceStore';

const SAMPLE_PROJECT_FILES = [
  { path: 'main.tex', kind: 'text' as const, deleted_at: null },
  { path: 'sections/intro.tex', kind: 'text' as const, deleted_at: null },
  { path: 'figures/arch.png', kind: 'binary' as const, deleted_at: null },
  { path: 'figures/plot.pdf', kind: 'binary' as const, deleted_at: null },
  { path: 'refs.bib', kind: 'text' as const, deleted_at: null },
  { path: 'deleted.tex', kind: 'text' as const, deleted_at: '2026-12-01T00:00:00Z' },
];

/**
 * Lightweight mock EditorView backed by real CodeMirror 6 EditorState so we can
 * verify exact text mutations and cursor offsets in Node Vitest without jsdom.
 */
function runCompletion(
  doc: string,
  cursorPos: number,
  label: string,
): { doc: string; cursor: number; state: EditorState; view: EditorView } {
  const source = createLatexCompletionSource({
    getBibTexts: () => [
      '@article{kaplan2020, author={Jared Kaplan and Sam McCandlish}, year={2020}, title={Scaling Laws}}',
    ],
    getTexTexts: () => [
      '\\newcommand{\\myLoss}[1]{\\mathcal{L}(#1)}\n\\DeclareMathOperator{\\argmin}{arg\\,min}\n\\label{eq:loss}',
    ],
    getProjectFiles: () => SAMPLE_PROJECT_FILES,
  });
  let state = EditorState.create({
    doc,
    selection: { anchor: cursorPos },
  });
  const ctx = new CompletionContext(state, cursorPos, true);
  const result = source(ctx);
  if (!result) {
    throw new Error(`No completion result for "${doc}" at pos ${cursorPos}`);
  }
  const opt = result.options.find((o) => o.label === label);
  if (!opt) {
    throw new Error(`Option "${label}" not found in completions`);
  }

  const fakeView = {
    get state() {
      return state;
    },
    dispatch(...args: Array<Transaction | TransactionSpec>) {
      if (args.length === 1 && args[0] instanceof Transaction) {
        state = args[0].state;
      } else {
        const tr = state.update(...(args as TransactionSpec[]));
        state = tr.state;
      }
    },
  } as unknown as EditorView;

  const to = result.to ?? cursorPos;
  if (typeof opt.apply === 'function') {
    opt.apply(fakeView, opt as Completion, result.from, to);
  } else {
    const insert = opt.apply ?? opt.label;
    fakeView.dispatch({
      changes: { from: result.from, to, insert },
      selection: { anchor: result.from + insert.length },
    });
  }

  return {
    doc: state.doc.toString(),
    cursor: state.selection.main.head,
    state,
    view: fakeView,
  };
}

describe('LaTeX Autocomplete Ergonomics & Accept-Key Setting', () => {
  it('consumes auto-closed } on \\begin{table|} with zero duplicate closing brace', () => {
    // Simulates closeBrackets() leaving a trailing `}` right after `table`
    const input = '\\begin{table}';
    const cursorBeforeBrace = input.length - 1;
    const out = runCompletion(input, cursorBeforeBrace, 'table');

    expect(out.doc).toBe('\\begin{table}\n  \n\\end{table}');
    expect(out.doc).not.toContain('}}');
    expect(out.doc.slice(0, out.cursor)).toBe('\\begin{table}\n  ');

    // Also works cleanly when no trailing `}` is present
    const noBrace = runCompletion('\\begin{equation', '\\begin{equation'.length, 'equation');
    expect(noBrace.doc).toBe('\\begin{equation}\n  \n\\end{equation}');

    // List environments pre-insert \item and place cursor right after it
    const itemize = runCompletion('\\begin{item}', '\\begin{item'.length, 'itemize');
    expect(itemize.doc).toBe('\\begin{itemize}\n  \\item \n\\end{itemize}');
    expect(itemize.doc.slice(0, itemize.cursor)).toBe('\\begin{itemize}\n  \\item ');
  });

  it('places cursor strictly inside {|} for braced commands like \\subsection and \\frac', () => {
    const sub = runCompletion('\\subsec', '\\subsec'.length, '\\subsection');
    expect(sub.doc).toBe('\\subsection{}');
    expect(sub.doc.slice(0, sub.cursor)).toBe('\\subsection{');
    expect(sub.doc.slice(sub.cursor)).toBe('}');

    const cite = runCompletion('\\cit', '\\cit'.length, '\\cite');
    expect(cite.doc).toBe('\\cite{}');
    expect(cite.doc.slice(0, cite.cursor)).toBe('\\cite{');

    const frac = runCompletion('\\fr', '\\fr'.length, '\\frac');
    expect(frac.doc).toBe('\\frac{}{}');
    expect(frac.doc.slice(0, frac.cursor)).toBe('\\frac{');

    // Consumes stray trailing } if already present
    const existingBrace = runCompletion('\\subsec}', '\\subsec'.length, '\\subsection');
    expect(existingBrace.doc).toBe('\\subsection{}');
    expect(existingBrace.doc.slice(0, existingBrace.cursor)).toBe('\\subsection{');
  });

  it('expands direct environment shortcuts (\\itemize, \\enumerate, \\table, \\figure, etc.) with cursor inside body', () => {
    const itemize = runCompletion('\\item', '\\item'.length, '\\itemize');
    expect(itemize.doc).toBe('\\begin{itemize}\n  \\item \n\\end{itemize}');
    expect(itemize.doc.slice(0, itemize.cursor)).toBe('\\begin{itemize}\n  \\item ');

    const enumerate = runCompletion('\\enum', '\\enum'.length, '\\enumerate');
    expect(enumerate.doc).toBe('\\begin{enumerate}\n  \\item \n\\end{enumerate}');
    expect(enumerate.doc.slice(0, enumerate.cursor)).toBe('\\begin{enumerate}\n  \\item ');

    const table = runCompletion('\\tab', '\\tab'.length, '\\table');
    expect(table.doc).toContain('\\begin{table}[htbp]');
    expect(table.doc).toContain('\\begin{tabular}{lc}');
    expect(table.doc).toContain('\\end{table}');
    expect(table.doc.slice(0, table.cursor)).toContain('\\caption{');
    expect(table.doc.slice(table.cursor).startsWith('}')).toBe(true);

    const figure = runCompletion('\\fig', '\\fig'.length, '\\figure');
    expect(figure.doc).toContain('\\begin{figure}[htbp]');
    expect(figure.doc).toContain('\\includegraphics[width=0.8\\linewidth]{}');
    expect(figure.doc).toContain('\\end{figure}');
    expect(figure.doc.slice(0, figure.cursor)).toMatch(/\\includegraphics\[width=0\.8\\linewidth\]\{$/);

    const labels = new Set(COMMON_COMMANDS.map((c) => c.label));
    for (const expected of [
      '\\tabular',
      '\\equation',
      '\\align',
      '\\abstract',
      '\\theorem',
      '\\lemma',
      '\\proof',
      '\\algorithm',
      '\\quote',
    ]) {
      expect(labels.has(expected)).toBe(true);
    }
  });

  it('defaults autocompleteAcceptKey to tab_and_enter and updates cleanly in workspaceStore', () => {
    const store = useWorkspaceStore.getState();
    expect(store.autocompleteAcceptKey).toBe('tab_and_enter');

    store.setAutocompleteAcceptKey('tab');
    expect(useWorkspaceStore.getState().autocompleteAcceptKey).toBe('tab');

    store.setAutocompleteAcceptKey('enter');
    expect(useWorkspaceStore.getState().autocompleteAcceptKey).toBe('enter');

    store.setAutocompleteAcceptKey('tab_and_enter');
    expect(useWorkspaceStore.getState().autocompleteAcceptKey).toBe('tab_and_enter');
  });

  it('indents on Tab and unindents on Shift-Tab when no autocomplete popup is active', () => {
    let state = EditorState.create({
      doc: '\\item First bullet',
      selection: { anchor: 0 },
    });

    const fakeView = {
      get state() {
        return state;
      },
      dispatch(...specs: TransactionSpec[]) {
        const tr = state.update(...specs);
        state = tr.state;
      },
    } as unknown as EditorView;

    // With no active completion popup, acceptCompletion returns false so Tab falls through to indentWithTab
    expect(acceptCompletion(fakeView)).toBe(false);
    const indented = indentWithTab.run?.(fakeView);
    expect(indented).toBe(true);
    expect(state.doc.toString()).toBe('  \\item First bullet');

    // Shift-Tab unindents cleanly
    const unindented = indentWithTab.shift?.(fakeView);
    expect(unindented).toBe(true);
    expect(state.doc.toString()).toBe('\\item First bullet');
  });

  it('supports \\textcolor multi-arg Tab-stop snippet, xcolor palette, \\includegraphics figures, \\input/.bib files, and custom macros', () => {
    // 1. \textcolor snippet places cursor in first {} and Tab jumps to second {}
    const tc = runCompletion('\\textc', '\\textc'.length, '\\textcolor');
    expect(tc.doc).toBe('\\textcolor{}{}');
    expect(tc.doc.slice(0, tc.cursor)).toBe('\\textcolor{');
    expect(nextSnippetField(tc.view)).toBe(true);
    expect(tc.view.state.doc.toString().slice(0, tc.view.state.selection.main.head)).toBe(
      '\\textcolor{}{',
    );

    // 2. Color palette completion inside \textcolor{bl|}
    const color = runCompletion('\\textcolor{bl}{hello}', '\\textcolor{bl'.length, 'blue');
    expect(color.doc).toBe('\\textcolor{blue}{hello}');

    // 3. Figure path completion inside \includegraphics[width=0.8\linewidth]{fig|}
    const fig = runCompletion(
      '\\includegraphics[width=0.8\\linewidth]{fig}',
      '\\includegraphics[width=0.8\\linewidth]{fig'.length,
      'figures/arch.png',
    );
    expect(fig.doc).toBe('\\includegraphics[width=0.8\\linewidth]{figures/arch.png}');

    // 4. \input{} suggests non-deleted .tex files & \bibliography{} suggests .bib stems
    const inp = runCompletion('\\input{sec}', '\\input{sec'.length, 'sections/intro.tex');
    expect(inp.doc).toBe('\\input{sections/intro.tex}');
    const bib = runCompletion('\\bibliography{re}', '\\bibliography{re'.length, 'refs');
    expect(bib.doc).toBe('\\bibliography{refs}');

    // 5. \parencite & \Cref work with rich author+year detail
    const source = createLatexCompletionSource({
      getBibTexts: () => [
        '@article{kaplan2020, author={Jared Kaplan and Sam McCandlish}, year={2020}, title={Scaling Laws}}',
      ],
      getTexTexts: () => ['\\label{eq:loss}'],
      getProjectFiles: () => SAMPLE_PROJECT_FILES,
    });
    const citeRes = source(
      new CompletionContext(EditorState.create({ doc: '\\parencite{kap}' }), '\\parencite{kap'.length, true),
    );
    expect(citeRes?.options[0].label).toBe('kaplan2020');
    expect(citeRes?.options[0].detail).toContain('Kaplan et al. (2020)');

    const crefRes = source(
      new CompletionContext(EditorState.create({ doc: '\\Cref{eq:}' }), '\\Cref{eq:'.length, true),
    );
    expect(crefRes?.options.map((o) => o.label)).toContain('eq:loss');

    // 6. Custom project macros extracted & merged into \ command completion
    const macros = extractCustomMacros([
      '\\newcommand{\\myLoss}[1]{\\mathcal{L}(#1)}\n\\DeclareMathOperator{\\argmin}{arg\\,min}',
    ]);
    expect(macros).toEqual([
      { command: '\\myLoss', argCount: 1 },
      { command: '\\argmin', argCount: 0 },
    ]);
    const myLoss = runCompletion('\\myL', '\\myL'.length, '\\myLoss');
    expect(myLoss.doc).toBe('\\myLoss{}');
    expect(myLoss.doc.slice(0, myLoss.cursor)).toBe('\\myLoss{');

    // 7. Rich Overleaf dictionary & expanded environments coverage
    expect(COMMON_COMMANDS.length).toBeGreaterThanOrEqual(140);
    expect(COMMON_ENVIRONMENTS).toContain('gather*');
    expect(COMMON_ENVIRONMENTS).toContain('bmatrix');
    expect(COMMON_ENVIRONMENTS).toContain('tikzpicture');
  });

  it('handles smart $, $$, selection wrap, closing-$ skip-over, Backspace pair delete, and escaped \\$ safety', () => {
    // Typing $ in plain text -> inserts $|$
    expect(computeMathDollarEdit('Hello ', 6, 6)).toEqual({
      from: 6,
      to: 6,
      insert: '$$',
      cursor: 7,
    });

    // Typing $ inside empty $|$ -> upgrades cleanly to $$|$$
    expect(computeMathDollarEdit('$$', 1, 1)).toEqual({
      from: 1,
      to: 1,
      insert: '$$',
      cursor: 2,
    });

    // Typing $ right before closing $ in $x|$ -> skips over closing $
    expect(computeMathDollarEdit('$x$', 2, 2)).toEqual({
      from: 2,
      to: 2,
      insert: '',
      cursor: 3,
    });

    // Typing $ with selection -> wraps $selection$
    expect(computeMathDollarEdit('let x + y be', 4, 9)).toEqual({
      from: 4,
      to: 9,
      insert: '$x + y$',
      cursor: 11,
    });

    // Escaped \$ is NEVER auto-closed (but \\$ IS unescaped after a LaTeX line break!)
    expect(computeMathDollarEdit('cost \\', 6, 6)).toBeNull();
    expect(computeMathDollarEdit('line \\\\', 7, 7)).toEqual({
      from: 7,
      to: 7,
      insert: '$$',
      cursor: 8,
    });

    // Backspace inside empty $|$ deletes both $; inside $$|$$ reverts to $|$
    expect(computeMathDollarBackspace('$$', 1, 1)).toEqual({ from: 0, to: 2, cursor: 0 });
    expect(computeMathDollarBackspace('$$$$', 2, 2)).toEqual({ from: 1, to: 3, cursor: 1 });
    expect(computeMathDollarBackspace('\\$$', 2, 2)).toBeNull();
  });

  it('parses double-braced BibTeX titles/accented authors and searches \\cite{} by key, author, title word, and year', () => {
    const bib = `
@inproceedings{vaswani2017attention,
  author = {Ashish Vaswani and Noam Shazeer and Niki Parmar},
  title = {{Attention Is All You Need}},
  year = {2017}
}
@article{lecun2015deep,
  author = {Yann LeCun and Yoshua Bengio and Geoffrey Hinton},
  title = {Deep learning with {\\'e}lan},
  year = 2015
}
`;
    const entries = extractBibKeys([bib]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      key: 'vaswani2017attention',
      title: 'Attention Is All You Need',
      year: '2017',
    });
    expect(entries[1].title).toContain('Deep learning');
    expect(entries[1].year).toBe('2015');

    const source = createLatexCompletionSource({
      getBibTexts: () => [bib],
      getTexTexts: () => [],
    });

    const queryCite = (doc: string) =>
      source(new CompletionContext(EditorState.create({ doc }), doc.length, true));

    // Search by author name
    const byAuthor = queryCite('\\cite{vaswani');
    expect(byAuthor?.filter).toBe(false);
    expect(byAuthor?.options.map((o) => o.label)).toEqual(['vaswani2017attention']);
    expect(byAuthor?.options[0].info).toBe('Attention Is All You Need');

    // Search by title word
    const byTitle = queryCite('\\cite{attention');
    expect(byTitle?.options.map((o) => o.label)).toEqual(['vaswani2017attention']);

    // Search by year
    const byYear = queryCite('\\cite{2015');
    expect(byYear?.options.map((o) => o.label)).toEqual(['lecun2015deep']);

    // Multi-citation comma search after space preserves leading space via `from`
    const multi = queryCite('\\cite{vaswani2017attention, bengio');
    expect(multi?.from).toBe('\\cite{vaswani2017attention, '.length);
    expect(multi?.options.map((o) => o.label)).toEqual(['lecun2015deep']);
  });
});
