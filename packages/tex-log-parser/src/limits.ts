import type { CompileDiagnostic } from '@colatex/shared';

/** Maximum raw `.log` / `.blg` input length scanned by the parser (2 MB). */
export const MAX_LOG_INPUT_CHARS = 2 * 1024 * 1024;
const HEAD_SLICE_CHARS = 512 * 1024;
const TAIL_SLICE_CHARS = 1_536 * 1024;
const TRUNCATION_MARKER = '\n... [truncated] ...\n';

/** Maximum number of structured diagnostics returned by the parser. */
export const MAX_COMPILE_DIAGNOSTICS = 500;

/** Field length limits matching `CompileDiagnosticSchema` in `@colatex/shared`. */
const MAX_DIAG_ID_LEN = 128;
const MAX_DIAG_PATH_LEN = 1024;
const MAX_DIAG_CODE_LEN = 128;
const MAX_DIAG_MESSAGE_LEN = 4000;
const MAX_DIAG_RAW_EXCERPT_LEN = 8000;
const MAX_DIAG_HINT_LEN = 2000;
const MAX_DIAG_ANCHOR_LEN = 4096;

/**
 * Clamp oversized logs by preserving both the preamble head (512 KB for file-stack context)
 * and the tail (1.5 MB so fatal errors at the end of verbose warning-heavy logs are never dropped).
 */
export function clampLogInput(raw: string): string {
  if (raw.length <= MAX_LOG_INPUT_CHARS) return raw;
  const head = raw.slice(0, HEAD_SLICE_CHARS);
  const tail = raw.slice(raw.length - TAIL_SLICE_CHARS);
  return `${head}${TRUNCATION_MARKER}${tail}`;
}

function clampString(value: string, maxLen: number): string {
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function clampDiagnosticFields(diag: CompileDiagnostic): CompileDiagnostic {
  const clamped: CompileDiagnostic = {
    ...diag,
    id: clampString(diag.id, MAX_DIAG_ID_LEN),
    file_id: diag.file_id !== null ? clampString(diag.file_id, MAX_DIAG_ID_LEN) : null,
    path: clampString(diag.path, MAX_DIAG_PATH_LEN),
    anchor_relpos:
      diag.anchor_relpos !== null ? clampString(diag.anchor_relpos, MAX_DIAG_ANCHOR_LEN) : null,
    message: clampString(diag.message, MAX_DIAG_MESSAGE_LEN),
    raw_excerpt: clampString(diag.raw_excerpt, MAX_DIAG_RAW_EXCERPT_LEN),
  };
  if (diag.code !== undefined) {
    clamped.code = clampString(diag.code, MAX_DIAG_CODE_LEN);
  }
  if (diag.hint !== undefined) {
    clamped.hint = clampString(diag.hint, MAX_DIAG_HINT_LEN);
  }
  return clamped;
}

interface SequencedDiagnostic {
  seq: number;
  diag: CompileDiagnostic;
}

/**
 * Bounded diagnostic accumulator prioritizing `error > warning > info` when total
 * count exceeds `maxCount`, while preserving original document order when within cap.
 */
export class BoundedDiagnosticCollector {
  private readonly errors: SequencedDiagnostic[] = [];
  private readonly warnings: SequencedDiagnostic[] = [];
  private readonly infos: SequencedDiagnostic[] = [];
  private readonly seenIds = new Set<string>();
  private seq = 0;
  private _hasError = false;

  constructor(private readonly maxCount = MAX_COMPILE_DIAGNOSTICS) {}

  get hasError(): boolean {
    return this._hasError;
  }

  canAccept(severity: CompileDiagnostic['severity']): boolean {
    if (severity === 'error') {
      return this.errors.length < this.maxCount;
    }
    if (severity === 'warning') {
      return this.errors.length < this.maxCount && this.warnings.length < this.maxCount;
    }
    return this.errors.length + this.warnings.length + this.infos.length < this.maxCount;
  }

  add(diag: CompileDiagnostic): void {
    if (diag.severity === 'error') {
      this._hasError = true;
    }
    if (!this.canAccept(diag.severity)) return;
    const safeId = clampString(diag.id, MAX_DIAG_ID_LEN);
    if (this.seenIds.has(safeId)) return;
    this.seenIds.add(safeId);

    const safeDiag = clampDiagnosticFields(diag);
    const entry: SequencedDiagnostic = { seq: this.seq++, diag: safeDiag };
    if (safeDiag.severity === 'error') {
      this.errors.push(entry);
    } else if (safeDiag.severity === 'warning') {
      this.warnings.push(entry);
    } else {
      this.infos.push(entry);
    }
  }

  toArray(): CompileDiagnostic[] {
    const total = this.errors.length + this.warnings.length + this.infos.length;
    if (total <= this.maxCount) {
      return [...this.errors, ...this.warnings, ...this.infos]
        .sort((a, b) => a.seq - b.seq)
        .map((e) => e.diag);
    }
    return [...this.errors, ...this.warnings, ...this.infos]
      .slice(0, this.maxCount)
      .map((e) => e.diag);
  }
}
