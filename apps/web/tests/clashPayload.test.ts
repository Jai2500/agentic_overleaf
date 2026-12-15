import { describe, expect, it } from 'vitest';
import type { ConflictHunk } from '@colatex/shared';
import {
  buildMergeResolutionPayload,
  classifyCombinedResultLines,
  evaluateHunkPreview,
  evaluateResolutionReadiness,
  extractBlockingWarningsFromMergeError,
  formatRawConflictPreview,
  getDefaultKeepBothSeparator,
  hasUnresolvedConflictMarkers,
  mergeUniqueBlockingWarnings,
  preserveChoicesOnRefresh,
  resolveHunkPreviewText,
  type HunkChoiceMap,
} from '../src/stores/clashPayload';
import { buildConflictCheckKey } from '../src/features/ClashResolverModal';

const sampleHunk: ConflictHunk = {
  id: 'hunk_1',
  file_id: 'fil_01',
  file_path: 'sections/method.tex',
  section_path: '§3 Methodology',
  unit_kind: 'sentence',
  start_line: 42,
  end_line: 44,
  base_text: 'We define the loss using a surrogate model \\cite{kaplan20}.',
  ours_text: 'We define the loss using a coupled surrogate model (Eq.~\\ref{eq:1}) \\cite{kaplan20}.',
  theirs_text: 'We define the loss using a surrogate model \\cite{kaplan20, hoffmann22}.',
  syntax_risk: 'none',
};

