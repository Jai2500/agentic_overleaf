import { describe, expect, it } from 'vitest';
import katex from 'katex';
import {
  buildMarkdownBlockDecorations,
  clearKatexRenderCache,
  computeFenceStates,
  findMarkdownTables,
  findMultiLineMathBlocks,
  isLineTouchedBySelection,
  isSafeMarkdownLinkUrl,
  isTableEligibleForWidget,
  parseMarkdownInline,
  parseMarkdownLine,
  renderKatexSafe,
  splitTableRowCells,
} from '../src/editor/markdownLivePreview';

describe('Obsidian-style Markdown Live Preview parser helpers', () => {
  it('parses headings (# through ######) and inline tokens inside headings', () => {
    const h1 = parseMarkdownLine('# Introduction to **CoLaTeX**');
    expect(h1.block).toEqual({
      kind: 'heading',
      level: 1,
      markerFrom: 0,
      markerTo: 2,
    });
    expect(h1.inline).toHaveLength(1);
    expect(h1.inline[0]).toMatchObject({ kind: 'bold' });

    const h6 = parseMarkdownLine('###### Deep Note');
    expect(h6.block).toEqual({
      kind: 'heading',
      level: 6,
      markerFrom: 0,
      markerTo: 7,
    });
  });

  it('parses blockquotes, horizontal rules, unordered bullets, and interactive task checkboxes', () => {
    expect(parseMarkdownLine('> Important *caveat*').block).toEqual({
      kind: 'blockquote',
      markerFrom: 0,
      markerTo: 2,
    });

    expect(parseMarkdownLine('---').block).toEqual({ kind: 'hr', from: 0, to: 3 });
    expect(parseMarkdownLine('***').block).toEqual({ kind: 'hr', from: 0, to: 3 });
    expect(parseMarkdownLine('_ _ _').block).toEqual({ kind: 'hr', from: 0, to: 5 });

    const bullet = parseMarkdownLine('  - Bullet item');
    expect(bullet.block).toEqual({ kind: 'bullet', markerFrom: 2, markerTo: 3 });

    const todoText = '- [ ] Write theorem proof';
    const todo = parseMarkdownLine(todoText);
    expect(todo.block).toEqual({
      kind: 'task',
      markerFrom: 0,
      markerTo: 5,
      checkCharOffset: 3,
      checked: false,
    });
    expect(todoText[3]).toBe(' ');

    const doneText = '  * [X] Verify bibliography';
    const done = parseMarkdownLine(doneText);
    expect(done.block).toEqual({
      kind: 'task',
      markerFrom: 2,
      markerTo: 7,
      checkCharOffset: 5,
      checked: true,
    });
    expect(doneText[5]).toBe('X');
  });

  it('parses bold, italic, strikethrough, inline code, and links without misparsing code spans or snake_case', () => {
    const line =
      'Use `**not_bold**` with **bold**, *italic*, ~~old~~, snake_case_var, and [arXiv](https://arxiv.org/abs/1234.5678).';
    const tokens = parseMarkdownInline(line);

    expect(tokens.map((t) => t.kind)).toEqual(['code', 'bold', 'italic', 'strike', 'link']);
    expect(line.slice(tokens[0].kind === 'code' ? tokens[0].contentFrom : 0, tokens[0].kind === 'code' ? tokens[0].contentTo : 0)).toBe('**not_bold**');
    expect(line.slice(tokens[1].kind === 'bold' ? tokens[1].contentFrom : 0, tokens[1].kind === 'bold' ? tokens[1].contentTo : 0)).toBe('bold');
    expect(line.slice(tokens[2].kind === 'italic' ? tokens[2].contentFrom : 0, tokens[2].kind === 'italic' ? tokens[2].contentTo : 0)).toBe('italic');
    expect(line.slice(tokens[3].kind === 'strike' ? tokens[3].contentFrom : 0, tokens[3].kind === 'strike' ? tokens[3].contentTo : 0)).toBe('old');
    expect(tokens[4]).toMatchObject({
      kind: 'link',
      url: 'https://arxiv.org/abs/1234.5678',
    });
    if (tokens[4].kind === 'link') {
      expect(line.slice(tokens[4].labelFrom, tokens[4].labelTo)).toBe('arXiv');
    }

    // Underscore emphasis works on word boundaries
    const underscoreTokens = parseMarkdownInline('This is __strong__ and _em_ here.');
    expect(underscoreTokens.map((t) => t.kind)).toEqual(['bold', 'italic']);
  });

  it('tracks fenced code blocks across lines and suppresses Markdown formatting inside fences', () => {
    const lines = [
      '# Title',
      '```tex',
      '# Not a heading',
      '**not bold** and [not a link](https://example.com)',
      '```',
      '**bold again**',
      '~~~',
      '- not a bullet',
      '~~~',
    ];
    const fenceStates = computeFenceStates(lines.length, (ln) => lines[ln - 1]);

    expect(fenceStates.get(1)).toEqual({ state: 'none' });
    expect(fenceStates.get(2)).toEqual({ state: 'fence_open', lang: 'tex' });
    expect(fenceStates.get(3)).toEqual({ state: 'fence_body' });
    expect(fenceStates.get(4)).toEqual({ state: 'fence_body' });
    expect(fenceStates.get(5)).toEqual({ state: 'fence_close' });
    expect(fenceStates.get(6)).toEqual({ state: 'none' });
    expect(fenceStates.get(7)).toEqual({ state: 'fence_open', lang: undefined });
    expect(fenceStates.get(8)).toEqual({ state: 'fence_body' });
    expect(fenceStates.get(9)).toEqual({ state: 'fence_close' });

    const insideHeading = parseMarkdownLine(lines[2], fenceStates.get(3));
    expect(insideHeading.block).toEqual({ kind: 'code_fence_body' });
    expect(insideHeading.inline).toEqual([]);

    const insideInline = parseMarkdownLine(lines[3], fenceStates.get(4));
    expect(insideInline.block).toEqual({ kind: 'code_fence_body' });
    expect(insideInline.inline).toEqual([]);

    const afterFence = parseMarkdownLine(lines[5], fenceStates.get(6));
    expect(afterFence.block).toBeNull();
    expect(afterFence.inline.map((t) => t.kind)).toEqual(['bold']);
  });

  it('detects active-line overlap accurately so focused lines reveal raw Markdown syntax', () => {
    // Line spans [10, 30]
    expect(isLineTouchedBySelection(10, 30, [{ from: 0, to: 9 }])).toBe(false);
    expect(isLineTouchedBySelection(10, 30, [{ from: 10, to: 10 }])).toBe(true);
    expect(isLineTouchedBySelection(10, 30, [{ from: 20, to: 20 }])).toBe(true);
    expect(isLineTouchedBySelection(10, 30, [{ from: 30, to: 30 }])).toBe(true);
    expect(isLineTouchedBySelection(10, 30, [{ from: 31, to: 45 }])).toBe(false);
    // Multi-line selection spanning across the line
    expect(isLineTouchedBySelection(10, 30, [{ from: 5, to: 40 }])).toBe(true);
  });

  it('validates safe HTTP(S) link URLs for Ctrl/Cmd+Click opening', () => {
    expect(isSafeMarkdownLinkUrl('https://colatex.org/docs')).toBe(true);
    expect(isSafeMarkdownLinkUrl('http://127.0.0.1:8443')).toBe(true);
    expect(isSafeMarkdownLinkUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeMarkdownLinkUrl('data:text/html,hi')).toBe(false);
    expect(isSafeMarkdownLinkUrl('./relative.md')).toBe(false);
  });

  it('parses inline $...$ and single-line $$...$$ math without misparsing underscores as italic', () => {
    const line = 'Compute $x_1 + x_2 = y_n$ and $$E = m c^2$$ then *italic*.';
    const tokens = parseMarkdownInline(line);

    expect(tokens.map((t) => t.kind)).toEqual(['math_inline', 'math_display', 'italic']);
    expect(tokens[0]).toMatchObject({ kind: 'math_inline', expr: 'x_1 + x_2 = y_n' });
    expect(tokens[1]).toMatchObject({ kind: 'math_display', expr: 'E = m c^2' });
  });

  it('does not treat escaped \\$ or currency like $5 and $10 or inline code `$x$` as math', () => {
    expect(parseMarkdownInline('Costs \\$5 and \\$10 total.')).toEqual([]);
    expect(parseMarkdownInline('Budget is $5 and $10 per run.')).toEqual([]);
    expect(parseMarkdownInline('Price range $5.00-$10.00.')).toEqual([]);

    const codeMath = parseMarkdownInline('Literal `$x_1 + x_2$` stays code.');
    expect(codeMath.map((t) => t.kind)).toEqual(['code']);
  });

  it('finds multi-line $$...$$ display blocks, skips fenced code blocks, and reveals on selection overlap', () => {
    const lines = [
      'Intro text',
      '$$',
      '\\begin{aligned}',
      'a_1 &= b_1 + c_1 \\\\',
      '\\end{aligned}',
      '$$',
      '```tex',
      '$$',
      'x = 1',
      '$$',
      '```',
      'Single-line $$x + y$$ stays inline',
    ];
    let offset = 0;
    const lineInfos = lines.map((text) => {
      const from = offset;
      const to = offset + text.length;
      offset = to + 1;
      return { from, to, text };
    });

    const blocks = findMultiLineMathBlocks(lineInfos.length, (ln) => lineInfos[ln - 1]);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      startLine: 2,
      endLine: 6,
      from: lineInfos[1].from,
      to: lineInfos[5].to,
      expr: '\\begin{aligned}\na_1 &= b_1 + c_1 \\\\\n\\end{aligned}',
    });

    // Selection outside [from, to] renders math; selection inside reveals raw LaTeX
    expect(isLineTouchedBySelection(blocks[0].from, blocks[0].to, [{ from: 0, to: 0 }])).toBe(
      false,
    );
    expect(
      isLineTouchedBySelection(blocks[0].from, blocks[0].to, [
        { from: lineInfos[3].from + 2, to: lineInfos[3].from + 2 },
      ]),
    ).toBe(true);
  });

  it('renders KaTeX safely with trust: false (blocks javascript: href XSS) and returns null while unloaded', () => {
    clearKatexRenderCache();
    expect(renderKatexSafe('x_1 + x_2', false, null)).toBeNull();

    const safeHtml = renderKatexSafe('x_1 + x_2', false, katex);
    expect(safeHtml).toContain('katex');

    // trust: false must refuse \href{javascript:...} (never emit an executable javascript: href)
    const untrustedHtml = renderKatexSafe('\\href{javascript:alert(1)}{click}', false, katex);
    expect(untrustedHtml).not.toBeNull();
    expect(untrustedHtml).not.toContain('href="javascript:');
  });

  it('recursively parses math, code, and nested formatting inside bold, italic, strikethrough, and link spans', () => {
    const boldWithLoss = parseMarkdownInline('**The loss is $\\mathcal{L} = x^2$ here**');
    expect(boldWithLoss.map((t) => t.kind)).toEqual(['bold', 'math_inline']);
    expect(boldWithLoss[1]).toMatchObject({ kind: 'math_inline', expr: '\\mathcal{L} = x^2' });

    const boldMathOnly = parseMarkdownInline('**$E = mc^2$**');
    expect(boldMathOnly.map((t) => t.kind)).toEqual(['bold', 'math_inline']);
    expect(boldMathOnly[0]).toMatchObject({ kind: 'bold', from: 0, to: 14, contentFrom: 2, contentTo: 12 });
    expect(boldMathOnly[1]).toMatchObject({ kind: 'math_inline', from: 2, to: 12, expr: 'E = mc^2' });

    // Must not prematurely close bold on `*` inside math or `**` inside code
    const boldWithStarInMathAndCode = parseMarkdownInline('**$a * b$ and `code`**');
    expect(boldWithStarInMathAndCode.map((t) => t.kind)).toEqual(['bold', 'math_inline', 'code']);
    expect(boldWithStarInMathAndCode[0]).toMatchObject({ kind: 'bold', from: 0, to: 22 });
    expect(boldWithStarInMathAndCode[1]).toMatchObject({ kind: 'math_inline', expr: 'a * b' });

    const italicWithMath = parseMarkdownInline('*italic with $x_1$*');
    expect(italicWithMath.map((t) => t.kind)).toEqual(['italic', 'math_inline']);
    expect(italicWithMath[1]).toMatchObject({ kind: 'math_inline', expr: 'x_1' });

    const linkWithMath = parseMarkdownInline('[$x^2$](https://example.com)');
    expect(linkWithMath.map((t) => t.kind)).toEqual(['link', 'math_inline']);
    expect(linkWithMath[0]).toMatchObject({ kind: 'link', url: 'https://example.com' });
    expect(linkWithMath[1]).toMatchObject({ kind: 'math_inline', expr: 'x^2' });

    const strikeWithMath = parseMarkdownInline('~~old $y_0$~~');
    expect(strikeWithMath.map((t) => t.kind)).toEqual(['strike', 'math_inline']);
    expect(strikeWithMath[1]).toMatchObject({ kind: 'math_inline', expr: 'y_0' });
  });

  it('splits GFM table cells while respecting optional outer pipes, escaped \\|, inline code, and $|x|$ math pipes', () => {
    expect(splitTableRowCells('| Method | Loss | Accuracy |')).toEqual([
      'Method',
      'Loss',
      'Accuracy',
    ]);
    expect(splitTableRowCells('Method | Loss | Accuracy')).toEqual([
      'Method',
      'Loss',
      'Accuracy',
    ]);
    expect(splitTableRowCells('| Norm | $|x|_2$ | `a|b` | foo\\|bar |')).toEqual([
      'Norm',
      '$|x|_2$',
      '`a|b`',
      'foo|bar',
    ]);
    expect(splitTableRowCells('Not a table row at all')).toEqual([]);
    expect(splitTableRowCells('Contains only math pipe $|x|$ here')).toEqual([]);
  });

  it('scans GFM tables with alignments and body rows, excludes fenced code blocks, and reveals on selection overlap', () => {
    const lines = [
      'Results summary:',
      '| Method | Metric | Score |',
      '|:---|:---:|---:|',
      '| **Ours** | $|x|_2$ | 94.2 |',
      '| Baseline | `l2` | 88.1 |',
      '',
      '```markdown',
      '| Not | A | Table |',
      '| --- | --- | --- |',
      '| Inside | Code | Fence |',
      '```',
    ];
    let offset = 0;
    const lineInfos = lines.map((text) => {
      const from = offset;
      const to = offset + text.length;
      offset = to + 1;
      return { from, to, text };
    });

    const tables = findMarkdownTables(lineInfos.length, (ln) => lineInfos[ln - 1]);
    expect(tables).toHaveLength(1);
    expect(tables[0]).toMatchObject({
      startLine: 2,
      endLine: 5,
      from: lineInfos[1].from,
      to: lineInfos[4].to,
      headers: ['Method', 'Metric', 'Score'],
      alignments: ['left', 'center', 'right'],
      hasMath: true,
    });
    expect(tables[0].rows).toEqual([
      { lineNumber: 4, lineFrom: lineInfos[3].from, cells: ['**Ours**', '$|x|_2$', '94.2'] },
      { lineNumber: 5, lineFrom: lineInfos[4].from, cells: ['Baseline', '`l2`', '88.1'] },
    ]);

    // Cursor outside table renders table widget; cursor inside reveals raw Markdown table
    expect(isLineTouchedBySelection(tables[0].from, tables[0].to, [{ from: 0, to: 0 }])).toBe(
      false,
    );
    expect(
      isLineTouchedBySelection(tables[0].from, tables[0].to, [
        { from: lineInfos[3].from + 4, to: lineInfos[3].from + 4 },
      ]),
    ).toBe(true);
  });

  it('bounds single-table widgets (150-row table stays raw Markdown) and handles 5,000 math blocks + [a]( lines in <50ms', () => {
    // 1. Adversarial link-paren scan [a]( repeated 2000x
    const tLink0 = performance.now();
    expect(parseMarkdownInline('[a]('.repeat(2000))).toEqual([]);
    expect(parseMarkdownInline(`${'[a]('.repeat(1999)}x)`)).toHaveLength(1);
    expect(performance.now() - tLink0).toBeLessThan(50);

    // 2. 5,000 multi-line math blocks scanned by findMarkdownTables in O(Lines)
    const mathLines: Array<{ from: number; to: number; text: string }> = [];
    let pos = 0;
    for (let i = 0; i < 5_000; i += 1) {
      for (const text of ['$$', 'x', '$$']) {
        mathLines.push({ from: pos, to: pos + text.length, text });
        pos += text.length + 1;
      }
    }
    const tMath0 = performance.now();
    const mathBlocks = findMultiLineMathBlocks(mathLines.length, (ln) => mathLines[ln - 1]);
    const tablesInMathDoc = findMarkdownTables(
      mathLines.length,
      (ln) => mathLines[ln - 1],
      undefined,
      mathBlocks,
    );
    expect(mathBlocks).toHaveLength(5_000);
    expect(tablesInMathDoc).toEqual([]);
    expect(performance.now() - tMath0).toBeLessThan(50);

    // 3. 150-row table skips widget replacement cleanly
    const tableLines = [
      '| Col A | Col B |',
      '| --- | --- |',
      ...Array.from({ length: 150 }, (_, i) => `| row ${i} | $x_${i}$ |`),
    ];
    let tOff = 0;
    const tLineInfos = tableLines.map((text) => {
      const from = tOff;
      const to = from + text.length;
      tOff = to + 1;
      return { from, to, text };
    });
    const bigTables = findMarkdownTables(tLineInfos.length, (ln) => tLineInfos[ln - 1]);
    expect(bigTables).toHaveLength(1);
    expect(bigTables[0].rows).toHaveLength(150);
    expect(isTableEligibleForWidget(bigTables[0])).toBe(false);
    const decos = buildMarkdownBlockDecorations([], bigTables, [{ from: 0, to: 0 }]);
    expect(decos.size).toBe(0);
  });
});
