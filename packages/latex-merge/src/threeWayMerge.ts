import {
  createPrefixedId,
  type ConflictHunk,
  type HunkUnitKind,
  type MergeWarning,
} from '@colatex/shared';
import { type LatexSyntaxCheckResult, checkLatexSyntax } from './syntaxCheck.js';

export type LatexMergeWarning = MergeWarning;

export type MergeSegment =
  | { kind: 'clean'; text: string }
  | {
      kind: 'conflict';
      conflictIndex: number;
      baseText: string;
      oursText: string;
      theirsText: string;
    };

export interface ThreeWayMergeOptions {
  filePath?: string;
  fileId?: string | null;
  /** Force 'tex', 'bib', or 'auto' (detects '.bib' by filePath). */
  mode?: 'auto' | 'tex' | 'bib';
}

export interface ThreeWayMergeResult {
  clean: boolean;
  mergedText: string;
  conflicts: ConflictHunk[];
  segments: MergeSegment[];
  warnings: LatexMergeWarning[];
  syntaxCheck: LatexSyntaxCheckResult;
}

/**
 * Assemble a resolved document deterministically from structured `MergeSegment[]`
 * without fragile substring searching (`indexOf`). Handles duplicate strings and
 * pure delete-vs-modify conflicts with 100% positional accuracy.
 */
export function assembleResolvedMerge(
  segments: readonly MergeSegment[],
  conflicts: readonly ConflictHunk[],
  pickReplacement: (conflict: ConflictHunk, conflictIndex: number) => string,
): string {
  const parts: string[] = [];
  for (const seg of segments) {
    if (seg.kind === 'clean') {
      parts.push(seg.text);
    } else {
      const conflict = conflicts[seg.conflictIndex];
      parts.push(conflict ? pickReplacement(conflict, seg.conflictIndex) : seg.oursText);
    }
  }
  return parts.join('');
}

// ---- BibTeX Entry-Level Parser & 3-Way Merger ----

interface BibEntry {
  key: string;
  raw: string;
  startLine: number;
}

interface ParsedBib {
  preamble: string;
  entries: BibEntry[];
  byKey: Map<string, BibEntry>;
}

const NON_KEYED_BIB = new Set(['preamble', 'comment', 'string']);

function parseBibFile(text: string): ParsedBib {
  const normalized = text.replace(/\r\n/g, '\n');
  const entries: BibEntry[] = [];
  const byKey = new Map<string, BibEntry>();
  const preambleParts: string[] = [];

  let i = 0;
  const len = normalized.length;
  let line = 1;

  const advanceTo = (target: number) => {
    while (i < target && i < len) {
      if (normalized.charCodeAt(i) === 10) line += 1;
      i += 1;
    }
  };

  while (i < len) {
    const atIdx = normalized.indexOf('@', i);
    if (atIdx === -1) {
      const tail = normalized.slice(i).trim();
      if (tail && entries.length === 0) preambleParts.push(tail);
      break;
    }

    const before = normalized.slice(i, atIdx).trim();
    if (before && entries.length === 0) {
      preambleParts.push(before);
    }

    advanceTo(atIdx);
    const entryStart = i;
    const entryStartLine = line;

    // Parse `@type`
    let j = i + 1;
    while (j < len && /[A-Za-z]/.test(normalized[j])) j += 1;
    const entryType = normalized.slice(i + 1, j).toLowerCase();

    while (j < len && /\s/.test(normalized[j])) j += 1;
    const openChar = normalized[j];
    if (openChar !== '{' && openChar !== '(') {
      advanceTo(j + 1);
      continue;
    }
    const closeChar = openChar === '{' ? '}' : ')';

    // Scan balanced braces/parens (respecting quotes)
    let depth = 0;
    let inQuotes = false;
    let k = j;
    while (k < len) {
      const ch = normalized[k];
      if (ch === '\\') {
        k += 2;
        continue;
      }
      if (ch === '"' && depth === 1) {
        inQuotes = !inQuotes;
      } else if (!inQuotes) {
        if (ch === openChar) depth += 1;
        else if (ch === closeChar) {
          depth -= 1;
          if (depth === 0) {
            k += 1;
            break;
          }
        }
      }
      k += 1;
    }

    const raw = normalized.slice(entryStart, k).trim();
    advanceTo(k);

    if (NON_KEYED_BIB.has(entryType)) {
      preambleParts.push(raw);
      continue;
    }

    // Extract key between openChar and first comma
    const openPos = raw.indexOf(openChar);
    const commaPos = raw.indexOf(',', openPos + 1);
    const key =
      openPos !== -1 && commaPos !== -1 ? raw.slice(openPos + 1, commaPos).trim() : '';
    if (!key) {
      preambleParts.push(raw);
      continue;
    }

    const entry: BibEntry = { key, raw, startLine: entryStartLine };
    entries.push(entry);
    byKey.set(key, entry);
  }

  return {
    preamble: preambleParts.join('\n\n'),
    entries,
    byKey,
  };
}

/**
 * BibTeX entry-level 3-way merge keyed by citation key.
 * Distinct citation additions at EOF (or anywhere in `.bib`) always auto-merge cleanly!
 */
