import { describe, expect, it } from 'vitest';
import {
  buildSideBySideRows,
  collapseDiffContext,
  computeLineDiff,
  extractMinimalOverlayHunks,
  normalizeLineEndings,
} from '../src/features/lineDiff';

describe('LCS Line-Level Proposal Diff & Minimal Overlay Spans', () => {
  it('normalizes CRLF vs LF so identical content produces zero changes', () => {
    const lf = '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}';
    const crlf = lf.replace(/\n/g, '\r\n');

    expect(normalizeLineEndings(crlf)).toBe(lf);
    const diff = computeLineDiff(lf, crlf, 1);
    expect(diff.every((l) => l.kind === 'context')).toBe(true);
    expect(diff.filter((l) => l.kind !== 'context')).toHaveLength(0);
    expect(extractMinimalOverlayHunks(lf, crlf, 1)).toEqual([]);
  });

  it('produces minimal changed lines and collapses unchanged middle lines when lines 3 and 25 change in a 30-line file', () => {
    const baseLines = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} content`);
    const nextLines = [...baseLines];
    nextLines[2] = '\\usepackage{graphicx}'; // line 3
    nextLines[24] = '\\section{Results and Ablations}'; // line 25

    const baseText = baseLines.join('\n');
    const proposedText = nextLines.join('\n');

    const diff = computeLineDiff(baseText, proposedText, 1);
    const dels = diff.filter((l) => l.kind === 'del');
    const adds = diff.filter((l) => l.kind === 'add');
    const contexts = diff.filter((l) => l.kind === 'context');

    expect(dels).toEqual([{ kind: 'del', oldLine: 3, text: 'Line 3 content' }, { kind: 'del', oldLine: 25, text: 'Line 25 content' }]);
    expect(adds).toEqual([
      { kind: 'add', newLine: 3, text: '\\usepackage{graphicx}' },
      { kind: 'add', newLine: 25, text: '\\section{Results and Ablations}' },
    ]);
    expect(contexts).toHaveLength(28);

    // Smart context collapsing keeps unchanged middle collapsed instead of marking it deleted+added
    const collapsed = collapseDiffContext(diff, 2);
    const collapsedMarkers = collapsed.filter((r) => r.kind === 'collapsed');
    expect(collapsedMarkers.length).toBeGreaterThanOrEqual(1);
    // Between line 5 (3+2) and line 23 (25-2), lines 6..22 = 17 unchanged lines collapsed
    expect(collapsedMarkers[0]).toEqual({ kind: 'collapsed', hiddenCount: 17 });

    // Side-by-side keeps context neutral and aligns del/add horizontally
    const sbs = buildSideBySideRows(collapsed);
    const changeRows = sbs.filter((r) => r.kind === 'change');
    expect(changeRows).toHaveLength(2);
    expect(changeRows[0]).toEqual({
      kind: 'change',
      left: { line: 3, text: 'Line 3 content' },
      right: { line: 3, text: '\\usepackage{graphicx}' },
    });
    expect(changeRows[1]).toEqual({
      kind: 'change',
      left: { line: 25, text: 'Line 25 content' },
      right: { line: 25, text: '\\section{Results and Ablations}' },
    });

    // Inline editor overlay splits coarse hunk into 2 minimal spans (never striking out lines 4..24!)
    const overlays = extractMinimalOverlayHunks(baseText, proposedText, 1);
    expect(overlays).toEqual([
      {
        startLine: 3,
        endLine: 3,
        baseText: 'Line 3 content',
        proposedText: '\\usepackage{graphicx}',
      },
      {
        startLine: 25,
        endLine: 25,
        baseText: 'Line 25 content',
        proposedText: '\\section{Results and Ablations}',
      },
    ]);
  });

  it('handles pure insertions cleanly without marking existing lines as deleted', () => {
    const base = '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}';
    const proposed =
      '\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\nHello.\n\\end{document}';

    const diff = computeLineDiff(base, proposed, 1);
    expect(diff.filter((l) => l.kind === 'del')).toHaveLength(0);
    expect(diff.filter((l) => l.kind === 'add')).toEqual([
      { kind: 'add', newLine: 2, text: '\\usepackage{graphicx}' },
    ]);

    const overlays = extractMinimalOverlayHunks(base, proposed, 1);
    expect(overlays).toHaveLength(1);
    expect(overlays[0].baseText).toBe('');
    expect(overlays[0].proposedText).toBe('\\usepackage{graphicx}');
  });
});
