/**
 * Unwrap TeX's 79-column hard line wrapping in `.log` files.
 *
 * TeX's default `max_print_line` is 79 characters, causing long file paths,
 * warning messages, and error descriptions to break mid-token across lines.
 */

const NEW_RECORD_PREFIX =
  /^(?:! |l\.\d+|LaTeX (?:Font )?Warning:|LaTeX Error:|Package [\w.-]+ (?:Warning|Error|Info):|Class [\w.-]+ (?:Warning|Error|Info):|(?:Overfull|Underfull) \\[hv]box|Runaway argument\?|Output written on |Transcript written on |No pages of output|Here is how much|pdfTeX warning|xdvipdfmx:|LuaTeX warning|Missing character:|\[?\d+\]?$|\s*$)/;

const FILE_LINE_ERROR_START =
  /^(?:\.{1,2}\/|\/|[A-Za-z]:[\\/]|[\w./-]{1,512}\.(?:tex|sty|cls|bbl|bib|ltx|dtx|inc)):(\d+): /;

export interface UnwrapOptions {
  /** TeX `max_print_line` width (default: 79). */
  maxPrintLine?: number;
}

const MAX_UNWRAPPED_LINE_LENGTH = 16_384;

/**
 * Rejoins 79-column wrapped TeX log lines while preserving genuine line boundaries.
 */
export function unwrapTexLog(rawLog: string, options: UnwrapOptions = {}): string[] {
  const wrapWidth = options.maxPrintLine ?? 79;
  const rawLines = rawLog.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const result: string[] = [];

  let i = 0;
  while (i < rawLines.length) {
    let current = rawLines[i];
    let prevRawLen = current.length;

    while (
      prevRawLen === wrapWidth &&
      current.length < MAX_UNWRAPPED_LINE_LENGTH &&
      i + 1 < rawLines.length
    ) {
      const next = rawLines[i + 1];
      const nextPrefix = next.length > 512 ? next.slice(0, 512) : next;
      if (NEW_RECORD_PREFIX.test(nextPrefix) || FILE_LINE_ERROR_START.test(nextPrefix)) {
        break;
      }
      // Don't join if the current line ended with a clean sentence/parenthesis followed by a new page/file marker
      if (current.endsWith(')') && /^\s*\(\.?\/?/.test(nextPrefix)) {
        break;
      }
      current += next;
      prevRawLen = next.length;
      i += 1;
    }

    result.push(current);
    i += 1;
  }

  return result;
}
