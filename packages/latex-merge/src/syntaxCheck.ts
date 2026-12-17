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

export const MAX_SYNTAX_ISSUES = 500;
const MAX_ENV_NAME_LEN = 128;

function isAsciiLetterCode(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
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
  let hasEnvIssue = false;
  let hasBraceIssue = false;
  let hasMathIssue = false;
  const braceStack: Array<{ line: number; col: number }> = [];
  const envStack: Array<{ name: string; line: number; col: number }> = [];
  const envCounts = new Map<string, number>();
  const mathStack: Array<{ delim: '$' | '$$' | '\\[' | '\\('; line: number; col: number }> = [];

  const pushIssue = (issue: LatexSyntaxIssue): void => {
    if (issue.kind === 'unbalanced_env') hasEnvIssue = true;
    else if (issue.kind === 'unbalanced_braces') hasBraceIssue = true;
    else hasMathIssue = true;
    if (issues.length < MAX_SYNTAX_ISSUES) {
      issues.push(issue);
    }
  };

  const pushEnv = (name: string, envLine: number, envCol: number): void => {
    envStack.push({ name, line: envLine, col: envCol });
    envCounts.set(name, (envCounts.get(name) ?? 0) + 1);
  };

  const popEnv = (): void => {
    const popped = envStack.pop();
    if (!popped) return;
    const prev = envCounts.get(popped.name) ?? 0;
    if (prev <= 1) envCounts.delete(popped.name);
    else envCounts.set(popped.name, prev - 1);
  };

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
      popEnv();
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
          pushIssue({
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
          pushIssue({
            kind: 'unbalanced_math',
            message: 'Unexpected closing inline math delimiter \\)',
            line: startLine,
            column: startCol,
          });
        }
        advance(2);
        continue;
      }
      if (!isAsciiLetterCode(tex.charCodeAt(i + 1))) {
        // Escaped punctuation (\{, \}, \$, \%, \\, etc.)
        advance(2);
        continue;
      }

      // Read control sequence name
      let j = i + 1;
      while (j < len && isAsciiLetterCode(tex.charCodeAt(j))) {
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
          const maxClose = Math.min(len, k + 1 + MAX_ENV_NAME_LEN);
          let closeBrace = -1;
          for (let p = k + 1; p < maxClose; p++) {
            const code = tex.charCodeAt(p);
            if (code === 10 || code === 92 || code === 123) break; // '\n', '\\', '{'
            if (code === 125) {
              // '}'
              closeBrace = p;
              break;
            }
          }
          if (closeBrace !== -1) {
            const envName = tex.slice(k + 1, closeBrace).trim();
            advance(closeBrace + 1 - i);

            if (cmd === 'begin') {
              pushEnv(envName, startLine, startCol);
              if (VERBATIM_ENVS.has(envName)) {
                activeVerbatimEnv = envName;
              }
            } else {
              const top = envStack[envStack.length - 1];
              if (!top) {
                pushIssue({
                  kind: 'unbalanced_env',
                  message: `Stray \\end{${envName}} with no matching \\begin`,
                  line: startLine,
                  column: startCol,
                });
              } else if (top.name === envName) {
                popEnv();
              } else {
                pushIssue({
                  kind: 'unbalanced_env',
                  message: `Mismatched environment: \\begin{${top.name}} (line ${top.line}) ended by \\end{${envName}}`,
                  line: startLine,
                  column: startCol,
                });
                // Check in O(1) whether envName exists deeper in the stack before scanning backward
                if ((envCounts.get(envName) ?? 0) > 0) {
                  let matchIdx = -1;
                  for (let idx = envStack.length - 1; idx >= 0; idx--) {
                    if (envStack[idx].name === envName) {
                      matchIdx = idx;
                      break;
                    }
                  }
                  if (matchIdx !== -1) {
                    while (envStack.length > matchIdx) {
                      popEnv();
                    }
                  }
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
        pushIssue({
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
        pushIssue({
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
  if (envStack.length > 0) {
    hasEnvIssue = true;
    for (const unclosed of envStack) {
      if (issues.length >= MAX_SYNTAX_ISSUES) break;
      pushIssue({
        kind: 'unbalanced_env',
        message: `Unclosed environment \\begin{${unclosed.name}}`,
        line: unclosed.line,
        column: unclosed.col,
      });
    }
  }

  if (braceStack.length > 0) {
    hasBraceIssue = true;
    for (const unclosed of braceStack) {
      if (issues.length >= MAX_SYNTAX_ISSUES) break;
      pushIssue({
        kind: 'unbalanced_braces',
        message: 'Unclosed opening brace {',
        line: unclosed.line,
        column: unclosed.col,
      });
    }
  }

  if (mathStack.length > 0) {
    hasMathIssue = true;
    for (const unclosed of mathStack) {
      if (issues.length >= MAX_SYNTAX_ISSUES) break;
      pushIssue({
        kind: 'unbalanced_math',
        message: `Unclosed math delimiter ${unclosed.delim}`,
        line: unclosed.line,
        column: unclosed.col,
      });
    }
  }

  let syntax_risk: HunkSyntaxRisk = 'none';
  if (hasEnvIssue) {
    syntax_risk = 'unbalanced_env';
  } else if (hasBraceIssue) {
    syntax_risk = 'unbalanced_braces';
  } else if (hasMathIssue) {
    syntax_risk = 'unbalanced_math';
  }

  return {
    valid: !hasEnvIssue && !hasBraceIssue && !hasMathIssue,
    syntax_risk,
    issues,
  };
}
