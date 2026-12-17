import { describe, expect, it } from 'vitest';
import { CompileDiagnosticSchema } from '@colatex/shared';
import {
  MAX_COMPILE_DIAGNOSTICS,
  MAX_LOG_INPUT_CHARS,
  TexFileStack,
  normalizeTexPath,
  parseBlgLog,
  parseCompileLogs,
  parseTexLog,
  unwrapTexLog,
} from './index.js';

describe('@colatex/tex-log-parser: unwrap & file stack', () => {
  it('unwraps 79-column wrapped TeX lines without merging distinct records', () => {
    const line1 = 'LaTeX Warning: Reference `fig:very_long_architecture_diagram_overview_v2\' on pa';
    expect(line1.length).toBe(79);
    const line2 = 'ge 4 undefined on input line 128.';
    const line3 = '! Undefined control sequence.';

    const unwrapped = unwrapTexLog(`${line1}\n${line2}\n${line3}`);
    expect(unwrapped).toHaveLength(2);
    expect(unwrapped[0]).toBe(
      "LaTeX Warning: Reference `fig:very_long_architecture_diagram_overview_v2' on page 4 undefined on input line 128.",
    );
    expect(unwrapped[1]).toBe('! Undefined control sequence.');
  });

  it('tracks nested (file ...) scopes while ignoring prose parentheses', () => {
    const stack = new TexFileStack('/home/alice/paper');
    stack.processLine('(./main.tex (/usr/share/texlive/texmf-dist/tex/latex/base/article.cls');
    stack.processLine('Document Class: article 2023/05/17 v1.4n (Standard LaTeX class))');
    expect(stack.currentFile()).toBe('main.tex');

    stack.processLine('(./sections/03_method.tex (some prose note)');
    expect(stack.currentProjectTexFile()).toBe('sections/03_method.tex');

    stack.processLine(') (./sections/04_experiments.tex');
    expect(stack.currentProjectTexFile()).toBe('sections/04_experiments.tex');

    stack.processLine('))');
    expect(stack.getDepth()).toBe(0);
  });

  it('normalizes paths relative to workspace root', () => {
    expect(normalizeTexPath('./sections/intro.tex')).toBe('sections/intro.tex');
    expect(normalizeTexPath('/tmp/work/sections/intro.tex', '/tmp/work')).toBe(
      'sections/intro.tex',
    );
    expect(normalizeTexPath('"./my dir/file.tex"')).toBe('my dir/file.tex');
  });
});

