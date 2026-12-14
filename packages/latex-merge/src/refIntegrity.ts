import type { RefIntegrityStatus } from '@colatex/shared';

export interface SymbolOccurrence {
  key: string;
  path: string;
  line: number;
}

export interface RefIntegrityResult {
  /** Maps directly to `VerificationBadges.ref_integrity`. */
  ref_integrity: RefIntegrityStatus;
  labels: SymbolOccurrence[];
  refs: SymbolOccurrence[];
  citations: SymbolOccurrence[];
  bibKeys: SymbolOccurrence[];
  missingRefs: string[];
  missingCites: string[];
  duplicateLabels: string[];
  hasBibFiles: boolean;
}

export type RefIntegrityFilesInput =
  | Record<string, string>
  | Array<{ path: string; content: string }>;

/**
 * Strip `%` comments (preserving line numbers) and verbatim blocks so commented
 * `\ref` / `\cite` / `\label` macros are ignored.
 */
function stripTexCommentsAndVerbatim(tex: string): string {
  // Replace verbatim/comment environments with equivalent newlines to preserve line numbers
  let cleaned = tex.replace(
    /\\begin\{(verbatim\*?|lstlisting|minted|comment|Verbatim)\}[\s\S]*?\\end\{\1\}/g,
    (match) => match.replace(/[^\n]/g, ' '),
  );

  // Strip unescaped % comments line-by-line
  const lines = cleaned.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (let j = 0; j < line.length; j++) {
      if (line[j] === '%') {
        // Count preceding backslashes
        let bs = 0;
        for (let k = j - 1; k >= 0 && line[k] === '\\'; k--) bs += 1;
        if (bs % 2 === 0) {
          lines[i] = line.slice(0, j);
          break;
        }
      }
    }
  }
  cleaned = lines.join('\n');
  return cleaned;
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

const LABEL_RE = /\\label\{([^}]+)\}/g;

const REF_RE =
  /\\(?:ref|eqref|autoref|pageref|nameref|vref|Vref|cref|Cref|cpageref|Cpageref|labelcref|subref|fref|Fref)\*?\{([^}]+)\}/g;

// Matches \cite, \citep, \citet, \autocite, \parencite, \textcite, \nocite, \citeauthor, \citeyear, etc.
// Supports optional `*` and up to two optional `[...]` arguments before `{keys}`.
const CITE_RE =
  /\\(?:[a-zA-Z]*cite[a-zA-Z]*)\*?(?:\s*\[[^\]]*\]){0,2}\s*\{([^}]+)\}/g;

const BIB_ENTRY_RE = /@([A-Za-z]+)\s*[{(]\s*([^,\s}]+)\s*,/g;
const IGNORED_BIB_TYPES = new Set(['comment', 'preamble', 'string']);

/**
 * Extract all `\label`, `\ref`/`\eqref`/`\autoref`/`\cref`, `\cite*`, and BibTeX `@type{key,`
 * entries across `.tex` and `.bib` files and check cross-reference & citation integrity.
 */
export function checkRefIntegrity(files: RefIntegrityFilesInput): RefIntegrityResult {
  const entries: Array<{ path: string; content: string }> = Array.isArray(files)
    ? files
    : Object.entries(files).map(([path, content]) => ({ path, content }));

  const labels: SymbolOccurrence[] = [];
  const refs: SymbolOccurrence[] = [];
  const citations: SymbolOccurrence[] = [];
  const bibKeys: SymbolOccurrence[] = [];
  let hasBibFiles = false;

  for (const { path, content } of entries) {
    const lower = path.toLowerCase();

    if (lower.endsWith('.bib')) {
      hasBibFiles = true;
      const normalized = content.replace(/\r\n/g, '\n');
      BIB_ENTRY_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = BIB_ENTRY_RE.exec(normalized)) !== null) {
        const entryType = m[1].toLowerCase();
        if (IGNORED_BIB_TYPES.has(entryType)) continue;
        const key = m[2].trim();
        if (!key) continue;
        bibKeys.push({
          key,
          path,
          line: lineNumberAtOffset(normalized, m.index),
        });
      }
      continue;
    }

    // Treat `.tex`, `.ltx`, `.inc`, `.sty`, or extensionless text as LaTeX
    if (
      lower.endsWith('.tex') ||
      lower.endsWith('.ltx') ||
      lower.endsWith('.inc') ||
      !lower.includes('.')
    ) {
      const cleaned = stripTexCommentsAndVerbatim(content);

      // 1. Labels
      LABEL_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = LABEL_RE.exec(cleaned)) !== null) {
        const key = m[1].trim();
        if (!key) continue;
        labels.push({
          key,
          path,
          line: lineNumberAtOffset(cleaned, m.index),
        });
      }

      // 2. Refs (including multi-key \cref{a,b})
      REF_RE.lastIndex = 0;
      while ((m = REF_RE.exec(cleaned)) !== null) {
        const line = lineNumberAtOffset(cleaned, m.index);
        for (const rawKey of m[1].split(',')) {
          const key = rawKey.trim();
          if (!key) continue;
          refs.push({ key, path, line });
        }
      }

      // 3. Citations (including multi-key \cite{a, b})
      CITE_RE.lastIndex = 0;
      while ((m = CITE_RE.exec(cleaned)) !== null) {
        const line = lineNumberAtOffset(cleaned, m.index);
        for (const rawKey of m[1].split(',')) {
          const key = rawKey.trim();
          if (!key || key === '*') continue;
          citations.push({ key, path, line });
        }
      }
    }
  }

  const labelCounts = new Map<string, number>();
  for (const lbl of labels) {
    labelCounts.set(lbl.key, (labelCounts.get(lbl.key) ?? 0) + 1);
  }
  const duplicateLabels = Array.from(labelCounts.entries())
    .filter(([, count]) => count > 1)
    .map(([key]) => key)
    .sort();

  const bibKeySet = new Set(bibKeys.map((b) => b.key));

  const missingRefSet = new Set<string>();
  for (const r of refs) {
    if (!labelCounts.has(r.key)) {
      missingRefSet.add(r.key);
    }
  }
  const missingRefs = Array.from(missingRefSet).sort();

  const missingCiteSet = new Set<string>();
  for (const c of citations) {
    if (!bibKeySet.has(c.key)) {
      missingCiteSet.add(c.key);
    }
  }
  const missingCites = Array.from(missingCiteSet).sort();

  let ref_integrity: RefIntegrityStatus = 'ok';
  if (missingRefs.length > 0) {
    ref_integrity = 'missing_ref';
  } else if (missingCites.length > 0) {
    ref_integrity = 'missing_cite';
  }

  return {
    ref_integrity,
    labels,
    refs,
    citations,
    bibKeys,
    missingRefs,
    missingCites,
    duplicateLabels,
    hasBibFiles,
  };
}
