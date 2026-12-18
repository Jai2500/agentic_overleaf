import {
  EditorSelection,
  EditorState,
  Prec,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
} from '@codemirror/state';
import { Decoration, EditorView, WidgetType, type DecorationSet } from '@codemirror/view';
import type { ManagedFileDoc } from '../stores/yjsManager';
import {
  recordTrackedDeletion,
  recordTrackedInsertion,
  recordTrackedReplacement,
  trimTrackedInsertionBackward,
  type BackwardTrimUnit,
  type ResolvedTrackedChange,
  type TrackedChangeAuthor,
} from './trackChanges';

export const setTrackedChangesEffect = StateEffect.define<ResolvedTrackedChange[]>();
export const setActiveTrackedChangeEffect = StateEffect.define<string | null>();

interface TrackedChangesFieldState {
  items: ResolvedTrackedChange[];
  activeId: string | null;
  decorations: DecorationSet;
}

class TrackedInsertWidget extends WidgetType {
  constructor(
    readonly item: ResolvedTrackedChange,
    readonly isActive: boolean,
  ) {
    super();
  }

  override eq(other: TrackedInsertWidget): boolean {
    return (
      other.item.id === this.item.id &&
      other.item.insertedText === this.item.insertedText &&
      other.item.authorColor === this.item.authorColor &&
      other.isActive === this.isActive
    );
  }

  toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = `cm-tc-ins${this.isActive ? ' cm-tc-active' : ''}`;
    span.setAttribute('data-tc-id', this.item.id);
    span.title = `Suggested insertion by ${this.item.authorName} (click to review)`;
    span.textContent = this.item.insertedText;
    return span;
  }

  override ignoreEvent(): boolean {
    return false;
  }
}

function buildTrackedChangeDecorations(
  docLength: number,
  items: ResolvedTrackedChange[],
  activeId: string | null,
): DecorationSet {
  const entries: Array<{ from: number; to: number; side: number; deco: Decoration }> = [];

  for (const item of items) {
    const from = Math.max(0, Math.min(docLength, item.from));
    const to = Math.max(from, Math.min(docLength, item.to));
    const isActive = activeId === item.id;

    if (to > from) {
      entries.push({
        from,
        to,
        side: 0,
        deco: Decoration.mark({
          class: `cm-tc-del${isActive ? ' cm-tc-active' : ''}`,
          attributes: {
            'data-tc-id': item.id,
            title: `Suggested deletion by ${item.authorName} (click to review)`,
          },
        }),
      });
    }

    if (item.insertedText.length > 0) {
      entries.push({
        from: to,
        to,
        side: 1,
        deco: Decoration.widget({
          widget: new TrackedInsertWidget(item, isActive),
          side: 1,
        }),
      });
    }
  }

  entries.sort((a, b) => {
    if (a.from !== b.from) return a.from - b.from;
    if (a.side !== b.side) return a.side - b.side;
    return a.to - b.to;
  });

  const builder = new RangeSetBuilder<Decoration>();
  for (const entry of entries) {
    builder.add(entry.from, entry.to, entry.deco);
  }
  return builder.finish();
}

export const trackedChangesField = StateField.define<TrackedChangesFieldState>({
  create() {
    return {
      items: [],
      activeId: null,
      decorations: Decoration.none,
    };
  },
  update(value, tr) {
    let items = value.items;
    let activeId = value.activeId;
    let dirty = false;

    for (const effect of tr.effects) {
      if (effect.is(setTrackedChangesEffect)) {
        items = effect.value;
        dirty = true;
      } else if (effect.is(setActiveTrackedChangeEffect)) {
        activeId = effect.value;
        dirty = true;
      }
    }

    if (dirty) {
      return {
        items,
        activeId,
        decorations: buildTrackedChangeDecorations(tr.state.doc.length, items, activeId),
      };
    }

    if (tr.docChanged && value.decorations !== Decoration.none) {
      return {
        ...value,
        decorations: value.decorations.map(tr.changes),
      };
    }

    return value;
  },
  provide: (field) => EditorView.decorations.from(field, (v) => v.decorations),
});

export interface SuggestingFilterContext {
  enabled: boolean;
  managed: ManagedFileDoc | null;
  filePath: string;
  author: TrackedChangeAuthor;
  onRecorded?: (changeId: string | null) => void;
}