describe('3-Way Clash Resolver Payload Builders & Syntax Guard', () => {
  it('computes combined preview text for all resolution actions', () => {
    expect(resolveHunkPreviewText(sampleHunk, { kind: 'accept_canonical' })).toBe(
      sampleHunk.ours_text,
    );
    expect(resolveHunkPreviewText(sampleHunk, { kind: 'accept_incoming' })).toBe(
      sampleHunk.theirs_text,
    );
    expect(
      resolveHunkPreviewText(sampleHunk, {
        kind: 'accept_both',
        order: 'canonical_first',
        separator: '\n',
      }),
    ).toBe(`${sampleHunk.ours_text}\n${sampleHunk.theirs_text}`);
    expect(
      resolveHunkPreviewText(sampleHunk, {
        kind: 'accept_both',
        order: 'incoming_first',
        separator: ' ',
      }),
    ).toBe(`${sampleHunk.theirs_text} ${sampleHunk.ours_text}`);
    expect(
      resolveHunkPreviewText(sampleHunk, {
        kind: 'manual_edit',
        resolved_text: 'Custom merged sentence \\cite{kaplan20, hoffmann22}.',
      }),
    ).toBe('Custom merged sentence \\cite{kaplan20, hoffmann22}.');
  });

  it('validates LaTeX syntax live on editable manual resolution', () => {
    const validPreview = evaluateHunkPreview(sampleHunk, {
      kind: 'manual_edit',
      resolved_text: 'Combined \\cite{kaplan20, hoffmann22} with $E = mc^2$.',
    });
    expect(validPreview.syntaxCheck.valid).toBe(true);
    expect(validPreview.syntaxCheck.syntax_risk).toBe('none');

    const brokenPreview = evaluateHunkPreview(sampleHunk, {
      kind: 'manual_edit',
      resolved_text: 'Broken citation \\cite{kaplan20 with unclosed brace',
    });
    expect(brokenPreview.syntaxCheck.valid).toBe(false);
    expect(brokenPreview.syntaxCheck.syntax_risk).toBe('unbalanced_braces');
  });

  it('tracks readiness and builds canonical MergeProposalRequest payload', () => {
    const emptyReadiness = evaluateResolutionReadiness([sampleHunk], {});
    expect(emptyReadiness.allResolved).toBe(false);
    expect(emptyReadiness.resolvedCount).toBe(0);

    expect(() =>
      buildMergeResolutionPayload({ hunks: [sampleHunk], choices: {} }),
    ).toThrow(/Missing resolution for conflict hunk hunk_1/);

    const choices: HunkChoiceMap = {
      hunk_1: {
        kind: 'manual_edit',
        resolved_text: 'We define the loss using a coupled surrogate model (Eq.~\\ref{eq:1}) \\cite{kaplan20, hoffmann22}.',
      },
    };
    const ready = evaluateResolutionReadiness([sampleHunk], choices);
    expect(ready.allResolved).toBe(true);
    expect(ready.hasSyntaxIssues).toBe(false);
    expect(ready.hasSynthesisDelegation).toBe(false);

    const payload = buildMergeResolutionPayload({
      hunks: [sampleHunk],
      choices,
      expectedLiveHeadVector: { fil_01: 'vec_base64' },
      commitMessage: 'Resolve clash on method.tex',
      idempotencyKey: 'merge-idem-42',
    });

    expect(payload).toEqual({
      hunk_resolutions: choices,
      expected_live_head_vector: { fil_01: 'vec_base64' },
      commit_message: 'Resolve clash on method.tex',
      idempotency_key: 'merge-idem-42',
    });
  });

  it('supports Ask Agent to Synthesize delegation payload', () => {
    const choices: HunkChoiceMap = {
      hunk_1: {
        kind: 'delegate_agent_synthesis',
        target_agent_id: 'agt_clarity',
        instruction: 'Keep Eq. 1 reference and both citations',
      },
    };
    const ready = evaluateResolutionReadiness([sampleHunk], choices);
    expect(ready.allResolved).toBe(true);
    expect(ready.hasSynthesisDelegation).toBe(true);

    const payload = buildMergeResolutionPayload({ hunks: [sampleHunk], choices });
    expect(payload.hunk_resolutions.hunk_1).toEqual(choices.hunk_1);
  });

  it('formats Raw LaTeX 3-way conflict preview strictly as a display string', () => {
    const raw = formatRawConflictPreview(sampleHunk, 'CURRENT LIVE', 'P-17');
    expect(raw).toContain('<<<<<<< CURRENT LIVE (sections/method.tex:42-44)');
    expect(raw).toContain('||||||| BASE');
    expect(raw).toContain('=======');
    expect(raw).toContain('>>>>>>> P-17');
  });

  it('keeps conflict-check key stable across refetched proposal object references with identical id', () => {
    const ref1 = { id: 'prp_42', title: 'Draft 1', updated_at: '2026-05-01T00:00:00Z' };
    const ref2 = { id: 'prp_42', title: 'Draft 1', updated_at: '2026-05-01T00:00:10Z' };

    expect(buildConflictCheckKey('prj_1', ref1.id, 0)).toBe(
      buildConflictCheckKey('prj_1', ref2.id, 0),
    );
    expect(buildConflictCheckKey('prj_1', ref1.id, 1)).not.toBe(
      buildConflictCheckKey('prj_1', ref1.id, 0),
    );
    expect(buildConflictCheckKey('prj_1', 'prp_99', 0)).not.toBe(
      buildConflictCheckKey('prj_1', ref1.id, 0),
    );
    expect(buildConflictCheckKey('prj_1', null, 0)).toBeNull();
  });

  it('selects unit-aware Keep Both separators and preserves surviving choices on conflict refresh', () => {
    expect(getDefaultKeepBothSeparator('sentence')).toBe(' ');
    expect(getDefaultKeepBothSeparator('paragraph')).toBe('\n\n');
    expect(getDefaultKeepBothSeparator('bib_entry')).toBe('\n\n');
    expect(getDefaultKeepBothSeparator('latex_block')).toBe('\n\n');
    expect(getDefaultKeepBothSeparator('line')).toBe('\n');

    expect(
      resolveHunkPreviewText(sampleHunk, {
        kind: 'accept_both',
        order: 'canonical_first',
      }),
    ).toBe(`${sampleHunk.ours_text} ${sampleHunk.theirs_text}`);

    const prevChoices: HunkChoiceMap = {
      hunk_1: { kind: 'accept_incoming' },
      hunk_removed: { kind: 'accept_canonical' },
    };
    expect(preserveChoicesOnRefresh(prevChoices, [sampleHunk])).toEqual({
      hunk_1: { kind: 'accept_incoming' },
    });

    const payload = buildMergeResolutionPayload({
      hunks: [sampleHunk],
      choices: { hunk_1: { kind: 'accept_incoming' } },
      expectedLiveHeadVector: { fil_01: 'vec1' },
      expectedMergedHashes: { 'sections/method.tex': 'sha256_abc' },
      acknowledgeWarnings: true,
      trackChangePolicy: 'mark_stale',
    });
    expect(payload.expected_merged_hashes).toEqual({ 'sections/method.tex': 'sha256_abc' });
    expect(payload.acknowledge_warnings).toBe(true);
    expect(payload.track_change_policy).toBe('mark_stale');
  });

  it('classifies Combined Result lines by origin (ours/theirs/both/marker/custom) and flags unresolved conflict markers', () => {
    const base = 'Shared intro.\nOriginal claim.';
    const ours = 'Shared intro.\nHuman revised claim.';
    const theirs = 'Shared intro.\nAgent revised claim with citation.';

    const combinedKeepBoth = [
      'Shared intro.',
      'Human revised claim.',
      '',
      'Agent revised claim with citation.',
      'User synthesized final sentence.',
    ].join('\n');

    expect(classifyCombinedResultLines(combinedKeepBoth, base, ours, theirs)).toEqual([
      'both',
      'ours',
      'both',
      'theirs',
      'custom',
    ]);
    expect(hasUnresolvedConflictMarkers(combinedKeepBoth)).toBe(false);

    const rawWithMarkers = formatRawConflictPreview(
      { ...sampleHunk, base_text: base, ours_text: ours, theirs_text: theirs },
      'Current Live',
      'Incoming Proposal',
    );
    expect(hasUnresolvedConflictMarkers(rawWithMarkers)).toBe(true);

    const markerOrigins = classifyCombinedResultLines(rawWithMarkers, base, ours, theirs);
    expect(markerOrigins[0]).toBe('marker'); // <<<<<<<
    expect(markerOrigins).toContain('ours');
    expect(markerOrigins).toContain('both');
    expect(markerOrigins).toContain('theirs');
    expect(markerOrigins[markerOrigins.length - 1]).toBe('marker'); // >>>>>>>

    const markerPreview = evaluateHunkPreview(sampleHunk, {
      kind: 'manual_edit',
      resolved_text: rawWithMarkers,
    });
    expect(markerPreview.hasConflictMarkers).toBe(true);

    const markerReadiness = evaluateResolutionReadiness([sampleHunk], {
      hunk_1: { kind: 'manual_edit', resolved_text: rawWithMarkers },
    });
    expect(markerReadiness.allResolved).toBe(true);
    expect(markerReadiness.hasConflictMarkers).toBe(true);

    const cleanReadiness = evaluateResolutionReadiness([sampleHunk], {
      hunk_1: { kind: 'manual_edit', resolved_text: combinedKeepBoth },
    });
    expect(cleanReadiness.hasConflictMarkers).toBe(false);

    // Indented and no-space Git conflict markers must also be detected
    expect(hasUnresolvedConflictMarkers('  <<<<<<< HEAD\nfoo\n  =======\nbar\n  >>>>>>> branch')).toBe(true);
    expect(hasUnresolvedConflictMarkers('<<<<<<<HEAD\nfoo\n=======\nbar\n>>>>>>>BRANCH')).toBe(true);
    expect(hasUnresolvedConflictMarkers('  |||||||BASE\nfoo')).toBe(true);
    expect(hasUnresolvedConflictMarkers('% normal latex comment === not a marker')).toBe(false);
  });

  it('extracts and deduplicates post-resolution blocking warnings from 409 merge_warnings_require_acknowledgement', () => {
    const postBlocking = extractBlockingWarningsFromMergeError(
      {
        merge_warnings: [
          {
            kind: 'same_paragraph_coedit',
            severity: 'warn',
            file_path: 'sections/method.tex',
            start_line: 10,
            end_line: 12,
            message: 'Advisory note',
          },
          {
            kind: 'ref_integrity_regression',
            severity: 'blocking',
            file_path: 'sections/method.tex',
            start_line: 42,
            end_line: 44,
            message: 'Dangling reference \\ref{eq:deleted}',
          },
        ],
      },
      { filePath: 'sections/method.tex', startLine: 42, endLine: 44, message: 'Fallback' },
    );
    expect(postBlocking).toHaveLength(1);
    expect(postBlocking[0].kind).toBe('ref_integrity_regression');

    // Fallback when details.merge_warnings is absent
    const fallbackWarnings = extractBlockingWarningsFromMergeError(undefined, {
      filePath: 'sections/method.tex',
      startLine: 42,
      endLine: 44,
      message: 'Unbalanced LaTeX environment after resolution',
    });
    expect(fallbackWarnings).toEqual([
      {
        kind: 'post_merge_syntax_error',
        severity: 'blocking',
        file_path: 'sections/method.tex',
        start_line: 42,
        end_line: 44,
        message: 'Unbalanced LaTeX environment after resolution',
      },
    ]);

    // Deduplicated union of report + post-resolution blocking warnings
    const merged = mergeUniqueBlockingWarnings(
      [
        {
          kind: 'ref_integrity_regression',
          severity: 'blocking',
          file_path: 'sections/method.tex',
          start_line: 42,
          end_line: 44,
          message: 'Dangling reference \\ref{eq:deleted}',
        },
        {
          kind: 'same_paragraph_coedit',
          severity: 'warn',
          file_path: 'sections/method.tex',
          start_line: 10,
          end_line: 12,
          message: 'Advisory note',
        },
      ],
      [...postBlocking, ...fallbackWarnings],
    );
    expect(merged).toHaveLength(2);
    expect(merged.map((w) => w.kind)).toEqual([
      'ref_integrity_regression',
      'post_merge_syntax_error',
    ]);
  });
});
