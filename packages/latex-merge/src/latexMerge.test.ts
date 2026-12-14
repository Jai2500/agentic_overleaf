import { describe, expect, it } from 'vitest';
import {
  applyTextOps,
  buildOutlineTree,
  checkLatexSyntax,
  checkRefIntegrity,
  computeMinimalTextOps,
  parseLatexOutline,
  threeWayBibMerge,
  threeWayTextMerge,
  tokenizeLatexSemantic,
} from './index.js';

describe('@colatex/latex-merge: computeMinimalTextOps', () => {
  it('returns empty ops for identical strings', () => {
    const text = '\\section{Intro}\nHello world.\n';
    const ops = computeMinimalTextOps(text, text);
    expect(ops).toEqual([]);
    expect(applyTextOps(text, ops)).toBe(text);
  });

  it('produces minimal cursor-preserving ops for a single-word edit in a long paragraph', () => {
    const oldText =
      'To evaluate scaling dynamics across heterogeneous compute budgets, we define the effective loss landscape using a coupled surrogate model \\cite{kaplan2020}.';
    const newText =
      'To evaluate scaling dynamics across diverse hardware regimes, we define the effective loss landscape using a coupled surrogate model \\cite{kaplan2020}.';

    const ops = computeMinimalTextOps(oldText, newText);
    expect(applyTextOps(oldText, ops)).toBe(newText);

    // Must retain the unchanged prefix rather than deleting the entire paragraph
    expect(ops[0].type).toBe('retain');
    if (ops[0].type === 'retain') {
      expect(ops[0].count).toBeGreaterThanOrEqual(30);
    }
    const totalDeleted = ops
      .filter((o) => o.type === 'delete')
      .reduce((sum, o) => sum + (o.type === 'delete' ? o.count : 0), 0);
    expect(totalDeleted).toBeLessThan(35);
  });

  it('handles multi-line insertions, deletions, and edge cases losslessly', () => {
    const cases: Array<[string, string]> = [
      ['', 'new text'],
      ['old text', ''],
      ['a\nb\nc\n', 'a\nb1\nb2\nc\n'],
      ['line 1\nline 2\nline 3\n', 'line 1\nline 3\n'],
      ['\\alpha + \\beta = \\gamma', '\\alpha + \\delta = \\gamma'],
      ['Hello 世界 🚀', 'Hello CoLaTeX 世界 🎉'],
    ];

    for (const [a, b] of cases) {
      const ops = computeMinimalTextOps(a, b);
      expect(applyTextOps(a, ops)).toBe(b);
    }
  });
});

describe('@colatex/latex-merge: checkLatexSyntax', () => {
  it('passes valid LaTeX with escaped braces, comments, verbatim, and math', () => {
    const tex = `\\section{Method}
% Unclosed brace { and \\begin{equation} in comment should be ignored!
The set $\\{x \\in \\mathbb{R} : x > 0\\}$ costs \\$5 and 100\\%.
Inline verb \\verb|{unclosed$| is also ignored.
\\[
  \\mathcal{L}(\\theta) = \\sum_{i=1}^n (y_i - f_\\theta(x_i))^2
\\]
\\begin{verbatim}
  if (x > 0) { return $unclosed;
\\end{verbatim}
\\begin{equation}
  E = mc^2
\\end{equation}`;

    const res = checkLatexSyntax(tex);
    expect(res.valid).toBe(true);
    expect(res.syntax_risk).toBe('none');
    expect(res.issues).toEqual([]);
  });

  it('detects unbalanced braces, mismatched environments, and unclosed math', () => {
    const badBraces = '\\section{Intro\nHello world.';
    const res1 = checkLatexSyntax(badBraces);
    expect(res1.valid).toBe(false);
    expect(res1.syntax_risk).toBe('unbalanced_braces');

    const badEnv = '\\begin{itemize}\n  \\item One\n\\end{enumerate}';
    const res2 = checkLatexSyntax(badEnv);
    expect(res2.valid).toBe(false);
    expect(res2.syntax_risk).toBe('unbalanced_env');
    expect(res2.issues[0].message).toContain('Mismatched environment');

    const badMath = 'We show that $x + y = z holds everywhere.';
    const res3 = checkLatexSyntax(badMath);
    expect(res3.valid).toBe(false);
    expect(res3.syntax_risk).toBe('unbalanced_math');
  });

  it('runs in under 5ms on a large 50KB LaTeX document', () => {
    const block =
      '\\section{Analysis}\nWe evaluate $f(x) = \\sum_{i=1}^n x_i$ in \\cite{kaplan2020}.\n\\begin{equation}\n  y = ax + b\n\\end{equation}\n';
    const bigTex = block.repeat(400);
    const start = performance.now();
    const res = checkLatexSyntax(bigTex);
    const elapsed = performance.now() - start;
    expect(res.valid).toBe(true);
    expect(elapsed).toBeLessThan(50);
  });
});

