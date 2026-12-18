import { describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import type { CompileDiagnostic, CompileReport, ProjectEvent } from '@colatex/shared';
import { ApiClientError, apiClient } from '../src/api/client';
import { triggerLocalCompileFromStore } from '../src/api/daemon';
import { queryKeys } from '../src/api/queries';
import { handleProjectEvent } from '../src/api/sse';
import { useWorkspaceStore } from '../src/stores/workspaceStore';
import {
  INITIAL_VISIBLE_DIAGNOSTICS,
  formatProposalCompileFailureMessage,
  hasCompileReportPdf,
  partitionProposalDiagnostics,
} from '../src/components/ProposalCompileDiagnosticsPanel';

function makeDiag(overrides: Partial<CompileDiagnostic> & { id: string }): CompileDiagnostic {
  return {
    severity: 'warning',
    source: 'tex',
    file_id: null,
    path: 'main.tex',
    line: 10,
    column: null,
    anchor_relpos: null,
    message: 'Overfull \\hbox (2.3pt too wide)',
    raw_excerpt: '',
    ...overrides,
  };
}

function makeReport(overrides: Partial<CompileReport> = {}): CompileReport {
  return {
    build_id: 'bld_test_001',
    project_id: 'prj_1',
    target: { kind: 'proposal', proposal_id: 'prp_123' },
    engine: 'pdflatex',
    status: 'failed',
    duration_ms: 420,
    page_count: 8,
    diagnostics: [
      makeDiag({
        id: 'd_err_1',
        severity: 'error',
        path: 'sections/intro.tex',
        line: 42,
        message: 'Undefined control sequence: \\sout',
      }),
    ],
    compiled_by_principal_id: 'usr_1',
    created_at: '2026-12-18T12:00:00.000Z',
    ...overrides,
  };
}

describe('partitionProposalDiagnostics', () => {
  it('sorts errors strictly before warnings and info while preserving relative order', () => {
    const input = [
      makeDiag({ id: 'w1', severity: 'warning', line: 5 }),
      makeDiag({ id: 'e1', severity: 'error', line: 12 }),
      makeDiag({ id: 'i1', severity: 'info', line: 18 }),
      makeDiag({ id: 'e2', severity: 'error', line: 33 }),
      makeDiag({ id: 'w2', severity: 'warning', line: 44 }),
    ];

    const result = partitionProposalDiagnostics(input);
    expect(result.errors.map((d) => d.id)).toEqual(['e1', 'e2']);
    expect(result.warnings.map((d) => d.id)).toEqual(['w1', 'i1', 'w2']);
    expect(result.sorted.map((d) => d.id)).toEqual(['e1', 'e2', 'w1', 'i1', 'w2']);
    expect(INITIAL_VISIBLE_DIAGNOSTICS).toBe(10);
  });

  it('handles empty and single-bucket lists cleanly', () => {
    expect(partitionProposalDiagnostics([])).toEqual({
      errors: [],
      warnings: [],
      sorted: [],
    });
    const warnsOnly = partitionProposalDiagnostics([makeDiag({ id: 'w1', severity: 'warning' })]);
    expect(warnsOnly.errors).toEqual([]);
    expect(warnsOnly.warnings).toHaveLength(1);
    expect(warnsOnly.sorted).toHaveLength(1);
  });
});

describe('apiClient.getLatestCompileReport', () => {
  it('constructs canonical URL without query params and proposal-scoped URL with proposal_id & severity', async () => {
    const report = makeReport();
    const seenUrls: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      seenUrls.push(String(input));
      return new Response(JSON.stringify({ report }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const canonical = await apiClient.getLatestCompileReport('prj_1', undefined, mockFetch);
    expect(canonical?.build_id).toBe('bld_test_001');
    expect(seenUrls[0]).toBe('/api/v1/projects/prj_1/diagnostics/latest');

    const proposal = await apiClient.getLatestCompileReport(
      'prj_1',
      { proposalId: 'prp_123', severity: 'all' },
      mockFetch,
    );
    expect(proposal?.diagnostics[0]?.message).toContain('\\sout');
    expect(seenUrls[1]).toBe(
      '/api/v1/projects/prj_1/diagnostics/latest?proposal_id=prp_123&severity=all',
    );
  });

  it('returns null on 404 no_compile_reports and rethrows non-404 errors', async () => {
    const fetch404 = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: { code: 'no_compile_reports', message: 'No compile reports published yet' },
          }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        ),
    ) as unknown as typeof fetch;

    const missing = await apiClient.getLatestCompileReport(
      'prj_1',
      { proposalId: 'prp_none', severity: 'all' },
      fetch404,
    );
    expect(missing).toBeNull();

    const fetch500 = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ error: { code: 'internal_error', message: 'DB failure' } }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        ),
    ) as unknown as typeof fetch;

    await expect(
      apiClient.getLatestCompileReport('prj_1', { proposalId: 'prp_err' }, fetch500),
    ).rejects.toBeInstanceOf(ApiClientError);
  });
});

