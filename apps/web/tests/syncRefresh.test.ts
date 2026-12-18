import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SYNC_POLL_INTERVAL_MS,
  SYNC_POLL_INTERVAL_OPTIONS,
  sanitizeSyncPollIntervalMs,
  useWorkspaceStore,
} from '../src/stores/workspaceStore';
import { resolveCollabPollIntervalMs } from '../src/api/queries';

describe('sanitizeSyncPollIntervalMs', () => {
  it('accepts strictly allowlisted intervals (5s, 10s, 15s, 30s, SSE=0)', () => {
    expect(DEFAULT_SYNC_POLL_INTERVAL_MS).toBe(10_000);
    expect(SYNC_POLL_INTERVAL_OPTIONS.map((o) => [o.ms, o.label])).toEqual([
      [5_000, '5s'],
      [10_000, '10s'],
      [15_000, '15s'],
      [30_000, '30s'],
      [0, 'SSE'],
    ]);

    for (const opt of SYNC_POLL_INTERVAL_OPTIONS) {
      expect(sanitizeSyncPollIntervalMs(opt.ms)).toBe(opt.ms);
    }
  });

  it('falls back to DEFAULT_SYNC_POLL_INTERVAL_MS on corrupted or unallowlisted values', () => {
    expect(sanitizeSyncPollIntervalMs(1)).toBe(DEFAULT_SYNC_POLL_INTERVAL_MS);
    expect(sanitizeSyncPollIntervalMs(-5_000)).toBe(DEFAULT_SYNC_POLL_INTERVAL_MS);
    expect(sanitizeSyncPollIntervalMs(999_999)).toBe(DEFAULT_SYNC_POLL_INTERVAL_MS);
    expect(sanitizeSyncPollIntervalMs(Number.NaN)).toBe(DEFAULT_SYNC_POLL_INTERVAL_MS);
    expect(sanitizeSyncPollIntervalMs(Number.POSITIVE_INFINITY)).toBe(
      DEFAULT_SYNC_POLL_INTERVAL_MS,
    );
    expect(sanitizeSyncPollIntervalMs('5000')).toBe(DEFAULT_SYNC_POLL_INTERVAL_MS);
    expect(sanitizeSyncPollIntervalMs(null)).toBe(DEFAULT_SYNC_POLL_INTERVAL_MS);
    expect(sanitizeSyncPollIntervalMs(undefined)).toBe(DEFAULT_SYNC_POLL_INTERVAL_MS);
  });
});

describe('resolveCollabPollIntervalMs', () => {
  it('returns the configured interval directly when > 0 regardless of SSE state', () => {
    expect(resolveCollabPollIntervalMs(5_000, true)).toBe(5_000);
    expect(resolveCollabPollIntervalMs(5_000, false)).toBe(5_000);
    expect(resolveCollabPollIntervalMs(10_000, true)).toBe(10_000);
    expect(resolveCollabPollIntervalMs(15_000, false)).toBe(15_000);
    expect(resolveCollabPollIntervalMs(30_000, true)).toBe(30_000);
  });

  it('uses 300s connected safety poll and 15s disconnected fallback in SSE-only (0) mode', () => {
    expect(resolveCollabPollIntervalMs(0, true)).toBe(300_000);
    expect(resolveCollabPollIntervalMs(0, false)).toBe(15_000);
  });

  it('sanitizes invalid configured values before resolving', () => {
    expect(resolveCollabPollIntervalMs(-100, true)).toBe(DEFAULT_SYNC_POLL_INTERVAL_MS);
    expect(resolveCollabPollIntervalMs(1234, false)).toBe(DEFAULT_SYNC_POLL_INTERVAL_MS);
  });
});

describe('workspaceStore.setSyncPollIntervalMs', () => {
  beforeEach(() => {
    useWorkspaceStore.getState().setSyncPollIntervalMs(DEFAULT_SYNC_POLL_INTERVAL_MS);
  });

  it('updates syncPollIntervalMs for allowlisted intervals and rejects invalid inputs', () => {
    expect(useWorkspaceStore.getState().syncPollIntervalMs).toBe(10_000);

    useWorkspaceStore.getState().setSyncPollIntervalMs(5_000);
    expect(useWorkspaceStore.getState().syncPollIntervalMs).toBe(5_000);

    useWorkspaceStore.getState().setSyncPollIntervalMs(0);
    expect(useWorkspaceStore.getState().syncPollIntervalMs).toBe(0);

    // Corrupted / unallowlisted value resets safely to default 10s
    useWorkspaceStore.getState().setSyncPollIntervalMs(100);
    expect(useWorkspaceStore.getState().syncPollIntervalMs).toBe(DEFAULT_SYNC_POLL_INTERVAL_MS);
  });
});
