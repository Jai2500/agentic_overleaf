/**
 * Deterministic diagnostic ID hashing and actionable hint/code classification.
 * Pure JS (no Node-only imports) so it works in both daemon and browser.
 */

export function hashDiagnosticId(
  source: string,
  path: string,
  line: number | null,
  code: string | undefined,
  message: string,
): string {
  const input = `${source}|${path}|${line ?? ''}|${code ?? ''}|${message}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `dig_${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

const MACRO_PACKAGE_HINTS: Record<string, string> = {
  '\\citep': 'Undefined macro \\citep — add \\usepackage{natbib} or switch to biblatex.',
  '\\citet': 'Undefined macro \\citet — add \\usepackage{natbib} or switch to biblatex.',
  '\\mathbb': 'Undefined macro \\mathbb — add \\usepackage{amssymb} or \\usepackage{amsfonts}.',
  '\\mathcal': 'Undefined macro \\mathcal — ensure math mode is active.',
  '\\text': 'Undefined macro \\text — add \\usepackage{amsmath}.',
  '\\align': 'Undefined macro \\align — add \\usepackage{amsmath}.',
  '\\includegraphics': 'Undefined macro \\includegraphics — add \\usepackage{graphicx}.',
  '\\toprule': 'Undefined macro \\toprule — add \\usepackage{booktabs}.',
  '\\midrule': 'Undefined macro \\midrule — add \\usepackage{booktabs}.',
  '\\bottomrule': 'Undefined macro \\bottomrule — add \\usepackage{booktabs}.',
  '\\href': 'Undefined macro \\href — add \\usepackage{hyperref}.',
  '\\url': 'Undefined macro \\url — add \\usepackage{url} or \\usepackage{hyperref}.',
  '\\cref': 'Undefined macro \\cref — add \\usepackage{cleveref}.',
  '\\Cref': 'Undefined macro \\Cref — add \\usepackage{cleveref}.',
  '\\argmin': 'Undefined macro \\argmin — define with \\DeclareMathOperator*{\\argmin}{arg\\,min}.',
  '\\argmax': 'Undefined macro \\argmax — define with \\DeclareMathOperator*{\\argmax}{arg\\,max}.',
  '\\textcolor': 'Undefined macro \\textcolor — add \\usepackage{xcolor}.',
  '\\multirow': 'Undefined macro \\multirow — add \\usepackage{multirow}.',
  '\\subcaption': 'Undefined macro \\subcaption — add \\usepackage{subcaption}.',
};

export interface DiagnosticClassification {
  code?: string;
  hint?: string;
}

export function classifyTexDiagnostic(
  message: string,
  excerpt = '',
): DiagnosticClassification {
  if (/Undefined control sequence/i.test(message)) {
    const macroMatch =
      message.match(/(\\[A-Za-z@]+)/) ?? excerpt.match(/(\\[A-Za-z@]+)\s*$/m);
    const macro = macroMatch?.[1];
    const hint = macro
      ? (MACRO_PACKAGE_HINTS[macro] ??
        `Check spelling of ${macro} or add the package that defines it.`)
      : 'Check macro spelling or missing \\usepackage{...} in preamble.';
    return { code: 'undefined_control_sequence', hint };
  }

  const missingFile = message.match(/File [`']([^`']{1,512})[`'] not found/i);
  if (missingFile) {
    const fname = missingFile[1];
    const hint = fname.endsWith('.sty')
      ? `Install or add missing LaTeX package "${fname.replace(/\.sty$/, '')}".`
      : `Verify file path "${fname}" exists relative to the main .tex root.`;
    return { code: 'missing_file', hint };
  }

  const undefEnv = message.match(/Environment ([\w*]{1,128}) undefined/i);
  if (undefEnv) {
    return {
      code: 'undefined_environment',
      hint: `Check \\begin{${undefEnv[1]}} spelling or load the package providing "${undefEnv[1]}".`,
    };
  }

  if (/Missing \$ inserted/i.test(message)) {
    return {
      code: 'missing_math_delimiter',
      hint: 'Wrap math symbols (_, ^, \\alpha, etc.) in $...$ or escape literal _ as \\_.',
    };
  }

  if (/Missing \} inserted|Too many \}'s|Extra \}/i.test(message)) {
    return {
      code: 'unbalanced_braces',
      hint: 'Check for unclosed or extra curly braces { } near this line.',
    };
  }

  if (/Runaway argument/i.test(message)) {
    return {
      code: 'runaway_argument',
      hint: 'Likely a missing closing brace } or unclosed command argument before a blank line.',
    };
  }

  if (/Extra alignment tab has been changed to \\cr/i.test(message)) {
    return {
      code: 'table_column_mismatch',
      hint: 'Row has more & column separators than declared in the tabular column spec.',
    };
  }

  if (/\\begin\{([^}]{1,512})\} on input line \d+ ended by \\end\{([^}]{1,512})\}/i.test(message)) {
    return {
      code: 'mismatched_environment',
      hint: 'Ensure every \\begin{env} is closed by the matching \\end{env} in proper nesting order.',
    };
  }

  if (/Citation [`']([^`']{1,256})[`'][^\n]{0,120}undefined/i.test(message)) {
    const key = message.match(/Citation [`']([^`']{1,256})[`']/i)?.[1];
    return {
      code: 'undefined_citation',
      hint: key
        ? `Citation key "${key}" not found in .bib files or BibTeX/Biber needs a rerun.`
        : 'Citation key missing from bibliography.',
    };
  }

  if (/Reference [`']([^`']{1,256})[`'][^\n]{0,120}undefined/i.test(message)) {
    const key = message.match(/Reference [`']([^`']{1,256})[`']/i)?.[1];
    return {
      code: 'undefined_reference',
      hint: key
        ? `No matching \\label{${key}} found (or LaTeX needs an additional pass).`
        : 'Referenced label is undefined.',
    };
  }

  if (/Label [`']([^`']{1,512})[`'] multiply defined/i.test(message)) {
    return {
      code: 'duplicate_label',
      hint: 'Rename one of the duplicate \\label{...} definitions so cross-references resolve unambiguously.',
    };
  }

  if (/Overfull \\hbox/i.test(message)) {
    return {
      code: 'overfull_hbox',
      hint: 'Text or equation extends past the right margin; consider rephrasing, line breaking, or resizing.',
    };
  }

  if (/Underfull \\hbox/i.test(message)) {
    return {
      code: 'underfull_hbox',
      hint: 'Line has excessive whitespace stretching (often caused by forced \\\\ breaks).',
    };
  }

  if (/Overfull \\vbox/i.test(message)) {
    return { code: 'overfull_vbox' };
  }

  if (/Underfull \\vbox/i.test(message)) {
    return { code: 'underfull_vbox' };
  }

  if (/Rerun to get cross-references right|Rerun LaTeX/i.test(message)) {
    return { code: 'rerun_required' };
  }

  return {};
}
