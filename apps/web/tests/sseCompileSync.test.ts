import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueryClient } from '@tanstack/react-query';
import type { ProjectEvent } from '@colatex/shared';
import { handleProjectEvent } from '../src/api/sse';
import { queryKeys } from '../src/api/queries';
import { useWorkspaceStore } from '../src/stores/workspaceStore';

function makeEvent(overrides: Partial<ProjectEvent>): ProjectEvent {
  return {
    id: 'evt_1',
    seq: 10,
    project_id: 'prj_1',
    type: 'compile.report_published',
    actor_principal_id: 'usr_other',
    mentions: [],
    payload: {},
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

function makeMockQueryClient() {
  const invalidateQueries = vi.fn().mockResolvedValue(undefined);
  return {
    queryClient: { invalidateQueries } as unknown as QueryClient,
    invalidateQueries,
  };
}

describe('SSE real-time Hub PDF sync & discussion linkage invalidation', () => {
  beforeEach(() => {
    useWorkspaceStore.getState().updateDaemon({
      compileBackend: 'hub_server',
      activeBuildId: 'bld_old',
      pdfReloadNonce: 2,
      lastCompileStatus: 'idle',
      pageCount: 4,
      lastCompileMs: 900,
    });
  });

  it('syncs activeBuildId, compile status, page count, duration, and increments pdfReloadNonce on canonical Hub compile.report_published', () => {
    const { queryClient, invalidateQueries } = makeMockQueryClient();
    const event = makeEvent({
      type: 'compile.report_published',
      payload: {
        target: { kind: 'canonical' },
        build_id: 'bld_new_123',
        status: 'warnings',
        has_pdf: true,
        page_count: 9,
        duration_ms: 1450,
      },
    });

    handleProjectEvent('prj_1', event, queryClient, 'usr_me');

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: queryKeys.diagnostics('prj_1'),
    });
    const daemon = useWorkspaceStore.getState().daemon;
    expect(daemon.activeBuildId).toBe('bld_new_123');
    expect(daemon.lastCompileStatus).toBe('warnings');
    expect(daemon.pageCount).toBe(9);
    expect(daemon.lastCompileMs).toBe(1450);
    expect(daemon.pdfReloadNonce).toBe(3);
  });

  it('ignores compile.report_published when failed, has_pdf is false, target is proposal, or backend is local_daemon', () => {
    const { queryClient } = makeMockQueryClient();

    // Failed compile
    handleProjectEvent(
      'prj_1',
      makeEvent({
        payload: {
          target: { kind: 'canonical' },
          build_id: 'bld_failed',
          status: 'failed',
          has_pdf: true,
        },
      }),
      queryClient,
      'usr_me',
    );
    expect(useWorkspaceStore.getState().daemon.activeBuildId).toBe('bld_old');
    expect(useWorkspaceStore.getState().daemon.pdfReloadNonce).toBe(2);

    // has_pdf === false
    handleProjectEvent(
      'prj_1',
      makeEvent({
        payload: {
          target: { kind: 'canonical' },
          build_id: 'bld_nopdf',
          status: 'success',
          has_pdf: false,
        },
      }),
      queryClient,
      'usr_me',
    );
    expect(useWorkspaceStore.getState().daemon.activeBuildId).toBe('bld_old');
    expect(useWorkspaceStore.getState().daemon.pdfReloadNonce).toBe(2);

    // Proposal target
    handleProjectEvent(
      'prj_1',
      makeEvent({
        payload: {
          target: { kind: 'proposal', proposal_id: 'prp_1' },
          build_id: 'bld_prop',
          status: 'success',
          has_pdf: true,
        },
      }),
      queryClient,
      'usr_me',
    );
    expect(useWorkspaceStore.getState().daemon.activeBuildId).toBe('bld_old');
    expect(useWorkspaceStore.getState().daemon.pdfReloadNonce).toBe(2);

    // Local daemon backend active
    useWorkspaceStore.getState().updateDaemon({ compileBackend: 'local_daemon' });
    handleProjectEvent(
      'prj_1',
      makeEvent({
        payload: {
          target: { kind: 'canonical' },
          build_id: 'bld_hub_ignored',
          status: 'success',
          has_pdf: true,
        },
      }),
      queryClient,
      'usr_me',
    );
    expect(useWorkspaceStore.getState().daemon.activeBuildId).toBe('bld_old');
    expect(useWorkspaceStore.getState().daemon.pdfReloadNonce).toBe(2);
  });

  it('invalidates both discussions and proposals on discussion.proposal_linked', () => {
    const { queryClient, invalidateQueries } = makeMockQueryClient();
    handleProjectEvent(
      'prj_1',
      makeEvent({
        type: 'discussion.proposal_linked' as ProjectEvent['type'],
        payload: { thread_id: 'dsc_42', proposal_id: 'prp_99' },
      }),
      queryClient,
      'usr_me',
    );

    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: queryKeys.discussions('prj_1'),
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: queryKeys.proposals('prj_1'),
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: queryKeys.discussionMessages('prj_1', 'dsc_42'),
    });
  });
});
