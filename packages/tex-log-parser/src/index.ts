import type { CompileDiagnostic, CompileDiagnosticSeverity } from '@colatex/shared';
import { MAX_COMPILE_DIAGNOSTICS, MAX_LOG_INPUT_CHARS } from './limits.js';
import { type ParseBlgLogOptions, parseBlgLog } from './parseBlgLog.js';
import { type ParseTexLogOptions, parseTexLog } from './parseTexLog.js';

export { MAX_COMPILE_DIAGNOSTICS, MAX_LOG_INPUT_CHARS };
export { unwrapTexLog, type UnwrapOptions } from './unwrap.js';
export { TexFileStack, normalizeTexPath } from './fileStack.js';
export { classifyTexDiagnostic, hashDiagnosticId } from './hints.js';
export { parseTexLog, type ParseTexLogOptions } from './parseTexLog.js';
export { parseBlgLog, type ParseBlgLogOptions } from './parseBlgLog.js';

export interface ParseCompileLogsInput {
  texLog?: string;
  blgLog?: string;
  texOptions?: ParseTexLogOptions;
  blgOptions?: ParseBlgLogOptions;
}

const SEVERITY_ORDER: Record<CompileDiagnosticSeverity, number> = {
  error: 0,
  warning: 1,
  info: 2,
};

/**
 * Parse both `.log` and optional `.blg` logs and return deduplicated diagnostics
 * sorted by severity (`error` -> `warning` -> `info`), then path and line number.
 */
export function parseCompileLogs(input: ParseCompileLogsInput): CompileDiagnostic[] {
  const combined: CompileDiagnostic[] = [];
  const seen = new Set<string>();

  if (input.texLog) {
    for (const d of parseTexLog(input.texLog, input.texOptions)) {
      if (!seen.has(d.id)) {
        seen.add(d.id);
        combined.push(d);
      }
    }
  }

  if (input.blgLog) {
    for (const d of parseBlgLog(input.blgLog, input.blgOptions)) {
      if (!seen.has(d.id)) {
        seen.add(d.id);
        combined.push(d);
      }
    }
  }

  combined.sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const pathDiff = a.path.localeCompare(b.path);
    if (pathDiff !== 0) return pathDiff;
    return (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER);
  });

  return combined.slice(0, MAX_COMPILE_DIAGNOSTICS);
}
