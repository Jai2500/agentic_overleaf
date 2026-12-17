import type { CompileDiagnostic } from '@colatex/shared';
import { normalizeTexPath } from './fileStack.js';
import { hashDiagnosticId } from './hints.js';
import { BoundedDiagnosticCollector, clampLogInput } from './limits.js';

export interface ParseBlgLogOptions {
  rootDir?: string;
  fileIdByPath?: Record<string, string>;
  defaultBibPath?: string;
}

const MAX_SCANNED_LINE_LENGTH = 4096;

const BIBER_MISSING_RE =
  /\bWARN\s*-\s*I didn't find a database entry for ['"]([^'"]{1,256})['"]/i;
const BIBER_SYNTAX_RE =
  /\bERROR\s*-\s*BibTeX subsystem:\s*([^,\n]{1,512}),\s*line\s+(\d+),\s*(.+)$/i;
const BIBER_DUP_RE =
  /\b(ERROR|WARN)\s*-\s*Duplicate entry key:\s*['"]([^'"]{1,256})['"]\s+in file\s+['"]([^'"]{1,512})['"]/i;
const BIBER_CANNOT_FIND_RE = /\bERROR\s*-\s*Cannot find\s+['"]([^'"]{1,512})['"]!?/i;

const BIBTEX_MISSING_RE = /^Warning--I didn't find a database entry for "([^"]{1,256})"/i;
const BIBTEX_WARN_RE = /^Warning--(.+)$/;
const BIBTEX_LINE_ERR_RE = /^([^\n]{1,256}?)---line\s+(\d+)\s+of file\s+(.+)$/i;
const BIBTEX_OPEN_ERR_RE = /^I couldn't open (?:database|style) file (.+)$/i;
const BIBTEX_GENERIC_SYNTAX_RE =
  /^You're missing a field name---line \d+|^Illegal end of database file|^Too many commas in name/i;

function clampLine(raw: string): string {
  const clamped = raw.length > MAX_SCANNED_LINE_LENGTH ? raw.slice(0, MAX_SCANNED_LINE_LENGTH) : raw;
  return clamped.trim();
}

/**
 * Parse BibTeX and Biber `.blg` log files into structured `CompileDiagnostic[]`.
 */
export function parseBlgLog(rawBlg: string, options: ParseBlgLogOptions = {}): CompileDiagnostic[] {
  const { rootDir, fileIdByPath = {}, defaultBibPath = 'refs.bib' } = options;
  const boundedBlg = clampLogInput(rawBlg);
  const lines = boundedBlg.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const collector = new BoundedDiagnosticCollector();

  const headerSample = boundedBlg.slice(0, MAX_SCANNED_LINE_LENGTH);
  const isBiber = /This is Biber/i.test(headerSample) || /\bINFO - /.test(headerSample);
  const source: 'bibtex' | 'biber' = isBiber ? 'biber' : 'bibtex';

  const pushDiag = (diag: Omit<CompileDiagnostic, 'id' | 'file_id' | 'anchor_relpos'>) => {
    if (!collector.canAccept(diag.severity)) return;
    const normalizedPath = diag.path ? normalizeTexPath(diag.path, rootDir) : defaultBibPath;
    const id = hashDiagnosticId(
      diag.source,
      normalizedPath,
      diag.line,
      diag.code,
      diag.message,
    );
    collector.add({
      ...diag,
      id,
      path: normalizedPath,
      file_id: fileIdByPath[normalizedPath] ?? null,
      anchor_relpos: null,
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = clampLine(lines[i]);
    if (!line) continue;

    // ---- Biber patterns ----
    // WARN - I didn't find a database entry for 'smith2024' (section 0)
    if (line.includes('WARN') && line.includes('database entry')) {
      const biberMissing = BIBER_MISSING_RE.exec(line);
      if (biberMissing) {
        const key = biberMissing[1];
        pushDiag({
          severity: 'warning',
          source: 'biber',
          path: defaultBibPath,
          line: null,
          column: null,
          code: 'bibtex_missing_entry',
          message: `Missing bibliography entry for "${key}"`,
          raw_excerpt: line,
          hint: `Add @article{${key}, ...} or check spelling of \\cite{${key}}.`,
        });
        continue;
      }
    }

    // ERROR - BibTeX subsystem: /tmp/.../refs.bib_1234.utf8, line 42, syntax error: found "}", expected ","
    if (line.includes('BibTeX subsystem:')) {
      const biberSyntax = BIBER_SYNTAX_RE.exec(line);
      if (biberSyntax) {
        const cleanedFile = biberSyntax[1].replace(/_\d+\.utf8$/, '').trim();
        const lineNum = Number.parseInt(biberSyntax[2], 10);
        const detail = biberSyntax[3].trim();
        pushDiag({
          severity: 'error',
          source: 'biber',
          path: cleanedFile,
          line: lineNum,
          column: null,
          code: 'bibtex_syntax_error',
          message: `BibTeX syntax error: ${detail}`,
          raw_excerpt: line,
          hint: 'Check commas, braces, and quotes in the referenced .bib entry.',
        });
        continue;
      }
    }

    // WARN/ERROR - Duplicate entry key: 'foo2024' in file 'refs.bib'
    if (line.includes('Duplicate entry key:')) {
      const biberDup = BIBER_DUP_RE.exec(line);
      if (biberDup) {
        const sev = biberDup[1].toUpperCase() === 'ERROR' ? 'error' : 'warning';
        pushDiag({
          severity: sev,
          source: 'biber',
          path: biberDup[3],
          line: null,
          column: null,
          code: 'bibtex_duplicate_entry',
          message: `Duplicate bibliography entry key "${biberDup[2]}"`,
          raw_excerpt: line,
          hint: `Remove or rename the duplicate "${biberDup[2]}" entry in ${biberDup[3]}.`,
        });
        continue;
      }
    }

    // ERROR - Cannot find 'missing.bib'!
    if (line.includes('Cannot find')) {
      const biberCannotFind = BIBER_CANNOT_FIND_RE.exec(line);
      if (biberCannotFind) {
        pushDiag({
          severity: 'error',
          source: 'biber',
          path: biberCannotFind[1],
          line: null,
          column: null,
          code: 'missing_bib_file',
          message: `Cannot find bibliography file "${biberCannotFind[1]}"`,
          raw_excerpt: line,
        });
        continue;
      }
    }

    // ---- Classic BibTeX patterns ----
    if (line.startsWith('Warning--')) {
      // Warning--I didn't find a database entry for "kaplan2020"
      const bibtexMissing = BIBTEX_MISSING_RE.exec(line);
      if (bibtexMissing) {
        const key = bibtexMissing[1];
        pushDiag({
          severity: 'warning',
          source: 'bibtex',
          path: defaultBibPath,
          line: null,
          column: null,
          code: 'bibtex_missing_entry',
          message: `Missing bibliography entry for "${key}"`,
          raw_excerpt: line,
          hint: `Add "${key}" to your .bib file or check citation spelling.`,
        });
        continue;
      }

      // Warning--empty journal in smith2023
      const bibtexWarn = BIBTEX_WARN_RE.exec(line);
      if (bibtexWarn) {
        pushDiag({
          severity: 'warning',
          source: 'bibtex',
          path: defaultBibPath,
          line: null,
          column: null,
          code: 'bibtex_warning',
          message: `BibTeX warning: ${bibtexWarn[1].trim()}`,
          raw_excerpt: line,
        });
        continue;
      }
    }

    // Repeated entry---line 45 of file refs.bib
    if (line.includes('---line ')) {
      const bibtexLineErr = BIBTEX_LINE_ERR_RE.exec(line);
      if (bibtexLineErr) {
        const msg = bibtexLineErr[1].trim();
        const lineNum = Number.parseInt(bibtexLineErr[2], 10);
        const file = bibtexLineErr[3].trim();
        const nextClamped = i + 1 < lines.length ? clampLine(lines[i + 1]) : '';
        const excerpt = [line, nextClamped].filter(Boolean).join('\n');
        const isDup = /Repeated entry/i.test(msg);
        pushDiag({
          severity: 'error',
          source: 'bibtex',
          path: file,
          line: lineNum,
          column: null,
          code: isDup ? 'bibtex_duplicate_entry' : 'bibtex_error',
          message: msg,
          raw_excerpt: excerpt,
        });
        continue;
      }
    }

    // I couldn't open database file refs.bib
    if (line.startsWith("I couldn't open ")) {
      const bibtexOpenErr = BIBTEX_OPEN_ERR_RE.exec(line);
      if (bibtexOpenErr) {
        pushDiag({
          severity: 'error',
          source: 'bibtex',
          path: bibtexOpenErr[1].trim(),
          line: null,
          column: null,
          code: 'missing_bib_file',
          message: line,
          raw_excerpt: line,
        });
        continue;
      }
    }

    // Generic syntax error lines in BibTeX
    if (BIBTEX_GENERIC_SYNTAX_RE.test(line)) {
      pushDiag({
        severity: 'error',
        source: 'bibtex',
        path: defaultBibPath,
        line: null,
        column: null,
        code: 'bibtex_syntax_error',
        message: line,
        raw_excerpt: line,
      });
      continue;
    }

    // Generic Biber ERROR
    if (source === 'biber' && /^ERROR\s*-/.test(line)) {
      pushDiag({
        severity: 'error',
        source: 'biber',
        path: defaultBibPath,
        line: null,
        column: null,
        code: 'biber_error',
        message: line.replace(/^ERROR\s*-\s*/, ''),
        raw_excerpt: line,
      });
    }
  }

  return collector.toArray();
}
