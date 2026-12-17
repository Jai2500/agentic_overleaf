import type { CompileDiagnostic } from '@colatex/shared';
import { TexFileStack, normalizeTexPath } from './fileStack.js';
import { classifyTexDiagnostic, hashDiagnosticId } from './hints.js';
import { BoundedDiagnosticCollector, clampLogInput } from './limits.js';
import { unwrapTexLog } from './unwrap.js';

export interface ParseTexLogOptions {
  /** Workspace root directory to strip from absolute paths in logs. */
  rootDir?: string;
  /** Optional map from normalized relative path to immutable `file_id`. */
  fileIdByPath?: Record<string, string>;
  /** Include low-priority Overfull/Underfull box warnings (default: true). */
  includeBoxWarnings?: boolean;
  /** Default path when TeX doesn't report a file context (e.g. 'main.tex'). */
  defaultPath?: string;
  /** TeX `max_print_line` width for unwrapping (default: 79). */
  maxPrintLine?: number;
}

const MAX_SCANNED_LINE_LENGTH = 4096;

const FILE_LINE_ERROR_RE =
  /^((?:\.{1,2}\/|\/|[A-Za-z]:[\\/])?[\w./ -]{1,512}\.(?:tex|ltx|sty|cls|bbl|bib|dtx|inc)):(\d+):\s+(.+)$/;

const LINE_NUMBER_CONTEXT_RE = /^l\.(\d+)\s*(.*)$/;

const WARNING_HEADER_RE =
  /^(LaTeX (?:Font )?Warning|Package ([\w.-]{1,128}) Warning|Class ([\w.-]{1,128}) Warning):\s*(.*)$/;

const PACKAGE_ERROR_RE =
  /^! (?:LaTeX Error|Package ([\w.-]{1,128}) Error|Class ([\w.-]{1,128}) Error):\s*(.*)$/;

const BOX_WARNING_LINE_RE = /\b(?:at lines (\d+)--\d+|(?:detected )?at line (\d+))/;

function buildExcerpt(lines: string[], startIdx: number, endIdx: number): string {
  const from = Math.max(0, startIdx);
  const to = Math.min(lines.length - 1, endIdx);
  return lines.slice(from, to + 1).join('\n').trim();
}

function extractInputLine(text: string): number | null {
  const m =
    text.match(/on input line (\d+)/i) ??
    text.match(/at line (\d+)/i) ??
    text.match(/at lines (\d+)--\d+/i);
  return m ? Number.parseInt(m[1], 10) : null;
}

function isWarningContinuation(line: string, packageName?: string): boolean {
  if (!line) return false;
  if (packageName && line.startsWith(`(${packageName})`)) return true;
  if (/^\s{2,}\S/.test(line)) return true;
  if (/^\((?:Font|hyperref|natbib|biblatex|babel|geometry|amsmath|graphicx)\)\s+/.test(line)) {
    return true;
  }
  return false;
}

/**
 * Parse a TeX / LaTeX `.log` file (supporting `-file-line-error` and standard TeX logs)
 * into structured `CompileDiagnostic[]`.
 */
