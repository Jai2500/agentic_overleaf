import {
  Compartment,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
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

// ---- Proposal Gutter Pills (`◆ 2P` / `⚡Clash`) ----

export interface ProposalLineMarkerData {
  line: number;
  count: number;
  hasClash: boolean;
  proposalIds: string[];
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
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = this.data.hasClash
      ? 'cm-proposal-pill cm-proposal-pill-clash'
      : 'cm-proposal-pill cm-proposal-pill-calm';
    btn.textContent = this.data.hasClash
      ? '⚡Clash'
      : this.quiet
        ? `◆ ${this.data.count}P`
        : `${this.data.count}P`;
    btn.title = this.data.hasClash
      ? `Merge clash across ${this.data.count} proposal(s) — click to resolve`
      : `${this.data.count} open proposal(s) touching line ${this.data.line}`;
    btn.setAttribute(
      'aria-label',
      `${this.data.count} open proposals on line ${this.data.line}${this.data.hasClash ? ' with clash' : ''}`,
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
      other instanceof ProposalPillMarker &&
      other.data.line === this.data.line &&
      other.data.count === this.data.count &&
      other.data.hasClash === this.data.hasClash &&
      other.quiet === this.quiet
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
        const builder = new RangeSetBuilder<Decoration>();
        const doc = tr.state.doc;
        const sorted = [...effect.value].sort((a, b) => a.startLine - b.startLine);

        for (const hunk of sorted) {
          const safeStart = Math.max(1, Math.min(hunk.startLine, doc.lines));
          const safeEnd = Math.max(safeStart, Math.min(hunk.endLine, doc.lines));
          const from = doc.line(safeStart).from;
          const to = doc.line(safeEnd).to;

          if (to > from && hunk.baseText.trim().length > 0) {
            builder.add(from, to, Decoration.mark({ class: 'cm-proposal-del' }));
          }
          if (hunk.proposedText.trim().length > 0) {
            builder.add(
              to,
              to,
              Decoration.widget({
                widget: new ProposalInsertWidget(hunk.proposedText.replace(/\n/g, ' ↵ ')),
                side: 1,
              }),
            );
          }
        }
        next = builder.finish();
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
    hasClash: info.hasClash || info.proposalIds.size >= 2 && info.hasClash,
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