/**
 * Intercepts local user edits (`input`, `delete`, `move`) when Suggesting Mode is active,
 * routing them into `Y.Map('trackChanges')` instead of mutating `Y.Text('content')`.
 * Also handles `Backspace`, `Option/Ctrl+Backspace`, and `Cmd+Backspace` (including at offset 0)
 * so backward deletion trims the author's own open insertion cleanly before touching canonical text.
 * Blocks `undo`/`redo` from mutating canonical `Y.Text` while Suggesting Mode is active (routing
 * browser `historyUndo`/`historyRedo` `beforeinput` events to `trackChangesUndoManager`), while
 * remote Yjs sync transactions and programmatic accept/reject pass through untouched.
 */
export function createSuggestingTransactionFilter(
  getContext: () => SuggestingFilterContext,
): Extension {
  const backwardDeleteHandler = Prec.high(
    EditorView.domEventHandlers({
      keydown(event, view) {
        if (event.key !== 'Backspace' || event.shiftKey) return false;
        const ctx = getContext();
        if (!ctx.enabled || !ctx.managed) return false;
        if (view.state.selection.ranges.length !== 1 || !view.state.selection.main.empty) {
          return false;
        }

        const unit: BackwardTrimUnit = event.metaKey
          ? 'line'
          : event.altKey || event.ctrlKey
            ? 'word'
            : 'char';
        const cursorPos = view.state.selection.main.head;
        const outcome = trimTrackedInsertionBackward(
          ctx.managed.ydoc,
          ctx.managed.ytext,
          cursorPos,
          ctx.author,
          unit,
        );

        if (outcome.trimmedOwnInsertion) {
          event.preventDefault();
          ctx.onRecorded?.(outcome.record?.id ?? null);
          return true;
        }
        return false;
      },
      beforeinput(event, view) {
        if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') {
          return false;
        }
        const ctx = getContext();
        if (!ctx.enabled || !ctx.managed) return false;
        event.preventDefault();
        if (view.state.readOnly) return true;
        if (event.inputType === 'historyUndo') {
          ctx.managed.trackChangesUndoManager.undo();
        } else {
          ctx.managed.trackChangesUndoManager.redo();
        }
        return true;
      },
    }),
  );

  const txFilter = EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged) return tr;
    const ctx = getContext();
    if (!ctx.enabled || !ctx.managed) return tr;

    // Never allow undo/redo to mutate canonical ytext while Suggesting Mode is active
    if (tr.isUserEvent('undo') || tr.isUserEvent('redo')) {
      return [];
    }
    const isLocalUserEdit =
      tr.isUserEvent('input') || tr.isUserEvent('delete') || tr.isUserEvent('move');
    if (!isLocalUserEdit) {
      return tr;
    }

    const { ydoc, ytext, fileId } = ctx.managed;
    const fileMeta = { fileId, filePath: ctx.filePath };

    const ops: Array<{ fromA: number; toA: number; inserted: string }> = [];
    tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
      ops.push({ fromA, toA, inserted: inserted.toString() });
    });

    if (ops.length === 0) return tr;

    let nextCursorPos: number | null = null;
    let lastRecordedId: string | null = null;

    for (const op of ops) {
      if (op.fromA === op.toA && op.inserted.length > 0) {
        const rec = recordTrackedInsertion(
          ydoc,
          ytext,
          op.fromA,
          op.inserted,
          ctx.author,
          fileMeta,
        );
        if (rec) lastRecordedId = rec.id;
        nextCursorPos = op.fromA;
      } else if (op.toA > op.fromA && op.inserted.length === 0) {
        const outcome = recordTrackedDeletion(
          ydoc,
          ytext,
          op.fromA,
          op.toA,
          ctx.author,
          fileMeta,
        );
        if (outcome.record) lastRecordedId = outcome.record.id;
        // When trimming user's own open insertion, keep cursor at `toA`; when marking canonical
        // text deleted via Backspace/Delete, move cursor cleanly across the deleted range
        nextCursorPos = outcome.trimmedOwnInsertion
          ? op.toA
          : tr.isUserEvent('delete.forward')
            ? op.toA
            : op.fromA;
      } else if (op.toA > op.fromA && op.inserted.length > 0) {
        const rec = recordTrackedReplacement(
          ydoc,
          ytext,
          op.fromA,
          op.toA,
          op.inserted,
          ctx.author,
          fileMeta,
        );
        if (rec) lastRecordedId = rec.id;
        nextCursorPos = op.toA;
      }
    }

    ctx.onRecorded?.(lastRecordedId);

    if (nextCursorPos !== null) {
      const clamped = Math.max(0, Math.min(tr.startState.doc.length, nextCursorPos));
      return {
        selection: EditorSelection.cursor(clamped),
      };
    }

    return [];
  });

  return [backwardDeleteHandler, txFilter];
}