describe('SSE compile.report_published invalidation for proposals', () => {
  it('invalidates proposalCompileReport and proposal queries for target.proposal_id and target.ref', () => {
    const qc = new QueryClient();
    const invalidated: Array<readonly unknown[]> = [];
    const record = (key: readonly unknown[]) => {
      invalidated.push(key);
    };

    const evtProposalId: ProjectEvent = {
      id: 'evt_1',
      project_id: 'prj_1',
      seq: 10,
      type: 'compile.report_published',
      actor_principal_id: 'usr_1',
      mentions: [],
      payload: {
        build_id: 'bld_001',
        status: 'failed',
        target: { kind: 'proposal', proposal_id: 'prp_abc' },
      },
      created_at: '2026-12-18T12:00:00.000Z',
    };

    handleProjectEvent('prj_1', evtProposalId, qc, 'usr_1', record);
    expect(invalidated).toContainEqual(queryKeys.diagnostics('prj_1'));
    expect(invalidated).toContainEqual(queryKeys.proposalCompileReport('prj_1', 'prp_abc'));
    expect(invalidated).toContainEqual(queryKeys.proposals('prj_1'));
    expect(invalidated).toContainEqual(queryKeys.proposal('prj_1', 'prp_abc'));

    invalidated.length = 0;
    const evtLegacyRef: ProjectEvent = {
      ...evtProposalId,
      id: 'evt_2',
      seq: 11,
      payload: {
        build_id: 'bld_002',
        status: 'warnings',
        target: { kind: 'proposal', ref: 'prp_ref_99' },
      },
    };
    handleProjectEvent('prj_1', evtLegacyRef, qc, 'usr_1', record);
    expect(invalidated).toContainEqual(queryKeys.proposalCompileReport('prj_1', 'prp_ref_99'));

    invalidated.length = 0;
    const evtCanonical: ProjectEvent = {
      ...evtProposalId,
      id: 'evt_3',
      seq: 12,
      payload: {
        build_id: 'bld_003',
        status: 'success',
        target: { kind: 'canonical' },
      },
    };
    handleProjectEvent('prj_1', evtCanonical, qc, 'usr_1', record);
    expect(invalidated).toEqual([queryKeys.diagnostics('prj_1')]);
  });
});

describe('proposal PDF preview failure guard (#763)', () => {
  it('detects missing or blank pdf_url so PdfViewer is never pointed at a nonexistent 404 build', () => {
    expect(hasCompileReportPdf(makeReport({ pdf_url: undefined }))).toBe(false);
    expect(hasCompileReportPdf({ pdf_url: '' })).toBe(false);
    expect(hasCompileReportPdf({ pdf_url: '   ' })).toBe(false);
    expect(hasCompileReportPdf(null)).toBe(false);
    expect(
      hasCompileReportPdf(
        makeReport({
          pdf_url: '/api/v1/projects/prj_1/compile/builds/bld_test_001/output.pdf',
        }),
      ),
    ).toBe(true);
  });

  it('formats the first compile error with file:line — message (prioritizing errors over warnings)', () => {
    const failed = makeReport({
      diagnostics: [
        makeDiag({ id: 'w1', severity: 'warning', path: 'main.tex', line: 3, message: 'Overfull' }),
        makeDiag({
          id: 'e1',
          severity: 'error',
          path: 'sections/building.tex',
          line: 7,
          message: 'Undefined control sequence: \\pp',
        }),
      ],
    });
    expect(formatProposalCompileFailureMessage(failed)).toBe(
      'Proposal PDF preview failed to compile: sections/building.tex:7 — Undefined control sequence: \\pp',
    );

    const noDiags = makeReport({ diagnostics: [] });
    expect(formatProposalCompileFailureMessage(noDiags)).toBe(
      'Proposal PDF preview failed to compile — no PDF output was produced.',
    );
  });

  it('triggerLocalCompileFromStore preserves activeBuildId and pdfReloadNonce when a failed compile returns no pdf_url', async () => {
    const store = useWorkspaceStore.getState();
    store.setActiveProjectId('prj_1');
    store.updateDaemon({
      status: 'connected',
      compileBackend: 'hub_server',
      activeBuildId: 'bld_last_good',
      pdfViewMode: 'live',
      previewingProposalId: null,
      proposalPreviewBuildId: null,
      pdfReloadNonce: 5,
      pageCount: 12,
      diagnostics: [],
      lastError: null,
    });

    const failedReport = makeReport({
      build_id: 'bld_broken_99',
      target: { kind: 'canonical' },
      status: 'failed',
      pdf_url: undefined,
      diagnostics: [
        makeDiag({
          id: 'e_pp',
          severity: 'error',
          path: 'sections/building.tex',
          line: 7,
          message: 'Undefined control sequence: \\pp',
        }),
      ],
    });

    const mockFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            build_id: 'bld_broken_99',
            report: failedReport,
            pdf_url: '',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    ) as unknown as typeof fetch;

    await triggerLocalCompileFromStore({ fetchImpl: mockFetch });

    const next = useWorkspaceStore.getState().daemon;
    expect(next.activeBuildId).toBe('bld_last_good');
    expect(next.pdfReloadNonce).toBe(5);
    expect(next.pageCount).toBe(12);
    expect(next.lastCompileStatus).toBe('failed');
    expect(next.diagnostics).toHaveLength(1);
    expect(next.lastError).toContain('sections/building.tex:7');
  });
});