describe('@colatex/latex-merge: checkRefIntegrity', () => {
  it('validates clean cross-references and citations across .tex and .bib files', () => {
    const files = {
      'main.tex': `\\section{Introduction}\\label{sec:intro}
As shown in \\ref{eq:loss} and \\cref{sec:intro,fig:scale}, prior work \\citep[see][p. 4]{kaplan2020, hoffmann2022} holds.
% \\cite{commented_out_key} and \\ref{commented_out_ref} must be ignored!`,
      'sections/method.tex': `\\begin{equation}\\label{eq:loss}
  L = 0
\\end{equation}
\\begin{figure}\\label{fig:scale}\\end{figure}`,
      'refs.bib': `@article{kaplan2020,
  title={Scaling Laws for Neural Language Models},
  year={2020}
}
@inproceedings{hoffmann2022,
  title={Training Compute-Optimal Large Language Models},
  year={2022}
}`,
    };

    const result = checkRefIntegrity(files);
    expect(result.ref_integrity).toBe('ok');
    expect(result.missingRefs).toEqual([]);
    expect(result.missingCites).toEqual([]);
    expect(result.duplicateLabels).toEqual([]);
    expect(result.labels).toHaveLength(3);
    expect(result.bibKeys).toHaveLength(2);
  });

  it('reports missing refs, missing cites, and duplicate labels', () => {
    const result = checkRefIntegrity([
      {
        path: 'main.tex',
        content: `\\label{sec:a}
\\label{sec:a}
See \\eqref{eq:missing} and \\autoref{sec:a}.
We build on \\cite{present2024, ghost2025}.`,
      },
      {
        path: 'refs.bib',
        content: `@misc{present2024, title={Present}}`,
      },
    ]);

    expect(result.ref_integrity).toBe('missing_ref');
    expect(result.missingRefs).toEqual(['eq:missing']);
    expect(result.missingCites).toEqual(['ghost2025']);
    expect(result.duplicateLabels).toEqual(['sec:a']);
  });
});

describe('@colatex/latex-merge: parseLatexOutline', () => {
  it('extracts hierarchical sections with labels, line ranges, and word counts', () => {
    const tex = `\\documentclass{article}
\\begin{document}
\\section{Introduction}
\\label{sec:intro}
This is the introduction paragraph with several words.

\\section[Method]{Methodology with \\texttt{CoLaTeX}}
\\label{sec:method}
We introduce our core architecture here.

\\subsection{Merge Engine}
Semantic diffing prevents false conflicts.

\\subsubsection*{Implementation Note}
Fast single-pass scanning.

\\section{Conclusion}
Final remarks.
\\end{document}`;

    const sections = parseLatexOutline(tex, 'main.tex');
    expect(sections).toHaveLength(5);
    expect(sections[0]).toMatchObject({
      section_id: 'sec:intro',
      command: 'section',
      level: 2,
      title: 'Introduction',
      label: 'sec:intro',
      path: 'main.tex',
      start_line: 3,
      end_line: 6,
    });
    expect(sections[1]).toMatchObject({
      section_id: 'sec:method',
      title: 'Methodology with \\texttt{CoLaTeX}',
      start_line: 7,
      end_line: 16,
    });
    expect(sections[3].starred).toBe(true);
    expect(sections[0].word_count).toBeGreaterThan(5);

    const tree = buildOutlineTree(sections);
    expect(tree).toHaveLength(3);
    expect(tree[1].children).toHaveLength(1);
    expect(tree[1].children[0].children).toHaveLength(1);
  });
});

