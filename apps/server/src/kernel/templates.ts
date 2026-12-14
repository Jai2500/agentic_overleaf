export interface ProjectSeedFiles {
  mainTex: string;
  refsBib: string;
}

const LATEX_ESCAPE_MAP: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '{': '\\{',
  '}': '\\}',
  _: '\\_',
  '&': '\\&',
  '%': '\\%',
  '#': '\\#',
  $: '\\$',
  '^': '\\textasciicircum{}',
  '~': '\\textasciitilde{}',
};

/**
 * Escape all TeX/LaTeX special characters so arbitrary user-supplied titles
 * (e.g. `test_project.tex` or `A & B 100% #1 $x^2~y`) compile cleanly under
 * Tectonic, XeLaTeX, LuaLaTeX, and pdfLaTeX.
 */
export function escapeLatexText(input: string): string {
  return input.replace(/[\\{}_&%#$^~]/g, (ch) => LATEX_ESCAPE_MAP[ch] ?? ch);
}

export function getProjectTemplate(
  template: 'blank' | 'article' | 'neurips',
  projectName: string,
): ProjectSeedFiles {
  const safeTitle = escapeLatexText(projectName);

  const refsBib = `@inproceedings{vaswani2017attention,
  title     = {Attention Is All You Need},
  author    = {Vaswani, Ashish and Shazeer, Noam and Parmar, Niki and Uszkoreit, Jakob and Jones, Llion and Gomez, Aidan N. and Kaiser, {\\L}ukasz and Polosukhin, Illia},
  booktitle = {Advances in Neural Information Processing Systems (NeurIPS)},
  year      = {2017}
}
`;

  if (template === 'blank') {
    return {
      mainTex: `\\documentclass{article}

\\title{${safeTitle}}
\\author{CoLaTeX Collaborators}
\\date{\\today}

\\begin{document}
\\maketitle

\\section{Introduction}
\\label{sec:intro}

Start writing here.

\\end{document}
`,
      refsBib,
    };
  }

  if (template === 'neurips') {
    return {
      mainTex: `\\documentclass{article}
\\usepackage{amsmath,amssymb}
\\usepackage{graphicx}
\\usepackage{hyperref}

\\title{${safeTitle}}
\\author{Anonymous Authors}
\\date{}

\\begin{document}
\\maketitle

\\begin{abstract}
We present a collaborative research manuscript prepared with CoLaTeX.
\\end{abstract}

\\section{Introduction}
\\label{sec:intro}

Modern transformer architectures~\\cite{vaswani2017attention} enable strong generalization across scientific domains.
In Section~\\ref{sec:method}, we formalize our approach.

\\section{Methodology}
\\label{sec:method}

Let $\\mathcal{D} = \\{(x_i, y_i)\\}_{i=1}^N$ denote the training dataset.
We optimize the objective:
\\begin{equation}
\\label{eq:objective}
\\mathcal{L}(\\theta) = \\frac{1}{N} \\sum_{i=1}^{N} \\ell(f_\\theta(x_i), y_i).
\\end{equation}

\\section{Experiments}
\\label{sec:experiments}

Experimental evaluation and ablations will be reported here.

\\bibliographystyle{plain}
\\bibliography{refs}
\\end{document}
`,
      refsBib,
    };
  }

  // Default 'article' template
  return {
    mainTex: `\\documentclass[11pt]{article}
\\usepackage{amsmath,amssymb}
\\usepackage{hyperref}

\\title{${safeTitle}}
\\author{CoLaTeX Collaborators}
\\date{\\today}

\\begin{document}
\\maketitle

\\begin{abstract}
A collaborative LaTeX paper built with human and agent co-authors.
\\end{abstract}

\\section{Introduction}
\\label{sec:intro}

Attention mechanisms~\\cite{vaswani2017attention} reshaped sequence modeling.
We describe our method in Section~\\ref{sec:method}.

\\section{Method}
\\label{sec:method}

Our formulation balances accuracy and clarity.

\\bibliographystyle{plain}
\\bibliography{refs}
\\end{document}
`,
    refsBib,
  };
}
