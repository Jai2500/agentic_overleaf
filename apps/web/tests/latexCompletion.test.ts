import { describe, expect, it } from 'vitest';
import { EditorState, type TransactionSpec } from '@codemirror/state';
import { indentWithTab } from '@codemirror/commands';
import {
  CompletionContext,
  acceptCompletion,
  type Completion,
} from '@codemirror/autocomplete';
import type { EditorView } from '@codemirror/view';
import {
  COMMON_COMMANDS,
  createLatexCompletionSource,
} from '../src/editor/latexLanguage';
import { useWorkspaceStore } from '../src/stores/workspaceStore';

/**
 * Lightweight mock EditorView backed by real CodeMirror 6 EditorState so we can
 * verify exact text mutations and cursor offsets in Node Vitest without jsdom.
 */
function runCompletion(
  doc: string,
  cursorPos: number,
  label: string,
): { doc: string; cursor: number } {
  const source = createLatexCompletionSource({
    getBibTexts: () => ['@article{kaplan2020, title={Scaling Laws}}'],
    getTexTexts: () => ['\\label{eq:loss}'],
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
    dispatch(...specs: TransactionSpec[]) {
      const tr = state.update(...specs);
      state = tr.state;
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
});
