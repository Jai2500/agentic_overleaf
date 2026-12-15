import { describe, expect, it } from 'vitest';
import {
  HELP_GUIDE_SECTIONS,
  type HelpGuideSectionId,
} from '../src/components/HelpGuideModal';

describe('CoLaTeX Quick-Start & User Guide Modal', () => {
  it('defines all 5 core guide sections with unique IDs, titles, and summaries', () => {
    const expectedIds: HelpGuideSectionId[] = [
      'overview',
      'writing',
      'agents',
      'proposals',
      'shortcuts',
    ];
    expect(HELP_GUIDE_SECTIONS.map((s) => s.id)).toEqual(expectedIds);
    for (const sec of HELP_GUIDE_SECTIONS) {
      expect(sec.title.trim().length).toBeGreaterThan(0);
      expect(sec.shortLabel.trim().length).toBeGreaterThan(0);
      expect(sec.summary.trim().length).toBeGreaterThan(10);
    }
  });
});