export function parseTexLog(rawLog: string, options: ParseTexLogOptions = {}): CompileDiagnostic[] {
  const {
    rootDir,
    fileIdByPath = {},
    includeBoxWarnings = true,
    defaultPath = '',
    maxPrintLine = 79,
  } = options;

  const boundedLog = clampLogInput(rawLog);
  const lines = unwrapTexLog(boundedLog, { maxPrintLine }).map((l) =>
    l.length > MAX_SCANNED_LINE_LENGTH ? l.slice(0, MAX_SCANNED_LINE_LENGTH) : l,
  );
  const fileStack = new TexFileStack(rootDir);
  const collector = new BoundedDiagnosticCollector();

  const pushDiag = (diag: Omit<CompileDiagnostic, 'id' | 'file_id' | 'anchor_relpos'>) => {
    if (!collector.canAccept(diag.severity)) {
      if (diag.severity === 'error') {
        // Still record that an error was seen even if the error bucket is full
        collector.add({
          ...diag,
          id: '',
          path: '',
          file_id: null,
          anchor_relpos: null,
        });
      }
      return;
    }
    const normalizedPath = diag.path ? normalizeTexPath(diag.path, rootDir) : defaultPath;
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

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // 1. Check for `-file-line-error` style error: `./sections/method.tex:142: Undefined control sequence.`
    const flMatch = FILE_LINE_ERROR_RE.exec(line);
    if (flMatch) {
      const rawFile = flMatch[1];
      const lineNum = Number.parseInt(flMatch[2], 10);
      let message = flMatch[3].trim();

      // Consume up to 5 context lines including `l.<line>` and macro hint line
      let endIdx = i;
      let extraMacroContext = '';
      for (let k = i + 1; k < Math.min(lines.length, i + 6); k++) {
        const nextLine = lines[k];
        if (!nextLine.trim()) {
          break;
        }
        if (FILE_LINE_ERROR_RE.test(nextLine) || nextLine.startsWith('! ')) {
          break;
        }
        endIdx = k;
        const lMatch = LINE_NUMBER_CONTEXT_RE.exec(nextLine);
        if (lMatch) {
          extraMacroContext = lMatch[2].trim();
          // Include the immediately following token-continuation line if present
          if (k + 1 < lines.length && lines[k + 1].trim() && !lines[k + 1].startsWith('! ')) {
            endIdx = k + 1;
          }
          break;
        }
      }

      if (
        /Undefined control sequence/i.test(message) &&
        extraMacroContext &&
        !message.includes('\\')
      ) {
        const macro = extraMacroContext.match(/(\\[A-Za-z@]+)\s*$/)?.[1];
        if (macro) {
          message = `${message.replace(/\.$/, '')}: ${macro}`;
        }
      }

      const excerpt = buildExcerpt(lines, i, endIdx);
      const { code, hint } = classifyTexDiagnostic(message, excerpt);
      pushDiag({
        severity: 'error',
        source: 'tex',
        path: rawFile,
        line: lineNum,
        column: null,
        code,
        message,
        raw_excerpt: excerpt,
        hint,
      });

      i = endIdx + 1;
      continue;
    }

    // 2. Check for legacy TeX `! Error` blocks
    if (line.startsWith('! ')) {
      // Skip duplicate emergency stop tail noise if we already have an error
      const rawMsg = line.slice(2).trim();
      const pkgErr = PACKAGE_ERROR_RE.exec(line);
      let message = pkgErr ? `${pkgErr[1] ? `${pkgErr[1]}: ` : ''}${pkgErr[3] || rawMsg}`.trim() : rawMsg;

      let foundLine: number | null = extractInputLine(message);
      let endIdx = i;
      let macroLineContext = '';
      let consecutiveBlank = 0;

      for (let k = i + 1; k < Math.min(lines.length, i + 12); k++) {
        const nextLine = lines[k];
        if (!nextLine.trim()) {
          consecutiveBlank += 1;
          if (consecutiveBlank >= 2) break;
          continue;
        }
        consecutiveBlank = 0;
        if (nextLine.startsWith('! ') || FILE_LINE_ERROR_RE.test(nextLine)) {
          break;
        }
        endIdx = k;
        const lMatch = LINE_NUMBER_CONTEXT_RE.exec(nextLine);
        if (lMatch) {
          foundLine = Number.parseInt(lMatch[1], 10);
          macroLineContext = lMatch[2].trim();
          if (k + 1 < lines.length && lines[k + 1].trim() && !lines[k + 1].startsWith('! ')) {
            endIdx = k + 1;
          }
          break;
        }
        if (nextLine.startsWith('See the LaTeX manual') || nextLine.startsWith('Type  H <return>')) {
          continue;
        }
      }

      if (
        /Undefined control sequence/i.test(message) &&
        macroLineContext &&
        !message.includes('\\')
      ) {
        const macro = macroLineContext.match(/(\\[A-Za-z@]+)\s*$/)?.[1];
        if (macro) {
          message = `${message.replace(/\.$/, '')}: ${macro}`;
        }
      }

      // Avoid emitting standalone noisy "==> Fatal error occurred" when actual error was already captured
      if (/^==> Fatal error occurred/i.test(message) && collector.hasError) {
        i = endIdx + 1;
        continue;
      }

      const excerpt = buildExcerpt(lines, i, endIdx);
      const { code, hint } = classifyTexDiagnostic(message, excerpt);
      pushDiag({
        severity: 'error',
        source: 'tex',
        path: fileStack.currentProjectTexFile() || defaultPath,
        line: foundLine,
        column: null,
        code,
        message,
        raw_excerpt: excerpt,
        hint,
      });

      i = endIdx + 1;
      continue;
    }

    // 3. Check for Runaway argument?
    if (line.startsWith('Runaway argument?')) {
      let endIdx = i;
      let foundLine: number | null = null;
      let detail = 'Runaway argument';
      for (let k = i + 1; k < Math.min(lines.length, i + 8); k++) {
        const nextLine = lines[k];
        endIdx = k;
        if (nextLine.startsWith('! ')) {
          detail = `Runaway argument: ${nextLine.slice(2).trim()}`;
        }
        const lMatch = LINE_NUMBER_CONTEXT_RE.exec(nextLine);
        if (lMatch) {
          foundLine = Number.parseInt(lMatch[1], 10);
          break;
        }
      }
      const excerpt = buildExcerpt(lines, i, endIdx);
      const { code, hint } = classifyTexDiagnostic(detail, excerpt);
      pushDiag({
        severity: 'error',
        source: 'tex',
        path: fileStack.currentProjectTexFile() || defaultPath,
        line: foundLine,
        column: null,
        code,
        message: detail,
        raw_excerpt: excerpt,
        hint,
      });
      i = endIdx + 1;
      continue;
    }

    // 4. Check for LaTeX / Package / Class warnings
    const warnMatch = WARNING_HEADER_RE.exec(line);
    if (warnMatch) {
      const pkgName = warnMatch[2] || warnMatch[3];
      const parts = [line.trim()];
      let endIdx = i;

      const pkgPrefix = pkgName ? `(${pkgName})` : '';
      for (let k = i + 1; k < Math.min(lines.length, i + 6); k++) {
        const nextLine = lines[k];
        if (!isWarningContinuation(nextLine, pkgName)) break;
        const cleaned =
          pkgPrefix && nextLine.startsWith(pkgPrefix)
            ? nextLine.slice(pkgPrefix.length).trimStart()
            : nextLine.trim();
        parts.push(cleaned);
        endIdx = k;
      }

      const fullMessage = parts.join(' ').replace(/\s+/g, ' ').trim();
      const lineNum = extractInputLine(fullMessage);
      const excerpt = buildExcerpt(lines, i, endIdx);
      const { code, hint } = classifyTexDiagnostic(fullMessage, excerpt);

      pushDiag({
        severity: 'warning',
        source: 'tex',
        path: fileStack.currentProjectTexFile() || defaultPath,
        line: lineNum,
        column: null,
        code,
        message: fullMessage,
        raw_excerpt: excerpt,
        hint,
      });

      i = endIdx + 1;
      continue;
    }

    // 5. Check for Overfull / Underfull \hbox or \vbox
    if (includeBoxWarnings && /^(?:Overfull|Underfull) \\[hv]box/.test(line)) {
      const boxMatch = BOX_WARNING_LINE_RE.exec(line);
      const lineStr = boxMatch?.[1] ?? boxMatch?.[2];
      const lineNum = lineStr ? Number.parseInt(lineStr, 10) : extractInputLine(line);
      const message = line.trim();
      const endIdx =
        i + 1 < lines.length &&
        lines[i + 1].trim() &&
        !/^(?:Overfull|Underfull|!|LaTeX|\()/.test(lines[i + 1]) &&
        !FILE_LINE_ERROR_RE.test(lines[i + 1])
          ? i + 1
          : i;
      const excerpt = buildExcerpt(lines, i, endIdx);
      const { code, hint } = classifyTexDiagnostic(message, excerpt);

      pushDiag({
        severity: 'info',
        source: 'tex',
        path: fileStack.currentProjectTexFile() || defaultPath,
        line: lineNum,
        column: null,
        code,
        message,
        raw_excerpt: excerpt,
        hint,
      });

      i = endIdx + 1;
      continue;
    }

    // 6. Update file stack for regular lines
    fileStack.processLine(line);
    i += 1;
  }

  return collector.toArray();
}
