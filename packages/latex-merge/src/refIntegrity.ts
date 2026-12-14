import type { RefIntegrityStatus } from '@colatex/shared';
import { stripTexCommentsAndVerbatim } from './stripVerbatimAndComments.js';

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

function createLineLookup(text: string): (offset: number) => number {
  const lineOffsets: number[] = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lineOffsets.push(i + 1);
    }
  }
  return (offset: number): number => {
    let lo = 0;
    let hi = lineOffsets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (lineOffsets[mid] <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(1, hi + 1);
  };
}

const LABEL_RE = /\\label\{([^}]{1,512})\}/g;

const REF_RE =
  /\\(?:ref|eqref|autoref|pageref|nameref|vref|Vref|cref|Cref|cpageref|Cpageref|labelcref|subref|fref|Fref)\*?\{([^}]{1,512})\}/g;

// Matches \cite, \citep, \citet, \autocite, \parencite, \textcite, \nocite, \citeauthor, \citeyear, etc.
// Supports optional `*` and up to two optional `[...]` arguments before `{keys}`.
const CITE_RE =
  /\\(?:[a-zA-Z]{0,20}cite[a-zA-Z]{0,20})\*?(?:\s*\[[^\]]{0,256}\]){0,2}\s*\{([^}]{1,512})\}/g;

const BIB_ENTRY_RE = /@([A-Za-z]{1,32})\s*[{(]\s*([^,\s}]{1,256})\s*,/g;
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
      const offsetToLine = createLineLookup(normalized);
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
          line: offsetToLine(m.index),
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
      const offsetToLine = createLineLookup(cleaned);

      // 1. Labels
      LABEL_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = LABEL_RE.exec(cleaned)) !== null) {
        const key = m[1].trim();
        if (!key) continue;
        labels.push({
          key,
          path,
          line: offsetToLine(m.index),
        });
      }

      // 2. Refs (including multi-key \cref{a,b})
      REF_RE.lastIndex = 0;
      while ((m = REF_RE.exec(cleaned)) !== null) {
        const line = offsetToLine(m.index);
        for (const rawKey of m[1].split(',')) {
          const key = rawKey.trim();
          if (!key) continue;
          refs.push({ key, path, line });
        }
      }

      // 3. Citations (including multi-key \cite{a, b})
      CITE_RE.lastIndex = 0;
      while ((m = CITE_RE.exec(cleaned)) !== null) {
        const line = offsetToLine(m.index);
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
