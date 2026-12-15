import {
  Compartment,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
  type Range,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  GutterMarker,
  WidgetType,
  gutter,
  type DecorationSet,
} from '@codemirror/view';
import { linter, type Diagnostic as CmDiagnostic } from '@codemirror/lint';
import type * as Y from 'yjs';
import type {
  CalmnessMode,
  CommentThread,
  CompileDiagnostic,
  Proposal,
} from '@colatex/shared';
import { getCalmnessCapabilities } from '../stores/calmness';
import { resolveAnchorOffsets } from '../stores/yjsManager';

// ---- Compact Proposal & Conflict Gutter (`⚡` / dot / count) ----

export interface ProposalLineMarkerData {
  line: number;
  count: number;
  hasClash: boolean;
  proposalIds: string[];
}

export interface ProposalGutterMarkerSpec {
  variant: 'clash' | 'dot' | 'count';
  text: string;
  title: string;
  ariaLabel: string;
}

export function formatProposalGutterMarker(
  data: ProposalLineMarkerData,
): ProposalGutterMarkerSpec {
  if (data.hasClash) {
    return {
      variant: 'clash',
      text: '⚡',
      title: `Merge conflict on line ${data.line} — click to resolve`,
      ariaLabel: `Merge conflict on line ${data.line} across ${data.count} proposal${data.count === 1 ? '' : 's'}`,
    };
  }
  if (data.count <= 1) {
    return {
      variant: 'dot',
      text: '',
      title: `1 open proposal touching line ${data.line} — click to preview`,
      ariaLabel: `1 open proposal touching line ${data.line}`,
    };
  }
  return {
    variant: 'count',
    text: String(data.count),
    title: `${data.count} open proposals touching line ${data.line} — click to preview`,
    ariaLabel: `${data.count} open proposals touching line ${data.line}`,
  };
}

export const setProposalMarkersEffect = StateEffect.define<ProposalLineMarkerData[]>();

class ProposalPillMarker extends GutterMarker {
  constructor(
    readonly data: ProposalLineMarkerData,
    readonly quiet: boolean,
    readonly onClick: (data: ProposalLineMarkerData) => void,
  ) {
    super();
  }

  override toDOM(): HTMLElement {
    const spec = formatProposalGutterMarker(this.data);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.title = spec.title;
    btn.setAttribute('aria-label', spec.ariaLabel);

    if (spec.variant === 'clash') {
      btn.className = 'cm-proposal-marker cm-proposal-marker-clash';
      btn.textContent = spec.text;
    } else if (spec.variant === 'dot') {
      btn.className = 'cm-proposal-marker cm-proposal-marker-dot';
      const dot = document.createElement('span');
      dot.className = 'cm-proposal-dot-inner';
      btn.appendChild(dot);
    } else {
      btn.className = 'cm-proposal-marker cm-proposal-marker-count';
      btn.textContent = spec.text;
    }

    btn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onClick(this.data);
    };
    return btn;
  }

  override eq(other: GutterMarker): boolean {
    return (
      other instanceof ProposalPillMarker &&
      other.data.line === this.data.line &&
      other.data.count === this.data.count &&
      other.data.hasClash === this.data.hasClash &&
      other.quiet === this.quiet &&
      other.data.proposalIds.length === this.data.proposalIds.length &&
      other.data.proposalIds.every((id, idx) => id === this.data.proposalIds[idx])
    );
  }
}

export const proposalMarkersField = StateField.define<ProposalLineMarkerData[]>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setProposalMarkersEffect)) {
        return effect.value;
      }
    }
    return value;
  },
});

export function createProposalGutter(
  quiet: boolean,
  onClick: (data: ProposalLineMarkerData) => void,
): Extension {
  return gutter({
    class: 'cm-proposal-gutter',
    lineMarker(view, line) {
      const markers = view.state.field(proposalMarkersField, false);
      if (!markers || markers.length === 0) return null;
      const lineNo = view.state.doc.lineAt(line.from).number;
      const found = markers.find((m) => m.line === lineNo);
      return found ? new ProposalPillMarker(found, quiet, onClick) : null;
    },
    initialSpacer: () =>
      new ProposalPillMarker({ line: 1, count: 1, hasClash: false, proposalIds: [] }, quiet, onClick),
  });
}

// ---- Compiler Error Gutter (`!` on lines with LaTeX errors) ----

export interface CompileErrorLineMarkerData {
  line: number;
  messages: string[];
  count: number;
}

export const setCompileErrorMarkersEffect = StateEffect.define<CompileErrorLineMarkerData[]>();

export const compileErrorMarkersField = StateField.define<CompileErrorLineMarkerData[]>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setCompileErrorMarkersEffect)) {
        return effect.value;
      }
    }
    return value;
  },
});

class CompileErrorGutterMarker extends GutterMarker {
  constructor(
    readonly data: CompileErrorLineMarkerData,
    readonly onClick: (data: CompileErrorLineMarkerData) => void,
  ) {
    super();
  }