describe('@colatex/tex-log-parser: pdflatex / latexmk .log fixtures', () => {
  it('extracts -file-line-error errors with macro hints and fileId mapping', () => {
    const log = `This is pdfTeX, Version 3.141592653-2.6-1.40.26 (TeX Live 2024)
entering extended mode
(./main.tex
LaTeX2e <2024-06-01>
(./sections/03_method.tex
./sections/03_method.tex:142: Undefined control sequence.
l.142   \\theta^* = \\argmin
                           _{\\theta} \\mathcal{L}(\\theta)
The control sequence at the end of the top line
./sections/03_method.tex:155: Missing $ inserted.
<inserted text>
                $
l.155 The loss L_total converges rapidly.
)
Output written on main.pdf (8 pages, 184210 bytes).`;

    const diags = parseTexLog(log, {
      fileIdByPath: { 'sections/03_method.tex': 'fil_method_01' },
    });

    expect(diags).toHaveLength(2);
    expect(diags[0]).toMatchObject({
      severity: 'error',
      source: 'tex',
      path: 'sections/03_method.tex',
      file_id: 'fil_method_01',
      line: 142,
      code: 'undefined_control_sequence',
    });
    expect(diags[0].message).toContain('\\argmin');
    expect(diags[0].hint).toContain('DeclareMathOperator');

    expect(diags[1]).toMatchObject({
      severity: 'error',
      path: 'sections/03_method.tex',
      line: 155,
      code: 'missing_math_delimiter',
    });
  });

  it('extracts legacy ! Error blocks using active file stack', () => {
    const log = `This is XeTeX, Version 3.141592653
(./main.tex (./sections/02_related.tex
! LaTeX Error: File \`nonexistent-pkg.sty' not found.

Type X to quit or <RETURN> to proceed,
or enter new name. (Default extension: sty)

l.12 \\usepackage{nonexistent-pkg}

! LaTeX Error: \\begin{itemize} on input line 34 ended by \\end{enumerate}.

l.38 \\end{enumerate}
))`;

    const diags = parseTexLog(log);
    expect(diags).toHaveLength(2);
    expect(diags[0]).toMatchObject({
      severity: 'error',
      path: 'sections/02_related.tex',
      line: 12,
      code: 'missing_file',
    });
    expect(diags[0].hint).toContain('nonexistent-pkg');

    expect(diags[1]).toMatchObject({
      severity: 'error',
      path: 'sections/02_related.tex',
      line: 38,
      code: 'mismatched_environment',
    });
  });

  it('extracts LaTeX warnings, Package warnings, and Overfull/Underfull hbox', () => {
    const log = `(./main.tex
(./sections/01_intro.tex
LaTeX Warning: Citation \`kaplan2020' on page 2 undefined on input line 44.

LaTeX Warning: Reference \`sec:ablation' on page 2 undefined on input line 52.

Package natbib Warning: Citation \`smith2025' on page 3 undefined on input line
(natbib)                67.

Overfull \\hbox (14.2312pt too wide) in paragraph at lines 80--85
[]\\OT1/cmr/m/n/10 Some super long unbreakable token in a narrow two-column layout

Underfull \\hbox (badness 10000) in paragraph at lines 92--93
)
LaTeX Warning: Label \`eq:loss' multiply defined.
)`;

    const diags = parseTexLog(log);
    const codes = diags.map((d) => d.code);
    expect(codes).toContain('undefined_citation');
    expect(codes).toContain('undefined_reference');
    expect(codes).toContain('overfull_hbox');
    expect(codes).toContain('underfull_hbox');
    expect(codes).toContain('duplicate_label');

    const natbibWarn = diags.find((d) => d.message.includes('smith2025'));
    expect(natbibWarn?.line).toBe(67);
    expect(natbibWarn?.path).toBe('sections/01_intro.tex');
    expect(natbibWarn?.severity).toBe('warning');

    const hbox = diags.find((d) => d.code === 'overfull_hbox');
    expect(hbox?.line).toBe(80);
    expect(hbox?.severity).toBe('info');

    // Respect includeBoxWarnings: false
    const noBox = parseTexLog(log, { includeBoxWarnings: false });
    expect(noBox.some((d) => d.code === 'overfull_hbox')).toBe(false);
  });

  it('handles Runaway argument errors', () => {
    const log = `(./main.tex
Runaway argument?
{This caption forgot its closing brace
! Paragraph ended before \\@caption was complete.
<to be read again>
                   \\par
l.77
)`;
    const diags = parseTexLog(log);
    expect(diags).toHaveLength(1);
    expect(diags[0]).toMatchObject({
      severity: 'error',
      path: 'main.tex',
      line: 77,
      code: 'runaway_argument',
    });
  });
});