export function threeWayBibMerge(
  base: string,
  ours: string,
  theirs: string,
  options: ThreeWayMergeOptions = {},
): ThreeWayMergeResult {
  const filePath = options.filePath ?? 'refs.bib';
  const fileId = options.fileId ?? null;

  const baseBib = parseBibFile(base);
  const oursBib = parseBibFile(ours);
  const theirsBib = parseBibFile(theirs);

  const conflicts: ConflictHunk[] = [];
  const segments: MergeSegment[] = [];
  const cleanBuf: string[] = [];
  let hasEmittedUnit = false;

  const flushClean = () => {
    if (cleanBuf.length > 0) {
      segments.push({ kind: 'clean', text: cleanBuf.join('') });
      cleanBuf.length = 0;
    }
  };

  const pushCleanEntry = (entryText: string) => {
    if (hasEmittedUnit) {
      cleanBuf.push('\n\n');
    }
    cleanBuf.push(entryText);
    hasEmittedUnit = true;
  };

  // Preserve preamble (prefer changed side if only one changed)
  const mergedPreamble =
    oursBib.preamble === theirsBib.preamble
      ? oursBib.preamble
      : oursBib.preamble === baseBib.preamble
        ? theirsBib.preamble
        : oursBib.preamble;
  if (mergedPreamble) {
    pushCleanEntry(mergedPreamble);
  }

  // Deterministic key order: base order -> newly added in ours -> newly added in theirs
  const orderedKeys: string[] = [];
  const seen = new Set<string>();
  for (const e of baseBib.entries) {
    if (!seen.has(e.key)) {
      seen.add(e.key);
      orderedKeys.push(e.key);
    }
  }
  for (const e of oursBib.entries) {
    if (!seen.has(e.key)) {
      seen.add(e.key);
      orderedKeys.push(e.key);
    }
  }
  for (const e of theirsBib.entries) {
    if (!seen.has(e.key)) {
      seen.add(e.key);
      orderedKeys.push(e.key);
    }
  }

  let currentLine = mergedPreamble ? mergedPreamble.split('\n').length + 2 : 1;

  for (const key of orderedKeys) {
    const b = baseBib.byKey.get(key)?.raw ?? null;
    const o = oursBib.byKey.get(key)?.raw ?? null;
    const t = theirsBib.byKey.get(key)?.raw ?? null;

    if (o === t) {
      if (o !== null) {
        pushCleanEntry(o);
        currentLine += o.split('\n').length + 1;
      }
      continue;
    }

    if (o === b) {
      // Only theirs changed (added, updated, or deleted)
      if (t !== null) {
        pushCleanEntry(t);
        currentLine += t.split('\n').length + 1;
      }
      continue;
    }

    if (t === b) {
      // Only ours changed (added, updated, or deleted)
      if (o !== null) {
        pushCleanEntry(o);
        currentLine += o.split('\n').length + 1;
      }
      continue;
    }

    // True conflict on the same BibTeX citation key
    const oursText = o ?? '';
    const theirsText = t ?? '';
    const baseText = b ?? '';
    const chosenForLineCalc = oursText || theirsText;
    const endLine = currentLine + Math.max(0, chosenForLineCalc.split('\n').length - 1);
    const conflictIndex = conflicts.length;

    conflicts.push({
      id: createPrefixedId('hnk'),
      file_id: fileId,
      file_path: filePath,
      section_path: `@${key}`,
      unit_kind: 'bib_entry',
      start_line: currentLine,
      end_line: endLine,
      base_text: baseText,
      ours_text: oursText,
      theirs_text: theirsText,
      syntax_risk: 'citation_changed',
    });

    if (hasEmittedUnit) {
      cleanBuf.push('\n\n');
    }
    flushClean();
    segments.push({
      kind: 'conflict',
      conflictIndex,
      baseText,
      oursText,
      theirsText,
    });
    hasEmittedUnit = true;

    if (oursText) {
      currentLine += oursText.split('\n').length + 1;
    }
  }

  if (hasEmittedUnit) {
    cleanBuf.push('\n');
  }
  flushClean();

  const mergedText = assembleResolvedMerge(segments, conflicts, (c) => c.ours_text);
  return {
    clean: conflicts.length === 0,
    mergedText,
    conflicts,
    segments,
    warnings: [],
    syntaxCheck: checkLatexSyntax(mergedText),
  };
}

// ---- LaTeX Semantic Tokenizer & Sentence Splitter ----

const ACADEMIC_ABBREVIATIONS = new Set([
  'fig.',
  'figs.',
  'eq.',
  'eqs.',
  'sec.',
  'secs.',
  'tab.',
  'tabs.',
  'alg.',
  'algs.',
  'thm.',
  'lem.',
  'prop.',
  'def.',
  'app.',
  'ref.',
  'refs.',
  'ch.',
  'no.',
  'vol.',
  'pp.',
  'al.',
  'e.g.',
  'i.e.',
  'cf.',
  'vs.',
  'etc.',
  'dr.',
  'prof.',
  'mr.',
  'mrs.',
  'ms.',
  'st.',
  'jr.',
  'sr.',
  'resp.',
  'approx.',
]);

const MATH_ATOMIC_ENV_NAMES = new Set([
  'equation',
  'equation*',
  'align',
  'align*',
  'gather',
  'gather*',
  'multline',
  'multline*',
  'flalign',
  'flalign*',
  'alignat',
  'alignat*',
  'eqnarray',
  'eqnarray*',
  'split',
  'cases',
]);

const VERBATIM_ATOMIC_ENV_NAMES = new Set([
  'verbatim',
  'verbatim*',
  'lstlisting',
  'minted',
]);

const ATOMIC_ENV_NAMES = new Set([
  ...MATH_ATOMIC_ENV_NAMES,
  ...VERBATIM_ATOMIC_ENV_NAMES,
  // Tables & figures
  'tabular',
  'tabular*',
  'tabularx',
  'longtable',
  'table',
  'table*',
  'figure',
  'figure*',
  'tikzpicture',
  // Formal math/CS blocks
  'theorem',
  'lemma',
  'proposition',
  'corollary',
  'definition',
  'remark',
  'example',
  'proof',
  'algorithm',
  'algorithmic',
]);

const BEGIN_ENV_START_RE = /\\begin\{([A-Za-z]+\*?)\}/y;

