import { describe, expect, it } from 'vitest';
import { buildHubBuildPdfUrl } from '../src/api/client';
import {
  resolveActivePdfRequest,
  resolveCompileBackend,
} from '../src/api/daemon';

describe('Dual-Backend Compiler Fallback (Local Daemon -> Hub Server)', () => {
  it('resolveCompileBackend prioritizes local_daemon, falls back to hub_server even on Safari PNA block, and surfaces pna_blocked/disconnected when Hub is unavailable', () => {
    // 1. Local daemon always wins over Hub when reachable
    expect(
      resolveCompileBackend({
        localReachable: true,
        pnaBlocked: false,
        hubAvailable: true,
      }),
    ).toEqual({ compileBackend: 'local_daemon', status: 'connected' });

    expect(
      resolveCompileBackend({
        localReachable: true,
        pnaBlocked: false,
        hubAvailable: false,
      }),
    ).toEqual({ compileBackend: 'local_daemon', status: 'connected' });

    // 2. Hub server seamlessly takes over when local daemon is unreachable OR PNA-blocked (e.g. Safari HTTPS)
    expect(
      resolveCompileBackend({
        localReachable: false,
        pnaBlocked: true,
        hubAvailable: true,
      }),
    ).toEqual({ compileBackend: 'hub_server', status: 'connected' });

    expect(
      resolveCompileBackend({
        localReachable: false,
        pnaBlocked: false,
        hubAvailable: true,
      }),
    ).toEqual({ compileBackend: 'hub_server', status: 'connected' });

    // 3. When Hub compile is unavailable, falls back to pna_blocked or disconnected
    expect(
      resolveCompileBackend({
        localReachable: false,
        pnaBlocked: true,
        hubAvailable: false,
      }),
    ).toEqual({ compileBackend: 'none', status: 'pna_blocked' });

    expect(
      resolveCompileBackend({
        localReachable: false,
        pnaBlocked: false,
        hubAvailable: false,
      }),
    ).toEqual({ compileBackend: 'none', status: 'disconnected' });
  });

  it('resolveActivePdfRequest builds authenticated relative Hub URLs for canonical, proposal preview, and visual diff Base PDFs in hub_server mode', () => {
    expect(buildHubBuildPdfUrl('prj_7', 'bld_canon_1')).toBe(
      '/api/v1/projects/prj_7/compile/builds/bld_canon_1/output.pdf',
    );

    const hubLive = resolveActivePdfRequest(
      'prj_7',
      {
        compileBackend: 'hub_server',
        daemonUrl: 'http://127.0.0.1:47821',
        pairingToken: 'pair_ignored',
        activeBuildId: 'bld_canon_1',
        pdfViewMode: 'live',
        previewingProposalId: null,
        proposalPreviewBuildId: null,
      },
      'active',
      'colatex_ses_abc',
    );
    expect(hubLive).toEqual({
      url: '/api/v1/projects/prj_7/compile/builds/bld_canon_1/output.pdf',
      headers: { Authorization: 'Bearer colatex_ses_abc' },
      credentials: 'include',
    });

    // Proposal preview uses proposalPreviewBuildId on Hub
    const hubProposal = resolveActivePdfRequest(
      'prj_7',
      {
        compileBackend: 'hub_server',
        daemonUrl: 'http://127.0.0.1:47821',
        pairingToken: '',
        activeBuildId: 'bld_canon_1',
        pdfViewMode: 'proposal_preview',
        previewingProposalId: 'prp_42',
        proposalPreviewBuildId: 'bld_prop_42',
      },
      'active',
      'colatex_ses_abc',
    );
    expect(hubProposal).toEqual({
      url: '/api/v1/projects/prj_7/compile/builds/bld_prop_42/output.pdf',
      headers: { Authorization: 'Bearer colatex_ses_abc' },
      credentials: 'include',
    });

    // Visual diff fetches Proposal as 'active' and canonical Base as 'live'
    const hubDiffBase = resolveActivePdfRequest(
      'prj_7',
      {
        compileBackend: 'hub_server',
        daemonUrl: 'http://127.0.0.1:47821',
        pairingToken: '',
        activeBuildId: 'bld_canon_1',
        pdfViewMode: 'visual_diff',
        previewingProposalId: 'prp_42',
        proposalPreviewBuildId: 'bld_prop_42',
      },
      'live',
      null,
    );
    expect(hubDiffBase).toEqual({
      url: '/api/v1/projects/prj_7/compile/builds/bld_canon_1/output.pdf',
      headers: {},
      credentials: 'include',
    });
  });

  it('resolveActivePdfRequest builds local daemon URLs with X-Colatex-Pairing in local_daemon mode', () => {
    const localLive = resolveActivePdfRequest(
      'prj_7',
      {
        compileBackend: 'local_daemon',
        daemonUrl: 'http://127.0.0.1:47821',
        pairingToken: 'secret_pair',
        activeBuildId: 'bld_local_1',
        pdfViewMode: 'live',
        previewingProposalId: null,
        proposalPreviewBuildId: null,
      },
      'active',
    );
    expect(localLive).toEqual({
      url: 'http://127.0.0.1:47821/builds/bld_local_1/output.pdf',
      headers: { 'X-Colatex-Pairing': 'secret_pair' },
    });

    const localProposal = resolveActivePdfRequest(
      'prj_7',
      {
        compileBackend: 'local_daemon',
        daemonUrl: 'http://localhost:47821',
        pairingToken: 'secret_pair',
        activeBuildId: 'bld_local_1',
        pdfViewMode: 'visual_diff',
        previewingProposalId: 'prp_42',
        proposalPreviewBuildId: 'bld_prop_99',
      },
      'active',
    );
    expect(localProposal).toEqual({
      url: 'http://localhost:47821/builds/proposal/prp_42/output.pdf?v=bld_prop_99',
      headers: { 'X-Colatex-Pairing': 'secret_pair' },
    });
  });
});
