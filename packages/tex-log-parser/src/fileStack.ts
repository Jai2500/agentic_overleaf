/**
 * Tracks TeX's `(` / `)` file inclusion stack from `.log` output and normalizes paths.
 */

const TEX_FILE_EXT_RE =
  /\.(?:tex|ltx|sty|cls|clo|def|cfg|fd|bbl|bib|aux|out|toc|lof|lot|nav|snm|vrb|dtx|ins|inc|tikz|pgf)$/i;

/**
 * Normalize a TeX log file path to a clean POSIX relative path.
 */
export function normalizeTexPath(rawPath: string, rootDir?: string): string {
  let p = rawPath.trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');

  if (rootDir) {
    const normRoot = rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
    if (p.startsWith(`${normRoot}/`)) {
      p = p.slice(normRoot.length + 1);
    }
  }

  // Strip leading ./ sequences
  while (p.startsWith('./')) {
    p = p.slice(2);
  }

  return p;
}

function looksLikeTexFilePath(candidate: string): boolean {
  if (!candidate) return false;
  if (candidate.startsWith('./') || candidate.startsWith('../') || candidate.startsWith('/')) {
    return true;
  }
  if (/^[A-Za-z]:[\\/]/.test(candidate)) {
    return true;
  }
  return TEX_FILE_EXT_RE.test(candidate);
}

type StackEntry = { kind: 'file'; path: string } | { kind: 'paren' };

export class TexFileStack {
  private readonly stack: StackEntry[] = [];
  private readonly rootDir?: string;

  constructor(rootDir?: string) {
    this.rootDir = rootDir;
  }

  /**
   * Scan a single unwrapped `.log` line and update the open file stack.
   */
  processLine(line: string): void {
    // Skip lines that are clearly diagnostic bodies rather than file-open traces
    if (
      line.startsWith('! ') ||
      /^l\.\d+/.test(line) ||
      line.startsWith('Overfull ') ||
      line.startsWith('Underfull ') ||
      line.startsWith('LaTeX Warning:') ||
      line.startsWith('LaTeX Font Warning:')
    ) {
      return;
    }

    let i = 0;
    const len = line.length;
    let noMoreQuotes = false;

    while (i < len) {
      const ch = line[i];

      if (ch === '(') {
        // Check if quoted file path: ("./path with spaces/sec 1.tex"
        if (!noMoreQuotes && i + 1 < len && line[i + 1] === '"') {
          const closeQuote = line.indexOf('"', i + 2);
          if (closeQuote === -1) {
            noMoreQuotes = true;
          } else {
            const rawPath = line.slice(i + 2, closeQuote);
            if (looksLikeTexFilePath(rawPath)) {
              this.stack.push({
                kind: 'file',
                path: normalizeTexPath(rawPath, this.rootDir),
              });
              i = closeQuote + 1;
              continue;
            }
          }
        }

        // Unquoted path token up to whitespace or ')' or '('
        let j = i + 1;
        while (j < len && !/[\s()[\]<>]/.test(line[j])) {
          j += 1;
        }
        const token = line.slice(i + 1, j);
        if (looksLikeTexFilePath(token)) {
          this.stack.push({
            kind: 'file',
            path: normalizeTexPath(token, this.rootDir),
          });
          i = j;
          continue;
        }

        this.stack.push({ kind: 'paren' });
        i += 1;
        continue;
      }

      if (ch === ')') {
        if (this.stack.length > 0) {
          this.stack.pop();
        }
        i += 1;
        continue;
      }

      i += 1;
    }
  }

  /**
   * Returns the innermost active file path, preferring `.tex` user files if present on top.
   */
  currentFile(): string {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const entry = this.stack[i];
      if (entry.kind === 'file') {
        return entry.path;
      }
    }
    return '';
  }

  /**
   * Returns the innermost active project `.tex` file (skipping system `/usr/...` or `.aux`/`.bbl` files).
   */
  currentProjectTexFile(): string {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const entry = this.stack[i];
      if (
        entry.kind === 'file' &&
        !entry.path.startsWith('/usr/') &&
        !entry.path.startsWith('/opt/') &&
        !entry.path.startsWith('/Library/TeX/') &&
        /\.tex$/i.test(entry.path)
      ) {
        return entry.path;
      }
    }
    return this.currentFile();
  }

  getDepth(): number {
    return this.stack.filter((e) => e.kind === 'file').length;
  }
}