const PREAMBLE_MACRO_DEF_RE =
  /\\(?:newcommand|renewcommand|providecommand|DeclareMathOperator)\*?(?=\s*[\{\\])/y;

const STANDALONE_STRUCTURAL_RE =
  /\\(?:documentclass|usepackage|title|author|date|maketitle|part|chapter|section|subsection|subsubsection|paragraph|begin|end|label|bibliography|bibliographystyle|addbibresource|input|include|newcommand|renewcommand|providecommand|DeclareMathOperator)\b/y;

const PROSE_BREAK_CMD_RE =
  /\\(?:part|chapter|section|subsection|subsubsection|paragraph|begin|end|label|bibliography|input|include|item|newcommand|renewcommand|providecommand|DeclareMathOperator)\b/y;

const MAX_ENV_NESTING_DEPTH = 64;
const MAX_MACRO_DEF_SCAN_LEN = 16_384;

export interface SemanticUnit {
  text: string;
  kind: HunkUnitKind;
  paragraphIndex: number;
}

function endsWithAcademicAbbreviation(segment: string): boolean {
  // Check trailing word before period: e.g. `Fig.`, `et al.`, `e.g.`, or single initial `A.`
  const trimmed = segment.trimEnd();
  const match = trimmed.match(/([A-Za-z]+\.)$/);
  if (!match) return false;
  const word = match[1].toLowerCase();
  if (ACADEMIC_ABBREVIATIONS.has(word)) return true;
  // Single capital letter initial like "J." or "A."
  if (/^[A-Z]\.$/.test(match[1])) return true;
  // Multi-part abbreviations like `e.g.` or `i.e.`
  if (/(?:^|\s)(?:e\.g|i\.e|et al)\.$/.test(trimmed.toLowerCase())) return true;
  return false;
}

function endsWithAcademicAbbreviationAt(tex: string, start: number, end: number): boolean {
  const windowStart = Math.max(start, end - 64);
  const segment = tex.slice(windowStart, end);
  // If we truncated mid-word right at windowStart, a single word >64 chars cannot be an abbreviation
  if (windowStart > start && /[A-Za-z]/.test(tex[windowStart - 1]) && !/\s/.test(segment)) {
    return false;
  }
  return endsWithAcademicAbbreviation(segment);
}

function isInsideTexComment(tex: string, pos: number): boolean {
  const lineStart = tex.lastIndexOf('\n', pos - 1) + 1;
  let pct = tex.indexOf('%', lineStart);
  while (pct !== -1 && pct < pos) {
    let bs = 0;
    for (let k = pct - 1; k >= lineStart && tex.charCodeAt(k) === 92; k--) {
      bs += 1;
    }
    if (bs % 2 === 0) return true;
    pct = tex.indexOf('%', pct + 1);
  }
  return false;
}

function findNextUncommentedMarker(
  tex: string,
  marker: string,
  from: number,
  limit = tex.length,
): number {
  let cursor = from;
  while (cursor < limit) {
    const idx = tex.indexOf(marker, cursor);
    if (idx === -1 || idx >= limit) return -1;
    if (!isInsideTexComment(tex, idx)) return idx;
    cursor = idx + marker.length;
  }
  return -1;
}

/**
 * Locate the matching `\end{envName}` for a `\begin{envName}` using a balanced
 * nesting counter (ignoring commented markers and handling verbatim environments).
 */
function findBalancedEnvironmentEnd(
  tex: string,
  envName: string,
  bodyStart: number,
  missingEndMarkers: Set<string>,
): number {
  const endMarker = `\\end{${envName}}`;
  if (missingEndMarkers.has(endMarker)) return -1;

  if (VERBATIM_ATOMIC_ENV_NAMES.has(envName)) {
    const endPos = tex.indexOf(endMarker, bodyStart);
    if (endPos === -1) {
      missingEndMarkers.add(endMarker);
      return -1;
    }
    return endPos + endMarker.length;
  }

  const beginMarker = `\\begin{${envName}}`;
  let depth = 1;
  let cursor = bodyStart;

  while (cursor < tex.length) {
    const nextEnd = findNextUncommentedMarker(tex, endMarker, cursor);
    if (nextEnd === -1) {
      if (depth === 1) {
        missingEndMarkers.add(endMarker);
      }
      return -1;
    }

    const nextBegin = findNextUncommentedMarker(tex, beginMarker, cursor, nextEnd);
    if (nextBegin !== -1) {
      depth += 1;
      if (depth > MAX_ENV_NESTING_DEPTH) return -1;
      cursor = nextBegin + beginMarker.length;
      continue;
    }

    depth -= 1;
    cursor = nextEnd + endMarker.length;
    if (depth === 0) {
      return cursor;
    }
  }

  return -1;
}

/**
 * Scan a preamble macro definition (`\newcommand`, `\renewcommand`, `\providecommand`,
 * `\DeclareMathOperator`) across balanced braces/optional args so multi-line macro
 * definitions stay atomic during 3-way merges.
 */
function findPreambleMacroDefEnd(tex: string, cmdEnd: number): number {
  const maxPos = Math.min(tex.length, cmdEnd + MAX_MACRO_DEF_SCAN_LEN);
  let p = cmdEnd;

  const skipWsAndComments = () => {
    while (p < maxPos) {
      const ch = tex[p];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        p += 1;
        continue;
      }
      if (ch === '%') {
        const nl = tex.indexOf('\n', p + 1);
        p = nl === -1 || nl >= maxPos ? maxPos : nl + 1;
        continue;
      }
      break;
    }
  };

  const scanBalanced = (openCh: '{' | '[', closeCh: '}' | ']'): boolean => {
    if (p >= maxPos || tex[p] !== openCh) return false;
    let depth = 0;
    while (p < maxPos) {
      const ch = tex[p];
      if (ch === '\\') {
        p += 2;
        continue;
      }
      if (ch === '%') {
        const nl = tex.indexOf('\n', p + 1);
        p = nl === -1 || nl >= maxPos ? maxPos : nl + 1;
        continue;
      }
      if (ch === openCh) {
        depth += 1;
      } else if (ch === closeCh) {
        depth -= 1;
        if (depth === 0) {
          p += 1;
          return true;
        }
      }
      p += 1;
    }
    return false;
  };

  // 1. Target command name: `{\foo}` or `\foo`
  skipWsAndComments();
  if (p >= maxPos) return -1;
  if (tex[p] === '{') {
    if (!scanBalanced('{', '}')) return -1;
  } else if (tex[p] === '\\') {
    p += 1;
    if (p < maxPos && /[A-Za-z@]/.test(tex[p])) {
      while (p < maxPos && /[A-Za-z@]/.test(tex[p])) p += 1;
    } else if (p < maxPos) {
      p += 1;
    }
  } else {
    return -1;
  }

  // 2. Up to two optional `[argCount][default]` specs
  for (let opt = 0; opt < 2; opt++) {
    skipWsAndComments();
    if (p < maxPos && tex[p] === '[') {
      if (!scanBalanced('[', ']')) return -1;
    } else {
      break;
    }
  }

  // 3. Required `{definition body}`
  skipWsAndComments();
  if (!scanBalanced('{', '}')) return -1;

  // Include trailing horizontal spaces / single newline cleanly
  while (p < tex.length && (tex[p] === ' ' || tex[p] === '\t')) p += 1;
  if (p < tex.length && tex[p] === '\r') p += 1;
  if (p < tex.length && tex[p] === '\n') p += 1;
  return p;
}