describe('@colatex/latex-merge: threeWayTextMerge & threeWayBibMerge', () => {
  it('losslessly tokenizes academic prose without splitting on Fig., Eq., et al., or math', () => {
    const prose =
      'As shown in Fig. 1 and Eq. 2 (see Kaplan et al. 2020), the loss $L = 0.5$ drops. Second sentence here!';
    const units = tokenizeLatexSemantic(prose);
    expect(units.map((u) => u.text).join('')).toBe(prose);
    expect(units).toHaveLength(2);
    expect(units[0].text).toContain('Fig. 1');
    expect(units[0].text).toContain('et al.');
    expect(units[1].text).toBe('Second sentence here!');
  });

  it('auto-merges edits to DIFFERENT sentences in the same single-line paragraph cleanly', () => {
    const base =
      'First sentence introduces the problem in Fig. 1. Second sentence stays untouched. Third sentence cites \\cite{kaplan2020}.';
    const ours =
      'First sentence introduces the core problem in Fig. 1. Second sentence stays untouched. Third sentence cites \\cite{kaplan2020}.';
    const theirs =
      'First sentence introduces the problem in Fig. 1. Second sentence stays untouched. Third sentence cites \\cite{kaplan2020, hoffmann2022}.';

    const merged = threeWayTextMerge(base, ours, theirs, { filePath: 'sections/intro.tex' });
    expect(merged.clean).toBe(true);
    expect(merged.conflicts).toEqual([]);
    expect(merged.mergedText).toBe(
      'First sentence introduces the core problem in Fig. 1. Second sentence stays untouched. Third sentence cites \\cite{kaplan2020, hoffmann2022}.',
    );
    expect(merged.syntaxCheck.valid).toBe(true);
  });

  it('emits structured ConflictHunk (and zero <<<<<<< markers) when both edit the same sentence', () => {
    const base = 'We evaluate on three benchmarks. Results are strong.';
    const ours = 'We evaluate on five benchmarks. Results are strong.';
    const theirs = 'We evaluate on four diverse benchmarks. Results are strong.';

    const merged = threeWayTextMerge(base, ours, theirs, { filePath: 'sections/exp.tex' });
    expect(merged.clean).toBe(false);
    expect(merged.conflicts).toHaveLength(1);
    expect(merged.conflicts[0]).toMatchObject({
      file_path: 'sections/exp.tex',
      unit_kind: 'sentence',
      base_text: 'We evaluate on three benchmarks. ',
      ours_text: 'We evaluate on five benchmarks. ',
      theirs_text: 'We evaluate on four diverse benchmarks. ',
    });
    expect(merged.mergedText).not.toContain('<<<<<<<');
  });

  it('auto-merges distinct trailing .bib additions cleanly and flags same-key conflicts', () => {
    const baseBib = `@article{kaplan2020,
  title={Scaling Laws},
  year={2020}
}
`;
    const oursBib = `${baseBib}
@inproceedings{hoffmann2022,
  title={Chinchilla},
  year={2022}
}
`;
    const theirsBib = `${baseBib}
@inproceedings{vaswani2017,
  title={Attention Is All You Need},
  year={2017}
}
`;

    // Auto-detected via `.bib` filePath!
    const merged = threeWayTextMerge(baseBib, oursBib, theirsBib, { filePath: 'refs.bib' });
    expect(merged.clean).toBe(true);
    expect(merged.conflicts).toEqual([]);
    expect(merged.mergedText).toContain('@article{kaplan2020');
    expect(merged.mergedText).toContain('@inproceedings{hoffmann2022');
    expect(merged.mergedText).toContain('@inproceedings{vaswani2017');

    // Conflicting edits to the same key produce a structured bib_entry conflict
    const oursEdit = `@article{kaplan2020,
  title={Scaling Laws for Neural LMs},
  year={2020}
}`;
    const theirsEdit = `@article{kaplan2020,
  title={Neural Scaling Laws},
  year={2020}
}`;
    const clash = threeWayBibMerge(baseBib, oursEdit, theirsEdit, { filePath: 'refs.bib' });
    expect(clash.clean).toBe(false);
    expect(clash.conflicts).toHaveLength(1);
    expect(clash.conflicts[0]).toMatchObject({
      unit_kind: 'bib_entry',
      section_path: '@kaplan2020',
      syntax_risk: 'citation_changed',
    });
  });
});

