import { createPrefixedId, type ConflictHunk, type HunkUnitKind } from '@colatex/shared';
import { type LatexSyntaxCheckResult, checkLatexSyntax } from './syntaxCheck.js';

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
  syntaxCheck: LatexSyntaxCheckResult;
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
  const mergedEntries: string[] = [];

  // Preserve preamble (prefer changed side if only one changed)
  const mergedPreamble =
    oursBib.preamble === theirsBib.preamble
      ? oursBib.preamble
      : oursBib.preamble === baseBib.preamble
        ? theirsBib.preamble
        : oursBib.preamble;
  if (mergedPreamble) {
    mergedEntries.push(mergedPreamble);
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
        mergedEntries.push(o);
        currentLine += o.split('\n').length + 1;
      }
      continue;
    }

    if (o === b) {
      // Only theirs changed (added, updated, or deleted)
      if (t !== null) {
        mergedEntries.push(t);
        currentLine += t.split('\n').length + 1;
      }
      continue;
    }

    if (t === b) {
      // Only ours changed (added, updated, or deleted)
      if (o !== null) {
        mergedEntries.push(o);
        currentLine += o.split('\n').length + 1;
      }
      continue;
    }

    // True conflict on the same BibTeX citation key
    const chosenForOutput = o ?? t ?? '';
    const endLine = currentLine + Math.max(0, chosenForOutput.split('\n').length - 1);
    conflicts.push({
      id: createPrefixedId('hnk'),
      file_id: fileId,
      file_path: filePath,
      section_path: `@${key}`,
      unit_kind: 'bib_entry',
      start_line: currentLine,
      end_line: endLine,
      base_text: b ?? '',
      ours_text: o ?? '',
      theirs_text: t ?? '',
      syntax_risk: 'citation_changed',
    });

    if (chosenForOutput) {
      mergedEntries.push(chosenForOutput);
      currentLine += chosenForOutput.split('\n').length + 1;
    }
  }

  const mergedText = mergedEntries.length > 0 ? `${mergedEntries.join('\n\n')}\n` : '';
  return {
    clean: conflicts.length === 0,
    mergedText,
    conflicts,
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

const ATOMIC_ENV_NAMES = new Set([
  'equation',
  'equation*',
  'align',
  'align*',
  'gather',
  'gather*',
  'multline',
  'multline*',
  'eqnarray',
  'eqnarray*',
  'flalign',
  'flalign*',
  'tabular',
  'tabular*',
  'verbatim',
  'verbatim*',
  'lstlisting',
  'minted',
]);

const ATOMIC_ENV_START_RE =
  /\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?|flalign\*?|tabular\*?|verbatim\*?|lstlisting|minted)\}/y;

const STANDALONE_STRUCTURAL_RE =
  /\\(?:documentclass|usepackage|title|author|date|maketitle|part|chapter|section|subsection|subsubsection|paragraph|begin|end|label|bibliography|bibliographystyle|addbibresource|input|include|newcommand|renewcommand|DeclareMathOperator)\b/y;

const PROSE_BREAK_CMD_RE =
  /\\(?:part|chapter|section|subsection|subsubsection|paragraph|begin|end|label|bibliography|input|include|item)\b/y;

