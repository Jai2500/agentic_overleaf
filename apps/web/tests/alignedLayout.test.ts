import { describe, expect, it } from 'vitest';
import { computeAlignedCardPositions } from '../src/features/alignedLayout';
import { useWorkspaceStore } from '../src/stores/workspaceStore';

describe('Editor-Aligned Review Margin Layout Solver', () => {
  it('aligns well-spaced cards to their exact editor line pixel offsets', () => {
    const lineOffsets: Record<number, number> = {
      1: 0,
      5: 88,
      20: 418,
    };

    const result = computeAlignedCardPositions(
      [
        { id: 'c2', line: 20, estimatedHeight: 120 },
        { id: 'c1', line: 5, estimatedHeight: 100 },
      ],
      lineOffsets,
      8,
      600,
    );

    expect(result.positions.map((p) => p.id)).toEqual(['c1', 'c2']);
    expect(result.byId.c1.top).toBe(88);
    expect(result.byId.c1.visibility).toBe('visible');
    expect(result.byId.c2.top).toBe(418);
    expect(result.byId.c2.visibility).toBe('visible');
    expect(result.aboveCount).toBe(0);
    expect(result.belowCount).toBe(0);
  });

  it('prevents overlap cleanly when 3 cards anchor to the same or adjacent lines', () => {
    const lineOffsets: Record<number, number> = {
      10: 120,
      11: 142,
    };

    const result = computeAlignedCardPositions(
      [
        { id: 'card_a', line: 10, estimatedHeight: 110 },
        { id: 'card_b', line: 10, estimatedHeight: 90 },
        { id: 'card_c', line: 11, estimatedHeight: 100 },
      ],
      lineOffsets,
      10,
      700,
    );

    expect(result.positions.map((p) => p.id)).toEqual(['card_a', 'card_b', 'card_c']);
    expect(result.byId.card_a.top).toBe(120);
    // card_b pushed cleanly below card_a: 120 + 110 + 10 = 240
    expect(result.byId.card_b.top).toBe(240);
    // card_c pushed cleanly below card_b: 240 + 90 + 10 = 340
    expect(result.byId.card_c.top).toBe(340);

    // Verify strict non-overlap invariant across all pairs
    for (let i = 1; i < result.positions.length; i += 1) {
      const prev = result.positions[i - 1];
      const curr = result.positions[i];
      expect(curr.top).toBeGreaterThanOrEqual(prev.top + prev.estimatedHeight + 10);
    }
  });

  it('flags cards scrolled above or below the visible editor viewport', () => {
    const lineOffsets: Record<number, number> = {
      1: -220,
      15: 100,
      60: 980,
    };

    const result = computeAlignedCardPositions(
      [
        { id: 'top_card', line: 1, estimatedHeight: 80 },
        { id: 'mid_card', line: 15, estimatedHeight: 80 },
        { id: 'bot_card', line: 60, estimatedHeight: 80 },
      ],
      lineOffsets,
      8,
      500,
    );

    expect(result.byId.top_card.visibility).toBe('above');
    expect(result.byId.top_card.top).toBe(0);
    expect(result.byId.mid_card.visibility).toBe('visible');
    expect(result.byId.bot_card.visibility).toBe('below');
    expect(result.aboveCount).toBe(1);
    expect(result.belowCount).toBe(1);
  });

  it('defaults reviewAlignmentMode to list_all and migrates v0 persisted aligned state to list_all', async () => {
    expect(useWorkspaceStore.getState().reviewAlignmentMode).toBe('list_all');

    const map = new Map<string, string>();
    (globalThis as { localStorage?: Storage }).localStorage = {
      get length() {
        return map.size;
      },
      clear() {
        map.clear();
      },
      getItem: (k: string) => map.get(k) ?? null,
      key: (i: number) => Array.from(map.keys())[i] ?? null,
      removeItem: (k: string) => {
        map.delete(k);
      },
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
    };

    try {
      // Simulate an older browser that persisted version 0 with 'aligned'
      map.set(
        'colatex-workspace-v1',
        JSON.stringify({
          state: { reviewAlignmentMode: 'aligned' },
          version: 0,
        }),
      );
      await useWorkspaceStore.persist.rehydrate();
      expect(useWorkspaceStore.getState().reviewAlignmentMode).toBe('list_all');

      // Once at version 2, explicitly choosing 'aligned' persists normally
      map.set(
        'colatex-workspace-v1',
        JSON.stringify({
          state: { reviewAlignmentMode: 'aligned' },
          version: 2,
        }),
      );
      await useWorkspaceStore.persist.rehydrate();
      expect(useWorkspaceStore.getState().reviewAlignmentMode).toBe('aligned');

      // Reset cleanly
      useWorkspaceStore.getState().setReviewAlignmentMode('list_all');
    } finally {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });
});
