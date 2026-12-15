import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import type { CompileDiagnostic } from '@colatex/shared';
import {
  computeCompileErrorLineMarkers,
  formatProposalGutterMarker,
  proposalOverlayField,
  setProposalOverlayEffect,
} from '../src/editor/extensions';

function makeDiag(overrides: Partial<CompileDiagnostic> & Pick<CompileDiagnostic, 'id' | 'severity' | 'message'>): CompileDiagnostic {
  return {
    file_id: 'f1',
    path: 'main.tex',
    line: 1,
    column: 1,
    source: 'tex',
    anchor_relpos: null,
    raw_excerpt: '',
    ...overrides,
  };
}

describe('CodeMirror 6 Left Gutter Markers (Proposals & Compiler Errors)', () => {
  it('formats compact proposal gutter markers for clash, single dot, and multi-proposal count', () => {
    expect(
      formatProposalGutterMarker({
        line: 14,
        count: 2,
        hasClash: true,
        proposalIds: ['prp_1', 'prp_2'],
      }),
    ).toEqual({
      variant: 'clash',
      text: '⚡',
      title: 'Merge conflict on line 14 — click to resolve',
      ariaLabel: 'Merge conflict on line 14 across 2 proposals',
    });

    expect(
      formatProposalGutterMarker({
        line: 8,
        count: 1,
        hasClash: false,
        proposalIds: ['prp_1'],
      }),
    ).toEqual({
      variant: 'dot',
      text: '',
      title: '1 open proposal touching line 8 — click to preview',
      ariaLabel: '1 open proposal touching line 8',
    });

    expect(
      formatProposalGutterMarker({
        line: 22,
        count: 3,
        hasClash: false,
        proposalIds: ['prp_1', 'prp_2', 'prp_3'],
      }),
    ).toEqual({
      variant: 'count',
      text: '3',
      title: '3 open proposals touching line 22 — click to preview',
      ariaLabel: '3 open proposals touching line 22',
    });
  });

  it('groups compiler error diagnostics by line, ignores warnings/info, and clamps invalid line numbers', () => {
    const diagnostics: CompileDiagnostic[] = [
      makeDiag({
        id: 'd1',
        line: 12,
        severity: 'error',
        message: 'Undefined control sequence \\foo',
        hint: 'Check spelling or load package',
      }),
      makeDiag({
        id: 'd2',
        line: 12,
        column: 5,
        severity: 'error',
        message: 'Missing $ inserted',
      }),
      makeDiag({
        id: 'd3',
        line: 12,
        severity: 'warning',
        message: 'Overfull \\hbox',
      }),
      makeDiag({
        id: 'd4',
        line: 5,
        severity: 'info',
        source: 'bibtex',
        message: 'Citation note',
      }),
      makeDiag({
        id: 'd5',
        line: -3,
        severity: 'error',
        message: 'Early preamble error',
      }),
      makeDiag({
        id: 'd6',
        line: 999,
        severity: 'error',
        message: 'EOF error',
      }),
    ];

    const markers = computeCompileErrorLineMarkers(diagnostics, 50);
    expect(markers).toEqual([
      {
        line: 1,
        count: 1,
        messages: ['Early preamble error'],
      },
      {
        line: 12,
        count: 2,
        messages: [
          'Undefined control sequence \\foo — Check spelling or load package',
          'Missing $ inserted',
        ],
      },
      {
        line: 50,
        count: 1,
        messages: ['EOF error'],
      },
    ]);
  });

  it('handles overlapping proposal overlay hunks without throwing RangeSetBuilder errors', () => {
    const state = EditorState.create({
      doc: 'Line 1\nLine 2\nLine 3\nLine 4',
      extensions: [proposalOverlayField],
    });

    const nextState = state.update({
      effects: setProposalOverlayEffect.of([
        {
          startLine: 1,
          endLine: 3,
          baseText: 'Line 1\nLine 2\nLine 3',
          proposedText: 'Updated block A',
        },
        {
          startLine: 2,
          endLine: 4,
          baseText: 'Line 2\nLine 3\nLine 4',
          proposedText: 'Updated block B',
        },
      ]),
    }).state;

    const decos = nextState.field(proposalOverlayField);
    expect(decos.size).toBeGreaterThan(0);
  });
});