  override toDOM(): HTMLElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cm-error-marker';
    btn.textContent = '!';
    btn.title = this.data.messages.join('\n');
    btn.setAttribute(
      'aria-label',
      `${this.data.count} compiler error${this.data.count === 1 ? '' : 's'} on line ${this.data.line}`,
    );
    btn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onClick(this.data);
    };
    return btn;
  }

  override eq(other: GutterMarker): boolean {
    return (
      other instanceof CompileErrorGutterMarker &&
      other.data.line === this.data.line &&
      other.data.count === this.data.count &&
      other.data.messages.join('\n') === this.data.messages.join('\n')
    );
  }
}

export function createCompileErrorGutter(
  onClick: (data: CompileErrorLineMarkerData) => void,
): Extension {
  return gutter({
    class: 'cm-error-gutter',
    lineMarker(view, line) {
      const markers = view.state.field(compileErrorMarkersField, false);
      if (!markers || markers.length === 0) return null;
      const lineNo = view.state.doc.lineAt(line.from).number;
      const found = markers.find((m) => m.line === lineNo);
      return found ? new CompileErrorGutterMarker(found, onClick) : null;
    },
    initialSpacer: () =>
      new CompileErrorGutterMarker({ line: 1, messages: ['Error'], count: 1 }, onClick),
  });
}

export function computeCompileErrorLineMarkers(
  diagnostics: readonly CompileDiagnostic[],
  maxLines?: number,
): CompileErrorLineMarkerData[] {
  const byLine = new Map<number, { messages: string[]; seen: Set<string>; count: number }>();

  for (const diag of diagnostics) {
    if (diag.severity !== 'error') continue;
    const rawLine =
      typeof diag.line === 'number' && Number.isFinite(diag.line) && diag.line >= 1
        ? Math.floor(diag.line)
        : 1;
    const line =
      typeof maxLines === 'number' && Number.isFinite(maxLines) && maxLines >= 1
        ? Math.max(1, Math.min(rawLine, Math.floor(maxLines)))
        : rawLine;
    const formatted = diag.hint ? `${diag.message} — ${diag.hint}` : diag.message;
    const entry = byLine.get(line) ?? { messages: [], seen: new Set<string>(), count: 0 };
    entry.count += 1;
    if (formatted && !entry.seen.has(formatted)) {
      entry.seen.add(formatted);
      entry.messages.push(formatted);
    }
    byLine.set(line, entry);
  }

  return Array.from(byLine.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([line, entry]) => ({
      line,
      messages: entry.messages,
      count: entry.count,
    }));
}

// ---- Non-Destructive Proposal Inline Diff Overlay ----

export interface ProposalOverlayHunk {
  startLine: number;
  endLine: number;
  baseText: string;
  proposedText: string;
}

export const setProposalOverlayEffect = StateEffect.define<ProposalOverlayHunk[]>();

class ProposalInsertWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }

  override toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-proposal-ins';
    span.textContent = `+ ${this.text}`;
    return span;
  }

  override eq(other: WidgetType): boolean {
    return other instanceof ProposalInsertWidget && other.text === this.text;
  }
}

export const proposalOverlayField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, tr) {
    let next = decorations.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setProposalOverlayEffect)) {
        const ranges: Range<Decoration>[] = [];
        const doc = tr.state.doc;

        for (const hunk of effect.value) {
          const safeStart = Math.max(1, Math.min(hunk.startLine, doc.lines));
          const safeEnd = Math.max(safeStart, Math.min(hunk.endLine, doc.lines));
          const from = doc.line(safeStart).from;
          const to = doc.line(safeEnd).to;

          if (to > from && hunk.baseText.trim().length > 0) {
            ranges.push(Decoration.mark({ class: 'cm-proposal-del' }).range(from, to));
          }
          if (hunk.proposedText.trim().length > 0) {
            ranges.push(
              Decoration.widget({
                widget: new ProposalInsertWidget(hunk.proposedText.replace(/\n/g, ' ↵ ')),
                side: 1,
              }).range(to),
            );
          }
        }
        next = Decoration.set(ranges, true);
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

// ---- Anchored Inline Comment Highlights ----

export interface CommentHighlightRange {
  threadId: string;
  from: number;
  to: number;
  active: boolean;
}

export const setCommentHighlightsEffect = StateEffect.define<CommentHighlightRange[]>();

export const commentHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, tr) {
    let next = decorations.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setCommentHighlightsEffect)) {
        const builder = new RangeSetBuilder<Decoration>();
        const docLen = tr.state.doc.length;
        const valid = effect.value
          .map((r) => ({
            ...r,
            from: Math.max(0, Math.min(r.from, docLen)),
            to: Math.max(0, Math.min(r.to, docLen)),
          }))
          .filter((r) => r.to > r.from)
          .sort((a, b) => a.from - b.from || a.to - b.to);

        for (const range of valid) {
          builder.add(
            range.from,
            range.to,
            Decoration.mark({
              class: range.active ? 'cm-comment-mark cm-comment-mark-active' : 'cm-comment-mark',
              attributes: { 'data-comment-thread': range.threadId },
            }),
          );
        }
        next = builder.finish();
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

// ---- SyncTeX Inverse Jump Flash ----

export const flashSyncTeXLineEffect = StateEffect.define<number | null>();

export const synctexFlashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decorations, tr) {
    let next = decorations.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(flashSyncTeXLineEffect)) {
        if (effect.value === null) {
          next = Decoration.none;
        } else {
          const lineNum = Math.max(1, Math.min(effect.value, tr.state.doc.lines));
          const line = tr.state.doc.line(lineNum);
          const builder = new RangeSetBuilder<Decoration>();
          builder.add(line.from, line.from, Decoration.line({ class: 'cm-synctex-flash' }));
          next = builder.finish();
        }
      }
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

