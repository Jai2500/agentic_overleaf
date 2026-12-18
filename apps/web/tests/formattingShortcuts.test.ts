import { EditorSelection, EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { describe, expect, it, vi } from 'vitest';
import {
  LATEX_FORMATTING_SHORTCUTS,
  MARKDOWN_FORMATTING_SHORTCUTS,
  createFormattingShortcutsExtension,
  createToggleWrapCommand,
  toggleInlineWrap,
} from '../src/editor/formattingShortcuts';

function applyToggle(state: EditorState, prefix: string, suffix: string): EditorState {
  const spec = toggleInlineWrap(state, prefix, suffix);
  expect(spec).not.toBeNull();
  return state.update(spec!).state;
}

describe('formattingShortcuts (CodeMirror 6 rich formatting toggles)', () => {
  it('wraps selection, preserves inner selection, and cleanly unwraps on double toggle', () => {
    const initial = EditorState.create({
      doc: 'Hello world!',
      selection: EditorSelection.range(6, 11), // "world"
    });

    const wrapped = applyToggle(initial, '\\textbf{', '}');
    expect(wrapped.doc.toString()).toBe('Hello \\textbf{world}!');
    expect(wrapped.sliceDoc(wrapped.selection.main.from, wrapped.selection.main.to)).toBe('world');

    // Second toggle immediately unwraps back to original text & selection
    const unwrapped = applyToggle(wrapped, '\\textbf{', '}');
    expect(unwrapped.doc.toString()).toBe('Hello world!');
    expect(unwrapped.sliceDoc(unwrapped.selection.main.from, unwrapped.selection.main.to)).toBe(
      'world',
    );
  });

  it('unwraps inclusive selection that contains prefix and suffix', () => {
    const initial = EditorState.create({
      doc: 'See \\textit{Theorem 1} now.',
      selection: EditorSelection.range(4, 22), // "\textit{Theorem 1}"
    });

    const unwrapped = applyToggle(initial, '\\textit{', '}');
    expect(unwrapped.doc.toString()).toBe('See Theorem 1 now.');
    expect(unwrapped.sliceDoc(unwrapped.selection.main.from, unwrapped.selection.main.to)).toBe(
      'Theorem 1',
    );
  });

  it('inserts empty wrapper at cursor and removes empty wrapper on second toggle', () => {
    const initial = EditorState.create({
      doc: 'Intro  end',
      selection: EditorSelection.cursor(6),
    });

    const inserted = applyToggle(initial, '\\emph{', '}');
    expect(inserted.doc.toString()).toBe('Intro \\emph{} end');
    expect(inserted.selection.main.empty).toBe(true);
    expect(inserted.selection.main.head).toBe(12); // right inside \emph{|}

    const undone = applyToggle(inserted, '\\emph{', '}');
    expect(undone.doc.toString()).toBe('Intro  end');
    expect(undone.selection.main.empty).toBe(true);
    expect(undone.selection.main.head).toBe(6);
  });

  it('supports multi-cursor wrap and unwrap independently across ranges', () => {
    const initial = EditorState.create({
      doc: 'alpha and beta',
      selection: EditorSelection.create([
        EditorSelection.range(0, 5), // "alpha"
        EditorSelection.range(10, 14), // "beta"
      ]),
      extensions: [EditorState.allowMultipleSelections.of(true)],
    });

    const wrapped = applyToggle(initial, '\\underline{', '}');
    expect(wrapped.doc.toString()).toBe('\\underline{alpha} and \\underline{beta}');
    expect(wrapped.selection.ranges).toHaveLength(2);
    expect(
      wrapped.selection.ranges.map((r) => wrapped.sliceDoc(r.from, r.to)),
    ).toEqual(['alpha', 'beta']);

    const unwrapped = applyToggle(wrapped, '\\underline{', '}');
    expect(unwrapped.doc.toString()).toBe('alpha and beta');
    expect(
      unwrapped.selection.ranges.map((r) => unwrapped.sliceDoc(r.from, r.to)),
    ).toEqual(['alpha', 'beta']);
  });

  it('distinguishes Markdown *italic* from **bold** (including ***bold italic***)', () => {
    // 1. Inside **bold**, pressing italic (*) wraps to ***bold*** instead of stripping bold
    const boldInner = EditorState.create({
      doc: '**bold**',
      selection: EditorSelection.range(2, 6), // "bold"
    });
    const boldItalic = applyToggle(boldInner, '*', '*');
    expect(boldItalic.doc.toString()).toBe('***bold***');
    expect(boldItalic.sliceDoc(boldItalic.selection.main.from, boldItalic.selection.main.to)).toBe(
      'bold',
    );

    // 2. Inside ***bold***, pressing italic (*) unwraps back to **bold**
    const backToBold = applyToggle(boldItalic, '*', '*');
    expect(backToBold.doc.toString()).toBe('**bold**');
    expect(backToBold.sliceDoc(backToBold.selection.main.from, backToBold.selection.main.to)).toBe(
      'bold',
    );

    // 3. Selecting **bold** inclusively + italic (*) wraps to ***bold*** (never strips to *bold*)
    const boldInclusive = EditorState.create({
      doc: '**bold**',
      selection: EditorSelection.range(0, 8),
    });
    const wrappedBold = applyToggle(boldInclusive, '*', '*');
    expect(wrappedBold.doc.toString()).toBe('***bold***');

    // 4. Selecting inner *bold* slice of **bold** + italic (*) does NOT unwrap **bold** into *bold*
    const partialBold = EditorState.create({
      doc: '**bold**',
      selection: EditorSelection.range(1, 7), // "*bold*"
    });
    const wrappedPartial = applyToggle(partialBold, '*', '*');
    expect(wrappedPartial.doc.toString()).toBe('***bold***');

    // 5. Normal *italic* unwraps cleanly both surrounding and inclusively
    const italicState = EditorState.create({
      doc: '*italic*',
      selection: EditorSelection.range(0, 8),
    });
    expect(applyToggle(italicState, '*', '*').doc.toString()).toBe('italic');
  });

  it('preserves LaTeX brace balance so two separate \\textbf commands are never unwrapped across', () => {
    const twoCommands = '\\textbf{a} and \\textbf{b}';

    // Inclusive selection spanning both commands must wrap, NOT strip outer \textbf{ and }
    const inclusiveState = EditorState.create({
      doc: twoCommands,
      selection: EditorSelection.range(0, twoCommands.length),
    });
    const afterInclusive = applyToggle(inclusiveState, '\\textbf{', '}');
    expect(afterInclusive.doc.toString()).toBe('\\textbf{\\textbf{a} and \\textbf{b}}');

    // Selection from inside first \textbf{ to inside second \textbf{ must also NOT unwrap
    const crossSurrounding = EditorState.create({
      doc: twoCommands,
      selection: EditorSelection.range(8, twoCommands.length - 1), // "a} and \\textbf{b"
    });
    const afterCross = applyToggle(crossSurrounding, '\\textbf{', '}');
    expect(afterCross.doc.toString()).toBe('\\textbf{\\textbf{a} and \\textbf{b}}');

    // Nested balanced braces inside a single \textbf{...} unwrap cleanly
    const nested = EditorState.create({
      doc: '\\textbf{hello \\emph{world}}',
      selection: EditorSelection.range(0, 27),
    });
    expect(applyToggle(nested, '\\textbf{', '}').doc.toString()).toBe('hello \\emph{world}');

    // Escaped closing brace \} inside \textbf{...} unwraps cleanly
    const escaped = EditorState.create({
      doc: '\\textbf{a\\}b}',
      selection: EditorSelection.range(0, 13),
    });
    expect(applyToggle(escaped, '\\textbf{', '}').doc.toString()).toBe('a\\}b');

    // Trailing unescaped backslash before } (e.g., \textbf{foo\}) must NOT unwrap
    const trailingBackslash = EditorState.create({
      doc: '\\textbf{foo\\}',
      selection: EditorSelection.range(0, 13),
    });
    expect(applyToggle(trailingBackslash, '\\textbf{', '}').doc.toString()).toBe(
      '\\textbf{\\textbf{foo\\}}',
    );

    // Even trailing backslashes (LaTeX line break \\ before real }) DO unwrap cleanly
    const evenBackslashes = EditorState.create({
      doc: '\\textbf{foo\\\\}',
      selection: EditorSelection.range(0, 14),
    });
    expect(applyToggle(evenBackslashes, '\\textbf{', '}').doc.toString()).toBe('foo\\\\');
  });

  it('strictly no-ops in readOnly editors (Viewer/Reviewer safety)', () => {
    const readOnlyState = EditorState.create({
      doc: 'Protected text',
      selection: EditorSelection.range(0, 9),
      extensions: [EditorState.readOnly.of(true)],
    });

    expect(toggleInlineWrap(readOnlyState, '\\textbf{', '}')).toBeNull();

    const dispatch = vi.fn();
    const fakeView = { state: readOnlyState, dispatch } as unknown as EditorView;
    const cmd = createToggleWrapCommand('\\textbf{', '}');
    expect(cmd(fakeView)).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('exposes all 5 LaTeX and Markdown shortcut specs and builds valid CM6 extensions', () => {
    expect(LATEX_FORMATTING_SHORTCUTS.map((s) => s.key)).toEqual([
      'Mod-b',
      'Mod-i',
      'Mod-u',
      'Mod-e',
      'Mod-Shift-x',
    ]);
    expect(MARKDOWN_FORMATTING_SHORTCUTS.map((s) => s.key)).toEqual([
      'Mod-b',
      'Mod-i',
      'Mod-u',
      'Mod-e',
      'Mod-Shift-x',
    ]);

    const latexState = EditorState.create({
      doc: 'hello',
      extensions: [createFormattingShortcutsExtension('latex')],
    });
    const mdState = EditorState.create({
      doc: 'hello',
      extensions: [createFormattingShortcutsExtension('markdown')],
    });
    expect(latexState.doc.toString()).toBe('hello');
    expect(mdState.doc.toString()).toBe('hello');
  });
});
