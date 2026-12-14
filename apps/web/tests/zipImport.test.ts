import { afterEach, describe, expect, it } from 'vitest';
import {
  ApiClientError,
  apiClient,
  deriveProjectNameFromZipFilename,
  setAuthToken,
  type ProjectZipImportResponse,
} from '../src/api/client';

describe('Project .zip Import & Export Client Helpers', () => {
  afterEach(() => {
    setAuthToken(null);
  });

  it('derives clean project names from uploaded .zip filenames', () => {
    expect(deriveProjectNameFromZipFilename('neurips_2026-camera_ready.zip')).toBe(
      'neurips 2026 camera ready',
    );
    expect(deriveProjectNameFromZipFilename('My Paper (v2).ZIP')).toBe('My Paper (v2)');
    expect(deriveProjectNameFromZipFilename('folder/sub/icml__draft--final.zip')).toBe(
      'icml draft final',
    );
    expect(deriveProjectNameFromZipFilename('C:\\Users\\alice\\paper_1.zip')).toBe('paper 1');
    expect(deriveProjectNameFromZipFilename('.zip')).toBe('Imported Project');
    expect(deriveProjectNameFromZipFilename('   ___---.zip  ')).toBe('Imported Project');
    expect(deriveProjectNameFromZipFilename('')).toBe('Imported Project');
  });

  it('uploads raw .zip ArrayBuffer with Content-Type, encoded X-Project-Name, and unwraps response', async () => {
    setAuthToken('colatex_ses_zip_test');
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const file = new File([zipBytes], 'overleaf_paper_2026.zip', {
      type: 'application/zip',
    });

    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    const expectedResponse: ProjectZipImportResponse = {
      project: {
        id: 'prj_zip_01',
        name: 'NeurIPS 2026: Scaling & Beyond',
        root_tex_file_id: 'fil_main',
        default_engine: 'pdflatex',
        git_repo_path: '/tmp/prj_zip_01.git',
        head_revision_id: 'rev_001',
        policy: {
          default_proposal_visibility: 'team_visible',
          agents_paused: false,
          agents_read_only: false,
          max_open_proposals_per_agent: 5,
          max_agent_turns_without_human: 6,
          max_turns_per_agent_per_round: 2,
        },
        created_at: '2026-05-01T12:00:00.000Z',
        updated_at: '2026-05-01T12:00:00.000Z',
        invite_code: 'inv_zip_123',
      },
      import_summary: {
        imported_files_count: 5,
        text_files_count: 3,
        binary_files_count: 2,
        root_tex_path: 'main.tex',
        skipped_count: 1,
      },
    };

    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedUrl = String(url);
      capturedInit = init;
      return new Response(JSON.stringify(expectedResponse), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const result = await apiClient.importProjectZip(
      file,
      'NeurIPS 2026: Scaling & Beyond',
      mockFetch,
    );

    expect(capturedUrl).toBe('/api/v1/projects/import-zip');
    expect(capturedInit?.method).toBe('POST');
    expect(capturedInit?.credentials).toBe('include');

    const headers = (capturedInit?.headers ?? {}) as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/zip');
    expect(headers['X-Project-Name']).toBe(encodeURIComponent('NeurIPS 2026: Scaling & Beyond'));
    expect(headers.Authorization).toBe('Bearer colatex_ses_zip_test');

    expect(capturedInit?.body).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(capturedInit?.body as ArrayBuffer))).toEqual(
      Array.from(zipBytes),
    );
    expect(result).toEqual(expectedResponse);
  });

  it('falls back to derived project name when none is passed to importProjectZip', async () => {
    const file = new File([new Uint8Array([0x50, 0x4b, 0x05, 0x06])], 'my_thesis_draft.zip', {
      type: 'application/zip',
    });

    let capturedHeader = '';
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      capturedHeader = headers['X-Project-Name'] ?? '';
      return new Response(
        JSON.stringify({
          project: {
            id: 'prj_zip_02',
            name: 'my thesis draft',
            root_tex_file_id: 'fil_main',
            default_engine: 'pdflatex',
            git_repo_path: '/tmp/prj_zip_02.git',
            head_revision_id: 'rev_002',
            policy: {
              default_proposal_visibility: 'team_visible',
              agents_paused: false,
              agents_read_only: false,
              max_open_proposals_per_agent: 5,
              max_agent_turns_without_human: 6,
              max_turns_per_agent_per_round: 2,
            },
            created_at: '2026-05-01T12:00:00.000Z',
            updated_at: '2026-05-01T12:00:00.000Z',
          },
          import_summary: {
            imported_files_count: 1,
            text_files_count: 1,
            binary_files_count: 0,
            root_tex_path: 'main.tex',
            skipped_count: 0,
          },
        }),
        { status: 201, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const res = await apiClient.importProjectZip(file, undefined, mockFetch);
    expect(capturedHeader).toBe(encodeURIComponent('my thesis draft'));
    expect(res.project.id).toBe('prj_zip_02');
    expect(res.import_summary.imported_files_count).toBe(1);
  });

  it('surfaces structured ApiClientError when import-zip or export.zip fails', async () => {
    const badFile = new File([new Uint8Array([1, 2, 3])], 'corrupt.zip', {
      type: 'application/zip',
    });
    const errFetch = (async () =>
      new Response(
        JSON.stringify({
          error: { code: 'INVALID_ZIP', message: 'Archive could not be unpacked' },
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      )) as typeof fetch;

    await expect(
      apiClient.importProjectZip(badFile, 'Corrupt', errFetch),
    ).rejects.toMatchObject({
      name: 'ApiClientError',
      status: 400,
      code: 'INVALID_ZIP',
      message: 'Archive could not be unpacked',
    } satisfies Partial<ApiClientError>);

    setAuthToken('colatex_ses_export');
    let capturedExportUrl = '';
    let capturedExportAuth = '';
    let capturedCredentials: RequestCredentials | undefined;

    const exportErrFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      capturedExportUrl = String(url);
      capturedExportAuth = ((init?.headers ?? {}) as Record<string, string>).Authorization ?? '';
      capturedCredentials = init?.credentials;
      return new Response(
        JSON.stringify({
          error: { code: 'NOT_FOUND', message: 'Project not found' },
        }),
        { status: 404, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    await expect(
      apiClient.downloadProjectZip('prj_missing', 'Missing Paper', exportErrFetch),
    ).rejects.toMatchObject({
      name: 'ApiClientError',
      status: 404,
      code: 'NOT_FOUND',
      message: 'Project not found',
    } satisfies Partial<ApiClientError>);

    expect(capturedExportUrl).toBe('/api/v1/projects/prj_missing/export.zip');
    expect(capturedExportAuth).toBe('Bearer colatex_ses_export');
    expect(capturedCredentials).toBe('include');
  });
});