/**
 * Tokenize a LaTeX `.tex` document into semantic merge units:
 * - Protected atomic blocks (balanced math, tables, figures, theorems, proofs, algorithms, code, preamble macros)
 * - Structural lines (`\section{...}`, `\begin{...}`, `\end{...}`, `% comments`, blank lines)
 * - Academic sentences inside prose paragraphs (keeping `$...$`, `\cite{...}`, `\ref{...}`, `\textcolor{...}{...}` intact)
 *
 * Invariant: `tokenizeLatexSemantic(tex).map(u => u.text).join('') === tex`!
 */
export function tokenizeLatexSemantic(tex: string): SemanticUnit[] {
  const units: SemanticUnit[] = [];
  const len = tex.length;
  const missingEndMarkers = new Set<string>();
  let i = 0;
  let paragraphIndex = 0;

  while (i < len) {
    // 1. Blank line separators (2+ newlines, or leading newline)
    if (tex[i] === '\n') {
      let j = i;
      while (j < len && (tex[j] === '\n' || tex[j] === '\r')) j += 1;
      units.push({ text: tex.slice(i, j), kind: 'line', paragraphIndex });
      paragraphIndex += 1;
      i = j;
      continue;
    }

    // 2. Comment line starting at current position
    const lineStart = i === 0 || tex[i - 1] === '\n';
    if (lineStart) {
      let ws = i;
      while (ws < len && (tex[ws] === ' ' || tex[ws] === '\t')) ws += 1;

      if (ws < len && tex[ws] === '%') {
        let nl = tex.indexOf('\n', ws);
        nl = nl === -1 ? len : nl + 1;
        units.push({ text: tex.slice(i, nl), kind: 'line', paragraphIndex });
        i = nl;
        continue;
      }

      // 3. Atomic environments with balanced nesting stack
      if (ws < len && tex.charCodeAt(ws) === 92) {
        BEGIN_ENV_START_RE.lastIndex = ws;
        const envStartMatch = BEGIN_ENV_START_RE.exec(tex);
        if (envStartMatch && ATOMIC_ENV_NAMES.has(envStartMatch[1])) {
          const envName = envStartMatch[1];
          const bodyEnd = findBalancedEnvironmentEnd(
            tex,
            envName,
            ws + envStartMatch[0].length,
            missingEndMarkers,
          );
          if (bodyEnd !== -1) {
            let afterEnd = bodyEnd;
            if (afterEnd < len && tex[afterEnd] === '\r') afterEnd += 1;
            if (afterEnd < len && tex[afterEnd] === '\n') afterEnd += 1;
            const isMath = MATH_ATOMIC_ENV_NAMES.has(envName);
            paragraphIndex += 1;
            units.push({
              text: tex.slice(i, afterEnd),
              kind: isMath ? 'math_env' : 'latex_block',
              paragraphIndex,
            });
            paragraphIndex += 1;
            i = afterEnd;
            continue;
          }
        }
      }

      // 4. Display math blocks `\[ ... \]` or `$$ ... $$`
      if (tex.startsWith('\\[', ws) && !missingEndMarkers.has('\\]')) {
        const endPos = findNextUncommentedMarker(tex, '\\]', ws + 2);
        if (endPos !== -1) {
          let afterEnd = endPos + 2;
          if (afterEnd < len && tex[afterEnd] === '\r') afterEnd += 1;
          if (afterEnd < len && tex[afterEnd] === '\n') afterEnd += 1;
          paragraphIndex += 1;
          units.push({ text: tex.slice(i, afterEnd), kind: 'math_env', paragraphIndex });
          paragraphIndex += 1;
          i = afterEnd;
          continue;
        }
        missingEndMarkers.add('\\]');
      }
      if (tex.startsWith('$$', ws) && !missingEndMarkers.has('$$')) {
        const endPos = findNextUncommentedMarker(tex, '$$', ws + 2);
        if (endPos !== -1) {
          let afterEnd = endPos + 2;
          if (afterEnd < len && tex[afterEnd] === '\r') afterEnd += 1;
          if (afterEnd < len && tex[afterEnd] === '\n') afterEnd += 1;
          paragraphIndex += 1;
          units.push({ text: tex.slice(i, afterEnd), kind: 'math_env', paragraphIndex });
          paragraphIndex += 1;
          i = afterEnd;
          continue;
        }
        missingEndMarkers.add('$$');
      }

      // 5a. Preamble macro definitions (\newcommand, \renewcommand, \providecommand, \DeclareMathOperator)
      if (ws < len && tex.charCodeAt(ws) === 92) {
        PREAMBLE_MACRO_DEF_RE.lastIndex = ws;
        const macroMatch = PREAMBLE_MACRO_DEF_RE.exec(tex);
        if (macroMatch) {
          const macroEnd = findPreambleMacroDefEnd(tex, ws + macroMatch[0].length);
          if (macroEnd !== -1) {
            paragraphIndex += 1;
            units.push({ text: tex.slice(i, macroEnd), kind: 'latex_block', paragraphIndex });
            paragraphIndex += 1;
            i = macroEnd;
            continue;
          }
        }
      }

      // 5b. Standalone structural lines (\documentclass, \usepackage, \section, \begin, \end, \label, etc.)
      if (ws < len && tex.charCodeAt(ws) === 92) {
        STANDALONE_STRUCTURAL_RE.lastIndex = ws;
        if (STANDALONE_STRUCTURAL_RE.test(tex)) {
          let nl = tex.indexOf('\n', ws);
          nl = nl === -1 ? len : nl + 1;
          paragraphIndex += 1;
          units.push({ text: tex.slice(i, nl), kind: 'latex_block', paragraphIndex });
          paragraphIndex += 1;
          i = nl;
          continue;
        }
      }
    }

    // 6. Prose sentence scanner (respecting braces, inline math, and abbreviations)
    const start = i;
    let braceDepth = 0;
    let inInlineMath = false;

    while (i < len) {
      const ch = tex[i];

      // Stop at paragraph break (blank line)
      if (ch === '\n' && i + 1 < len && tex[i + 1] === '\n') {
        i += 1; // include single trailing newline of paragraph
        break;
      }

      // Stop before a new line that begins a structural command / comment / math block
      if (ch === '\n' && braceDepth === 0 && !inInlineMath) {
        let peek = i + 1;
        while (peek < len && (tex[peek] === ' ' || tex[peek] === '\t')) peek += 1;
        if (peek < len) {
          let isBreak =
            tex[peek] === '%' || tex.startsWith('\\[', peek) || tex.startsWith('$$', peek);
          if (!isBreak && tex.charCodeAt(peek) === 92) {
            PROSE_BREAK_CMD_RE.lastIndex = peek;
            isBreak = PROSE_BREAK_CMD_RE.test(tex);
          }
          if (isBreak) {
            i += 1;
            break;
          }
        }
      }

      if (ch === '\\') {
        if (i + 1 < len) {
          i += 2;
          continue;
        }
      }

      if (ch === '{') {
        braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === '}') {
        if (braceDepth > 0) braceDepth -= 1;
        i += 1;
        continue;
      }
      if (ch === '$') {
        inInlineMath = !inInlineMath;
        i += 1;
        continue;
      }

      // Sentence terminator outside braces & inline math
      if (braceDepth === 0 && !inInlineMath && (ch === '.' || ch === '!' || ch === '?')) {
        let end = i + 1;
        // Include closing quotes/parens right after punctuation
        while (
          end < len &&
          (tex[end] === ')' || tex[end] === ']' || tex[end] === "'" || tex[end] === '"')
        ) {
          end += 1;
        }
        // Must be followed by whitespace (not `~` non-breaking space or letter) or EOF
        if (end < len && (tex[end] === ' ' || tex[end] === '\t' || tex[end] === '\n')) {
          if (ch !== '.' || !endsWithAcademicAbbreviationAt(tex, start, end)) {
            // Attach trailing single space/tabs or single newline to keep lossless join
            while (end < len && (tex[end] === ' ' || tex[end] === '\t')) end += 1;
            if (end < len && tex[end] === '\n' && !(end + 1 < len && tex[end + 1] === '\n')) {
              end += 1;
            }
            i = end;
            break;
          }
        }
      }

      i += 1;
    }

    if (i > start) {
      units.push({ text: tex.slice(start, i), kind: 'sentence', paragraphIndex });
    }
  }

  return units;
}

