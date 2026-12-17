import { describe, expect, it, vi } from 'vitest';
import { EditorState } from '@codemirror/state';
import type { CompletionContext } from '@codemirror/autocomplete';
import type { QueryClient } from '@tanstack/react-query';
import type { ProjectEvent } from '@colatex/shared';
import {
  KatexMathWidget,
  MarkdownTableWidget,
  hasBlockStructuralMarker,
  markdownBlocksStateField,
  resolveDynamicBlockClickAnchor,
} from '../src/editor/markdownLivePreview';
import {
  computeFastTextVersion,
  createLatexCompletionSource,
} from '../src/editor/latexLanguage';
import { createCoalescedInvalidator, handleProjectEvent } from '../src/api/sse';
import { queryKeys } from '../src/api/queries';
import { useOutlineTextStore } from '../src/stores/outlineTextStore';
import {
  clearSavedDefaultAgentsMd,
  readSavedDefaultAgentsMd,
  writeSavedDefaultAgentsMd,
} from '../src/utils/agentsMdStorage';
import { isTerminalToggleShortcut } from '../src/utils/shortcuts';

function makeMockStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
}

function makeCompletionContext(docText: string, pos = docText.length): CompletionContext {
  const state = EditorState.create({ doc: docText });
  return {
    state,
    pos,
    explicit: true,
    matchBefore: (re: RegExp) => {
      const line = state.doc.lineAt(pos);
      const before = line.text.slice(0, pos - line.from);
      const m = new RegExp(`(?:${re.source})$`).exec(before);
      if (!m) return null;
      return { from: pos - m[0].length, to: pos, text: m[0] };
    },
  } as unknown as CompletionContext;
}