describe('@colatex/tex-log-parser: BibTeX & Biber .blg fixtures', () => {
  it('parses classic BibTeX .blg warnings and errors', () => {
    const blg = `This is BibTeX, Version 0.99d (TeX Live 2024)
The top-level auxiliary file: main.aux
The style file: plain.bst
Database file #1: refs.bib
Warning--I didn't find a database entry for "vaswani2017"
Repeated entry---line 48 of file refs.bib
 : @inproceedings{kaplan2020
 :                          ,
Warning--empty journal in doe2024
(There was 1 error message)`;

    const diags = parseBlgLog(blg);
    expect(diags).toHaveLength(3);
    expect(diags[0]).toMatchObject({
      severity: 'warning',
      source: 'bibtex',
      code: 'bibtex_missing_entry',
    });
    expect(diags[1]).toMatchObject({
      severity: 'error',
      source: 'bibtex',
      path: 'refs.bib',
      line: 48,
      code: 'bibtex_duplicate_entry',
    });
    expect(diags[2]).toMatchObject({
      severity: 'warning',
      source: 'bibtex',
      code: 'bibtex_warning',
    });
  });

  it('parses Biber .blg warnings and syntax errors', () => {
    const blg = `[0] Config.pm:308> INFO - This is Biber 2.20
[120] Biber.pm:131> WARN - I didn't find a database entry for 'missing2026' (section 0)
[150] BibTeX.pm:89> ERROR - BibTeX subsystem: /tmp/biber_tmp/refs.bib_9912.utf8, line 31, syntax error: found "}", expected ","
[160] Biber.pm:135> WARN - Duplicate entry key: 'brown2020' in file 'refs.bib'`;

    const diags = parseBlgLog(blg, { rootDir: '/tmp/biber_tmp' });
    expect(diags).toHaveLength(3);
    expect(diags[0]).toMatchObject({
      severity: 'warning',
      source: 'biber',
      code: 'bibtex_missing_entry',
    });
    expect(diags[1]).toMatchObject({
      severity: 'error',
      source: 'biber',
      path: 'refs.bib',
      line: 31,
      code: 'bibtex_syntax_error',
    });
    expect(diags[2]).toMatchObject({
      severity: 'warning',
      source: 'biber',
      path: 'refs.bib',
      code: 'bibtex_duplicate_entry',
    });
  });

  it('combines and sorts .log and .blg diagnostics by severity', () => {
    const texLog = `(./main.tex
Overfull \\hbox (4.0pt too wide) in paragraph at lines 10--11
LaTeX Warning: Reference \`fig:1' on page 1 undefined on input line 15.
)`;
    const blgLog = `This is BibTeX, Version 0.99d
Repeated entry---line 12 of file refs.bib`;

    const combined = parseCompileLogs({ texLog, blgLog });
    expect(combined.map((d) => d.severity)).toEqual(['error', 'warning', 'info']);
    expect(combined[0].source).toBe('bibtex');
  });

  it('parses pathological 100KB unwrapped .log and .blg lines in <100ms without ReDoS', () => {
    const longBoxLine = `Overfull \\hbox (12.0pt too wide) ${'in paragraph at lines '.repeat(4_600)}`;
    const longNoiseLine = `${'a.tex '.repeat(17_000)}no-colon`;
    const unclosedQuotesLine = '("./foo.tex '.repeat(8_000);
    const adversarialTexLog = [
      '(./main.tex',
      longBoxLine,
      longNoiseLine,
      unclosedQuotesLine,
      'Overfull \\hbox (5.0pt too wide) in paragraph at lines 42--45',
      './main.tex:99: Undefined control sequence.',
      'l.99 \\badmacro',
      ')',
    ].join('\n');
    expect(longBoxLine.length).toBeGreaterThan(100_000);

    const adversarialBlgLog = [
      'This is Biber 2.20',
      `ERROR - BibTeX subsystem: ${'a,'.repeat(50_000)}`,
      `${'foo---'.repeat(17_000)}not-a-line`,
      'Repeated entry---line 19 of file refs.bib',
    ].join('\n');

    const t0 = performance.now();
    const texDiags = parseTexLog(adversarialTexLog);
    const blgDiags = parseBlgLog(adversarialBlgLog);
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(100);
    expect(texDiags.some((d) => d.line === 42 && d.code === 'overfull_hbox')).toBe(true);
    expect(texDiags.some((d) => d.line === 99 && d.code === 'undefined_control_sequence')).toBe(true);
    expect(blgDiags.some((d) => d.line === 19 && d.code === 'bibtex_duplicate_entry')).toBe(true);
  });

  it('caps unwrapped line length at 16KB on pathological 79-column wrapped blobs', () => {
    const wrappedBlob = `${'x'.repeat(79)}\n`.repeat(500);
    const unwrapped = unwrapTexLog(wrappedBlob);
    expect(unwrapped.length).toBeGreaterThanOrEqual(2);
    for (const line of unwrapped) {
      expect(line.length).toBeLessThanOrEqual(16_384 + 79);
    }
  });

  it('caps 10k-warning logs at 500 diagnostics while preserving real errors in <50ms (H3)', () => {
    const warnings = Array.from(
      { length: 10_000 },
      (_, i) => `LaTeX Warning: Reference \`ref_${i}' on page 1 undefined on input line ${i + 1}.`,
    );
    const fatals = Array.from(
      { length: 2_000 },
      () => '! ==> Fatal error occurred, no output PDF file produced!',
    );
    const texLog = [
      '(./main.tex',
      ...warnings,
      './main.tex:999: Undefined control sequence.',
      'l.999 \\brokenmacro',
      ...fatals,
      ')',
    ].join('\n');

    const blgWarnings = Array.from(
      { length: 2_000 },
      (_, i) => `Warning--I didn't find a database entry for "missing_${i}"`,
    );
    const blgLog = [
      'This is BibTeX, Version 0.99d',
      ...blgWarnings,
      'Repeated entry---line 42 of file refs.bib',
    ].join('\n');

    const t0 = performance.now();
    const texDiags = parseTexLog(texLog);
    const blgDiags = parseBlgLog(blgLog);
    const combined = parseCompileLogs({ texLog, blgLog });
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(150);
    expect(texDiags).toHaveLength(MAX_COMPILE_DIAGNOSTICS);
    expect(texDiags[0].severity).toBe('error');
    expect(texDiags[0].line).toBe(999);

    expect(blgDiags).toHaveLength(MAX_COMPILE_DIAGNOSTICS);
    expect(blgDiags[0].severity).toBe('error');
    expect(blgDiags[0].line).toBe(42);

    expect(combined).toHaveLength(MAX_COMPILE_DIAGNOSTICS);
    expect(combined.filter((d) => d.severity === 'error')).toHaveLength(2);
  });

  it('preserves tail fatal errors in >2MB logs via head+tail clamp and clamps oversized diagnostic fields (R3-M1, R3-L1)', () => {
    const overfullNoise = 'Overfull \\hbox (2.0pt too wide) in paragraph at lines 1--2\n'.repeat(
      42_000,
    );
    const hugeTailLog = `(./main.tex\n${overfullNoise}./main.tex:888: Undefined control sequence.\nl.888 \\tailfatalmacro\n)\n`;
    expect(hugeTailLog.length).toBeGreaterThan(2_400_000);

    const t0 = performance.now();
    const tailDiags = parseTexLog(hugeTailLog);
    const elapsed = performance.now() - t0;

    expect(elapsed).toBeLessThan(250);
    const tailErrors = tailDiags.filter((d) => d.severity === 'error');
    expect(tailErrors.length).toBeGreaterThanOrEqual(1);
    expect(tailErrors.some((d) => d.line === 888 && d.message.includes('\\tailfatalmacro'))).toBe(
      true,
    );

    // 20KB multi-line warning must be clamped strictly within CompileDiagnosticSchema bounds
    const longPart = 'word '.repeat(700); // 3,500 chars per line
    const oversizedWarningLog = [
      '(./main.tex',
      `LaTeX Warning: ${longPart}`,
      `  ${longPart}`,
      `  ${longPart}`,
      `  ${longPart}`,
      `  ${longPart}`,
      `  ${longPart}`,
      ')',
    ].join('\n');

    const warnDiags = parseTexLog(oversizedWarningLog);
    expect(warnDiags).toHaveLength(1);
    expect(warnDiags[0].message.length).toBeLessThanOrEqual(4000);
    expect(warnDiags[0].raw_excerpt.length).toBeLessThanOrEqual(8000);
    expect(CompileDiagnosticSchema.safeParse(warnDiags[0]).success).toBe(true);
  });
});
