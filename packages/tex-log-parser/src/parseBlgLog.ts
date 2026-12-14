import type { CompileDiagnostic } from '@colatex/shared';
import { normalizeTexPath } from './fileStack.js';
import { hashDiagnosticId } from './hints.js';

export interface ParseBlgLogOptions {
  rootDir?: string;
  fileIdByPath?: Record<string, string>;
  defaultBibPath?: string;
}

/**
 * Parse BibTeX and Biber `.blg` log files into structured `CompileDiagnostic[]`.
 */
export function parseBlgLog(rawBlg: string, options: ParseBlgLogOptions = {}): CompileDiagnostic[] {
  const { rootDir, fileIdByPath = {}, defaultBibPath = 'refs.bib' } = options;
  const lines = rawBlg.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const diagnostics: CompileDiagnostic[] = [];
  const seenIds = new Set<string>();

  const isBiber = /This is Biber/i.test(rawBlg) || /\bINFO - /.test(rawBlg);
  const source: 'bibtex' | 'biber' = isBiber ? 'biber' : 'bibtex';

  const pushDiag = (diag: Omit<CompileDiagnostic, 'id' | 'file_id' | 'anchor_relpos'>) => {
    const normalizedPath = diag.path ? normalizeTexPath(diag.path, rootDir) : defaultBibPath;
    const id = hashDiagnosticId(
      diag.source,
      normalizedPath,
      diag.line,
      diag.code,
      diag.message,
    );
    if (seenIds.has(id)) return;
    seenIds.add(id);
    diagnostics.push({
      ...diag,
      id,
      path: normalizedPath,
      file_id: fileIdByPath[normalizedPath] ?? null,
      anchor_relpos: null,
    });
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    // ---- Biber patterns ----
    // WARN - I didn't find a database entry for 'smith2024' (section 0)
    const biberMissing = line.match(
      /WARN\s*-\s*I didn't find a database entry for ['"]([^'"]+)['"]/i,
    );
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

    // ERROR - BibTeX subsystem: /tmp/.../refs.bib_1234.utf8, line 42, syntax error: found "}", expected ","
    const biberSyntax = line.match(
      /ERROR\s*-\s*BibTeX subsystem:\s*(.+?),\s*line\s*(\d+),\s*(.+)$/i,
    );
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

    // WARN/ERROR - Duplicate entry key: 'foo2024' in file 'refs.bib'
    const biberDup = line.match(
      /(ERROR|WARN)\s*-\s*Duplicate entry key:\s*['"]([^'"]+)['"]\s+in file\s+['"]([^'"]+)['"]/i,
    );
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

    // ERROR - Cannot find 'missing.bib'!
    const biberCannotFind = line.match(/ERROR\s*-\s*Cannot find\s+['"]([^'"]+)['"]!?/i);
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

    // ---- Classic BibTeX patterns ----
    // Warning--I didn't find a database entry for "kaplan2020"
    const bibtexMissing = line.match(
      /^Warning--I didn't find a database entry for "([^"]+)"/i,
    );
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
    const bibtexWarn = line.match(/^Warning--(.+)$/);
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

    // Repeated entry---line 45 of file refs.bib
    const bibtexLineErr = line.match(/^(.+?)---line\s+(\d+)\s+of file\s+(.+)$/i);
    if (bibtexLineErr) {
      const msg = bibtexLineErr[1].trim();
      const lineNum = Number.parseInt(bibtexLineErr[2], 10);
      const file = bibtexLineErr[3].trim();
      const excerpt = [line, lines[i + 1]?.trim()].filter(Boolean).join('\n');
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

    // I couldn't open database file refs.bib
    const bibtexOpenErr = line.match(/^I couldn't open (?:database|style) file (.+)$/i);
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

    // Generic syntax error lines in BibTeX
    if (/^You're missing a field name---line \d+|^Illegal end of database file|^Too many commas in name/i.test(line)) {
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

  return diagnostics;
}
