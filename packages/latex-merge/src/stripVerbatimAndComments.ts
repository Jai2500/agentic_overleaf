/**
 * Linear-time O(n) stripper for LaTeX verbatim/comment environments and unescaped `%` comments.
 * Preserves newline positions so 1-indexed line numbers remain exact.
 */

const VERBATIM_ENV_NAMES = new Set([
  'verbatim',
  'verbatim*',
  'lstlisting',
  'minted',
  'comment',
  'Verbatim',
]);

const BEGIN_PREFIX = '\\begin{';

function replaceNonNewlinesWithSpaces(text: string): string {
  // Fast path: no newlines inside block
  if (!text.includes('\n')) {
    return ' '.repeat(text.length);
  }
  const parts = text.split('\n');
  for (let i = 0; i < parts.length; i++) {
    parts[i] = ' '.repeat(parts[i].length);
  }
  return parts.join('\n');
}

/**
 * Replace closed verbatim/comment environments (`\begin{verbatim}...\end{verbatim}`, etc.)
 * with spaces (preserving `\n`) in strictly linear O(n) time, even when inputs contain
 * thousands of unclosed `\begin{verbatim}` tags.
 */
export function stripVerbatimEnvironments(tex: string): string {
  const len = tex.length;
  const firstBegin = tex.indexOf(BEGIN_PREFIX);
  if (firstBegin === -1) return tex;

  const chunks: string[] = [];
  const missingEndEnvs = new Set<string>();
  let cursor = 0;
  let searchFrom = firstBegin;

  while (searchFrom < len) {
    const beginIdx = tex.indexOf(BEGIN_PREFIX, searchFrom);
    if (beginIdx === -1) break;

    const nameStart = beginIdx + BEGIN_PREFIX.length;
    const closeBrace = tex.indexOf('}', nameStart);
    if (closeBrace === -1) break;

    // Verbatim environment names are short (<= 12 chars); avoid slicing huge spans
    if (closeBrace - nameStart > 16) {
      searchFrom = nameStart;
      continue;
    }

    const envName = tex.slice(nameStart, closeBrace);
    const afterBegin = closeBrace + 1;

    if (!VERBATIM_ENV_NAMES.has(envName)) {
      searchFrom = nameStart;
      continue;
    }

    if (missingEndEnvs.has(envName)) {
      searchFrom = afterBegin;
      continue;
    }

    const endMarker = `\\end{${envName}}`;
    const endIdx = tex.indexOf(endMarker, afterBegin);
    if (endIdx === -1) {
      // No matching `\end{envName}` exists anywhere later in `tex`; never scan for it again.
      missingEndEnvs.add(envName);
      searchFrom = afterBegin;
      continue;
    }

    const blockEnd = endIdx + endMarker.length;
    if (beginIdx > cursor) {
      chunks.push(tex.slice(cursor, beginIdx));
    }
    chunks.push(replaceNonNewlinesWithSpaces(tex.slice(beginIdx, blockEnd)));
    cursor = blockEnd;
    searchFrom = blockEnd;
  }

  if (chunks.length === 0) return tex;
  if (cursor < len) {
    chunks.push(tex.slice(cursor));
  }
  return chunks.join('');
}

/**
 * Strip verbatim/comment environments and unescaped `%` comments while preserving
 * exact line numbers (normalized to `\n`).
 */
export function stripTexCommentsAndVerbatim(tex: string): string {
  const normalized = tex.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const withoutVerb = stripVerbatimEnvironments(normalized);
  const lines = withoutVerb.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let pct = line.indexOf('%');
    while (pct !== -1) {
      let bs = 0;
      for (let k = pct - 1; k >= 0 && line.charCodeAt(k) === 92; k--) {
        bs += 1;
      }
      if (bs % 2 === 0) {
        lines[i] = line.slice(0, pct);
        break;
      }
      pct = line.indexOf('%', pct + 1);
    }
  }
  return lines.join('\n');
}