// ---- Generic Sequence Diff3 Engine ----

interface EditSpan {
  baseStart: number;
  baseEnd: number;
  replacement: string[];
}

/**
 * Compute LCS-based edit spans mapping `base` tokens to `target` tokens.
 */
function computeEditSpans(base: readonly string[], target: readonly string[]): EditSpan[] {
  // Trim common prefix and suffix tokens to minimize Myers search space & memory
  let prefixLen = 0;
  const minLen = Math.min(base.length, target.length);
  while (prefixLen < minLen && base[prefixLen] === target[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    base[base.length - 1 - suffixLen] === target[target.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const n = base.length - prefixLen - suffixLen;
  const m = target.length - prefixLen - suffixLen;

  if (n === 0 && m === 0) {
    return [];
  }
  if (n === 0 || m === 0) {
    return [
      {
        baseStart: prefixLen,
        baseEnd: prefixLen + n,
        replacement: target.slice(prefixLen, prefixLen + m),
      },
    ];
  }

  // Myers shortest edit script over trimmed token range
  const maxD = Math.min(n + m, 3000);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  // Store only the active `2 * d + 1` slice (centered at `d`) per iteration to avoid O(maxD^2) allocations
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      const kIdx = k + offset;
      let x =
        k === -d || (k !== d && v[kIdx - 1] < v[kIdx + 1]) ? v[kIdx + 1] : v[kIdx - 1] + 1;
      let y = x - k;
      while (x < n && y < m && base[prefixLen + x] === target[prefixLen + y]) {
        x += 1;
        y += 1;
      }
      v[kIdx] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD !== -1) break;
  }

  if (foundD === -1) {
    return [
      {
        baseStart: prefixLen,
        baseEnd: prefixLen + n,
        replacement: target.slice(prefixLen, prefixLen + m),
      },
    ];
  }

  // Backtrack to matched (baseIdx, targetIdx) pairs in trimmed coordinates
  const matches: Array<[number, number]> = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const vd = trace[d];
    const k = x - y;
    const kIdx = k + d;
    const prevK = k === -d || (k !== d && vd[kIdx - 1] < vd[kIdx + 1]) ? k + 1 : k - 1;
    const prevX = vd[prevK + d];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      matches.push([x - 1, y - 1]);
      x -= 1;
      y -= 1;
    }
    if (x === prevX) y -= 1;
    else x -= 1;
  }
  while (x > 0 && y > 0) {
    matches.push([x - 1, y - 1]);
    x -= 1;
    y -= 1;
  }
  matches.reverse();

  // Convert gaps between matches into EditSpans in original coordinates
  const spans: EditSpan[] = [];
  let bCur = 0;
  let tCur = 0;
  for (const [bx, ty] of matches) {
    if (bCur < bx || tCur < ty) {
      spans.push({
        baseStart: prefixLen + bCur,
        baseEnd: prefixLen + bx,
        replacement: target.slice(prefixLen + tCur, prefixLen + ty),
      });
    }
    bCur = bx + 1;
    tCur = ty + 1;
  }
  if (bCur < n || tCur < m) {
    spans.push({
      baseStart: prefixLen + bCur,
      baseEnd: prefixLen + n,
      replacement: target.slice(prefixLen + tCur, prefixLen + m),
    });
  }

  return spans;
}

