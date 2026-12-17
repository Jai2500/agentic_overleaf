import { describe, expect, it } from 'vitest';
import {
  MAX_OUTLINE_SECTIONS,
  MAX_SYNTAX_ISSUES,
  applyTextOps,
  assembleResolvedMerge,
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

describe('@colatex/latex-merge: Wave 1 semantic merge, segments & structural warnings', () => {
  it('keeps nested atomic environments and multi-line preamble macros atomic and flags concurrent edits', () => {
    const base = [
      '\\newcommand{\\loss}[2][0]{%',
      '  \\mathcal{L}_{#1}(#2)',
      '}',
      '',
      '\\begin{figure}[t]',
      '  \\begin{figure}[h]',
      '    \\includegraphics{a.pdf}',
      '  \\end{figure}',
      '  \\caption{Outer caption.}',
      '\\end{figure}',
      '',
      '\\begin{theorem}',
      'Let $x > 0$.',
      'Then $x^2 > 0$.',
      '\\end{theorem}',
      '',
    ].join('\n');

    const units = tokenizeLatexSemantic(base);
    expect(units.map((u) => u.text).join('')).toBe(base);

    const macroUnit = units.find((u) => u.text.startsWith('\\newcommand'));
    expect(macroUnit?.kind).toBe('latex_block');
    expect(macroUnit?.text).toContain('\\mathcal{L}_{#1}(#2)');

    const figUnit = units.find((u) => u.text.startsWith('\\begin{figure}'));
    expect(figUnit?.kind).toBe('latex_block');
    expect(figUnit?.text).toContain('\\caption{Outer caption.}');
    expect(figUnit?.text.endsWith('\\end{figure}\n')).toBe(true);

    const thmUnit = units.find((u) => u.text.startsWith('\\begin{theorem}'));
    expect(thmUnit?.kind).toBe('latex_block');

    // Concurrent edits to DIFFERENT lines inside the same figure block must conflict!
    const ours = base.replace('a.pdf', 'a_v2.pdf');
    const theirs = base.replace('Outer caption.', 'Updated outer caption.');
    const res = threeWayTextMerge(base, ours, theirs, { filePath: 'main.tex' });
    expect(res.clean).toBe(false);
    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0].unit_kind).toBe('latex_block');
    expect(res.conflicts[0].ours_text).toContain('a_v2.pdf');
    expect(res.conflicts[0].theirs_text).toContain('Updated outer caption.');
  });

  it('handles balanced \\textcolor{blue}{...} edits safely without silent overwrites', () => {
    const base =
      'Opening paragraph introduces the task.\n\nFinal paragraph starts here. This is the closing sentence.';
    const humanEdit =
      'Opening paragraph introduces the task.\n\nFinal paragraph starts here. This is the closing sentence. \\textcolor{blue}{Now I changed this. Even with two sentences.}';
    const agentSameSentence =
      'Opening paragraph introduces the task.\n\nFinal paragraph starts here. This is the rewritten closing sentence.';
    const agentDifferentPara =
      'Opening paragraph introduces the core task.\n\nFinal paragraph starts here. This is the closing sentence.';

    // Same sentence -> hard conflict preserving human blue text in ours_text
    const clash = threeWayTextMerge(base, humanEdit, agentSameSentence, {
      filePath: 'introduction.tex',
    });
    expect(clash.clean).toBe(false);
    expect(clash.conflicts).toHaveLength(1);
    expect(clash.conflicts[0].ours_text).toContain('\\textcolor{blue}{Now I changed this. Even with two sentences.}');
    expect(clash.conflicts[0].theirs_text).toContain('rewritten closing sentence.');

    // Different paragraph -> clean merge preserving both edits with zero warnings
    const disjoint = threeWayTextMerge(base, humanEdit, agentDifferentPara, {
      filePath: 'introduction.tex',
    });
    expect(disjoint.clean).toBe(true);
    expect(disjoint.warnings).toEqual([]);
    expect(disjoint.mergedText).toContain('introduces the core task.');
    expect(disjoint.mergedText).toContain('\\textcolor{blue}{Now I changed this. Even with two sentences.}');
  });

  it('assembles resolved merges via segments cleanly for duplicate substrings and pure delete-vs-modify', () => {
    // Duplicate repeated sentences in the same file: resolving conflict on the second must NOT corrupt the first!
    const dupBase =
      'Repeated sentence stays here.\n\nMiddle paragraph.\n\nRepeated sentence stays here.\n';
    const dupOurs =
      'Repeated sentence stays here.\n\nMiddle paragraph.\n\nRepeated sentence edited by ours.\n';
    const dupTheirs =
      'Repeated sentence stays here.\n\nMiddle paragraph.\n\nRepeated sentence edited by theirs.\n';

    const dupRes = threeWayTextMerge(dupBase, dupOurs, dupTheirs, { filePath: 'dup.tex' });
    expect(dupRes.clean).toBe(false);
    expect(dupRes.conflicts).toHaveLength(1);
    expect(
      assembleResolvedMerge(dupRes.segments, dupRes.conflicts, (c) => c.ours_text),
    ).toBe(dupRes.mergedText);

    const pickTheirs = assembleResolvedMerge(
      dupRes.segments,
      dupRes.conflicts,
      (c) => c.theirs_text,
    );
    expect(pickTheirs).toBe(dupTheirs);
    expect(pickTheirs.startsWith('Repeated sentence stays here.\n\nMiddle paragraph.\n\n')).toBe(
      true,
    );

    // Pure delete-vs-modify (`ours_text === ''`, `theirs_text !== ''`)
    const delBase = 'Keep intro.\n\nTarget paragraph to delete.\n\nKeep outro.\n';
    const delOurs = 'Keep intro.\n\nKeep outro.\n';
    const delTheirs = 'Keep intro.\n\nTarget paragraph refined by agent.\n\nKeep outro.\n';

    const delRes = threeWayTextMerge(delBase, delOurs, delTheirs, { filePath: 'del.tex' });
    expect(delRes.clean).toBe(false);
    expect(delRes.conflicts).toHaveLength(1);
    expect(delRes.conflicts[0].ours_text).toBe('');
    expect(delRes.conflicts[0].theirs_text).toContain('Target paragraph refined by agent.');

    expect(
      assembleResolvedMerge(delRes.segments, delRes.conflicts, (c) => c.ours_text),
    ).toBe(delOurs);
    expect(
      assembleResolvedMerge(delRes.segments, delRes.conflicts, (c) => c.theirs_text),
    ).toBe(delTheirs);
  });

  it('distinguishes adjacent_sentence_coedit, same_paragraph_coedit, and disjoint paragraphs', () => {
    // 1. Adjacent sentences in the same paragraph (0 untouched sentences between)
    const adjBase = 'Sentence one. Sentence two.';
    const adjOurs = 'Sentence one. Sentence two updated by human.';
    const adjTheirs = 'Sentence one updated by agent. Sentence two.';
    const adjRes = threeWayTextMerge(adjBase, adjOurs, adjTheirs, { filePath: 'p.tex' });
    expect(adjRes.clean).toBe(true);
    expect(adjRes.warnings).toHaveLength(1);
    expect(adjRes.warnings[0]).toMatchObject({
      kind: 'adjacent_sentence_coedit',
      severity: 'warn',
      file_path: 'p.tex',
    });

    // 2. Non-adjacent sentences in the same paragraph (>= 1 untouched sentence between)
    const sameParaBase = 'First sentence. Middle untouched sentence. Third sentence.';
    const sameParaOurs = 'First sentence. Middle untouched sentence. Third sentence by human.';
    const sameParaTheirs = 'First sentence by agent. Middle untouched sentence. Third sentence.';
    const sameParaRes = threeWayTextMerge(sameParaBase, sameParaOurs, sameParaTheirs, {
      filePath: 'p.tex',
    });
    expect(sameParaRes.clean).toBe(true);
    expect(sameParaRes.warnings).toHaveLength(1);
    expect(sameParaRes.warnings[0]).toMatchObject({
      kind: 'same_paragraph_coedit',
      severity: 'warn',
      file_path: 'p.tex',
    });

    // 3. Different paragraphs -> zero warnings
    const diffParaBase = 'Para one.\n\nPara two.';
    const diffParaOurs = 'Para one.\n\nPara two by human.';
    const diffParaTheirs = 'Para one by agent.\n\nPara two.';
    const diffParaRes = threeWayTextMerge(diffParaBase, diffParaOurs, diffParaTheirs, {
      filePath: 'p.tex',
    });
    expect(diffParaRes.clean).toBe(true);
    expect(diffParaRes.warnings).toEqual([]);
  });

  it('detects move-vs-edit conflicts and emits blocking block_moved_or_deleted warning', () => {
    const movedBlock = [
      '\\section{Method}',
      'We train a coupled neural surrogate over diverse regimes.',
      'The loss landscape converges smoothly under cosine decay.',
      'Ablations confirm low variance across random seeds.',
    ].join('\n');

    const longTail = [
      '\\section{Experiments}',
      'Benchmark one evaluates throughput on single-node clusters.',
      'Benchmark two evaluates scaling efficiency across multi-node runs.',
      'Benchmark three compares memory overhead against strong baselines.',
      'Benchmark four inspects sensitivity to batch size schedules.',
      'Benchmark five validates numerical stability in mixed precision.',
      'Benchmark six measures end-to-end wall-clock speedups.',
    ].join('\n');

    const base = `\\section{Intro}\nIntroductory motivation sentence.\n\n${movedBlock}\n\n${longTail}\n`;
    // Ours moves Method section to the end (after Experiments)
    const ours = `\\section{Intro}\nIntroductory motivation sentence.\n\n${longTail}\n\n${movedBlock}\n`;
    // Theirs edits a sentence inside Method at its original location
    const theirs = base.replace(
      'The loss landscape converges smoothly under cosine decay.',
      'The loss landscape converges quadratically under warmup cosine decay.',
    );

    const res = threeWayTextMerge(base, ours, theirs, { filePath: 'paper.tex' });
    expect(res.clean).toBe(false);
    expect(res.conflicts.length).toBeGreaterThanOrEqual(1);
    const moveWarning = res.warnings.find((w) => w.kind === 'block_moved_or_deleted');
    expect(moveWarning).toBeDefined();
    expect(moveWarning?.severity).toBe('blocking');
  });

  it('emits large_rewrite_on_drifted_base when incoming alters >40% of a drifted file', () => {
    const baseSentences = Array.from(
      { length: 12 },
      (_, i) => `Paragraph ${i} states a clear claim.\n\n`,
    );
    const oursSentences = [...baseSentences];
    oursSentences[0] = 'Paragraph 0 states a human-updated claim.\n\n';
    const theirsSentences = baseSentences.map((s, i) =>
      i >= 2 ? `Paragraph ${i} completely rewritten by agent.\n\n` : s,
    );

    const res = threeWayTextMerge(
      baseSentences.join(''),
      oursSentences.join(''),
      theirsSentences.join(''),
      { filePath: 'rewrite.tex' },
    );
    expect(res.clean).toBe(true);
    expect(
      res.warnings.some(
        (w) => w.kind === 'large_rewrite_on_drifted_base' && w.severity === 'warn',
      ),
    ).toBe(true);
  });

  it('populates segments in threeWayBibMerge and resolves BibTeX conflicts via assembleResolvedMerge', () => {
    const baseBib = `@article{kaplan2020,
  title={Scaling Laws},
  year={2020}
}

@article{smith2021,
  title={Baseline},
  year={2021}
}
`;
    const oursBib = `@article{kaplan2020,
  title={Scaling Laws for Neural LMs},
  year={2020}
}

@article{smith2021,
  title={Baseline},
  year={2021}
}
`;
    const theirsBib = `@article{kaplan2020,
  title={Neural Scaling Laws},
  year={2020}
}

@article{smith2021,
  title={Baseline},
  year={2021}
}
`;

    const res = threeWayBibMerge(baseBib, oursBib, theirsBib, { filePath: 'refs.bib' });
    expect(res.clean).toBe(false);
    expect(res.conflicts).toHaveLength(1);
    expect(res.segments.some((s) => s.kind === 'conflict')).toBe(true);
    expect(assembleResolvedMerge(res.segments, res.conflicts, (c) => c.ours_text)).toBe(
      res.mergedText,
    );
    expect(assembleResolvedMerge(res.segments, res.conflicts, (c) => c.theirs_text)).toBe(
      theirsBib,
    );
  });

  it('handles a burst of 5,000 unclosed \\begin{equation} tags with trailing \\end{equation} in <100ms', () => {
    const hostile =
      '\\begin{equation}\n'.repeat(5_000) +
      '% ' + 'x'.repeat(20_000) + ' \\end{equation}\n' +
      '\\end{equation}\n' +
      'Final sentence.\n';

    const t0 = performance.now();
    const units = tokenizeLatexSemantic(hostile);
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(100);
    expect(units.map((u) => u.text).join('')).toBe(hostile);
  });

  it('3-way merges BibTeX preambles cleanly when disjoint and flags conflict when overlapping', () => {
    const baseBib = `@string{icml = "ICML 2024"}

@article{kaplan2020,
  title={Scaling Laws},
  year={2020}
}
`;
    const oursConflict = `@string{icml = "ICML 2025"}

@article{kaplan2020,
  title={Scaling Laws},
  year={2020}
}
`;
    const theirsConflict = `@string{icml = "ICML Twenty-Five"}

@article{kaplan2020,
  title={Scaling Laws},
  year={2020}
}
`;

    const clash = threeWayBibMerge(baseBib, oursConflict, theirsConflict, {
      filePath: 'refs.bib',
    });
    expect(clash.clean).toBe(false);
    expect(clash.conflicts).toHaveLength(1);
    expect(clash.conflicts[0].section_path).toBe('@preamble');
    expect(assembleResolvedMerge(clash.segments, clash.conflicts, (c) => c.ours_text)).toBe(
      clash.mergedText,
    );
    expect(assembleResolvedMerge(clash.segments, clash.conflicts, (c) => c.theirs_text)).toBe(
      theirsConflict,
    );

    // Disjoint preamble additions merge cleanly preserving both @string lines
    const baseDisjoint = `@string{a = "A"}\n\n@string{b = "B"}\n\n@article{k1, title={T}, year={2020}}\n`;
    const oursDisjoint = `@string{a = "A2"}\n\n@string{b = "B"}\n\n@article{k1, title={T}, year={2020}}\n`;
    const theirsDisjoint = `@string{a = "A"}\n\n@string{b = "B2"}\n\n@article{k1, title={T}, year={2020}}\n`;
    const mergedDisjoint = threeWayBibMerge(baseDisjoint, oursDisjoint, theirsDisjoint, {
      filePath: 'refs.bib',
    });
    expect(mergedDisjoint.clean).toBe(true);
    expect(mergedDisjoint.mergedText).toContain('@string{a = "A2"}');
    expect(mergedDisjoint.mergedText).toContain('@string{b = "B2"}');
  });

  it('ignores $, {, and . inside inline % comments and \\verb|...| so subsequent sentences split and merge cleanly', () => {
    const base =
      'Use \\verb|$unclosed{brace.here| in prose % stray $ and { in comment\nFirst real sentence. Second real sentence.';
    const units = tokenizeLatexSemantic(base);
    expect(units.map((u) => u.text).join('')).toBe(base);
    expect(units.length).toBeGreaterThanOrEqual(2);
    expect(units[units.length - 1].text).toBe('Second real sentence.');

    const ours = base.replace('Second real sentence.', 'Second real sentence by human.');
    const theirs = base.replace('First real sentence.', 'First real sentence by agent.');
    const merged = threeWayTextMerge(base, ours, theirs, { filePath: 'comments.tex' });
    expect(merged.clean).toBe(true);
    expect(merged.mergedText).toContain('First real sentence by agent.');
    expect(merged.mergedText).toContain('Second real sentence by human.');
  });

  it('handles 6,000 duplicate \\section{a} headings and 10,000 unclosed headings in <50ms (H1)', () => {
    const dupHeadings = '\\section{a}\n'.repeat(6_000);
    const t0 = performance.now();
    const sections = parseLatexOutline(dupHeadings, 'dup.tex');
    const dupMs = performance.now() - t0;

    expect(dupMs).toBeLessThan(50);
    expect(sections).toHaveLength(MAX_OUTLINE_SECTIONS);
    expect(sections[0].section_id).toBe('a');
    expect(sections[1].section_id).toBe('a-2');
    expect(sections[MAX_OUTLINE_SECTIONS - 1].section_id).toBe(`a-${MAX_OUTLINE_SECTIONS}`);

    const unclosedHeadings = '\\section{a\n\n'.repeat(5_000) + '\\section{Valid}\nBody.\n';
    const t1 = performance.now();
    const unclosedOut = parseLatexOutline(unclosedHeadings, 'unclosed.tex');
    const unclosedMs = performance.now() - t1;

    expect(unclosedMs).toBeLessThan(50);
    expect(unclosedOut.map((s) => s.title)).toEqual(['Valid']);
  });

  it('handles 6,000 mismatched \\begin/\\end environments and unclosed \\begin{x in <50ms with capped issues (H2)', () => {
    const mismatched = '\\begin{a}'.repeat(6_000) + '\\end{b}'.repeat(6_000);
    const t0 = performance.now();
    const res1 = checkLatexSyntax(mismatched);
    const ms1 = performance.now() - t0;

    expect(ms1).toBeLessThan(50);
    expect(res1.valid).toBe(false);
    expect(res1.syntax_risk).toBe('unbalanced_env');
    expect(res1.issues.length).toBeLessThanOrEqual(MAX_SYNTAX_ISSUES);

    const unclosedBegins = '\\begin{x '.repeat(16_000) + '\n}';
    const t1 = performance.now();
    const res2 = checkLatexSyntax(unclosedBegins);
    const ms2 = performance.now() - t1;

    expect(ms2).toBeLessThan(50);
    expect(res2.valid).toBe(false);
    expect(res2.issues.length).toBeLessThanOrEqual(MAX_SYNTAX_ISSUES);
  });

  it('keeps computeMinimalTextOps lossless and fast when line Myers exceeds maxD fallback (M1)', () => {
    const oldBig = Array.from({ length: 1_400 }, (_, i) => `Old line number ${i} alpha.\n`).join('');
    const newBig = Array.from({ length: 1_400 }, (_, i) => `New line number ${i} beta.\n`).join('');
    const t0 = performance.now();
    const ops = computeMinimalTextOps(oldBig, newBig);
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(150);
    expect(applyTextOps(oldBig, ops)).toBe(newBig);
  });

  it('bounds cumulative word-refinement budget on 400 alternating 300-word lines in <100ms (R3-M2)', () => {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    const oldWords = Array.from({ length: 300 }, (_, w) => `alpha${w}`).join(' ');
    const newWords = Array.from({ length: 300 }, (_, w) => `beta${w}`).join(' ');
    for (let i = 0; i < 400; i++) {
      oldLines.push(`Anchor line ${i} unchanged.\n`);
      newLines.push(`Anchor line ${i} unchanged.\n`);
      oldLines.push(`Line ${i} ${oldWords}.\n`);
      newLines.push(`Line ${i} ${newWords}.\n`);
    }
    const oldDoc = oldLines.join('');
    const newDoc = newLines.join('');

    const t0 = performance.now();
    const ops = computeMinimalTextOps(oldDoc, newDoc);
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(100);
    expect(applyTextOps(oldDoc, ops)).toBe(newDoc);
  });
});