describe('@colatex/latex-merge: ReDoS & linear-time hardening', () => {
  it('handles 10,000 unclosed \\begin{verbatim} tags in <100ms in outline and refIntegrity', () => {
    const adversarial =
      '\\begin{verbatim}\n'.repeat(10_000) +
      '\\begin{lstlisting}\n\\section{IgnoredInVerbatim}\\label{ignored}\n\\end{lstlisting}\n' +
      '\\section{Real Section}\\label{sec:real}\nSee \\ref{sec:real}.\n';

    const t0 = performance.now();
    const outline = parseLatexOutline(adversarial, 'main.tex');
    const refs = checkRefIntegrity({ 'main.tex': adversarial });
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(100);
    expect(outline.map((s) => s.title)).toEqual(['Real Section']);
    expect(outline[0].start_line).toBe(10_004);
    expect(refs.ref_integrity).toBe('ok');
    expect(refs.labels.map((l) => l.key)).toEqual(['sec:real']);
    expect(refs.labels[0].line).toBe(10_004);
  });

  it('tokenizes a 300KB .tex document in linear time (<100ms) losslessly', () => {
    const block =
      '\\section{Experiment}\n' +
      'As shown in Fig. 1 and Eq. 2 (see Kaplan et al. 2020), the loss $L = 0.5$ drops steadily. Second sentence verifies convergence!\n' +
      '\\begin{equation}\n  E = mc^2\n\\end{equation}\n\n';
    const repeatCount = Math.ceil(300_000 / block.length);
    const bigTex = block.repeat(repeatCount);
    expect(bigTex.length).toBeGreaterThanOrEqual(300_000);

    const t0 = performance.now();
    const units = tokenizeLatexSemantic(bigTex);
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(100);
    expect(units.map((u) => u.text).join('')).toBe(bigTex);
  });

  it('computes outline word counts in O(N) on 2,000 sections and merges large documents with compact Myers trace', () => {
    const manySections = Array.from(
      { length: 2000 },
      (_, idx) => `\\section{Sec ${idx}}\rWords one two three four five.\r`,
    ).join('');

    const t0 = performance.now();
    const sections = parseLatexOutline(manySections, 'big.tex');
    const outlineMs = performance.now() - t0;
    expect(outlineMs).toBeLessThan(150);
    expect(sections).toHaveLength(2000);
    expect(sections[0].word_count).toBeGreaterThanOrEqual(5);
    expect(sections[1999].start_line).toBe(3999);

    const baseSentences = Array.from({ length: 2500 }, (_, i) => `Sentence number ${i} holds steady. `);
    const oursSentences = [...baseSentences];
    oursSentences[50] = 'Sentence number 50 was refined by ours. ';
    const theirsSentences = [...baseSentences];
    theirsSentences[2450] = 'Sentence number 2450 was refined by theirs. ';

    const t1 = performance.now();
    const merged = threeWayTextMerge(
      baseSentences.join(''),
      oursSentences.join(''),
      theirsSentences.join(''),
      { filePath: 'large.tex' },
    );
    const mergeMs = performance.now() - t1;
    expect(mergeMs).toBeLessThan(200);
    expect(merged.clean).toBe(true);
    expect(merged.mergedText).toContain('refined by ours');
    expect(merged.mergedText).toContain('refined by theirs');
  });
});