interface SemanticUnit {
  text: string;
  kind: HunkUnitKind;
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

/**
 * Tokenize a LaTeX `.tex` document into semantic merge units:
 * - Protected atomic blocks (`\begin{equation}...\end{equation}`, `\[...\]`, `$$...$$`, `\begin{tabular}...`)
 * - Structural lines (`\section{...}`, `\begin{...}`, `\end{...}`, `% comments`, blank lines)
 * - Academic sentences inside prose paragraphs (keeping `$...$`, `\cite{...}`, `\ref{...}` intact)
 *
 * Invariant: `tokenizeLatexSemantic(tex).map(u => u.text).join('') === tex`!
 */
export function tokenizeLatexSemantic(tex: string): SemanticUnit[] {
  const units: SemanticUnit[] = [];
  const len = tex.length;
  const missingEndMarkers = new Set<string>();
  let i = 0;

  while (i < len) {
    // 1. Blank line separators (2+ newlines, or leading newline)
    if (tex[i] === '\n') {
      let j = i;
      while (j < len && (tex[j] === '\n' || tex[j] === '\r')) j += 1;
      units.push({ text: tex.slice(i, j), kind: 'line' });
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
        units.push({ text: tex.slice(i, nl), kind: 'line' });
        i = nl;
        continue;
      }

      // 3. Atomic environments: \begin{equation}...\end{equation}, \begin{tabular}...
      if (ws < len && tex.charCodeAt(ws) === 92) {
        ATOMIC_ENV_START_RE.lastIndex = ws;
        const envStartMatch = ATOMIC_ENV_START_RE.exec(tex);
        if (envStartMatch && ATOMIC_ENV_NAMES.has(envStartMatch[1])) {
          const envName = envStartMatch[1];
          const endMarker = `\\end{${envName}}`;
          if (!missingEndMarkers.has(endMarker)) {
            const endPos = tex.indexOf(endMarker, ws + envStartMatch[0].length);
            if (endPos !== -1) {
              let afterEnd = endPos + endMarker.length;
              if (afterEnd < len && tex[afterEnd] === '\n') afterEnd += 1;
              const isMath =
                !envName.startsWith('tabular') &&
                !envName.startsWith('verbatim') &&
                envName !== 'lstlisting' &&
                envName !== 'minted';
              units.push({
                text: tex.slice(i, afterEnd),
                kind: isMath ? 'math_env' : 'latex_block',
              });
              i = afterEnd;
              continue;
            }
            missingEndMarkers.add(endMarker);
          }
        }
      }

      // 4. Display math blocks `\[ ... \]` or `$$ ... $$`
      if (tex.startsWith('\\[', ws) && !missingEndMarkers.has('\\]')) {
        const endPos = tex.indexOf('\\]', ws + 2);
        if (endPos !== -1) {
          let afterEnd = endPos + 2;
          if (afterEnd < len && tex[afterEnd] === '\n') afterEnd += 1;
          units.push({ text: tex.slice(i, afterEnd), kind: 'math_env' });
          i = afterEnd;
          continue;
        }
        missingEndMarkers.add('\\]');
      }
      if (tex.startsWith('$$', ws) && !missingEndMarkers.has('$$')) {
        const endPos = tex.indexOf('$$', ws + 2);
        if (endPos !== -1) {
          let afterEnd = endPos + 2;
          if (afterEnd < len && tex[afterEnd] === '\n') afterEnd += 1;
          units.push({ text: tex.slice(i, afterEnd), kind: 'math_env' });
          i = afterEnd;
          continue;
        }
        missingEndMarkers.add('$$');
      }

      // 5. Standalone structural lines (\documentclass, \usepackage, \section, \begin, \end, \label, \item)
      if (ws < len && tex.charCodeAt(ws) === 92) {
        STANDALONE_STRUCTURAL_RE.lastIndex = ws;
        if (STANDALONE_STRUCTURAL_RE.test(tex)) {
          let nl = tex.indexOf('\n', ws);
          nl = nl === -1 ? len : nl + 1;
          units.push({ text: tex.slice(i, nl), kind: 'latex_block' });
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
        while (end < len && (tex[end] === ')' || tex[end] === ']' || tex[end] === "'" || tex[end] === '"')) {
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
      units.push({ text: tex.slice(start, i), kind: 'sentence' });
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

/**
 * Clean LaTeX sentence/block-aware 3-way merge (with automatic `.bib` entry-level merge support).
 *
 * Returns `{ clean, mergedText, conflicts, syntaxCheck }`.
 * Never injects `<<<<<<<` conflict markers into `mergedText` (keeps `ours` in conflicted spans
 * and reports structured `ConflictHunk[]` for the 3-Way Clash Resolver UI).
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
      syntaxCheck: checkLatexSyntax(ours),
    };
  }
  if (ours === base) {
    return {
      clean: true,
      mergedText: theirs,
      conflicts: [],
      syntaxCheck: checkLatexSyntax(theirs),
    };
  }
  if (theirs === base) {
    return {
      clean: true,
      mergedText: ours,
      conflicts: [],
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

  let bIdx = 0;
  let oIdx = 0;
  let tIdx = 0;
  let currentLine = 1;

  const appendTokens = (tokens: readonly string[]) => {
    for (const tok of tokens) {
      outTokens.push(tok);
      currentLine += countLines(tok);
    }
  };

  while (oIdx < ourSpans.length || tIdx < theirSpans.length) {
    const oSpan = oIdx < ourSpans.length ? ourSpans[oIdx] : null;
    const tSpan = tIdx < theirSpans.length ? theirSpans[tIdx] : null;

    if (oSpan && (!tSpan || (!spansOverlap(oSpan, tSpan) && oSpan.baseStart < tSpan.baseStart))) {
      // Only ours changed here
      appendTokens(baseTokens.slice(bIdx, oSpan.baseStart));
      appendTokens(oSpan.replacement);
      bIdx = oSpan.baseEnd;
      oIdx += 1;
      continue;
    }

    if (tSpan && (!oSpan || (!spansOverlap(oSpan, tSpan) && tSpan.baseStart < oSpan.baseStart))) {
      // Only theirs changed here
      appendTokens(baseTokens.slice(bIdx, tSpan.baseStart));
      appendTokens(tSpan.replacement);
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
        if (next.baseStart === clusterEnd && next.baseEnd > next.baseStart && clusterEnd > clusterStart) {
          break;
        }
        oCluster.push(next);
        clusterEnd = Math.max(clusterEnd, next.baseEnd);
        oIdx += 1;
        expanded = true;
      }
      while (tIdx < theirSpans.length && theirSpans[tIdx].baseStart <= clusterEnd) {
        const next = theirSpans[tIdx];
        if (next.baseStart === clusterEnd && next.baseEnd > next.baseStart && clusterEnd > clusterStart) {
          break;
        }
        tCluster.push(next);
        clusterEnd = Math.max(clusterEnd, next.baseEnd);
        tIdx += 1;
        expanded = true;
      }
    }

    // Flush untouched base tokens before the cluster
    appendTokens(baseTokens.slice(bIdx, clusterStart));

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
      appendTokens(oursSlice);
    } else {
      const baseText = baseSlice.join('');
      const oursText = oursSlice.join('');
      const theirsText = theirsSlice.join('');
      const startLine = currentLine;
      const unitKind: HunkUnitKind = baseUnits[clusterStart]?.kind ?? 'sentence';
      const hunkSyntax = checkLatexSyntax(theirsText);

      appendTokens(oursSlice);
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
    }

    bIdx = clusterEnd;
  }

  // Flush remaining base tokens
  appendTokens(baseTokens.slice(bIdx));

  const mergedText = outTokens.join('');
  return {
    clean: conflicts.length === 0,
    mergedText,
    conflicts,
    syntaxCheck: checkLatexSyntax(mergedText),
  };
}