describe('Performance Wave 1 & Round 2 Polish', () => {
  it('reuses Markdown block widgets on upstream prose edits and resolves shifted click positions dynamically (F2)', () => {
    const initialDoc = [
      'Intro prose line',
      '',
      '| Model | Acc |',
      '| --- | --- |',
      '| Ours | 94.2 |',
      '| Base | 91.0 |',
      '',
      '$$',
      'x^2 + y^2 = z^2',
      '$$',
      '',
      'Trailing prose line',
    ].join('\n');

    let state = EditorState.create({
      doc: initialDoc,
      extensions: [markdownBlocksStateField],
    });
    const before = state.field(markdownBlocksStateField);
    expect(before.tables).toHaveLength(1);
    expect(before.mathBlocks).toHaveLength(1);

    // Collect widget instances from decorations before upstream edit
    const collectWidgets = (st: EditorState) => {
      const widgets: unknown[] = [];
      const decos = st.field(markdownBlocksStateField).decorations;
      const iter = decos.iter();
      while (iter.value) {
        widgets.push(iter.value.spec.widget);
        iter.next();
      }
      return widgets;
    };
    const beforeWidgets = collectWidgets(state);
    expect(beforeWidgets.length).toBeGreaterThanOrEqual(1);

    // 1. Plain-prose edit BELOW all blocks -> preserves exact array & block references
    const trailingEnd = state.doc.length;
    state = state.update({
      changes: { from: trailingEnd, to: trailingEnd, insert: ' with extra words' },
    }).state;
    const afterBelow = state.field(markdownBlocksStateField);
    expect(afterBelow.tables).toBe(before.tables);
    expect(afterBelow.mathBlocks).toBe(before.mathBlocks);

    // 2. Plain-prose edit ABOVE blocks (same line count) -> shifts offsets AND reuses exact widget instances!
    const insertDelta = 'HELLO ';
    state = state.update({
      changes: { from: 0, to: 0, insert: insertDelta },
    }).state;
    const afterAbove = state.field(markdownBlocksStateField);
    const afterAboveWidgets = collectWidgets(state);
    expect(afterAboveWidgets).toHaveLength(beforeWidgets.length);
    for (let i = 0; i < beforeWidgets.length; i += 1) {
      expect(afterAboveWidgets[i]).toBe(beforeWidgets[i]);
    }
    expect(afterAbove.tables[0].from).toBe(before.tables[0].from + insertDelta.length);
    expect(afterAbove.tables[0].headerLineFrom).toBe(
      before.tables[0].headerLineFrom + insertDelta.length,
    );
    expect(afterAbove.tables[0].rows[1].lineFrom).toBe(
      before.tables[0].rows[1].lineFrom + insertDelta.length,
    );
    expect(afterAbove.mathBlocks[0].from).toBe(before.mathBlocks[0].from + insertDelta.length);

    // Dynamic click anchor resolution returns exact shifted positions
    const tableHeaderAnchor = resolveDynamicBlockClickAnchor(
      state,
      'table',
      afterAbove.tables[0].from,
      -1,
    );
    expect(tableHeaderAnchor).toBe(afterAbove.tables[0].headerLineFrom);

    const tableSecondRowAnchor = resolveDynamicBlockClickAnchor(
      state,
      'table',
      afterAbove.tables[0].from,
      1,
    );
    expect(tableSecondRowAnchor).toBe(afterAbove.tables[0].rows[1].lineFrom);

    const mathAnchor = resolveDynamicBlockClickAnchor(
      state,
      'math',
      afterAbove.mathBlocks[0].from,
    );
    expect(mathAnchor).toBe(afterAbove.mathBlocks[0].from + 2);

    // Widget.eq() ignores absolute offsets so shifted blocks compare equal
    const w1 = new KatexMathWidget('x^2', true, '<span>x2</span>', true);
    const w2 = new KatexMathWidget('x^2', true, '<span>x2</span>', true);
    expect(w1.eq(w2)).toBe(true);
    const t1 = new MarkdownTableWidget(before.tables[0], false);
    const t2 = new MarkdownTableWidget(afterAbove.tables[0], false);
    expect(t1.eq(t2)).toBe(true);

    // 3. Structural edit (inserting a new multi-line $$ block) triggers full rescan
    const endPos = state.doc.length;
    state = state.update({
      changes: { from: endPos, to: endPos, insert: '\n$$\na + b\n$$' },
    }).state;
    const afterNewMath = state.field(markdownBlocksStateField);
    expect(afterNewMath.mathBlocks).toHaveLength(2);
    expect(afterNewMath.mathBlocks[1].expr).toBe('a + b');

    expect(hasBlockStructuralMarker('plain text')).toBe(false);
    expect(hasBlockStructuralMarker('a | b')).toBe(true);
    expect(hasBlockStructuralMarker('$$')).toBe(true);
    expect(hasBlockStructuralMarker('```ts')).toBe(true);
    expect(hasBlockStructuralMarker('~~~')).toBe(true);
  });

  it('coalesces routine SSE invalidations and bypasses coalescer for member/project/agent events (F6)', () => {
    vi.useFakeTimers();
    try {
      const invalidateQueries = vi.fn().mockResolvedValue(undefined);
      const qc = { invalidateQueries } as unknown as QueryClient;
      const coalescer = createCoalescedInvalidator(qc, 150);

      for (let i = 0; i < 5; i += 1) {
        coalescer.invalidate(queryKeys.proposals('prj_1'));
        coalescer.invalidate(queryKeys.audit('prj_1'));
      }
      expect(invalidateQueries).not.toHaveBeenCalled();

      vi.advanceTimersByTime(150);
      expect(invalidateQueries).toHaveBeenCalledTimes(2);

      invalidateQueries.mockClear();

      const baseEvent: ProjectEvent = {
        id: 'evt_1',
        seq: 1,
        project_id: 'prj_1',
        type: 'comment.created',
        actor_principal_id: 'usr_me',
        mentions: [],
        payload: {},
        created_at: new Date().toISOString(),
      };

      // comment.* does NOT invalidate sections
      handleProjectEvent('prj_1', baseEvent, qc, 'usr_me');
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.comments('prj_1') });
      expect(invalidateQueries).not.toHaveBeenCalledWith({
        queryKey: queryKeys.sections('prj_1'),
      });

      invalidateQueries.mockClear();

      // non-merged proposal.created does NOT invalidate sections
      handleProjectEvent('prj_1', { ...baseEvent, type: 'proposal.created' }, qc, 'usr_me');
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.proposals('prj_1') });
      expect(invalidateQueries).not.toHaveBeenCalledWith({
        queryKey: queryKeys.sections('prj_1'),
      });

      invalidateQueries.mockClear();

      // proposal.merged DOES invalidate manifest, revisions, and sections
      handleProjectEvent('prj_1', { ...baseEvent, type: 'proposal.merged' }, qc, 'usr_me');
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.manifest('prj_1') });
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.revisions('prj_1') });
      expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.sections('prj_1') });

      invalidateQueries.mockClear();

      // F6: member.updated, project.updated, and agent.* bypass coalescer (immediate invalidation even when coalescer passed!)
      for (const secType of ['member.updated', 'project.updated', 'agent.status_changed']) {
        invalidateQueries.mockClear();
        handleProjectEvent(
          'prj_1',
          { ...baseEvent, type: secType as ProjectEvent['type'] },
          qc,
          'usr_me',
          coalescer.invalidate,
        );
        // Must have fired synchronously BEFORE advancing timers!
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.manifest('prj_1') });
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.audit('prj_1') });
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: queryKeys.proposals('prj_1') });
      }
      coalescer.cancel();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keys completion caches by fileId + version without double-parsing active file (F1)', () => {
    let bibVersion = 'v1';
    let bibText = '@article{smith2024, title={Fast LaTeX}, author={Alice Smith}, year={2024}}';
    let otherTexVersion = 'v1';
    let otherTexText = '\\newcommand{\\myvec}[1]{\\mathbf{#1}}\n\\label{sec:other}';

    let otherTexReads = 0;
    const source = createLatexCompletionSource({
      getBibEntries: () => [{ id: 'f_bib', version: bibVersion, text: bibText }],
      getTexEntries: () => {
        otherTexReads += 1;
        return [{ id: 'f_other', version: otherTexVersion, text: otherTexText }];
      },
    });

    // Active file symbols come from context.state.doc, other files come from getTexEntries
    const activeDoc1 = '\\label{sec:active}\n\\newcommand{\\localop}{\\mathcal{L}}\n\\ref{sec:';
    const ref1 = source(makeCompletionContext(activeDoc1));
    expect(ref1?.options.map((o) => o.label).sort()).toEqual(['sec:active', 'sec:other']);

    const cmd1 = source(makeCompletionContext('\\newcommand{\\localop}{\\mathcal{L}}\n\\myv'));
    expect(cmd1?.options.map((o) => o.label)).toContain('\\myvec');
    expect(cmd1?.options.map((o) => o.label)).toContain('\\localop');
    expect(otherTexReads).toBe(2);

    // Updating version invalidates only the changed file entry
    otherTexVersion = 'v2';
    otherTexText += '\n\\newcommand{\\myop}{\\mathcal{O}}';
    const cmd2 = source(makeCompletionContext('\\myo'));
    expect(cmd2?.options.map((o) => o.label)).toContain('\\myop');

    const cite1 = source(makeCompletionContext('\\cite{smi'));
    expect(cite1?.options.map((o) => o.label)).toEqual(['smith2024']);

    bibVersion = 'v2';
    bibText += '\n@article{jones2025, title={Faster LaTeX}, author={Bob Jones}, year={2025}}';
    const cite2 = source(makeCompletionContext('\\cite{'));
    expect(cite2?.options.map((o) => o.label).sort()).toEqual(['jones2025', 'smith2024']);

    expect(computeFastTextVersion('abc')).not.toBe(computeFastTextVersion('abd'));
  });

  it('clears outlineTextStore cleanly on reset and keeps synchronous storage/shortcut helpers non-lazy (F3)', () => {
    useOutlineTextStore.getState().setOutlineText('file_1', '\\section{Private Draft}');
    expect(useOutlineTextStore.getState().text).toBe('\\section{Private Draft}');
    useOutlineTextStore.getState().setOutlineText(null, '');
    expect(useOutlineTextStore.getState().fileId).toBeNull();
    expect(useOutlineTextStore.getState().text).toBe('');

    const storage = makeMockStorage();
    writeSavedDefaultAgentsMd('# Custom Rules', storage);
    expect(readSavedDefaultAgentsMd(storage)).toBe('# Custom Rules');
    clearSavedDefaultAgentsMd(storage);
    expect(readSavedDefaultAgentsMd(storage)).toBeNull();

    expect(
      isTerminalToggleShortcut({ ctrlKey: true, altKey: false, metaKey: false, code: 'Backquote' }),
    ).toBe(true);
    expect(
      isTerminalToggleShortcut({ ctrlKey: false, altKey: false, metaKey: true, code: 'Backquote' }),
    ).toBe(false);
  });
});
