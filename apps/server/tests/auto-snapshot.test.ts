import { rmSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { apiJson, startTestServer, type TestHarness } from './helpers.js';

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Idle Git Auto-Snapshots & Graceful Shutdown Flush', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  async function setupProject(harness: TestHarness) {
    const alice = await apiJson<{ principal: { id: string }; token: string }>(
      harness.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: { handle: 'alice', display_name: 'Alice Chen', passphrase: 'alice-snapshot-pw' },
      },
    );
    const proj = await apiJson<{ project: { id: string; head_revision_id: string } }>(
      harness.baseUrl,
      '/api/v1/projects',
      {
        method: 'POST',
        token: alice.data.token,
        body: { name: 'Auto Snapshot Paper', template: 'article' },
      },
    );
    const pid = proj.data.project.id;
    const manifest = await apiJson<{ files: Array<{ id: string; path: string }> }>(
      harness.baseUrl,
      `/api/v1/projects/${pid}/manifest`,
      { token: alice.data.token },
    );
    const mainFileId = manifest.data.files.find((f) => f.path === 'main.tex')!.id;
    return {
      pid,
      mainFileId,
      aliceId: alice.data.principal.id,
      aliceToken: alice.data.token,
      initialRevId: proj.data.project.head_revision_id,
    };
  }

  it('automatically creates a Git auto revision and emits revision.created after idle quiescence', async () => {
    const harness = await startTestServer({ autoSnapshotIdleMs: 120 });
    cleanups.push(harness.cleanup);

    const { pid, mainFileId, aliceId, aliceToken, initialRevId } = await setupProject(harness);

    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = harness.server.eventBus.subscribe(pid, (ev) => {
      events.push({ type: ev.type, payload: ev.payload });
    });

    try {
      const orig = harness.server.crdt.getFileText(pid, mainFileId);
      const edited = orig.replace('accuracy and clarity.', 'accuracy, speed, and clarity.');
      harness.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, edited, { kind: 'seed' });
      harness.server.crdt.recordHumanEdit(pid, aliceId);

      // Before 120ms quiescence, head revision should still be initialRevId
      const revsBefore = await apiJson<{ revisions: Array<{ id: string; kind: string }> }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/revisions`,
        { token: aliceToken },
      );
      expect(revsBefore.data.revisions).toHaveLength(1);
      expect(revsBefore.data.revisions[0].id).toBe(initialRevId);

      // Wait for idle auto-snapshot timer to fire and commit to Git
      await waitMs(320);

      const revsAfter = await apiJson<{
        revisions: Array<{ id: string; kind: string; git_commit_oid: string; summary: string | null }>;
      }>(harness.baseUrl, `/api/v1/projects/${pid}/revisions`, { token: aliceToken });
      expect(revsAfter.data.revisions).toHaveLength(2);
      const autoRev = revsAfter.data.revisions[0];
      expect(autoRev.kind).toBe('auto');
      expect(autoRev.id).not.toBe(initialRevId);
      expect(autoRev.summary).toContain('Auto-snapshot');

      // Verify Git commit actually stores the edited text
      const gitMain = await harness.server.git.readFileAtCommit(
        pid,
        autoRev.git_commit_oid,
        'main.tex',
      );
      expect(gitMain).toContain('accuracy, speed, and clarity.');

      // Verify `revision.created` event was published
      const revEvent = events.find(
        (e) => e.type === 'revision.created' && e.payload.revision_id === autoRev.id,
      );
      expect(revEvent).toBeDefined();
      expect(revEvent?.payload.kind).toBe('auto');
    } finally {
      unsubscribe();
    }
  });

  it('skips creating a duplicate empty commit or event when nothing changed', async () => {
    const harness = await startTestServer({ autoSnapshotIdleMs: 100 });
    cleanups.push(harness.cleanup);

    const { pid, aliceId, aliceToken, initialRevId } = await setupProject(harness);

    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = harness.server.eventBus.subscribe(pid, (ev) => {
      events.push({ type: ev.type, payload: ev.payload });
    });

    try {
      // Mark project dirty without actually modifying CRDT content
      harness.server.crdt.recordHumanEdit(pid, aliceId);
      await waitMs(260);

      const revs = await apiJson<{ revisions: Array<{ id: string }> }>(
        harness.baseUrl,
        `/api/v1/projects/${pid}/revisions`,
        { token: aliceToken },
      );
      expect(revs.data.revisions).toHaveLength(1);
      expect(revs.data.revisions[0].id).toBe(initialRevId);
      expect(events.filter((e) => e.type === 'revision.created')).toHaveLength(0);
    } finally {
      unsubscribe();
    }
  });

  it('flushes pending dirty edits to Git cleanly on graceful shutdown (server.stop()) even before idle timer elapses', async () => {
    // Use a long 60s idle timer so the timer will NOT fire on its own during the test
    const harness1 = await startTestServer({
      autoSnapshotIdleMs: 60_000,
      keepDataDirOnCleanup: true,
    });
    const sharedDataDir = harness1.dataDir;
    cleanups.push(async () => {
      rmSync(sharedDataDir, { recursive: true, force: true });
    });

    const { pid, mainFileId, aliceId, initialRevId } = await setupProject(harness1);

    const orig = harness1.server.crdt.getFileText(pid, mainFileId);
    const shutdownEdited = orig.replace(
      'Our formulation balances accuracy and clarity.',
      'Persisted safely across graceful server shutdown.',
    );
    harness1.server.crdt.applyMinimalDeltaMerge(pid, mainFileId, shutdownEdited, { kind: 'seed' });
    harness1.server.crdt.recordHumanEdit(pid, aliceId);

    // Gracefully stop server -> must flush dirty snapshot to Git before closing SQLite!
    await harness1.cleanup();

    // Restart server on the exact same dataDir and verify the flushed Git revision is present!
    const harness2 = await startTestServer({
      dataDir: sharedDataDir,
      autoSnapshotIdleMs: 60_000,
      keepDataDirOnCleanup: true,
    });
    cleanups.push(harness2.cleanup);

    const alice2 = await apiJson<{ token: string }>(
      harness2.baseUrl,
      '/api/v1/auth/session',
      {
        method: 'POST',
        body: { handle: 'alice', display_name: 'Alice Chen', passphrase: 'alice-snapshot-pw' },
      },
    );

    const revs = await apiJson<{
      revisions: Array<{ id: string; kind: string; git_commit_oid: string }>;
    }>(harness2.baseUrl, `/api/v1/projects/${pid}/revisions`, { token: alice2.data.token });
    expect(revs.data.revisions).toHaveLength(2);
    expect(revs.data.revisions[0].kind).toBe('auto');
    expect(revs.data.revisions[0].id).not.toBe(initialRevId);

    const gitMain = await harness2.server.git.readFileAtCommit(
      pid,
      revs.data.revisions[0].git_commit_oid,
      'main.tex',
    );
    expect(gitMain).toContain('Persisted safely across graceful server shutdown.');
  });
});