function spansOverlap(a: EditSpan, b: EditSpan): boolean {
  // Pure insertions at the exact same base offset overlap
  if (a.baseStart === a.baseEnd && b.baseStart === b.baseEnd) {
    return a.baseStart === b.baseStart;
  }
  if (a.baseStart === a.baseEnd) {
    return a.baseStart >= b.baseStart && a.baseStart <= b.baseEnd;
  }
  if (b.baseStart === b.baseEnd) {
    return b.baseStart >= a.baseStart && b.baseStart <= a.baseEnd;
  }
  return a.baseStart < b.baseEnd && b.baseStart < a.baseEnd;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function countLines(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

// ---- Structural & Prose Co-Edit Detectors ----

const STRUCTURAL_BLOCK_RE =
  /\\(?:part|chapter|section|subsection|subsubsection|begin)\*?[\s\[{]/;

function tokenizeWordsForJaccard(text: string): Set<string> {
  const tokens = text.match(/\\[A-Za-z@]+\*?|[A-Za-z0-9_]+/g);
  const set = new Set<string>();
  if (tokens) {
    for (const tok of tokens) {
      set.add(tok.toLowerCase());
    }
  }
  return set;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  const [smaller, larger] = a.size <= b.size ? [a, b] : [b, a];
  for (const item of smaller) {
    if (larger.has(item)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function isSubstantialMultiLineBlock(text: string, wordSet: Set<string>): boolean {
  if (wordSet.size < 3) return false;
  return countLines(text) >= 1 || STRUCTURAL_BLOCK_RE.test(text);
}

interface NonConflictingSpanRecord {
  side: 'ours' | 'theirs';
  span: EditSpan;
  startLine: number;
  endLine: number;
}

interface ConflictClusterRecord {
  conflictIndex: number;
  clusterStart: number;
  clusterEnd: number;
  baseText: string;
  oursText: string;
  theirsText: string;
  startLine: number;
  endLine: number;
  oCluster: EditSpan[];
  tCluster: EditSpan[];
}

function paragraphIndicesForSpan(
  span: EditSpan,
  baseUnits: readonly SemanticUnit[],
): number[] {
  const found = new Set<number>();
  if (span.baseStart < span.baseEnd) {
    for (let idx = span.baseStart; idx < span.baseEnd && idx < baseUnits.length; idx++) {
      if (baseUnits[idx].kind === 'sentence') {
        found.add(baseUnits[idx].paragraphIndex);
      }
    }
  } else {
    // Pure insertion: associate with neighboring prose sentence in the same paragraph
    const prev = span.baseStart > 0 ? baseUnits[span.baseStart - 1] : null;
    const next = span.baseStart < baseUnits.length ? baseUnits[span.baseStart] : null;
    if (prev && prev.kind === 'sentence') {
      found.add(prev.paragraphIndex);
    }
    if (next && next.kind === 'sentence') {
      found.add(next.paragraphIndex);
    }
  }
  return Array.from(found);
}

function detectSameParagraphCoeditWarnings(
  records: readonly NonConflictingSpanRecord[],
  baseUnits: readonly SemanticUnit[],
  filePath: string,
): LatexMergeWarning[] {
  const byParagraph = new Map<number, NonConflictingSpanRecord[]>();
  for (const rec of records) {
    const paraIndices = paragraphIndicesForSpan(rec.span, baseUnits);
    for (const paraIdx of paraIndices) {
      const list = byParagraph.get(paraIdx);
      if (list) list.push(rec);
      else byParagraph.set(paraIdx, [rec]);
    }
  }

  const warnings: LatexMergeWarning[] = [];

  for (const [paraIdx, edits] of byParagraph.entries()) {
    let hasOurs = false;
    let hasTheirs = false;
    for (const e of edits) {
      if (e.side === 'ours') hasOurs = true;
      else hasTheirs = true;
    }
    if (!hasOurs || !hasTheirs) continue;

    edits.sort((a, b) =>
      a.span.baseStart !== b.span.baseStart
        ? a.span.baseStart - b.span.baseStart
        : a.span.baseEnd - b.span.baseEnd,
    );

    let minUntouchedSentences = Number.POSITIVE_INFINITY;
    let startLine = Number.POSITIVE_INFINITY;
    let endLine = 1;

    for (const e of edits) {
      startLine = Math.min(startLine, e.startLine);
      endLine = Math.max(endLine, e.endLine);
    }

    for (let idx = 0; idx < edits.length - 1; idx++) {
      const left = edits[idx];
      const right = edits[idx + 1];
      if (left.side === right.side) continue;

      let untouched = 0;
      for (let b = left.span.baseEnd; b < right.span.baseStart; b++) {
        if (baseUnits[b]?.paragraphIndex === paraIdx && baseUnits[b]?.kind === 'sentence') {
          untouched += 1;
        }
      }
      if (untouched < minUntouchedSentences) {
        minUntouchedSentences = untouched;
      }
    }

    const clampedStart = Number.isFinite(startLine) ? Math.max(1, startLine) : 1;
    const clampedEnd = Math.max(clampedStart, endLine);

    if (minUntouchedSentences === 0) {
      warnings.push({
        kind: 'adjacent_sentence_coedit',
        severity: 'warn',
        file_path: filePath,
        start_line: clampedStart,
        end_line: clampedEnd,
        message:
          'Adjacent sentences in the same paragraph were edited concurrently; verify prose flow and transitions.',
        details: {
          paragraph_index: paraIdx,
          untouched_sentences_between: 0,
        },
      });
    } else {
      warnings.push({
        kind: 'same_paragraph_coedit',
        severity: 'warn',
        file_path: filePath,
        start_line: clampedStart,
        end_line: clampedEnd,
        message:
          'Distinct sentences in the same paragraph were edited concurrently; verify rhetorical coherence.',
        details: {
          paragraph_index: paraIdx,
          untouched_sentences_between: minUntouchedSentences,
        },
      });
    }
  }

  return warnings;
}

function detectMoveVsEditWarnings(
  conflictRecords: readonly ConflictClusterRecord[],
  ourSpans: readonly EditSpan[],
  theirSpans: readonly EditSpan[],
  baseTokens: readonly string[],
  conflicts: readonly ConflictHunk[],
  filePath: string,
): LatexMergeWarning[] {
  const warnings: LatexMergeWarning[] = [];
  const reportedConflicts = new Set<number>();

  const checkDirection = (
    rec: ConflictClusterRecord,
    movedBy: 'ours' | 'theirs',
    deletingSideSpans: readonly EditSpan[],
    deletedClusterSpans: readonly EditSpan[],
    deletingSideText: string,
  ) => {
    if (reportedConflicts.has(rec.conflictIndex)) return;

    // Candidate deleted text: either the full conflict baseText (when deleting side wiped it)
    // or a pure-deletion span inside the conflict cluster.
    const candidateDeletedTexts: string[] = [];
    if (deletingSideText.trim().length === 0 && rec.baseText.trim().length > 0) {
      candidateDeletedTexts.push(rec.baseText);
    }
    for (const s of deletedClusterSpans) {
      if (s.baseEnd > s.baseStart && s.replacement.join('').trim().length === 0) {
        const spanText = baseTokens.slice(s.baseStart, s.baseEnd).join('');
        if (spanText && spanText !== rec.baseText) {
          candidateDeletedTexts.push(spanText);
        }
      }
    }

    for (const deletedText of candidateDeletedTexts) {
      const deletedWords = tokenizeWordsForJaccard(deletedText);
      if (!isSubstantialMultiLineBlock(deletedText, deletedWords)) continue;

      let bestSim = 0;
      for (const otherSpan of deletingSideSpans) {
        // Ignore spans inside the same conflict cluster
        if (
          otherSpan.baseStart >= rec.clusterStart &&
          otherSpan.baseEnd <= rec.clusterEnd
        ) {
          continue;
        }
        if (otherSpan.replacement.length === 0) continue;

        // Trim boundary tokens that only differed in trailing whitespace from the replaced base tokens
        let repStart = 0;
        let repEnd = otherSpan.replacement.length;
        let baseStart = otherSpan.baseStart;
        let baseEnd = otherSpan.baseEnd;
        while (
          repStart < repEnd &&
          baseStart < baseEnd &&
          otherSpan.replacement[repStart].trim() === baseTokens[baseStart].trim()
        ) {
          repStart += 1;
          baseStart += 1;
        }
        while (
          repEnd > repStart &&
          baseEnd > baseStart &&
          otherSpan.replacement[repEnd - 1].trim() === baseTokens[baseEnd - 1].trim()
        ) {
          repEnd -= 1;
          baseEnd -= 1;
        }

        if (repStart >= repEnd) continue;
        const insertedText = otherSpan.replacement.slice(repStart, repEnd).join('');
        const insertedWords = tokenizeWordsForJaccard(insertedText);
        if (insertedWords.size < 3) continue;

        const sim = jaccardSimilarity(deletedWords, insertedWords);
        if (sim > bestSim) bestSim = sim;
      }

      if (bestSim >= 0.8) {
        reportedConflicts.add(rec.conflictIndex);
        warnings.push({
          kind: 'block_moved_or_deleted',
          severity: 'blocking',
          file_path: filePath,
          start_line: rec.startLine,
          end_line: rec.endLine,
          message:
            'A multi-line block or section was moved/deleted by one side while concurrently edited by the other.',
          details: {
            moved_by: movedBy,
            similarity: Number(bestSim.toFixed(3)),
            conflict_id: conflicts[rec.conflictIndex]?.id ?? null,
          },
        });
        return;
      }
    }
  };

  for (const rec of conflictRecords) {
    checkDirection(rec, 'ours', ourSpans, rec.oCluster, rec.oursText);
    checkDirection(rec, 'theirs', theirSpans, rec.tCluster, rec.theirsText);
  }

  return warnings;
}

/**
 * Clean LaTeX sentence/block-aware 3-way merge (with automatic `.bib` entry-level merge support).
 *
 * Returns `{ clean, mergedText, conflicts, segments, warnings, syntaxCheck }`.
 * Never injects `<<<<<<<` conflict markers into `mergedText` (keeps `ours` in conflicted spans
 * and reports structured `ConflictHunk[]` + positional `MergeSegment[]` for exact resolution).
 */
export function threeWayTextMerge(
  base: string,
  ours: string,
  theirs: string,
  options: ThreeWayMergeOptions = {},
): ThreeWayMergeResult {
  const filePath = options.filePath ?? 'main.tex';
  const fileId = options.fileId ?? null;
  const mode = options.mode ?? 'auto';

  if (mode === 'bib' || (mode === 'auto' && filePath.toLowerCase().endsWith('.bib'))) {
    return threeWayBibMerge(base, ours, theirs, options);
  }

  // Fast paths
  if (ours === theirs) {
    return {
      clean: true,
      mergedText: ours,
      conflicts: [],
      segments: ours.length > 0 ? [{ kind: 'clean', text: ours }] : [],
      warnings: [],
      syntaxCheck: checkLatexSyntax(ours),
    };
  }
  if (ours === base) {
    return {
      clean: true,
      mergedText: theirs,
      conflicts: [],
      segments: theirs.length > 0 ? [{ kind: 'clean', text: theirs }] : [],
      warnings: [],
      syntaxCheck: checkLatexSyntax(theirs),
    };
  }
  if (theirs === base) {
    return {
      clean: true,
      mergedText: ours,
      conflicts: [],
      segments: ours.length > 0 ? [{ kind: 'clean', text: ours }] : [],
      warnings: [],
      syntaxCheck: checkLatexSyntax(ours),
    };
  }

  const baseUnits = tokenizeLatexSemantic(base);
  const oursUnits = tokenizeLatexSemantic(ours);
  const theirsUnits = tokenizeLatexSemantic(theirs);

  const baseTokens = baseUnits.map((u) => u.text);
  const oursTokens = oursUnits.map((u) => u.text);
  const theirsTokens = theirsUnits.map((u) => u.text);

  const ourSpans = computeEditSpans(baseTokens, oursTokens);
  const theirSpans = computeEditSpans(baseTokens, theirsTokens);

  const outTokens: string[] = [];
  const conflicts: ConflictHunk[] = [];
  const segments: MergeSegment[] = [];
  const cleanBuf: string[] = [];
  const nonConflictingRecords: NonConflictingSpanRecord[] = [];
  const conflictRecords: ConflictClusterRecord[] = [];

  let bIdx = 0;
  let oIdx = 0;
  let tIdx = 0;
  let currentLine = 1;

  const flushClean = () => {
    if (cleanBuf.length > 0) {
      segments.push({ kind: 'clean', text: cleanBuf.join('') });
      cleanBuf.length = 0;
    }
  };

  const appendCleanTokens = (tokens: readonly string[]) => {
    for (const tok of tokens) {
      outTokens.push(tok);
      cleanBuf.push(tok);
      currentLine += countLines(tok);
    }
  };

  while (oIdx < ourSpans.length || tIdx < theirSpans.length) {
    const oSpan = oIdx < ourSpans.length ? ourSpans[oIdx] : null;
    const tSpan = tIdx < theirSpans.length ? theirSpans[tIdx] : null;

    if (oSpan && (!tSpan || (!spansOverlap(oSpan, tSpan) && oSpan.baseStart < tSpan.baseStart))) {
      // Only ours changed here
      appendCleanTokens(baseTokens.slice(bIdx, oSpan.baseStart));
      const editStartLine = currentLine;
      appendCleanTokens(oSpan.replacement);
      const editEndLine = Math.max(editStartLine, currentLine);
      nonConflictingRecords.push({
        side: 'ours',
        span: oSpan,
        startLine: editStartLine,
        endLine: editEndLine,
      });
      bIdx = oSpan.baseEnd;
      oIdx += 1;
      continue;
    }

    if (tSpan && (!oSpan || (!spansOverlap(oSpan, tSpan) && tSpan.baseStart < oSpan.baseStart))) {
      // Only theirs changed here
      appendCleanTokens(baseTokens.slice(bIdx, tSpan.baseStart));
      const editStartLine = currentLine;
      appendCleanTokens(tSpan.replacement);
      const editEndLine = Math.max(editStartLine, currentLine);
      nonConflictingRecords.push({
        side: 'theirs',
        span: tSpan,
        startLine: editStartLine,
        endLine: editEndLine,
      });
      bIdx = tSpan.baseEnd;
      tIdx += 1;
      continue;
    }

    // Overlapping cluster between ourSpans and theirSpans
    let clusterStart = Math.min(oSpan!.baseStart, tSpan!.baseStart);
    let clusterEnd = Math.max(oSpan!.baseEnd, tSpan!.baseEnd);
    const oCluster: EditSpan[] = [oSpan!];
    const tCluster: EditSpan[] = [tSpan!];
    oIdx += 1;
    tIdx += 1;

    let expanded = true;
    while (expanded) {
      expanded = false;
      while (oIdx < ourSpans.length && ourSpans[oIdx].baseStart <= clusterEnd) {
        const next = ourSpans[oIdx];
        if (
          next.baseStart === clusterEnd &&
          next.baseEnd > next.baseStart &&
          clusterEnd > clusterStart
        ) {
          break;
        }
        oCluster.push(next);
        clusterEnd = Math.max(clusterEnd, next.baseEnd);
        oIdx += 1;
        expanded = true;
      }
      while (tIdx < theirSpans.length && theirSpans[tIdx].baseStart <= clusterEnd) {
        const next = theirSpans[tIdx];
        if (
          next.baseStart === clusterEnd &&
          next.baseEnd > next.baseStart &&
          clusterEnd > clusterStart
        ) {
          break;
        }
        tCluster.push(next);
        clusterEnd = Math.max(clusterEnd, next.baseEnd);
        tIdx += 1;
        expanded = true;
      }
    }

    // Flush untouched base tokens before the cluster
    appendCleanTokens(baseTokens.slice(bIdx, clusterStart));

    // Reconstruct ours and theirs across [clusterStart, clusterEnd)
    const reconstruct = (cluster: EditSpan[]): string[] => {
      const acc: string[] = [];
      let pos = clusterStart;
      for (const s of cluster) {
        acc.push(...baseTokens.slice(pos, s.baseStart));
        acc.push(...s.replacement);
        pos = s.baseEnd;
      }
      acc.push(...baseTokens.slice(pos, clusterEnd));
      return acc;
    };

    const baseSlice = baseTokens.slice(clusterStart, clusterEnd);
    const oursSlice = reconstruct(oCluster);
    const theirsSlice = reconstruct(tCluster);

    if (arraysEqual(oursSlice, theirsSlice)) {
      // Convergent identical edit on both sides -> clean!
      appendCleanTokens(oursSlice);
    } else {
      const baseText = baseSlice.join('');
      const oursText = oursSlice.join('');
      const theirsText = theirsSlice.join('');
      const startLine = currentLine;
      const unitKind: HunkUnitKind = baseUnits[clusterStart]?.kind ?? 'sentence';
      const hunkSyntax = checkLatexSyntax(theirsText);
      const conflictIndex = conflicts.length;

      flushClean();
      segments.push({
        kind: 'conflict',
        conflictIndex,
        baseText,
        oursText,
        theirsText,
      });

      for (const tok of oursSlice) {
        outTokens.push(tok);
        currentLine += countLines(tok);
      }
      const endLine = Math.max(startLine, currentLine);

      conflicts.push({
        id: createPrefixedId('hnk'),
        file_id: fileId,
        file_path: filePath,
        section_path: null,
        unit_kind: unitKind,
        start_line: startLine,
        end_line: endLine,
        base_text: baseText,
        ours_text: oursText,
        theirs_text: theirsText,
        syntax_risk: hunkSyntax.syntax_risk,
      });

      conflictRecords.push({
        conflictIndex,
        clusterStart,
        clusterEnd,
        baseText,
        oursText,
        theirsText,
        startLine,
        endLine,
        oCluster,
        tCluster,
      });
    }

    bIdx = clusterEnd;
  }

  // Flush remaining base tokens
  appendCleanTokens(baseTokens.slice(bIdx));
  flushClean();

  const mergedText = outTokens.join('');
  const warnings: LatexMergeWarning[] = [];

  // 1. Same-paragraph / adjacent-sentence co-edit detection
  warnings.push(
    ...detectSameParagraphCoeditWarnings(nonConflictingRecords, baseUnits, filePath),
  );

  // 2. Move-vs-edit / delete-vs-edit structural detection
  warnings.push(
    ...detectMoveVsEditWarnings(
      conflictRecords,
      ourSpans,
      theirSpans,
      baseTokens,
      conflicts,
      filePath,
    ),
  );

  // 3. Large rewrite on drifted base (>40% of base tokens altered/deleted in files >= 10 tokens)
  if (baseTokens.length >= 10 && ourSpans.length > 0 && theirSpans.length > 0) {
    let incomingAlteredBaseTokens = 0;
    for (const span of theirSpans) {
      incomingAlteredBaseTokens += span.baseEnd - span.baseStart;
    }
    const alteredRatio = incomingAlteredBaseTokens / baseTokens.length;
    if (alteredRatio > 0.4) {
      warnings.push({
        kind: 'large_rewrite_on_drifted_base',
        severity: 'warn',
        file_path: filePath,
        start_line: 1,
        end_line: Math.max(1, countLines(mergedText) + 1),
        message: `Incoming proposal alters ${Math.round(alteredRatio * 100)}% of base tokens while main also drifted.`,
        details: {
          altered_tokens: incomingAlteredBaseTokens,
          total_base_tokens: baseTokens.length,
          altered_ratio: Number(alteredRatio.toFixed(3)),
        },
      });
    }
  }

  return {
    clean: conflicts.length === 0,
    mergedText,
    conflicts,
    segments,
    warnings,
    syntaxCheck: checkLatexSyntax(mergedText),
  };
}
