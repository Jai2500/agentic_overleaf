import type { HunkSyntaxRisk } from '@colatex/shared';

export interface LatexSyntaxIssue {
  kind: 'unbalanced_braces' | 'unbalanced_env' | 'unbalanced_math';
  message: string;
  line: number;
  column: number;
}

export interface LatexSyntaxCheckResult {
  valid: boolean;
  syntax_risk: HunkSyntaxRisk;
  issues: LatexSyntaxIssue[];
}

const VERBATIM_ENVS = new Set([
  'verbatim',
  'verbatim*',
  'lstlisting',
  'minted',
  'comment',
  'Verbatim',
  'BVerbatim',
  'LVerbatim',
]);

/**
 * Fast (<5 ms) single-pass LaTeX syntax guard validating:
 * - Balanced `{` / `}` braces
 * - Balanced `\begin{env}` / `\end{env}` stack
 * - Balanced math delimiters (`$...$`, `$$...$$`, `\[...\]`, `\(...\)`)
 *
 * Properly ignores `%` comments, escaped chars (`\{`, `\}`, `\$`, `\%`, `\\`),
 * `\verb|...|`, and verbatim/lstlisting/minted environments.
 */
export function checkLatexSyntax(tex: string): LatexSyntaxCheckResult {
  const issues: LatexSyntaxIssue[] = [];
  const braceStack: Array<{ line: number; col: number }> = [];
  const envStack: Array<{ name: string; line: number; col: number }> = [];
  const mathStack: Array<{ delim: '$' | '$$' | '\\[' | '\\('; line: number; col: number }> = [];

  let line = 1;
  let col = 1;
  let i = 0;
  const len = tex.length;
  let activeVerbatimEnv: string | null = null;

  const advance = (count = 1) => {
    for (let k = 0; k < count && i < len; k++) {
      if (tex[i] === '\n') {
        line += 1;
        col = 1;
      } else {
        col += 1;
      }
      i += 1;
    }
  };

  while (i < len) {
    // Inside verbatim environment: scan until `\end{<activeVerbatimEnv>}`
    if (activeVerbatimEnv !== null) {
      const endTag = `\\end{${activeVerbatimEnv}}`;
      const found = tex.indexOf(endTag, i);
      if (found === -1) {
        // Unclosed verbatim env will be caught at EOF via envStack
        advance(len - i);
        break;
      }
      advance(found - i);
      envStack.pop();
      activeVerbatimEnv = null;
      advance(endTag.length);
      continue;
    }

    const ch = tex[i];

    // Comments: `%` to end of line
    if (ch === '%') {
      while (i < len && tex[i] !== '\n') {
        advance(1);
      }
      continue;
    }

    // Backslash commands & escapes
    if (ch === '\\') {
      const startLine = line;
      const startCol = col;
      if (i + 1 >= len) {
        advance(1);
        break;
      }
      const next = tex[i + 1];

      // Escaped single non-letter character: \\, \{, \}, \$, \%, \[, \], \(, \)
      if (next === '[') {
        mathStack.push({ delim: '\\[', line: startLine, col: startCol });
        advance(2);
        continue;
      }
      if (next === ']') {
        const top = mathStack[mathStack.length - 1];
        if (top && top.delim === '\\[') {
          mathStack.pop();
        } else {
          issues.push({
            kind: 'unbalanced_math',
            message: 'Unexpected closing display math delimiter \\]',
            line: startLine,
            column: startCol,
          });
        }
        advance(2);
        continue;
      }
      if (next === '(') {
        mathStack.push({ delim: '\\(', line: startLine, col: startCol });
        advance(2);
        continue;
      }
      if (next === ')') {
        const top = mathStack[mathStack.length - 1];
        if (top && top.delim === '\\(') {
          mathStack.pop();
        } else {
          issues.push({
            kind: 'unbalanced_math',
            message: 'Unexpected closing inline math delimiter \\)',
            line: startLine,
            column: startCol,
          });
        }
        advance(2);
        continue;
      }
      if (!/[A-Za-z]/.test(next)) {
        // Escaped punctuation (\{, \}, \$, \%, \\, etc.)
        advance(2);
        continue;
      }

      // Read control sequence name
      let j = i + 1;
      while (j < len && /[A-Za-z]/.test(tex[j])) {
        j += 1;
      }
      const cmd = tex.slice(i + 1, j);

      // Handle \verb*?<delim>...<delim>
      if (cmd === 'verb') {
        advance(j - i);
        if (i < len && tex[i] === '*') advance(1);
        if (i < len) {
          const delim = tex[i];
          advance(1);
          while (i < len && tex[i] !== delim && tex[i] !== '\n') {
            advance(1);
          }
          if (i < len && tex[i] === delim) {
            advance(1);
          }
        }
        continue;
      }

      // Handle \begin{env} and \end{env}
      if (cmd === 'begin' || cmd === 'end') {
        let k = j;
        while (k < len && (tex[k] === ' ' || tex[k] === '\t')) k += 1;
        if (k < len && tex[k] === '{') {
          const closeBrace = tex.indexOf('}', k + 1);
          if (closeBrace !== -1 && !tex.slice(k + 1, closeBrace).includes('\n')) {
            const envName = tex.slice(k + 1, closeBrace).trim();
            advance(closeBrace + 1 - i);

            if (cmd === 'begin') {
              envStack.push({ name: envName, line: startLine, col: startCol });
              if (VERBATIM_ENVS.has(envName)) {
                activeVerbatimEnv = envName;
              }
            } else {
              const top = envStack[envStack.length - 1];
              if (!top) {
                issues.push({
                  kind: 'unbalanced_env',
                  message: `Stray \\end{${envName}} with no matching \\begin`,
                  line: startLine,
                  column: startCol,
                });
              } else if (top.name === envName) {
                envStack.pop();
              } else {
                // Check if envName exists deeper in the stack
                const matchIdx = envStack.map((e) => e.name).lastIndexOf(envName);
                issues.push({
                  kind: 'unbalanced_env',
                  message: `Mismatched environment: \\begin{${top.name}} (line ${top.line}) ended by \\end{${envName}}`,
                  line: startLine,
                  column: startCol,
                });
                if (matchIdx !== -1) {
                  envStack.splice(matchIdx);
                }
              }
            }
            continue;
          }
        }
      }

      advance(j - i);
      continue;
    }

    // Braces
    if (ch === '{') {
      braceStack.push({ line, col });
      advance(1);
      continue;
    }
    if (ch === '}') {
      if (braceStack.length === 0) {
        issues.push({
          kind: 'unbalanced_braces',
          message: 'Extra closing brace } with no matching {',
          line,
          column: col,
        });
      } else {
        braceStack.pop();
      }
      advance(1);
      continue;
    }

    // Dollar math delimiters ($ and $$)
    if (ch === '$') {
      const startLine = line;
      const startCol = col;
      const isDouble = i + 1 < len && tex[i + 1] === '$';
      const delim: '$' | '$$' = isDouble ? '$$' : '$';
      const top = mathStack[mathStack.length - 1];

      if (top && top.delim === delim) {
        mathStack.pop();
      } else if (
        !isDouble &&
        top &&
        top.delim === '$$'
      ) {
        issues.push({
          kind: 'unbalanced_math',
          message: `Single $ encountered inside display math $$ opened at line ${top.line}`,
          line: startLine,
          column: startCol,
        });
      } else {
        mathStack.push({ delim, line: startLine, col: startCol });
      }
      advance(isDouble ? 2 : 1);
      continue;
    }

    advance(1);
  }

  // Report remaining unclosed delimiters
  for (const unclosed of envStack) {
    issues.push({
      kind: 'unbalanced_env',
      message: `Unclosed environment \\begin{${unclosed.name}}`,
      line: unclosed.line,
      column: unclosed.col,
    });
  }

  for (const unclosed of braceStack) {
    issues.push({
      kind: 'unbalanced_braces',
      message: 'Unclosed opening brace {',
      line: unclosed.line,
      column: unclosed.col,
    });
  }

  for (const unclosed of mathStack) {
    issues.push({
      kind: 'unbalanced_math',
      message: `Unclosed math delimiter ${unclosed.delim}`,
      line: unclosed.line,
      column: unclosed.col,
    });
  }

  let syntax_risk: HunkSyntaxRisk = 'none';
  if (issues.some((x) => x.kind === 'unbalanced_env')) {
    syntax_risk = 'unbalanced_env';
  } else if (issues.some((x) => x.kind === 'unbalanced_braces')) {
    syntax_risk = 'unbalanced_braces';
  } else if (issues.some((x) => x.kind === 'unbalanced_math')) {
    syntax_risk = 'unbalanced_math';
  }

  return {
    valid: issues.length === 0,
    syntax_risk,
    issues,
  };
}