// ---- Compile Diagnostics Linter ----

export function createCompileDiagnosticsLinter(
  getDiagnosticsForActiveFile: () => CompileDiagnostic[],
): Extension {
  return linter(
    (view) => {
      const items = getDiagnosticsForActiveFile();
      const doc = view.state.doc;
      const result: CmDiagnostic[] = [];

      for (const diag of items) {
        const lineNum = Math.max(1, Math.min(diag.line ?? 1, doc.lines));
        const line = doc.line(lineNum);
        result.push({
          from: line.from,
          to: Math.max(line.from, line.to),
          severity: diag.severity === 'error' ? 'error' : diag.severity === 'warning' ? 'warning' : 'info',
          source: diag.source,
          message: diag.hint ? `${diag.message} — ${diag.hint}` : diag.message,
        });
      }
      return result;
    },
    { delay: 400 },
  );
}

// ---- Active Typing Shield Listener (15s Hard Rule) ----

export function createActiveTypingShieldExtension(onLocalKeystroke: () => void): Extension {
  return EditorView.updateListener.of((update) => {
    if (!update.docChanged) return;
    const isLocalUserEdit = update.transactions.some(
      (tr) =>
        tr.isUserEvent('input') ||
        tr.isUserEvent('delete') ||
        tr.isUserEvent('undo') ||
        tr.isUserEvent('redo'),
    );
    if (isLocalUserEdit) {
      onLocalKeystroke();
    }
  });
}

// ---- Calmness Mode Compartment ----

export const calmnessCompartment = new Compartment();

export function buildCalmnessExtensions(
  mode: CalmnessMode,
  onGutterClick: (data: ProposalLineMarkerData) => void,
): Extension {
  const caps = getCalmnessCapabilities(mode);
  const exts: Extension[] = [];

  if (caps.showProposalGutter) {
    exts.push(createProposalGutter(caps.quietGutterStyle, onGutterClick));
    exts.push(proposalOverlayField);
  }
  if (caps.showCommentMarks) {
    exts.push(commentHighlightField);
  }

  return exts;
}

// ---- Data Computation Helpers ----

export function computeProposalLineMarkers(
  proposals: readonly Proposal[],
  fileId: string,
  filePath: string,
): ProposalLineMarkerData[] {
  const byLine = new Map<number, { proposalIds: Set<string>; hasClash: boolean }>();

  for (const proposal of proposals) {
    if (proposal.status !== 'open' && proposal.status !== 'draft') continue;
    const hunks = proposal.hunks ?? [];
    const matchedHunks = hunks.filter(
      (h) => h.file_id === fileId || h.file_path === filePath,
    );

    if (matchedHunks.length > 0) {
      for (const hunk of matchedHunks) {
        const line = hunk.start_line ?? 1;
        const entry = byLine.get(line) ?? { proposalIds: new Set<string>(), hasClash: false };
        entry.proposalIds.add(proposal.id);
        if (hunk.status === 'conflicted' || proposal.mergeability === 'conflicted') {
          entry.hasClash = true;
        }
        byLine.set(line, entry);
      }
    } else if (proposal.files_touched.includes(filePath)) {
      const entry = byLine.get(1) ?? { proposalIds: new Set<string>(), hasClash: false };
      entry.proposalIds.add(proposal.id);
      if (proposal.mergeability === 'conflicted') {
        entry.hasClash = true;
      }
      byLine.set(1, entry);
    }
  }

  return Array.from(byLine.entries()).map(([line, info]) => ({
    line,
    count: info.proposalIds.size,
    hasClash: info.hasClash,
    proposalIds: Array.from(info.proposalIds),
  }));
}

export function computeCommentHighlightRanges(
  threads: readonly CommentThread[],
  fileId: string,
  filePath: string,
  ydoc: Y.Doc | null,
  docText: string,
  activeThreadId: string | null,
): CommentHighlightRange[] {
  const ranges: CommentHighlightRange[] = [];
  for (const thread of threads) {
    if (thread.status === 'resolved') continue;
    if (thread.file_id !== fileId && thread.file_path !== filePath) continue;
    const resolved = resolveAnchorOffsets(
      ydoc,
      docText,
      thread.anchor_start_relpos,
      thread.anchor_end_relpos,
      thread.quote_selector,
    );
    if (resolved) {
      ranges.push({
        threadId: thread.thread_id,
        from: resolved.from,
        to: resolved.to,
        active: thread.thread_id === activeThreadId,
      });
    }
  }
  return ranges;
}
