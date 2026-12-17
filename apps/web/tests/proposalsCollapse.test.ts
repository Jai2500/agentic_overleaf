import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VISIBLE_DIFF_FILES,
  DEFAULT_VISIBLE_FILE_PILLS,
  sliceCollapsibleList,
} from '../src/features/ProposalsPanel';

describe('ProposalsPanel collapsible file-pill and diff-file slicing', () => {
  it('uses default limit 3 for both file pills and expanded diff files', () => {
    expect(DEFAULT_VISIBLE_FILE_PILLS).toBe(3);
    expect(DEFAULT_VISIBLE_DIFF_FILES).toBe(3);
  });

  it('returns all items with no overflow when item count is <= 3', () => {
    for (const count of [0, 1, 2, 3]) {
      const items = Array.from({ length: count }, (_, i) => `sec${i + 1}.tex`);
      const collapsed = sliceCollapsibleList(items, false, DEFAULT_VISIBLE_FILE_PILLS);
      expect(collapsed.visible).toEqual(items);
      expect(collapsed.hiddenCount).toBe(0);
      expect(collapsed.hasOverflow).toBe(false);

      const expanded = sliceCollapsibleList(items, true, DEFAULT_VISIBLE_FILE_PILLS);
      expect(expanded.visible).toEqual(items);
      expect(expanded.hiddenCount).toBe(0);
      expect(expanded.hasOverflow).toBe(false);
    }
  });

  it('slices to 3 visible items with exact remaining count when collapsed and returns full list when expanded', () => {
    const items = Array.from({ length: 16 }, (_, i) => `sections/ch${i + 1}.tex`);

    const collapsed = sliceCollapsibleList(items, false, DEFAULT_VISIBLE_FILE_PILLS);
    expect(collapsed.visible).toEqual(['sections/ch1.tex', 'sections/ch2.tex', 'sections/ch3.tex']);
    expect(collapsed.hiddenCount).toBe(13);
    expect(collapsed.hasOverflow).toBe(true);

    const expanded = sliceCollapsibleList(items, true, DEFAULT_VISIBLE_FILE_PILLS);
    expect(expanded.visible).toEqual(items);
    expect(expanded.hiddenCount).toBe(0);
    expect(expanded.hasOverflow).toBe(true);
  });

  it('handles singular overflow (4 items -> 3 visible, +1 more) cleanly for diff blocks', () => {
    const diffs = ['main.tex', 'refs.bib', 'intro.tex', 'appendix.tex'];
    const collapsed = sliceCollapsibleList(diffs, false, DEFAULT_VISIBLE_DIFF_FILES);
    expect(collapsed.visible).toEqual(['main.tex', 'refs.bib', 'intro.tex']);
    expect(collapsed.hiddenCount).toBe(1);
    expect(collapsed.hasOverflow).toBe(true);
  });
});
