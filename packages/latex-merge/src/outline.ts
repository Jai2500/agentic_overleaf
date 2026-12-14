/**
 * Fast LaTeX section hierarchy extractor for Editor Outline & MCP `list_sections`.
 */

export type SectionCommand =
  | 'part'
  | 'chapter'
  | 'section'
  | 'subsection'
  | 'subsubsection'
  | 'paragraph';

export const SECTION_LEVEL: Record<SectionCommand, number> = {
  part: 0,
  chapter: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4,
  paragraph: 5,
};

export interface LatexSection {
  section_id: string;
  command: SectionCommand;
  level: number;
  starred: boolean;
  title: string;
  label?: string;
  path?: string;
  start_line: number;
  end_line: number;
  word_count: number;
}

export interface LatexOutlineNode extends LatexSection {
  children: LatexOutlineNode[];
}

const SECTION_CMD_RE = /\\(part|chapter|section|subsection|subsubsection|paragraph)(\*)?(?=\s*[\[{])/g;

function stripCommentsForOutline(tex: string): string {
  const withoutVerb = tex.replace(
    /\\begin\{(verbatim\*?|lstlisting|minted|comment|Verbatim)\}[\s\S]*?\\end\{\1\}/g,
    (match) => match.replace(/[^\n]/g, ' '),
  );
  return withoutVerb
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      for (let i = 0; i < line.length; i++) {
        if (line[i] === '%') {
          let bs = 0;
          for (let k = i - 1; k >= 0 && line[k] === '\\'; k--) bs += 1;
          if (bs % 2 === 0) return line.slice(0, i);
        }
      }
      return line;
    })
    .join('\n');
}

function readBalancedGroup(
  text: string,
  startIdx: number,
  openCh: '{' | '[',
  closeCh: '}' | ']',
): { content: string; endIdx: number } | null {
  if (text[startIdx] !== openCh) return null;
  let depth = 0;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) {
        return { content: text.slice(startIdx + 1, i), endIdx: i + 1 };
      }
    }
  }
  return null;
}

function slugify(text: string): string {
  return text
    .replace(/\\[A-Za-z@]+\*?\{([^}]*)\}/g, '$1')
    .replace(/\\[A-Za-z@]+/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function countProseWords(texSlice: string): number {
  const stripped = texSlice
    .replace(/\\(?:label|ref|eqref|cite\w*|begin|end|usepackage|input|include)\*?\{[^}]*\}/g, ' ')
    .replace(/\\[A-Za-z@]+\*?/g, ' ')
    .replace(/[{}$\\~^_&#]/g, ' ');
  const matches = stripped.match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)*/g);
  return matches ? matches.length : 0;
}

/**
 * Parse LaTeX sectioning commands (`\part` through `\paragraph`) with 1-indexed
 * line ranges, optional `\label{...}`, and approximate word counts.
 */
export function parseLatexOutline(tex: string, filePath?: string): LatexSection[] {
  const cleaned = stripCommentsForOutline(tex);
  const lines = cleaned.split('\n');
  const totalLines = lines.length;

  // Build line start offsets for O(log n) offset -> line lookup
  const lineOffsets: number[] = [0];
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned.charCodeAt(i) === 10) {
      lineOffsets.push(i + 1);
    }
  }

  const offsetToLine = (offset: number): number => {
    let lo = 0;
    let hi = lineOffsets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      if (lineOffsets[mid] <= offset) lo = mid + 1;
      else hi = mid - 1;
    }
    return Math.max(1, hi + 1);
  };

  const rawSections: Array<{
    command: SectionCommand;
    level: number;
    starred: boolean;
    title: string;
    label?: string;
    start_line: number;
  }> = [];

  SECTION_CMD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SECTION_CMD_RE.exec(cleaned)) !== null) {
    const command = m[1] as SectionCommand;
    const starred = m[2] === '*';
    let cursor = m.index + m[0].length;

    while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor += 1;

    // Optional short title `[...]`
    if (cleaned[cursor] === '[') {
      const opt = readBalancedGroup(cleaned, cursor, '[', ']');
      if (!opt) continue;
      cursor = opt.endIdx;
      while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) cursor += 1;
    }

    // Required `{title}`
    const titleGroup = readBalancedGroup(cleaned, cursor, '{', '}');
    if (!titleGroup) continue;

    const startLine = offsetToLine(m.index);
    const title = titleGroup.content.replace(/\s+/g, ' ').trim();

    // Look for `\label{...}` inside the title or within 3 lines after the heading
    const afterEndLine = Math.min(totalLines, offsetToLine(titleGroup.endIdx) + 3);
    const nearbyEndOffset =
      afterEndLine < lineOffsets.length ? lineOffsets[afterEndLine] : cleaned.length;
    const nearbySlice = cleaned.slice(m.index, nearbyEndOffset);
    // Stop searching if another section command starts before the label
    const nextCmdAfter = nearbySlice.slice(titleGroup.endIdx - m.index).search(
      /\\(?:part|chapter|section|subsection|subsubsection|paragraph)\*?[\s\[{]/,
    );
    const labelSearchWindow =
      nextCmdAfter === -1
        ? nearbySlice
        : nearbySlice.slice(0, titleGroup.endIdx - m.index + nextCmdAfter);
    const labelMatch = labelSearchWindow.match(/\\label\{([^}]+)\}/);

    rawSections.push({
      command,
      level: SECTION_LEVEL[command],
      starred,
      title,
      label: labelMatch?.[1]?.trim(),
      start_line: startLine,
    });
  }

  // Compute end_line, word_count, and unique section_id
  const usedIds = new Set<string>();
  const sections: LatexSection[] = rawSections.map((sec, idx) => {
    let endLine = totalLines;
    for (let j = idx + 1; j < rawSections.length; j++) {
      if (rawSections[j].level <= sec.level) {
        endLine = Math.max(sec.start_line, rawSections[j].start_line - 1);
        break;
      }
    }

    const baseId = sec.label ?? (slugify(sec.title) || `sec-${sec.start_line}`);
    let sectionId = baseId;
    let suffix = 2;
    while (usedIds.has(sectionId)) {
      sectionId = `${baseId}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(sectionId);

    const slice = lines.slice(sec.start_line - 1, endLine).join('\n');
    const result: LatexSection = {
      section_id: sectionId,
      command: sec.command,
      level: sec.level,
      starred: sec.starred,
      title: sec.title,
      start_line: sec.start_line,
      end_line: endLine,
      word_count: countProseWords(slice),
    };
    if (sec.label) result.label = sec.label;
    if (filePath) result.path = filePath;
    return result;
  });

  return sections;
}

/**
 * Convert flat `LatexSection[]` into a nested outline tree.
 */
export function buildOutlineTree(sections: readonly LatexSection[]): LatexOutlineNode[] {
  const roots: LatexOutlineNode[] = [];
  const stack: LatexOutlineNode[] = [];

  for (const sec of sections) {
    const node: LatexOutlineNode = { ...sec, children: [] };
    while (stack.length > 0 && stack[stack.length - 1].level >= node.level) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1].children.push(node);
    }
    stack.push(node);
  }

  return roots;
}
